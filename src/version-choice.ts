import {
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  inputResponse,
  type ClientCapabilities,
  type ElicitResult,
  type InputRequiredResult,
  type Server,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { MarketplaceError } from './errors.js';

export const V1_CREATE_TOOL = 'integrations_hub_create_application';
export const V3_CREATE_TOOL = 'integrations_hub_v3_create_app';

const V3_LINE = 'v3: new applications; access through OAuth and scopes, API v3; recommended.';
const V1_LINE =
  'v1: the previous model with a partner token and system-user rights; choose it only when the application needs something v3 does not have yet, such as an SMS provider or a chat bot.';

/** Added to both create tool descriptions and the server instructions. */
export const VERSION_CHOICE = `Before creating an application, ask the user whether they want a v1 or a v3 application and do not choose for them. ${V3_LINE} ${V1_LINE}`;

const toolFor = { v1: V1_CREATE_TOOL, v3: V3_CREATE_TOOL } as const;
type AppVersion = keyof typeof toolFor;

const QUESTION_KEY = 'app_version';
// Sessions are bound to a revision at initialize; a 2025-era client may still send 2026 metadata.
const FIRST_MODERN_REVISION = '2026-07-28';
// A person answers this question; the SDK default of 60 seconds is too short for that.
const ANSWER_TIMEOUT_MS = 600_000;

const question = {
  mode: 'form' as const,
  message: `Which kind of Altegio application should be created?\n${V3_LINE}\n${V1_LINE}`,
  requestedSchema: {
    type: 'object' as const,
    properties: {
      [QUESTION_KEY]: {
        type: 'string' as const,
        title: 'Application version',
        enum: ['v1', 'v3'],
      },
    },
    required: [QUESTION_KEY],
  },
};

function canAsk(capabilities: ClientCapabilities | undefined): boolean {
  const elicitation = capabilities?.elicitation;
  // A bare `elicitation: {}` predates modes and means form support.
  return (
    elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined)
  );
}

function settle(
  own: AppVersion,
  answer: { action: ElicitResult['action']; content?: Record<string, unknown> }
): void {
  const chosen = answer.action === 'accept' ? answer.content?.[QUESTION_KEY] : undefined;
  if (chosen === own) return;
  if (chosen === 'v1' || chosen === 'v3')
    throw new MarketplaceError(
      `The user chose a ${chosen} application; call ${toolFor[chosen]} instead. Nothing was created.`,
      409
    );
  throw new MarketplaceError(
    'Application creation cancelled: the user did not choose a version. Nothing was created.',
    409
  );
}

/**
 * Asks the user which application version to create before a create tool applies.
 * Returns an input-required result to send back on protocol 2026-07-28, or undefined to go ahead.
 * Throws 409 when the user picks the other version or gives no answer.
 * Hosts that cannot ask are not asked: the tool description carries the same instruction.
 */
export async function confirmAppVersion(
  server: Server,
  toolName: string,
  args: Record<string, unknown>,
  ctx: ServerContext
): Promise<InputRequiredResult | undefined> {
  const own: AppVersion | undefined =
    toolName === V1_CREATE_TOOL ? 'v1' : toolName === V3_CREATE_TOOL ? 'v3' : undefined;
  if (!own || args.mode !== 'apply') return undefined;

  const revision = server.getNegotiatedProtocolVersion();
  if (revision !== undefined && revision >= FIRST_MODERN_REVISION) {
    const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
    const answer = inputResponse(ctx.mcpReq.inputResponses, QUESTION_KEY);
    if (answer.kind === 'missing') {
      if (!canAsk(envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined))
        return undefined;
      return inputRequired({ inputRequests: { [QUESTION_KEY]: inputRequired.elicit(question) } });
    }
    settle(own, answer.kind === 'elicit' ? answer : { action: 'cancel' });
    return undefined;
  }

  if (!canAsk(server.getClientCapabilities())) return undefined;
  let answer: ElicitResult;
  try {
    // Sent on the stream of this tools/call, not the session's GET stream that a host may not open.
    answer = await ctx.mcpReq.elicitInput(question, {
      timeout: ANSWER_TIMEOUT_MS,
      relatedRequestId: ctx.mcpReq.id,
    });
  } catch {
    answer = { action: 'cancel' };
  }
  settle(own, answer);
  return undefined;
}
