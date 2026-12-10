import { describe, expect, test, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createServer } from '../src/server.js';
import { runWithContext } from '../src/context.js';
import { MarketplaceError } from '../src/errors.js';
import { HubGrantGate } from '../src/hub-grant.js';
import { FakeClient, testConfig } from './helpers.js';

function problem(status: number, code: string): MarketplaceError {
  return new MarketplaceError(`Altegio request failed (${status})`, status, undefined, {
    problem: { code },
    retryable: status === 429 || status >= 500,
  });
}

const READ = 'GET /marketplace_app_scopes';
const write = (id: number): string => `POST /developers/${id}/marketplace_apps`;
const as = <T>(token: string, run: () => Promise<T>): Promise<T> =>
  runWithContext({ userToken: token }, run);

function setup(options: ConstructorParameters<typeof HubGrantGate>[1] = {}): {
  client: FakeClient;
  gate: HubGrantGate;
} {
  const client = new FakeClient();
  client.v3Responses.set(READ, { status: 200, body: { object: 'scope_catalog' } });
  client.v3Responses.set(write(8), problem(422, 'validation_failed'));
  client.v3Responses.set(write(1), problem(404, 'resource_not_found'));
  return { client, gate: new HubGrantGate(client, options) };
}

describe('HubGrantGate', () => {
  test('read passes on a 200 scope catalog', async () => {
    const { client, gate } = setup();
    await as('ag_at_a', () => gate.assert('read'));
    expect(client.v3Calls.map((call) => [call.options.method ?? 'GET', call.path])).toEqual([
      ['GET', '/marketplace_app_scopes'],
    ]);
  });

  test.each([
    ['404', problem(404, 'resource_not_found')],
    ['403 missing_scope', problem(403, 'missing_scope')],
    ['401', problem(401, 'invalid_token')],
  ])('read refuses on %s', async (_label, answer) => {
    const { client, gate } = setup();
    client.v3Responses.set(READ, answer);
    await expect(as('ag_at_a', () => gate.assert('read'))).rejects.toMatchObject({
      status: 403,
      message:
        'This connection has no Integrations Hub access. Sign in again through the Integrations Hub MCP server.',
    });
  });

  test.each([
    [8, 'validation_failed (member)'],
    [1, 'resource_not_found (not a member)'],
  ])('write passes when the probe on account %s answers %s', async (id) => {
    const { client, gate } = setup();
    await as('ag_at_a', () => gate.assert('write', id));
    expect(client.v3Calls.map((call) => [call.options.method ?? 'GET', call.path])).toEqual([
      ['GET', '/marketplace_app_scopes'],
      ['POST', `/developers/${id}/marketplace_apps`],
    ]);
    expect(client.v3Calls[1]!.options.body).toEqual({});
  });

  test('write refuses on 403 missing_scope', async () => {
    const { client, gate } = setup();
    client.v3Responses.set(write(8), problem(403, 'missing_scope'));
    await expect(as('ag_at_a', () => gate.assert('write', 8))).rejects.toMatchObject({
      status: 403,
      message: 'This connection can read the Integrations Hub but cannot change it.',
    });
  });

  test('the write probe is not sent when the read probe fails', async () => {
    const { client, gate } = setup();
    client.v3Responses.set(READ, problem(404, 'resource_not_found'));
    await expect(as('ag_at_a', () => gate.assert('write', 8))).rejects.toMatchObject({
      status: 403,
    });
    expect(client.v3Calls.map((call) => call.options.method ?? 'GET')).toEqual(['GET']);
  });

  test.each([undefined, 0, -3, 2.5])('account %s is probed as id 1', async (id) => {
    const { client, gate } = setup();
    await as('ag_at_a', () => gate.assert('write', id));
    expect(client.v3Calls.at(-1)!.path).toBe('/developers/1/marketplace_apps');
  });

  test.each([
    ['read', READ],
    ['write', write(8)],
  ] as const)(
    'a 503 on the %s probe fails closed as retryable and is not cached',
    async (need, key) => {
      const { client, gate } = setup();
      client.v3Responses.set(key, problem(503, 'dependency_unavailable'));
      const error = await as('ag_at_a', () => gate.assert(need, 8)).catch(
        (caught: unknown) => caught
      );
      expect(error).toBeInstanceOf(MarketplaceError);
      expect(error).toMatchObject({ status: 503, retryable: true });
      client.v3Responses.set(
        key,
        key === READ ? { status: 200, body: {} } : problem(422, 'validation_failed')
      );
      const before = client.v3Calls.length;
      await as('ag_at_a', () => gate.assert(need, 8));
      expect(client.v3Calls.length).toBeGreaterThan(before);
    }
  );

  test('a network failure fails closed as retryable', async () => {
    const { client, gate } = setup();
    client.v3Responses.set(READ, new TypeError('fetch failed'));
    await expect(as('ag_at_a', () => gate.assert('read'))).rejects.toMatchObject({
      status: 503,
      retryable: true,
    });
  });

  test('a write probe the API accepts switches writes off for the process and is never sent again', async () => {
    const { client, gate } = setup();
    const log = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      client.v3Responses.set(write(8), { status: 201, body: { id: 77 } });
      const first = await as('ag_at_a', () => gate.assert('write', 8)).catch((error) => error);
      expect(first).toMatchObject({ status: 500 });
      expect(first.retryable).not.toBe(true);
      expect(first.message).toMatch(/operator/i);

      client.v3Responses.set(write(8), problem(422, 'validation_failed'));
      const before = client.v3Calls.filter((call) => call.options.method === 'POST').length;
      await expect(as('ag_at_b', () => gate.assert('write', 8))).rejects.toMatchObject({
        status: 500,
      });
      await as('ag_at_b', () => gate.assert('read'));
      expect(client.v3Calls.filter((call) => call.options.method === 'POST')).toHaveLength(before);

      const lines = log.mock.calls.map(([line]) => String(line));
      expect(lines.filter((line) => line.includes('hub_grant_write_probe_accepted'))).toHaveLength(
        1
      );
      expect(lines.join('')).toContain('"account_id":8');
      expect(lines.join('')).not.toContain('ag_at_a');
    } finally {
      log.mockRestore();
    }
  });

  test.each([
    ['read', READ, 403, 'permission_denied'],
    ['write', write(8), 400, 'bad_request'],
  ] as const)(
    'a %s probe refused with a lasting 4xx is reported without "retry"',
    async (need, key, status, code) => {
      const { client, gate } = setup();
      client.v3Responses.set(key, problem(status, code));
      const error = await as('ag_at_a', () => gate.assert(need, 8)).catch((caught) => caught);
      expect(error).toMatchObject({ status: 403, problem: { code } });
      expect(error.retryable).not.toBe(true);
      expect(error.message).not.toMatch(/retry/i);
    }
  );

  test('a probe timed out by the API (408) stays retryable', async () => {
    const { client, gate } = setup();
    client.v3Responses.set(READ, problem(408, 'request_timeout'));
    await expect(as('ag_at_a', () => gate.assert('read'))).rejects.toMatchObject({
      status: 503,
      retryable: true,
    });
  });

  test('a cached grant makes no request within the TTL and re-probes after it', async () => {
    let now = 1_000;
    const { client, gate } = setup({ ttlMs: 60_000, now: () => now });
    await as('ag_at_a', () => gate.assert('write', 8));
    await as('ag_at_a', () => gate.assert('write', 8));
    await as('ag_at_a', () => gate.assert('read'));
    expect(client.v3Calls).toHaveLength(2);
    now += 60_001;
    await as('ag_at_a', () => gate.assert('read'));
    expect(client.v3Calls).toHaveLength(3);
  });

  test('refusals are not cached', async () => {
    const { client, gate } = setup();
    client.v3Responses.set(READ, problem(404, 'resource_not_found'));
    await expect(as('ag_at_a', () => gate.assert('read'))).rejects.toBeDefined();
    await expect(as('ag_at_a', () => gate.assert('read'))).rejects.toBeDefined();
    expect(client.v3Calls).toHaveLength(2);
  });

  test('the oldest entry is evicted above maxEntries', async () => {
    const { client, gate } = setup({ maxEntries: 2 });
    for (const token of ['ag_at_a', 'ag_at_b', 'ag_at_c'])
      await as(token, () => gate.assert('read'));
    expect(client.v3Calls).toHaveLength(3);
    await as('ag_at_c', () => gate.assert('read'));
    expect(client.v3Calls).toHaveLength(3);
    await as('ag_at_a', () => gate.assert('read'));
    expect(client.v3Calls).toHaveLength(4);
  });

  test('two tokens in one process are probed separately', async () => {
    const { client, gate } = setup();
    client.v3Responses.set(write(8), () => problem(403, 'missing_scope'));
    await as('ag_at_a', () => gate.assert('read'));
    await as('ag_at_b', () => gate.assert('read'));
    expect(client.v3Calls).toHaveLength(2);
    await expect(as('ag_at_b', () => gate.assert('write', 8))).rejects.toMatchObject({
      status: 403,
    });
  });

  test('a call without a token is refused before any probe', async () => {
    const { client, gate } = setup();
    await expect(runWithContext({}, () => gate.assert('read'))).rejects.toMatchObject({
      status: 401,
    });
    expect(client.v3Calls).toHaveLength(0);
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
