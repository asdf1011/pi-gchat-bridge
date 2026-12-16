/**
 * The bridge's harness: one open pi-durable storage, and the conversations the
 * Chat threads talk to.
 *
 * This is the piece that replaces `AgentRouter` from the SDK host. What used to
 * be hand-rolled here and is now the harness's job:
 *
 *   - creating a pi session per Chat thread, and re-opening it after a restart
 *     → `conversationFor()` + the bindings document
 *   - deduplicating redelivered Chat messages (`state.json`)
 *     → `submit({ requestId })`
 *   - steer queues, in-flight tool tracking, the stall watchdog, idle eviction
 *     → `whenBusy: "steer"`, task checkpoints, `resume()`
 *
 * What stays the bridge's job, deliberately: which Chat thread maps to which
 * conversation, and what a conversation's agent should be when it is created.
 */
import fs from "node:fs";
import path from "node:path";
import {
  AgentDoc,
  AssistantEntry,
  configure,
  createRegistry,
  Harness,
  LiveDoc,
  UsageDoc,
  type AgentChange,
  type AgentState,
  type Conversation,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type ModelRef,
  type Settings,
  type TaskId,
  type ToolRegistration,
} from "@earendil-works/pi-durable";

import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { SqliteStorage, type SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";

import type { ThinkingLevelName } from "../constants.js";
import { logger } from "../logger.js";
import { asThinkingLevel, effectiveThinkingLevel } from "../settings.js";
import { modelKey } from "../shared/model-key.js";
import { registerPackageProviders } from "./package-providers.js";
import type { EntryRef } from "./entries.js";
import { transcriptEntries } from "./transcript-entries.js";
import type {
  AdapterEntry,
  ConversationState,
  ConversationPageOptions,
  ModelInfo,
  Settled,
  SubmissionState,
  TranscriptMessage,
  UsageTotals,
} from "../session-host/api.js";
import { BindingsDoc, type BindingsValue, type ConversationBinding } from "./bindings-doc.js";
import { mergeObserved, type ObservedFile } from "./observed-files.js";
import { mergeRevisions, type ArtifactRevision } from "./artifact-revisions.js";
import {
  LegacyOriginsDoc,
  originForSubmission,
  originKey,
  OriginsDoc,
  withOrigin,
  type EntryOrigin,
  type OriginsValue,
} from "./origins-doc.js";
import {
  ModelFailuresDoc,
  withoutProviderFailure,
  withProviderFailure,
  type ProviderFailure,
} from "./model-failures-doc.js";
import type { ModelFailure } from "./model-failure.js";
import {
  failureNoticeMessage,
  isModelContextSafe,
  NOTICE_ENTRY_KIND,
  NOTICE_REPAIR_KIND,
} from "./failure-notice.js";
import {
  addComment as addCommentTo,
  appendReply,
  appendSubmission,
  CommentsDoc,
  commentsOf,
  deliverTo,
  findByShortId,
  MAX_EXCHANGES,
  STALL_REPLIES,
  threadPressure,
  type ThreadPressure,
  setResolved,
  subscribe,
  unsubscribe,
  type StoredComment,
  type StoredReply,
} from "./comments-doc.js";
import { defineDoc } from "@earendil-works/pi-durable";

import { newCommentId, shortId } from "./comments.js";
import { ChatFormat } from "./extensions/chat-format.js";
import { skillGuidance } from "./extensions/skills.js";
import { artifactGuidance } from "./extensions/artifact-guidance.js";
import { createCodingToolsWithDelivery } from "./extensions/coding-tools.js";
import { createCommentTools } from "./extensions/comment-tools.js";
import { createConversationInfo } from "./extensions/conversation-info.js";
import { createImageRegionTools } from "./extensions/image-region.js";
import { createReviewAgent } from "./extensions/review-agent.js";
import { commitTurn, contentFingerprint, initArtifactRepo } from "./artifact-vcs.js";
import { cropRegion } from "../web/crop.js";
import { additionRefusal, applyOverrides, canonicalPath, imageTypeOf, type ArtifactFile } from "./artifacts.js";
import {
  ArtifactOverridesDoc,
  MAX_ADDED,
  MAX_REMOVED,
  overridesOf,
  type ArtifactOverride,
  type ConversationOverrides,
} from "./artifact-overrides-doc.js";
import { createArtifactListTools } from "./extensions/artifact-list-tools.js";
import { createSecretRedactor, secretsFromEnvironment } from "./extensions/secret-redactor.js";
import type { RegisteredSecret } from "./extensions/redact.js";
import type { SecretStore } from "../secret-store.js";
import { harnessSettings } from "./settings.js";
import { acquireBridgeLock, type BridgeLock } from "./lock.js";

/**
 * The text of one model message, and nothing else.
 *
 * The role is checked in the *message*, not in the entry kind: a turn's answer is an
 * assistant entry, but a write can carry an assistant message under a kind of its
 * own, and "what the assistant said" is a fact about the message either way. An
 * assistant message with only thinking in it yields `""`, which is what every
 * caller here means by "no answer yet".
 */
function messageText(message: unknown): string {
  const { role, content } = (message ?? {}) as { role?: string; content?: unknown };
  if (role !== "assistant") return "";
  const blocks = Array.isArray(content)
    ? (content as readonly { type?: string; text?: string }[])
    : [{ type: "text", text: content === undefined || content === null ? "" : String(content) }];
  return blocks
    .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
    .join("")
    .trim();
}

/**
 * What a conversation is created with: the seam's `AgentConfig`, with tool names rather than
 * pi-durable's tool objects (see `toolNames`).
 */
export interface CreateAgent {
  model: ModelRef;
  thinkingLevel?: AgentState["thinkingLevel"];
  cwd?: string;
  /** Tool names this conversation may use. Absent means every tool. */
  tools?: readonly string[];
}

export interface BridgeHostOptions {
  /** SQLite file. One process owns it (pi-durable has no cross-process locking). */
  dbPath: string;
  /** Working directory for tools; the conversation's `cwd` starts here. */
  cwd: string;
  /** Reuse an existing runtime (tests) or let the host create one from ~/.pi/agent. */
  modelRuntime?: ModelRuntime;
  settings?: Settings;
  context?: Context;
  /**
   * Secrets entered through `/secret`. Read once at startup to seed the
   * redaction registry; absent means "environment only".
   */
  secrets?: SecretStore;
  /**
   * Root of the per-conversation artifact repositories, or empty to leave the
   * prompt alone.
   *
   * Used for two things: telling the model where to write, and committing on the
   * reply path (`commitArtifacts`). The per-turn commit still happens in the
   * session host; this is the mid-turn commit that a comment needs.
   */
  artifactsDir?: string;
  /** Directories under `cwd` a conversation never writes; keys under them are not artifacts. */
  skipRoots?: readonly string[];
  /**
   * The roots an explicitly added artifact may resolve under.
   *
   * Absent means the working directory and the artifacts directory, which is what every
   * deployment uses; the knob exists because the session host is given the same list from
   * `config` and the two must agree, or a file the tool accepts is one the viewer refuses.
   */
  artifactRoots?: readonly string[];
  /**
   * Extra skill directories, in addition to pi's own. Defaults to none, which is what a test
   * wants: what a deployment installs is not something a test should assert on.
   */
  skillsDirs?: readonly string[];
  /** Read on creation so settings changes take effect without restarting. Defaults to medium. */
  defaultThinkingLevel?: () => ThinkingLevelName | undefined;
}

/** A created conversation plus the binding that records it. */
export interface BoundConversation {
  conversation: Conversation;
  binding: ConversationBinding;
}

/**
 * "provider/modelId" → ModelRef. Splits on the FIRST slash only: model ids
 * legitimately contain slashes (`anthropic/claude-…`, `@cf/meta/…`).
 */
export function parseModelRef(value: string): ModelRef {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) {
    throw new Error(`model must be "provider/modelId", got "${value}"`);
  }
  return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
}

export class BridgeHost {
  private readonly pending = new Map<string, Promise<BoundConversation>>();
  /**
   * The seam, once an adapter has one.
   *
   * `comment_add` needs the anchors computed from the repository's annotation, and that
   * is a seam operation (`addComment`), not something the host can do for itself: the
   * annotation lives with the working copy, and the session host is what owns it. Set by
   * whoever attaches the seam; `undefined` means nobody has, and a comment written then
   * is stored unanchored rather than lost.
   */
  seamForComments: {
    addComment(
      conversationId: number,
      input: {
        /** The repository holding `file`, absolute. Required; see `StoredComment.repo`. */
        repo: string;
        file: string;
        selection: { line: number; endLine?: number };
        text: string;
        author: string;
        revision?: string;
      },
    ): Promise<{ comment: { id: string; anchors: readonly unknown[]; quote?: string } } | { error: string }>;
  } | undefined;

  private constructor(
    readonly harness: Harness,
    private readonly logDb: Pick<SqliteExecutor, "get" | "all">,
    readonly modelRuntime: ModelRuntime,
    /** SQLite file this harness owns. Exposed so commands can report it. */
    readonly dbPath: string,
    private readonly cwd: string,
    /** Chord context for host calls (cancellation + telemetry). Exposed for adapters and tools. */
    readonly context: Context,
    /** Pid file proving this process is the only one on `dbPath`. */
    private readonly lock: BridgeLock,
    /**
     * Directories under `cwd` that churn without a conversation writing: the deploy tree,
     * the database's directory, the artifact directories. Keys under them are not artifacts.
     */
    private readonly skipRoots: readonly string[] = [],
    /**
     * A conversation's artifact repository directory, when artifacts are tracked.
     *
     * Derived from the same `artifactsDir` rule the session host uses for its
     * end-of-turn commit; both must name the same repository, or a mid-turn commit
     * would land somewhere the turn does not look.
     */
    private readonly artifactRepoFor?: (conversationId: number) => string | undefined,
    /** Where an explicitly added artifact may live. See `BridgeHostOptions.artifactRoots`. */
    readonly artifactRootsFor: readonly string[] = [],
    /** Root of the per-conversation artifact directories, when artifacts are tracked. */
    private readonly artifactsDir?: string,
    /** See `BridgeHostOptions.defaultThinkingLevel`. Absent in a test host built by hand. */
    private readonly defaultThinkingLevel?: () => ThinkingLevelName | undefined,
  ) {}

  static async open(options: BridgeHostOptions): Promise<BridgeHost> {
    const context = options.context ?? BACKGROUND_CONTEXT;
    const modelRuntime = options.modelRuntime ?? (await ModelRuntime.create());
    if (options.modelRuntime === undefined) {
      // OAuth backends installed as pi packages (`pi install npm:pi-antigravity`)
      // register their provider from an extension, which `ModelRuntime.create()`
      // never runs. Without this the models exist for the TUI and not for `/model`
      // here. Only model registrations are taken; see package-providers.ts.
      // An injected runtime is the caller's to configure (tests, previews).
      await registerPackageProviders(modelRuntime, { cwd: options.cwd });
    }

    // Before the harness, and before the Pub/Sub subscription: a second bridge
    // on the same database would answer the same Chat messages from a fresh
    // in-memory harness, which `requestId` dedupe cannot see across processes.
    // Throws BridgeLockedError if another live process owns the file.
    const lock = acquireBridgeLock(options.dbPath);

    const registry = createRegistry();
    /** Set once the instance exists (see the comment-tools install below). */
    let self: { host?: BridgeHost } = {};
    // The coding toolset the old bridge gave its sessions, plus the bridge's own
    // output rules. Tool policy is not ported: per-conversation tools are
    // `configure({ tools })` here, which is what the old extension enforced.
    // The tool set is rebuilt rather than installed from `CodingTools`, so `bash`
    // can carry the secret-delivery `prepare` hook. It is otherwise identical.
    registry.install(
      createCodingToolsWithDelivery({
        // Resolved per command, so a secret captured a moment ago is usable now.
        // Scoping is applied inside, against the call's own conversation id.
        secrets: () => options.secrets?.registrySecrets() ?? [],
      }),
    );
    registry.install(ChatFormat);
    // Which conversation am I. Installed for every conversation, deliberately: the review
    // flow's first shape installed its tools behind a condition, and a reviewer turned out to
    // be the one conversation that did not have them. An agent that cannot name itself has to
    // be told its own id, and "told" is three places for it to be wrong.
    registry.install(
      createConversationInfo({
        // Through `self` like the other tools: the registry is built before the instance
        // exists, and a tool call can only happen inside a conversation.
        addressOf: async (conversationId) => self.host?.addressOf(conversationId) ?? undefined,
        nameOf: async (conversationId) => self.host?.labelOf(conversationId) ?? undefined,
      }),
    );
    // Skill directories, discovered by pi-coding-agent's own loader so the set matches what
    // a TUI session in this container would see. Installed for every conversation: a skill
    // is an instruction the model may choose to read, and reading its body is the `read`
    // tool it already has.
    registry.install(
      skillGuidance({
        cwd: options.cwd,
        agentDir: getAgentDir(),
        skillPaths: options.skillsDirs,
      }).extension,
    );
    // Where to put files worth reviewing. Skipped entirely when artifacts are not
    // tracked, so the model is never told about a directory nothing commits.
    if (options.artifactsDir) registry.install(artifactGuidance(options.artifactsDir));
    // Only when there is something to reply to. The tool writes to the comments
    // document, never to the transcript: a review reply is plumbing.
    //
    // The registry is built before the instance exists, so the tool reaches it
    // through a reference that is set the moment the host is constructed. A tool
    // call can only happen inside a conversation, which cannot exist before that.
    if (options.artifactsDir) {
      const target: { host?: BridgeHost } = {};
      self = target;
      // The list's own tool. Installed with artifacts rather than always: a deployment that
      // serves no artifacts has no drawer to add anything to.
      registry.install(
        createArtifactListTools({
          setArtifactOverride: (conversationId, action, file) =>
            target.host
              ? target.host.setArtifactOverride(conversationId, action, file)
              : Promise.resolve({ ok: false as const, error: "the session host is not ready" }),
        }),
      );
      registry.install(
        createCommentTools({
          // Everything the tools need is host-side, and the host is reachable from the
          // closure *and* from the tools: `comment_add` needs the anchors computed from
          // the annotation, which is a seam operation, so the tools reach the seam
          // through the host rather than being handed a second handle on it.
          reply: (ownerConversationId, commentId, text, author, wroteFrom) =>
            target.host
              ? target.host.addCommentReply(ownerConversationId, commentId, text, author, wroteFrom)
              : Promise.resolve({ error: "the session host is not ready" }),
          add: (ownerConversationId, input, wroteFrom) =>
            target.host
              ? target.host.addDraftComment(ownerConversationId, input, wroteFrom)
              : Promise.resolve({ error: "the session host is not ready" }),
          // The repository the *owner's* files are in, which is what `addDraftComment` needs and
          // what a model cannot name. `ownerConversationId` is the conversation the finding goes
          // into, and the host is where the mapping from a conversation to its repository lives.
          repoFor: async (ownerConversationId) =>
            target.host ? target.host.artifactRepoFor?.(ownerConversationId) : undefined,
          submit: (ownerConversationId, draftIds, wroteFrom) =>
            target.host
              ? target.host.submitCommentDrafts(ownerConversationId, draftIds, wroteFrom)
              : Promise.resolve({ error: "the session host is not ready" }),
          draftsFor: (ownerConversationId, wroteFrom) =>
            target.host
              ? target.host.draftCommentIds(ownerConversationId, wroteFrom)
              : Promise.resolve([]),
          // A comment anchors to a revision, and mid-turn there is not one yet: the
          // end-of-turn commit has not run. Committing here is what lets a
          // conversation write a file and comment on it in the same turn.
          commitArtifacts: async (conversationId) =>
            target.host ? target.host.commitArtifacts(conversationId) : undefined,
        }),
      );
      // Looking at the part of a picture a comment selected. Installed with the comment
      // tools because it reads a *comment's* rectangle: a model asking for coordinates
      // of its own choosing would be viewing something nobody pointed at.
      registry.install(
        createImageRegionTools({
          regionOf: (conversationId, commentId) =>
            target.host
              ? target.host.imageRegionOf(conversationId, commentId)
              : Promise.resolve(undefined),
          crop: (conversationId, file, region) =>
            target.host
              ? target.host.cropArtifactRegion(conversationId, file, region)
              : Promise.resolve(undefined),
        }),
      );
      // Reviewing a change in a conversation of its own. Installed here rather than
      // unconditionally because a review with nowhere to leave its findings is a
      // review that has to become prose in the parent's transcript — which is the
      // thing it exists to avoid.
      registry.install(
        createReviewAgent({
          lastAnswer: (conversationId, context) =>
            target.host
              ? target.host.lastAnswer(conversationId, context)
              : Promise.resolve(undefined),
          reply: (owner, commentId, text, author, wroteFrom) =>
            target.host
              ? target.host.addCommentReply(owner, commentId, text, author, wroteFrom)
              : Promise.resolve({ error: "the session host is not ready" }),
          add: (owner, input, wroteFrom) =>
            target.host
              ? target.host.addDraftComment(owner, input, wroteFrom)
              : Promise.resolve({ error: "the session host is not ready" }),
          // `owner` here is the *parent* — the conversation whose files are under review — so this
          // is the same lookup as above, resolved against the id the tool already has. Nothing is
          // read from the child's own record: a reviewer's own repository is an empty one it makes
          // for itself, and anchoring a finding there would be a wrong answer instead of a refusal.
          repoFor: async (owner: number) =>
            target.host ? target.host.artifactRepoFor?.(owner) : undefined,
          submit: (owner, drafts, wroteFrom) =>
            target.host
              ? target.host.submitCommentDrafts(owner, drafts, wroteFrom)
              : Promise.resolve({ error: "the session host is not ready" }),
          draftsFor: (owner, wroteFrom) =>
            target.host ? target.host.draftCommentIds(owner, wroteFrom) : Promise.resolve([]),
          // The reviewed conversation's working copy, not the reviewer's: the
          // end-of-turn commit belongs to the turn that is still running.
          commitArtifacts: async (conversationId) =>
            target.host ? target.host.commitArtifacts(conversationId) : undefined,
        }),
      );
    }
    // Installed last, deliberately: hooks compose, and redaction should see the
    // final tool output and the final request.
    //
    // Values come from two places. The store holds what `/secret` captured; the
    // environment holds what an operator exported (and what a child pi process
    // inherited via PI_SECRETS_NAMES). The store wins on a name collision: it is
    // the entry point a human used deliberately, and it is the one the card
    // showed a confirmation for.
    //
    // Resolved per call rather than once, because `/secret set` must take effect
    // in a running bridge. A snapshot taken at startup meant a captured secret
    // was stored but neither redacted nor usable until a restart — which reads
    // as "the card did nothing". The cost is one small JSON read per request and
    // per command.
    const resolveSecrets = (): RegisteredSecret[] => {
      const stored = options.secrets?.registrySecrets() ?? [];
      const storedNames = new Set(stored.map((secret) => secret.name));
      // Environment values are additive and lower priority: a stored name wins.
      return [...stored, ...secretsFromEnvironment().filter((secret) => !storedNames.has(secret.name))];
    };
    registry.install(createSecretRedactor({ secrets: resolveSecrets }));

    // Share Durable's serialized connection: the global log reader cannot see an
    // uncommitted transaction, and storage still owns closing the database.
    const db = await openNodeSqliteDatabase(options.dbPath);
    const harness = await Harness.open(
      await SqliteStorage.open(db),
      {
        models: modelRuntime,
        registry,
        settings: options.settings ?? harnessSettings(),
        // A fresh environment per call, built from the conversation's cwd at
        // each use — so a conversation that changes cwd sees the change.
        env: ({ cwd }: { cwd?: string }) =>
          new NodeExecutionEnv({ cwd: cwd ?? options.cwd }),
        onReport: (report) => {
          // Storage errors end the harness by design; everything else is a
          // faulted task, hook, tool or host callback. Neither is fatal to the
          // process, so both are logged rather than thrown.
          logger.error(
            `[harness] ${report.kind}${"task" in report && report.task ? ` (${report.task.kind})` : ""}:`,
            report.error instanceof Error ? report.error.message : String(report.error),
          );
        },
      },
      context,
    ).catch((error: unknown) => {
      // Opening failed, so this process will never serve: release the lock or a
      // crash-restart loop would keep colliding with a lock nobody holds.
      lock.release();
      throw error;
    });

    const artifactRepoFor =
      options.artifactsDir === undefined || options.artifactsDir === ""
        ? undefined
        : (conversationId: number) =>
            path.join(options.artifactsDir!, "conversation", String(conversationId));

    const host = new BridgeHost(
      harness,
      db,
      modelRuntime,
      options.dbPath,
      options.cwd,
      context,
      lock,
      options.skipRoots ?? [],
      artifactRepoFor,
      options.artifactRoots ?? [options.cwd, ...(options.artifactsDir ? [options.artifactsDir] : [])],
      options.artifactsDir,
      options.defaultThinkingLevel,
    );
    // Hand the tools a way back in, now that there is something to hand them.
    self.host = host;
    // Before anything serves: `OriginsDoc` became conversation-scoped, and the stamps the
    // store already holds are under the old session-wide document, where no reader will
    // look. Idempotent and best-effort, so a failure here leaves provenance unknown for
    // old turns rather than stopping the bridge.
    await host.backfillOrigins().catch((error: unknown) => {
      logger.warn(`[origins] backfill skipped: ${(error as Error).message}`);
    });
    // No task may prepare context before legacy notices are repaired, including work
    // persisted by the previous process that bypasses all new-submission hooks.
    try {
      await host.resumeAfterNoticeRepair();
    } catch (error) {
      await host.close();
      throw error;
    }
    return host;
  }

  /**
   * Startup is fail-closed: refuse to schedule poisoned persisted work if repair fails;
   * the next start retries the idempotent repair. Admission repairs remain best-effort.
   */
  async resumeAfterNoticeRepair(): Promise<void> {
    const work = await this.harness.inspect(this.context);
    if (work.scheduling !== "paused") throw new Error("Notice recovery requires a paused harness");
    const conversations = new Set([
      ...work.tasks.map(({ record }) => record.conversationId),
      ...work.submissions.map((submission) => submission.conversationId),
    ]);
    // Fail startup rather than run known-poisoned persisted work. A later startup can
    // retry the idempotent repair; idle conversations are handled at admission time.
    for (const conversationId of conversations) await this.repairFailureNoticesIn(conversationId);
    this.harness.resume();
  }

  /** Current bindings, for `/sessions` and `/resume`. */
  /** The address a conversation id is bound to, if it is bound. */
  async addressOf(conversationId: number): Promise<string | undefined> {
    const { byChatKey } = await this.bindings();
    for (const [address, binding] of Object.entries(byChatKey)) {
      if (binding.conversationId === conversationId) return address;
    }
    return undefined;
  }

  /** The name a conversation is shown by, when one has been set (`/name`). */
  async labelOf(conversationId: number): Promise<string | undefined> {
    const { byChatKey } = await this.bindings();
    for (const binding of Object.values(byChatKey)) {
      if (binding.conversationId === conversationId && binding.name !== undefined) return binding.name;
    }
    return undefined;
  }

  async bindings(): Promise<BindingsValue> {
    return (await this.harness.snapshot(BindingsDoc, this.context)) ?? { byChatKey: {} };
  }

  /**
   * Conversations ordered by last use, newest first, optionally paged.
   *
   * Sorting is here rather than in an adapter because "recently used" is a fact
   * about the store: the binding carries `updatedAt` (written on every
   * submission) and falls back to `createdAt` for threads that predate it.
   */
  async recentConversations(
    options: { limit?: number; offset?: number } = {},
  ): Promise<(ConversationBinding & { chatKey: string; surface: string })[]> {
    const entries = await this.orderedConversations();
    const offset = Math.max(0, options.offset ?? 0);
    const limit = options.limit === undefined ? entries.length : Math.max(0, options.limit);
    return entries.slice(offset, offset + limit);
  }

  async recentConversationPage(options: ConversationPageOptions) {
    const entries = await this.orderedConversations();
    const surfaces = [...new Set(entries.map((row) => row.surface))].sort();
    const wanted = options.surfaces;
    const matching = wanted === undefined ? entries : entries.filter((row) => wanted.includes(row.surface));
    const total = matching.length;
    const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(100, Math.floor(options.limit))) : 30;
    const requested = Number.isFinite(options.offset) ? Math.max(0, Math.floor(options.offset)) : 0;
    const offset = Math.min(requested, Math.max(0, Math.ceil(total / limit) - 1) * limit);
    return { items: matching.slice(offset, offset + limit), surfaces, total, offset, limit };
  }

  private async orderedConversations() {
    const all = await this.bindings();
    // The surface comes from the key, not from the origin stamps: a key is one field a
    // conversation has from the moment it exists, while the stamps are per message and
    // cover only the turns this deployment recorded. See `surfaceOfKey`.
    const entries = Object.entries(all.byChatKey).map(([chatKey, binding]) => ({
      ...binding,
      chatKey,
      surface: surfaceOfKey(chatKey),
    }));
    entries.sort(
      (a, b) =>
        (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt) || b.createdAt - a.createdAt,
    );
    return entries;
  }

  /**
   * Remember the opening words of a conversation, if it has none yet.
   *
   * Written once, from the first message with text in it. Cheap (one commit) and
   * it is what the list shows until a title exists.
   */
  async setPreview(conversationId: number, text: string): Promise<void> {
    const preview = firstWords(text, PREVIEW_WORDS);
    if (!preview) return;
    const existing = await this.harness.snapshot(BindingsDoc, this.context);
    const key = Object.entries(existing?.byChatKey ?? {}).find(
      ([, binding]) => binding.conversationId === conversationId,
    )?.[0];
    if (!key) return;
    if (existing?.byChatKey[key]?.preview) return;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(BindingsDoc);
      const current = doc.byChatKey[key];
      if (!current || current.preview) return;
      doc.byChatKey[key] = { ...current, preview };
    }, this.context);
  }

  /**
   * Record that a conversation was used just now.
   *
   * Called on every submission, from either surface. One small commit per
   * message, which is the price of a recent-conversations list that means
   * something; without it the list can only be ordered by when each thread was
   * created, which is not the same thing at all.
   */
  async touch(conversationId: number): Promise<void> {
    const existing = await this.harness.snapshot(BindingsDoc, this.context);
    const key = Object.entries(existing?.byChatKey ?? {}).find(
      ([, binding]) => binding.conversationId === conversationId,
    )?.[0];
    if (!key) return; // a conversation nobody has named (a validation thread)
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(BindingsDoc);
      const current = doc.byChatKey[key];
      if (!current) return;
      doc.byChatKey[key] = { ...current, updatedAt: Date.now() };
    }, this.context);
  }

  /**
   * Remember files the filesystem showed changing during a turn.
   *
   * Kept on the binding, which is the only per-conversation index this store
   * has. Silently does nothing for a conversation with no binding — a validation
   * thread has no drawer to show them in.
   */
  async recordObservedFiles(conversationId: number, files: readonly ObservedFile[]): Promise<void> {
    if (files.length === 0) return;
    const existing = await this.harness.snapshot(BindingsDoc, this.context);
    const key = Object.entries(existing?.byChatKey ?? {}).find(
      ([, binding]) => binding.conversationId === conversationId,
    )?.[0];
    if (!key) return;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(BindingsDoc);
      const current = doc.byChatKey[key];
      if (!current) return;
      doc.byChatKey[key] = { ...current, files: mergeObserved(current.files, files) };
    }, this.context);
  }

  /**
   * Remember which revision of each artifact a turn produced.
   *
   * Best-effort like the rest of the artifact bookkeeping: a conversation with no
   * binding (a validation thread) has no drawer to show them in, and a failed pin
   * costs a "view as it was" link, not an answer.
   */
  async recordRevisions(conversationId: number, revisions: readonly ArtifactRevision[]): Promise<void> {
    if (revisions.length === 0) return;
    const existing = await this.harness.snapshot(BindingsDoc, this.context);
    const key = Object.entries(existing?.byChatKey ?? {}).find(
      ([, binding]) => binding.conversationId === conversationId,
    )?.[0];
    if (!key) return;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(BindingsDoc);
      const current = doc.byChatKey[key];
      if (!current) return;
      doc.byChatKey[key] = { ...current, revisions: mergeRevisions(current.revisions, revisions) };
    }, this.context);
  }

  /** Revisions this conversation pinned for its artifacts, newest first. */
  async revisions(conversationId: number): Promise<readonly ArtifactRevision[]> {
    const all = await this.bindings();
    const binding = Object.values(all.byChatKey).find(
      (candidate) => candidate.conversationId === conversationId,
    );
    return binding?.revisions ?? [];
  }

  /**
   * Commit a conversation's artifact working copy now, and return the change id.
   *
   * The end-of-turn commit (`commitTurn`, called from `inprocess.ts` once a
   * submission settles) is a backstop, not the rule: a comment anchors to lines that
   * exist in a *revision*, and during a turn the change being discussed is still in
   * the working copy. So "write it, then comment on it" — a review subagent's whole
   * loop, and what any conversation does when it produces a document and discusses
   * it — needs a commit before the anchor is written.
   *
   * Described by the turn's own submission id where there is one, so history reads
   * as it always did; `commitTurn` returns `undefined` and makes no operation when
   * the working copy is clean, so calling this too often costs a `jj st`.
   *
   * Failure is swallowed by the caller. A comment that could not be committed for is
   * still better than a reply that was lost, and a repository in a strange state is
   * a lost annotation, not a lost answer.
   */
  // ---- The artifact overlay -------------------------------------------------
  //
  // The list is derived (tool calls, plus the end-of-turn walk). These two are the
  // authored half: a path something should have found and did not, or one that does not
  // belong. Both are stored, both are read back by `artifactOverrides`, and the merge
  // itself is `applyOverrides` in `artifacts.ts` — here it is only the write and the read.

  /** This conversation's additions and removals. Never `undefined`: absent is empty. */
  async artifactOverrides(conversationId: number): Promise<ConversationOverrides> {
    return overridesOf(await this.harness.snapshot(ArtifactOverridesDoc, this.context), conversationId);
  }

  /** The derived list with this conversation's overrides applied. */
  async applyArtifactOverrides(
    conversationId: number,
    files: readonly ArtifactFile[],
  ): Promise<readonly ArtifactFile[]> {
    return applyOverrides(files, await this.artifactOverrides(conversationId), this.artifactRootsFor);
  }

  /**
   * Add or remove one path, as an agent tool call.
   *
   * The refusal happens *before* the write, so the model is told why rather than
   * discovering later that a file it named never appeared. `add` also drops a matching
   * removal — saying "add this" after "remove this" is a change of mind, not an error —
   * and `remove` drops a matching addition for the same reason.
   */
  /**
   * Why a comment cannot name this repository and file, or `undefined` when it can.
   *
   * The repository is now stored rather than derived, so it is the one thing a caller could get
   * wrong in a way that matters: a path outside the roots is a file this conversation may not
   * read, and a path that is not a repository is one nothing can be annotated in. Both are refused
   * before anything is written, with the same reasoning `additionRefusal` uses for the artifact
   * list — the roots are the allow-list, and an entry outside them is not servable.
   *
   * `file` is checked only for shape: it must be relative and must not climb out. Whether the
   * repository actually holds it is a question for the revision the comment names, and jj answers
   * that when the anchor is computed.
   */
  private artifactRefusal(repo: string, file: string): string | undefined {
    if (!path.isAbsolute(repo)) return "the repository has to be an absolute path";
    const resolved = canonicalPath(repo);
    // An empty roots list is a host with no artifacts configured — a memory host in a test, or a
    // deployment that does not version them. There is nothing to check against, and inventing a
    // refusal here would make every comment impossible on exactly the hosts that are easiest to
    // reason about. The check exists for a *served* deployment, where the roots are the allow-list.
    const roots = this.artifactRootsFor ?? [];
    if (roots.length > 0 && !roots.some((root) => resolved === root || resolved.startsWith(root + path.sep))) {
      return `the repository is outside the directories a conversation may serve (${roots.join(", ")})`;
    }
    if (path.isAbsolute(file)) return "the file has to be relative to the repository";
    const relative = path.posix.normalize(file.split(path.sep).join("/"));
    if (relative === "" || relative === ".." || relative.startsWith("../")) {
      return "the file has to be inside the repository";
    }
    // The *repository* has to exist — it is a directory, and everything downstream runs jj in it.
    // The file need not: a finding is about a revision, and the file may be gone from the working
    // copy while still being there in the change the comment names. The annotate is what decides
    // that, and it is written to report an orphaned position rather than to fail the read.
    //
    // A test host has no filesystem to consult. When there are no roots there is nothing to serve
    // from and nothing to refuse against, so the existence check is skipped with the roots check
    // above rather than failing every comment on a memory host.
    if (roots.length > 0 && !fs.existsSync(resolved)) return `no such repository: ${repo}`;
    return undefined;
  }

  async setArtifactOverride(
    conversationId: number,
    action: "add" | "remove",
    named: string,
    by: ArtifactOverride["by"] = "agent",
  ): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
    if (action === "add") {
      const refusal = additionRefusal(
        path.isAbsolute(named) ? named : path.resolve(this.cwd, named),
        conversationId,
        this.artifactRootsFor,
        this.artifactsDir,
      );
      if (refusal !== undefined) return { ok: false, error: refusal };
    } else if (!path.isAbsolute(named.trim())) {
      // A removal has to name a path too, but it need not exist: a file already renamed
      // is the case removal exists for. Resolved against the working directory by default.
      return { ok: false, error: "the path has to be absolute" };
    }
    const absolute = path.isAbsolute(named) ? named : path.resolve(this.cwd, named);
    const entry: ArtifactOverride = { path: absolute, by, at: Date.now() };
    let outcome: { ok: true; path: string } | { ok: false; error: string } = { ok: true, path: absolute };
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(ArtifactOverridesDoc);
      const key = String(conversationId);
      const current = doc.byConversation[key] ?? { add: [], remove: [] };
      const without = (list: readonly ArtifactOverride[]): ArtifactOverride[] =>
        list.filter((existing) => existing.path !== absolute);
      if (action === "add") {
        if (without(current.add).length >= MAX_ADDED) {
          outcome = { ok: false, error: `this conversation has already added ${MAX_ADDED} files` };
          return;
        }
        doc.byConversation[key] = { add: [...without(current.add), entry], remove: without(current.remove) };
      } else {
        if (without(current.remove).length >= MAX_REMOVED) {
          outcome = { ok: false, error: `this conversation has already removed ${MAX_REMOVED} files` };
          return;
        }
        doc.byConversation[key] = { add: without(current.add), remove: [...without(current.remove), entry] };
      }
    }, this.context);
    return outcome;
  }

  /** Add or remove one path on a person's behalf, from a surface rather than a tool. */
  async setArtifactOverrideAsUser(
    conversationId: number,
    action: "add" | "remove",
    named: string,
  ): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
    return this.setArtifactOverride(conversationId, action, named, "user");
  }

  async commitArtifacts(conversationId: number, submissionId?: number | string): Promise<string | undefined> {
    const dir = this.artifactRepoFor?.(conversationId);
    if (dir === undefined) return undefined;
    await initArtifactRepo(dir);
    return commitTurn(dir, submissionId ?? `reply-${conversationId}-${Date.now()}`);
  }

  /** Every comment recorded against a conversation, oldest first. */
  async comments(conversationId: number): Promise<readonly StoredComment[]> {
    const value = await this.harness.snapshot(CommentsDoc, this.context);
    return commentsOf(value ?? undefined, conversationId);
  }

  /** Record one comment. Returns false only when the write itself failed. */
  async addComment(
    conversationId: number,
    comment: StoredComment,
    /**
     * What to take the comment on, when the caller has a file and a line rather than
     * anchors, and the conversation that wrote it when that is not the owner.
     *
     * The two arrive together because both are facts only the caller knows: a reviewer
     * names a line it read and a conversation it writes from, and neither is derivable
     * from the stored comment. `selection` leaves the anchors to the annotation, which is
     * the rule: a caller that supplied its own line numbers could pin a comment to a line
     * that had already moved.
     */
    wroteFrom?: number,
    selection?: { line: number; endLine?: number },
    /**
     * The change this comment is about, when the caller knows it.
     *
     * Passed through to the annotation, which is the only place that can stamp `atRevision`. A
     * review of an older change in a stack must stamp *that* change; deriving it from `@` names
     * the tip and makes the comment look unanswered for ever.
     */
    revision?: string,
  ): Promise<boolean> {
    const writer = wroteFrom ?? conversationId;
    let anchors = comment.anchors;
    let quote = comment.quote;
    if (selection !== undefined) {
      const resolved = await this.seamForComments?.addComment(conversationId, {
        repo: comment.repo,
        file: comment.file,
        selection: { line: selection.line, ...(selection.endLine === undefined ? {} : { endLine: selection.endLine }) },
        text: comment.text,
        author: comment.author,
        // The change the comment is *about*. Passed through rather than derived, because a
        // review of an older change in a stack must stamp that change, not the tip.
        ...(revision === undefined ? {} : { revision }),
      });
      if (resolved !== undefined && "error" in resolved) throw new Error(resolved.error);
      if (resolved !== undefined) {
        anchors = resolved.comment.anchors as never;
        quote = resolved.comment.quote;
      }
      // No host attached (a test, or a bridge whose adapters have not started): store the
      // comment unanchored rather than losing it. A reader sees it as a whole-file note,
      // which is the honest reading of "nobody annotated this".
    }
    // The seam's view carries a `state` (visible, orphaned, …) that the *document* does
    // not store: state is derived from the anchors every time it is read, so copying it
    // would be a second, staler answer to the same question.
    const { state: _derived, positions: _positions, successor: _successor, ...record } =
      comment as StoredComment & { state?: unknown; positions?: unknown; successor?: unknown };
    const stored: StoredComment = {
      ...record,
      anchors,
      ...(quote === undefined ? {} : { quote }),
      subscribers: comment.subscribers ?? [String(writer)],
    };
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(CommentsDoc);
      const key = String(conversationId);
      const current = doc.byConversation[key]?.comments ?? [];
      doc.byConversation[key] = { comments: addCommentTo(current, stored) };
    }, this.context);
    return true;
  }

  /**
   * Open a review comment on a file and line, anchored from the repository's annotation.
   *
   * The anchors are computed here, never supplied by the caller: a tool that passed its
   * own line numbers could leave a comment on a line that had already moved, and the
   * pane would report it as a false positive for ever. `line` is what the writer read;
   * `addComment` (the seam) is what turns it into anchors against the current revision.
   *
   * Stored as a draft: a review's findings are sent as one batch by `submitCommentDrafts`,
   * so the conversation being reviewed is told once.
   */
  async addDraftComment(
    ownerConversationId: number,
    input: {
      file: string;
      line: number;
      endLine?: number;
      text: string;
      author: string;
      revision?: string;
      /**
       * The repository the file is in, absolute. **Required for new comments.**
       *
       * The caller knows it — a reviewer is told the repo in its brief, and the agent asking for a
       * review wrote the file itself — so it is stated rather than rediscovered on every read.
       * See `StoredComment.repo` for what recovering it cost.
       */
      repo?: string;
    },
    wroteFrom: number,
  ): Promise<{ id: string } | { error: string }> {
    const end = input.endLine ?? input.line;
    if (!Number.isFinite(input.line) || input.line < 1) return { error: "line must be 1 or more" };
    if (end < input.line) return { error: "endLine is before line" };
    const text = input.text.trim();
    if (text === "") return { error: "a comment needs text" };
    // **A comment names its repository.** Refused rather than inferred: inference means trying
    // every repository in turn on every read, which is the cost this field exists to remove. A
    // caller that does not know the repository does not know what it is commenting on.
    const repo = input.repo?.trim();
    if (repo === undefined || repo === "") {
      return {
        error:
          "a comment needs the repository its file is in (--repo): without one the file cannot " +
          "be placed without searching every repository on every read",
      };
    }
    const refusal = this.artifactRefusal(repo, input.file);
    if (refusal !== undefined) return { error: refusal };
    // Stored relative to the repository, POSIX separators — the form `jj file annotate` takes
    // from the repository root, so a reader never has to try the several readings a
    // root-relative key admits.
    const relative = path.posix.normalize(input.file.split(path.sep).join("/"));
    // The same finding twice is a mistake, and a silent one: a reviewer whose first attempt
    // confused it about whether its drafts were published wrote five copies of one note, and the
    // person reading them has no way to tell which to answer. Same file, same line, same words is
    // the same finding — refuse it and name the one that already exists.
    const duplicate = (await this.comments(ownerConversationId)).find(
      (comment) =>
        // `relative`, not `input.file`. The comment is *stored* under the normalised key, so
        // comparing the raw string never matches `./src/foo.ts` — the duplicate goes unnoticed and
        // the same finding is written twice.
        comment.file === relative &&
        comment.text.trim() === text &&
        (comment.anchors[0]?.originalLine ?? null) === input.line,
    );
    if (duplicate !== undefined) {
      return {
        error: `this finding is already on that line as ${shortId(duplicate.id)} — reply in that thread instead of opening another`,
      };
    }
    // The seam's own writer computes the anchors from the repository's annotation — the
    // one thing this must not do itself — and it lands in the owner's document, which is
    // where the pane and the author's `read`/`reply` already look.
    // **The seam is the only writer.** It computes the anchors from the repository's annotation
    // and stores the comment; this method must not store a second copy. That is what the
    // duplicate was: the seam wrote the anchored comment, then this wrote the unanchored one it
    // had built on top, and every finding existed twice — one copy of each kind, and the pane
    // showed both.
    const written = await this.seamForComments?.addComment(ownerConversationId, {
      repo,
      file: relative,
      selection: { line: input.line, ...(input.endLine === undefined ? {} : { endLine: input.endLine }) },
      text,
      author: input.author,
      ...(input.revision === undefined ? {} : { revision: input.revision }),
    });
    if (written === undefined) {
      // No seam: a test host, or a bridge whose adapters have not started. Stored unanchored
      // rather than lost — a whole-file note is the honest reading of "nobody annotated this".
      const stored = await this.addComment(
        ownerConversationId,
        { id: newCommentId(), repo, file: relative, anchors: [], text, at: Date.now(), author: input.author },
        wroteFrom,
      );
      if (!stored) return { error: "could not store the comment" };
    } else if ("error" in written) {
      return { error: written.error };
    }

    // The seam's copy, when it wrote one. The caller's `id` is only used by callers that need to
    // name the comment they made; the seam's own id is the record's.
    const id = written !== undefined && !("error" in written) ? written.comment.id : "draft";
    // Mark it a draft: the batch is what makes it visible, and what tells the other subscribers
    // once rather than per finding.
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(CommentsDoc);
      const key = String(ownerConversationId);
      const current = doc.byConversation[key]?.comments ?? [];
      // The comment the seam just wrote is the newest one for this author and file; the draft
      // flag and the writer's subscription are this method's to set, because they are about
      // delivery rather than about anchoring.
      // Normalised, for the reason the duplicate check above gives — and this one is worse when
      // it misses: the draft flag is what `submit` looks for, so a comment stored under the
      // normalised key and looked for under the raw one is a "draft" that can never be published,
      // with no error anywhere.
      const target = current.filter((c) => c.file === relative && c.author === input.author).at(-1);
      if (target === undefined) return;
      doc.byConversation[key] = {
        comments: current.map((comment) =>
          comment.id === target.id
            ? { ...comment, draft: true, subscribers: comment.subscribers?.includes(String(wroteFrom))
                ? comment.subscribers
                : [...(comment.subscribers ?? []), String(wroteFrom)] }
            : comment,
        ),
      };
    }, this.context);
    return { id };
  }

  /**
   * Send a reviewer's drafts, and tell every subscriber that they exist.
   *
   * One notification per batch, carrying an *index* rather than the findings themselves:
   * ten findings are one interruption, and the conversation being reviewed decides which
   * thread to read first from the index. Delivery is `deliverTo`, so the writer's own
   * conversation is never told about its own words.
   */
  async submitCommentDrafts(
    ownerConversationId: number,
    draftIds: readonly string[],
    wroteFrom: number,
  ): Promise<{ sent: number; notified: number[] } | { error: string }> {
    const existing = await this.comments(ownerConversationId);
    const ids = new Set(draftIds);
    const sending = existing.filter((comment) => comment.draft === true && ids.has(comment.id));
    if (sending.length === 0) return { sent: 0, notified: [] };

    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(CommentsDoc);
      const key = String(ownerConversationId);
      const current = doc.byConversation[key]?.comments ?? [];
      doc.byConversation[key] = {
        comments: current.map((comment) => {
          if (!ids.has(comment.id) || comment.draft !== true) return comment;
          const { draft: _sent, ...rest } = comment;
          return rest;
        }),
      };
    }, this.context);

    // The notice is an *index*, not the findings: ten findings are one interruption, and the
    // conversation being reviewed decides which thread to read first from the index.
    // The index carries each comment's *short id* as well as its address. Without it the
    // notification is a list of findings with no way to answer one: a reader that wants to reply
    // in a thread has to go and find the ids first, and the reviewer in the first live trial
    // said exactly that — "the interface doesn't expose comment ids to me".
    const index = sending
      .map((comment) => {
        const where = `${comment.file}${comment.anchors.length > 0 ? `:${comment.anchors[0]!.originalLine}` : ""}`;
        return `- \`${where}\` [${shortId(comment.id)}] — ${comment.text.split("\n")[0]!.slice(0, 120)}`;
      })
      .join("\n");
    const body =
      `${sending.length} review comment${sending.length === 1 ? "" : "s"} on this change. ` +
      `Reply in a thread with \`code-review reply-comment --comment <the id in brackets>\`.\n\n${index}`;
    // **One notification per batch, not per comment.** The recipient set is the union over the
    // threads, and each recipient is told once — the first version called the per-comment
    // delivery helper in a loop, so a parent with three findings got the same index three times
    // and answered the same threads twice.
    const recipients = new Set<number>();
    for (const comment of sending) {
      for (const id of deliverTo(comment, ownerConversationId, { conversationId: wroteFrom })) {
        recipients.add(id);
      }
    }
    for (const recipient of recipients) {
      await this.notify(recipient, body, {
        // One batch is one notification: the id is the batch's, so a retry of the same publish
        // cannot become a second message.
        requestId: `review-batch:${ownerConversationId}:${sending[0]!.id}:${sending.length}`,
      }).catch(() => undefined);
    }
    return { sent: sending.length, notified: [...recipients] };
  }

  /** The short ids of a conversation's unsent drafts, for "send them all". */
  async draftCommentIds(ownerConversationId: number, wroteFrom: number): Promise<string[]> {
    const existing = await this.comments(ownerConversationId);
    return existing
      .filter((comment) => comment.draft === true && comment.subscribers?.includes(String(wroteFrom)))
      .map((comment) => comment.id);
  }

  /**
   * Drop a conversation from a thread's subscribers.
   *
   * Separate from resolving because a reviewer may be done with a thread without the
   * comment being resolved for everybody — and because "resolved" is the person's
   * statement in the pane, while a subscription ending is a delivery decision.
   */
  async unsubscribeFromComment(
    ownerConversationId: number,
    shortId: string,
    conversationId: number,
  ): Promise<boolean> {
    const existing = await this.comments(ownerConversationId);
    const found = findByShortId(existing, shortId);
    if (found === undefined || "ambiguous" in found) return false;
    let changed = false;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(CommentsDoc);
      const key = String(ownerConversationId);
      const current = doc.byConversation[key]?.comments ?? [];
      const next = unsubscribe(current, found.id, conversationId);
      changed = next !== current;
      if (!changed) return;
      doc.byConversation[key] = { comments: next };
    }, this.context);
    return changed;
  }

  /** Add a conversation to a thread's subscribers, so the thread's replies reach it. */
  async subscribeToComment(
    ownerConversationId: number,
    shortId: string,
    conversationId: number,
  ): Promise<boolean> {
    const existing = await this.comments(ownerConversationId);
    const found = findByShortId(existing, shortId);
    if (found === undefined || "ambiguous" in found) return false;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(CommentsDoc);
      const key = String(ownerConversationId);
      const current = doc.byConversation[key]?.comments ?? [];
      doc.byConversation[key] = { comments: subscribe(current, found.id, conversationId) };
    }, this.context);
    return true;
  }

  /**
   * Resolve, or reopen, one comment — by full id or by the short id a reviewer was sent.
   *
   * The prefix is resolved here, once, the way `addCommentReply` resolves it: the ids in a
   * notification are eight characters, so a model or CLI that closes a thread from the message it
   * was handed passes a prefix. Resolving it in the caller instead is how a short id came to match
   * nothing and be reported as "already resolved" while the thread stayed open.
   *
   * An id that names nothing, or two threads, is refused rather than guessed: the answer says so,
   * and the document is untouched. `changed: false` therefore means what it says — *this* comment,
   * the one the answer names, was already in the requested state. Every success carries that full
   * id: a no-op that names no target is indistinguishable from an id that matched nothing, which
   * is the reading that closed nothing and called it done.
   */
  async setCommentResolved(
    conversationId: number,
    shortId: string,
    resolved: boolean,
  ): Promise<{ changed: boolean; id: string } | { error: string }> {
    const existing = await this.comments(conversationId);
    const found = findByShortId(existing, shortId);
    if (found === undefined) return { error: `no comment with id ${shortId}` };
    if ("ambiguous" in found) return { error: `more than one comment starts with ${shortId}` };
    let changed = false;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(CommentsDoc);
      const key = String(conversationId);
      const current = doc.byConversation[key]?.comments ?? [];
      const next = setResolved(current, found.id, resolved);
      if (!next.changed) return;
      changed = true;
      doc.byConversation[key] = { comments: next.comments };
    }, this.context);
    return { changed, id: found.id };
  }

  /**
   * Append an agent's reply to a comment's thread.
   *
   * Returns the id it wrote to, or a reason it could not — a model calling a tool
   * gets a result either way, and "no comment with that id" is a better answer
   * than silently doing nothing.
   */
  async addCommentReply(
    ownerConversationId: number,
    shortId: string,
    text: string,
    /**
     * Who is writing. Required: the pane shows it, and a default would make the asking
     * agent and the reviewer indistinguishable in a thread they both write to.
     */
    author: string,
    /** The conversation doing the writing. Different from the owner in a review. */
    wroteFrom?: number,
  ): Promise<{ id: string; notified: number[] } | { error: string }> {
    const trimmed = text.trim();
    if (trimmed === "") return { error: "a reply needs text" };
    if (author.trim() === "") return { error: "a reply needs an author" };
    const existing = await this.comments(ownerConversationId);
    const found = findByShortId(existing, shortId);
    if (found === undefined) return { error: `no comment with id ${shortId}` };
    if ("ambiguous" in found) return { error: `more than one comment starts with ${shortId}` };

    const reply: StoredReply = { text: trimmed, at: Date.now(), author };
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(CommentsDoc);
      const key = String(ownerConversationId);
      const current = doc.byConversation[key]?.comments ?? [];
      const next = appendReply(current, found.id, reply);
      if (!next.changed) return;
      doc.byConversation[key] = { comments: next.comments };
    }, this.context);
    // Who hears about it. The *writer's* conversation is passed in by the caller, which
    // is the only place that knows it: a reply from the reviewer must not come back to
    // the reviewer, and one from the asking agent must not come back to the asking agent.
    // How loud to be. A thread that has been going back and forth is the one place where
    // notifying is wrong: two agents answering each other generate each other, and without a
    // cap that is unbounded. The reply is always *stored* — the pane shows it, and the record is
    // the record — but delivery slows and then stops.
    const after = (await this.comments(ownerConversationId)).find((c) => c.id === found.id) ?? found;
    // Two questions, and the second is the honest one. `threadPressure` bounds the length; the
    // fingerprint answers "has anything actually happened", which a long thread of interesting
    // writing can fail while never moving the code.
    const moved = await this.fingerprintMoved(ownerConversationId, after);
    const replies = after.replies?.length ?? 0;
    // A stall is the change not moving while the thread keeps talking. It is checked before the
    // length cap because it is the better question: a live trial had fourteen replies of genuine
    // investigation and no edit at all, which a length cap would either have cut short or never
    // reached.
    const pressure: ThreadPressure =
      moved === false && replies >= STALL_REPLIES ? "stalled" : threadPressure(after);
    const writer = wroteFrom ?? ownerConversationId;
    const thread = `\`${found.file}\` thread ${found.id.slice(0, 8)}`;

    if (pressure === "stalled" && replies >= STALL_REPLIES + 2) {
      // Six replies with the code untouched: stop, and say why once.
      if (replies === STALL_REPLIES + 2) {
        await this.notify(
          writer,
          `${thread}: ${replies} replies and the change has not moved. Notifications on this ` +
            "thread stop here — a person needs to step in, or the thread should be resolved.",
          { requestId: `comment-stall:${found.id}` },
        ).catch(() => undefined);
      }
      return { id: found.id, notified: [] };
    }

    if (pressure === "stalled") {
      const notice =
        `${thread}: ${author} replied. The change has not moved in ${replies} replies, so this ` +
        "thread is going in circles — make the edit, resolve it, or ask a person. Notifications " +
        "stop after six.";
      const notified = await this.deliverCommentNotice(ownerConversationId, after, writer, notice);
      return { id: found.id, notified };
    }

    if (pressure === "blocked") {
      // Silent, except once: whoever is reading needs to know the thread has gone quiet on
      // purpose rather than because everyone agreed.
      if (after.replies?.length === MAX_EXCHANGES * 2) {
        await this.notify(
          writer,
          `${thread} has had ${MAX_EXCHANGES} exchanges and will not notify anyone again. ` +
            "Resolve it, or ask a person to step in — an automated reply will no longer reach the other side.",
          { requestId: `comment-cap:${found.id}` },
        ).catch(() => undefined);
      }
      return { id: found.id, notified: [] };
    }

    const notice =
      pressure === "approaching"
        ? `${thread}: ${author} replied. This thread is approaching the automated-reply limit ` +
          `(${MAX_EXCHANGES} exchanges) — resolve any outstanding points now, because after that ` +
          "replies stop being delivered and a person has to step in."
        : `A reply on ${thread} by ${author}.`;

    const notified = await this.deliverCommentNotice(ownerConversationId, after, writer, notice);
    return { id: found.id, notified };
  }


  /**
   * One comment, by the short id a model was sent.
   *
   * The prefix is resolved host-side and an ambiguous one is refused, exactly as
   * `addCommentReply` does — a tool that guessed between two threads would answer about
   * the wrong one, and the model has no way of telling.
   */
  async commentFor(
    conversationId: number,
    shortId: string,
  ): Promise<StoredComment | { error: string }> {
    const existing = await this.comments(conversationId);
    const found = findByShortId(existing, shortId);
    if (found === undefined) return { error: `no comment with id ${shortId}` };
    if ("ambiguous" in found) return { error: `more than one comment starts with ${shortId}` };
    return found;
  }

  /**
   * The rectangle a comment names, for `view_image`.
   *
   * Reached through the *comment* rather than through coordinates a model supplies:
   * the rectangle someone drew is the one fact here that cannot be re-derived, so the
   * tool reads it from the record instead of trusting a request.
   */
  async imageRegionOf(
    conversationId: number,
    shortId: string,
  ): Promise<{ file: string; x: number; y: number; width: number; height: number; imageWidth: number; imageHeight: number } | undefined> {
    const found = await this.commentFor(conversationId, shortId);
    if ("error" in found) return undefined;
    const region = found.region;
    if (region === undefined) return undefined;
    return { file: found.file, ...region };
  }

  /**
   * The directories an artifact key may name, in the order the session host tries them.
   *
   * A key is a path under a *root* — `PI_CWD` plus the agent config dir, by the same
   * rule the viewer uses — and this is the host's copy of that list. Duplicated rather
   * than passed in because the host is built before the session host, and a crop that
   * disagreed with the viewer about where a key points would be a picture of the wrong
   * file.
   */
  private artifactRoots(): string[] {
    const roots = [this.cwd];
    try {
      roots.push(getAgentDir());
    } catch {
      // No agent dir in this deployment: one root is enough.
    }
    return [...new Set(roots)];
  }

  /**
   * Whether a path is under a directory a conversation does not write.
   *
   * The same list the end-of-turn walk skips, for the same reason: a key that resolves
   * under the deploy tree or the database's directory names a file the bridge owns, and
   * naming one is how a deploy's churn became somebody's artifacts.
   */
  private isBridgeChurn(filePath: string): boolean {
    const resolved = path.resolve(this.cwd, filePath);
    return (this.skipRoots ?? []).some((skip) => {
      const base = path.resolve(skip);
      return resolved === base || resolved.startsWith(base + path.sep);
    });
  }

  /**
   * That rectangle, cut out of the artifact.
   *
   * The file is resolved against this conversation's own artifact *set*, not against
   * the path in the comment: a comment names a key, and the key is only meaningful
   * because it appears in the list the conversation derived. Reading by path would let
   * a stale comment point at anything.
   */
  async cropArtifactRegion(
    conversationId: number,
    file: string,
    region: { x: number; y: number; width: number; height: number },
  ): Promise<{ data: string; mimeType: string; width: number; height: number } | undefined> {
    const dir = this.artifactRepoFor?.(conversationId);
    if (dir === undefined) return undefined;
    // The roots the session host resolves artifact keys against, longest first — the
    // same list, so a key that opens in the viewer opens here.
    const bases = [...this.artifactRoots()].sort((a, b) => b.length - a.length);
    const candidates = [path.dirname(dir), dir, ...bases].map((base) => path.join(base, file));
    for (const candidate of candidates) {
      if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) continue;
      const type = imageTypeOf(candidate);
      if (type === undefined) return undefined;
      const cropped = cropRegion(
        fs.readFileSync(candidate),
        type,
        { ...region, imageWidth: 0, imageHeight: 0 },
      );
      if (cropped === undefined) return undefined;
      return {
        data: cropped.bytes.toString("base64"),
        mimeType: cropped.mimeType,
        width: cropped.width,
        height: cropped.height,
      };
    }
    return undefined;
  }

  /** Note a submission a comment started, so its answer can be joined later. */
  async appendCommentSubmission(conversationId: number, id: string, submissionId: number): Promise<void> {
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(CommentsDoc);
      const key = String(conversationId);
      const current = doc.byConversation[key]?.comments ?? [];
      doc.byConversation[key] = { comments: appendSubmission(current, id, submissionId) };
    }, this.context);
  }

  /** Files the filesystem saw change in this conversation, newest first. */
  async observedFiles(conversationId: number): Promise<readonly ObservedFile[]> {
    const all = await this.bindings();
    const binding = Object.values(all.byChatKey).find(
      (candidate) => candidate.conversationId === conversationId,
    );
    return binding?.files ?? [];
  }

  /** The binding for a Chat conversation key, if it has one. */
  async bindingFor(chatKey: string): Promise<ConversationBinding | undefined> {
    return (await this.bindings()).byChatKey[chatKey];
  }

  /**
   * The conversation a Chat key talks to, created on first use.
   *
   * `agent` is applied only when the conversation is created — later changes go
   * through `conversation.configure()`, which is what `/model` will use. The
   * binding and the conversation are written in one commit, so a crash cannot
   * leave a conversation no thread points at (or a binding pointing nowhere).
   */
  async conversationFor(chatKey: string, agent: CreateAgent): Promise<BoundConversation> {
    const existing = await this.bindingFor(chatKey);
    if (existing) {
      const conversation = await this.harness.conversation(
        existing.conversationId as ConversationId,
        this.context,
      );
      if (conversation) return { conversation, binding: existing };
      // Binding points at a conversation that is gone (only possible if storage
      // was replaced under us). Fall through and re-create rather than wedging.
      logger.error(`[harness] stale binding for ${chatKey} → ${existing.conversationId}`);
    }

    // Two Chat messages can arrive for the same thread concurrently; recover
    // the same creation rather than racing two conversations into existence.
    const inFlight = this.pending.get(chatKey);
    if (inFlight) return inFlight;

    const created = this.create(chatKey, agent).finally(() => this.pending.delete(chatKey));
    this.pending.set(chatKey, created);
    return created;
  }

  private async create(
    chatKey: string,
    agent: CreateAgent,
  ): Promise<BoundConversation> {
    const cwd = agent.cwd ?? this.cwd;
    // pi-durable defaults to off; all bridge creators use the deployment default instead.
    const thinkingLevel = this.resolveThinkingLevel(agent.model, agent.thinkingLevel);
    const binding = await this.harness.commit(async (tx) => {
      const record = await tx.createConversation({ ownership: { kind: "ownerless" } });
      // configure() in the same commit: the conversation has its agent from the
      // moment it exists, so the first request never runs with defaults.
      await configure(tx, record.id, {
        ...agent,
        thinkingLevel,
        tools: agent.tools === undefined ? undefined : toolNames(agent.tools),
        cwd,
      });
      const doc = await tx.doc(BindingsDoc);
      const value: ConversationBinding = {
        conversationId: record.id as number,
        model: modelKey(agent.model),
        thinking: thinkingLevel,
        createdAt: Date.now(),
      };
      doc.byChatKey[chatKey] = value;
      return value;
    }, this.context);

    const conversation = await this.harness.conversation(
      binding.conversationId as ConversationId,
      this.context,
    );
    if (!conversation) throw new Error(`conversation ${binding.conversationId} vanished`);
    logger.info(`[harness] ${chatKey} → conversation ${binding.conversationId} (${binding.model})`);
    return { conversation, binding };
  }

  /** Resolve once in the host, using pi's clamp when the model is known. */
  private resolveThinkingLevel(model: ModelRef | undefined, requested?: ThinkingLevelName): ThinkingLevelName {
    const level = requested ?? effectiveThinkingLevel(this.defaultThinkingLevel?.());
    const found = model && this.modelRuntime.getModel(model.provider, model.modelId);
    return found === undefined ? level : clampThinkingLevel(found, level);
  }

  // --- Host-side operations the seam exposes --------------------------------
  //
  // These live here, next to the storage, rather than in the seam's in-process
  // adapter: each is a commit or a model-runtime query, and splitting the
  // transaction (agent change here, binding there) is exactly the bug the
  // single-commit ops below exist to prevent.

  /** Models a picker may offer, with the thinking levels each supports. */
  async listModels(): Promise<ModelInfo[]> {
    const available = await this.modelRuntime.getAllAvailable();
    return available
      .filter(
        (model) =>
          model.type === undefined ||
          model.type === "chat" ||
          (model as { output?: string[] }).output?.includes("text"),
      )
      .map((model) => {
        const levels = thinkingLevelsOf(this.modelRuntime, model.provider, model.id);
        return {
          provider: model.provider,
          id: model.id,
          label: model.name ?? model.id,
          ...(levels === undefined ? {} : { thinkingLevels: levels }),
        };
      });
  }

  /** What a status card needs about one conversation. */
  async conversationState(conversationId: number): Promise<ConversationState | undefined> {
    const conversation = await this.harness.conversation(
      conversationId as ConversationId,
      this.context,
    );
    if (!conversation) return undefined;

    const agent = await conversation.agent(this.context);
    const usageState = await this.harness.snapshot(UsageDoc, conversation.id, this.context);
    const { entries } = await conversation.context(this.context);

    const model = agent.model;
    if (!model) return undefined;
    const usage = totalUsage(usageState);
    return {
      conversationId,
      model: modelKey(model),
      provider: model.provider,
      modelId: model.modelId,
      ...(agent.thinkingLevel ? { thinkingLevel: String(agent.thinkingLevel) } : {}),
      supportedLevels: thinkingLevelsOf(this.modelRuntime, model.provider, model.modelId),
      ...(usage === undefined ? {} : { usage }),
      entries: entries.length,
    };
  }

  /** Change the agent and all its bindings atomically; an omitted level keeps the stored choice. */
  async setModel(
    chatKey: string,
    change: { provider: string; modelId: string; thinkingLevel?: string },
  ): Promise<{ model: string; thinkingLevel?: string }> {
    return this.harness.commit(async (tx) => {
      const doc = await tx.doc(BindingsDoc);
      const binding = doc.byChatKey[chatKey];
      if (!binding) throw new Error(`no conversation for ${chatKey}`);
      const id = binding.conversationId as ConversationId;
      const stored = await tx.doc(AgentDoc, id);
      const thinkingLevel = this.resolveThinkingLevel(
        change,
        asThinkingLevel(change.thinkingLevel) ?? stored.thinkingLevel,
      );
      const model = modelKey(change);
      await configure(tx, id, {
        model: { provider: change.provider, modelId: change.modelId },
        thinkingLevel,
      });
      for (const current of Object.values(doc.byChatKey)) {
        if (current.conversationId !== binding.conversationId) continue;
        current.model = model;
        current.thinking = thinkingLevel;
      }
      return { model, thinkingLevel };
    }, this.context);
  }

  /** Start a name on a fresh conversation, leaving the old transcript alone. */
  async createNamed(
    chatKey: string,
    agent: CreateAgent,
  ): Promise<ConversationBinding> {
    const bound = await this.create(chatKey, agent);
    return bound.binding;
  }

  /**
   * Point a name at an existing conversation.
   *
   * The previous label is kept (it described the thread, not the transcript);
   * model and thinking level come from the target's own agent, so a card and
   * `/status` describe what will actually run.
   */
  async bind(chatKey: string, conversationId: number): Promise<ConversationBinding | undefined> {
    const conversation = await this.harness.conversation(
      conversationId as ConversationId,
      this.context,
    );
    if (!conversation) return undefined;

    return this.harness.commit(async (tx) => {
      const id = conversationId as ConversationId;
      const stored = await tx.doc(AgentDoc, id);
      const target = stored.model;
      if (target === undefined) return undefined;
      const level = this.resolveThinkingLevel(target, stored.thinkingLevel);
      const doc = await tx.doc(BindingsDoc);
      // A legacy conversation needs the default stored, not just displayed in its new binding.
      await configure(tx, id, { thinkingLevel: level });
      for (const current of Object.values(doc.byChatKey)) {
        if (current.conversationId === conversationId) current.thinking = level;
      }
      const previous = doc.byChatKey[chatKey];
      const binding: ConversationBinding = {
        conversationId,
        model: modelKey(target),
        thinking: level,
        createdAt: Date.now(),
        ...(previous?.name ? { name: previous.name } : {}),
      };
      doc.byChatKey[chatKey] = binding;
      return binding;
    }, this.context);
  }

  /** Set a conversation's display label. Adapter-facing text only. */
  async setLabel(chatKey: string, name: string): Promise<boolean> {
    return this.harness.commit(async (tx) => {
      const doc = await tx.doc(BindingsDoc);
      const current = doc.byChatKey[chatKey];
      if (!current) return false;
      doc.byChatKey[chatKey] = { ...current, name };
      return true;
    }, this.context);
  }

  /**
   * Wait for a submission, and resolve its answer text.
   *
   * The submission is looked up by id rather than held as a handle, so this works
   * after a restart: the turn resumes and the wait still resolves.
   */
  async awaitSubmission(submissionId: number): Promise<Settled> {
    const submission = await this.harness.submission(submissionId as never, this.context);
    if (!submission) return { status: "unanswered", reason: "unknown submission" };
    const settled = await submission.wait(this.context);
    if (settled.status !== "done" || settled.answer === undefined) {
      return {
        status: "unanswered",
        ...(settled.reason === undefined ? {} : { reason: settled.reason }),
        ...(settled.detail === undefined ? {} : { detail: settled.detail }),
      };
    }
    const answerId = settled.answer as unknown as number;
    const conversationId = settled.conversationId as unknown as number;
    // The answer inherits the prompt's surface. Best-effort: an unstamped answer is
    // an unknown origin, which readers already handle, and this must never delay a
    // turn's completion.
    await this.recordAnswerOrigin(conversationId, answerId, submissionId).catch(() => {});
    const text = await this.answerText(conversationId, answerId);
    return { status: "done", text };
  }

  /**
   * Where a submission stands, without waiting for it.
   *
   * A settled one delegates to `awaitSubmission`, which is where the answer's text and the origin
   * hand-off live; the only thing this adds is not blocking on the ones still running.
   */
  async submissionState(submissionId: number): Promise<SubmissionState> {
    const submission = await this.harness.submission(submissionId as never, this.context);
    if (!submission) return { status: "unanswered", reason: "unknown submission" };
    const record = await submission.status(this.context);
    if (record.status === "queued" || record.status === "placed") return { status: record.status };
    // Settled already, so this resolves at once rather than waiting.
    return this.awaitSubmission(submissionId);
  }

  /** The text of one assistant entry, concatenated from its content blocks. */
  async answerText(conversationId: number, answerId: number): Promise<string> {
    const conversation = await this.harness.conversation(
      conversationId as ConversationId,
      this.context,
    );
    if (!conversation) return "";
    const entry = await conversation.commit(
      (tx) => tx.entry(AssistantEntry, answerId as never),
      this.context,
    );
    return messageText(entry?.model?.[0]);
  }

  /**
   * The last thing a conversation said, for a caller that did not hold the submission.
   *
   * A parent driven by `review_change` (see `extensions/review-agent.ts`) waits on
   * the child's *submission*, and a settled submission does not carry the answer's
   * text — `awaitSubmission` gets it from the answer entry id. So a child's report
   * back is read the same way, newest visible entry first, skipping anything that
   * is not an assistant message with text in it.
   *
   * One page of entries, deliberately: the reviewer's answer is its last turn, and a
   * transcript that ended with a compaction or a tool result still has it well within
   * a page of the head. `undefined` when the conversation said nothing at all.
   */
  async lastAnswer(conversationId: number, context: Context = this.context): Promise<string | undefined> {
    const conversation = await this.harness.conversation(conversationId as ConversationId, context);
    if (!conversation) return undefined;
    const page = await conversation.entries({ order: "descending" }, 20, undefined, context);
    for (const entry of page.items) {
      const text = messageText(entry.model?.[0]);
      if (text !== "") return text;
    }
    return undefined;
  }

  /** Write an adapter-authored entry (a notice) into a conversation. */
  async writeEntry(conversationId: number, entry: AdapterEntry): Promise<number> {
    const conversation = await this.harness.conversation(
      conversationId as ConversationId,
      this.context,
    );
    if (!conversation) throw new Error(`no such conversation: ${conversationId}`);
    const submission = await conversation.submit(
      {
        type: "write",
        entry: {
          kind: entry.kind,
          data: entry.data as never,
          ...(entry.model === undefined ? {} : { model: entry.model as never }),
          // Append-only, so a supersede is a *later* entry that omits an earlier one rather than
          // an edit to it.
          ...(entry.edits === undefined ? {} : { edits: entry.edits as never }),
        },
      } as never,
      this.context,
    );
    return submission.id as unknown as number;
  }

  /**
   * Has the change this thread is about moved since the thread started?
   *
   * `undefined` means "cannot tell" — no fingerprint recorded, or no repository to ask — and it
   * counts as moved, because an absent field is not evidence that nothing happened. `false` is
   * the only answer that raises a warning, and it is the one a stalling thread gives: the code is
   * byte-identical to what the earlier reply was about.
   */
  private async fingerprintMoved(
    ownerConversationId: number,
    comment: StoredComment,
  ): Promise<boolean | undefined> {
    if (comment.atRevision === undefined || comment.atFingerprint === undefined) return undefined;
    const repo = comment.repo ?? this.artifactRepoFor?.(ownerConversationId);
    if (repo === undefined) return undefined;
    // atCommit pins the original source; atRevision identifies its current evolution.
    // Compare like formats: old summaries cannot detect same-path edits, but must still
    // trigger their existing stall guard when nothing changes.
    const format = comment.atFingerprint.startsWith("git-v1:") ? "git-v1" : "summary";
    const now = await contentFingerprint(repo, comment.atRevision, format).catch(() => undefined);
    if (now === undefined) return undefined;
    return now !== comment.atFingerprint;
  }

  /**
   * Tell a conversation that something happened, without interrupting it.
   *
   * `whenBusy: "followUp"`, not `"steer"`. A steer goes at the next steering boundary and is
   * subject to the watchdog that aborts a slow tool; a follow-up is placed at the turn's
   * *final* boundary and never touches a running tool. That is the right shape for a message
   * from another agent: it is information to read when the current work finishes, not an
   * instruction to drop what it is doing.
   *
   * The same primitive serves both directions of a review — the reviewer publishing its
   * findings, and an answer arriving on a thread the reviewer is subscribed to — which is why
   * it lives here rather than in either of them.
   */
  async notify(
    conversationId: number,
    text: string,
    options: { requestId?: string } = {},
  ): Promise<{ submissionId: number } | { error: string }> {
    if (text.trim() === "") return { error: "a notification needs text" };
    const conversation = await this.harness.conversation(
      conversationId as ConversationId,
      this.context,
    );
    if (!conversation) return { error: `no such conversation: ${conversationId}` };
    // A message from another agent is one way a conversation that died on a provider error is
    // picked up again, so it is one of the places a legacy notice has to be repaired first.
    await this.repairFailureNotices(conversationId);
    const submission = await conversation.submit(
      {
        type: "input",
        content: text,
        whenBusy: "followUp",
        ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
        // The same entry kind a review turn uses, so a reader can tell a message from another
        // agent apart from something a person said. `origin` is the surface here, and the
        // surface is the subsystem that sent it.
        entry: { kind: "gchat.agent-notice", data: { from: "subsystem" } },
      } as never,
      this.context,
    );
    return { submissionId: submission.id as unknown as number };
  }

  /**
   * Deliver a comment's new replies to every subscriber but the one that wrote them.
   *
   * The comment record is the authority: `deliverTo` reads the thread's subscriber list, and
   * a write subscribes its writer, so neither side of a conversation needs to be told the
   * other's id. This is what makes "the subsystem tells the listeners" true rather than a
   * promise in a skill — the host is the thing that writes comments, so it is the thing that
   * knows a write happened.
   *
   * A failure here never costs the write: delivering a notification is bookkeeping, and the
   * comment is the record.
   */
  private async deliverCommentNotice(
    ownerConversationId: number,
    comment: StoredComment,
    wroteFrom: number,
    text: string,
  ): Promise<number[]> {
    const recipients = deliverTo(comment, ownerConversationId, { conversationId: wroteFrom });
    for (const recipient of recipients) {
      await this.notify(recipient, text, {
        requestId: `comment:${comment.id}:${comment.replies?.length ?? 0}:${Date.now()}`,
      }).catch(() => undefined);
    }
    return recipients;
  }

  /**
   * Compact a conversation's context.
   *
   * Repaired first: `/compact` is what a failure notice tells the reader to try, and a
   * conversation whose next turn cannot start cannot follow that advice either.
   */
  async compact(conversationId: number, instructions?: string): Promise<void> {
    const conversation = await this.harness.conversation(
      conversationId as ConversationId,
      this.context,
    );
    if (!conversation) throw new Error(`no such conversation: ${conversationId}`);
    await this.repairFailureNotices(conversationId);
    await conversation.compact(instructions, this.context);
  }

  /** Stop whatever a conversation is doing. */
  async abort(conversationId: number): Promise<boolean> {
    const conversation = await this.harness.conversation(
      conversationId as ConversationId,
      this.context,
    );
    if (!conversation) return false;
    await conversation.abort(this.context);
    return true;
  }

  /**
   * Whether a run owns this conversation right now.
   *
   * The same fact `projectView` reports as `busy` — `pi.live.run` exists — read from the live document
   * rather than by projecting the whole conversation. The restart gate asks this about every recently
   * used conversation, and a projection per conversation to learn one boolean is how a cheap question
   * becomes the reason a restart has to wait.
   */
  async busy(conversationId: number): Promise<boolean> {
    const live = await this.harness.snapshot(
      LiveDoc,
      conversationId as ConversationId,
      this.context,
    );
    return live?.run !== undefined;
  }

  /**
   * Tool tasks of a conversation's current tool round that are still running.
   *
   * Read from `pi.live`, which is the round's presentation: a slot with a `taskId`
   * and a status other than `done` is a call the round is still waiting for, and
   * `finishToolRound` waits for all of them. Nested calls are not listed — they
   * belong to their parent, so ending the parent ends them.
   *
   * A `snapshot` rather than a view mount: this is one committed read on a timer's
   * path, and a mount that was opened and forgotten is the leak the session host's
   * notes warn about.
   */
  async runningToolTasks(conversationId: number): Promise<number[]> {
    const live = await this.harness.snapshot(
      LiveDoc,
      conversationId as ConversationId,
      this.context,
    );
    return (live?.tools ?? []).flatMap((slot) =>
      slot.taskId !== undefined && slot.status !== "done"
        ? [slot.taskId as unknown as number]
        : [],
    );
  }

  /**
   * Abort one tool task, leaving the conversation's queued input alone.
   *
   * `abort()` above stops the whole conversation, and a stop withdraws queued
   * inputs and settles them `unanswered`. A caller that only wants a stuck tool to
   * end — a steer waiting behind it, say — must not take the message down with it.
   * The tool settles as `aborted`, which the model reads as an ordinary result, and
   * the round's boundary then places what was queued.
   */
  async abortTask(taskId: number): Promise<"marked" | "terminal"> {
    return this.harness.abortTask(taskId as unknown as TaskId, this.context);
  }

  /** Store-wide token and cost totals. */
  async usage(): Promise<{ models: Record<string, unknown>; tools: Record<string, unknown> }> {
    return (await this.harness.usage(this.context)) as {
      models: Record<string, unknown>;
      tools: Record<string, unknown>;
    };
  }

  // --- Adapter-owned durable state ------------------------------------------
  //
  // These two documents predate the seam (they were the bridge's own durable
  // state), so the operations below are typed claims over them rather than a
  // generic key/value store. That keeps live claims across the move and keeps
  // the semantics in the name: "claim the last answer" is not "set a key".

  /** Record a validation verdict for a name. */
  async recordVerdict(chatKey: string, verdict: VerdictEntry): Promise<void> {
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(VerdictsDoc);
      doc.byThreadKey[chatKey] = verdict;
    }, this.context);
  }

  /** The last verdict recorded for a name. */
  async verdict(chatKey: string): Promise<VerdictEntry | undefined> {
    return (await this.harness.snapshot(VerdictsDoc, this.context))?.byThreadKey[chatKey];
  }

  /**
   * Stamp which surface produced a submission's user entry.
   *
   * Called after `submit` returns, and it finds the entry rather than being told:
   * the submission that was just made is the newest user entry with no stamp yet.
   * That keeps the knowledge of *how a submission becomes an entry* in one place
   * (this one) instead of in every adapter, and it self-heals — a stamp missed on a
   * restart is picked up by the next submission in that conversation rather than
   * leaving a permanent hole.
   *
   * Best-effort by design: a conversation whose entry cannot be found is logged and
   * left unstamped, because an unknown origin is handled conservatively by every
   * reader and a lost stamp must never fail a turn.
   */
  async recordOrigin(conversationId: number, submission: number, origin: string): Promise<boolean> {
    const ids = await this.userEntryIds(conversationId);
    if (ids.length === 0) {
      logger.warn(`[origins] conversation ${conversationId}: no user entry to stamp (submission ${submission})`);
      return false;
    }
    const current = (await this.harness.snapshot(OriginsDoc, conversationId as ConversationId, this.context)) ?? {
      byEntry: {},
    };
    // A retried submission (same `requestId`) is deduped upstream and arrives here again for an
    // entry that is already stamped. That is the idempotency working, not a fault, so it must be
    // quiet — the first version warned "every user entry is stamped", which reads like damage.
    if (originForSubmission(current, submission)) return true;
    const entryId = [...ids].reverse().find((id) => current.byEntry[originKey(id)] === undefined);
    if (entryId === undefined) {
      logger.warn(`[origins] conversation ${conversationId}: every user entry is stamped (submission ${submission})`);
      return false;
    }
    const stamp: EntryOrigin = { origin, submission, at: Date.now() };
    await this.harness.commit(async (tx) => {
      // The draft is mutated in place, like every other document write here; the
      // pure `withOrigin` is what decides the new map (and the pruning), so the
      // rule is testable without a store.
      const doc = await tx.doc(OriginsDoc, conversationId as ConversationId);
      doc.byEntry = withOrigin(doc, entryId, stamp).byEntry;
    }, this.context);
    return true;
  }

  /** Backfill unset levels on bound conversations, preserving explicit choices (including off). */
  async adoptDefaultThinkingLevel(): Promise<number> {
    const { byChatKey } = await this.bindings();
    const ids = new Set(Object.values(byChatKey).map((binding) => binding.conversationId));
    const live: ConversationId[] = [];
    // Table reads must precede document writes in a harness transaction.
    for (const id of ids) {
      if (await this.harness.conversation(id as ConversationId, this.context)) live.push(id as ConversationId);
    }

    const adopted = await this.harness.commit(async (tx) => {
      const plans = new Map<number, ThinkingLevelName>();
      for (const id of live) {
        const stored = await tx.doc(AgentDoc, id);
        if (stored.thinkingLevel === undefined) plans.set(id, this.resolveThinkingLevel(stored.model));
      }
      const doc = await tx.doc(BindingsDoc);
      for (const [id, level] of plans) {
        await configure(tx, id as ConversationId, { thinkingLevel: level });
      }
      for (const binding of Object.values(doc.byChatKey)) {
        const level = plans.get(binding.conversationId);
        if (level !== undefined) binding.thinking = level;
      }
      return plans.size;
    }, this.context);
    logger.info(`[harness] thinking level adopted on ${adopted} conversation(s)`);
    return adopted;
  }

  /**
   * Move stamps out of the version-1 session-wide document, once.
   *
   * `OriginsDoc` used to be one session-scoped map keyed `"<conversationId>:<entryId>"`.
   * It is now conversation-scoped, so the old document is a *different* document: the
   * new one for any conversation does not exist, `migrate()` never runs on it (that
   * fires when a document of the same kind is loaded at the new scope), and without
   * this the 595 stamps the store already holds would simply never be read.
   *
   * A migration is the definition's own business; this is the case it cannot express —
   * one document becoming many — so it lives here, as a step that runs before the host
   * starts serving.
   *
   * Idempotent by construction: it writes only into conversations that have no stamp
   * at all, so a second run finds nothing to do. Best-effort per conversation, because a
   * conversation that cannot be read has no stamps to lose and must not stop the rest.
   */
  async backfillOrigins(): Promise<{ conversations: number; stamps: number }> {
    const legacy = await this.harness.snapshot(LegacyOriginsDoc, this.context);
    const rows = Object.entries(legacy?.byEntry ?? {});
    if (rows.length === 0) return { conversations: 0, stamps: 0 };

    // Group by the owner the old key names. The key was the only place it was recorded.
    const byConversation = new Map<number, Record<string, EntryOrigin>>();
    for (const [key, stamp] of rows) {
      const at = key.indexOf(":");
      if (at <= 0) continue;
      const conversationId = Number(key.slice(0, at));
      const entryId = key.slice(at + 1);
      if (!Number.isInteger(conversationId) || entryId === "") continue;
      const into = byConversation.get(conversationId) ?? {};
      into[originKey(Number(entryId))] = stamp;
      byConversation.set(conversationId, into);
    }

    let conversations = 0;
    let stamps = 0;
    for (const [conversationId, byEntry] of byConversation) {
      try {
        // Never overwrite: a conversation already stamped has been running under the new
        // scope, and its live stamps are fresher than anything the old map remembers.
        const existing = await this.harness.snapshot(
          OriginsDoc,
          conversationId as ConversationId,
          this.context,
        );
        if (existing !== undefined && Object.keys(existing.byEntry).length > 0) continue;
        await this.harness.commit(async (tx) => {
          const doc = await tx.doc(OriginsDoc, conversationId as ConversationId);
          let next: OriginsValue | undefined = doc;
          for (const [entryId, stamp] of Object.entries(byEntry)) {
            next = withOrigin(next, Number(entryId), stamp);
          }
          doc.byEntry = next.byEntry;
        }, this.context);
        conversations += 1;
        stamps += Object.keys(byEntry).length;
      } catch (error) {
        logger.warn(
          `[origins] backfill for conversation ${conversationId} failed: ${(error as Error).message}`,
        );
      }
    }
    if (stamps > 0) {
      logger.info(`[origins] backfilled ${stamps} stamps into ${conversations} conversations`);
    }
    return { conversations, stamps };
  }

  /**
   * Stamp the answer of a settled submission with the surface that asked for it.
   *
   * The answer belongs to whoever started the turn, which is not the same question
   * as "which surface is reading" — a browser turn's answer is still the browser's,
   * even when Chat is the thing that displays it.
   */
  async recordAnswerOrigin(conversationId: number, answerId: number, submission: number): Promise<boolean> {
    const current = await this.harness.snapshot(OriginsDoc, conversationId as ConversationId, this.context);
    const prompt = originForSubmission(current, submission);
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(OriginsDoc, conversationId as ConversationId);
      // Stamped *unconditionally*, because the stamp is doing two jobs: it says which
      // surface asked, and it says that this entry **is an answer**. A turn's
      // intermediate messages carry text as well (an agent says "checking now" before
      // calling a tool), and they are transcript entries all the same — so "is this an
      // answer" has to be recorded rather than inferred, or a painter would post a
      // turn's running commentary into the thread. When the prompt's surface was never
      // recorded the origin is the literal `unknown`: still an answer, of unknown
      // provenance, and a reader can say both.
      doc.byEntry = withOrigin(doc, answerId, {
        origin: prompt?.origin ?? "unknown",
        ...(prompt?.submission === undefined ? { submission } : { submission: prompt.submission }),
        at: Date.now(),
      }).byEntry;
    }, this.context);
    return true;
  }

  /**
   * Write a notice into the transcript as an answer, attributed to whoever asked.
   *
   * This is the fix for the silence. A turn that dies leaves no answer entry, so both
   * surfaces showed nothing at all: the web page cleared its "thinking…" bubble and the
   * conversation simply stopped, which is indistinguishable from a hung bridge. Chat had
   * its own notice, but chat-handler is not on the web path, so the browser got silence.
   *
   * Writing the explanation as an *entry* rather than a side channel is what makes one
   * implementation serve every surface: each one already reads the transcript, so the
   * notice arrives the same way an answer does — quoting the prompt, in the same place,
   * rendered by the same code. The origin stamp is what marks it an answer rather than
   * commentary (`painter.isAnswer`), and it inherits the prompt's surface, so a turn
   * started in the browser is reported in the browser.
   *
   * The entry is stamped as assistant-role text with no model call: nothing asked the
   * model anything, and pretending otherwise would put words in its mouth. That is why the
   * message comes from `failureNoticeMessage()` rather than being spelled out here — it is
   * a complete assistant message (an error stop reason, zero usage, the bridge as its
   * provenance) so the engine can read it, and so it never enters model context.
   */
  async writeFailureNotice(
    conversationId: number,
    submission: number,
    text: string,
    reason: "model_error" | "harness_error" = "model_error",
  ): Promise<number | undefined> {
    const conversation = await this.harness.conversation(
      conversationId as ConversationId,
      this.context,
    );
    if (!conversation) return undefined;
    const written = await conversation.commit(
      (tx) =>
        tx.appendEntry(conversationId as ConversationId, {
          kind: NOTICE_ENTRY_KIND,
          data: { text, reason },
          model: [failureNoticeMessage(text)],
        }),
      this.context,
    );
    const entryId = (written as { id?: unknown })?.id;
    if (typeof entryId !== "number") return undefined;
    // Stamped like an answer, so the painter posts it instead of treating it as a turn's
    // running commentary. Inheriting the prompt's surface is what puts it back in front of
    // whoever asked.
    await this.recordAnswerOrigin(conversationId, entryId, submission).catch(() => {});
    return entryId;
  }

  /**
   * Take a conversation's legacy failure notices out of model context, leaving them visible.
   *
   * A notice written before `failureNoticeMessage()` existed holds a bare
   * `{ role, content, timestamp }` as its model message. `estimateContext()` in pi-durable's
   * compaction reads `message.usage` on every assistant contribution, so one such entry made
   * *every* later turn in that conversation fault in the generation's prepare step — before
   * the provider was asked — and retrying changed nothing. The fix is not to rewrite stored
   * entries (they are immutable, and the transcript a person reads is built from them) but to
   * append what the engine already supports for exactly this: a later entry whose `edits`
   * omit the notice from model context. The notice, its text and its origin stamp stay where
   * they are; only its contribution to the next request goes.
   *
   * Narrow on purpose: it touches `app.notice` entries stamped `model_error` — the failure
   * path's own notices — and nothing the engine wrote. Idempotent: an entry already covered by
   * an edit contributes nothing more to repair, so a second call appends nothing.
   *
   * Called at the points where a conversation is about to be used again (see the seam's
   * `submit`, `notify` and `compact`), which is where a poisoned conversation becomes usable
   * again: the repair lands before the next generation reads its context. Returns the entry ids
   * it repaired, or `undefined` when there is no such conversation.
   */
  async repairFailureNotices(conversationId: number): Promise<number[] | undefined> {
    try {
      return await this.repairFailureNoticesIn(conversationId);
    } catch (error) {
      // Admission is best-effort: a conversation that cannot be repaired is in no worse
      // a state than it was, and a turn that might work must not be blocked by the attempt.
      // Startup instead calls the strict repair directly, before enabling the scheduler.
      logger.warn(
        `[notice-repair] conversation ${conversationId}: ${(error as Error).message}`,
      );
      return undefined;
    }
  }

  private async repairFailureNoticesIn(conversationId: number): Promise<number[] | undefined> {
    const conversation = await this.harness.conversation(
      conversationId as ConversationId,
      this.context,
    );
    if (!conversation) return undefined;
    // The derived view, not a scan of the whole transcript: it holds exactly the entries in the
    // active range, so a notice already behind a compaction head marker — which contributes
    // nothing — is not repaired and does not need to be.
    const view = await conversation.context(this.context);
    const edited = new Set<number>();
    for (const entry of view.entries) {
      for (const edit of entry.edits ?? []) edited.add(edit.target as unknown as number);
    }
    const targets: number[] = [];
    for (const entry of view.entries) {
      if (entry.kind !== NOTICE_ENTRY_KIND) continue;
      if ((entry.data as { reason?: unknown } | undefined)?.reason !== "model_error") continue;
      const id = entry.id as unknown as number;
      if (edited.has(id)) continue;
      if ((entry.model ?? []).every(isModelContextSafe)) continue;
      targets.push(id);
    }
    if (targets.length === 0) return [];
    const capturedTail = view.entries.reduce((max, entry) => Math.max(max, entry.id), 0) as EntryId;
    const repaired: number[] = [];
    await conversation.commit(
      async (tx) => {
        // Cover the entire range appended since the captured view. Serialization alone
        // is insufficient: a racing repair or unrelated writes can fill many pages.
        const claimed = new Set<number>();
        let cursor: Cursor | undefined;
        do {
          const recent = await tx.scanEntries({
            conversationId: conversationId as ConversationId,
            minEntryId: capturedTail,
          }, 50, cursor);
          for (const entry of recent.items) {
            for (const edit of entry.edits ?? []) claimed.add(edit.target as unknown as number);
          }
          cursor = recent.next;
        } while (cursor !== undefined);
        for (const target of targets) {
          if (claimed.has(target)) continue;
          await tx.appendEntry(conversationId as ConversationId, {
            kind: NOTICE_REPAIR_KIND,
            // `omit`, not a replacement message: the notice was never model speech, so the
            // honest contribution is none. The text is still in the entry it points at.
            edits: [{ target: target as unknown as EntryId, action: "omit" }],
            data: { target, reason: "legacy_notice_context" },
          });
          repaired.push(target);
        }
        return undefined;
      },
      this.context,
    );
    if (repaired.length > 0) {
      logger.info(
        `[notice-repair] conversation ${conversationId}: took ${repaired.length} legacy failure ` +
          `notice${repaired.length === 1 ? "" : "s"} out of model context (${repaired.join(", ")})`,
      );
    }
    return repaired;
  }

  /**
   * Record that a provider refused a turn, so the bridge can report it.
   *
   * The durable engine settles the turn and forgets it; only the log remembers,
   * and the log is not a thing `/status` can read. Recording it here is what
   * turns "every turn fails with no visible reason" into an answerable state.
   *
   * Best-effort by design: failing to record a failure must never turn a failed
   * turn into a thrown one, so a write error is swallowed by the caller.
   */
  async recordModelFailure(
    provider: string,
    failure: ModelFailure,
    extra: { reason: string; conversationId?: number },
  ): Promise<void> {
    const at = Date.now();
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(ModelFailuresDoc);
      doc.byProvider = withProviderFailure(doc, {
        provider,
        kind: failure.kind,
        action: failure.action,
        summary: failure.summary,
        persistent: failure.persistent,
        reason: extra.reason,
        at,
        ...(extra.conversationId === undefined ? {} : { conversationId: extra.conversationId }),
      }).byProvider;
    }, this.context);
  }

  /**
   * Clear a provider's recorded failure, because a turn on it produced an answer.
   *
   * Called on the success path for the same reason it is written on the failure
   * path: a stale 402 that outlives its top-up is worse than no signal at all.
   */
  async clearModelFailure(provider: string): Promise<void> {
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(ModelFailuresDoc);
      doc.byProvider = withoutProviderFailure(doc, provider).byProvider;
    }, this.context);
  }

  /** Every provider's most recent failure. Empty when all is well. */
  async modelFailures(): Promise<readonly ProviderFailure[]> {
    const value = await this.harness.snapshot(ModelFailuresDoc, this.context);
    return Object.values(value?.byProvider ?? {}).sort((a, b) => b.at - a.at);
  }

  /** Entry ids of the user messages in a conversation, oldest first. */
  private async userEntryIds(conversationId: number): Promise<number[]> {
    const conversation = await this.harness.conversation(conversationId as ConversationId, this.context);
    if (!conversation) return [];
    const ids: number[] = [];
    for await (const entry of transcriptEntries(conversation, this.context)) {
      if (entry.model?.some((message) => message.role === "user")) ids.push(entry.id);
    }
    return ids;
  }

  /**
   * Whether a conversation exists, cheaply.
   *
   * The link asks this before *every* operation to keep a chord object from springing into existence
   * for a conversation that is not there, and it used to answer with a full snapshot — a projection of
   * the whole transcript to return a boolean. This is a lookup.
   */
  async exists(conversationId: number): Promise<boolean> {
    return (await this.harness.conversation(conversationId as ConversationId, this.context)) !== undefined;
  }

  /**
   * One ordered prefix of the global log. Durable's conversation.entries() is
   * fork-aware, but scoped to one conversation. For the global cursor we need
   * each physical entry once, in id order, not another copy for every alias or
   * fork inheriting it. Like src/scripts/transcript.ts, read the pinned SQLite schema.
   *
   * Capture an upper bound before resolving scope: a conversation created while
   * reading the bindings cannot lose its first message behind a newer cursor.
   * A caught-up reader does one primary-key lookup and never loads the bindings.
   */
  async globalEntries(
    since: number,
    limit: number,
    scope: () => Promise<ReadonlySet<number>>,
  ): Promise<EntryRef[]> {
    const tail = await this.logDb.get<{ id: number }>("SELECT id FROM entries ORDER BY id DESC LIMIT 1");
    if (!tail || tail.id <= since) return [];
    const allowed = await scope();
    if (allowed.size === 0) return [];
    const scopeIds = JSON.stringify([...allowed]);

    const origins = new Map<number, OriginsValue["byEntry"]>();
    const result: EntryRef[] = [];
    let after = since;
    while (after < tail.id) {
      // CASE lets SQLite skip the record (including inline images) outside scope.
      // Keep the id so even an entirely hidden page advances the scan and yields.
      const rows = await this.logDb.all<{ id: number; conversation_id: number; record: string | null }>(
        `SELECT id, conversation_id,
                CASE WHEN conversation_id IN (SELECT value FROM json_each(?)) THEN record END AS record
           FROM entries WHERE id > ? AND id <= ? ORDER BY id LIMIT 50`,
        scopeIds, after, tail.id,
      );
      if (rows.length === 0) break;
      for (const row of rows) {
        // Advance the local scan past hidden rows, never the client's delivery cursor.
        after = row.id;
        const conversationId = row.conversation_id;
        if (row.record === null) continue;
        const entry = JSON.parse(row.record) as EntryRecord;
        const message = messagesOfEntry(entry, undefined).at(-1);
        if (!message) continue;
        let stamps = origins.get(conversationId);
        if (!stamps) {
          stamps = (await this.harness.snapshot(OriginsDoc, conversationId as ConversationId, this.context))?.byEntry ?? {};
          origins.set(conversationId, stamps);
        }
        const origin = stamps[originKey(row.id)]?.origin;
        // Do not spread TranscriptMessage: data is private to the adapter.
        result.push({
          conversationId, entryId: row.id, role: message.role, text: message.text,
          ...(message.at === undefined ? {} : { at: message.at }),
          ...(message.images === undefined ? {} : { images: message.images }),
          ...(origin === undefined ? {} : { origin }),
        });
        if (result.length >= limit) return result;
      }
      // Awaiting a synchronous SQLite facade alone won't let heartbeats run.
      if (after < tail.id) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return result;
  }

  /**
   * A window of the transcript, newest last. See `SessionHost.history`.
   *
   * `offset` counts back from the newest message, so "the page before this one" is `offset: limit`.
   * Sliced with explicit indices rather than `slice(-offset)` because the message list is built first:
   * computing the window against the length is what lets a short final page signal the beginning.
   *
   * **Read backwards from the newest entry, in `entries()` pages.** It used to open the conversation's
   * whole view and slice the result, which made the cheapest question in the system expensive: an
   * existence probe (`limit: 1`) and a poll over every bound conversation each marshalled the entire
   * transcript — 1,085 entries and 2.8 MB for the largest conversation here, per call, per reader.
   * The page walk stops as soon as it has `offset + limit` messages, so the cost is proportional to
   * what was asked for rather than to how long the conversation is.
   */
  async history(conversationId: number, limit = 20, offset = 0): Promise<TranscriptMessage[] | undefined> {
    const conversation = await this.harness.conversation(
      conversationId as ConversationId,
      this.context,
    );
    if (!conversation) return undefined;

    const origins = (await this.harness.snapshot(OriginsDoc, conversationId as ConversationId, this.context))
      ?.byEntry;
    const want = Math.max(0, offset) + Math.max(0, limit);
    // Newest first, which is the direction a window is counted in. `want === 0` (a caller asking for
    // nothing) still costs one page, and answers with an empty list.
    const collected: TranscriptMessage[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await conversation.entries({}, Math.max(1, Math.min(50, want)), cursor, this.context);
      for (const entry of page.items) {
        for (const message of messagesOfEntry(entry, origins)) collected.push(message);
      }
      if (collected.length >= want || page.next === undefined) break;
      cursor = page.next;
    } while (collected.length <= TRANSCRIPT_WALK_MESSAGES);

    // `collected` is newest-first; the seam's contract is oldest-last.
    const ordered = collected.reverse();
    const end = Math.max(0, ordered.length - Math.max(0, offset));
    const from = Math.max(0, end - limit);
    return ordered.slice(from, end);
  }

  /** One image's bytes from a transcript entry. */
  async image(
    conversationId: number,
    entryId: number,
    index: number,
  ): Promise<{ mimeType: string; data: string } | undefined> {
    const conversation = await this.harness.conversation(
      conversationId as ConversationId,
      this.context,
    );
    if (!conversation) return undefined;
    // The plain entry, not a typed one: an image can be in a notice or a user
    // message as easily as in an answer, and the typed accessor decodes one kind.
    const entry = await conversation
      .commit((tx) => tx.entry(entryId as never), this.context)
      .catch(() => undefined);
    const messages = (entry as { model?: readonly { content?: unknown }[] } | undefined)?.model ?? [];
    for (const message of messages) {
      const images = imageBlocks(message);
      const found = images[index];
      if (found) return found;
    }
    return undefined;
  }

  /** The first user/assistant exchange, for a title. */
  async firstTurn(conversationId: number): Promise<{ userText: string; assistantText: string } | undefined> {
    const conversation = await this.harness.conversation(
      conversationId as ConversationId,
      this.context,
    );
    if (!conversation) return undefined;
    let userText = "";
    for await (const entry of transcriptEntries(conversation, this.context)) {
      for (const message of entry.model ?? []) {
        const text = textOf(message);
        if (!text) continue;
        if (message.role === "user" && !userText) userText = text;
        else if (message.role === "assistant" && userText) {
          return { userText, assistantText: text };
        }
      }
    }
    return userText ? { userText, assistantText: "" } : undefined;
  }

  async close(): Promise<void> {
    await this.harness.close(this.context);
    this.lock.release();
  }

  /** Working directory conversations start in. */
  get cwdPath(): string {
    return this.cwd;
  }

  /** Where the SQLite file lives, resolved, for logs. */
  describeStorage(dbPath: string): string {
    return path.resolve(dbPath);
  }
}

/** The thinking levels a model supports, using pi's own rule. */
function thinkingLevelsOf(
  models: ModelRuntime,
  provider: string,
  modelId: string,
): string[] | undefined {
  const model = models.getModel(provider, modelId);
  // pi's rule already covers both halves: `off` alone for a model that does not reason, and the
  // model's `thinkingLevelMap` for one that does. This is what the TUI offers, not a copy of it.
  return model === undefined ? undefined : getSupportedThinkingLevels(model);
}

/** The counters one `pi.usage.models` bucket may carry (`totalTokens` is the billed sum). */
interface UsageCounters {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  cost?: { total?: number };
}

/** Sum `docs["pi.usage"]` into the totals a status card shows. */
export function totalUsage(usageDoc: unknown): UsageTotals | undefined {
  const models = (usageDoc as { models?: Record<string, UsageCounters> } | undefined)?.models;
  if (!models) return undefined;
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
  for (const usage of Object.values(models)) {
    totals.input += usage.input ?? 0;
    totals.output += usage.output ?? 0;
    // Cache tokens are billed (cheaply) and counted in totalTokens, so they are
    // summed too: dropping them made `/status` show a cache column of 0 while
    // the ledger held real cache reads.
    totals.cacheRead += usage.cacheRead ?? 0;
    totals.cacheWrite += usage.cacheWrite ?? 0;
    totals.total += usage.totalTokens ?? 0;
    totals.cost += usage.cost?.total ?? 0;
  }
  return totals.total > 0 ? totals : undefined;
}

/** Chat answers already delivered, keyed by conversation name. */
// `gchat.posted-answers` is gone: the painter is the only poster, so "has this answer
// been posted" is answered by the bridge's own cursor rather than by a durable claim.
// Existing documents are left in place and simply never read again — deleting them
// would be a migration, and a document nobody reads costs nothing.

/** One notification verdict, as `notify.ts` writes it. */
export type VerdictEntry = {
  verdict: "YES" | "NO";
  reason: string;
  notificationPosted?: boolean;
  postFailed?: boolean;
  error?: string;
  at: number;
};

/** Notification verdicts, keyed by conversation name. */
export type VerdictsValue = { byThreadKey: Record<string, VerdictEntry> };

/**
 * Tool names as the harness wants them, for `configure({ tools })`.
 *
 * `AgentChange.tools` is typed as tool *objects*, but pi-durable reads only `.name` from each
 * (`names()` in its `agent.js`) and stores the names. The seam deals in names — an adapter cannot
 * produce a tool object, which is the point of the boundary — so this is where the two shapes meet.
 * The objects are never executed or inspected, which is what makes the cast honest rather than a
 * claim that the rest of a tool is present.
 */
function toolNames(names: readonly string[]): readonly ToolRegistration[] {
  return names.map((name) => ({ name }) as unknown as ToolRegistration);
}

const VerdictsDoc = defineDoc<VerdictsValue>({
  kind: "gchat.verdicts",
  version: 1,
  scope: "session",
  initial: () => ({ byThreadKey: {} }),
  checkpointWhen: () => true,
});

/** How many words of the first message stand in for a missing title. */
const PREVIEW_WORDS = 15;

/** The first `count` words of some text, on one line. */
export function firstWords(text: string, count = PREVIEW_WORDS): string {
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter((word) => word !== "");
  if (words.length === 0) return "";
  const head = words.slice(0, count).join(" ");
  return words.length > count ? `${head}…` : head;
}

/** How much of one message the pane shows. Long tool output would swamp it. */
const TRANSCRIPT_MESSAGE_CHARS = 4000;

/**
 * Classify the binding key, which exists even before a first message. Message origin
 * stamps describe individual turns, not the conversation's creating adapter.
 * Unprefixed program-chosen addresses share the CLI category (including cron jobs such
 * as `cron-email-summary`); the key cannot distinguish their creators. Unknown schemes
 * keep their own category.
 */
export function surfaceOfKey(chatKey: string): string {
  if (chatKey.startsWith("web:")) return "webui";
  if (chatKey.startsWith("review/") || chatKey.startsWith("code-review/")) return "review";
  if (chatKey.startsWith("validation:")) return "validation";
  if (chatKey.startsWith("spaces/")) return "gchat";
  const scheme = /^([a-z][a-z0-9-]*):/.exec(chatKey);
  return scheme ? scheme[1]! : "cli";
}

/**
 * How many messages one `history()` call will walk before giving up.
 *
 * A page is counted in *messages*, and entries do not map to messages one-to-one — a request for the
 * 51st message of a conversation has to look at every entry before it. This bounds that: past this
 * many messages the answer is the window nearest the newest, which is what a surface shows anyway,
 * rather than an unbounded scan whose size is set by the caller's offset.
 */
const TRANSCRIPT_WALK_MESSAGES = 400;

/**
 * The messages one entry contributes to a transcript, newest-first walking or not.
 *
 * Extracted from `history` because the paged read and the entry walk must agree about what a message
 * *is*: a filter (commentary with tool calls is not the conversation), a truncation, and the origin
 * stamp. Two copies would drift, and the symptom — an answer that appears in one surface's history and
 * not another's — is the kind nobody looks for.
 */
function messagesOfEntry(
  entry: EntryRecord,
  origins: Record<string, { origin?: string }> | undefined,
): TranscriptMessage[] {
  const out: TranscriptMessage[] = [];
  const model = entry.model ?? [];
  for (const message of model) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = textOf(message);
    const images = imagesOf(message);
    // A message with only an image is still a message: dropping it would hide
    // the photo someone sent from the transcript.
    if (!text && images.length === 0) continue;
    const at = (message as { timestamp?: unknown }).timestamp;
    // The surface that produced the entry, when it was stamped at submit time.
    // Absent for anything older than the stamp, which readers must treat as
    // unknown rather than as "mine".
    const stamped = origins?.[originKey(entry.id)]?.origin;
    // An assistant entry that also carries a tool call is a turn's running
    // commentary — "Looking at that…", "Now I'll do a focused pass" — said on the
    // way to a tool. It belongs to how the answer was reached, not to the
    // conversation, and handing every one of them to the surface stacked a dozen
    // separate pi bubbles down the page for a single long turn. Chat never showed
    // this because the painter filters on its origin stamp; history is the one
    // place every reading surface goes through, and it was not filtering at all.
    //
    // The turn's actual answer is the assistant entry with text and no tool call.
    // That is a property of the entry, so it holds after a restart — unlike the
    // origin stamp, which is session-scoped and absent for anything older than
    // the last start. (Filtering on the stamp alone would have erased the answers
    // of every conversation older than the running process.)
    // Unless it carries an image: commentary that produced a picture is the only
    // record of that picture, and hiding it would lose content rather than noise.
    if (message.role === "assistant" && callsTool(message) && images.length === 0) continue;
    out.push({
      role: message.role,
      text: text.slice(0, TRANSCRIPT_MESSAGE_CHARS),
      ...(typeof at === "number" && Number.isFinite(at) ? { at } : {}),
      entryId: entry.id as unknown as number,
      // Passed through untouched: what an entry's data means is its adapter's business, and the
      // transcript's job is only to not lose it.
      ...(entry.data === undefined ? {} : { data: entry.data }),
      ...(stamped === undefined ? {} : { origin: stamped }),
      ...(images.length === 0 ? {} : { images }),
    });
  }
  return out;
}

/** Image blocks of one message, as `{mimeType, data}`. */
function imageBlocks(message: { content?: unknown }): { mimeType: string; data: string }[] {
  const content = message.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const typed = block as { type?: string; data?: string; mimeType?: string };
    return typed.type === "image" && typeof typed.data === "string"
      ? [{ mimeType: typed.mimeType ?? "image/png", data: typed.data }]
      : [];
  });
}

/** What a viewer needs to know about one message's images. */
function imagesOf(message: { content?: unknown }): { mimeType: string }[] {
  return imageBlocks(message).map((image) => ({ mimeType: image.mimeType }));
}

/**
 * Whether a message asks for a tool call.
 *
 * A turn says something, calls a tool, says something else, calls another — and
 * only the last thing it says, with no call attached, is its answer. That is how
 * running commentary is told apart from a reply without depending on a session
 * stamp, which a restart clears.
 */
function callsTool(message: { content?: unknown }): boolean {
  const content = message.content;
  if (!Array.isArray(content)) return false;
  return content.some((block) => (block as { type?: string }).type === "toolCall");
}

/** Concatenated text blocks of one message. */
function textOf(message: { content?: unknown }): string {
  const content = message.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) => {
      const typed = block as { type?: string; text?: string };
      return typed.type === "text" && typed.text ? [typed.text] : [];
    })
    .join("")
    .trim();
}
