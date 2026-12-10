import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { buildTools } from '../src/tools.js';
import { FakeClient, testConfig } from './helpers.js';

describe('tool contracts', () => {
  test('lists exactly the supported tools', () => {
    const names = buildTools(testConfig, new FakeClient()).map((tool) => tool.name);
    expect(names.sort()).toEqual([
      'feedback_submit',
      'integrations_hub_create_application',
      'integrations_hub_create_developer_account',
      'integrations_hub_delete_developer_account',
      'integrations_hub_get_application',
      'integrations_hub_get_catalog_metadata',
      'integrations_hub_get_conversion_statistics',
      'integrations_hub_get_statistics',
      'integrations_hub_list_applications',
      'integrations_hub_list_available_rights',
      'integrations_hub_list_developer_accounts',
      'integrations_hub_list_entity_frames',
      'integrations_hub_list_reviews',
      'integrations_hub_replace_entity_frames',
      'integrations_hub_save_moderation_instructions',
      'integrations_hub_submit_for_moderation',
      'integrations_hub_update_application',
      'integrations_hub_update_developer_account',
    ]);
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
      (item) => item.name === 'integrations_hub_create_application'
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
    };
    const base = { mode: 'plan', partner_id: 3 };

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

  test('create application is idempotent by slug', async () => {
    const client = new FakeClient();
    const target = buildTools(testConfig, client).find(
      (item) => item.name === 'integrations_hub_create_application'
    )!;
    const result = await target.handler({
      mode: 'apply',
      partner_id: 3,
      application: {
        title: 'Existing app',
        short_description: 'Existing app',
        category_id: 1,
        country_ids: [1],
        website_url: 'https://example.com',
        price: '0',
        trial_duration: 0,
        channels: [],
        permissions: {},
        callback_url: '',
        registration_redirect_url: '',
        is_personal_data_access_needed: false,
        is_multiple_salons_allowed: false,
        is_iframe: false,
        slug: 'ExistingApp',
        is_nonpublic: true,
        monetization_type: 'free',
      },
    });
    expect(client.calls).toHaveLength(0);
    expect(result).toMatchObject({ applied: false, idempotent: true });
  });

  test('application plan preserves embedded settings iframe configuration', async () => {
    const client = new FakeClient();
    const target = buildTools(testConfig, client).find(
      (item) => item.name === 'integrations_hub_create_application'
    )!;
    const result = await target.handler({
      mode: 'plan',
      partner_id: 3,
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

  test('refuses moderation submission without confirmation or current ownership', async () => {
    const client = new FakeClient();
    const target = buildTools(testConfig, client).find(
      (item) => item.name === 'integrations_hub_submit_for_moderation'
    )!;
    const input = { mode: 'apply', partner_id: 3, application_id: 7 };
    const confirmation = 'SUBMIT APPLICATION 7 FOR MODERATION';
    await expect(target.handler(input)).rejects.toThrow(confirmation);
    client.applications = [];
    await expect(target.handler({ ...input, confirmation })).rejects.toMatchObject({ status: 403 });
    expect(client.calls).toHaveLength(0);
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
});
