import { createHash } from 'node:crypto';
import type { MarketplaceClient } from './client.js';
import { requestContext } from './context.js';
import { MarketplaceError } from './errors.js';

export type GrantNeed = 'read' | 'write';

const NO_ACCESS =
  'This connection has no Integrations Hub access. Sign in again through the Integrations Hub MCP server.';
const READ_ONLY = 'This connection can read the Integrations Hub but cannot change it.';
// API ids are 32-bit; a larger JS number can render as "1e+21", which the API refuses before scopes.
const MAX_API_ID = 2_147_483_647;
const WRITES_OFF =
  'Integrations Hub changes are switched off on this server: the API accepted the empty request this server uses to check write access. Tell the server operator.';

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

/**
 * Proves, per HTTP tool call, that the caller's token carries the Integrations Hub grant, for the v1
 * and the v3 tools alike.
 */
export class HubGrantGate {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly granted = new Map<string, number>();
  // Set once the write probe is ever accepted: sending it again could create an app per call.
  private writesOff = false;

  constructor(
    private readonly client: Pick<MarketplaceClient, 'requestV3'>,
    options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}
  ) {
    this.ttlMs = options.ttlMs ?? 120_000;
    this.maxEntries = options.maxEntries ?? 1000;
    this.now = options.now ?? Date.now;
  }

  async assert(need: GrantNeed, probeAccountId?: number): Promise<void> {
    const token = requestContext()?.userToken;
    if (!token)
      throw new MarketplaceError('An Altegio user token is required for this operation.', 401);
    const fingerprint = createHash('sha256').update(token).digest('hex');

    if (!this.cached(`${fingerprint}:read`)) {
      await this.probeRead();
      this.remember(`${fingerprint}:read`);
    }
    if (need === 'read') return;
    if (this.writesOff) throw new MarketplaceError(WRITES_OFF, 500);
    if (this.cached(`${fingerprint}:write`)) return;
    await this.probeWrite(
      Number.isInteger(probeAccountId) && probeAccountId! >= 1 && probeAccountId! <= MAX_API_ID
        ? probeAccountId!
        : 1
    );
    this.remember(`${fingerprint}:write`);
  }

  private async probeRead(): Promise<void> {
    let answer: { status: number; body: unknown };
    try {
      answer = await this.client.requestV3('/marketplace_app_scopes', { redirect: 'manual' });
    } catch (error) {
      if (
        error instanceof MarketplaceError &&
        (error.status === 401 ||
          error.status === 404 ||
          (error.status === 403 && error.problem?.code === 'missing_scope'))
      )
        throw new MarketplaceError(NO_ACCESS, 403);
      throw unverified(error);
    }
    const catalog = answer.body as { object?: unknown } | null;
    if (answer.status !== 200 || catalog?.object !== 'scope_catalog')
      throw new MarketplaceError(
        `Could not confirm Integrations Hub access: the API answered ${answer.status} without the scope catalog.`,
        403
      );
  }

  /**
   * An empty create can never succeed (title is required). The v3 gate checks the scope before
   * account membership, so 422 (member) and 404 resource_not_found (not a member) both prove the
   * write scope. The account id is always a decimal 1..2^31-1: any other path segment gets a 404
   * before the scope check.
   */
  private async probeWrite(accountId: number): Promise<void> {
    let error: unknown;
    let accepted: { status: number; body: unknown } | undefined;
    try {
      accepted = await this.client.requestV3(`/developers/${accountId}/marketplace_apps`, {
        method: 'POST',
        body: {},
        redirect: 'manual',
      });
    } catch (caught) {
      error = caught;
    }
    if (accepted) {
      this.writesOff = true;
      const id = (accepted.body as { id?: unknown } | undefined)?.id;
      process.stderr.write(
        `${JSON.stringify({
          event: 'hub_grant_write_probe_accepted',
          severity: 'ERROR',
          account_id: accountId,
          status: accepted.status,
          ...(typeof id === 'number' || typeof id === 'string' ? { marketplace_app_id: id } : {}),
        })}\n`
      );
      throw new MarketplaceError(WRITES_OFF, 500);
    }
    if (!(error instanceof MarketplaceError)) throw unverified(error);
    if (
      error.status === 422 ||
      (error.status === 404 && error.problem?.code === 'resource_not_found')
    )
      return;
    if (error.status === 403 && error.problem?.code === 'missing_scope')
      throw new MarketplaceError(READ_ONLY, 403);
    if (error.status === 401) throw new MarketplaceError(NO_ACCESS, 403);
    throw unverified(error);
  }

  private cached(key: string): boolean {
    const expiresAt = this.granted.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt > this.now()) return true;
    this.granted.delete(key);
    return false;
  }

  private remember(key: string): void {
    this.granted.delete(key);
    this.granted.set(key, this.now() + this.ttlMs);
    while (this.granted.size > this.maxEntries) {
      this.granted.delete(this.granted.keys().next().value!);
    }
  }
}
