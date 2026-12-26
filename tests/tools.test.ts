import { describe, expect, test } from 'vitest';
import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createServer } from '../src/server.js';
import { buildTools } from '../src/tools.js';
import { FakeClient, testConfig } from './helpers.js';

describe('tool contracts', () => {
  test('tool names are unique and surface is broad', () => {
    const tools = buildTools(testConfig, new FakeClient());
    expect(new Set(tools.map((item) => item.name)).size).toBe(tools.length);
    expect(tools).toHaveLength(52);
    expect(tools.map((item) => item.name)).toEqual(
      expect.arrayContaining([
        'integrations_hub_update_application',
        'integrations_hub_activate_installation',
        'integrations_hub_record_payment',
        'integrations_hub_get_statistics',
        'integrations_hub_replace_entity_frames',
        'integrations_hub_get_location_webhooks',
        'integrations_hub_change_location_webhooks',
      ])
    );
    expect(tools.every((item) => !item.name.includes('backoffice'))).toBe(true);
  });

  test('every served tool has its own readable title, in both places a client may read', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createServer(testConfig);
    const client = new Client({ name: 'title-test', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const { tools } = await client.listTools();
    await client.close();

    expect(tools).toHaveLength(52);
    for (const item of tools) {
      expect(item.title, item.name).toMatch(/^[A-Z][^_]{3,63}$/);
      expect(item.annotations?.title, item.name).toBe(item.title);
    }
    expect(new Set(tools.map((item) => item.title)).size).toBe(tools.length);
  });

  test('v3 is the only way to create an application', () => {
    const tools = buildTools(testConfig, new FakeClient());
    expect(tools.map((item) => item.name)).not.toContain('integrations_hub_create_application');
    expect(
      tools.filter((item) => /create/.test(item.name) && /app/.test(item.name)).map((i) => i.name)
    ).toEqual(['integrations_hub_v3_create_app']);
  });

  test('plan mode performs no write', async () => {
    const client = new FakeClient();
    const target = buildTools(testConfig, client).find(
      (item) => item.name === 'integrations_hub_create_developer_account'
    )!;
    const result = await target.handler({
      mode: 'plan',
      account: {
        title: 'Company',
        description: 'Developer',
        name: 'Owner',
        phone: '+5511999999999',
        email: 'owner@example.com',
        website_url: 'https://example.com',
        legal_type: 'llc',
      },
    });
    expect(client.calls).toHaveLength(0);
    expect(result).toMatchObject({ applied: false });
  });

  test('catalog metadata includes the country dictionary', async () => {
    const client = new FakeClient();
    const target = buildTools(testConfig, client).find(
      (item) => item.name === 'integrations_hub_get_catalog_metadata'
    )!;
    await target.handler({});
    expect(client.calls.map((call) => call.path)).toEqual(
      expect.arrayContaining([
        '/marketplace/applications/categories',
        '/countries',
        '/marketplace/applications/channels',
        '/marketplace/applications/functionalities',
      ])
    );
    expect(client.calls.every((call) => call.options.lane === 'user')).toBe(true);
  });

  test('existing application slugs with underscores remain editable', () => {
    const target = buildTools(testConfig, new FakeClient()).find(
      (item) => item.name === 'integrations_hub_update_application'
    )!;
    const parsed = target.schema.safeParse({
      mode: 'plan',
      partner_id: 3,
      application_id: 7,
      application: {
        title: 'Existing app',
        short_description: 'Existing app',
        category_id: 1,
        country_ids: [1],
        website_url: 'https://example.com',
        price: '',
        trial_duration: 0,
        channels: [],
        permissions: { timetable_access: 1, last_days_count: -1 },
        callback_url: '',
        registration_redirect_url: '',
        is_personal_data_access_needed: false,
        is_multiple_salons_allowed: false,
        is_iframe: false,
        slug: 'existing_app',
        is_nonpublic: false,
        monetization_type: 'free',
        full_description: 'Existing app description',
        features_description: [],
        promo_materials: [],
        questions: [],
        functionalities: [],
      },
    });

    expect(parsed.success).toBe(true);
  });

  test('icon accepts a base64 data URL and rejects a hosted icon URL', () => {
    const target = buildTools(testConfig, new FakeClient()).find(
      (item) => item.name === 'integrations_hub_update_application'
    )!;
    const application = {
      title: 'Existing app',
      short_description: 'Existing app',
      category_id: 1,
      country_ids: [1],
      website_url: 'https://example.com',
      price: '',
      trial_duration: 0,
      channels: [],
      permissions: {},
      callback_url: '',
      registration_redirect_url: '',
      is_personal_data_access_needed: false,
      is_multiple_salons_allowed: false,
      is_iframe: false,
      slug: 'existing_app',
      is_nonpublic: false,
      monetization_type: 'free',
      full_description: 'Existing app description',
      features_description: [],
      promo_materials: [],
      questions: [],
      functionalities: [],
    };
    const base = { mode: 'plan', partner_id: 3, application_id: 7 };

    expect(
      target.schema.safeParse({
        ...base,
        application: { ...application, icon: 'data:image/png;base64,iVBORw0KGgo=' },
      }).success
    ).toBe(true);
    expect(target.schema.safeParse({ ...base, application }).success).toBe(true);
    expect(
      target.schema.safeParse({
        ...base,
        application: { ...application, icon: 'https://assets.alteg.io/marketplace/a/ad/icon.png' },
      }).success
    ).toBe(false);
  });

  test('application plan preserves embedded settings iframe configuration', async () => {
    const client = new FakeClient();
    const target = buildTools(testConfig, client).find(
      (item) => item.name === 'integrations_hub_update_application'
    )!;
    const result = await target.handler({
      mode: 'plan',
      partner_id: 3,
      application_id: 7,
      application: {
        title: 'Iframe app',
        short_description: 'Iframe settings',
        category_id: 1,
        country_ids: [1],
        website_url: 'https://example.com',
        price: '0',
        trial_duration: 0,
        channels: [],
        permissions: {},
        registration_redirect_url: 'https://example.com/settings',
        is_iframe: true,
        slug: 'IframeApp',
        monetization_type: 'free',
        features_description: [],
        promo_materials: [],
        questions: [],
        functionalities: [],
      },
    });

    expect(client.calls).toHaveLength(0);
    expect(result).toMatchObject({
      applied: false,
      plan: {
        body: {
          registration_redirect_url: 'https://example.com/settings',
          is_iframe: true,
        },
      },
    });
  });

  test('partner activation uses normalized location input and legacy wire field', async () => {
    const client = new FakeClient();
    const target = buildTools(testConfig, client).find(
      (item) => item.name === 'integrations_hub_activate_installation'
    )!;
    await target.handler({
      mode: 'apply',
      partner_id: 3,
      application_id: 7,
      location_id: 55,
      settings: { webhook_urls: ['https://example.com/hook'], channels: [] },
      confirmation: 'ACTIVATE APPLICATION 7 AT LOCATION 55',
    });
    const write = client.calls.find((call) => call.path === '/marketplace/partner/callback');
    expect(write?.options.body).toMatchObject({ salon_id: 55, application_id: 7 });
    expect(write?.options.partnerToken).toBe('owned-partner-token');
  });

  test('entity frame replacement rejects duplicate slugs', async () => {
    const target = buildTools(testConfig, new FakeClient()).find(
      (item) => item.name === 'integrations_hub_replace_entity_frames'
    )!;
    await expect(
      target.handler({
        mode: 'plan',
        partner_id: 3,
        application_id: 7,
        frames: [
          { title: 'Visit one', url: 'https://example.com/one', slug: 'visit' },
          { title: 'Visit two', url: 'https://example.com/two', slug: 'visit' },
        ],
      })
    ).rejects.toThrow('Only one visit declaration');
  });

  test('entity frame listing uses the owned Developer Cabinet route', async () => {
    const client = new FakeClient();
    const target = buildTools(testConfig, client).find(
      (item) => item.name === 'integrations_hub_list_entity_frames'
    )!;

    await target.handler({ partner_id: 3, application_id: 7 });

    expect(client.calls).toEqual([
      {
        path: '/marketplace/developers/companies/3/applications/7/frames',
        options: { lane: 'user' },
      },
    ]);
  });

  test('entity frame tools expose described input and output contracts', () => {
    const tools = buildTools(testConfig, new FakeClient());
    const list = tools.find((item) => item.name === 'integrations_hub_list_entity_frames')!;
    const replace = tools.find((item) => item.name === 'integrations_hub_replace_entity_frames')!;
    const toggle = tools.find((item) => item.name === 'integrations_hub_toggle_sidebar_highlight')!;
    const listInput = z.toJSONSchema(list.schema);
    const replaceInput = z.toJSONSchema(replace.schema);
    const listOutput = z.toJSONSchema(list.outputSchema!);

    expect(listInput.properties?.application_id).toMatchObject({
      description: 'Marketplace application ID owned by that account',
    });
    expect(replaceInput.properties?.frames).toMatchObject({
      description: expect.stringContaining('Complete replacement set'),
    });
    expect(listOutput.properties?.data).toMatchObject({
      description: 'Current declared entity iframe definitions',
    });
    expect(replace.destructive).toBe(true);
    expect(replace.outputSchema).toBeDefined();
    expect(toggle.outputSchema).toBeDefined();
  });

  test('entity frame replacement reads declarations back after applying', async () => {
    const client = new FakeClient();
    const path = '/marketplace/developers/companies/3/applications/7/frames';
    client.responses.set(path, {
      success: true,
      data: [{ title: 'Employee', url: 'https://example.com/frame', slug: 'employee' }],
    });
    const target = buildTools(testConfig, client).find(
      (item) => item.name === 'integrations_hub_replace_entity_frames'
    )!;
    const result = await target.handler({
      mode: 'apply',
      partner_id: 3,
      application_id: 7,
      frames: [{ title: 'Employee', url: 'https://example.com/frame', slug: 'employee' }],
      confirmation: 'REPLACE FRAMES FOR APPLICATION 7',
    });

    expect(client.calls.filter((call) => call.path === path)).toHaveLength(2);
    expect(result).toMatchObject({
      verification: {
        declarations_read_back: { success: true },
        existing_installations_updated: false,
      },
    });
  });

  test('sidebar frame installation reports its effective result as unverified', async () => {
    const client = new FakeClient();
    const target = buildTools(testConfig, client).find(
      (item) => item.name === 'integrations_hub_install_sidebar_frame'
    )!;
    const result = await target.handler({
      mode: 'apply',
      partner_id: 3,
      application_id: 7,
      location_id: 55,
      type: 'chat',
      url: 'https://example.com/chat',
      confirmation: 'INSTALL chat FRAME FOR APPLICATION 7 AT LOCATION 55',
    });

    expect(client.calls.map((call) => call.path)).toEqual(
      expect.arrayContaining([
        '/marketplace/application/install_frame',
        '/marketplace/salon/55/application/7',
      ])
    );
    expect(result).toMatchObject({
      verification: { effective_sidebar_frame_verified: false, outcome: 'unverified' },
    });
    expect(target.destructive).toBe(true);
    expect(target.outputSchema).toBeDefined();
  });

  test('sidebar frame removal requires an explicit remove confirmation', async () => {
    const client = new FakeClient();
    const target = buildTools(testConfig, client).find(
      (item) => item.name === 'integrations_hub_install_sidebar_frame'
    )!;
    const input = {
      mode: 'apply' as const,
      partner_id: 3,
      application_id: 7,
      location_id: 55,
      type: 'chat' as const,
      url: null,
    };

    await expect(
      target.handler({
        ...input,
        confirmation: 'INSTALL chat FRAME FOR APPLICATION 7 AT LOCATION 55',
      })
    ).rejects.toThrow('REMOVE chat FRAME FOR APPLICATION 7 AT LOCATION 55');
    expect(client.calls).toHaveLength(0);

    await target.handler({
      ...input,
      confirmation: 'REMOVE chat FRAME FOR APPLICATION 7 AT LOCATION 55',
    });
    expect(
      client.calls.find((call) => call.path === '/marketplace/application/install_frame')
    ).toMatchObject({ options: { body: { type: 'chat', url: null } } });
  });

  test('payment-link request includes the required tariff option', async () => {
    const client = new FakeClient();
    const target = buildTools(testConfig, client).find(
      (item) => item.name === 'integrations_hub_get_payment_link'
    )!;
    await target.handler({
      partner_id: 3,
      application_id: 7,
      location_id: 55,
      tariff_option_id: 9,
      discount: 15,
    });
    expect(client.calls.at(-1)).toMatchObject({
      path: '/marketplace/application/payment_link',
      options: {
        query: { salon_id: 55, application_id: 7, tariff_option_id: 9, discount: 15 },
      },
    });
  });

  test('lifecycle validation uses the owned developer-account token', async () => {
    const target = buildTools(testConfig, new FakeClient()).find(
      (item) => item.name === 'integrations_hub_validate_lifecycle_callback'
    )!;
    await expect(
      target.handler({
        partner_id: 3,
        payload: {
          salon_id: 55,
          application_id: 7,
          event: 'uninstall',
          partner_token: 'owned-partner-token',
        },
      })
    ).resolves.toMatchObject({ valid: true, token_valid: true });
  });

  test('payment lifecycle validation checks the documented HMAC payload', async () => {
    const target = buildTools(testConfig, new FakeClient()).find(
      (item) => item.name === 'integrations_hub_validate_lifecycle_callback'
    )!;
    const sign = createHmac('sha256', 'owned-partner-token')
      .update('salon_id=55&amount=100&discount=5')
      .digest('hex');
    await expect(
      target.handler({
        partner_id: 3,
        payload: {
          salon_id: 55,
          application_id: 7,
          event: 'payment',
          partner_token: 'owned-partner-token',
          payment_id: 11,
          amount: 100,
          currency_iso: 'BRL',
          discount: 5,
          period_from: '2026-09-12 10:00:00',
          period_to: '2026-10-12 10:00:00',
          payment_date: '2026-09-12 10:00:00',
          tariff_option_id: 9,
          sign,
        },
      })
    ).resolves.toMatchObject({ valid: true, token_valid: true, signature_valid: true });
  });
});
