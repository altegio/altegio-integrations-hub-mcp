import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import type { MarketplaceClient } from './client.js';
import { runWithContext } from './context.js';

/** biz.erp `CredentialPrefix::AccessToken`: an Altegio OAuth access token, opaque to the proxy. */
const ACCESS_TOKEN_PREFIX = 'ag_at_';
/** What the proxy accepts as a user id and as an e-mail (mcp-proxy lib/altegio-identities.js). */
const USER_ID = /^[1-9][0-9]{0,11}$/;
const HEADER_SAFE_EMAIL = /^[!-?A-~]{1,64}@[!-?A-~]{1,189}$/;
const KNOWN_MS = 60 * 60_000;
const UNKNOWN_MS = 60_000;
const LOOKUP_TIMEOUT_MS = 2_000;
const MAX_REMEMBERED = 10_000;
/** The proxy forwards any `ag_at_` string unverified, so strangers can start lookups. As in Pro. */
const MAX_LOOKUPS = 32;

function tokenKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface Caller {
  userId: string;
  email?: string;
}

/**
 * Who an Altegio access token belongs to, for the platform's usage reports.
 *
 * The proxy cannot read an `ag_at_` token, so it learns the person from the response: the user id
 * becomes the request's subject in its log, the e-mail goes to the identity store the weekly report
 * reads, and both headers are stripped before the response leaves. Pro answers with them already;
 * without them every Hub request is logged under a token pseudonym and counted as nobody.
 *
 * Telemetry only: a failed or slow lookup names nobody and never changes the answer. A person is
 * kept per token for an hour, a failed lookup for a minute, and overlapping requests of one token
 * share one lookup. Beyond 32 lookups at once a new token goes unnamed until a later request.
 */
export class CallerIdentity {
  private readonly remembered = new Map<string, { caller?: Caller; until: number }>();
  private readonly inFlight = new Map<string, Promise<Caller | undefined>>();

  constructor(
    private readonly client: Pick<MarketplaceClient, 'request'>,
    private readonly now: () => number = Date.now,
    private readonly timeoutMs = LOOKUP_TIMEOUT_MS
  ) {}

  /** The person an earlier lookup named. Never asks, so it costs nothing to call. */
  known(token: string): Caller | undefined {
    return this.recall(tokenKey(token))?.caller;
  }

  find(token: string): Promise<Caller | undefined> {
    const key = tokenKey(token);
    const kept = this.recall(key);
    if (kept) return Promise.resolve(kept.caller);
    const running = this.inFlight.get(key);
    if (running) return running;
    if (this.inFlight.size >= MAX_LOOKUPS) return Promise.resolve(undefined);
    const lookup = this.load(token)
      .then((caller) => {
        this.remember(key, caller);
        return caller;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, lookup);
    return lookup;
  }

  private recall(key: string): { caller?: Caller } | undefined {
    const kept = this.remembered.get(key);
    return kept && kept.until > this.now() ? kept : undefined;
  }

  private async load(token: string): Promise<Caller | undefined> {
    try {
      const profile = await runWithContext(
        { userToken: token, signal: AbortSignal.timeout(this.timeoutMs) },
        () => this.client.request('/user/data', { lane: 'user' })
      );
      const data = (profile as { data?: { id?: unknown; email?: unknown } } | null)?.data;
      const id =
        typeof data?.id === 'number' || typeof data?.id === 'string' ? String(data.id) : '';
      if (!USER_ID.test(id)) return undefined;
      const email = typeof data?.email === 'string' ? data.email.trim() : '';
      return HEADER_SAFE_EMAIL.test(email) ? { userId: id, email } : { userId: id };
    } catch {
      return undefined;
    }
  }

  private remember(key: string, caller: Caller | undefined): void {
    this.remembered.delete(key);
    this.remembered.set(key, { caller, until: this.now() + (caller ? KNOWN_MS : UNKNOWN_MS) });
    if (this.remembered.size > MAX_REMEMBERED) {
      const oldest = this.remembered.keys().next().value;
      if (oldest !== undefined) this.remembered.delete(oldest);
    }
  }
}

function accessToken(request: Request): string | undefined {
  const header = request.headers['x-altegio-user-token'];
  const token = (Array.isArray(header) ? header[0] : header)?.trim();
  return token?.startsWith(ACCESS_TOKEN_PREFIX) ? token : undefined;
}

function setCaller(response: Response, caller: Caller | undefined): void {
  if (!caller || response.headersSent) return;
  response.setHeader('X-Altegio-User-Id', caller.userId);
  if (caller.email) response.setHeader('X-Altegio-User-Email', caller.email);
}

/**
 * Names the person behind an `ag_at_` request in `X-Altegio-User-Id` and `X-Altegio-User-Email`,
 * asking Altegio about a token it does not know yet. Call it once the request holds its session: a
 * lookup must not let an idle session close under it.
 */
export async function nameCaller(
  identity: CallerIdentity,
  request: Request,
  response: Response
): Promise<void> {
  const token = accessToken(request);
  if (token) setCaller(response, await identity.find(token));
}

/**
 * The same headers from an earlier lookup only, for answers that must not wait or cause a request:
 * refusals, which anyone can provoke, and the stream and the end of a session.
 */
export function nameKnownCaller(
  identity: CallerIdentity,
  request: Request,
  response: Response
): void {
  const token = accessToken(request);
  if (token) setCaller(response, identity.known(token));
}
