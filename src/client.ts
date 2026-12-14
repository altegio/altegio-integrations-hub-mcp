import type { Config } from './config.js';
import { requestContext } from './context.js';
import { MarketplaceError, type ProblemDetails } from './errors.js';

export type AuthLane = 'public' | 'user' | 'partner' | 'v3';

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  lane: AuthLane;
  host?: 'api' | 'app';
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  contentType?: 'application/json' | 'application/merge-patch+json';
  idempotencyKey?: string;
  partnerToken?: string;
  /** 'manual' returns a 3xx as an error instead of following it. */
  redirect?: 'manual';
}

export type V3RequestOptions = Omit<RequestOptions, 'lane' | 'host' | 'partnerToken'>;

export interface V3Response {
  status: number;
  body: unknown;
  requestId?: string;
  rateLimit?: { policy?: string; remaining?: string; reset?: string };
}

interface ApiEnvelope {
  success?: boolean;
  data?: unknown;
  meta?: unknown;
}

const problemFields = ['type', 'title', 'detail', 'code', 'instance'] as const;

function problemFrom(body: unknown): ProblemDetails | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const record = body as Record<string, unknown>;
  if (typeof record.code !== 'string' && typeof record.type !== 'string') return undefined;
  const problem: ProblemDetails = {};
  for (const field of problemFields) {
    if (typeof record[field] === 'string') problem[field] = record[field];
  }
  if (Array.isArray(record.errors)) problem.errors = record.errors;
  return problem;
}

function header(response: Response, name: string): string | undefined {
  return response.headers.get(name) ?? undefined;
}

export class MarketplaceClient {
  constructor(private readonly config: Config) {}

  private userToken(): string | undefined {
    return requestContext()?.userToken ?? this.config.ALTEGIO_USER_TOKEN;
  }

  private requireUserToken(): string {
    const token = this.userToken();
    if (!token)
      throw new MarketplaceError('An Altegio user token is required for this operation.', 401);
    return token;
  }

  private async send(
    url: URL,
    method: string,
    headers: Record<string, string>,
    body: unknown,
    redirect: 'manual' | 'follow' = 'follow'
  ): Promise<{ response: Response; parsed: unknown }> {
    const callerSignal = requestContext()?.signal;
    const signal = AbortSignal.any([
      AbortSignal.timeout(30_000),
      ...(callerSignal ? [callerSignal] : []),
    ]);
    signal.throwIfAborted();
    const response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect,
      signal,
    });
    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { message: text.slice(0, 1000) };
      }
    }
    return { response, parsed };
  }

  private url(base: string, path: string, query: RequestOptions['query']): URL {
    const url = new URL(`${base.replace(/\/$/, '')}/${path.replace(/^\//, '')}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url;
  }

  async request(path: string, options: RequestOptions): Promise<unknown> {
    if (options.lane === 'v3') return (await this.requestV3(path, options)).body;
    const method = options.method ?? 'GET';
    const base =
      options.host === 'app' ? this.config.ALTEGIO_APP_BASE : this.config.ALTEGIO_API_BASE;
    const url = this.url(base, path, options.query);

    const headers: Record<string, string> = { Accept: 'application/vnd.api.v2+json' };
    if (options.lane !== 'public') {
      const partnerToken = options.partnerToken ?? this.config.ALTEGIO_PARTNER_TOKEN;
      if (!partnerToken)
        throw new MarketplaceError('ALTEGIO_PARTNER_TOKEN is required for v1 tools.', 500);
      const auth = [`Bearer ${partnerToken}`];
      if (options.lane === 'user') auth.push(`User ${this.requireUserToken()}`);
      headers.Authorization = auth.join(', ');
    }
    if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';

    const { response, parsed } = await this.send(url, method, headers, options.body);
    if (!response.ok) {
      const envelope = parsed as ApiEnvelope | null;
      throw new MarketplaceError(
        `Altegio request failed (${response.status}) for ${method} ${url.pathname}`,
        response.status,
        envelope?.meta ?? parsed
      );
    }
    return parsed;
  }

  /** Public API v3: the caller's own token is the only credential, and errors are problem+json. */
  async requestV3(path: string, options: V3RequestOptions): Promise<V3Response> {
    return this.sendV3(this.url(this.config.ALTEGIO_API_V3_BASE, path, options.query), options);
  }

  /**
   * What the caller's token can reach: Locations, chains and the Integrations Hub grant. The route
   * is on the API host itself, outside /api/v3. A redirect is returned as an error, not followed.
   */
  async accessibleResources(): Promise<V3Response> {
    return this.sendV3(new URL('/oauth/accessible-resources', this.config.ALTEGIO_API_V3_BASE), {
      redirect: 'manual',
    });
  }

  private async sendV3(url: URL, options: V3RequestOptions): Promise<V3Response> {
    const method = options.method ?? 'GET';
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${this.requireUserToken()}`,
    };
    if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
    if (options.body !== undefined)
      headers['Content-Type'] = options.contentType ?? 'application/json';

    const { response, parsed } = await this.send(
      url,
      method,
      headers,
      options.body,
      options.redirect
    );
    const requestId = header(response, 'x-request-id');
    if (!response.ok) {
      const problem = problemFrom(parsed);
      throw new MarketplaceError(
        `Altegio request failed (${response.status}) for ${method} ${url.pathname}`,
        response.status,
        problem ? undefined : parsed,
        {
          problem,
          retryable: response.status === 429 || response.status >= 500,
          retryAfter: header(response, 'retry-after'),
          requestId,
        }
      );
    }
    const policy = header(response, 'ratelimit-policy');
    const remaining = header(response, 'ratelimit-remaining');
    const reset = header(response, 'ratelimit-reset');
    return {
      status: response.status,
      body: parsed,
      ...(requestId ? { requestId } : {}),
      ...(policy || remaining || reset ? { rateLimit: { policy, remaining, reset } } : {}),
    };
  }

  async ownedApplications(partnerId: number): Promise<Array<Record<string, unknown>>> {
    const response = (await this.request(
      `/marketplace/developers/companies/${partnerId}/applications`,
      { lane: 'user' }
    )) as ApiEnvelope;
    const data = response.data ?? response;
    return Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
  }

  async assertOwnsApplication(partnerId: number, applicationId: number): Promise<void> {
    const applications = await this.ownedApplications(partnerId);
    if (!applications.some((application) => Number(application.id) === applicationId)) {
      throw new MarketplaceError(
        `Application ${applicationId} is not visible in developer account ${partnerId} for the current user.`,
        403
      );
    }
  }

  async partnerTokenForAccount(partnerId: number): Promise<string> {
    const response = (await this.request('/marketplace/developers/companies', {
      lane: 'user',
    })) as ApiEnvelope;
    const accounts = response.data ?? response;
    const account = Array.isArray(accounts)
      ? (accounts as Array<Record<string, unknown>>).find((item) => Number(item.id) === partnerId)
      : undefined;
    const relationship = account?.partner_system as Record<string, unknown> | undefined;
    const partnerSystem = (relationship?.data ?? relationship) as
      Record<string, unknown> | undefined;
    const token = partnerSystem?.token;
    if (typeof token !== 'string' || token.length === 0) {
      throw new MarketplaceError(
        `Developer account ${partnerId} has no partner-system token visible to the current user.`,
        403
      );
    }
    return token;
  }
}
