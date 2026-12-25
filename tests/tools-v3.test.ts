import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
      'integrations_hub_v3_get_app_redirect_uris',
      { partner_id: 3, marketplace_app_id: 48 },
      '/developers/3/marketplace_apps/48/oauth_client/redirect_uris',
      undefined,
    ],
    [
      'integrations_hub_v3_get_publication',
      { partner_id: 3, marketplace_app_id: 48 },
      '/developers/3/marketplace_apps/48/publication',
      undefined,
    ],
    [
      'integrations_hub_v3_get_app_frames',
      { partner_id: 3, marketplace_app_id: 48 },
      '/developers/3/marketplace_apps/48/frames',
      undefined,
    ],
    [
      'integrations_hub_v3_list_publication_locales',
      { partner_id: 3, marketplace_app_id: 48 },
      '/developers/3/marketplace_apps/48/publication_locales',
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

  test('get adds the Developer Hub page of the application, where its secret is issued', async () => {
    const client = new FakeClient();
    client.v3Responses.set('GET /developers/3/marketplace_apps/48', {
      status: 200,
      body: { id: 48, title: 'Smart Reminders' },
    });
    const result = await v3Tool(client, 'integrations_hub_v3_get_app').handler({
      partner_id: 3,
      marketplace_app_id: 48,
    });
    expect(result).toEqual({
      id: 48,
      title: 'Smart Reminders',
      developer_hub_url: 'https://app.example.test/developer_hub/3/apps/48/installation_token',
    });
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
    expect(error.message).toMatch(/a v1 one/);
  });
});

describe('v3 write tools', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'hub-v3-'));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const tools = (client: FakeClient): ToolSpec[] =>
    buildTools({ ...testConfig, INTEGRATIONS_HUB_MCP_STATE_DIR: directory }, client);
  const named = (client: FakeClient, name: string): ToolSpec =>
    tools(client).find((item) => item.name === name)!;
  const writes = (client: FakeClient): typeof client.v3Calls =>
    client.v3Calls.filter((call) => (call.options.method ?? 'GET') !== 'GET');
  const app = { title: 'Smart Reminders', description: null, capabilities: ['api', 'page'] };
  const createInput = {
    mode: 'apply',
    partner_id: 3,
    app,
    idempotency_key: 'create-smart-1',
  };

  test.each([
    [
      'integrations_hub_v3_create_app',
      createInput,
      'POST',
      '/developers/3/marketplace_apps',
      undefined,
      app,
    ],
    [
      'integrations_hub_v3_update_app',
      {
        mode: 'apply',
        partner_id: 3,
        marketplace_app_id: 48,
        patch: { webhook_url: 'https://app.example/hooks', setup_url: null, setup_mode: 'tab' },
        confirmation: 'UPDATE V3 APP 48',
      },
      'PATCH',
      '/developers/3/marketplace_apps/48',
      'application/merge-patch+json',
      { webhook_url: 'https://app.example/hooks', setup_url: null, setup_mode: 'tab' },
    ],
    [
      'integrations_hub_v3_replace_app_scopes',
      {
        mode: 'apply',
        partner_id: 3,
        marketplace_app_id: 48,
        scopes: ['clients:read'],
        confirmation: 'REPLACE SCOPES FOR V3 APP 48',
      },
      'PUT',
      '/developers/3/marketplace_apps/48/scopes',
      undefined,
      { scopes: ['clients:read'] },
    ],
    [
      'integrations_hub_v3_replace_app_redirect_uris',
      {
        mode: 'apply',
        partner_id: 3,
        marketplace_app_id: 48,
        redirect_uris: ['https://app.example/oauth/callback', 'http://127.0.0.1/callback'],
        confirmation: 'REPLACE REDIRECT URIS FOR V3 APP 48',
      },
      'PUT',
      '/developers/3/marketplace_apps/48/oauth_client/redirect_uris',
      undefined,
      { redirect_uris: ['https://app.example/oauth/callback', 'http://127.0.0.1/callback'] },
    ],
    [
      'integrations_hub_v3_update_app',
      { mode: 'apply', partner_id: 3, marketplace_app_id: 48, patch: { app_icon: 'calendar' } },
      'PATCH',
      '/developers/3/marketplace_apps/48',
      'application/merge-patch+json',
      { app_icon: 'calendar' },
    ],
    [
      'integrations_hub_v3_update_app',
      { mode: 'apply', partner_id: 3, marketplace_app_id: 48, patch: { app_icon: null } },
      'PATCH',
      '/developers/3/marketplace_apps/48',
      'application/merge-patch+json',
      { app_icon: null },
    ],
    [
      'integrations_hub_v3_create_publication',
      {
        mode: 'apply',
        partner_id: 3,
        marketplace_app_id: 48,
        publication: { slug: 'smart_reminders', category_id: 4, country_ids: [1, 2] },
      },
      'POST',
      '/developers/3/marketplace_apps/48/publication',
      undefined,
      { slug: 'smart_reminders', category_id: 4, country_ids: [1, 2] },
    ],
    [
      'integrations_hub_v3_update_publication',
      {
        mode: 'apply',
        partner_id: 3,
        marketplace_app_id: 48,
        patch: { price: null, trial_days: 14 },
      },
      'PATCH',
      '/developers/3/marketplace_apps/48/publication',
      'application/merge-patch+json',
      { price: null, trial_days: 14 },
    ],
    [
      'integrations_hub_v3_update_publication_locale',
      {
        mode: 'apply',
        partner_id: 3,
        marketplace_app_id: 48,
        locale_id: 35,
        patch: { is_enabled: true, title: 'Lembretes', full_description: null },
      },
      'PATCH',
      '/developers/3/marketplace_apps/48/publication_locales/35',
      'application/merge-patch+json',
      { is_enabled: true, title: 'Lembretes', full_description: null },
    ],
    [
      'integrations_hub_v3_submit_publication',
      {
        mode: 'apply',
        partner_id: 3,
        marketplace_app_id: 48,
        confirmation: 'SUBMIT V3 APP 48 FOR MODERATION',
      },
      'POST',
      '/developers/3/marketplace_apps/48/publication/submit',
      undefined,
      {},
    ],
  ])('%s apply sends %s %s', async (name, input, method, path, contentType, body) => {
    const client = new FakeClient();
    const result = await named(client, name).handler(input);
    expect(writes(client)).toHaveLength(1);
    const [call] = writes(client);
    expect(call!.options.method).toBe(method);
    expect(call!.path).toBe(path);
    expect(call!.options.contentType).toBe(contentType);
    expect(call!.options.body).toEqual(body);
    expect(result).toMatchObject({ ok: true, applied: true });
    expect(client.calls).toHaveLength(0);
  });

  test.each([
    ['integrations_hub_v3_create_app', { ...createInput, mode: 'plan' }],
    [
      'integrations_hub_v3_update_app',
      { mode: 'plan', partner_id: 3, marketplace_app_id: 48, patch: { title: 'New' + ' name' } },
    ],
    [
      'integrations_hub_v3_replace_app_scopes',
      { mode: 'plan', partner_id: 3, marketplace_app_id: 48, scopes: [] },
    ],
    [
      'integrations_hub_v3_create_publication',
      { mode: 'plan', partner_id: 3, marketplace_app_id: 48, publication: { trial_days: 0 } },
    ],
    [
      'integrations_hub_v3_update_publication',
      { mode: 'plan', partner_id: 3, marketplace_app_id: 48, patch: { trial_days: 0 } },
    ],
    [
      'integrations_hub_v3_update_publication_locale',
      {
        mode: 'plan',
        partner_id: 3,
        marketplace_app_id: 48,
        locale_id: 35,
        patch: { is_enabled: false },
      },
    ],
    [
      'integrations_hub_v3_submit_publication',
      { mode: 'plan', partner_id: 3, marketplace_app_id: 48 },
    ],
  ])('%s plan makes no write request', async (name, input) => {
    const client = new FakeClient();
    const result = await named(client, name).handler(input);
    expect(writes(client)).toHaveLength(0);
    expect(result).toMatchObject({ ok: true, applied: false, plan: { path: expect.any(String) } });
  });

  test('replace scopes plan shows the diff and both consequences', async () => {
    const client = new FakeClient();
    client.v3Responses.set('GET /developers/3/marketplace_apps/48', {
      status: 200,
      body: { id: 48, scopes: ['clients:read', 'appointments:read'] },
    });
    const result = (await named(client, 'integrations_hub_v3_replace_app_scopes').handler({
      mode: 'plan',
      partner_id: 3,
      marketplace_app_id: 48,
      scopes: ['clients:read', 'services:read'],
    })) as Record<string, unknown>;
    expect(result).toMatchObject({
      current_scopes: ['clients:read', 'appointments:read'],
      proposed_scopes: ['clients:read', 'services:read'],
      removed: ['appointments:read'],
      added: ['services:read'],
    });
    const consequences = (result.consequences as string[]).join(' ');
    expect(consequences).toMatch(/revoked from every live installation/);
    expect(consequences).toMatch(/pending installations/);
    expect(consequences).toMatch(/installs the application again/);
    expect(JSON.stringify(result.plan)).toContain('REPLACE SCOPES FOR V3 APP 48');
  });

  test('replace redirect URIs plan shows the diff and says sign-in breaks at once', async () => {
    const client = new FakeClient();
    client.v3Responses.set('GET /developers/3/marketplace_apps/48/oauth_client/redirect_uris', {
      status: 200,
      body: {
        object: 'oauth_redirect_uris',
        redirect_uris: ['https://old.example/callback', 'https://app.example/callback'],
      },
    });
    const result = (await named(client, 'integrations_hub_v3_replace_app_redirect_uris').handler({
      mode: 'plan',
      partner_id: 3,
      marketplace_app_id: 48,
      redirect_uris: ['https://app.example/callback', 'http://127.0.0.1/callback'],
    })) as Record<string, unknown>;
    expect(result).toMatchObject({
      current_redirect_uris: ['https://old.example/callback', 'https://app.example/callback'],
      proposed_redirect_uris: ['https://app.example/callback', 'http://127.0.0.1/callback'],
      removed: ['https://old.example/callback'],
      added: ['http://127.0.0.1/callback'],
    });
    expect((result.consequences as string[]).join(' ')).toMatch(/can no longer sign in/);
    expect(JSON.stringify(result.plan)).toContain('REPLACE REDIRECT URIS FOR V3 APP 48');
    expect(writes(client)).toHaveLength(0);
  });

  test.each([
    ['a repeated address', ['https://a.example/cb', 'https://a.example/cb']],
    ['more than 10 addresses', Array.from({ length: 11 }, (_, i) => `https://a.example/cb${i}`)],
  ])('replace redirect URIs rejects %s before any request', async (_label, redirect_uris) => {
    const client = new FakeClient();
    await expect(
      named(client, 'integrations_hub_v3_replace_app_redirect_uris').handler({
        mode: 'plan',
        partner_id: 3,
        marketplace_app_id: 48,
        redirect_uris,
      })
    ).rejects.toThrow();
    expect(client.v3Calls).toHaveLength(0);
  });

  test.each([
    [
      'integrations_hub_v3_replace_app_scopes',
      { mode: 'apply', partner_id: 3, marketplace_app_id: 48, scopes: [] },
    ],
    [
      'integrations_hub_v3_replace_app_redirect_uris',
      { mode: 'apply', partner_id: 3, marketplace_app_id: 48, redirect_uris: [] },
    ],
    [
      'integrations_hub_v3_submit_publication',
      { mode: 'apply', partner_id: 3, marketplace_app_id: 48 },
    ],
  ])('%s apply without the exact phrase writes nothing', async (name, input) => {
    const client = new FakeClient();
    await expect(
      named(client, name).handler({ ...input, confirmation: 'yes' })
    ).rejects.toMatchObject({ status: 409 });
    expect(writes(client)).toHaveLength(0);
  });

  test('submit plan warns that countries lock', async () => {
    const result = await named(new FakeClient(), 'integrations_hub_v3_submit_publication').handler({
      mode: 'plan',
      partner_id: 3,
      marketplace_app_id: 48,
    });
    expect(JSON.stringify(result)).toMatch(/country_ids/);
    expect(JSON.stringify(result)).toContain('SUBMIT V3 APP 48 FOR MODERATION');
  });

  test('submit on an incomplete card returns the readiness sections', async () => {
    const client = new FakeClient();
    const sections = [
      { code: 'details', status: 'ok', issues: [] },
      {
        code: 'translations',
        status: 'blocks',
        issues: [{ field: null, locale_id: 2, message: 'Spanish is missing' }],
      },
    ];
    client.v3Responses.set(
      'POST /developers/3/marketplace_apps/48/publication/submit',
      new MarketplaceError('Altegio request failed (422)', 422, undefined, {
        problem: { code: 'validation_failed', title: 'Validation failed' },
        retryable: false,
      })
    );
    client.v3Responses.set('GET /developers/3/marketplace_apps/48/publication', {
      status: 200,
      body: { status: 'draft', readiness: { is_ready: false, sections } },
    });
    const result = await named(client, 'integrations_hub_v3_submit_publication').handler({
      mode: 'apply',
      partner_id: 3,
      marketplace_app_id: 48,
      confirmation: 'SUBMIT V3 APP 48 FOR MODERATION',
    });
    expect(result).toMatchObject({ ok: false, submitted: false, readiness: sections });
    const { message } = result as { message: string };
    expect(message).toContain('integrations_hub_v3_update_publication_locale');
    expect(message).toContain('integrations_hub_update_developer_account');
    expect(message).toContain('the Developer Hub when you use a personal API key');
  });

  test('submit passes other failures through', async () => {
    const client = new FakeClient();
    client.v3Responses.set(
      'POST /developers/3/marketplace_apps/48/publication/submit',
      new MarketplaceError('Altegio request failed (409)', 409, undefined, {
        problem: { code: 'conflict' },
      })
    );
    await expect(
      named(client, 'integrations_hub_v3_submit_publication').handler({
        mode: 'apply',
        partner_id: 3,
        marketplace_app_id: 48,
        confirmation: 'SUBMIT V3 APP 48 FOR MODERATION',
      })
    ).rejects.toMatchObject({ status: 409 });
  });

  test('publication write tools point to the catalog metadata tool', () => {
    const client = new FakeClient();
    for (const name of [
      'integrations_hub_v3_create_publication',
      'integrations_hub_v3_update_publication',
    ]) {
      expect(named(client, name).description).toContain('integrations_hub_get_catalog_metadata');
    }
  });

  test('create checks account access, then posts once and replays the stored result', async () => {
    const client = new FakeClient();
    client.v3Responses.set('POST /developers/3/marketplace_apps', {
      status: 201,
      body: { id: 48, title: 'Smart Reminders', oauth_client: null },
    });
    const target = named(client, 'integrations_hub_v3_create_app');
    const first = await target.handler(createInput);
    expect(first).toMatchObject({
      ok: true,
      applied: true,
      data: {
        id: 48,
        oauth_client: null,
        developer_hub_url: 'https://app.example.test/developer_hub/3/apps/48/installation_token',
      },
    });
    expect(
      client.v3Calls.map((call) => [call.options.method ?? 'GET', call.options.query])
    ).toEqual([
      ['GET', { limit: 1 }],
      ['POST', undefined],
    ]);
    const second = await target.handler(createInput);
    expect(second).toMatchObject({
      ok: true,
      applied: false,
      idempotent: true,
      data: {
        id: 48,
        developer_hub_url: 'https://app.example.test/developer_hub/3/apps/48/installation_token',
      },
    });
    expect(writes(client)).toHaveLength(1);
    expect(client.v3Calls.at(-1)!.options.query).toEqual({ limit: 1 });
  });

  test('create with a reused key and another payload is refused before posting', async () => {
    const client = new FakeClient();
    const target = named(client, 'integrations_hub_v3_create_app');
    await target.handler(createInput);
    await expect(target.handler({ ...createInput, app: { title: 'Other app' } })).rejects.toThrow(
      /different payload/
    );
    expect(writes(client)).toHaveLength(1);
  });

  test('create refused by the account check reserves nothing', async () => {
    const client = new FakeClient();
    client.v3Responses.set(
      'GET /developers/3/marketplace_apps',
      new MarketplaceError('Altegio request failed (404)', 404, undefined, {
        problem: { code: 'not_found' },
      })
    );
    const target = named(client, 'integrations_hub_v3_create_app');
    await expect(target.handler(createInput)).rejects.toMatchObject({ status: 404 });
    client.v3Responses.delete('GET /developers/3/marketplace_apps');
    await expect(target.handler(createInput)).resolves.toMatchObject({ applied: true });
    expect(writes(client)).toHaveLength(1);
  });

  test('a create the API refused frees the key, so the corrected retry posts again', async () => {
    const client = new FakeClient();
    client.v3Responses.set(
      'POST /developers/3/marketplace_apps',
      problem(422, 'validation_failed')
    );
    const target = named(client, 'integrations_hub_v3_create_app');
    await expect(target.handler(createInput)).rejects.toMatchObject({ status: 422 });
    client.v3Responses.set('POST /developers/3/marketplace_apps', {
      status: 201,
      body: { id: 48, title: 'Smart Reminders', oauth_client: null },
    });
    await expect(target.handler(createInput)).resolves.toMatchObject({
      ok: true,
      applied: true,
      data: { id: 48 },
    });
    expect(writes(client)).toHaveLength(2);
  });

  test.each([408, 500])(
    'a create answered %i keeps the key reserved: the outcome is unknown',
    async (status) => {
      const client = new FakeClient();
      client.v3Responses.set('POST /developers/3/marketplace_apps', problem(status, 'error'));
      const target = named(client, 'integrations_hub_v3_create_app');
      await expect(target.handler(createInput)).rejects.toMatchObject({ status });
      await expect(target.handler(createInput)).resolves.toMatchObject({
        ok: false,
        outcome_unknown: true,
      });
      expect(writes(client)).toHaveLength(1);
    }
  );

  test('the same idempotency_key in another developer account is a separate creation', async () => {
    const client = new FakeClient();
    const target = named(client, 'integrations_hub_v3_create_app');
    await target.handler(createInput);
    await expect(target.handler({ ...createInput, partner_id: 4 })).resolves.toMatchObject({
      ok: true,
      applied: true,
    });
    expect(writes(client).map((call) => call.path)).toEqual([
      '/developers/3/marketplace_apps',
      '/developers/4/marketplace_apps',
    ]);
  });

  test.each([
    'integrations_hub_v3_update_app',
    'integrations_hub_v3_replace_app_scopes',
    'integrations_hub_v3_replace_app_redirect_uris',
    'integrations_hub_v3_replace_app_frames',
    'integrations_hub_v3_update_publication',
    'integrations_hub_v3_update_publication_locale',
    'integrations_hub_v3_submit_publication',
  ])('%s is marked destructive: it changes a live application or cannot be undone', (name) => {
    expect(named(new FakeClient(), name).destructive).toBe(true);
  });

  test('an interrupted create is reconciled against the list, never posted again', async () => {
    const client = new FakeClient();
    client.v3Responses.set('POST /developers/3/marketplace_apps', new TypeError('fetch failed'));
    const target = named(client, 'integrations_hub_v3_create_app');
    await expect(target.handler(createInput)).rejects.toThrow('fetch failed');

    client.v3Responses.set(
      'GET /developers/3/marketplace_apps',
      (options: { query?: { cursor?: string } }) =>
        options.query?.cursor === 'page-2'
          ? {
              status: 200,
              body: {
                object: 'list',
                data: [{ id: 49, title: 'Smart Reminders' }],
                has_more: false,
                next_cursor: null,
              },
            }
          : {
              status: 200,
              body: {
                object: 'list',
                data: [
                  { id: 12, title: 'Other' },
                  { id: 48, title: 'Smart Reminders' },
                ],
                has_more: true,
                next_cursor: 'page-2',
              },
            }
    );
    const result = (await target.handler(createInput)) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: false, applied: false });
    expect((result.possible_matches as Array<{ id: number }>).map((item) => item.id)).toEqual([
      48, 49,
    ]);
    expect(String(result.message)).toMatch(/new idempotency_key only if none/);
    expect(writes(client)).toHaveLength(1);
  });

  test('an interrupted create finds the app whose title the API trimmed', async () => {
    const client = new FakeClient();
    client.v3Responses.set('POST /developers/3/marketplace_apps', new TypeError('fetch failed'));
    const target = named(client, 'integrations_hub_v3_create_app');
    const padded = { ...createInput, app: { title: '  Smart Reminders ' } };
    await expect(target.handler(padded)).rejects.toThrow('fetch failed');
    client.v3Responses.set('GET /developers/3/marketplace_apps', {
      status: 200,
      body: {
        object: 'list',
        data: [{ id: 48, title: 'Smart Reminders' }],
        has_more: false,
        next_cursor: null,
      },
    });
    const result = (await target.handler(padded)) as Record<string, unknown>;
    expect((result.possible_matches as Array<{ id: number }>).map((item) => item.id)).toEqual([48]);
  });

  test('an interrupted create in an account too large to search does not advise a new key', async () => {
    const client = new FakeClient();
    client.v3Responses.set('POST /developers/3/marketplace_apps', new TypeError('fetch failed'));
    const target = named(client, 'integrations_hub_v3_create_app');
    await expect(target.handler(createInput)).rejects.toThrow('fetch failed');
    let page = 0;
    client.v3Responses.set('GET /developers/3/marketplace_apps', () => ({
      status: 200,
      body: { object: 'list', data: [], has_more: true, next_cursor: `page-${(page += 1)}` },
    }));
    const result = (await target.handler(createInput)) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: false, applied: false, search_complete: false });
    expect(String(result.message)).not.toMatch(/new idempotency_key only if none/);
    expect(String(result.message)).toMatch(/Developer Hub/);
    expect(writes(client)).toHaveLength(1);
  });

  test.each([
    ['the removed app_version argument', { ...createInput, app_version: 'v3' }],
    ['unknown capability', { ...createInput, app: { title: 'Smart', capabilities: ['robot'] } }],
    ['short title', { ...createInput, app: { title: 'ab' } }],
    ['unknown app field', { ...createInput, app: { title: 'Smart', scopes: [] } }],
    ['short idempotency key', { ...createInput, idempotency_key: 'short' }],
  ])('create rejects %s', async (_label, input) => {
    const client = new FakeClient();
    await expect(named(client, 'integrations_hub_v3_create_app').handler(input)).rejects.toThrow();
    expect(client.v3Calls).toHaveLength(0);
  });

  test.each([
    ['setup_url over 255 characters', { setup_url: `https://a.example/${'x'.repeat(240)}` }],
    ['plain-http webhook_url', { webhook_url: 'http://a.example/hooks' }],
    ['setup_mode outside the enum', { setup_mode: 'popup' }],
    ['app_icon outside the icon set', { app_icon: 'rocket' }],
    ['scopes in the app patch', { scopes: [] }],
  ])('update_app rejects %s', async (_label, patch) => {
    const client = new FakeClient();
    await expect(
      named(client, 'integrations_hub_v3_update_app').handler({
        mode: 'plan',
        partner_id: 3,
        marketplace_app_id: 48,
        patch,
      })
    ).rejects.toThrow();
  });

  test.each([
    ['webhook_url', { webhook_url: 'https://evil.example/hooks' }],
    ['setup_url', { setup_url: null }],
  ])('update_app needs the confirmation phrase to change %s', async (_field, patch) => {
    const client = new FakeClient();
    const tool = named(client, 'integrations_hub_v3_update_app');
    const plan = (await tool.handler({
      mode: 'plan',
      partner_id: 3,
      marketplace_app_id: 48,
      patch,
    })) as { plan: { warning?: string } };
    expect(plan.plan.warning).toContain('UPDATE V3 APP 48');
    await expect(
      tool.handler({ mode: 'apply', partner_id: 3, marketplace_app_id: 48, patch })
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      tool.handler({
        mode: 'apply',
        partner_id: 3,
        marketplace_app_id: 48,
        patch,
        confirmation: 'yes',
      })
    ).rejects.toMatchObject({ status: 409 });
    expect(client.v3Calls).toHaveLength(0);
  });

  test('update_app changes the title without a confirmation phrase', async () => {
    const client = new FakeClient();
    await named(client, 'integrations_hub_v3_update_app').handler({
      mode: 'apply',
      partner_id: 3,
      marketplace_app_id: 48,
      patch: { title: 'Smart Reminders 2' },
    });
    expect(client.v3Calls.map((call) => call.options.method)).toEqual(['PATCH']);
  });

  test('replace scopes rejects duplicates', async () => {
    await expect(
      named(new FakeClient(), 'integrations_hub_v3_replace_app_scopes').handler({
        mode: 'plan',
        partner_id: 3,
        marketplace_app_id: 48,
        scopes: ['clients:read', 'clients:read'],
      })
    ).rejects.toThrow();
  });

  test.each([
    ['an empty card', {}],
    ['a bad slug', { slug: 'no spaces' }],
    ['a negative trial', { trial_days: -1 }],
    ['an unknown monetization type', { monetization_type: 'donation' }],
    ['an instruction over 1000 characters', { moderator_connect_instruction: 'x'.repeat(1001) }],
  ])('create publication rejects %s', async (_label, publication) => {
    await expect(
      named(new FakeClient(), 'integrations_hub_v3_create_publication').handler({
        mode: 'plan',
        partner_id: 3,
        marketplace_app_id: 48,
        publication,
      })
    ).rejects.toThrow();
  });
});

describe('v3 app frames', () => {
  const name = 'integrations_hub_v3_replace_app_frames';
  const path = '/developers/3/marketplace_apps/48/frames';
  const target = { partner_id: 3, marketplace_app_id: 48 };
  const url = 'https://app.example.test/client';
  const client48 = { place: 'client', is_enabled: true, title: 'Documents', url };
  const saved = (place: string): Record<string, unknown> => ({
    object: 'marketplace_app_frame',
    place,
    is_enabled: true,
    title: 'Documents',
    url,
    show_in_appointment: null,
    menu_section: null,
  });

  test('plan names the places that would be deleted or turned off and writes nothing', async () => {
    const client = new FakeClient();
    const current = ['appointment', 'client', 'service', 'employee'].map((place) => saved(place));
    client.v3Responses.set(`GET ${path}`, { status: 200, body: { object: 'list', data: current } });
    const result = await v3Tool(client, name).handler({
      mode: 'plan',
      ...target,
      frames: [
        client48,
        { place: 'service', is_enabled: false, title: 'Documents', url },
        { place: 'employee', is_enabled: false, title: ' ', url: '' },
      ],
    });
    expect(result).toMatchObject({
      applied: false,
      current_frames: current,
      deleted: ['appointment', 'employee'],
      turned_off: ['service'],
    });
    expect(JSON.stringify(result)).toContain('REPLACE FRAMES FOR V3 APP 48');
    expect(client.v3Calls.map(({ options }) => options.method ?? 'GET')).toEqual(['GET']);
  });

  test('plan names the fields an omission resets', async () => {
    const client = new FakeClient();
    client.v3Responses.set(`GET ${path}`, {
      status: 200,
      body: {
        object: 'list',
        data: [
          { ...saved('client'), show_in_appointment: true },
          { ...saved('admin_page'), is_enabled: false, menu_section: 'clients' },
          saved('service'),
        ],
      },
    });
    const result = await v3Tool(client, name).handler({
      mode: 'plan',
      ...target,
      frames: [
        client48,
        { place: 'admin_page', is_enabled: false, url },
        { ...client48, place: 'service', title: ' Documents ' },
      ],
    });
    expect(result).toMatchObject({ deleted: [], turned_off: [] });
    expect((result as { changed: unknown }).changed).toEqual({
      client: { show_in_appointment: { current: true, proposed: false } },
      admin_page: {
        title: { current: 'Documents', proposed: null },
        menu_section: { current: 'clients', proposed: null },
      },
    });
  });

  test.each([
    ['a page', '<html></html>'],
    ['no list', {}],
    ['an empty list value', { data: null }],
    ['a broken item', { data: [null] }],
  ])('plan fails on %s instead of reporting no losses', async (_case, body) => {
    const client = new FakeClient();
    client.v3Responses.set(`GET ${path}`, { status: 200, body });
    await expect(
      v3Tool(client, name).handler({ mode: 'plan', ...target, frames: [] })
    ).rejects.toMatchObject({ status: 502 });
  });

  test('apply needs the phrase, then puts the whole set', async () => {
    const client = new FakeClient();
    const input = { mode: 'apply', ...target, frames: [client48] };
    await expect(v3Tool(client, name).handler(input)).rejects.toThrow(/REPLACE FRAMES/);
    expect(client.v3Calls).toHaveLength(0);
    const result = await v3Tool(client, name).handler({
      ...input,
      confirmation: 'REPLACE FRAMES FOR V3 APP 48',
    });
    expect(result).toMatchObject({ ok: true, applied: true });
    expect(client.v3Calls).toEqual([
      { path, options: { method: 'PUT', body: { frames: [client48] } } },
    ]);
  });

  test('field errors of the API reach the caller with their pointers', async () => {
    const client = new FakeClient();
    const errors = [{ code: 'missing_field', source: 'body', pointer: '/frames/0/title' }];
    client.v3Responses.set(
      `PUT ${path}`,
      new MarketplaceError('Altegio request failed (422)', 422, undefined, {
        problem: { code: 'validation_failed', errors },
      })
    );
    await expect(
      v3Tool(client, name).handler({
        mode: 'apply',
        ...target,
        frames: [{ place: 'client', is_enabled: true, url }],
        confirmation: 'REPLACE FRAMES FOR V3 APP 48',
      })
    ).rejects.toMatchObject({ status: 422, problem: { errors } });
  });

  test.each([
    ['a repeated place', [client48, client48]],
    ['an http address', [{ ...client48, url: 'http://app.example.test' }]],
    ['an unknown place', [{ ...client48, place: 'visit' }]],
    ['an unknown menu section', [{ ...client48, place: 'admin_page', menu_section: 'billing' }]],
  ])('refuses %s before any request', async (_case, frames) => {
    const client = new FakeClient();
    await expect(
      v3Tool(client, name).handler({ mode: 'plan', ...target, frames })
    ).rejects.toThrow();
    expect(client.v3Calls).toHaveLength(0);
  });
});

describe('v3 image upload', () => {
  const input = { partner_id: 3, marketplace_app_id: 48 };
  const uploads = 'POST /developers/3/marketplace_apps/48/image_uploads';
  const issued = {
    object: 'marketplace_app_image_upload',
    upload_url: 'https://api.example.test/api/direct_uploads',
    upload_method: 'POST',
    upload_token: 'ag_upl_3f9a',
    expires_at: '2026-12-15T10:15:00Z',
    max_bytes: 12582912,
  };

  test('returns the answer of the API with a ready curl command', async () => {
    const client = new FakeClient();
    client.v3Responses.set(uploads, { status: 201, body: issued });
    const target = v3Tool(client, 'integrations_hub_v3_create_image_upload');
    expect(target.readOnly).toBeFalsy();
    expect(target.destructive).toBeFalsy();
    await expect(target.handler(input)).resolves.toEqual({
      ...issued,
      curl_command: `curl -H 'Authorization: Bearer ${issued.upload_token}' -H 'Content-Type: application/octet-stream' --data-binary @<path-to-file> '${issued.upload_url}'`,
    });
    expect(client.v3Calls).toHaveLength(1);
    expect(client.v3Calls[0]!.options.body).toEqual({});
  });

  test('quotes the address for the shell', async () => {
    const client = new FakeClient();
    client.v3Responses.set(uploads, {
      status: 201,
      body: { ...issued, upload_url: "https://x.test/'; touch pwned; '" },
    });
    const result = (await v3Tool(client, 'integrations_hub_v3_create_image_upload').handler(
      input
    )) as { curl_command: string };
    expect(result.curl_command).toMatch(/ 'https:\/\/x\.test\/'\\''; touch pwned; '\\'''$/);
  });

  test('an answer without a token is an error, not a broken command', async () => {
    const client = new FakeClient();
    client.v3Responses.set(uploads, { status: 201, body: {} });
    await expect(
      v3Tool(client, 'integrations_hub_v3_create_image_upload').handler(input)
    ).rejects.toMatchObject({ status: 502 });
  });

  test('takes neither a file nor a mode', async () => {
    const client = new FakeClient();
    const target = v3Tool(client, 'integrations_hub_v3_create_image_upload');
    await expect(target.handler({ ...input, file: 'aGk=' })).rejects.toThrow();
    await expect(target.handler({ ...input, mode: 'plan' })).rejects.toThrow();
    expect(client.v3Calls).toHaveLength(0);
  });
});

describe('v3 language cards', () => {
  const name = 'integrations_hub_v3_update_publication_locale';
  const path = '/developers/3/marketplace_apps/48/publication_locales/35';
  const target = { partner_id: 3, marketplace_app_id: 48, locale_id: 35 };

  test('plan shows the current and the new value of the sent fields only', async () => {
    const client = new FakeClient();
    client.v3Responses.set(`GET ${path}`, {
      status: 200,
      body: { id: 35, code: 'pt-PT', is_enabled: true, title: 'Old', questions: [] },
    });
    const result = await v3Tool(client, name).handler({
      mode: 'plan',
      ...target,
      patch: { title: 'Lembretes', full_description: 'Texto' },
    });
    expect(result).toMatchObject({
      applied: false,
      language: 'pt-PT',
      changes: {
        title: { current: 'Old', proposed: 'Lembretes' },
        full_description: { current: null, proposed: 'Texto' },
      },
    });
    expect(Object.keys((result as { changes: object }).changes)).toHaveLength(2);
    expect(JSON.stringify(result)).toMatch(/last write wins/);
  });

  test('plan warns before a language is disabled', async () => {
    const result = await v3Tool(new FakeClient(), name).handler({
      mode: 'plan',
      ...target,
      patch: { is_enabled: false },
    });
    expect(JSON.stringify(result)).toMatch(/Disables this language/);
  });

  test.each(['plan', 'apply'])('%s on an unknown language points to the list', async (mode) => {
    const client = new FakeClient();
    client.v3Responses.set(`GET ${path}`, problem(404, 'resource_not_found'));
    client.v3Responses.set(`PATCH ${path}`, problem(404, 'resource_not_found'));
    await expect(
      v3Tool(client, name).handler({ mode, ...target, patch: { title: 'Lembretes' } })
    ).rejects.toMatchObject({
      status: 404,
      message: expect.stringContaining('integrations_hub_v3_list_publication_locales'),
    });
  });

  test('field errors of the API reach the caller with their pointers', async () => {
    const client = new FakeClient();
    const errors = [
      { code: 'locale_not_enabled', source: 'path', pointer: 'locale_id', message: 'Enable it' },
    ];
    client.v3Responses.set(
      `PATCH ${path}`,
      new MarketplaceError('Altegio request failed (422)', 422, undefined, {
        problem: { code: 'validation_failed', errors },
      })
    );
    await expect(
      v3Tool(client, name).handler({ mode: 'apply', ...target, patch: { title: 'Lembretes' } })
    ).rejects.toMatchObject({ status: 422, problem: { errors } });
  });

  test.each([
    ['an empty patch', {}],
    ['disabling together with a text', { is_enabled: false, title: 'Lembretes' }],
    ['version', { version: 3 }],
    ['etag', { etag: 'publication_locale-48-35-v3' }],
    ['a null title', { title: null }],
    ['a base64 image', { promo_materials: [{ type: 'image', url: 'data:image/png;base64,aGk=' }] }],
    ['31 feature lines', { features_description: Array.from({ length: 31 }, () => 'Line') }],
  ])('refuses %s before any request', async (_case, patch) => {
    const client = new FakeClient();
    await expect(
      v3Tool(client, name).handler({ mode: 'apply', ...target, patch })
    ).rejects.toThrow();
    expect(client.v3Calls).toHaveLength(0);
  });
});
