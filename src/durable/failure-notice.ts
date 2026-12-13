/**
 * What to tell the user when a turn produced no text.
 *
 * Lives apart from `main.ts` because that module starts the bridge on import;
 * a pure formatting decision should be testable without opening a database.
 */

import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";

import { classifyModelFailure, type ModelFailure } from "./model-failure.js";

/**
 * The entry kind of a failure notice: assistant-role text written by the bridge, holding the
 * explanation of a turn that produced no answer.
 */
export const NOTICE_ENTRY_KIND = "app.notice";

/**
 * The entry kind of a repaired notice: a later entry that takes an earlier notice's
 * messages out of model context, since an entry cannot be edited.
 */
export const NOTICE_REPAIR_KIND = "app.notice-repair";

/**
 * The stop reasons pi-durable leaves out of model context.
 *
 * `harness/context.js` drops an assistant message whose stop reason is one of these
 * before the request is built (`EXCLUDED_STOP_REASONS` there), and compaction's
 * `estimateContext()` reads a message's `usage` unguarded — so the filter is what keeps
 * a message with no usage out of the request, and therefore out of that estimate.
 */
const EXCLUDED_STOP_REASONS: ReadonlySet<string> = new Set(["aborted", "error", "deferred"]);

/** No provider was asked, so nothing is billed. */
const NO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * The model-facing half of a failure notice: a complete assistant message that says the
 * turn produced nothing.
 *
 * Complete is the whole point. A failure notice used to be written as a bare
 * `{ role, content, timestamp }`, which is not an assistant message — it is the shape of
 * one minus every field that matters to the engine. `estimateContext()` in
 * pi-durable's `harness/compaction.js` calls `calculateContextTokens(message.usage)` on
 * every assistant contribution, and `undefined.totalTokens` throws; so one notice written
 * that way made every later turn in the conversation die in the generation's prepare
 * step, before the provider was ever asked; every retry died the same way, and nothing
 * on any surface said why. A conversation in that state was unusable.
 *
 * Three things carry the fix:
 *
 *   - `stopReason: "error"` — the turn ended in an error and no model text exists. That
 *     is true, and it is also what drops the message from model context, so the notice is
 *     never sent to a provider as if the model had said it.
 *   - `usage` of zeros — a complete record saying no tokens were spent. Even a reader that
 *     ignores the stop reason gets a number, not a throw.
 *   - `provider`/`api`/`model` naming the bridge — the words came from here, not from a
 *     model, and a reader can tell which.
 *
 * Nothing else is filled in. `errorMessage` was here and nothing read it — the engine's reads of
 * that field are on a live summarization response, which a notice never is — and it duplicated
 * text already carried in `content` and in the entry's `data.text`. A field nobody reads is a
 * field that looks meaningful to the next reader.
 */
export function failureNoticeMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "bridge",
    provider: "bridge",
    model: "failure-notice",
    usage: NO_USAGE,
    stopReason: "error",
    timestamp: Date.now(),
  };
}

/**
 * Whether one message can be left in model context without breaking a later turn.
 *
 * Takes `unknown` on purpose: this answers a question about what a store *holds*, and a
 * notice written before `failureNoticeMessage()` existed is exactly the message the
 * `Message` type says cannot occur. Only the usage of an assistant message is read, and
 * every field of it must be a finite number — the engine's own fallback adds `input`,
 * `output`, `cacheRead` and `cacheWrite` when there is no `totalTokens`.
 */
export function isModelContextSafe(message: unknown): boolean {
  if (message === null || typeof message !== "object") return false;
  const record = message as { role?: unknown; stopReason?: unknown; usage?: unknown };
  // Only assistant messages are searched for usage, so everything else is harmless.
  if (record.role !== "assistant") return true;
  if (typeof record.stopReason !== "string" || !EXCLUDED_STOP_REASONS.has(record.stopReason)) {
    return false;
  }
  const usage = record.usage as Record<string, unknown> | undefined;
  if (usage === null || typeof usage !== "object") return false;
  return ["totalTokens", "input", "output", "cacheRead", "cacheWrite"].every((field) => {
    const value = usage[field];
    return typeof value === "number" && Number.isFinite(value);
  });
}

/**
 * The distinction that matters to a person reading Chat is not the status name
 * but whether retrying can help. An aborted turn was stopped on purpose (a
 * model switch, `/abort`); a failed one is worth retrying; a slow answer on a
 * local model is worth waiting for, not resending. Saying which, with the
 * elapsed time, is the difference between "send it again" and "wait".
 *
 * A provider failure is a third case, and the one that used to be wrong: "send
 * it again" is actively bad advice when the account is out of credit or the key
 * is bad, because every retry will fail the same way in a second or two. When
 * the failure classifies, the notice says what would actually fix it.
 */
export function failureNotice(
  status: string,
  reason: string | undefined,
  turnMs: number,
  detail?: unknown,
): string {
  const secs = Math.round(turnMs / 100) / 10;
  if (reason === "aborted" || reason === "interrupted") {
    return `That turn was stopped (${reason}) after ${secs}s, so there is no answer. The conversation is intact — send it again when ready.`;
  }
  if (status === "done") {
    return "The model finished without producing any text. Try rephrasing, or switch models with **/model**.";
  }

  if (reason === "faulted") {
    // Task fault details may contain internal paths or credentials. Keep the transcript
    // explanation useful without copying arbitrary exception text out of the harness.
    return `An internal error stopped this turn after ${secs}s. Send your message once more. ` +
      "If it fails again, stop retrying and ask the person who runs this bridge to check it.";
  }

  const failure = classifyModelFailure(reason, detail);
  if (failure) return providerNotice(failure, secs);

  return `That turn did not finish (${status})${reason ? `: ${reason}` : ""} after ${secs}s. The conversation is intact — send it again.`;
}

/** A provider failure, phrased as the action that resolves it. */
function providerNotice(failure: ModelFailure, secs: number): string {
  switch (failure.action) {
    case "top_up":
      return (
        `The model provider refused the turn: **${failure.summary}**. ` +
        `That is a billing problem, not a rate limit — sending it again will fail the same way. ` +
        `Top up with **/quota** for the balance and the top-up link. (Failed after ${secs}s.)`
      );
    case "fix_config":
      return (
        `The model provider rejected the credentials: **${failure.summary}**. ` +
        `Retrying will not help — the API key or model name needs fixing. ` +
        `**/model** to check what is configured. (Failed after ${secs}s.)`
      );
    case "compact":
      return (
        `That turn did not fit in the model's context window: **${failure.summary}**. ` +
        `Try **/compact** to shorten the conversation, or **/new** to start fresh. (Failed after ${secs}s.)`
      );
    case "retry_later":
      return (
        `The provider is busy or throttling: **${failure.summary}**. ` +
        `This one is worth retrying after a short wait. (Failed after ${secs}s.)`
      );
    case "retry":
      return (
        `That turn did not finish (provider error: ${failure.summary}) after ${secs}s. ` +
        `The conversation is intact — send it again.`
      );
  }
}
