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
import { FEEDBACK_NUDGE, invitesFeedback, logSafeToken, sessionLogId } from './feedback.js';
import { redactSecrets } from './redact.js';
import { buildTools, type ToolCall, type ToolSpec } from './tools.js';
import { parseRequestContext, requestContext, runWithContext } from './context.js';

const currentDirectory = dirname(fileURLToPath(import.meta.url));
const docsDirectory = resolve(currentDirectory, '..', 'docs');

const resources = [
  {
    uri: 'altegio://integrations-hub/internals',
    name: 'integrations_hub_internals',
    title: 'Integrations Hub internals guide',
    description:
      'Developer Cabinet account and application contracts, moderation, entity frames, statistics and reviews.',
    file: 'marketplace-internals.md',
  },
  {
    uri: 'altegio://integrations-hub/embedded-surfaces',
    name: 'integrations_hub_embedded_surfaces',
    title: 'Embedded UI surfaces',
    description:
      'Settings iframe configuration, viewer identity, entity tab declarations and full application card updates.',
    file: 'embedded-surfaces.md',
  },
  {
    uri: 'altegio://integrations-hub/safe-e2e',
    name: 'integrations_hub_safe_e2e',
    title: 'Prepare a draft for moderation',
    description:
      'Create a private draft, configure its card and entity frames, and submit it for human moderation.',
    file: 'safe-e2e.md',
  },
  {
    uri: 'altegio://integrations-hub/tool-boundaries',
    name: 'integrations_hub_tool_boundaries',
    title: 'Tool and API boundaries',
    description:
      'Authentication and safety rules for public reads and Developer Cabinet operations.',
    file: 'tool-boundaries.md',
  },
] as const;

function toTool(spec: ToolSpec): Tool {
  const jsonSchema = z.toJSONSchema(spec.schema) as Tool['inputSchema'];
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: jsonSchema,
    outputSchema: spec.outputSchema
      ? (z.toJSONSchema(spec.outputSchema) as Tool['outputSchema'])
      : undefined,
    annotations: {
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

export function createServer(config: Config): Server {
  const server = new Server(
    { name: '@altegio/integrations-hub-mcp', version: '0.1.0' },
    {
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
        prompts: { listChanged: false },
      },
      instructions:
        'Automate an Altegio developer account and its Integrations Hub applications. Start with read tools and mode=plan. Developer Cabinet operations use the caller Altegio token. Marketplace administration, moderation decisions, publication, ranking, commissions, and special-offer management are intentionally outside this public MCP. Read altegio://integrations-hub/tool-boundaries for the authentication and confirmation requirements. Report a bug or a missing capability of this server with feedback_submit (ids only, not user complaints).',
    }
  );
  const specs = buildTools(config).sort((left, right) => left.name.localeCompare(right.name));
  const byName = new Map(specs.map((spec) => [spec.name, spec]));

  server.setRequestHandler('tools/list', async () => ({ tools: specs.map(toTool) }));
  server.setRequestHandler('tools/call', async (request, extra): Promise<CallToolResult> => {
    const spec = byName.get(request.params.name);
    if (!spec)
      throw new ProtocolError(
        ProtocolErrorCode.MethodNotFound,
        `Unknown tool: ${request.params.name}`
      );
    try {
      const result = redactSecrets(
        await runWithContext(
          {
            ...(extra.http?.req
              ? parseRequestContext(Object.fromEntries(extra.http.req.headers))
              : requestContext()),
            signal: extra.mcpReq.signal,
          },
          () =>
            spec.handler(request.params.arguments ?? {}, {
              correlation: callCorrelation(server, extra),
            })
        )
      );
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
          'Prepare a private application draft for moderation with plan/apply checkpoints.',
        arguments: [{ name: 'partner_id', description: 'Developer account ID', required: true }],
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
    if (!partnerId)
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'partner_id is required');
    return {
      description: 'Prepare a draft for moderation',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Use developer account ${partnerId}. Read altegio://integrations-hub/safe-e2e and inspect the catalogue metadata and available rights. Prepare a non-public application with the minimum permissions it needs. Read the current card and frame declarations before planning a replacement. Review each plan before applying it. When ready, save the moderation instructions and ask for confirmation to submit for human review.`,
          },
        },
      ],
    };
  });

  return server;
}
