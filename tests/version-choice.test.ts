import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport, type ElicitResult } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createServer } from '../src/server.js';
import { buildTools } from '../src/tools.js';
import { FakeClient, testConfig } from './helpers.js';

const V1 = 'integrations_hub_create_application';
const V3 = 'integrations_hub_v3_create_app';
const ASK =
  'Before creating an application, ask the user whether they want a v1 or a v3 application and do not choose for them.';

const v1Args = (mode: 'plan' | 'apply'): Record<string, unknown> => ({
  mode,
  partner_id: 3,
  application: {
    title: 'Smart Reminders',
    short_description: 'Reminders',
    category_id: 1,
    country_ids: [1],
    website_url: 'https://example.com',
    price: '',
    trial_duration: 0,
    channels: [],
    permissions: {},
    slug: 'SmartReminders',
    monetization_type: 'free',
  },
});
const v3Args = (mode: 'plan' | 'apply'): Record<string, unknown> => ({
  mode,
  partner_id: 3,
  app_version: 'v3',
  app: { title: 'Smart Reminders' },
  idempotency_key: `create-${Math.random().toString(36).slice(2, 10)}`,
});
const argsFor = (name: string, mode: 'plan' | 'apply'): Record<string, unknown> =>
  name === V1 ? v1Args(mode) : v3Args(mode);

describe('version choice before creating an application', () => {
  let directory: string;
  let writes: string[];
  let asked: Array<Record<string, unknown>>;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'hub-version-'));
    writes = [];
    asked = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const method = init?.method ?? 'GET';
      const path = new URL(String(input)).pathname;
      if (method !== 'GET') writes.push(`${method} ${path}`);
      if (path.startsWith('/api/v3/'))
        return new Response(
          JSON.stringify(
            method === 'GET'
              ? { object: 'list', data: [], has_more: false, next_cursor: null }
              : { id: 48, title: 'Smart Reminders', oauth_client: null }
          ),
          { status: method === 'GET' ? 200 : 201 }
        );
      return new Response(
        JSON.stringify({ success: true, data: method === 'GET' ? [] : { id: 7 } })
      );
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  async function connect(options: {
    answer?: ElicitResult | Error;
    elicitation?: boolean;
    modern?: boolean;
  }): Promise<{ client: Client; close: () => Promise<void> }> {
    const config = {
      ...testConfig,
      ALTEGIO_USER_TOKEN: 'ag_pk_stdio',
      INTEGRATIONS_HUB_MCP_STATE_DIR: directory,
    };
    const client = new Client(
      { name: 'version-choice', version: '1' },
      {
        capabilities: options.elicitation === false ? {} : { elicitation: { form: {} } },
        ...(options.modern ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
      }
    );
    if (options.elicitation !== false)
      client.setRequestHandler('elicitation/create', async (request) => {
        asked.push(request.params as Record<string, unknown>);
        if (options.answer instanceof Error) throw options.answer;
        return options.answer ?? { action: 'cancel' };
      });
    if (options.modern) {
      // Protocol 2026-07-28 is served only through the SDK's HTTP entry.
      const handler = createMcpHandler(() => createServer(config), { legacy: 'reject' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL('http://mcp.test/mcp'), {
          fetch: (url, init): Promise<Response> => handler.fetch(new Request(url, init)),
        })
      );
      return {
        client,
        close: async (): Promise<void> => {
          await client.close();
          await handler.close();
        },
      };
    }
    const server = createServer(config);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return {
      client,
      close: async (): Promise<void> => {
        await client.close();
        await server.close();
      },
    };
  }

  async function callText(
    client: Client,
    name: string,
    args: Record<string, unknown>
  ): Promise<{ isError: boolean; text: string }> {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text?: string }>).map((item) => item.text).join('\n');
    return { isError: result.isError === true, text };
  }

  test('the v1 create input schema is byte-identical to main', async () => {
    const fixture = JSON.parse(
      await readFile(
        new URL('./fixtures/v1-create-application.input-schema.json', import.meta.url),
        'utf8'
      )
    );
    const tool = buildTools(testConfig, new FakeClient()).find((item) => item.name === V1)!;
    expect(JSON.stringify(z.toJSONSchema(tool.schema))).toBe(JSON.stringify(fixture));
  });

  test('both create tools and the server instructions tell the agent to ask', async () => {
    const { client, close } = await connect({ elicitation: false });
    try {
      const { tools } = await client.listTools();
      for (const name of [V1, V3]) {
        const description = tools.find((item) => item.name === name)!.description!;
        expect(description).toContain(ASK);
        expect(description).toMatch(/v3: .*recommended/);
        expect(description).toMatch(/v1: .*partner token/);
      }
      expect(client.getInstructions()).toContain(ASK);
    } finally {
      await close();
    }
  });

  test.each([
    [V1, 'v1'],
    [V3, 'v3'],
  ])('%s runs when the user picks %s', async (name, version) => {
    const { client, close } = await connect({
      answer: { action: 'accept', content: { app_version: version } },
    });
    try {
      const result = await callText(client, name, argsFor(name, 'apply'));
      expect(result.isError).toBe(false);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({
        requestedSchema: {
          type: 'object',
          properties: { app_version: { type: 'string', enum: ['v1', 'v3'] } },
          required: ['app_version'],
        },
      });
      expect(JSON.stringify(asked[0]!.requestedSchema)).not.toContain('default');
      expect(writes).toHaveLength(1);
    } finally {
      await close();
    }
  });

  test.each([
    [V1, 'v3', V3],
    [V3, 'v1', V1],
  ])('%s refuses when the user picks %s and names %s', async (name, other, otherTool) => {
    const { client, close } = await connect({
      answer: { action: 'accept', content: { app_version: other } },
    });
    try {
      const result = await callText(client, name, argsFor(name, 'apply'));
      expect(result.isError).toBe(true);
      expect(result.text).toContain(otherTool);
      expect(result.text).toContain('409');
      expect(writes).toEqual([]);
    } finally {
      await close();
    }
  });

  test.each([
    [V1, 'decline'],
    [V1, 'cancel'],
    [V3, 'decline'],
    [V3, 'cancel'],
  ] as const)('%s is cancelled when the user answers %s', async (name, action) => {
    const { client, close } = await connect({ answer: { action } });
    try {
      const result = await callText(client, name, argsFor(name, 'apply'));
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/creation cancelled/i);
      expect(writes).toEqual([]);
    } finally {
      await close();
    }
  });

  test.each([V1, V3])('%s is cancelled when the host fails to ask', async (name) => {
    const { client, close } = await connect({ answer: new Error('host dialog failed') });
    try {
      const result = await callText(client, name, argsFor(name, 'apply'));
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/creation cancelled/i);
      expect(writes).toEqual([]);
    } finally {
      await close();
    }
  });

  test.each([V1, V3])('%s proceeds without asking when the host cannot ask', async (name) => {
    const { client, close } = await connect({ elicitation: false });
    try {
      const result = await callText(client, name, argsFor(name, 'apply'));
      expect(result.isError).toBe(false);
      expect(writes).toHaveLength(1);
    } finally {
      await close();
    }
  });

  test.each([V1, V3])('%s plan mode never asks', async (name) => {
    const { client, close } = await connect({
      answer: { action: 'accept', content: { app_version: 'v3' } },
    });
    try {
      const result = await callText(client, name, argsFor(name, 'plan'));
      expect(result.isError).toBe(false);
      expect(asked).toEqual([]);
      expect(writes).toEqual([]);
    } finally {
      await close();
    }
  });

  test.each([V1, V3])(
    '%s on a 2025-era session still asks when the request carries 2026-07-28 metadata',
    async (name) => {
      const { client, close } = await connect({});
      try {
        const result = await client.callTool({
          name,
          arguments: argsFor(name, 'apply'),
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
        });
        expect(asked).toHaveLength(1);
        expect(result.isError).toBe(true);
        expect(writes).toEqual([]);
      } finally {
        await close();
      }
    }
  );

  test.each([
    ['v3', false],
    ['v1', true],
  ] as const)(
    'protocol 2026-07-28 round trip: answer %s on v3 create, refused=%s',
    async (version, refused) => {
      const { client, close } = await connect({
        modern: true,
        answer: { action: 'accept', content: { app_version: version } },
      });
      try {
        const result = await callText(client, V3, argsFor(V3, 'apply'));
        expect(asked).toHaveLength(1);
        expect(result.isError).toBe(refused);
        expect(writes).toHaveLength(refused ? 0 : 1);
      } finally {
        await close();
      }
    }
  );
});
