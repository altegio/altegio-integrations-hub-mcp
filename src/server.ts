import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/server';
import {
  ProtocolErrorCode,
  ProtocolError,
  type Tool,
  type ServerContext,
  type CallToolResult,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Config } from './config.js';
import { safeError } from './errors.js';
import {
  FEEDBACK_NUDGE,
  FEEDBACK_TOOL,
  invitesFeedback,
  logSafeToken,
  requestPrincipalKey,
  sessionLogId,
} from './feedback.js';
import { MarketplaceClient } from './client.js';
import { HubGrantGate } from './hub-grant.js';
import { redactSecrets } from './redact.js';
import { logToolError } from './tool-error-log.js';
import { buildTools, type ToolCall, type ToolSpec } from './tools.js';
import { parseRequestContext, requestContext, runWithContext } from './context.js';

const currentDirectory = dirname(fileURLToPath(import.meta.url));
const docsDirectory = resolve(currentDirectory, '..', 'docs');

const resources = [
  {
    uri: 'altegio://integrations-hub/webhooks',
    name: 'integrations_hub_webhooks',
    title: 'Owner webhook management',
    description:
      'Location entity subscriptions, application lifecycle callbacks, payload semantics, safety limits, and delivery diagnosis.',
    file: 'webhooks.md',
  },
  {
    uri: 'altegio://integrations-hub/internals',
    name: 'integrations_hub_internals',
    title: 'Integrations Hub internals guide',
    description:
      'Source-referenced Biz.ERP architecture, state machine, payloads, frames, callbacks, billing, caches, gates, and limitations.',
    file: 'marketplace-internals.md',
  },
  {
    uri: 'altegio://integrations-hub/embedded-surfaces',
    name: 'integrations_hub_embedded_surfaces',
    title: 'Embedded UI surfaces',
    description:
      'Settings tab, journal sidebar panel and entity tabs: what each hand-off proves about the viewer, how to sign someone in without OAuth, iframe session and framing constraints, and how to edit a live application card.',
    file: 'embedded-surfaces.md',
  },
  {
    uri: 'altegio://integrations-hub/safe-e2e',
    name: 'integrations_hub_safe_e2e',
    title: 'Safe draft-to-install workflow',
    description:
      'A plan-first end-to-end recipe for configuring, installing, activating, checking, updating, and uninstalling an existing draft v1 application.',
    file: 'safe-e2e.md',
  },
  {
    uri: 'altegio://integrations-hub/tool-boundaries',
    name: 'integrations_hub_tool_boundaries',
    title: 'Tool and API boundaries',
    description:
      'Public, Developer Cabinet, partner, and restricted owner-facing surface classification.',
    file: 'tool-boundaries.md',
  },
] as const;

function toTool(spec: ToolSpec): Tool {
  const jsonSchema = z.toJSONSchema(spec.schema) as Tool['inputSchema'];
  return {
    name: spec.name,
    title: spec.title,
    description: spec.description,
    inputSchema: jsonSchema,
    outputSchema: spec.outputSchema
      ? (z.toJSONSchema(spec.outputSchema) as Tool['outputSchema'])
      : undefined,
    annotations: {
      title: spec.title,
      readOnlyHint: spec.readOnly,
      destructiveHint: spec.destructive,
      idempotentHint: spec.idempotent ?? spec.readOnly,
      openWorldHint: spec.openWorld ?? true,
    },
  };
}

/**
 * The fields that tie a tool call's log lines together, and to the proxy's: its request id
 * (`x-mcp-auth-request-id`, the id the proxy logs), transport, a hash of the session, and the
 * client's own name and version from `initialize`. Never arguments or tokens.
 */
function callCorrelation(server: Server, extra: ServerContext): ToolCall['correlation'] {
  const headers = extra.http?.req?.headers;
  const header = (name: string): string | undefined => {
    return headers?.get(name) ?? undefined;
  };
  const client = server.getClientVersion();
  return {
    request_id: logSafeToken(header('x-mcp-auth-request-id') ?? header('x-request-id')),
    route: headers ? '/mcp' : undefined,
    transport: headers ? (extra.sessionId ? 'session' : 'stateless') : 'stdio',
    session: extra.sessionId ? sessionLogId(extra.sessionId) : undefined,
    client_name: logSafeToken(client?.name),
    client_version: logSafeToken(client?.version),
  };
}

export interface ServerOptions {
  /** Shared across HTTP sessions so overlapping calls of one token ask Altegio once. */
  hubGrantGate?: HubGrantGate;
}

export function createServer(config: Config, options: ServerOptions = {}): Server {
  const server = new Server(
    { name: '@altegio/integrations-hub-mcp', version: '0.1.0' },
    {
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
        prompts: { listChanged: false },
      },
      instructions:
        'Automate an Altegio developer account and its Integrations Hub applications. Start with read tools and mode=plan. Developer Cabinet operations use the caller Altegio token. Partner actions verify application ownership. Marketplace administration, moderation decisions, publication, ranking, commissions, and special-offer management are intentionally outside this public MCP. Read altegio://integrations-hub/tool-boundaries before using restricted owner-facing surfaces. Report a bug or a missing capability of this server with feedback_submit (ids only, not user complaints). New applications are v3: create them with integrations_hub_v3_create_app. This server no longer creates v1 applications; the v1 tools keep managing the existing ones.',
    }
  );
  const specs = buildTools(config).sort((left, right) => left.name.localeCompare(right.name));
  const byName = new Map(specs.map((spec) => [spec.name, spec]));
  const hubGrantGate = config.INTEGRATIONS_HUB_REQUIRE_HUB_GRANT
    ? (options.hubGrantGate ?? new HubGrantGate(new MarketplaceClient(config)))
    : undefined;

  server.setRequestHandler('tools/list', async () => ({ tools: specs.map(toTool) }));
  server.setRequestHandler('tools/call', async (request, extra): Promise<CallToolResult> => {
    const spec = byName.get(request.params.name);
    if (!spec)
      throw new ProtocolError(
        ProtocolErrorCode.MethodNotFound,
        `Unknown tool: ${request.params.name}`
      );
    const args = request.params.arguments ?? {};
    const gate = extra.http?.req && spec.name !== FEEDBACK_TOOL ? hubGrantGate : undefined;
    const received = requestContext();
    const caller = extra.http?.req
      ? parseRequestContext(Object.fromEntries(extra.http.req.headers))
      : received;
    try {
      const done = await runWithContext(
        {
          ...caller,
          // The grant the HTTP layer fetched for this same request and token, never another's.
          hubGrant: received?.userToken === caller?.userToken ? received?.hubGrant : undefined,
          signal: extra.mcpReq.signal,
        },
        async () => {
          // A write tool without a plan mode writes on every call.
          const writes =
            !spec.readOnly && (args.mode === 'apply' || !('mode' in spec.schema.shape));
          await gate?.assert(writes ? 'write' : 'read');
          return spec.handler(args, { correlation: callCorrelation(server, extra) });
        }
      );
      const result = redactSecrets(done);
      return {
        content: [
          {
            type: 'text',
            text: spec.resultText ? spec.resultText(result) : JSON.stringify(result, null, 2),
          },
        ],
        structuredContent:
          result && typeof result === 'object' ? (result as Record<string, unknown>) : { result },
      };
    } catch (error) {
      const result = redactSecrets(safeError(error)) as Record<string, unknown>;
      logToolError(error, result, {
        tool: spec.name,
        mode: args.mode,
        correlation: callCorrelation(server, extra),
        principal: runWithContext(caller ?? {}, requestPrincipalKey),
      });
      return {
        isError: true,
        content: [
          { type: 'text', text: JSON.stringify(result, null, 2) },
          // The one moment an agent has both the reason and the details to report a defect.
          ...(invitesFeedback(spec.name, error)
            ? [{ type: 'text' as const, text: FEEDBACK_NUDGE }]
            : []),
        ],
        structuredContent: result,
      };
    }
  });

  server.setRequestHandler('resources/list', async () => ({
    resources: resources.map((resource) => ({
      uri: resource.uri,
      name: resource.name,
      title: resource.title,
      description: resource.description,
      mimeType: 'text/markdown',
    })),
  }));
  server.setRequestHandler('resources/read', async (request) => {
    const resource = resources.find((item) => item.uri === request.params.uri);
    if (!resource)
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Unknown resource: ${request.params.uri}`
      );
    return {
      contents: [
        {
          uri: resource.uri,
          mimeType: 'text/markdown',
          text: await readFile(resolve(docsDirectory, resource.file), 'utf8'),
        },
      ],
    };
  });

  server.setRequestHandler('prompts/list', async () => ({
    prompts: [
      {
        name: 'integrations_hub_safe_draft_rollout',
        description:
          'Drive a safe rollout of an existing draft v1 application with plan/apply checkpoints and final cleanup.',
        arguments: [
          { name: 'partner_id', description: 'Developer account ID', required: true },
          { name: 'location_id', description: 'Dedicated test location ID', required: true },
        ],
      },
    ],
  }));
  server.setRequestHandler('prompts/get', async (request) => {
    if (request.params.name !== 'integrations_hub_safe_draft_rollout') {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Unknown prompt: ${request.params.name}`
      );
    }
    const partnerId = request.params.arguments?.partner_id;
    const locationId = request.params.arguments?.location_id;
    if (!partnerId || !locationId)
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        'partner_id and location_id are required'
      );
    return {
      description: 'Safe draft rollout',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Use developer account ${partnerId} and dedicated test location ${locationId}. Read altegio://integrations-hub/safe-e2e, inspect current accounts/metadata/rights, ask me which existing draft v1 application to use (this server does not create v1 applications), and run every mutation with mode=plan before mode=apply. Keep the app non-public/draft, request minimum permissions, verify pending/active state and callbacks, update one reversible field, verify again, then only uninstall if I explicitly provide the tool's exact confirmation phrase. Submit for human moderation when ready; this public MCP cannot publish or moderate applications.`,
          },
        },
      ],
    };
  });

  return server;
}
