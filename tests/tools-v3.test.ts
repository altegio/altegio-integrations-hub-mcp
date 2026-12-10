import { describe, expect, test } from 'vitest';
import { MarketplaceError } from '../src/errors.js';
import { buildTools, type ToolSpec } from '../src/tools.js';
import { FakeClient, testConfig } from './helpers.js';

function v3Tool(client: FakeClient, name: string): ToolSpec {
  const found = buildTools(testConfig, client).find((item) => item.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
}

function problem(status: number, code: string, detail = 'detail'): MarketplaceError {
  return new MarketplaceError(`Altegio request failed (${status}) for GET /x`, status, undefined, {
    problem: { type: 'about:blank', title: 'Problem', code, detail, instance: 'req_1' },
    retryable: false,
    requestId: 'req_1',
  });
}

describe('v3 read tools', () => {
  test.each([
    ['integrations_hub_v3_list_apps', { partner_id: 3 }, '/developers/3/marketplace_apps', {}],
    [
      'integrations_hub_v3_list_apps',
      { partner_id: 3, cursor: 'c_2', limit: 100 },
      '/developers/3/marketplace_apps',
      { cursor: 'c_2', limit: 100 },
    ],
    [
      'integrations_hub_v3_get_app',
      { partner_id: 3, marketplace_app_id: 48 },
      '/developers/3/marketplace_apps/48',
      undefined,
    ],
    ['integrations_hub_v3_get_scope_catalog', {}, '/marketplace_app_scopes', undefined],
    [
      'integrations_hub_v3_get_publication',
      { partner_id: 3, marketplace_app_id: 48 },
      '/developers/3/marketplace_apps/48/publication',
      undefined,
    ],
  ])('%s sends GET to the v3 path', async (name, input, path, query) => {
    const client = new FakeClient();
    const target = v3Tool(client, name);
    expect(target.readOnly).toBe(true);
    await target.handler(input);
    expect(client.v3Calls).toHaveLength(1);
    expect(client.v3Calls[0]!.path).toBe(path);
    expect(client.v3Calls[0]!.options.method ?? 'GET').toBe('GET');
    expect(client.v3Calls[0]!.options.query).toEqual(query);
    expect(client.calls).toHaveLength(0);
  });

  test('list passes the cursor page through unchanged', async () => {
    const client = new FakeClient();
    const page = {
      object: 'list',
      data: [{ id: 48, object: 'marketplace_app', title: 'Smart Reminders' }],
      has_more: true,
      next_cursor: 'c_next',
    };
    client.v3Responses.set('GET /developers/3/marketplace_apps', { status: 200, body: page });
    await expect(
      v3Tool(client, 'integrations_hub_v3_list_apps').handler({ partner_id: 3 })
    ).resolves.toEqual(page);
  });

  test.each([0, 101, 2.5])('list rejects limit %s before any request', async (limit) => {
    const client = new FakeClient();
    await expect(
      v3Tool(client, 'integrations_hub_v3_list_apps').handler({ partner_id: 3, limit })
    ).rejects.toThrow();
    expect(client.v3Calls).toHaveLength(0);
  });

  test('scope catalog takes no account id', async () => {
    const client = new FakeClient();
    await expect(
      v3Tool(client, 'integrations_hub_v3_get_scope_catalog').handler({ partner_id: 3 })
    ).rejects.toThrow();
    expect(client.v3Calls).toHaveLength(0);
  });

  test('401 tells the caller to sign in again', async () => {
    const client = new FakeClient();
    client.v3Responses.set('GET /developers/3/marketplace_apps/48', problem(401, 'invalid_token'));
    const error = (await v3Tool(client, 'integrations_hub_v3_get_app')
      .handler({ partner_id: 3, marketplace_app_id: 48 })
      .catch((caught: unknown) => caught)) as MarketplaceError;
    expect(error).toBeInstanceOf(MarketplaceError);
    expect(error.status).toBe(401);
    expect(error.message).toMatch(/sign in again/i);
    expect(error.problem?.code).toBe('invalid_token');
    expect(error.requestId).toBe('req_1');
  });

  test('403 missing_scope names the missing scope', async () => {
    const client = new FakeClient();
    client.v3Responses.set(
      'GET /marketplace_app_scopes',
      problem(403, 'missing_scope', 'Requires marketplace_apps:read.')
    );
    const error = (await v3Tool(client, 'integrations_hub_v3_get_scope_catalog')
      .handler({})
      .catch((caught: unknown) => caught)) as MarketplaceError;
    expect(error.status).toBe(403);
    expect(error.message).toContain('Requires marketplace_apps:read.');
    expect(error.message).toMatch(/lacks/i);
  });

  test('another 403 gets no scope hint', async () => {
    const client = new FakeClient();
    client.v3Responses.set('GET /marketplace_app_scopes', problem(403, 'permission_denied'));
    const error = (await v3Tool(client, 'integrations_hub_v3_get_scope_catalog')
      .handler({})
      .catch((caught: unknown) => caught)) as MarketplaceError;
    expect(error.message).not.toMatch(/lacks/i);
  });

  test('404 lists the three possible causes', async () => {
    const client = new FakeClient();
    client.v3Responses.set(
      'GET /developers/3/marketplace_apps/48/publication',
      problem(404, 'not_found')
    );
    const error = (await v3Tool(client, 'integrations_hub_v3_get_publication')
      .handler({ partner_id: 3, marketplace_app_id: 48 })
      .catch((caught: unknown) => caught)) as MarketplaceError;
    expect(error.status).toBe(404);
    expect(error.message).toMatch(/no Integrations Hub access/);
    expect(error.message).toMatch(/not yours/);
    expect(error.message).toMatch(/publication card/);
  });
});
