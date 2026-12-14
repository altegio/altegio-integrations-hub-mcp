import type { MarketplaceClient } from './client.js';
import { requestContext, runWithContext } from './context.js';
import { MarketplaceError } from './errors.js';

export type GrantNeed = 'read' | 'write';

const NO_ACCESS =
  'This connection has no Integrations Hub access. Sign in again through the Integrations Hub MCP server.';
const READ_ONLY = 'This connection can read the Integrations Hub but cannot change it.';
export const SIGN_IN_EXPIRED =
  'The Altegio sign-in of this connection has expired or was withdrawn. Sign in again through the Integrations Hub MCP server.';
const HUB_RESOURCE = 'developer_member';
const SCOPE: Record<GrantNeed, string> = {
  read: 'marketplace_apps:read',
  write: 'marketplace_apps:write',
};

/** Only a timeout, rate limit, server error or network failure is worth retrying. */
function transient(error: unknown): boolean {
  if (!(error instanceof MarketplaceError)) return true;
  return (
    error.status === undefined ||
    error.status === 408 ||
    error.status === 429 ||
    error.status >= 500
  );
}

function unverified(error: unknown): MarketplaceError {
  const upstream = error instanceof MarketplaceError ? error : undefined;
  if (!transient(error))
    return new MarketplaceError(
      `Could not confirm Integrations Hub access: the API answered ${upstream!.status}${upstream!.problem?.code ? ` ${upstream!.problem.code}` : ''}.`,
      403,
      undefined,
      { problem: upstream!.problem, requestId: upstream!.requestId }
    );
  return new MarketplaceError(
    'Could not verify Integrations Hub access right now; retry the call.',
    503,
    undefined,
    {
      retryable: true,
      retryAfter: upstream?.retryAfter,
      requestId: upstream?.requestId,
    }
  );
}

/** The Hub scopes of the list, or undefined when the body is not the list this server expects. */
function hubScopes(body: unknown): Set<string> | undefined {
  const list = body as { object?: unknown; data?: unknown } | null;
  if (!list || list.object !== 'list' || !Array.isArray(list.data)) return undefined;
  const scopes = new Set<string>();
  for (const item of list.data as unknown[]) {
    const resource = item as { type?: unknown; scopes?: unknown } | null;
    if (resource?.type !== HUB_RESOURCE || !Array.isArray(resource.scopes)) continue;
    for (const scope of resource.scopes) {
      if (typeof scope === 'string') scopes.add(scope);
    }
  }
  return scopes;
}

/**
 * Proves, per HTTP tool call, that the caller's token carries the Integrations Hub grant, for the v1
 * and the v3 tools alike. The API lists the grant in GET /oauth/accessible-resources; the answer is
 * never kept, so a withdrawn grant stops the very next call. Each need is one scope, as the API's
 * own gate judges it: a write scope does not stand in for the read scope.
 */
export class HubGrantGate {
  private readonly inFlight = new Map<string, Promise<Set<string>>>();

  constructor(private readonly client: Pick<MarketplaceClient, 'accessibleResources'>) {}

  async assert(need: GrantNeed): Promise<void> {
    const token = requestContext()?.userToken;
    if (!token)
      throw new MarketplaceError('An Altegio user token is required for this operation.', 401);
    const scopes = await (requestContext()?.hubGrant ?? this.scopes(token));
    if (scopes.has(SCOPE[need])) return;
    throw new MarketplaceError(
      need === 'write' && scopes.has(SCOPE.read) ? READ_ONLY : NO_ACCESS,
      403
    );
  }

  /**
   * The Hub scopes of a token. Calls of one token that overlap share one request; nothing outlives
   * it. A token the API no longer accepts is rejected with status 401.
   */
  scopes(token: string): Promise<Set<string>> {
    const running = this.inFlight.get(token);
    if (running) return running;
    // Without the caller's abort signal: a cancelled call must not fail the calls sharing this request.
    const request = runWithContext({ userToken: token }, () => this.load()).finally(() =>
      this.inFlight.delete(token)
    );
    this.inFlight.set(token, request);
    return request;
  }

  private async load(): Promise<Set<string>> {
    let answer: { status: number; body: unknown };
    try {
      answer = await this.client.accessibleResources();
    } catch (error) {
      if (error instanceof MarketplaceError && error.status === 401)
        throw new MarketplaceError(SIGN_IN_EXPIRED, 401, undefined, {
          requestId: error.requestId,
        });
      throw unverified(error);
    }
    const scopes = answer.status === 200 ? hubScopes(answer.body) : undefined;
    if (!scopes)
      throw new MarketplaceError(
        `Could not confirm Integrations Hub access: the API answered ${answer.status} without the list of accessible resources.`,
        502
      );
    return scopes;
  }
}
