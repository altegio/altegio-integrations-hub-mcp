import {
  type ClientCapabilities,
  type ElicitResult,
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
// A person answers this question; the SDK default of 60 seconds is too short for that.
const ANSWER_TIMEOUT_MS = 600_000;

const question = {
  mode: 'form' as const,
  // Some hosts cut a line at the window width instead of wrapping it: keep every line short.
  message: [
    'Which kind of Altegio application should be created?',
    V3_LINE,
    'v1: the previous model with a partner token and system-user rights.',
    'Choose v1 only for what v3 does not have yet: an SMS provider or a chat bot.',
  ].join('\n'),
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
 * Throws 409 when the user picks the other version or gives no answer.
 * Hosts that cannot ask are not asked: the tool description carries the same instruction.
 */
export async function confirmAppVersion(
  server: Server,
  toolName: string,
  args: Record<string, unknown>,
  ctx: ServerContext
): Promise<void> {
  const own: AppVersion | undefined =
    toolName === V1_CREATE_TOOL ? 'v1' : toolName === V3_CREATE_TOOL ? 'v3' : undefined;
  if (!own || args.mode !== 'apply') return;
  // Capabilities come from initialize, never from metadata a request carries.
  if (!canAsk(server.getClientCapabilities())) return;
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
}
