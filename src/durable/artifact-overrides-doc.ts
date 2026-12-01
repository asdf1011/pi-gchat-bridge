/**
 * Artifacts a conversation named itself, added to or removed from the derived list.
 *
 * The list is normally derived — a `write`/`edit` tool call names a path, and the
 * end-of-turn filesystem walk fills in what `bash` changed. Both are inferences, and
 * both can miss: a file copied into place by a shell command the walk skipped, a
 * screenshot saved outside the roots, a file the walk's cap pushed out. When that
 * happens the agent already knows the path, so the fix should be to *say it* rather
 * than to re-run an inference that already failed.
 *
 * So: an authored overlay, in both directions. `add` puts a file in the list whether
 * or not anything derived it; `remove` takes one out, and a removed path stays out
 * even if a later turn writes it again — removal is a decision, not a snapshot.
 *
 * Two rules make this safe rather than a way to publish anything:
 *
 *   - **A path outside every root cannot be added.** The list is the allow-list the
 *     viewer serves from, so an entry in it has to be readable; naming `/etc/shadow`
 *     must fail rather than appear and then 404 (or, worse, succeed).
 *   - **Another conversation's artifact directory is not a file to add.** The
 *     per-conversation directories sit inside the artifacts root, so without this a
 *     conversation could publish — and comment on — another conversation's files.
 *
 * One session-scoped document, like comments: an override holds a path and a few
 * bytes of bookkeeping, and a session-scoped document is a single atomic write with
 * the rest of the bridge's state.
 */
import { defineDoc } from "@earendil-works/pi-durable";

/**
 * One override.
 *
 * A type alias, not an interface: pi-durable documents accept literals with an
 * implicit index signature, and interfaces do not get one. So is the rest.
 */
export type ArtifactOverride = {
  /** Absolute path as it was named. Resolved before storing, so two spellings are one entry. */
  path: string;
  /** Who asked: `agent` for the tool, `user` for a command typed by a person. */
  by: "agent" | "user";
  /** Epoch ms, so a listing can say when a file was added and sort removals last-wins. */
  at: number;
};

export type ConversationOverrides = {
  /** Paths this conversation put in the list. */
  add: ArtifactOverride[];
  /** Paths it took out. A path here is absent from the list whatever else names it. */
  remove: ArtifactOverride[];
};

export type ArtifactOverridesValue = {
  /** Conversation id, as a string: JSON object keys are strings. */
  byConversation: Record<string, ConversationOverrides>;
};

/** Most paths one conversation may add. Past this the clipboard has stopped being an answer. */
export const MAX_ADDED = 200;

/** Most paths one conversation may remove. Removals are cheap and rarely numerous. */
export const MAX_REMOVED = 500;

export const ArtifactOverridesDoc = defineDoc<ArtifactOverridesValue>({
  kind: "gchat.artifact-overrides",
  version: 1,
  scope: "session",
  initial: () => ({ byConversation: {} }),
  // Whole-value checkpoints, like the comments document: the value is small, and a
  // delta replayed against a list another writer trimmed is not worth the storage.
  checkpointWhen: () => true,
});

/** One conversation's overrides. Never `undefined`: absent is empty. */
export function overridesOf(
  value: ArtifactOverridesValue | undefined,
  conversationId: number,
): ConversationOverrides {
  const entry = value?.byConversation[String(conversationId)];
  return { add: entry?.add ?? [], remove: entry?.remove ?? [] };
}
