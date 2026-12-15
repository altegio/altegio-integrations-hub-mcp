import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { MarketplaceError, safeError } from '../src/errors.js';
import { createApp } from '../src/http-server.js';
import { redactSecrets } from '../src/redact.js';
import { requireConfirmation } from '../src/safety.js';
import { createServer } from '../src/server.js';
import { logToolError, TOOL_ERROR_TEXT_LIMITS, toolErrorLog } from '../src/tool-error-log.js';
import { testConfig } from './helpers.js';

let lines: string[];

/** The events written since the test began, parsed. */
const events = (): Array<Record<string, unknown>> =>
  lines.map((line) => JSON.parse(line) as Record<string, unknown>);

const told = (error: unknown): Record<string, unknown> =>
  redactSecrets(safeError(error)) as Record<string, unknown>;

const log = (error: unknown, mode: unknown = 'apply'): void =>
  logToolError(error, told(error), {
    tool: 'integrations_hub_update_application',
    mode,
    correlation: { request_id: 'synthetic-request-id', transport: 'session' },
    principal: 'token-0123456789abcdef',
  });

beforeEach(() => {
  lines = [];
  vi.spyOn(toolErrorLog, 'write').mockImplementation((line) => {
    lines.push(line);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('logToolError', () => {
  test('writes the reason of a refused confirmation', () => {
    let refusal: unknown;
    try {
      requireConfirmation(undefined, 'UPDATE APPLICATION 7');
    } catch (error) {
      refusal = error;
    }
    log(refusal);

    expect(events()).toEqual([
      {
        severity: 'WARNING',
        logger: 'tool-call',
        event: 'tool_error',
        server: 'altegio-integrations-hub-mcp',
        request_id: 'synthetic-request-id',
        transport: 'session',
        principal: 'token-0123456789abcdef',
        tool: 'integrations_hub_update_application',
        mode: 'apply',
        status: 409,
        error: 'Confirmation required. Re-run with confirmation exactly: UPDATE APPLICATION 7',
      },
    ]);
  });

  test('writes what Altegio answered, with secrets and contact details masked', () => {
    log(
      new MarketplaceError(
        'Altegio request failed (422) for PUT /marketplace/developers/companies/5/applications/7',
        422,
        {
          message: 'The contact anna.k@example.com is not allowed',
          partner_token: 'synthetic-partner-token',
          errors: [{ field: 'title', note: 'sent user_token=deadbeefcafe1234' }],
        }
      )
    );

    const [event] = events();
    expect(event).toMatchObject({
      severity: 'WARNING',
      status: 422,
      error:
        'Altegio request failed (422) for PUT /marketplace/developers/companies/5/applications/7',
    });
    expect(event?.details).toContain('The contact [email] is not allowed');
    expect(event?.details).toContain('"field":"title"');
    expect(lines[0]).not.toContain('anna.k@example.com');
    expect(lines[0]).not.toContain('synthetic-partner-token');
    expect(lines[0]).not.toContain('deadbeefcafe1234');
  });

  test('names the API v3 problem and request, and marks a server error', () => {
    log(
      new MarketplaceError(
        'Altegio request failed (500) for POST /developers/5/marketplace_apps',
        500,
        undefined,
        {
          problem: { code: 'internal_error', title: 'Internal error', detail: 'Try again later' },
          requestId: 'upstream-request-1',
        }
      )
    );

    expect(events()[0]).toMatchObject({
      severity: 'ERROR',
      status: 500,
      problem_code: 'internal_error',
      upstream_request_id: 'upstream-request-1',
      details: expect.stringContaining('Try again later'),
    });
  });

  test('keeps an event in a three-byte script within one Docker log line', () => {
    log(new MarketplaceError('ошибка '.repeat(1000), 422, { message: 'поле '.repeat(5000) }));

    const [event] = events();
    expect(String(event?.error)).toHaveLength(TOOL_ERROR_TEXT_LIMITS.error);
    expect(String(event?.details)).toHaveLength(TOOL_ERROR_TEXT_LIMITS.details);
    expect(Buffer.byteLength(lines[0]!)).toBeLessThan(15_000);
  });

  test('logs a mode only when it is plan or apply', () => {
    log(new Error('boom'), 'apply; token=synthetic-secret');

    expect(events()[0]).not.toHaveProperty('mode');
    expect(events()[0]).toMatchObject({ severity: 'ERROR', error: 'boom' });
  });

  test('never throws when the line cannot be written', () => {
    vi.spyOn(toolErrorLog, 'write').mockImplementation(() => {
      throw new Error('stderr is closed');
    });

    expect(() => log(new Error('boom'))).not.toThrow();
  });
});

describe('tool_error on the served surface', () => {
  const connect = async (): Promise<Client> => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createServer({ ...testConfig, ALTEGIO_USER_TOKEN: 'user-test-token' });
    await server.connect(serverTransport);
    const client = new Client({ name: 'tool-error-test', version: '1.0.0' });
    await client.connect(clientTransport);
    return client;
  };

  test('a call with invalid arguments writes one validation event without the arguments', async () => {
    const client = await connect();
    const result = (await client.callTool({
      name: 'integrations_hub_list_developer_accounts',
      arguments: { unexpected: 'synthetic-argument-value' },
    })) as CallToolResult;
    await client.close();

    expect(result.isError).toBe(true);
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      severity: 'WARNING',
      event: 'tool_error',
      transport: 'stdio',
      client_name: 'tool-error-test',
      tool: 'integrations_hub_list_developer_accounts',
      error_class: 'validation',
    });
    expect(lines[0]).not.toContain('synthetic-argument-value');
  });

  test('a successful call writes nothing', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: [] }))
    );
    const client = await connect();
    const result = (await client.callTool({
      name: 'integrations_hub_list_developer_accounts',
      arguments: {},
    })) as CallToolResult;
    await client.close();

    expect(result.isError).toBeFalsy();
    expect(lines).toEqual([]);
  });

  test('an Altegio refusal over HTTP carries the proxy request id and a hash of the caller', async () => {
    const nativeFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
      String(input).startsWith(testConfig.ALTEGIO_API_BASE)
        ? new Response(JSON.stringify({ success: false, meta: { message: 'No access' } }), {
            status: 403,
          })
        : nativeFetch(input, init)
    );
    const { app } = createApp(testConfig);
    const listener = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => listener.once('listening', resolve));
    const { port } = listener.address() as AddressInfo;
    const client = new Client({ name: 'claude-code', version: '2.3.1' });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
          requestInit: {
            headers: {
              'x-altegio-user-token': 'user-token-a',
              'x-mcp-auth-request-id': 'synthetic-request-id',
            },
          },
        })
      );
      const result = (await client.callTool({
        name: 'integrations_hub_list_developer_accounts',
        arguments: {},
      })) as CallToolResult;
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve()))
      );
    }

    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      severity: 'WARNING',
      event: 'tool_error',
      request_id: 'synthetic-request-id',
      route: '/mcp',
      transport: 'session',
      client_name: 'claude-code',
      principal: expect.stringMatching(/^token-[0-9a-f]{16}$/),
      tool: 'integrations_hub_list_developer_accounts',
      status: 403,
      error: expect.stringContaining('Altegio request failed (403)'),
      details: expect.stringContaining('No access'),
    });
    expect(lines[0]).not.toContain('user-token-a');
  });
});
