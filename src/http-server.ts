#!/usr/bin/env node
import { config as loadEnv } from 'dotenv';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import express from 'express';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { isInitializeRequest } from '@modelcontextprotocol/server';
import { loadConfig, type Config } from './config.js';
import { parseRequestContext, runWithContext } from './context.js';
import { createServer } from './server.js';
import { CallerIdentity, nameCaller, nameKnownCaller } from './caller-identity.js';
import { MarketplaceClient } from './client.js';
import { MarketplaceError } from './errors.js';
import { FEEDBACK_TOOL } from './feedback.js';
import { HubGrantGate, SIGN_IN_EXPIRED } from './hub-grant.js';
import { HeldRequests, isRequest } from './held-requests.js';
import { HttpSessionBudget, type HttpSessionLease } from './http-sessions.js';
import { requestGuards } from './http-guards.js';

type TransportMap = Record<string, NodeStreamableHTTPServerTransport>;

/** Docker SIGKILLs a container 10 s after SIGTERM; in-flight requests get most of that. */
const SHUTDOWN_TIMEOUT_MS = 8_000;

function sessionTransport(
  transports: TransportMap,
  sessionId: string | undefined
): NodeStreamableHTTPServerTransport | undefined {
  // Own keys only: a header such as `constructor` is not a session.
  return sessionId && Object.hasOwn(transports, sessionId) ? transports[sessionId] : undefined;
}

function retainForResponse(lease: HttpSessionLease | undefined, response: express.Response): void {
  if (!lease) return;
  const finish = lease.beginRequest();
  response.once('finish', finish);
  response.once('close', finish);
}

/**
 * Sessions live in process memory, so a restart or redeploy forgets them all. The Streamable
 * HTTP transport answers a session ID this process does not hold with 404, which tells the
 * client to start a new session with `initialize`; a missing session ID is 400.
 */
function rejectSessionlessRequest(response: express.Response, sessionId: string | undefined): void {
  if (sessionId) {
    response.status(404).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Session not found' },
      id: null,
    });
    return;
  }
  response.status(400).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Bad Request: Missing session ID' },
    id: null,
  });
}

/**
 * The challenge for a token the proxy passed and the API refused. It names the protected-resource
 * document of the address the host connected to (RFC 9728), as the proxy's own challenge does, so
 * the host refreshes the token or signs in again.
 */
export function refusedTokenChallenge(publicBaseUrl: string): string {
  const base = new URL(publicBaseUrl);
  const metadata = `${base.origin}/.well-known/oauth-protected-resource${base.pathname.replace(/\/+$/, '')}`;
  return `Bearer realm="${base.host}", error="invalid_token", resource_metadata="${metadata}", error_description="Sign in with Altegio again"`;
}

/** A single tools/call of any tool the Hub grant gate covers. */
/** True for one message or a batch that holds a tool call other than the feedback tool. */
function isGatedToolCall(body: unknown): boolean {
  if (Array.isArray(body)) return body.some(isGatedToolCall);
  const message = body as { method?: unknown; params?: { name?: unknown } } | null;
  return !!message && message.method === 'tools/call' && message.params?.name !== FEEDBACK_TOOL;
}

export function createApp(
  config: Config,
  options: { maxSessions?: number; idleTimeoutMs?: number } = {}
): { app: express.Express; transports: TransportMap } {
  const app = express();
  const transports: TransportMap = {};
  const budget = new HttpSessionBudget(
    options.maxSessions ?? config.MCP_HTTP_MAX_SESSIONS,
    options.idleTimeoutMs
  );
  const leases = new WeakMap<NodeStreamableHTTPServerTransport, HttpSessionLease>();
  // v1 reads the user behind an ag_at_ token only with the partner the platform was issued.
  const callerIdentity = config.ALTEGIO_PARTNER_TOKEN
    ? new CallerIdentity(new MarketplaceClient({ ...config, ALTEGIO_USER_TOKEN: undefined }))
    : undefined;
  const name = (request: express.Request, response: express.Response): Promise<void> =>
    callerIdentity ? nameCaller(callerIdentity, request, response) : Promise.resolve();
  const nameKnown = (request: express.Request, response: express.Response): void => {
    if (callerIdentity) nameKnownCaller(callerIdentity, request, response);
  };
  const heldRequests = new HeldRequests();
  const hubGrantGate = config.INTEGRATIONS_HUB_REQUIRE_HUB_GRANT
    ? new HubGrantGate(new MarketplaceClient({ ...config, ALTEGIO_USER_TOKEN: undefined }))
    : undefined;
  app.disable('x-powered-by');
  app.use('/mcp', requestGuards(config));
  app.use(express.json({ limit: '1mb' }));
  app.get('/health', (_request, response) => response.json({ status: 'ok' }));

  app.post('/mcp', async (request, response) => {
    const sessionId = request.header('mcp-session-id');
    let transport = sessionTransport(transports, sessionId);
    const requestId: string | number | null = request.body?.id ?? null;
    let initializing = false;
    if (!transport && !sessionId && isInitializeRequest(request.body)) {
      transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (id): void => {
          transports[id] = transport!;
        },
      });
      const createdTransport = transport;
      // The MCP server keeps this handler and calls it before its own.
      transport.onmessage = (message): void => heldRequests.accept(createdTransport, message);
      const lease = budget.acquire(() => createdTransport.close());
      if (!lease) {
        nameKnown(request, response);
        response.setHeader('Retry-After', '60');
        response.status(503).json({
          jsonrpc: '2.0',
          id: requestId,
          error: { code: -32000, message: 'MCP session capacity reached; retry later' },
        });
        return;
      }
      leases.set(transport, lease);
      transport.onclose = (): void => {
        lease.release();
        if (createdTransport.sessionId) delete transports[createdTransport.sessionId];
      };
      initializing = true;
    }
    if (!transport) {
      nameKnown(request, response);
      rejectSessionlessRequest(response, sessionId);
      return;
    }
    const lease = leases.get(transport);
    retainForResponse(lease, response);
    const context = parseRequestContext(request.headers);
    const held = heldRequests.hold(transport, request.body);
    context.cancelled = held.cancelled;
    try {
      // Only a lone request waits: anything else may carry the cancellation of a running call.
      if (isRequest(request.body)) await name(request, response);
      else nameKnown(request, response);
      if (hubGrantGate && context.userToken && isGatedToolCall(request.body)) {
        // Fetched here, before the transport answers 200: only an HTTP 401 makes the host refresh
        // its token. The tool call reuses this answer instead of asking again.
        const grant = hubGrantGate.scopes(context.userToken);
        const refusal: unknown = await grant.then(
          () => undefined,
          (error: unknown) => error
        );
        if (refusal instanceof MarketplaceError && refusal.status === 401) {
          response.setHeader('WWW-Authenticate', refusedTokenChallenge(config.MCP_PUBLIC_BASE_URL));
          response.status(401).json({
            jsonrpc: '2.0',
            id: requestId,
            error: { code: -32001, message: SIGN_IN_EXPIRED },
          });
          return;
        }
        context.hubGrant = grant;
      }
      if (initializing && response.destroyed) {
        // The client left before it could learn its session ID: nobody could use or end the session.
        lease?.release();
        await transport.close();
        return;
      }
      try {
        // A local stdio credential must never become the fallback identity of an HTTP caller.
        if (initializing)
          await createServer(
            { ...config, ALTEGIO_USER_TOKEN: undefined },
            { hubGrantGate }
          ).connect(transport);
        await runWithContext(context, () =>
          transport!.handleRequest(request, response, request.body)
        );
        if (initializing && !transport.sessionId) {
          lease?.release();
          await transport.close();
        }
      } catch (error) {
        if (initializing) {
          lease?.release();
          await transport.close();
        }
        throw error;
      }
    } finally {
      held.release();
    }
  });

  for (const method of ['get', 'delete'] as const) {
    app[method]('/mcp', async (request, response) => {
      const sessionId = request.header('mcp-session-id');
      const transport = sessionTransport(transports, sessionId);
      if (!transport) {
        nameKnown(request, response);
        rejectSessionlessRequest(response, sessionId);
        return;
      }
      retainForResponse(leases.get(transport), response);
      nameKnown(request, response);
      await runWithContext(parseRequestContext(request.headers), () =>
        transport.handleRequest(request, response)
      );
    });
  }
  const errorHandler: express.ErrorRequestHandler = (
    error: unknown,
    request,
    response,
    _next
  ): void => {
    void _next;
    if (response.headersSent) {
      response.destroy();
      return;
    }
    // Only the MCP route has checked the Host and Origin.
    if (/^\/mcp\/?$/i.test(request.path)) nameKnown(request, response);
    const status = (error as { status?: number })?.status;
    response.status(status === 400 || status === 413 ? status : 500).json({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32600,
        message: status === 413 ? 'Request body too large' : 'Request could not be processed',
      },
    });
  };
  app.use(errorHandler);
  return { app, transports };
}

/**
 * Docker stops the container with SIGTERM on every deploy and VM shutdown. The line logged first
 * is how the customer-backend restart alert (altegio-monitoring) tells a deploy from a crash,
 * which logs nothing. Requests in flight then finish, bounded by `timeoutMs`; a session's
 * standalone GET stream never ends by itself, so it is closed rather than waited for.
 */
export async function shutdown(
  server: Server,
  transports: TransportMap,
  signal: NodeJS.Signals,
  timeoutMs = SHUTDOWN_TIMEOUT_MS
): Promise<void> {
  process.stderr.write(`Received ${signal}, shutting down\n`);
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  for (const transport of Object.values(transports)) transport.closeStandaloneSSEStream();
  // A finished response leaves its keep-alive socket open for keepAliveTimeout (5 s); close
  // sockets as they go idle so the process exits as soon as the last request ends.
  const sweep = setInterval(() => server.closeIdleConnections(), 100);
  const deadline = setTimeout(() => server.closeAllConnections(), timeoutMs);
  await closed;
  await Promise.allSettled(Object.values(transports).map((transport) => transport.close()));
  clearInterval(sweep);
  clearTimeout(deadline);
}

export function start(config = loadConfig()): Server {
  const { app, transports } = createApp(config);
  const server = app.listen(config.PORT, config.MCP_HTTP_HOST, () =>
    process.stderr.write(
      `Altegio Integrations Hub MCP listening on ${config.PORT}; HTTP session capacity: ${config.MCP_HTTP_MAX_SESSIONS}\n`
    )
  );
  let stopping = false;
  const stop = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    void shutdown(server, transports, signal).then(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  return server;
}

if (import.meta.main) {
  loadEnv({ quiet: true });
  start();
}
