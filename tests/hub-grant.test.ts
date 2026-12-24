import { once } from 'node:events';
import {
  createServer as createHttpServer,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { MarketplaceClient } from '../src/client.js';
import { createServer } from '../src/server.js';
import { requestContext, runWithContext } from '../src/context.js';
import { MarketplaceError } from '../src/errors.js';
import { HubGrantGate, SIGN_IN_EXPIRED } from '../src/hub-grant.js';
import { FakeClient, testConfig } from './helpers.js';

function problem(status: number, code: string, retryAfter?: string): MarketplaceError {
  return new MarketplaceError(`Altegio request failed (${status})`, status, undefined, {
    problem: { code },
    retryable: status === 429 || status >= 500,
    retryAfter,
  });
}

const NO_ACCESS =
  'This connection has no Integrations Hub access. Sign in again through the Integrations Hub MCP server.';
const READ_ONLY = 'This connection can read the Integrations Hub but cannot change it.';
const READ = 'marketplace_apps:read';
const WRITE = 'marketplace_apps:write';

const resource = (type: string, id: number, scopes: unknown): Record<string, unknown> => ({
  object: 'accessible_resource',
  type,
  id,
  name: `${type} ${id}`,
  main_chain_id: null,
  scopes,
});
const list = (...data: unknown[]): { status: number; body: unknown } => ({
  status: 200,
  body: { object: 'list', data },
});
const member = (...scopes: string[]): Record<string, unknown> =>
  resource('developer_member', 501, scopes);
const as = <T>(token: string, run: () => Promise<T>): Promise<T> =>
  runWithContext({ userToken: token }, run);

function setup(answer: unknown): { client: FakeClient; gate: HubGrantGate } {
  const client = new FakeClient();
  client.accessible = answer;
  return { client, gate: new HubGrantGate(client) };
}

describe('HubGrantGate', () => {
  test('both scopes pass read and write with one list request each', async () => {
    const { client, gate } = setup(list(member(READ, WRITE)));
    await as('ag_at_a', () => gate.assert('read'));
    await as('ag_at_a', () => gate.assert('write'));
    expect(client.accessibleCalls).toBe(2);
    expect(client.v3Calls).toEqual([]);
    expect(client.calls).toEqual([]);
  });

  test('the read scope alone passes read and refuses write', async () => {
    const { gate } = setup(list(member(READ)));
    await as('ag_at_a', () => gate.assert('read'));
    await expect(as('ag_at_a', () => gate.assert('write'))).rejects.toMatchObject({
      status: 403,
      message: READ_ONLY,
    });
  });

  test('the write scope alone passes write and refuses read, as the API gate does', async () => {
    const { gate } = setup(list(member(WRITE)));
    await as('ag_at_a', () => gate.assert('write'));
    await expect(as('ag_at_a', () => gate.assert('read'))).rejects.toMatchObject({
      status: 403,
      message: NO_ACCESS,
    });
  });

  test.each([
    ['an empty list', list()],
    [
      'a /pro token: Locations and chains only',
      list(
        resource('chain', 7, ['locations:read']),
        resource('location', 12, ['bookings:read', 'bookings:write']),
        resource('location', 13, [READ, WRITE])
      ),
    ],
  ])('%s has no Hub access', async (_label, answer) => {
    const { gate } = setup(answer);
    for (const need of ['read', 'write'] as const)
      await expect(as('ag_at_pro', () => gate.assert(need))).rejects.toMatchObject({
        status: 403,
        message: NO_ACCESS,
      });
  });

  test('other resources, unknown types and unknown scopes are skipped', async () => {
    const { gate } = setup(
      list(
        resource('chain', 7, ['locations:read']),
        resource('location', 12, ['bookings:read']),
        resource('galaxy', 1, [READ, WRITE]),
        null,
        'text',
        resource('developer_member', 502, 'marketplace_apps:write'),
        resource('developer_member', 501, [READ, 'future:scope', 7])
      )
    );
    await as('ag_at_a', () => gate.assert('read'));
    await expect(as('ag_at_a', () => gate.assert('write'))).rejects.toMatchObject({
      message: READ_ONLY,
    });
  });

  test('401 stays 401 and tells the caller to sign in again', async () => {
    const { gate } = setup(problem(401, 'invalid_token'));
    for (const need of ['read', 'write'] as const)
      await expect(as('ag_at_a', () => gate.assert(need))).rejects.toMatchObject({
        status: 401,
        message: SIGN_IN_EXPIRED,
      });
    await expect(gate.scopes('ag_at_a')).rejects.toMatchObject({ status: 401 });
  });

  test('scopes the HTTP layer already fetched are used without another request', async () => {
    const { client, gate } = setup(list(member(READ, WRITE)));
    const hubGrant = Promise.resolve(new Set([READ]));
    await runWithContext({ userToken: 'ag_at_a', hubGrant }, () => gate.assert('read'));
    await expect(
      runWithContext({ userToken: 'ag_at_a', hubGrant }, () => gate.assert('write'))
    ).rejects.toMatchObject({ message: READ_ONLY });
    expect(client.accessibleCalls).toBe(0);
  });

  test.each([
    ['429', problem(429, 'rate_limited', '7'), '7'],
    ['408', problem(408, 'request_timeout'), undefined],
    ['500', problem(500, 'internal_error'), undefined],
    ['503', problem(503, 'unavailable', '30'), '30'],
    ['a network failure', new TypeError('fetch failed'), undefined],
    ['a timeout', new DOMException('The operation timed out.', 'TimeoutError'), undefined],
  ])('%s on the list fails closed as retryable', async (_label, answer, retryAfter) => {
    const { client, gate } = setup(answer);
    for (const need of ['read', 'write'] as const) {
      const error = (await as('ag_at_a', () => gate.assert(need)).catch(
        (caught: unknown) => caught
      )) as MarketplaceError;
      expect(error).toBeInstanceOf(MarketplaceError);
      expect(error.status).toBe(503);
      expect(error.retryable).toBe(true);
      expect(error.retryAfter).toBe(retryAfter);
      expect(error.message).toBe(
        'Could not verify Integrations Hub access right now; retry the call.'
      );
    }
    expect(client.v3Calls).toEqual([]);
  });

  test.each([
    ['403 missing_scope', problem(403, 'missing_scope'), 'answered 403 missing_scope'],
    ['404', problem(404, 'resource_not_found'), 'answered 404 resource_not_found'],
  ])('%s on the list is refused, not retried', async (_label, answer, text) => {
    const { gate } = setup(answer);
    const error = (await as('ag_at_a', () => gate.assert('read')).catch(
      (caught: unknown) => caught
    )) as MarketplaceError;
    expect(error.status).toBe(403);
    expect(error.retryable).toBeFalsy();
    expect(error.message).toContain(text);
  });

  test.each([
    ['no body', { status: 200, body: null }],
    ['another object', { status: 200, body: { object: 'scope_catalog', data: [member(READ)] } }],
    ['data that is not an array', { status: 200, body: { object: 'list', data: member(READ) } }],
    ['a bare array', { status: 200, body: [member(READ, WRITE)] }],
    ['a success that is not 200', { status: 204, body: { object: 'list', data: [member(READ)] } }],
  ])('%s is an API fault, not a grant', async (_label, answer) => {
    const { gate } = setup(answer);
    await expect(as('ag_at_a', () => gate.assert('read'))).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining('without the list of accessible resources'),
    });
  });

  test('nothing is remembered: a withdrawn grant stops the next call, a new one works at once', async () => {
    const { client, gate } = setup(list(member(READ, WRITE)));
    await as('ag_at_a', () => gate.assert('write'));
    client.accessible = list(member(READ));
    await expect(as('ag_at_a', () => gate.assert('write'))).rejects.toMatchObject({
      message: READ_ONLY,
    });
    client.accessible = list();
    await expect(as('ag_at_a', () => gate.assert('read'))).rejects.toMatchObject({
      message: NO_ACCESS,
    });
    client.accessible = problem(503, 'unavailable');
    await expect(as('ag_at_a', () => gate.assert('read'))).rejects.toMatchObject({ status: 503 });
    client.accessible = list(member(READ, WRITE));
    await as('ag_at_a', () => gate.assert('write'));
    expect(client.accessibleCalls).toBe(5);
  });

  test('overlapping calls of one token share one request; the next call asks again', async () => {
    let release!: (answer: unknown) => void;
    const { client, gate } = setup(
      (): Promise<unknown> => new Promise((resolve) => (release = resolve))
    );
    const calls = [
      as('ag_at_a', () => gate.assert('read')),
      as('ag_at_a', () => gate.assert('write')),
      as('ag_at_a', () => gate.assert('write')),
    ];
    await Promise.resolve();
    release(list(member(READ)));
    const outcomes = await Promise.allSettled(calls);
    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      'fulfilled',
      'rejected',
      'rejected',
    ]);
    expect(client.accessibleCalls).toBe(1);
    client.accessible = list(member(READ, WRITE));
    await as('ag_at_a', () => gate.assert('write'));
    expect(client.accessibleCalls).toBe(2);
  });

  test('a cancelled call does not fail the call that shares its request', async () => {
    let release!: (answer: unknown) => void;
    const signals: Array<AbortSignal | undefined> = [];
    const client = new FakeClient();
    client.accessible = (): Promise<unknown> => new Promise((resolve) => (release = resolve));
    const accessibleResources = client.accessibleResources.bind(client);
    vi.spyOn(client, 'accessibleResources').mockImplementation(async () => {
      signals.push(requestContext()?.signal);
      return accessibleResources();
    });
    const gate = new HubGrantGate(client);
    const cancelled = new AbortController();
    const first = runWithContext({ userToken: 'ag_at_a', signal: cancelled.signal }, () =>
      gate.assert('read')
    );
    const second = as('ag_at_a', () => gate.assert('read'));
    cancelled.abort();
    await new Promise((resolve) => setImmediate(resolve));
    release(list(member(READ)));
    await expect(second).resolves.toBeUndefined();
    await expect(first).resolves.toBeUndefined();
    expect(signals).toEqual([undefined]);
  });

  test('two tokens are asked separately and judged by their own answers', async () => {
    const client = new FakeClient();
    const tokens: Array<string | undefined> = [];
    client.accessible = (): unknown => {
      const token = requestContext()?.userToken;
      tokens.push(token);
      return token === 'ag_at_rw' ? list(member(READ, WRITE)) : list(member(READ));
    };
    const gate = new HubGrantGate(client);
    const [allowed, refused] = await Promise.allSettled([
      as('ag_at_rw', () => gate.assert('write')),
      as('ag_at_read', () => gate.assert('write')),
    ]);
    expect(allowed.status).toBe('fulfilled');
    expect(refused.status).toBe('rejected');
    expect(tokens.sort()).toEqual(['ag_at_read', 'ag_at_rw']);
  });

  test('a call without a token is refused before any request', async () => {
    const { client, gate } = setup(list(member(READ, WRITE)));
    await expect(gate.assert('read')).rejects.toMatchObject({ status: 401 });
    expect(client.accessibleCalls).toBe(0);
  });

  describe('against a real HTTP answer', () => {
    let api: HttpServer;
    let origin: string;
    const seen: Array<{ url?: string; authorization?: string }> = [];
    let answer: (response: ServerResponse) => void;
    beforeEach(async () => {
      seen.length = 0;
      api = createHttpServer((request, response) => {
        seen.push({ url: request.url, authorization: request.headers.authorization });
        if (request.url === '/oauth/accessible-resources') return answer(response);
        response.writeHead(200, { 'content-type': 'text/html' }).end('<html>Sign in</html>');
      });
      api.listen(0, '127.0.0.1');
      await once(api, 'listening');
      origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    });
    afterEach(() => new Promise<void>((resolve) => api.close(() => resolve())));
    const gate = (): HubGrantGate =>
      new HubGrantGate(
        new MarketplaceClient({ ...testConfig, ALTEGIO_API_V3_BASE: `${origin}/api/v3` })
      );

    test('the list is asked on the API host root with the caller token', async () => {
      answer = (response): void =>
        void response
          .writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          .end(JSON.stringify(list(member(READ, WRITE)).body));
      await as('ag_at_a', () => gate().assert('write'));
      expect(seen).toEqual([
        { url: '/oauth/accessible-resources', authorization: 'Bearer ag_at_a' },
      ]);
    });

    test('a redirect is not followed and is not a grant', async () => {
      // A redirect to a sign-in page that answers 200, as a routing fault could produce.
      answer = (response): void => void response.writeHead(302, { location: '/login' }).end();
      await expect(as('ag_at_a', () => gate().assert('read'))).rejects.toMatchObject({
        status: 403,
        message: expect.stringContaining('answered 302'),
      });
      expect(seen.map((request) => request.url)).toEqual(['/oauth/accessible-resources']);
    });
  });
});

describe('Hub grant gate wiring', () => {
  test('stdio calls are never gated even with the flag on', async () => {
    const server = createServer({
      ...testConfig,
      ALTEGIO_USER_TOKEN: 'ag_pk_stdio',
      INTEGRATIONS_HUB_REQUIRE_HUB_GRANT: true,
    });
    const client = new Client({ name: 'stdio-gate', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ success: true, data: [] })));
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      await client.callTool({ name: 'integrations_hub_list_developer_accounts', arguments: {} });
      expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([
        'https://api.example.test/api/v1/marketplace/developers/companies',
      ]);
    } finally {
      vi.restoreAllMocks();
      await client.close();
      await server.close();
    }
  });
});
