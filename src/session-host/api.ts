/**
 * The seam between the conversation host and its adapters.
 *
 * This file is the contract: the only operations an adapter may use, and the only
 * shapes that cross the boundary. It imports **nothing** from pi-durable or chord
 * on purpose — an adapter that can name a library type can reach past the seam,
 * and then the seam is a suggestion. `test/session-host.test.ts` enforces it.
 *
 * Two rules decide what belongs here, both learned from shipping the artifact
 * origin first (see docs/session-host-api.md):
 *
 *   1. **Plain data only.** Ids are `number`, and nothing is a class instance, a branded type, or a
 *      live handle. Cancellation is *not* a parameter here: none of these operations was ever
 *      cancellable, and 33 signatures carrying an `AbortSignal` their implementations ignored made a
 *      promise no caller could keep. A long operation says so in its own comment instead.
 *   2. **Small by construction.** What crosses must be bounded regardless of how
 *      long the conversation is — a projection, a derived list, an id. The
 *      transcript itself never travels: `snapshot()` is a projection, not
 *      entries, and artifacts are derived host-side rather than walked by each
 *      adapter. Measured: the largest conversation here is 2.8 MB of entries and
 *      ~28 ms to marshal, per attach, per client. That is what this rule avoids.
 *
 * Deliberately absent for now, because no adapter needs them yet: turn awaiting,
 * model settings, adapter-scoped documents, titles and secrets. They are
 * specified in the doc and land with the adapters that use them.
 */
import type { ProjectedView } from "./projection.js";
import type { ArtifactFile } from "../durable/artifacts.js";

/** A model as a picker lists it. Plain data, so it can cross the seam. */
export interface ModelInfo {
  provider: string;
  id: string;
  label: string;
  /** Levels this model supports, `["off"]` for a non-reasoning model. */
  thinkingLevels?: string[];
}

/**
 * One provider's quota, as a `/quota` card or command shows it.
 *
 * Defined here rather than in `quota.ts` because it crosses the seam: the probe reads `models.json`
 * and the providers' own APIs, which is host work, so an adapter in another process asks for the
 * result rather than running the check. Everything in it is plain data by construction.
 */
export interface ProviderQuota {
  provider: string;
  /** Model ids this provider offers (plus the topic titler's, when it shares this provider). */
  models: string[];
  /** True when any model bills per token, so a top-up link is worth showing. */
  paid: boolean;
  topUpUrl?: string;
  /** True when a quota API was actually queried. */
  queried: boolean;
  /** Provider says the account can make calls (undefined = unknown/not queried). */
  available?: boolean;
  /** Formatted balance / quota line. */
  balance?: string;
  /** Free-local note, "no quota API" note, or error detail. */
  note?: string;
}

/**
 * A provider failure the bridge recorded, for `/status`.
 *
 * The seam's shape, not the document's, for the same reason `ProviderQuota` is: it crosses the
 * link, and a shape defined on both sides is a shape that drifts.
 */
import type { ProviderFailure as RecordedProviderFailure } from "../durable/model-failures-doc.js";
export type ProviderFailure = RecordedProviderFailure;

/** Token and cost totals, summed over every model one conversation has used. */
export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  cost: number;
}

/** What a status card needs about one conversation. Bounded by construction. */
export interface ConversationState {
  conversationId: number;
  /** `"provider/modelId"`. */
  model: string;
  provider: string;
  modelId: string;
  thinkingLevel?: string;
  supportedLevels?: string[];
  usage?: UsageTotals;
  /** Entries in the active transcript. A count, not the entries. */
  entries: number;
}

/** A bounded index request. */
export interface ConversationPageOptions {
  limit: number;
  offset: number;
  /** Absent means all; an empty selection means none. */
  surfaces?: readonly string[];
}

export interface ConversationPage {
  items: NamedConversation[];
  /** Available origins across the whole store, never just this page/filter. */
  surfaces: string[];
  total: number;
  offset: number;
  limit: number;
}

/** One conversation, as an adapter names and displays it. */
export interface NamedConversation {
  conversationId: number;
  /** The adapter's name for it — a Chat thread key, or a web conversation key. */
  name: string;
  /** Human label, when one has been set. */
  label?: string;
  /**
   * Last time something was said in this conversation, epoch ms.
   *
   * `createdAt` orders a list by age; this orders it by *use*, which is what a
   * recent-conversations list means. Maintained by the host on every submission,
   * and equal to `createdAt` until the conversation is used.
   */
  lastActivityAt?: number;
  /** Opening words, shown when no title has been generated yet. */
  preview?: string;
  /** `"provider/modelId"`. */
  model: string;
  /** Stored thinking level; older bindings may omit it. */
  thinking?: string;
  createdAt: number;
  /**
   * Creation-key category — `webui`, `gchat`, `review`, `validation`, …
   *
   * Derived from the conversation's key rather than from the per-message origin stamps: a
   * conversation nobody has spoken in yet has no stamps, and a list still has to be able to
   * place it. See `surfaceOfKey` in `durable/host.ts`.
   */
  surface?: string;
}

/** What a conversation needs to be created with. */
export interface AgentConfig {
  model: { provider: string; modelId: string };
  thinkingLevel?: string;
  /** Working directory for tools. Defaults to the host's. */
  cwd?: string;
  /**
   * The tools this conversation may use, by name. Absent means every tool.
   *
   * A narrow set, not a wide one: the agent can be steered by what it reads, so a conversation whose
   * job is to read one inbox should not be able to run `bash`. Today that policy needs a route from
   * the adapter that asks for it to the engine that enforces it, and this is that route — the
   * sandboxed conversation a cron job wants is `create(name, { tools: ["gmail_search"] })`.
   */
  tools?: readonly string[];
}

/**
 * One line a comment is anchored to.
 *
 * `(changeId, originalLine, content)` is the identity of a line in history: the
 * revision that last touched it, which of that revision's lines it was, and what
 * it said. All three, because any two of them can be satisfied by a different
 * line after an edit.
 */
export interface CommentAnchor {
  changeId: string;
  originalLine: number;
  content: string;
}

/**
 * Where a comment stands against the revision being displayed.
 *
 * `superseded` means the lines it was written on are gone *and* the revision that
 * replaced them is known — the normal, successful outcome of asking for a change,
 * which used to be reported as `orphaned`.
 */
export type CommentState = "visible" | "superseded" | "orphaned" | "resolved" | "draft";

/**
 * Where a comment's lines went, when the revision that replaced them is known.
 *
 * A location, not a claim of causation: a turn may rewrite a file for reasons the
 * comment had nothing to do with, so this says "the text you commented on now
 * lives here", never "your note caused this".
 */
export interface CommentSuccessor {
  /** Change id of the revision the successor was found in. */
  revision: string;
  /** `moved` kept the text, `replaced` changed it, `removed` deleted it. */
  kind: "unchanged" | "moved" | "replaced" | "removed";
  /** 1-based range in that revision; `end < start` means "the gap it left". */
  start: number;
  end: number;
  /** The text now at that range, for a drawer to show above the note. */
  quote?: string;
}

/**
 * A comment, as a viewer draws it.
 *
 * `positions` are line numbers in the revision the host resolved against — the
 * only field a highlight needs. A comment is *anchored* to history and *drawn*
 * at a position, and keeping both is what lets a line move without losing its
 * review.
 */
export interface CommentView {
  id: string;
  file: string;
  anchors: CommentAnchor[];
  /** The part of a picture this comment is about, when it is about part of one. */
  region?: CommentRegion;
  quote?: string;
  charStart?: number;
  charEnd?: number;
  /**
   * Which occurrence of `quote` this comment was written on, 0-based.
   *
   * Only a rendered document needs it: painting a highlight there means finding
   * the text again, and the same phrase can appear many times.
   */
  occurrence?: number;
  text: string;
  at: number;
  author?: string;
  resolved?: boolean;
  state: CommentState;
  positions: number[];
  /** Where it went, when the anchor no longer matches but the diff can say. */
  successor?: CommentSuccessor;
  /** The revision this comment was written against, as a change id. */
  atRevision?: string;
  /** Immutable original source snapshot; atRevision remains the logical change identity. */
  atCommit?: string;
  /** Submissions this comment started, oldest first. Answers are fetched apart. */
  submissions?: number[];
}

/** A rectangle of a picture that has been cut out and is ready to attach. */
export interface CroppedImage {
  /** Base64 bytes, as an image content part carries them. */
  data: string;
  mimeType: string;
  width: number;
  height: number;
}

/**
 * A selection, as a viewer reports it.
 *
 * A source view knows line numbers; a *rendered* document does not, so it reports
 * the selected text and the host finds where it came from. Either `line` or
 * `quote` must be present.
 */
export interface CommentSelection {
  line?: number;
  endLine?: number;
  charStart?: number;
  charEnd?: number;
  /** The selected text, as the reader sees it. */
  quote?: string;
  /** 0-based occurrence of `quote`, when the same text appears more than once. */
  occurrence?: number;
  /**
   * The part of a *picture* the comment is about.
   *
   * A picture has no lines, so this is the position instead of the four fields above:
   * when it is present, nothing is annotated and no anchor is derived. It is measured
   * by the document that drew the picture — the only party that knows how the pixels
   * on screen map onto the file's own pixels — and checked here rather than trusted.
   */
  region?: CommentRegion;
}

/** A rectangle of a picture, in the picture's own pixels. */
export interface CommentRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  /** The picture's size when the rectangle was drawn, so a replaced file can be noticed. */
  imageWidth: number;
  imageHeight: number;
  /** Which page of a document the rectangle is on, 1-based. Absent for a picture. */
  page?: number;
}

/** What a new comment needs. The anchors are derived host-side, never sent. */
export interface CommentInput {
  /**
   * The repository the file is in, absolute.
   *
   * Required, and stated rather than inferred: working out which repository a key belongs to
   * means trying every repository in turn, and that is what the read path used to cost. The
   * caller knows — a reviewer is told the repo in its brief, and the agent that asked for the
   * review wrote the file itself.
   */
  repo: string;
  /** Path relative to `repo`, POSIX separators. */
  file: string;
  selection: CommentSelection;
  text: string;
  author?: string;
  /**
   * The change this comment is about, when the caller knows it.
   *
   * A review covers a revision — often not the tip, since a series is a stack — and the comment
   * belongs to the change under review, not to whatever `@` happens to be. Absent means "the
   * change being looked at", which is right for a person commenting in the viewer.
   */
  revision?: string;
}

/**
 * One exchange in a comment's thread.
 *
 * `answer` is a turn the comment started (`submissionId` says which), and `note`
 * is the agent replying through its tool. They are one list because a reviewer
 * reads them in one order; `kind` is what lets a view style them differently.
 */
export interface CommentReply {
  kind: "answer" | "note";
  text: string;
  at?: number;
  submissionId?: number;
  author?: string;
}

/**
 * One part of a message.
 *
 * Images travel **inline**: a Chat attachment arrives as base64, and it is one
 * payload per message rather than a repeated frame — the "bytes by reference"
 * rule is about the 100 ms frame channel, not about a single upload. A
 * file-reference form belongs here the day something actually has a file to
 * point at; until then it would be a shape with no caller.
 */
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type MessageContent = string | readonly ContentPart[];

export type WhenBusy = "steer" | "followUp" | "reject";

export interface SubmitRequest {
  /**
   * Idempotency key: a redelivered Chat message must not start a second turn.
   * The host dedupes on it, which is why an adapter may retry safely.
   */
  requestId?: string;
  content: MessageContent;
  /** Defaults to `"steer"`: join the running turn rather than queue behind it. */
  whenBusy?: WhenBusy;
  /**
   * The speech turn this message was transcribed from, when it was spoken.
   *
   * A *name*, not a promise about the audio: the clip may not have been uploaded yet, and may
   * never be — the two streams run on different clocks, and a message that waited for its audio
   * would be a message delayed by an upload. Recorded on the entry so anything reading the
   * conversation later can find the recording, or learn that there is not one.
   */
  clipId?: string;
  /**
   * The part of that clip this message came from, in samples.
   *
   * One clip may back several messages when the frontend splits a turn, so a message without a
   * segment is claiming the whole window — which is the common case, and wrong when it was split.
   */
  segment?: { start: number; end: number };
  /**
   * The surface this came from: `gchat`, `webui`, `cron`.
   *
   * Recorded against the user entry, and inherited by the turn's answer, so a
   * surface painting the conversation can tell *its own* messages from another
   * surface's. Without it, a bridge that reads the log and posts it back would
   * repeat messages its transport already holds — the bot answering itself.
   *
   * A name, not an enum: the set of surfaces is a deployment fact.
   */
  origin?: string;
}

export type SubmitResult = { submissionId: number } | { error: string };

/** An image attached to a message. The bytes are fetched separately. */
export interface TranscriptImage {
  mimeType: string;
}

/** One message as a viewer shows it: who said it, what, and when. */
export interface TranscriptMessage {
  role: "user" | "assistant";
  text: string;
  /** Epoch ms the message was created, when the host knows it. */
  at?: number;
  /**
   * Entry this message came from, so its images can be addressed.
   *
   * A conversation can have several messages per entry; the pair
   * `(entryId, index)` is what the image route takes.
   */
  entryId?: number;
  /** Images attached to this message, in order. Bytes are not inlined. */
  images?: TranscriptImage[];
  /**
   * The entry's own `data`, passed through opaquely.
   *
   * The seam does not interpret it -- an adapter puts a name here and another reads the same
   * name back. It exists because some of what belongs to a message is not text: which speech turn
   * it came from is the current case, and a reader that cannot see it can only find the recording
   * by guessing at timestamps.
   */
  data?: unknown;
  /**
   * Surface that produced the entry, when it was stamped at submit time.
   *
   * Absent means unknown — older than the stamp, or a submission that failed to
   * record one. Readers must treat unknown conservatively (see
   * `durable/delivery-pass.ts`), never as "this surface already has it".
   */
  origin?: string;
}

/**
 * How a submission ended.
 *
 * `done` carries the answer's *text*, extracted by the host: an adapter should never have to know how
 * an assistant entry is shaped. `answerId` used to travel with it, for the claim the Chat adapter made
 * before the painter became the only mouth — nothing reads it now, and a field kept for a deleted
 * consumer is exactly the kind of thing this list exists to remove. The id is still used inside the
 * host, to read the entry's text and to stamp the answer's origin.
 */
export type Settled =
  | { status: "done"; text: string }
  | { status: "unanswered"; reason?: string; detail?: unknown };

/**
 * Where a submission stands *now*, without waiting for it.
 *
 * The pair of pi-durable's own words for "admitted but not yet in the transcript" and "in the
 * transcript, owned by a run", plus the settled shape. Separate from `awaitSubmission` because a
 * caller that is deciding whether to give up — a scheduled job, a status line — must not be able to
 * hold a request open for the length of a turn.
 */
export type SubmissionState = { status: "queued" | "placed" } | Settled;

/**
 * A verdict an adapter records about a conversation — the notification
 * validator's "did this notification deserve to be sent".
 */
export interface AdapterVerdict {
  verdict: "YES" | "NO";
  reason: string;
  notificationPosted?: boolean;
  postFailed?: boolean;
  error?: string;
  at: number;
}

/** An entry an adapter writes for itself: a notice, not a model turn. */
export interface AdapterEntry {
  /** Entry kind, e.g. `app.notice`. Namespaced by convention. */
  kind: string;
  data: unknown;
  /** Messages the model should see for it, if any. */
  model?: readonly unknown[];
  /**
   * Earlier entries this one supersedes, in the model's context.
   *
   * Entries are append-only, so "this message is now confirmed" is not an edit to the message --
   * it is a later entry that omits the earlier one's contribution. That is also what makes the
   * change reversible in the record: the provisional entry is still there, and still says what it
   * said.
   *
   * `omit` rather than `replace` for the confirmation case: the confirmed entry carries the text
   * itself, so there is nothing left for the provisional one to contribute.
   */
  edits?: readonly { target: number; action: "omit" | "replace"; messages?: readonly unknown[] }[];
}

/** A view attachment. `detach()` is idempotent. */
export interface ViewHandle {
  /** The state at attach time, before any frame arrives. */
  readonly snapshot: ProjectedView;
  detach(): void;
}

export interface HostInfo {
  /** Storage file the host owns. For diagnostics, not for adapters to open. */
  dbPath: string;
  /** Working directory conversations start in. */
  cwd: string;
  startedAt: number;
}

/**
 * The operations an adapter may call.
 *
 * In-process today; the same shapes are what a link would carry, which is why
 * every method is `async` even where the implementation is immediate.
 */
export interface SessionHost {
  /**
   * Where the host is running: storage path, working directory, start time.
   *
   * `async` like everything else here, and it was not: a link cannot answer synchronously, and a
   * contract whose methods are *almost* all async is one an adapter cannot be written against
   * without knowing which side of a process boundary it is on.
   */
  info(): Promise<HostInfo>;

  /**
   * Conversations, most recently used first.
   *
   * `limit`/`offset` exist because the web index pages through them; a caller
   * that omits both gets everything, which is what the Chat commands want.
   */
  list(options?: { limit?: number; offset?: number }): Promise<NamedConversation[]>;

  /** A bounded index page, filtered before pagination, with unfiltered origin choices. */
  listPage(options: ConversationPageOptions): Promise<ConversationPage>;

  /** One conversation by its adapter-chosen name, if it exists. */
  resolve(name: string): Promise<NamedConversation | undefined>;

  /**
   * The conversation named `name`, created on first use.
   *
   * Must be safe to call concurrently for one name: two adapters asking at once
   * get one conversation. (The current implementation guards this with a
   * per-process map, which is correct for one process and is decision D1 to fix
   * before this ever runs behind a link.)
   */
  getOrCreate(
    name: string,
    agent: AgentConfig,
  ): Promise<NamedConversation>;

  /**
   * A window of the transcript, newest last.
   *
   * Bounded on purpose: the pane needs a screenful, not the conversation. Each
   * message is truncated by the host, so the count is the only knob a caller
   * needs for size.
   *
   * `offset` counts back from the *newest* message, which is the direction a
   * conversation is read in: 0 is the last message, and `offset: limit` asks for
   * the page before it. Paging from the end rather than the start is what makes
   * "show earlier" work without a stable cursor — the store has no ordering the
   * caller could resume from, and the newest message is the only anchor that
   * cannot shift under a turn that is still appending.
   *
   * A window that runs off the front is short rather than an error, so the last
   * page is the one that returns fewer than `limit`: that is how a caller learns
   * it has reached the beginning.
   */
  history(
    conversationId: number,
    options?: { limit?: number; offset?: number },
  ): Promise<readonly TranscriptMessage[] | undefined>;

  /**
   * The bytes of one image from a transcript entry, as base64.
   *
   * Separate from `history` because images are megabytes and history is a page
   * of messages: a viewer fetches the ones it is about to show, and nothing else.
   */
  image(
    conversationId: number,
    entryId: number,
    index: number,
  ): Promise<{ mimeType: string; data: string } | undefined>;

  /**
   * Whether this conversation exists.
   *
   * Separate from `snapshot` because the link needs it before every operation, and a boolean is a much
   * smaller question than a projection of the whole conversation.
   */
  exists(conversationId: number): Promise<boolean>;

  /**
   * Whether a turn is running in this conversation.
   *
   * A boolean, not a `snapshot().busy`: three callers ask only this — the restart gate, `/abort`'s
   * "was anything running", and the gate that decides whether a command should interrupt — and a
   * projection each time was the wrong price for the answer.
   */
  busy(conversationId: number): Promise<boolean>;

  /** What this conversation looks like right now. Small and bounded. */
  snapshot(conversationId: number): Promise<ProjectedView | undefined>;

  /**
   * Snapshot, then frames. Returns `undefined` when the conversation is gone.
   *
   * The **current state arrives as the first frame**, before any commit: a caller never needs a
   * separate initial paint, and a frame is a whole snapshot, so paint order costs a redundant repaint
   * rather than a wrong screen.
   *
   * The frame callback is why this operation cannot cross a link unchanged: a
   * function is the one thing a serializing boundary cannot carry. Over a link
   * this becomes "send frames to attachment N" plus a detach call — chord's
   * replicated state is already that shape.
   */
  attach(
    conversationId: number,
    onFrame: (view: ProjectedView) => void,
  ): Promise<ViewHandle | undefined>;

  /**
   * The files this conversation wrote or edited.
   *
   * Derived host-side rather than by the adapter from the transcript: 19 records
   * instead of 1,085 entries, and the derivation is the host's business.
   */
  artifacts(
    conversationId: number,
  ): Promise<readonly ArtifactFile[] | undefined>;

  /**
   * The review comments on a conversation's artifacts, with their current state.
   *
   * Resolved against the *live* revision of each file. A viewer showing an older
   * revision resolves the same anchors itself, from `anchors` and `positions`
   * being recomputed — the seam carries what is true now, not every view of it.
   */
  comments(
    conversationId: number,
  ): Promise<readonly CommentView[] | undefined>;

  /**
   * Add a comment to an artifact.
   *
   * The selection is lines (and optionally characters within one line); the host
   * turns it into anchors from the artifact repository's own annotation, so a
   * stale viewer cannot pin a comment to a line it never saw. Errors are returned
   * rather than thrown: "no jj repository" is an ordinary answer here.
   *
   * Returns the comment as stored, anchors and resolved quote included, so a
   * caller can word the turn and the Chat notice without a second read — and
   * without having to trust the request for either.
   */
  addComment(
    conversationId: number,
    input: CommentInput,
  ): Promise<{ comment: CommentView } | { error: string }>;

  /**
   * The part of a picture a comment selected, cut out of the file.
   *
   * On the seam rather than in the adapter because the bytes are the *host's* — the
   * same artifact the viewer served — and because the crop has to agree with whatever
   * the viewer drew. `undefined` means "could not be cropped": a format the decoder does
   * not know, or a deployment without one. Never an error, because the comment is
   * already recorded and its words are the part that matters.
   */
  cropArtifactRegion(
    conversationId: number,
    file: string,
    region: CommentRegion,
  ): Promise<CroppedImage | undefined>;

  /**
   * Resolve, or reopen, one comment, by full id or by the short id it was sent under.
   *
   * Returns the full id and whether it changed state, or the reason it could not be found — an
   * unknown or ambiguous id is an error here rather than `changed: false`, because the two answer
   * different questions and a caller that read the second as the first closed nothing and was
   * told it had. The id is part of every success for the same reason: a no-op that names nothing
   * is not evidence about anything.
   */
  resolveComment(
    conversationId: number,
    commentId: string,
    resolved: boolean,
  ): Promise<{ changed: boolean; id: string } | { error: string }>;

  /**
   * Note a submission a comment started.
   *
   * Separate from `addComment` because the id only exists once the turn has been
   * submitted, and a comment must be recorded before it is submitted — otherwise a
   * crash between the two loses the reviewer's words. Losing the answer instead is
   * recoverable: the thread still shows what was asked.
   */
  noteCommentSubmission(
    conversationId: number,
    commentId: string,
    submissionId: number,
  ): Promise<void>;

  /**
   * The answers a comment's submissions have produced, oldest first.
   *
   * Separate from `comments` because awaiting a submission blocks until its turn
   * settles, and a review pane asks for this when a thread is opened, not when a
   * page is painted.
   */
  commentThread(
    conversationId: number,
    commentId: string,
  ): Promise<readonly CommentReply[] | undefined>;

  /**
   * Add a message to a conversation.
   *
   * The returned id is the handle for everything that happens next; awaiting the
   * answer is a separate operation (not yet on the seam) so that this one stays
   * a fast, idempotent write.
   */
  submit(
    conversationId: number,
    request: SubmitRequest,
  ): Promise<SubmitResult>;

  // --- Settings and naming -------------------------------------------------
  //
  // Binding-affecting operations are keyed by *name*, not by conversation id:
  // the binding record is the adapter's name → conversation mapping, and a model
  // change has to update it in the same commit as the conversation's agent or a
  // card and the running turn disagree.

  /** Everything a `/status` card needs. `undefined` when the conversation is gone. */
  state(conversationId: number): Promise<ConversationState | undefined>;

  /** Models a picker may offer, with their supported thinking levels. */
  models(): Promise<readonly ModelInfo[]>;

  /**
   * Change the model (and thinking level) a named conversation runs with.
   *
   * One commit: the conversation's agent and the binding record change together,
   * so the card, the next request and `/status` never disagree.
   */
  setModel(
    name: string,
    change: { provider: string; modelId: string; thinkingLevel?: string },
  ): Promise<{ model: string; thinkingLevel?: string }>;

  /** Start `name` on a fresh conversation, leaving the old transcript in storage. */
  create(name: string, agent: AgentConfig): Promise<NamedConversation>;

  /** Point `name` at an existing conversation, keeping the previous label. */
  bind(name: string, conversationId: number): Promise<NamedConversation | undefined>;

  /** Set a conversation's display label. Adapter-facing text only. */
  label(name: string, label: string): Promise<boolean>;

  /**
   * Wait for a submission to settle.
   *
   * Durable: the id is enough, so a host that restarted mid-turn can still
   * answer this (the turn resumes). That is why the seam returns an id rather
   * than a handle — a handle would only exist in the process that submitted.
   */
  awaitSubmission(submissionId: number): Promise<Settled>;

  /**
   * Where a submission stands, without waiting for it to settle.
   *
   * `awaitSubmission` is the right call when the answer is the point; this is the one for "is it
   * still going", which is what a bounded HTTP question and a retry decision actually ask.
   */
  submission(submissionId: number): Promise<SubmissionState>;

  /** Write an adapter-authored entry into a conversation. Returns its id. */
  write(conversationId: number, entry: AdapterEntry): Promise<number>;

  // --- Adapter-owned durable state ----------------------------------------
  //
  // D5 in the doc said "one generic primitive, namespaced". These turned out to
  // be two *typed* claims over the documents that already exist, rather than a
  // generic key/value store: a generic store would let an adapter write anything
  // anywhere, and switching to one would have meant migrating live claims — for
  // a claim whose whole job is to survive exactly that kind of change. The names
  // are the semantics, which is the property that matters.

  /** Record an adapter's verdict about a conversation (notification validation). */
  recordVerdict(name: string, verdict: AdapterVerdict): Promise<void>;

  /** The last verdict recorded for a name. */
  verdict(name: string): Promise<AdapterVerdict | undefined>;

  /**
   * The first user/assistant exchange of a conversation, for a title.
   *
   * Extracted host-side: a title needs two strings, and the transcript it would
   * otherwise take to get them is the one payload the seam must never carry.
   */
  firstTurn(
    conversationId: number,
  ): Promise<{ userText: string; assistantText: string } | undefined>;

  /** Compact the conversation's context now. Instructions are free text. */
  compact(conversationId: number, instructions?: string): Promise<void>;

  /**
   * Stop whatever the conversation is doing.
   *
   * `false` means the conversation is gone, not "there was nothing to stop": aborting is idempotent
   * and the host has nothing to report about a turn it was not running. Ask the *view* whether
   * something was running (`snapshot().busy`) when the answer needs to say so — which is what the
   * Chat adapter does, and what `/abort` had to be taught.
   */
  abort(conversationId: number): Promise<boolean>;

  /**
   * The names in the deployment's secret store. Never the values.
   *
   * Host work because the store is a file beside the database, and the same file seeds the redaction
   * registry — so the host is the thing that can read it and the thing that must not leak it.
   */
  secrets(): Promise<readonly { name: string; addedBy?: string }[]>;

  /**
   * Store a secret.
   *
   * The value crosses this boundary once, on the way in, and is never returned by anything: the seam
   * has no read that yields a value, so an adapter cannot leak what it can only write.
   */
  setSecret(
    name: string,
    value: string,
    addedBy: string,
  ): Promise<{ ok: true } | { error: string }>;

  /** Delete a secret by name. True when something was removed. */
  removeSecret(name: string): Promise<boolean>;

  /**
   * Provider quotas, for `/quota`.
   *
   * Host work on purpose: it reads `models.json` (the providers' connection details and keys) and
   * calls each provider's own balance API with a hard timeout. An adapter in another process cannot
   * do either, and a check that failed to reach the network must still be reported per provider —
   * `note` is where that goes.
   */
  quota(): Promise<readonly ProviderQuota[]>;

  /**
   * Provider failures the bridge has seen, newest first, cleared by a success.
   *
   * Distinct from `quota`, which asks the provider *now*: this is what the bridge
   * recorded when a turn actually died, so it costs no network call and survives
   * the provider being unreachable. `/status` reads it; a surface can show it to
   * explain why every turn is failing without waiting for `/quota`.
   */
  modelFailures(): Promise<readonly ProviderFailure[]>;

}
