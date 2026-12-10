import { afterEach, describe, expect, test, vi } from 'vitest';
import { MarketplaceClient } from '../src/client.js';
import { runWithContext } from '../src/context.js';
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

  test('omits credentials on public review requests', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));
    const client = new MarketplaceClient({ ...testConfig, ALTEGIO_USER_TOKEN: 'stored-user' });
    await client.request('/marketplace/applications/7/reviews', { lane: 'public' });
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).has('authorization')).toBe(false);
  });

  test('upstream error details are bounded to the parsed response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ success: false, meta: { message: 'denied' } }), {
        status: 403,
      })
    );
    await expect(
      new MarketplaceClient(testConfig).request('/marketplace/applications/7/reviews', {
        lane: 'public',
      })
    ).rejects.toMatchObject({ status: 403, details: { message: 'denied' } });
  });
});
