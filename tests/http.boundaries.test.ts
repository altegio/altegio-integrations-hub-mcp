import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { feedbackLog } from '../src/feedback.js';
import { loadConfig, type Config } from '../src/config.js';
import { createApp, refusedTokenChallenge } from '../src/http-server.js';
import { testConfig } from './helpers.js';

/** JSON-RPC messages of an SSE response, in order. */
async function* sseMessages(response: Response): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of response.body!) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let end: number;
    while ((end = buffer.indexOf('\n\n')) !== -1) {
      const data = buffer
        .slice(0, end)
        .split('\n')
        .find((line) => line.startsWith('data: '));
      buffer = buffer.slice(end + 2);
      if (data) yield JSON.parse(data.slice('data: '.length));
    }
  }
}

describe('HTTP request boundaries', () => {
  let server: Server;
  let created: ReturnType<typeof createApp>;
  let url: string;
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  const initialize = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'boundaries', version: '1' },
    },
  };
  beforeEach(async () => {
    created = createApp({ ...testConfig, ALTEGIO_USER_TOKEN: 'stdio-only-secret' });
    server = created.app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });
  afterEach(async () => {
    await Promise.all(Object.values(created.transports).map((transport) => transport.close()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test.each<Record<string, string>>([
    { host: 'attacker.example' },
    { origin: 'https://attacker.example' },
    { origin: 'null' },
  ])('rejects untrusted headers before session allocation: %j', async (extra) => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(url, { method: 'POST', headers: { ...headers, ...extra } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end(JSON.stringify(initialize));
    });
    expect(status).toBe(403);
    expect(Object.keys(created.transports)).toHaveLength(0);
  });

  test('accepts the configured browser origin and hides parser diagnostics', async () => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...headers, origin: 'https://client.example.test' },
      body: JSON.stringify(initialize),
    });
    expect(response.status).toBe(200);
    await response.text();
    const bad = await fetch(url, { method: 'POST', headers, body: '{"token":"synthetic-secret"' });
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain('synthetic-secret');
  });

  test('keeps concurrent callers isolated on a retained session and refuses a missing HTTP identity', async () => {
    const nativeFetch = globalThis.fetch;
    const authorizations: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).startsWith(testConfig.ALTEGIO_API_BASE)) {
        const authorization = new Headers(init?.headers).get('authorization')!;
        authorizations.push(authorization);
        await new Promise((resolve) =>
          setTimeout(resolve, authorization.includes('caller-a') ? 20 : 1)
        );
        return new Response(
          JSON.stringify({
            data: [{ title: authorization.includes('caller-a') ? 'Account A' : 'Account B' }],
          })
        );
      }
      return nativeFetch(input, init);
    });
    const initialized = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(initialize),
    });
    const session = initialized.headers.get('mcp-session-id')!;
    await initialized.text();
    const call = async (id: number, token?: string): Promise<string> => {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          ...headers,
          'mcp-session-id': session,
          ...(token ? { 'x-altegio-user-token': token } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'integrations_hub_list_developer_accounts', arguments: {} },
        }),
      });
      expect(response.status).toBe(200);
      return response.text();
    };
    const [a, b] = await Promise.all([call(2, 'caller-a'), call(3, 'caller-b')]);
    expect(a).toContain('Account A');
    expect(a).not.toContain('Account B');
    expect(b).toContain('Account B');
    expect(await call(4)).toContain('An Altegio user token is required');
    expect(authorizations.sort()).toEqual([
      'Bearer partner-test-token, User caller-a',
      'Bearer partner-test-token, User caller-b',
    ]);
  });
});

describe('Hub grant gate over HTTP', () => {
  let server: Server;
  let created: ReturnType<typeof createApp>;
  let url: string;
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  const v1Requests: string[] = [];
  const v3Requests: string[] = [];
  const grantRequests: string[] = [];
  const profileRequests: string[] = [];
  let profileDelayMs = 0;
  let grantDelayMs = 0;
  const GRANT_URL = `${new URL(testConfig.ALTEGIO_API_V3_BASE).origin}/oauth/accessible-resources`;
  const PROFILE_URL = `${testConfig.ALTEGIO_API_BASE}/user/data`;

  async function start(
    flag: boolean,
    stateDirectory?: string,
    overrides: Partial<Config> = {},
    appOptions: Parameters<typeof createApp>[1] = {}
  ): Promise<void> {
    created = createApp(
      {
        ...testConfig,
        INTEGRATIONS_HUB_REQUIRE_HUB_GRANT: flag,
        ...(stateDirectory ? { INTEGRATIONS_HUB_MCP_STATE_DIR: stateDirectory } : {}),
        ...overrides,
      },
      appOptions
    );
    server = created.app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  }

  beforeEach(() => {
    v1Requests.length = 0;
    v3Requests.length = 0;
    grantRequests.length = 0;
    profileRequests.length = 0;
    profileDelayMs = 0;
    grantDelayMs = 0;
    const nativeFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const target = String(input);
      const authorization = new Headers(init?.headers).get('authorization') ?? '';
      const canWrite = authorization === 'Bearer ag_at_rw';
      if (target === GRANT_URL) {
        grantRequests.push(`${init?.method ?? 'GET'} ${authorization}`);
        if (grantDelayMs) await new Promise((resolve) => setTimeout(resolve, grantDelayMs));
        if (authorization === 'Bearer ag_at_expired')
          return new Response(
            JSON.stringify({ title: 'Invalid token', status: 401, code: 'invalid_token' }),
            { status: 401, headers: { 'content-type': 'application/problem+json' } }
          );
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [
              {
                object: 'accessible_resource',
                type: 'location',
                id: 12,
                scopes: ['bookings:read'],
              },
              {
                object: 'accessible_resource',
                type: 'developer_member',
                id: 501,
                scopes: canWrite
                  ? ['marketplace_apps:read', 'marketplace_apps:write']
                  : ['marketplace_apps:read'],
              },
            ],
          })
        );
      }
      if (target.startsWith(testConfig.ALTEGIO_API_V3_BASE)) {
        const path = new URL(target).pathname.replace('/api/v3', '');
        v3Requests.push(`${init?.method ?? 'GET'} ${path} ${authorization}`);
        return new Response(
          JSON.stringify({
            type: 'about:blank',
            title: canWrite ? 'Validation failed' : 'Missing scope',
            status: canWrite ? 422 : 403,
            code: canWrite ? 'validation_failed' : 'missing_scope',
            instance: 'req',
          }),
          { status: canWrite ? 422 : 403, headers: { 'content-type': 'application/problem+json' } }
        );
      }
      if (target === PROFILE_URL) {
        profileRequests.push(authorization);
        if (profileDelayMs) await new Promise((resolve) => setTimeout(resolve, profileDelayMs));
        if (authorization.endsWith('User ag_at_unnamed'))
          return new Response(JSON.stringify({ success: false }), { status: 500 });
        if (authorization.endsWith('User ag_at_expired'))
          return new Response(
            JSON.stringify({ success: false, meta: { message: 'Unauthorized' } }),
            {
              status: 401,
            }
          );
        return new Response(
          JSON.stringify({ success: true, data: { id: 42, email: 'owner@example.test' } })
        );
      }
      if (target.startsWith(testConfig.ALTEGIO_API_BASE)) {
        v1Requests.push(`${init?.method ?? 'GET'} ${new URL(target).pathname}`);
        return new Response(JSON.stringify({ success: true, data: [] }));
      }
      return nativeFetch(input, init);
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(Object.values(created.transports).map((transport) => transport.close()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function session(): Promise<string> {
    const initialized = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'gate', version: '1' },
        },
      }),
    });
    await initialized.text();
    return initialized.headers.get('mcp-session-id')!;
  }

  async function call(
    sessionId: string,
    token: string,
    name: string,
    args: Record<string, unknown>
  ): Promise<string> {
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sessionId, 'x-altegio-user-token': token },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Math.floor(Math.random() * 1e6),
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    const data = (await response.text()).split('\n').find((line) => line.startsWith('data: '))!;
    const message = JSON.parse(data.slice('data: '.length)) as {
      result?: { content?: Array<{ text?: string }> };
      error?: { message: string };
    };
    return message.result?.content?.map((item) => item.text).join('\n') ?? message.error!.message;
  }

  const deleteAccount = (mode: 'plan' | 'apply'): Record<string, unknown> => ({
    mode,
    partner_id: 3,
    confirmation: 'DELETE DEVELOPER ACCOUNT 3',
  });

  test('a read-only token cannot run a v1 write in apply and only the identity lookup goes to v1', async () => {
    await start(true);
    const text = await call(
      await session(),
      'ag_at_read',
      'integrations_hub_delete_developer_account',
      deleteAccount('apply')
    );
    expect(text).toContain('can read the Integrations Hub but cannot change it');
    expect(v1Requests).toEqual([]);
    expect(profileRequests).toEqual(['Bearer partner-test-token, User ag_at_read']);
    expect(v3Requests).toEqual([]);
    expect(grantRequests).toEqual(['GET Bearer ag_at_read']);
  });

  test('plan mode of a write tool needs only the read grant', async () => {
    await start(true);
    const text = await call(
      await session(),
      'ag_at_read',
      'integrations_hub_delete_developer_account',
      deleteAccount('plan')
    );
    expect(text).toContain('"applied": false');
    expect(v3Requests).toEqual([]);
    expect(grantRequests).toEqual(['GET Bearer ag_at_read']);
  });

  test('two callers on one session are gated by their own tokens', async () => {
    await start(true);
    const sessionId = await session();
    const [allowed, refused] = await Promise.all([
      call(
        sessionId,
        'ag_at_rw',
        'integrations_hub_delete_developer_account',
        deleteAccount('apply')
      ),
      call(
        sessionId,
        'ag_at_read',
        'integrations_hub_delete_developer_account',
        deleteAccount('apply')
      ),
    ]);
    expect(allowed).not.toContain('cannot change');
    expect(refused).toContain('cannot change');
    expect(v1Requests).toEqual(['DELETE /api/v1/marketplace/developers/companies/3']);
  });

  test.each([
    ['a read tool', 'integrations_hub_list_developer_accounts', {}],
    ['a write tool in apply', 'integrations_hub_delete_developer_account', deleteAccount('apply')],
  ])(
    'a token the API no longer accepts gets HTTP 401 on %s, so the host refreshes it',
    async (_label, name, args) => {
      await start(true);
      const sessionId = await session();
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          ...headers,
          'mcp-session-id': sessionId,
          'x-altegio-user-token': 'ag_at_expired',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe(
        'Bearer realm="mcp.example.test", error="invalid_token", resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/integrations-hub", error_description="Sign in with Altegio again"'
      );
      expect(await response.json()).toEqual({
        jsonrpc: '2.0',
        id: 7,
        error: { code: -32001, message: expect.stringContaining('has expired or was withdrawn') },
      });
      expect(grantRequests).toEqual(['GET Bearer ag_at_expired']);
      expect(v1Requests).toEqual([]);
      // The session survives: the refreshed token works on it at once.
      const text = await call(
        sessionId,
        'ag_at_read',
        'integrations_hub_list_developer_accounts',
        {}
      );
      expect(text).toContain('"success": true');
    }
  );

  test('a batch holding a tool call gets the same HTTP 401 for a token the API no longer accepts', async () => {
    await start(true);
    const sessionId = await session();
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        ...headers,
        'mcp-session-id': sessionId,
        'x-altegio-user-token': 'ag_at_expired',
      },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 8, method: 'tools/list' },
        {
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: { name: 'integrations_hub_list_developer_accounts', arguments: {} },
        },
      ]),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('resource_metadata=');
    expect(await response.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32001, message: expect.stringContaining('has expired or was withdrawn') },
    });
    expect(grantRequests).toEqual(['GET Bearer ag_at_expired']);
    expect(v1Requests).toEqual([]);
  });

  test('a token the API no longer accepts still reaches the feedback tool and the tool list', async () => {
    await start(true);
    const sessionId = await session();
    const listed = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sessionId, 'x-altegio-user-token': 'ag_at_expired' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/list' }),
    });
    expect(listed.status).toBe(200);
    await listed.text();
    expect(grantRequests).toEqual([]);
  });

  test('every tool call asks for the grant again, in the same session or another', async () => {
    await start(true);
    const sessionId = await session();
    await call(sessionId, 'ag_at_read', 'integrations_hub_list_developer_accounts', {});
    await call(sessionId, 'ag_at_read', 'integrations_hub_list_developer_accounts', {});
    await call(await session(), 'ag_at_read', 'integrations_hub_list_developer_accounts', {});
    expect(grantRequests).toHaveLength(3);
    expect(v1Requests).toHaveLength(3);
  });

  test('creating a v3 application asks the user nothing, even on a host that can answer', async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), 'hub-no-question-'));
    await start(false, stateDirectory);
    const fetchMock = vi.mocked(globalThis.fetch);
    const refusing = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const target = String(input);
      if (!target.startsWith(testConfig.ALTEGIO_API_V3_BASE)) return refusing(input, init);
      const method = init?.method ?? 'GET';
      v3Requests.push(`${method} ${new URL(target).pathname.replace('/api/v3', '')}`);
      return new Response(
        JSON.stringify(
          method === 'POST'
            ? { id: 48, object: 'marketplace_app', title: 'Smart Reminders' }
            : { object: 'list', data: [], has_more: false, next_cursor: null }
        ),
        { status: method === 'POST' ? 201 : 200, headers: { 'content-type': 'application/json' } }
      );
    });
    const opened = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: { elicitation: { form: {} } },
          clientInfo: { name: 'can-answer', version: '1' },
        },
      }),
    });
    await opened.text();
    const own = {
      ...headers,
      'mcp-session-id': opened.headers.get('mcp-session-id')!,
      'x-altegio-user-token': 'ag_at_rw',
    };
    await (
      await fetch(url, {
        method: 'POST',
        headers: own,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      })
    ).text();

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 3_000);
    try {
      const stream = await fetch(url, {
        method: 'POST',
        headers: own,
        signal: abort.signal,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'integrations_hub_v3_create_app',
            arguments: {
              mode: 'apply',
              partner_id: 3,
              app: { title: 'Smart Reminders' },
              idempotency_key: 'no-question-host',
            },
          },
        }),
      });
      const messages: unknown[] = [];
      for await (const message of sseMessages(stream)) messages.push(message);
      expect(messages).toHaveLength(1);
      expect(messages[0]).not.toHaveProperty('method');
      expect(messages[0]).toMatchObject({
        id: 2,
        result: {
          structuredContent: {
            ok: true,
            applied: true,
            operation: 'v3_create_app',
            data: {
              id: 48,
              developer_hub_url: `${testConfig.ALTEGIO_APP_BASE}/developer_hub/3/apps/48/installation_token`,
            },
          },
        },
      });
      expect(v3Requests).toEqual([
        'GET /developers/3/marketplace_apps',
        'POST /developers/3/marketplace_apps',
      ]);
    } finally {
      clearTimeout(timer);
      abort.abort();
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test('the feedback tool is never gated', async () => {
    await start(true);
    const logged: string[] = [];
    vi.spyOn(feedbackLog, 'write').mockImplementation((line) => {
      logged.push(line);
    });
    const text = await call(await session(), 'ag_at_read', 'feedback_submit', {
      kind: 'bug',
      summary: 'list_installations ignores status',
      goal: 'List the active installations of application 7 for the developer.',
      observed: 'Installations in every status came back.',
      expected: 'Only active installations.',
      impact: 'workaround',
    });
    expect(text).toMatch(/^Recorded bug report fb_[0-9a-f]{12} /);
    expect(logged).toHaveLength(1);
    expect(v3Requests).toEqual([]);
    expect(grantRequests).toEqual([]);
  });

  test('with the flag off the grant is not asked', async () => {
    await start(false);
    await call(
      await session(),
      'ag_at_read',
      'integrations_hub_delete_developer_account',
      deleteAccount('apply')
    );
    expect(v3Requests).toEqual([]);
    expect(grantRequests).toEqual([]);
    expect(v1Requests).toEqual(['DELETE /api/v1/marketplace/developers/companies/3']);
  });

  async function listTools(sessionId: string, token?: string): Promise<Response> {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        ...headers,
        'mcp-session-id': sessionId,
        ...(token ? { 'x-altegio-user-token': token } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
    });
    await response.text();
    return response;
  }

  test('names the person behind an access token for the proxy, asking once per token', async () => {
    await start(false);
    const sessionId = await session();
    const first = await listTools(sessionId, 'ag_at_read');
    const second = await listTools(sessionId, 'ag_at_read');
    for (const response of [first, second]) {
      expect(response.status).toBe(200);
      expect(response.headers.get('x-altegio-user-id')).toBe('42');
      expect(response.headers.get('x-altegio-user-email')).toBe('owner@example.test');
    }
    expect(profileRequests).toEqual(['Bearer partner-test-token, User ag_at_read']);
  });

  test('a token Altegio does not name gets the same answer and no identity', async () => {
    await start(true);
    const sessionId = await session();
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sessionId, 'x-altegio-user-token': 'ag_at_expired' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'integrations_hub_list_developer_accounts', arguments: {} },
      }),
    });
    await response.text();
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('invalid_token');
    expect(response.headers.get('x-altegio-user-id')).toBeNull();
    expect(response.headers.get('x-altegio-user-email')).toBeNull();
    expect(profileRequests).toEqual(['Bearer partner-test-token, User ag_at_expired']);
  });

  test('a lookup that fails takes nothing away: a granted token still runs its tool', async () => {
    await start(true);
    const sessionId = await session();
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sessionId, 'x-altegio-user-token': 'ag_at_unnamed' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'integrations_hub_list_developer_accounts', arguments: {} },
      }),
    });
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).not.toContain('"isError":true');
    expect(response.headers.get('x-altegio-user-id')).toBeNull();
    expect(profileRequests).toEqual(['Bearer partner-test-token, User ag_at_unnamed']);
    expect(grantRequests).toEqual(['GET Bearer ag_at_unnamed']);
    expect(v1Requests).toEqual(['GET /api/v1/marketplace/developers/companies']);
  });

  test('a slow lookup does not let an idle session close under the request', async () => {
    await start(false, undefined, {}, { idleTimeoutMs: 200 });
    const sessionId = await session();
    await new Promise((resolve) => setTimeout(resolve, 110));
    profileDelayMs = 150;
    const response = await listTools(sessionId, 'ag_at_refreshed');
    expect(response.status).toBe(200);
    expect(response.headers.get('x-altegio-user-id')).toBe('42');
    expect(Object.hasOwn(created.transports, sessionId)).toBe(true);
  });

  const INITIALIZE = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'gate', version: '1' },
    },
  });

  function send(
    method: string,
    token: string,
    options: { sessionId?: string; body?: string; path?: string; signal?: AbortSignal } = {}
  ): Promise<Response> {
    return fetch(`${url}${options.path ?? ''}`, {
      method,
      headers: {
        ...headers,
        'x-altegio-user-token': token,
        ...(options.sessionId ? { 'mcp-session-id': options.sessionId } : {}),
      },
      body: options.body,
      signal: options.signal,
    });
  }

  test.each([
    ['a body that is not JSON', 'POST', { body: '{' }, 400],
    ['a body that is not JSON at /mcp/', 'POST', { body: '{', path: '/' }, 400],
    [
      'a body over the limit',
      'POST',
      { body: JSON.stringify({ padding: 'x'.repeat(1_100_000) }) },
      413,
    ],
    ['a request without a session', 'POST', { body: '{}' }, 400],
    ['a request of a forgotten session', 'POST', { body: '{}', sessionId: 'gone' }, 404],
    ['a stream of a forgotten session', 'GET', { sessionId: 'gone' }, 404],
    ['a new session on a full server', 'POST', { body: INITIALIZE }, 503],
  ])(
    '%s is refused without a lookup and names only a known caller',
    async (_case, method, options, status) => {
      await start(false, undefined, {}, { maxSessions: 1 });
      const sessionId = await session();
      const unknown = await send(method, 'ag_at_read', options);
      await unknown.text();
      expect(unknown.status).toBe(status);
      expect(unknown.headers.get('x-altegio-user-id')).toBeNull();
      expect(profileRequests).toEqual([]);

      await listTools(sessionId, 'ag_at_read');
      const known = await send(method, 'ag_at_read', options);
      await known.text();
      expect(known.status).toBe(status);
      expect(known.headers.get('x-altegio-user-id')).toBe('42');
      expect(profileRequests).toHaveLength(1);
    }
  );

  test.each(['GET', 'DELETE'])('%s never waits for a lookup', async (method) => {
    await start(false);
    const unknown = await send(method, 'ag_at_read', { sessionId: await session() });
    await unknown.body?.cancel();
    expect(unknown.status).toBe(200);
    expect(unknown.headers.get('x-altegio-user-id')).toBeNull();
    expect(profileRequests).toEqual([]);

    const sessionId = await session();
    await listTools(sessionId, 'ag_at_read');
    const known = await send(method, 'ag_at_read', { sessionId });
    await known.body?.cancel();
    expect(known.status).toBe(200);
    expect(known.headers.get('x-altegio-user-id')).toBe('42');
  });

  test('a stream dropped and reopened during a lookup is not a conflict', async () => {
    await start(false);
    const sessionId = await session();
    profileDelayMs = 200;
    const listed = listTools(sessionId, 'ag_at_read');
    await vi.waitFor(() => expect(profileRequests).toHaveLength(1));
    const dropped = new AbortController();
    const first = send('GET', 'ag_at_read', { sessionId, signal: dropped.signal }).then(
      (response) => response.status,
      () => 'no answer'
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    dropped.abort();
    expect(await first).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const reopened = await send('GET', 'ag_at_read', { sessionId });
    await reopened.body?.cancel();
    expect(reopened.status).toBe(200);
    await listed;
  });

  test('a client that leaves during the lookup of its initialize leaves no session behind', async () => {
    await start(false, undefined, {}, { maxSessions: 1 });
    profileDelayMs = 150;
    const gone = new AbortController();
    const abandoned = send('POST', 'ag_at_read', { body: INITIALIZE, signal: gone.signal }).catch(
      () => undefined
    );
    await vi.waitFor(() => expect(profileRequests).toHaveLength(1));
    gone.abort();
    await abandoned;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(Object.keys(created.transports)).toEqual([]);
    expect(await session()).toEqual(expect.any(String));
  });

  const deletion = JSON.stringify({
    jsonrpc: '2.0',
    id: 77,
    method: 'tools/call',
    params: {
      name: 'integrations_hub_delete_developer_account',
      arguments: deleteAccount('apply'),
    },
  });
  const cancellation = (requestId: number): Record<string, unknown> => ({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId },
  });
  const cancel = (
    sessionId: string,
    requestId: number,
    extra: Record<string, unknown> = {},
    token = 'ag_at_rw'
  ): Promise<Response> =>
    send('POST', token, {
      sessionId,
      body: JSON.stringify({ ...cancellation(requestId), ...extra }),
    });

  test.each([
    ['the identity lookup', 200, 0, profileRequests],
    ['the grant check', 0, 200, grantRequests],
  ])('a write cancelled during %s is never sent', async (_case, profile, grant, waiting) => {
    await start(true);
    const sessionId = await session();
    profileDelayMs = profile;
    grantDelayMs = grant;
    const write = send('POST', 'ag_at_rw', { sessionId, body: deletion });
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    expect((await cancel(sessionId, 77)).status).toBe(202);
    const response = await write;
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"isError":true');
    expect(v1Requests).toEqual([]);
  });

  test.each([
    ['another request', { params: { requestId: 78 } }, false, 202],
    ['the same id in another session', {}, true, 202],
    ['a message that is not JSON-RPC', { jsonrpc: undefined }, false, 400],
    ['a request instead of a notification', { id: 5 }, false, 200],
  ])('a cancellation of %s stops nothing', async (_case, extra, otherSession, status) => {
    await start(true);
    const sessionId = await session();
    const from = otherSession ? await session() : sessionId;
    grantDelayMs = 300;
    const write = send('POST', 'ag_at_rw', { sessionId, body: deletion });
    await vi.waitFor(() => expect(grantRequests).toHaveLength(1));
    const answered = await cancel(from, 77, extra);
    await answered.text();
    expect(answered.status).toBe(status);
    expect(v1Requests).toEqual([]);
    await (await write).text();
    expect(v1Requests).toEqual(['DELETE /api/v1/marketplace/developers/companies/3']);
  });

  test('cancelling one call of a refused batch does not make the rest of it run', async () => {
    await start(true);
    const sessionId = await session();
    grantDelayMs = 200;
    const other = { ...JSON.parse(deletion), id: 76 };
    const body = JSON.stringify([null, other, JSON.parse(deletion)]);
    const batch = send('POST', 'ag_at_rw', { sessionId, body });
    await vi.waitFor(() => expect(grantRequests).toHaveLength(1));
    await cancel(sessionId, 76);
    expect((await batch).status).toBe(400);
    expect(v1Requests).toEqual([]);
  });

  test('a refused token is still answered with 401 when its call was cancelled', async () => {
    await start(true);
    const sessionId = await session();
    grantDelayMs = 200;
    const write = send('POST', 'ag_at_expired', { sessionId, body: deletion });
    await vi.waitFor(() => expect(grantRequests).toHaveLength(1));
    expect((await cancel(sessionId, 77, {}, 'ag_at_expired')).status).toBe(202);
    const response = await write;
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('invalid_token');
  });

  test('a cancellation that comes in a batch does not wait for a lookup either', async () => {
    await start(true);
    const sessionId = await session();
    grantDelayMs = 100;
    const write = send('POST', 'ag_at_rw', { sessionId, body: deletion });
    await vi.waitFor(() => expect(grantRequests).toHaveLength(1));
    profileDelayMs = 300;
    const body = JSON.stringify([cancellation(77), { jsonrpc: '2.0', id: 6, method: 'ping' }]);
    const batch = await send('POST', 'ag_at_refreshed', { sessionId, body });
    expect(batch.status).toBe(200);
    await batch.text();
    await (await write).text();
    expect(v1Requests).toEqual([]);
    expect(profileRequests).toHaveLength(1);
  });

  test('a cancellation does not wait for a lookup of its own', async () => {
    await start(true);
    const sessionId = await session();
    expect((await cancel(sessionId, 77)).status).toBe(202);
    expect(profileRequests).toEqual([]);
  });

  test('an error outside the MCP route names nobody', async () => {
    await start(false);
    await listTools(await session(), 'ag_at_read');
    const response = await fetch(url.replace('/mcp', '/health'), {
      method: 'POST',
      headers: { ...headers, 'x-altegio-user-token': 'ag_at_read' },
      body: '{',
    });
    expect(response.status).toBe(400);
    expect(response.headers.get('x-altegio-user-id')).toBeNull();
  });

  test.each([
    ['a request without a token', undefined, {}],
    ['a token that is not an Altegio access token', 'ag_pk_personal', {}],
    ['a server without the partner token', 'ag_at_read', { ALTEGIO_PARTNER_TOKEN: undefined }],
  ])('%s is not looked up', async (_case, token, overrides) => {
    await start(false, undefined, overrides);
    const response = await listTools(await session(), token);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-altegio-user-id')).toBeNull();
    expect(profileRequests).toEqual([]);
  });
});

describe('refusedTokenChallenge', () => {
  test.each([
    [
      'https://mcp.alteg.io/integrations-hub',
      'mcp.alteg.io',
      'https://mcp.alteg.io/.well-known/oauth-protected-resource/integrations-hub',
    ],
    [
      'https://mcp.alteg.io/integrations-hub/',
      'mcp.alteg.io',
      'https://mcp.alteg.io/.well-known/oauth-protected-resource/integrations-hub',
    ],
    [
      'http://localhost:8094',
      'localhost:8094',
      'http://localhost:8094/.well-known/oauth-protected-resource',
    ],
  ])('for %s names realm %s and %s', (base, realm, metadata) => {
    expect(refusedTokenChallenge(base)).toBe(
      `Bearer realm="${realm}", error="invalid_token", resource_metadata="${metadata}", error_description="Sign in with Altegio again"`
    );
  });

  test('the default public address is the production Hub route', () => {
    expect(loadConfig({}).MCP_PUBLIC_BASE_URL).toBe('https://mcp.alteg.io/integrations-hub');
  });
});
