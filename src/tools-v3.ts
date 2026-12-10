import { z } from 'zod';
import type { MarketplaceClient, V3RequestOptions, V3Response } from './client.js';
import { MarketplaceError } from './errors.js';
import type { IdempotencyStore } from './idempotency.js';
import { positiveId } from './schemas.js';
import { tool, type ToolSpec } from './tools.js';

export interface V3ToolDeps {
  client: MarketplaceClient;
  idempotency: IdempotencyStore;
}

const partnerId = positiveId.describe(
  'Developer account ID: the same partner_id the v1 tools use; sent to API v3 as developer_id'
);
const marketplaceAppId = positiveId.describe('V3 marketplace application ID');

function hint(error: MarketplaceError): string | undefined {
  if (error.status === 401)
    return 'Sign in again through the Integrations Hub MCP server: the token is missing, expired or revoked.';
  if (error.status === 403 && error.problem?.code === 'missing_scope')
    return `This connection lacks the required scope${error.problem.detail ? ` (${error.problem.detail})` : ''}; sign in again and approve Integrations Hub access.`;
  if (error.status === 404)
    return 'Either this connection has no Integrations Hub access, the developer account or application is not yours, or the publication card does not exist yet.';
  return undefined;
}

function withHint(error: unknown): unknown {
  if (!(error instanceof MarketplaceError)) return error;
  const sentence = hint(error);
  if (!sentence) return error;
  return new MarketplaceError(`${error.message}. ${sentence}`, error.status, error.details, {
    problem: error.problem,
    retryable: error.retryable,
    retryAfter: error.retryAfter,
    requestId: error.requestId,
  });
}

export function buildV3Tools({ client }: V3ToolDeps): ToolSpec[] {
  const v3 = async (path: string, options: V3RequestOptions = {}): Promise<V3Response> => {
    try {
      return await client.requestV3(path, options);
    } catch (error) {
      throw withHint(error);
    }
  };
  const appPath = (partner: number, app: number): string =>
    `/developers/${partner}/marketplace_apps/${app}`;

  return [
    tool(
      'integrations_hub_v3_list_apps',
      'List the v3 marketplace applications of a developer account, one cursor page at a time. v1 applications are not listed here; use integrations_hub_list_applications for them. Pass next_cursor as cursor while has_more is true.',
      z
        .object({
          partner_id: partnerId,
          cursor: z.string().optional().describe('next_cursor from the previous page'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .optional()
            .describe('Page size, 1-100; default 25'),
        })
        .strict(),
      { readOnly: true },
      async ({ partner_id, cursor, limit }) =>
        (await v3(`/developers/${partner_id}/marketplace_apps`, { query: { cursor, limit } })).body
    ),
    tool(
      'integrations_hub_v3_get_app',
      'Get one v3 marketplace application: scopes, webhook and setup addresses, install link, OAuth client without its secret, readiness and publication status.',
      z.object({ partner_id: partnerId, marketplace_app_id: marketplaceAppId }).strict(),
      { readOnly: true },
      async ({ partner_id, marketplace_app_id }) =>
        (await v3(appPath(partner_id, marketplace_app_id))).body
    ),
    tool(
      'integrations_hub_v3_get_scope_catalog',
      'Get the catalog of Location scopes a v3 marketplace application may request, grouped with titles, hints and badges. Use these codes with integrations_hub_v3_replace_app_scopes.',
      z.object({}).strict(),
      { readOnly: true },
      async () => (await v3('/marketplace_app_scopes')).body
    ),
    tool(
      'integrations_hub_v3_get_publication',
      'Get the marketplace card (publication) of a v3 application with its status and readiness by section. 404 when the card has not been created yet.',
      z.object({ partner_id: partnerId, marketplace_app_id: marketplaceAppId }).strict(),
      { readOnly: true },
      async ({ partner_id, marketplace_app_id }) =>
        (await v3(`${appPath(partner_id, marketplace_app_id)}/publication`)).body
    ),
  ];
}
