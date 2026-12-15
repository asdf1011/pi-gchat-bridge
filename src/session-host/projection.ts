/**
 * What a Chat reply needs, projected out of a pi-durable conversation view.
 *
 * The old bridge painted a reply from pi's *event stream* (`text_delta`,
 * `tool_execution_start`…) and accumulated the deltas itself. pi-durable commits
 * whole partial snapshots instead, so everything below is derived from committed
 * state: `docs["pi.live"]` for the in-flight answer and tool round,
 * `entries` for the transcript.
 *
 * Kept pure and free of pi-durable imports beyond types, so the projection can be
 * tested against hand-written view values: this is the code most likely to drift
 * from what Chat actually shows, and drift is invisible without tests.
 */

/** The parts of a view value this module reads. Structural, so tests can fake a view. */
export interface ViewLike {
  entries?: readonly EntryLike[];
  docs?: Record<string, unknown>;
}

export interface EntryLike {
  id?: number;
  kind?: string;
  model?: readonly MessageLike[];
  data?: unknown;
  /** The state that applies to this entry, resolved from the state entries that name it. */
  state?: string;
}

export interface MessageLike {
  role?: string;
  content?: string | readonly ContentLike[];
}

export interface ContentLike {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
}

export interface ToolLike {
  callId: string;
  name: string;
  status: "pending" | "running" | "sleeping" | "waiting" | "done";
  output?: string;
  arguments?: unknown;
}

export interface ProjectedView {
  /** The answer being streamed right now; empty when nothing is generating. */
  liveText: string;
  /**
   * What this turn has already said, that `liveText` no longer holds.
   *
   * A turn is not one message. The model says something, calls a tool, says
   * something else, calls another — and `liveText` is only the message being
   * generated now. Without this, each of those steps *replaces* the last on screen:
   * the paragraph you were reading vanishes the instant the model starts thinking
   * about its next move, and is replaced by "thinking…". Prepending it keeps the
   * turn readable as it is assembled, which is what a reader watching a long answer
   * is actually doing.
   *
   * Only the current turn's own text: an earlier turn's answer is transcript, and
   * `lastAssistantText` is the field for that.
   */
  turnText: string;
  /** The current tool round, in call order, with arguments recovered from the transcript. */
  tools: ToolLike[];
  /** True while a run owns the conversation. */
  busy: boolean;
  /** Text of the newest assistant entry in the active transcript. */
  lastAssistantText: string;
  /**
   * Every entry that has a state, and what it is.
   *
   * Not the entries themselves: a snapshot must stay bounded regardless of history, and the
   * transcript is the thing that is not allowed to travel here. This is the part a surface cannot
   * derive any other way -- a spoken message's state lives in an entry that contributes no model
   * messages, so it is invisible to `liveText` and to the transcript alike.
   *
   * Bounded by what is *unsettled* rather than by history: a confirmed message drops out, so the
   * list shrinks as the conversation settles.
   */
  states: readonly { entryId?: number; state: string }[];
}

/**
 * The states that apply to messages, newest wins.
 *
 * A state is not a property of the entry that carries it -- it is a property of the *message* it
 * is about. So a state entry names its subject in `data.entryId`, and this resolves them: the
 * later entry wins, which is what makes a confirmation supersede the `received` before it while
 * both stay in the record.
 *
 * `confirmed` is dropped rather than reported: a settled message is not something a surface has
 * to paint differently, and keeping it would make this list grow with the conversation. What is
 * left is what is still unsettled, which is small and gets smaller.
 */
function statesOf(entries: readonly EntryLike[]): readonly { entryId?: number; state: string }[] {
  const latest = new Map<string, { entryId?: number; state: string }>();
  for (const entry of entries) {
    const data = entry.data as { state?: unknown; entryId?: unknown } | undefined;
    if (typeof data?.state !== "string" || data.entryId === undefined) continue;
    latest.set(String(data.entryId), {
      entryId: typeof data.entryId === "number" ? data.entryId : undefined,
      state: data.state,
    });
  }
  return [...latest.values()].filter((entry) => entry.state !== "confirmed" && entry.state !== "retired");
}

export function messageText(message: MessageLike | undefined): string {
  if (typeof message?.content === "string") return message.content;
  return (message?.content ?? [])
    .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
    .join("");
}

/**
 * Tool calls a model message issued, keyed by call ID.
 *
 * `pi.live.tools` carries the call ID and status but not the arguments, and the
 * Chat status line wants both ("bash: rg -n …"). The arguments only exist in the
 * assistant message that issued the call, so the two are joined here.
 */
export function toolCallsOf(message: MessageLike | undefined): Map<string, { name: string; arguments: unknown }> {
  const calls = new Map<string, { name: string; arguments: unknown }>();
  for (const block of Array.isArray(message?.content) ? message.content : []) {
    if (block.type === "toolCall" && typeof block.id === "string") {
      calls.set(block.id, { name: block.name ?? "", arguments: block.arguments });
    }
  }
  return calls;
}

/**
 * Arguments for the current tool round, from the newest assistant entry that
 * issued tool calls. Later rounds always append a newer assistant entry, so the
 * newest one is the round `pi.live.tools` is describing.
 */
function currentRoundArguments(entries: readonly EntryLike[]): Map<string, { name: string; arguments: unknown }> {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const calls = toolCallsOf(entries[index]?.model?.[0]);
    if (calls.size > 0) return calls;
  }
  return new Map();
}

/**
 * The text this turn has already produced, from the transcript.
 *
 * A turn begins at the newest user entry: everything the assistant said after it was
 * said on the way to where it is now. Only the *text* is taken — an assistant entry
 * that was really a tool call contributes nothing, and one that both spoke and
 * called a tool contributes the words, which is exactly what a reader saw happen.
 *
 * The current generation is excluded, because `liveText` carries it: including the
 * partial message twice would make the pane stutter as it streams.
 */
function turnTextOf(entries: readonly EntryLike[]): string {
  const parts: string[] = [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.kind === "pi.user") break; // the turn starts after the newest prompt
    if (entry?.kind !== "pi.assistant") continue;
    const text = messageText(entry.model?.[0]);
    if (text) parts.unshift(text);
  }
  return parts.join("\n\n");
}

export function projectView(view: ViewLike | undefined): ProjectedView {
  const live = (view?.docs?.["pi.live"] ?? {}) as {
    run?: unknown;
    generation?: { message?: MessageLike };
    tools?: readonly ToolLike[];
  };
  const entries = view?.entries ?? [];

  const args = currentRoundArguments(entries);

  let lastAssistantText = "";
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.kind !== "pi.assistant") continue;
    lastAssistantText = messageText(entry.model?.[0]);
    break;
  }

  return {
    liveText: messageText(live.generation?.message),
    // Only while a turn is running. Once it settles the text becomes transcript and
    // the reader renders it from there; reporting it here as well would show the
    // same paragraphs twice, once live and once as the finished answer.
    turnText: live.run === undefined ? "" : turnTextOf(entries),
    tools: (live.tools ?? []).map((tool) => {
      const call = args.get(tool.callId);
      return {
        callId: tool.callId,
        name: tool.name,
        status: tool.status,
        ...(tool.output === undefined ? {} : { output: tool.output }),
        ...(call === undefined ? {} : { arguments: call.arguments }),
      };
    }),
    busy: live.run !== undefined,
    lastAssistantText,
    // What is still unsettled, resolved from the state entries that name their subject. Bounded by
    // what is outstanding rather than by history, which is what lets it travel in a snapshot at
    // all -- the transcript still must not.
    states: statesOf(entries),
  };
}

/**
 * The tool to show in the status line, or undefined when no tool is in flight.
 *
 * A `pending` call counts: with sequential execution the next call is issued but
 * not started, and hiding it would blank the status between two tools.
 */
export function activeTool(tools: readonly ToolLike[]): ToolLike | undefined {
  return [...tools].reverse().find((tool) => tool.status !== "done");
}
