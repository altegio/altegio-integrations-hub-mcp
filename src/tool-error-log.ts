import { z } from 'zod';
import { FEEDBACK_SERVER, invitesFeedback, logSafeToken, maskFeedbackText } from './feedback.js';
import type { ToolCall } from './tools.js';

/** Bounds on the free text of one `tool_error` event, in characters. */
export const TOOL_ERROR_TEXT_LIMITS = { error: 1000, details: 2000 } as const;

/**
 * Where the event goes: stderr, which the container's gcplogs driver ships to Cloud Logging, like
 * `feedbackLog`. Replaceable in tests.
 */
export const toolErrorLog = {
  write(line: string): void {
    process.stderr.write(`${line}\n`);
  },
};

export interface FailedToolCall {
  tool: string;
  /** The call's `mode` argument as received; logged only when it is `plan` or `apply`. */
  mode: unknown;
  correlation: ToolCall['correlation'];
  /** A hash of the caller's token or vouched identity, never either of them. */
  principal?: string;
}

const masked = (value: string, limit: number): string => maskFeedbackText(value, limit).text;

/**
 * Writes one `tool_error` line for a tool call that ends with `isError`. The proxy in front of
 * this server logs only that the call failed; this line carries the reason. `told` is what the
 * caller was answered, secrets already redacted by key: its text is masked like a feedback report
 * and bounded, so the line fits one Docker log entry. Never the call's arguments or a token.
 * A failure to write is swallowed: the log must not change the answer.
 */
export function logToolError(
  error: unknown,
  told: Record<string, unknown>,
  call: FailedToolCall
): void {
  try {
    const problem = told.problem as { code?: unknown } | undefined;
    const details = told.details ?? told.problem;
    const errorClass = told.error_class ?? (error instanceof z.ZodError ? 'validation' : undefined);
    const problemCode = logSafeToken(problem?.code);
    const upstreamRequestId = logSafeToken(told.request_id);
    toolErrorLog.write(
      JSON.stringify({
        severity: invitesFeedback(call.tool, error) ? 'ERROR' : 'WARNING',
        logger: 'tool-call',
        event: 'tool_error',
        server: FEEDBACK_SERVER,
        ...call.correlation,
        ...(call.principal ? { principal: call.principal } : {}),
        tool: call.tool,
        ...(call.mode === 'plan' || call.mode === 'apply' ? { mode: call.mode } : {}),
        ...(typeof told.status === 'number' ? { status: told.status } : {}),
        ...(typeof errorClass === 'string' ? { error_class: errorClass } : {}),
        ...(problemCode ? { problem_code: problemCode } : {}),
        ...(upstreamRequestId ? { upstream_request_id: upstreamRequestId } : {}),
        error: masked(String(told.error ?? ''), TOOL_ERROR_TEXT_LIMITS.error),
        ...(details !== undefined && details !== null
          ? { details: masked(JSON.stringify(details), TOOL_ERROR_TEXT_LIMITS.details) }
          : {}),
      })
    );
  } catch {
    // Nothing to do: the caller still gets the error itself.
  }
}
