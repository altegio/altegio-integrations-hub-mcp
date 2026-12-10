import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { feedbackLog } from '../src/feedback.js';
import { createApp } from '../src/http-server.js';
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

  async function start(flag: boolean): Promise<void> {
    created = createApp({ ...testConfig, INTEGRATIONS_HUB_REQUIRE_HUB_GRANT: flag });
    server = created.app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  }

  beforeEach(() => {
    v1Requests.length = 0;
    v3Requests.length = 0;
    const nativeFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const target = String(input);
      const authorization = new Headers(init?.headers).get('authorization') ?? '';
      if (target.startsWith(testConfig.ALTEGIO_API_V3_BASE)) {
        const path = new URL(target).pathname.replace('/api/v3', '');
        v3Requests.push(`${init?.method ?? 'GET'} ${path} ${authorization}`);
        if (path === '/marketplace_app_scopes')
          return new Response(JSON.stringify({ object: 'scope_catalog', groups: [] }));
        const canWrite = authorization === 'Bearer ag_at_rw';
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

  test('a read-only token cannot run a v1 write in apply and no v1 request is sent', async () => {
    await start(true);
    const text = await call(
      await session(),
      'ag_at_read',
      'integrations_hub_delete_developer_account',
      deleteAccount('apply')
    );
    expect(text).toContain('can read the Integrations Hub but cannot change it');
    expect(v1Requests).toEqual([]);
    expect(v3Requests.map((line) => line.split(' ').slice(0, 2).join(' '))).toEqual([
      'GET /marketplace_app_scopes',
      'POST /developers/3/marketplace_apps',
    ]);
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
    expect(v3Requests.map((line) => line.split(' ').slice(0, 2).join(' '))).toEqual([
      'GET /marketplace_app_scopes',
    ]);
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

  test('a grant proven in one session is reused by another session of the same caller', async () => {
    await start(true);
    await call(await session(), 'ag_at_read', 'integrations_hub_list_developer_accounts', {});
    await call(await session(), 'ag_at_read', 'integrations_hub_list_developer_accounts', {});
    expect(v3Requests).toHaveLength(1);
    expect(v1Requests).toHaveLength(2);
  });

  test('the version question reaches a host that only POSTs, on the stream of its own call', async () => {
    await start(false);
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
          clientInfo: { name: 'post-only', version: '1' },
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

    // No GET stream is opened: a question sent to it would never arrive.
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
              app_version: 'v3',
              app: { title: 'Smart Reminders' },
              idempotency_key: 'post-only-host',
            },
          },
        }),
      });
      const events = sseMessages(stream);
      const question = (await events.next()).value as { id: number; method: string };
      expect(question.method).toBe('elicitation/create');
      await (
        await fetch(url, {
          method: 'POST',
          headers: own,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: question.id,
            result: { action: 'accept', content: { app_version: 'v3' } },
          }),
        })
      ).text();
      const answer = (await events.next()).value as { id: number };
      expect(answer.id).toBe(2);
      expect(v3Requests.map((line) => line.split(' ').slice(0, 2).join(' '))).toContain(
        'GET /developers/3/marketplace_apps'
      );
    } finally {
      clearTimeout(timer);
      abort.abort();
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
  });

  test('with the flag off no probe is sent', async () => {
    await start(false);
    await call(
      await session(),
      'ag_at_read',
      'integrations_hub_delete_developer_account',
      deleteAccount('apply')
    );
    expect(v3Requests).toEqual([]);
    expect(v1Requests).toEqual(['DELETE /api/v1/marketplace/developers/companies/3']);
  });
});
