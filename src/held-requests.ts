interface Message {
  id?: unknown;
  method?: unknown;
  params?: { requestId?: unknown };
}

/** A JSON-RPC request: neither a notification nor the client's answer to a request of the server. */
export function isRequest(message: unknown): message is Message {
  const { id, method } = (message ?? {}) as Message;
  return id !== undefined && method !== undefined;
}

export interface HeldBody {
  /** The ids cancelled so far; it fills while the body is held. */
  cancelled: ReadonlySet<unknown>;
  release: () => void;
}

/**
 * Requests this server has received and their session's transport has not taken yet: they wait for
 * the caller's identity or the Hub grant. The MCP server drops a `notifications/cancelled` for a
 * request it has not seen, so the write it was meant to stop would still run. The cancellation is
 * noted here instead, and the tool call checks it before it does anything.
 */
export class HeldRequests {
  private readonly holds = new Set<{
    session: object;
    ids: Set<unknown>;
    cancelled: Set<unknown>;
  }>();

  hold(session: object, body: unknown): HeldBody {
    const requests = (Array.isArray(body) ? body : [body]).filter(isRequest);
    const held = {
      session,
      ids: new Set(requests.map((request) => request.id)),
      cancelled: new Set<unknown>(),
    };
    this.holds.add(held);
    return { cancelled: held.cancelled, release: () => this.holds.delete(held) };
  }

  /**
   * Call it with every message the transport accepts, before the MCP server gets it. From then on
   * the MCP server itself can cancel an accepted request, so no moment is left uncovered.
   */
  accept(session: object, message: object): void {
    const { id, method, params } = message as Message;
    for (const held of this.holds) {
      if (held.session !== session) continue;
      if (isRequest(message)) held.ids.delete(id);
      else if (method === 'notifications/cancelled' && held.ids.has(params?.requestId))
        held.cancelled.add(params?.requestId);
    }
  }
}
