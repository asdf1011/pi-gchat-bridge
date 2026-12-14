/**
 * Review comments, as durable state.
 *
 * Comments are the one thing about artifacts the transcript cannot derive. A file
 * list comes from tool calls, a revision comes from jj — but *"this line is wrong,
 * and here is what I said about it"* is authored, so it has to be recorded.
 *
 * One session-scoped document rather than a conversation-scoped one, for two
 * reasons that both come down to size: a comment holds a few hundred bytes and a
 * conversation has tens of them, so the whole store is smaller than one turn of a
 * transcript, and a single document means a single atomic write with the rest of
 * the bridge's bookkeeping. It is deliberately *not* part of the bindings
 * document: that one is indexed by Chat key and rewritten whole on every message,
 * and comments are not worth rewriting on that path.
 *
 * Nothing here is a model turn. The text of a comment reaches the model as an
 * ordinary submission (see `adapter/web-routes.ts`), so the transcript stays the
 * transcript — and this document is only what a review pane needs in order to
 * draw a thread.
 */
import { defineDoc } from "@earendil-works/pi-durable";

/**
 * One stored anchor.
 *
 * A type alias, not an interface: pi-durable documents accept literals with an
 * implicit index signature, and interfaces do not get one. So are the rest.
 */
export type StoredAnchor = {
  changeId: string;
  originalLine: number;
  content: string;
};

/**
 * A rectangle of a picture, in the picture's own pixels.
 *
 * The size is stored with it so a later read can tell whether the file is still the
 * picture the comment was written against. A rectangle without it would silently
 * highlight the wrong part of a re-exported screenshot, which is worse than saying
 * the anchor is stale.
 */
export type StoredRegion = {
  x: number;
  y: number;
  width: number;
  height: number;
  imageWidth: number;
  imageHeight: number;
  /**
   * Which page of a document the rectangle is on, 1-based. Absent for a picture.
   *
   * Stored because it is part of *what was commented on*, not a display hint: a
   * rectangle on page 3 means nothing on page 1, and there is no way to recover the
   * page later from the coordinates alone.
   */
  page?: number;
};

/**
 * One thing the agent said *in a thread*, rather than as a turn.
 *
 * Deliberately not a transcript entry. A review reply is plumbing: the person
 * already sees the turn's answer, and an entry would put the agent's own words
 * back in front of it two turns later, reading like something the user said. So
 * it is stored here, where only the drawer reads it — no announce, no model
 * message, no transcript line.
 */
export type StoredReply = {
  text: string;
  at: number;
  /**
   * Who said it, always stated.
   *
   * A free-form string rather than an enumeration: a closed set grows the first time
   * another identity appears, and it would force a migration over replies already
   * stored. What it must not be is absent — without it the pane cannot say who wrote
   * a note, and the asking agent and the reviewer are indistinguishable.
   */
  author: string;
};

export type StoredComment = {
  id: string;
  /**
   * The repository holding `file`, as an absolute path.
   *
   * **Required, and required from here on.** A comment is about a file *in a repository*, and
   * that was known when it was written — the reviewer's brief names the repo, and the file is
   * written inside it. Deriving it again on every read meant asking which repository a key
   * belonged to, and the only way to answer that was to try them all: 141 directories, three
   * `jj` spawns each, per commented file. That is what made the comments route hang on a
   * two-core machine.
   *
   * So it is stored rather than recovered. A comment that does not name its repository is an
   * error, not a slow read: there is no correct guess, only a guess, and the cost of making it
   * is the cost this field exists to avoid. Comments written before this field existed are
   * therefore skipped with a diagnostic — there are a handful, on one deployment, and they are
   * not worth a scan on every read for the rest of the process.
   */
  repo: string;
  /**
   * The path inside `repo`, POSIX separators.
   *
   * Relative to the repository, not to any artifact root: `src/durable/docs/x.md`, never
   * `conversation/7/src/durable/docs/x.md`. That is the form `jj file annotate` takes from the
   * repository root, so a reader no longer has to try the several readings a root-relative key
   * admits.
   */
  file: string;
  anchors: StoredAnchor[];
  /**
   * The part of a picture the comment is about, when it is about part of one.
   *
   * A picture has no lines to annotate, so `anchors` is empty and this is the whole
   * position. Both fields exist because they are different kinds of address: a line
   * is a place in *history* and has to be resolved, a rectangle is a place in a
   * picture and does not move. Stored beside `anchors` rather than instead of it so
   * every reader can keep one shape.
   */
  region?: StoredRegion;
  quote?: string;
  charStart?: number;
  charEnd?: number;
  occurrence?: number;
  text: string;
  at: number;
  /** See `StoredReply.author`: stated by the writer, never defaulted. */
  author: string;
  resolved?: boolean;
  /**
   * Written but not yet sent: invisible until a `comment_submit` sends the batch.
   *
   * A reviewer's findings arrive as one batch, so the conversation being reviewed is
   * told once rather than per finding, and can read them in an order it chooses. The
   * mechanism is the one a person's drafts use (`docs/planning/change-review.md`), so
   * there is one implementation of "sent" rather than two.
   */
  draft?: boolean;
  /**
   * The conversations that are told about this thread's new replies.
   *
   * A comment thread is a channel: writing a comment or a reply subscribes you. Resolving does
   * *not* unsubscribe — that is a separate action, because a reviewer who is satisfied with the
   * fix is not asking to stop hearing about the thread. Delivery goes to every subscriber except
   * the reply's author — which is what makes "an agent never answers itself" mechanical rather
   * than a rule in a prompt, and what lets a reviewer and the conversation that asked for it both
   * see the same thread.
   *
   * Conversation ids as strings for the same reason `byConversation` uses them.
   * Absent on comments that predate the field: every reader treats it as optional and
   * falls back to the owning conversation.
   */
  subscribers?: string[];
  submissions?: number[];
  replies?: StoredReply[];
  /**
   * The *content* of the change when this comment was written.
   *
   * A fingerprint, not a commit id: editing a change rewrites its commit, and so does rebasing
   * the stack above it, and neither means the thing under review moved. Two fingerprints that
   * are equal are two states of the same change with the same content — which is what "nothing
   * has changed since" means, and the only thing a progress check can honestly ask.
   */
  // New values are git-v1:<patch SHA-256>. Untagged values retain legacy summary semantics.
  atFingerprint?: string;
  /**
   * The revision this comment was written against, as a change id.
   *
   * Identifies the current evolution of the reviewed change. New comments map from
   * the immutable atCommit snapshot to that evolution; legacy comments have only
   * this reference, so readers must allow an unknown/orphaned mapping.
   */
  atRevision?: string;
  /** Immutable original source snapshot; atRevision remains the logical change identity. */
  atCommit?: string;
};

export type ConversationComments = {
  comments: StoredComment[];
};

export type CommentsValue = {
  /** Conversation id, as a string: JSON object keys are strings. */
  byConversation: Record<string, ConversationComments>;
};

/** Most comments one conversation keeps. Beyond this the oldest resolved ones go. */
export const MAX_COMMENTS_PER_CONVERSATION = 200;

export const CommentsDoc = defineDoc<CommentsValue>({
  kind: "gchat.comments",
  version: 1,
  scope: "session",
  initial: () => ({ byConversation: {} }),
  // Whole-value checkpoints, like the bindings document: the value is small and a
  // delta replayed against a list that other writers may have trimmed is not
  // worth the storage it saves.
  checkpointWhen: () => true,
});

/** Comments for one conversation, oldest first. Never `undefined`: absent is empty. */
export function commentsOf(value: CommentsValue | undefined, conversationId: number): StoredComment[] {
  return value?.byConversation[String(conversationId)]?.comments ?? [];
}

/**
 * Add one comment, trimming only what is safe to trim.
 *
 * Open comments are never dropped: an unresolved review note that quietly
 * disappears is worse than a long list. Resolved ones are dropped oldest-first
 * once the cap is reached, because they are history, not work.
 */
export function addComment(
  existing: readonly StoredComment[],
  comment: StoredComment,
  max = MAX_COMMENTS_PER_CONVERSATION,
): StoredComment[] {
  const next = [...existing, comment];
  if (next.length <= max) return next;
  const overflow = next.length - max;
  const droppable = next
    .map((candidate, index) => ({ candidate, index }))
    .filter((entry) => entry.candidate.resolved === true)
    .slice(0, overflow)
    .map((entry) => entry.index);
  if (droppable.length === 0) return next; // all open: keep them all, over the cap
  const drop = new Set(droppable);
  return next.filter((_, index) => !drop.has(index));
}

/**
 * Mark one comment resolved (or open again), by its exact id.
 *
 * Exact because the id it is given is one: a short id is resolved by the caller
 * (`findByShortId`), so an unknown id here means the caller looked and found nothing — and it
 * changes nothing rather than creating a phantom.
 */
export function setResolved(
  existing: readonly StoredComment[],
  id: string,
  resolved: boolean,
): { comments: StoredComment[]; changed: boolean } {
  let changed = false;
  const comments = existing.map((comment) => {
    if (comment.id !== id || Boolean(comment.resolved) === resolved) return comment;
    changed = true;
    // `resolved: false` is the same as absent, so drop the field rather than
    // storing a flag that means "not resolved".
    const { resolved: _dropped, ...rest } = comment;
    return resolved ? { ...rest, resolved: true } : rest;
  });
  return { comments, changed };
}

/** Remember a submission a comment started, so its answer can be joined later. */
export function appendSubmission(
  existing: readonly StoredComment[],
  id: string,
  submissionId: number,
): StoredComment[] {
  return existing.map((comment) => {
    if (comment.id !== id) return comment;
    const submissions = comment.submissions ?? [];
    if (submissions.includes(submissionId)) return comment;
    return { ...comment, submissions: [...submissions, submissionId] };
  });
}

/**
 * Add a conversation to a thread's subscribers, keeping the first subscription first.
 *
 * Idempotent: writing twice from the same conversation does not duplicate the entry,
 * which matters because every write subscribes and a thread can be written many times.
 */
export function subscribe(
  existing: readonly StoredComment[],
  id: string,
  conversationId: number,
): StoredComment[] {
  const key = String(conversationId);
  return existing.map((comment) => {
    if (comment.id !== id) return comment;
    const subscribers = comment.subscribers ?? [];
    if (subscribers.includes(key)) return comment;
    return { ...comment, subscribers: [...subscribers, key] };
  });
}

/** Remove a conversation from a thread's subscribers. Unknown ids change nothing. */
export function unsubscribe(
  existing: readonly StoredComment[],
  id: string,
  conversationId: number,
): StoredComment[] {
  const key = String(conversationId);
  return existing.map((comment) => {
    if (comment.id !== id) return comment;
    if (comment.subscribers === undefined) return comment;
    const subscribers = comment.subscribers.filter((subscriber) => subscriber !== key);
    if (subscribers.length === comment.subscribers.length) return comment;
    return { ...comment, subscribers };
  });
}

/**
 * Who a reply should be delivered to: every subscriber except the reply's author.
 *
 * The owner of the comments document is always included, even if it never wrote the
 * thread — it is where the comments live and where the review pane is read, so silence
 * there would be a thread nobody can see. Everything else is by subscription.
 */
export function deliverTo(
  comment: StoredComment,
  ownerConversationId: number,
  from: { conversationId: number },
): number[] {
  const subscribers = comment.subscribers ?? [];
  const everyone = new Set<string>([String(ownerConversationId), ...subscribers]);
  // Excluded by *conversation*, not by author: a conversation that writes under several
  // author names still does not hear its own words, which is the rule that matters.
  return [...everyone]
    .map((id) => Number(id))
    .filter((id) => Number.isFinite(id))
    .filter((id) => id !== from.conversationId);
}

/**
 * How many exchanges a thread may have before its notifications stop — a *backstop*, not the
 * mechanism.
 *
 * Two hundred is deliberately far more than any honest thread needs, because the thing that
 * actually catches a stalling conversation is the progress check: whether the change the thread
 * is about has moved. A trial had a reviewer and a conversation exchange fourteen replies which
 * each contained genuinely new investigation and none of which changed the code — so a length
 * cap tuned low would have cut a real discussion, and one tuned high never fires at all. The cap
 * exists only so that nothing can run for ever.
 */
export const MAX_EXCHANGES = 200;

/** Where a thread stands against the limit, as seen by whoever takes the next step. */
export type ThreadPressure = "normal" | "approaching" | "stalled" | "blocked";

/**
 * How close a thread is to having its notifications cut off.
 *
 * Counted in exchanges, not messages: a reply alone does not advance a round, because the other
 * side has not answered it yet. `approaching` is the warning, and it is deliberately one step
 * early — a warning that arrives *at* the limit is a warning nobody can act on.
 */
export function threadPressure(comment: StoredComment, max: number = MAX_EXCHANGES): ThreadPressure {
  const replies = comment.replies?.length ?? 0;
  // Two replies is one exchange.
  const exchanges = Math.floor(replies / 2);
  if (exchanges >= max) return "blocked";
  if (exchanges >= max - 1) return "approaching";
  return "normal";
}

/**
 * How many replies a stalled thread gets before it is treated as going nowhere.
 *
 * A *stall* is four replies — two rounds from each side — with the change's content identical
 * throughout. Four rather than two because a real disagreement takes a round to be understood
 * and a round to be answered; six is where delivery stops.
 */
export const STALL_REPLIES = 4;

/** Append one agent reply to a comment, oldest first. Unknown ids change nothing. */
export function appendReply(
  existing: readonly StoredComment[],
  id: string,
  reply: StoredReply,
  max = 50,
): { comments: StoredComment[]; changed: boolean } {
  let changed = false;
  const comments = existing.map((comment) => {
    if (comment.id !== id) return comment;
    changed = true;
    const replies = [...(comment.replies ?? []), reply];
    // A thread is a conversation, not a log: keep the newest exchanges and let
    // the oldest fall off, so one runaway agent cannot grow a document forever.
    return { ...comment, replies: replies.slice(Math.max(0, replies.length - max)) };
  });
  return { comments, changed };
}

/**
 * The comment a short id names.
 *
 * Ids are UUIDs because the viewer needs them opaque and unique, but a model
 * should not have to reproduce thirty-six characters — so the message carries the
 * first eight, and this resolves a prefix. Ambiguity is refused rather than
 * guessed: two comments sharing a prefix is a coincidence worth a retry, not a
 * silent write to the wrong thread.
 */
export function findByShortId<T extends { id: string }>(
  comments: readonly T[],
  shortId: string,
): T | { ambiguous: true } | undefined {
  const needle = shortId.trim().toLowerCase();
  if (needle === "") return undefined;
  const exact = comments.find((comment) => comment.id.toLowerCase() === needle);
  if (exact) return exact;
  const matches = comments.filter((comment) => comment.id.toLowerCase().startsWith(needle));
  if (matches.length === 1) return matches[0];
  return matches.length > 1 ? { ambiguous: true } : undefined;
}
