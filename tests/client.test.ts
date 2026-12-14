import { afterEach, describe, expect, test, vi } from 'vitest';
import { MarketplaceClient } from '../src/client.js';
import { runWithContext } from '../src/context.js';
import { MarketplaceError, safeError } from '../src/errors.js';
import { testConfig } from './helpers.js';

describe('MarketplaceClient', () => {
  afterEach(() => vi.restoreAllMocks());

  test('uses the request-scoped user token without putting it in the URL', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    const client = new MarketplaceClient(testConfig);
    await runWithContext({ userToken: 'caller-token' }, () =>
      client.request('/marketplace/developers/companies', { lane: 'user' })
    );
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).not.toContain('caller-token');
    expect(new Headers(init?.headers).get('authorization')).toBe(
      'Bearer partner-test-token, User caller-token'
    );
  });

  test('partner lane never adds a user token', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));
    const client = new MarketplaceClient({ ...testConfig, ALTEGIO_USER_TOKEN: 'stored-user' });
    await client.request('/marketplace/partner/callback', { lane: 'partner', host: 'app' });
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get('authorization')).toBe(
      'Bearer partner-test-token'
    );
  });

  test('partner lane can use an owned developer-account token', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));
    const client = new MarketplaceClient(testConfig);
    await client.request('/marketplace/partner/callback', {
      lane: 'partner',
      host: 'app',
      partnerToken: 'account-partner-token',
    });
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get('authorization')).toBe(
      'Bearer account-partner-token'
    );
  });

  test('extracts a partner token from a developer account relationship', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [{ id: 3, partner_system: { data: { token: 'account-partner-token' } } }],
        }),
        { status: 200 }
      )
    );
    const client = new MarketplaceClient({ ...testConfig, ALTEGIO_USER_TOKEN: 'user-token' });
    await expect(client.partnerTokenForAccount(3)).resolves.toBe('account-partner-token');
  });

  test('upstream error details are bounded to the parsed response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ success: false, meta: { message: 'denied' } }), {
        status: 403,
      })
    );
    await expect(
      new MarketplaceClient(testConfig).request('/private', { lane: 'partner' })
    ).rejects.toMatchObject({ status: 403, details: { message: 'denied' } });
  });

  test('user lane without a partner token names the v1 requirement', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    const client = new MarketplaceClient({ ...testConfig, ALTEGIO_PARTNER_TOKEN: undefined });
    await expect(
      runWithContext({ userToken: 'caller-token' }, () =>
        client.request('/marketplace/developers/companies', { lane: 'user' })
      )
    ).rejects.toMatchObject({
      message: 'ALTEGIO_PARTNER_TOKEN is required for v1 tools.',
      status: 500,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('MarketplaceClient v3 lane', () => {
  afterEach(() => vi.restoreAllMocks());

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), { status, headers });

  test('sends only the caller token as a bearer to the v3 base', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      json({ object: 'list', data: [], has_more: false, next_cursor: null }, 200, {
        'x-request-id': 'req_1',
        'ratelimit-policy': '600;w=60',
        'ratelimit-remaining': '599',
        'ratelimit-reset': '60',
      })
    );
    const client = new MarketplaceClient(testConfig);
    const response = await runWithContext({ userToken: 'ag_at_x' }, () =>
      client.requestV3('/developers/3/marketplace_apps', { query: { limit: 10 } })
    );
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(
      'https://api.example.test/api/v3/developers/3/marketplace_apps?limit=10'
    );
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer ag_at_x');
    expect(headers.get('accept')).toBe('application/json');
    expect(response).toEqual({
      status: 200,
      body: { object: 'list', data: [], has_more: false, next_cursor: null },
      requestId: 'req_1',
      rateLimit: { policy: '600;w=60', remaining: '599', reset: '60' },
    });
  });

  test('PATCH sends the merge-patch content type', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ id: 9 }));
    const client = new MarketplaceClient(testConfig);
    await runWithContext({ userToken: 'ag_at_x' }, () =>
      client.requestV3('/developers/3/marketplace_apps/9', {
        method: 'PATCH',
        body: { title: 'New title' },
        contentType: 'application/merge-patch+json',
      })
    );
    const init = fetchMock.mock.calls[0]![1]!;
    expect(init.method).toBe('PATCH');
    expect(new Headers(init.headers).get('content-type')).toBe('application/merge-patch+json');
    expect(init.body).toBe('{"title":"New title"}');
  });

  test('POST with a body defaults to JSON', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ id: 9 }, 201));
    const client = new MarketplaceClient(testConfig);
    await runWithContext({ userToken: 'ag_at_x' }, () =>
      client.requestV3('/developers/3/marketplace_apps', { method: 'POST', body: {} })
    );
    const init = fetchMock.mock.calls[0]![1]!;
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
    expect(init.body).toBe('{}');
  });

  test('problem+json becomes a MarketplaceError with problem fields', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      json(
        {
          type: 'https://developer.alteg.io/problems/missing-scope',
          title: 'Missing scope',
          status: 403,
          code: 'missing_scope',
          detail: 'The token lacks marketplace_apps:write.',
          instance: 'req_403',
          errors: [],
        },
        403,
        { 'content-type': 'application/problem+json', 'x-request-id': 'req_403' }
      )
    );
    const client = new MarketplaceClient(testConfig);
    const error = await runWithContext({ userToken: 'ag_at_x' }, () =>
      client.requestV3('/developers/3/marketplace_apps', { method: 'POST', body: {} })
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MarketplaceError);
    expect(error).toMatchObject({
      status: 403,
      retryable: false,
      requestId: 'req_403',
      problem: {
        type: 'https://developer.alteg.io/problems/missing-scope',
        title: 'Missing scope',
        code: 'missing_scope',
        detail: 'The token lacks marketplace_apps:write.',
        instance: 'req_403',
        errors: [],
      },
    });
    expect(safeError(error)).toMatchObject({
      status: 403,
      problem: { code: 'missing_scope' },
      retryable: false,
      request_id: 'req_403',
    });
  });

  test.each([429, 503])(
    '%s is retryable and keeps Retry-After and X-Request-Id',
    async (status) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        json(
          { type: 'about:blank', title: 'Busy', status, code: 'busy', instance: 'req_busy' },
          status,
          {
            'retry-after': '7',
            'x-request-id': 'req_busy',
          }
        )
      );
      const client = new MarketplaceClient(testConfig);
      const error = await runWithContext({ userToken: 'ag_at_x' }, () =>
        client.requestV3('/marketplace_app_scopes', {})
      ).catch((caught: unknown) => caught);
      expect(error).toMatchObject({
        status,
        retryable: true,
        retryAfter: '7',
        requestId: 'req_busy',
      });
      expect(safeError(error)).toMatchObject({ retryable: true, retry_after: '7' });
    }
  );

  test('a non-problem error body stays in details', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html>bad gateway</html>', { status: 502 })
    );
    const client = new MarketplaceClient(testConfig);
    const error = await runWithContext({ userToken: 'ag_at_x' }, () =>
      client.requestV3('/marketplace_app_scopes', {})
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      status: 502,
      retryable: true,
      problem: undefined,
      details: { message: '<html>bad gateway</html>' },
    });
  });

  test('request() on the v3 lane goes through the v3 path and returns the body', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(json({ object: 'scope_catalog' }));
    const client = new MarketplaceClient(testConfig);
    const body = await runWithContext({ userToken: 'ag_at_x' }, () =>
      client.request('/marketplace_app_scopes', { lane: 'v3' })
    );
    expect(body).toEqual({ object: 'scope_catalog' });
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get('authorization')).toBe(
      'Bearer ag_at_x'
    );
  });

  test('without a user token it refuses before any request', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    const client = new MarketplaceClient(testConfig);
    await expect(client.requestV3('/marketplace_app_scopes', {})).rejects.toMatchObject({
      status: 401,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('works without a partner token', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ object: 'scope_catalog', groups: [] }));
    const client = new MarketplaceClient({
      ...testConfig,
      ALTEGIO_PARTNER_TOKEN: undefined,
      ALTEGIO_USER_TOKEN: 'ag_pk_stdio',
    });
    await expect(client.requestV3('/marketplace_app_scopes', {})).resolves.toMatchObject({
      status: 200,
    });
  });
});

describe('accessibleResources', () => {
  afterEach(() => vi.restoreAllMocks());

  test.each([
    ['https://api.example.test/api/v3', 'https://api.example.test/oauth/accessible-resources'],
    ['https://api.example.test/api/v3/', 'https://api.example.test/oauth/accessible-resources'],
    [
      'https://wt.altegio.local:8443/api/v3',
      'https://wt.altegio.local:8443/oauth/accessible-resources',
    ],
  ])('with the v3 base %s the list is asked at %s', async (base, expected) => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ object: 'list', data: [] })));
    const client = new MarketplaceClient({ ...testConfig, ALTEGIO_API_V3_BASE: base });
    const answer = await runWithContext({ userToken: 'ag_at_x' }, () =>
      client.accessibleResources()
    );
    expect(answer).toMatchObject({ status: 200, body: { object: 'list', data: [] } });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe(expected);
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(new Headers(init!.headers).get('authorization')).toBe('Bearer ag_at_x');
  });
});
