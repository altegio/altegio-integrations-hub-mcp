export interface ProblemDetails {
  type?: string;
  title?: string;
  detail?: string;
  code?: string;
  instance?: string;
  errors?: unknown[];
}

export interface MarketplaceErrorExtra {
  problem?: ProblemDetails;
  retryable?: boolean;
  retryAfter?: string;
  requestId?: string;
}

export class MarketplaceError extends Error {
  readonly problem?: ProblemDetails;
  readonly retryable?: boolean;
  readonly retryAfter?: string;
  readonly requestId?: string;

  constructor(
    message: string,
    readonly status?: number,
    readonly details?: unknown,
    extra: MarketplaceErrorExtra = {}
  ) {
    super(message);
    this.name = 'MarketplaceError';
    this.problem = extra.problem;
    this.retryable = extra.retryable;
    this.retryAfter = extra.retryAfter;
    this.requestId = extra.requestId;
  }
}

/** A refusal by this server itself, with a class an agent or a log query can match. */
export class ToolRefusal extends Error {
  constructor(
    message: string,
    readonly errorClass: 'rate_limited'
  ) {
    super(message);
    this.name = 'ToolRefusal';
  }
}

export function safeError(error: unknown): {
  error: string;
  status?: number;
  details?: unknown;
  problem?: ProblemDetails;
  retryable?: boolean;
  retry_after?: string;
  request_id?: string;
  error_class?: string;
} {
  if (error instanceof MarketplaceError) {
    return {
      error: error.message,
      status: error.status,
      details: error.details,
      ...(error.problem ? { problem: error.problem } : {}),
      ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
      ...(error.retryAfter ? { retry_after: error.retryAfter } : {}),
      ...(error.requestId ? { request_id: error.requestId } : {}),
    };
  }
  if (error instanceof ToolRefusal) {
    return { error: error.message, error_class: error.errorClass };
  }
  return { error: error instanceof Error ? error.message : String(error) };
}
