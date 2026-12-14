/**
 * `SessionHost` implemented over the live harness, in this process.
 *
 * This is the only file that knows both worlds: it takes the plain shapes from
 * `./api.ts` and translates them into pi-durable calls. Adapters imported this
 * module's *interface*, never this file — which is what makes the second
 * implementation (a link to another process) a transport change rather than an
 * adapter rewrite.
 *
 * Design notes worth keeping:
 *
 *   - Every view call disposes what it opened, in a `finally`. An attachment that
 *     leaks keeps a subscription alive for the life of the process, and a viewer
 *     that is opened and forgotten is the easiest leak to write.
 *   - Frames are whole projections, not deltas, so a slow or dropped consumer is
 *     correct on the next one. That is what lets a browser reconnect and a bridge
 *     restart pass unnoticed.
 *   - `content` parts that name a file are read *here*, at submit time, so a
 *     multi-megabyte image never has to travel across the seam as bytes.
 */
import fs from "node:fs/promises";
import path from "node:path";

import type { Context } from "@earendil-works/chord";
import type { AgentChange, ConversationId, UserInput } from "@earendil-works/pi-durable";

import {
  deriveArtifacts,
  imageTypeOf,
  isPdf,
  mergeArtifacts,
  presentArtifacts,
  readArtifactBytes,
  type ArtifactEntryLike,
  type ArtifactFile,
} from "../durable/artifacts.js";
import { cropRegion } from "../web/crop.js";
import { renderPdfPage } from "../web/pdf.js";
import {
  annotate,
  artifactKeyForPath,
  changedFiles,
  classifyComments,
  commitTurn,
  currentRevision,
  reviewSnapshot,
  contentFingerprint,
  repoRelativePath,
  revisionDiff,
  type AnnotatedLine,
  type ArtifactComment,
  type ResolvedComment,
} from "../durable/artifact-vcs.js";
import { placeComment, reanchor } from "../durable/successor.js";
import { mergeRevisions, type ArtifactRevision } from "../durable/artifact-revisions.js";
import {
  anchorsForSelection,
  deriveQuoteSelection,
  MAX_COMMENT_CHARS,
  newCommentId,
  normalizeRegion,
  selectionFromOffsets,
} from "../durable/comments.js";
import { filesChangedSince } from "../durable/observed-files.js";
import { armSteerWatch } from "../durable/steer-watch.js";
import { classifyModelFailure } from "../durable/model-failure.js";
import { failureNotice } from "../durable/failure-notice.js";
import { providerOf } from "../durable/model-failures-doc.js";
import { surfaceOfKey, type BridgeHost, type CreateAgent } from "../durable/host.js";
import { logger } from "../logger.js";
import { checkProviderQuotas } from "../quota.js";
import type { SecretStore } from "../secret-store.js";
import { projectView, type ProjectedView, type ViewLike } from "./projection.js";
import type {
  AdapterEntry,
  AdapterVerdict,
  AgentConfig,
  CommentInput,
  CommentRegion,
  CommentReply,
  CroppedImage,
  CommentSuccessor,
  CommentView,
  ConversationState,
  ConversationPageOptions,
  ConversationPage,
  ModelInfo,
  Settled,
  SubmissionState,
  TranscriptMessage,
  MessageContent,
  NamedConversation,
  ProviderFailure,
  ProviderQuota,
  HostInfo,
  SessionHost,
  SubmitRequest,
  SubmitResult,
  ViewHandle,
} from "./api.js";

export interface InProcessOptions {
  host: BridgeHost;
  /** Directories an artifact path may resolve under. */
  roots: readonly string[];
  /**
   * Directories inside `roots` that a conversation's turn cannot have written: the bridge's
   * own state and the tree it runs from.
   *
   * Read by the end-of-turn walk only. Keys may still resolve under them — an answer that
   * reads its own log is reading a real file — but churn there is not evidence that this
   * conversation produced anything, and recording it is how a deploy filled a conversation's
   * artifact list with 169 files nobody wrote.
   */
  skipRoots?: readonly string[];
  /**
   * How an artifact key is spelled, including the overlay a conversation may have added
   * or removed. Defaults to the derived list alone.
   *
   * A knob rather than an argument because two callers need the same answer — the seam's
   * `artifacts()` and the revision pins written after a turn — and a pin's key has to be
   * the key this list would have given, or the pin opens nothing.
   */
  withOverrides?: (conversationId: number, files: readonly ArtifactFile[]) => Promise<readonly ArtifactFile[]>;
  /** Chord context for host calls; defaults to the host's. */
  context?: Context;
  /**
   * How long a queued steer may wait behind a running tool before the tool is
   * aborted so the steer can land, in ms. See `durable/steer-watch.ts` for why the
   * harness cannot answer this itself. 0 disables the watch, which is the right
   * default for a caller with its own bound; the bridge passes
   * `BRIDGE_STEER_WAIT_MS` (10s unless set).
   */
  steerWaitMs?: number;
  /** Told when a filesystem observation fails. Observing is best-effort. */
  onObserveError?: (error: unknown) => void;
  /**
   * The deployment's secret store.
   *
   * The host holds it because the file sits beside the database and seeds the redaction registry;
   * adapters reach it through the seam, which is why a surface cannot read a value even in principle.
   */
  secrets?: SecretStore;
  /**
   * Told that a submission was accepted — which is the moment a turn exists.
   *
   * Here rather than announced by every adapter, because the acceptance *is* this method returning:
   * the adapter would be reporting something the host just did, and an adapter in another process
   * would need a seam operation to say it. One caller, one place, no wire.
   */
  onTurnStarted?: (conversationId: number) => void;
  /**
   * The jj repository tracking one conversation's artifacts, if any.
   *
   * Supplied by the caller rather than derived here: where artifacts live is a
   * deployment decision (see `BRIDGE_ARTIFACTS_DIR`), not a session-host fact.
   * Returning `undefined` disables version control for that conversation and
   * leaves the mtime walk as the only witness — which is the status quo.
   */
  artifactRepoFor?: (conversationId: number) => string | undefined;
  /**
   * Where the per-conversation repositories live, when artifacts are version controlled.
   *
   * Needed beside `artifactRepoFor` because a conversation can have *no* repository of its own
   * — a reviewer produces no files — and still needs to find its siblings'. Deriving the parent
   * from a path that does not exist is not possible, so the deployment states it.
   */
  conversationReposDir?: string;
}

/** `"provider/modelId"` → `{provider, modelId}`, splitting on the FIRST slash. */
function parseModel(model: string): { provider: string; modelId: string } {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) {
    throw new Error(`model must be "provider/modelId", got "${model}"`);
  }
  return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

/** The seam's content → the harness's content. Both sides are already the same shape. */
function toUserInput(content: MessageContent): UserInput {
  if (typeof content === "string") return content;
  return content.map((part) =>
    part.type === "text"
      ? { type: "text" as const, text: part.text }
      : { type: "image" as const, data: part.data, mimeType: part.mimeType },
  );
}

/**
 * Find the file a key names, and say which repository to read it from.
 *
 * The artifact list is not a repository list, and a key is not a path. `artifactKeyFor`
 * names a file relative to the *root that contains it*, and a root need not be a
 * repository: with `PI_CWD=/workspace`, a file in
 * `/workspace/pi-gchat-bridge/docs/planning/x.md` keys as
 * `pi-gchat-bridge/docs/planning/x.md` — relative to `/workspace`, which is not a jj
 * repo at all, while the repository that holds the file is `/workspace/pi-gchat-bridge`,
 * one level down. Asking `/workspace` answers "not a repository"; asking the
 * conversation's own repo answers "no such path". Both are true and both are useless,
 * which is why the comment was refused with *not a file in any repository this
 * conversation can see*.
 *
 * So the key is turned into absolute paths first — one per root it could have been
 * written against — and each is resolved by asking jj. That order matters: `jj root` is
 * what finds the repository, wherever the root happens to sit relative to it.
 */
/**
 * The other conversations' artifact directories, beside this one.
 *
 * A reviewer is asked to comment on somebody else's work, and that work is a clone in *their*
 * conversation's directory — so a comment has to be able to resolve a file there, not only in
 * this conversation's own repository.
 *
 * **This is the whole boundary, and it is deliberately a wide one.** Anything under
 * `artifacts/conversation/` is reachable by any conversation: a single-tenant deployment where
 * every conversation belongs to the same person, which is what this bridge is for. Two people
 * sharing a bridge would want an allowlist here instead — a reviewer may only reach the
 * conversation that asked it — and that is the change to make if this ever stops being one
 * person's bridge.
 */
async function siblingConversationDirs(parent: string | undefined, repo: string | undefined): Promise<string[]> {
  // The parent directory, whether or not this conversation has an entry in it yet. Deriving it
  // from `repo` alone made a conversation with no artifacts of its own unable to see anybody
  // else's — which is every reviewer, because a reviewer produces no files.
  const dir = parent ?? (repo === undefined ? undefined : path.dirname(path.resolve(repo)));
  if (dir === undefined) return [];
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    const candidate = path.join(dir, name);
    if (repo !== undefined && path.resolve(candidate) === path.resolve(repo)) continue;
    try {
      if (!(await fs.stat(candidate)).isDirectory()) continue;
    } catch {
      continue;
    }
    out.push(candidate);
  }
  return out;
}

async function locateInHistory(
  key: string,
  repo: string,
  roots: readonly string[],
  siblings: readonly string[] = [],
  revision?: string,
): Promise<{ repo: string; path: string } | undefined> {
  if (key === "") return undefined;
  // Longest root first: a file under the artifacts directory is inside `PI_CWD` too,
  // and only the longest root names it the way the viewer did. The conversation
  // directory and its parent are roots in the same sense — the artifacts directory
  // roots its own keys (`conversation/7/a.sh`) at `conversation/`.
  const bases = [...roots].sort((a, b) => b.length - a.length);
  bases.push(path.dirname(repo), repo);
  const absolutes = path.isAbsolute(key) ? [key] : [...new Set(bases.map((base) => path.join(base, key)))];

  // **The siblings are a last resort, not the first thing tried.**
  //
  // They exist for a key that does not say which conversation it belongs to — a bare
  // filename, or one the caller spelled against some other base. Most keys do say:
  // `conversation/117861/skills/foo` names 117861, and an absolute path names it in its
  // first component under the artifacts directory. Asking all of them first was measured
  // at 141 directories, ~0.13 s of `jj` per directory on this machine, for a single
  // commented file — which is what made the comments route hang rather than merely crawl.
  //
  // So: the conversation's own repository, then any directory the key itself names by an
  // absolute reading, then the siblings only if none of that answered. A key that names
  // its conversation never pays for the scan.
  const named = new Set<string>();
  for (const absolute of absolutes) {
    // Every ancestor of an absolute reading is a directory the key may point into; the
    // deepest is the repository itself in the ordinary case.
    named.add(path.dirname(absolute));
  }
  const direct = [repo, ...named];
  const tried = new Set<string>();

  // The conversation's own repository is tried first: it is the one the viewer meant
  // when it holds the file, and every other answer is only interesting when it does not.
  //
  // Three phases, cheapest first, and the expensive one is only reached when the key did
  // not name its own conversation: the conversation's repository and the directories the
  // key itself points into; then, only for a key nothing else could place, the siblings.
  const attempt = async (dirs: readonly string[]): Promise<{ repo: string; path: string } | undefined> => {
    for (const dir of dirs) {
      if (tried.has(path.resolve(dir))) continue;
      tried.add(path.resolve(dir));
      for (const absolute of absolutes) {
        const relative = await repoRelativePath(dir, absolute, revision).catch(() => undefined);
        if (relative !== undefined) return { repo: dir, path: relative };
      }
    }
    return undefined;
  };

  const placed = await attempt(direct);
  if (placed !== undefined) return placed;
  return attempt(siblings);
}

export function inProcessSessionHost(options: InProcessOptions): SessionHost {
  const { host } = options;

  /**
   * One conversation's artifacts, as the viewer lists them.
   *
   * A named function rather than a method body because two callers need the same
   * answer: the seam's `artifacts()`, and the revision pins written after a turn —
   * a pin's key has to be the key this list would have given, or the pin opens
   * nothing. Deriving it twice from two root sets is how the two came to disagree.
   */
  async function listArtifacts(conversationId: number): Promise<readonly ArtifactFile[] | undefined> {
    const conversation = await conversationOf(conversationId);
    if (!conversation) return undefined;
    const opened = await conversation.viewState(host.context);
    try {
      const entries = (opened.value as { entries?: unknown }).entries ?? [];
      const derived = deriveArtifacts(entries as readonly ArtifactEntryLike[], options.roots);
      // Plus whatever the filesystem saw change during this conversation's
      // turns: `bash` edits leave no path in the transcript to derive from.
      // `presentArtifacts`: a file the transcript names may since have been renamed
      // or deleted, and offering it is offering a 404.
      const merged = presentArtifacts(
        mergeArtifacts(derived, await host.observedFiles(conversationId), options.roots),
      );
      // Last, because an addition or a removal is authored: something inferred should have
      // found the file and did not, or a person decided it does not belong.
      return options.withOverrides
        ? await options.withOverrides(conversationId, merged)
        : merged;
    } finally {
      opened.dispose();
    }
  }

  // 0 = no cap: whoever built the seam decided unbounded tool runs are their
  // problem. The bridge passes `config.steerWaitMs`, so the cap is on there.
  const steerWaitMs = options.steerWaitMs ?? 0;

  // The seam takes an `AbortSignal`; the harness takes a chord context. Until
  // the harness accepts a signal, it is accepted at the boundary and unused here,
  // rather than leaking `Context` into every adapter signature (decision D8).
  const conversationOf = (conversationId: number) =>
    host.harness.conversation(conversationId as unknown as ConversationId, host.context);

  // --- shared view attachments ------------------------------------------------
  //
  // `viewState()` hands back an `AttachedReplicatedState`, whose `dispose()` "releases the
  // source attachment" once. Two adapters watching one conversation need two *listeners* but
  // only one source, and releasing that source from whichever viewer left first stopped frames
  // for whoever stayed. So the source is opened once per conversation here and released when
  // the last listener goes.
  //
  // This is what makes a second web adapter safe: with one viewer the behaviour is identical --
  // open on first attach, release on detach -- and with two, neither can silence the other.
  type OpenedView = Awaited<ReturnType<NonNullable<Awaited<ReturnType<typeof conversationOf>>>['viewState']>>;
  const viewAttachments = new Map<number, { opened: OpenedView; listeners: Set<(value: unknown) => void> }>();
  const viewOpening = new Map<number, Promise<OpenedView>>();

  async function sharedView(
    conversationId: number,
    conversation: NonNullable<Awaited<ReturnType<typeof conversationOf>>>,
  ): Promise<OpenedView> {
    const existing = viewAttachments.get(conversationId);
    if (existing) return existing.opened;
    // Two attaches racing the first open must share one source, or the loser would leak a second.
    const pending = viewOpening.get(conversationId);
    if (pending) return pending;
    const opening = (async () => {
      const opened = await conversation.viewState(host.context);
      viewAttachments.set(conversationId, { opened, listeners: new Set() });
      viewOpening.delete(conversationId);
      return opened;
    })();
    viewOpening.set(conversationId, opening);
    return opening;
  }

  function sharedListeners(conversationId: number): Set<(value: unknown) => void> {
    const entry = viewAttachments.get(conversationId);
    if (entry === undefined) throw new Error(`no view attachment for conversation ${conversationId}`);
    return entry.listeners;
  }

  function releaseView(conversationId: number): void {
    const entry = viewAttachments.get(conversationId);
    if (entry === undefined) return;
    viewAttachments.delete(conversationId);
    entry.opened.dispose();
  }

  const named = (name: string, binding: {
    conversationId: number;
    model: string;
    thinking?: string;
    name?: string;
    createdAt: number;
    updatedAt?: number;
    preview?: string;
  }): NamedConversation => ({
    conversationId: binding.conversationId,
    name,
    ...(binding.name === undefined ? {} : { label: binding.name }),
    model: binding.model,
    ...(binding.thinking === undefined ? {} : { thinking: binding.thinking }),
    createdAt: binding.createdAt,
    lastActivityAt: binding.updatedAt ?? binding.createdAt,
    ...(binding.preview === undefined ? {} : { preview: binding.preview }),
    surface: surfaceOfKey(name),
  });

  /**
   * The seam's `AgentConfig` as the host's `AgentChange`.
   *
   * One place, because `create` and `getOrCreate` must build the *same* config or a conversation
   * created by one and re-asked by the other would differ in ways nobody would think to check — the
   * thinking-level cast in particular, which is the seam's `string` meeting pi's union.
   */
  const agentChange = (agent: AgentConfig): CreateAgent => ({
    model: agent.model,
    ...(agent.thinkingLevel === undefined
      ? {}
      : { thinkingLevel: agent.thinkingLevel as NonNullable<AgentChange["thinkingLevel"]> }),
    ...(agent.cwd === undefined ? {} : { cwd: agent.cwd }),
    ...(agent.tools === undefined ? {} : { tools: agent.tools }),
  });

  /**
   * Note what the turn changed, once it has settled.
   *
   * `awaitSubmission` is the only hook that fires for both surfaces — Chat and
   * web both submit and forget — so it is where the observation hangs. Concurrent
   * turns each walk with their own start time; a file two of them touched shows
   * up in both, which is true.
   */
  async function observeFiles(
    conversationId: number,
    submissionId: number,
    startedAt: number,
  ): Promise<void> {
    try {
      const settled = await host.awaitSubmission(submissionId);
      // A provider failure is the one outcome worth recording about the *bridge*
      // rather than about the conversation. It is noted here because this is the
      // single place both surfaces pass through: Chat and web both submit and
      // forget, so a surface that never learns why its turn died is the norm.
      noteModelFailure(conversationId, submissionId, settled, Date.now() - startedAt);
      // The walk runs first, deliberately. `commitTurn` writes into `.jj/`, which
      // the walk already skips, but ordering it this way means no harness write
      // can ever be picked up as a file the turn produced.
      //
      // This conversation's own artifact directory is carved back out of the skip
      // list: it sits under the (skipped) artifacts root, and a file the turn made
      // there with `bash` — a clone, a `sed -i`, a generated screenshot — is a file
      // the drawer should show. Nothing else under that root is allowed through, so
      // another conversation's turn and a deploy stay out.
      const ownRepo = options.artifactRepoFor?.(conversationId);
      const changed = await filesChangedSince(options.roots, startedAt, {
        skip: options.skipRoots ?? [],
        allow: ownRepo === undefined ? [] : [ownRepo],
      });
      await host.recordObservedFiles(conversationId, changed);
    } catch (error) {
      // A missing artifact list is a small loss; a crashed host is not.
      options.onObserveError?.(error);
    }

    // Committing the turn is separate from observing it: an observation failure
    // must not cost the revision, and a broken repository must not cost the
    // artifact list. Each is wrapped on its own for that reason.
    const repo = options.artifactRepoFor?.(conversationId);
    if (repo) {
      try {
        const revision = await commitTurn(repo, submissionId);
        if (revision !== undefined) {
          // Which files the revision holds, so a reopened conversation can show
          // the version it produced rather than whatever the path says today.
          // Recorded here rather than derived later: "which revision changed this
          // file" is a diff question, and the answer is free at this moment.
          const files = await changedFiles(repo, revision).catch(() => [] as string[]);
          // The key has to be *the one the artifact origin serves*, or the pin opens
          // nothing and a comment on the same text is refused for naming a file the
          // origin does not have. The origin keys files from this conversation's own
          // artifact list, so that list — not the root list, which is a different and
          // narrower question — is what decides. A file the list does not know keeps
          // its repository path: unservable, but named honestly.
          const listed = await listArtifacts(conversationId).catch(() => undefined);
          const keyOf = (file: string): string => {
            const absolute = path.isAbsolute(file) ? file : path.resolve(repo, file);
            const match = listed?.find((candidate: ArtifactFile) => candidate.path === absolute);
            return match?.key ?? artifactKeyForPath(repo, undefined, file);
          };
          const at = Date.now();
          const pins: ArtifactRevision[] = files.map((file) => ({
            file: keyOf(file),
            changeId: revision,
            submissionId,
            at,
          }));
          await host.recordRevisions(conversationId, pins);
        }
      } catch (error) {
        options.onObserveError?.(error);
      }
    }
  }

  /**
   * Record a provider failure, or clear one when the turn succeeded.
   *
   * Fire-and-forget: bookkeeping about a failure must never turn a failed turn
   * into a thrown one, and the notice the user sees is not allowed to wait on a
   * document write. A conversation's model identifies the provider; when it
   * cannot be found the failure is recorded under `unknown` rather than dropped,
   * because "something failed and we don't know where" is still better than the
   * silence this replaces.
   */
  function noteModelFailure(
    conversationId: number,
    submissionId: number,
    settled: { status: string; reason?: string; detail?: unknown },
    turnMs: number,
  ): void {
    void (async () => {
      try {
        const info = await host.conversationState(conversationId);
        const provider = info?.provider ?? providerOf(info?.model) ?? "unknown";
        if (settled.status === "done") {
          await host.clearModelFailure(provider);
          return;
        }
        const failure = classifyModelFailure(settled.reason, settled.detail);
        // A harness/preparation fault must be visible, but is not a provider outage.
        // Keep provider-health bookkeeping separate from transcript notices.
        const harnessFault = settled.reason === "faulted";
        if (!failure && !harnessFault) return;
        if (failure) {
          await host.recordModelFailure(provider, failure, {
            reason: settled.reason ?? "model_error",
            conversationId,
          });
        }
        // The explanation goes into the transcript as the reply to the prompt, so the
        // surface that asked shows it. Without this a provider outage is silence on the
        // web page: the spin stops, no answer arrives, and nothing says why. Chat has its
        // own notice in `chat-handler`, but that code is not on the web path — writing
        // the entry here is what covers both.
        await host
          .writeFailureNotice(
            conversationId,
            submissionId,
            failureNotice(settled.status, settled.reason, turnMs, settled.detail),
            harnessFault ? "harness_error" : "model_error",
          )
          .catch(() => undefined);
      } catch {
        // Observing is best-effort; see `onObserveError`.
      }
    })();
  }

  return {
    async info(): Promise<HostInfo> {
      return { dbPath: host.dbPath, cwd: host.cwdPath, startedAt: Date.now() };
    },

    async list(options?: { limit?: number; offset?: number }): Promise<NamedConversation[]> {
      // Ordered and paged by the host: "recently used" is a fact about the store,
      // and an adapter cannot see `updatedAt` without reading every binding.
      const rows = await host.recentConversations({
        ...(options?.limit === undefined ? {} : { limit: options.limit }),
        ...(options?.offset === undefined ? {} : { offset: options.offset }),
      });
      return rows.map((binding) => named(binding.chatKey, binding));
    },

    async listPage(options: ConversationPageOptions): Promise<ConversationPage> {
      const page = await host.recentConversationPage(options);
      return { ...page, items: page.items.map((binding) => named(binding.chatKey, binding)) };
    },

    async resolve(name: string): Promise<NamedConversation | undefined> {
      const binding = await host.bindingFor(name);
      return binding === undefined ? undefined : named(name, binding);
    },

    async getOrCreate(name: string, agent: AgentConfig): Promise<NamedConversation> {
      const bound = await host.conversationFor(name, agentChange(agent));
      return named(name, bound.binding);
    },

    async history(
      conversationId: number,
      options?: { limit?: number; offset?: number },
    ): Promise<readonly TranscriptMessage[] | undefined> {
      return host.history(conversationId, options?.limit, options?.offset);
    },

    async image(
      conversationId: number,
      entryId: number,
      index: number,
    ): Promise<{ mimeType: string; data: string } | undefined> {
      return host.image(conversationId, entryId, index);
    },

    async exists(conversationId: number): Promise<boolean> {
      return host.exists(conversationId);
    },

    async busy(conversationId: number): Promise<boolean> {
      return host.busy(conversationId);
    },

    async snapshot(conversationId: number): Promise<ProjectedView | undefined> {
      const conversation = await conversationOf(conversationId);
      if (!conversation) return undefined;
      const opened = await conversation.viewState(host.context);
      try {
        return projectView(opened.value as unknown as ViewLike);
      } finally {
        opened.dispose();
      }
    },

    async attach(
      conversationId: number,
      onFrame: (view: ProjectedView) => void,
    ): Promise<ViewHandle | undefined> {
      const conversation = await conversationOf(conversationId);
      if (!conversation) return undefined;
      const opened = await sharedView(conversationId, conversation);
      let attached = true;
      // The listener is this viewer's own; only the *source attachment* is shared. That is the
      // distinction `dispose()` blurs: it releases the source once, so releasing it from one
      // viewer stops frames for every other viewer of the same conversation.
      const listeners = sharedListeners(conversationId);
      const listener = (value: unknown) => {
        if (!attached) return;
        onFrame(projectView(value as unknown as ViewLike));
      };
      listeners.add(listener);
      opened.subscribe(listener);
      // The current state as the first frame, which is what the seam promises. It is emitted *after*
      // subscribing so a frame that arrives during the attach is not lost — a later frame supersedes
      // this paint, and a frame is a whole snapshot, so painting this one over a newer commit costs
      // one redundant repaint rather than a wrong screen. (An earlier comment here claimed the
      // opposite ordering was what made it safe; both implementations have always subscribed first,
      // which is the ordering that cannot *drop* anything.)
      const snapshot = projectView(opened.value as unknown as ViewLike);
      onFrame(snapshot);
      return {
        snapshot,
        detach() {
          if (!attached) return;
          attached = false;
          listeners.delete(listener);
          // The source goes only when the last viewer has: with one adapter that is the same
          // moment as before, and with two it is the moment that was missing.
          if (listeners.size === 0) releaseView(conversationId);
        },
      };
    },

    artifacts: listArtifacts,

    async comments(conversationId: number): Promise<readonly CommentView[] | undefined> {
      const conversation = await conversationOf(conversationId);
      if (!conversation) return undefined;
      const stored = await host.comments(conversationId);
      const repo = options.artifactRepoFor?.(conversationId);
      // Share reads by repository, immutable snapshot and file within this request.
      // Ten comments on the same source pay for one annotate, including cached failures;
      // different repositories or snapshots never share evidence. Unreadable sources orphan
      // their comments rather than failing the request.
      const annotated = new Map<string, Promise<readonly AnnotatedLine[] | undefined>>();
      const resolvedSnapshots = new Map<string, ReturnType<typeof reviewSnapshot>>();
      const diffs = new Map<string, Promise<Awaited<ReturnType<typeof revisionDiff>> | undefined>>();
      const annotateAt = (repo: string, revision: string, file: string) => {
        const key = JSON.stringify([repo, revision, file]);
        if (!annotated.has(key)) annotated.set(key, annotate(repo, revision, file).catch(() => undefined));
        return annotated.get(key)!;
      };
      const diffAt = (repo: string, from: string, to: string) => {
        const key = JSON.stringify([repo, from, to]);
        if (!diffs.has(key)) diffs.set(key, revisionDiff(repo, from, to).catch(() => undefined));
        return diffs.get(key)!;
      };
      const located = new Map<string, { repo: string; path: string }>();
      const snapshots = new Map<string, string>();
      const linesForComment = new Map<string, readonly AnnotatedLine[]>();
      if (repo !== undefined) {
        // **No search.** A comment names its repository now, so the file is at a known place:
        // `comment.repo` and `comment.file`, already relative to it. The scan this replaces —
        // every sibling directory, three `jj` spawns each — is what made this route hang.
        //
        // A comment without one is skipped, not guessed at. It predates the `repo` field, and
        // the only way to place it is to try every repository in turn; doing that on every read
        // would be paying permanently for a handful of old records. The pane shows it with no
        // position, which is what it already did for a file it could not find.
        for (const comment of stored) {
          const where = comment.repo;
          if (where === undefined || where === "") continue;
          try {
            located.set(comment.id, { repo: where, path: comment.file });
            // **At the comment's own revision, not `@`.** A finding is about a line in the
            // revision it was written against; annotating the working copy re-pins it whenever
            // the author commits, so a thread would silently drift onto different code. `@`
            // stays the fallback for a comment that named no revision — a person pointing at
            // what they are looking at.
            const key = JSON.stringify([where, comment.atRevision]);
            if (!resolvedSnapshots.has(key)) resolvedSnapshots.set(key, reviewSnapshot(where, comment.atRevision));
            const snapshot = await resolvedSnapshots.get(key);
            if (!snapshot) continue;
            snapshots.set(comment.id, snapshot.commitId);
            linesForComment.set(comment.id, await annotateAt(where, snapshot.commitId, comment.file) ?? []);
          } catch {
            // Orphaned: the anchor is still recorded, the position is not.
          }
        }
      }
      const classified = await reanchorAll(
        repo,
        // Comments on a picture are not `StoredComment`s that `classifyComments` can
        // type as line comments: the two shapes differ in exactly one field, which is
        // the whole point — a rectangle is not an anchor. The cast is the seam between
        // two structs that are otherwise identical, not a lie about what is in them.
        stored.flatMap((comment) => classifyComments([comment as ArtifactComment],
          new Map([[comment.file, linesForComment.get(comment.id) ?? []]]))),
        stored,
        located,
        snapshots,
        annotateAt,
        diffAt,
      );
      return classified.map((comment) => ({
        id: comment.id,
        file: comment.file,
        anchors: comment.anchors,
        ...(comment.region === undefined ? {} : { region: comment.region }),
        ...(comment.quote === undefined ? {} : { quote: comment.quote }),
        ...(comment.charStart === undefined ? {} : { charStart: comment.charStart }),
        ...(comment.charEnd === undefined ? {} : { charEnd: comment.charEnd }),
        ...(comment.occurrence === undefined ? {} : { occurrence: comment.occurrence }),
        text: comment.text,
        at: comment.at,
        ...(comment.author === undefined ? {} : { author: comment.author }),
        ...(comment.resolved === undefined ? {} : { resolved: comment.resolved }),
        state: comment.state,
        positions: comment.positions,
        ...(comment.successor === undefined ? {} : { successor: comment.successor }),
        ...(comment.atRevision === undefined ? {} : { atRevision: comment.atRevision }),
        ...(comment.atCommit === undefined ? {} : { atCommit: comment.atCommit }),
        ...(comment.submissions === undefined ? {} : { submissions: comment.submissions }),
        ...(comment.replies === undefined ? {} : { replies: comment.replies }),
      }));
    },

    async addComment(conversationId: number, input: CommentInput): Promise<{ comment: CommentView } | { error: string }> {
      const text = input.text.trim();
      if (text === "") return { error: "empty comment" };
      if (text.length > MAX_COMMENT_CHARS) {
        return { error: `comment is longer than ${MAX_COMMENT_CHARS} characters` };
      }
      const repo = options.artifactRepoFor?.(conversationId);
      const snapshotError = {
        error: `Cannot resolve revision ${JSON.stringify(input.revision ?? "@ (current source)")} to one commit. ` +
          "Re-read the change and pass its full commit SHA.",
      };
      // A conversation with no repository of its own can still comment, if the file lives in
      // another conversation's: a reviewer is given no artifacts of its own, and refusing here
      // was the whole reason a reviewer could never anchor a finding. What is *not* possible is
      // a deployment with no version control at all — that is the case this refusal is for, and
      // the check is whether the artifacts directory is configured rather than whether this
      // conversation has an entry in it yet.
      const siblings = await siblingConversationDirs(options.conversationReposDir, repo);
      if (repo === undefined && siblings.length === 0) {
        return { error: "artifacts are not version controlled in this deployment" };
      }
      const conversation = await conversationOf(conversationId);
      if (!conversation) return { error: `no such conversation: ${conversationId}` };

      // A comment on part of a picture takes a different road, and it has to start
      // here: a picture has no lines for jj to annotate, so everything below is about
      // a position that does not exist. The rectangle is measured by the document that
      // drew the picture (the only party that knows how screen pixels map onto the
      // file's), and checked here rather than trusted — a rectangle off the picture, or
      // a tap wearing a rectangle's clothes, is refused with a reason rather than
      // stored as an anchor nobody can act on.
      if (input.selection.region !== undefined) {
        const region = normalizeRegion(input.selection.region);
        if (region === undefined) {
          return { error: "that selection is not a rectangle inside the picture; drag across part of it and try again" };
        }
        const id = newCommentId();
        // Regions have no line anchors, but an explicit review repository/snapshot still
        // describes their provenance; fall back to the conversation's repository otherwise.
        const sourceRepo = input.repo ?? repo;
        const snapshot = sourceRepo === undefined ? undefined : await reviewSnapshot(sourceRepo, input.revision);
        if (input.revision && !snapshot) return snapshotError;
        const atRevision = snapshot?.changeId;
        const atCommit = snapshot?.commitId;
        const atFingerprint = atCommit === undefined || sourceRepo === undefined
          ? undefined
          : await contentFingerprint(sourceRepo, atCommit).catch(() => undefined);
        const stored = {
          id,
          repo: input.repo,
          file: input.file,
          // No anchors, and that is the point: there is nothing in the file's *history*
          // for a rectangle to belong to. Liveness for an image comment is the picture's
          // dimensions, not a revision's line numbers.
          anchors: [],
          region,
          text,
          at: Date.now(),
          // Always stated: a comment with no author is one the pane cannot attribute,
          // and the reviewer and the asking agent would read as the same writer.
          author: input.author ?? "user",
          // Writing subscribes: this conversation is told about the thread's replies.
          subscribers: [String(conversationId)],
          ...(atRevision === undefined ? {} : { atRevision }),
          ...(atCommit === undefined ? {} : { atCommit }),
          ...(atFingerprint === undefined ? {} : { atFingerprint }),
        };
        // **The only write.** `addDraftComment` used to store the comment *as well* — its
        // unanchored version, after this had stored the anchored one — and every review finding
        // existed twice, one copy of each kind, with nothing saying which was which. The seam
        // stores what it returns, and the caller does not store again.
        await host.addComment(conversationId, stored);
        return { comment: { ...stored, state: "visible", positions: [] } };
      }

      // A comment on the *file itself* — no rectangle, no line, no quote.
      //
      // This is what pressing the comment button without selecting anything means, and
      // it has to be recorded rather than refused: "this file, as a whole" is a real
      // thing to say about a document, and it was previously the one position a reviewer
      // could not express. It carries no anchors, so `classifyComments` reports it
      // visible for as long as the file exists — there is nothing that could drift.
      //
      // Checked after the region branch, because a selection that *looks* empty but
      // carries a rectangle is a region comment with a bad rectangle, and that deserves
      // its own refusal rather than silently becoming a whole-file note.
      if (
        input.selection.region === undefined &&
        input.selection.line === undefined &&
        (input.selection.quote === undefined || input.selection.quote.trim() === "")
      ) {
        const id = newCommentId();
        // Whole-file notes retain the same snapshot provenance as line comments.
        const sourceRepo = input.repo ?? repo;
        const snapshot = sourceRepo === undefined ? undefined : await reviewSnapshot(sourceRepo, input.revision);
        if (input.revision && !snapshot) return snapshotError;
        const atRevision = snapshot?.changeId;
        const atCommit = snapshot?.commitId;
        const atFingerprint = atCommit === undefined || sourceRepo === undefined
          ? undefined
          : await contentFingerprint(sourceRepo, atCommit).catch(() => undefined);
        const stored = {
          id,
          repo: input.repo,
          file: input.file,
          anchors: [],
          text,
          at: Date.now(),
          // Always stated: a comment with no author is one the pane cannot attribute,
          // and the reviewer and the asking agent would read as the same writer.
          author: input.author ?? "user",
          // Writing subscribes: this conversation is told about the thread's replies.
          subscribers: [String(conversationId)],
          ...(atRevision === undefined ? {} : { atRevision }),
          ...(atCommit === undefined ? {} : { atCommit }),
          ...(atFingerprint === undefined ? {} : { atFingerprint }),
        };
        // Stored, like the other two branches. It was built and returned un-stored, so a
        // whole-file note was acknowledged and then vanished — the one shape of comment with no
        // anchors was also the one that never reached the record.
        await host.addComment(conversationId, stored);
        return { comment: { ...stored, state: "visible", positions: [] } };
      }

      // The annotation is the authority: the viewer says which lines a person
      // dragged across, and this decides which revisions those lines came from
      // and what they said. A stale viewer gets a refusal.
      //
      // The file has to be *in* the repository for any of that to mean anything,
      // and the key a viewer sends is not the path jj wants, so the conversion can
      // refuse. That refusal is the comment being wrong, and it says so, rather
      // than annotating a path that happens to exist somewhere else.
      // **The repository the caller named, not the conversation's own.** A comment states its
      // repository so that placing it is a lookup rather than a search — that is what `--repo`
      // is for, and `addDraftComment` refuses a comment without one. Passing `repo` here anyway
      // read the field, validated it, stored the comment under it, and then searched the
      // conversation's directory for the file instead: the one input that could have answered
      // the question directly was the one dropped, and the search that remained looked in a
      // directory that does not hold the reviewed clone.
      //
      // `repo` stays the fallback, because a person commenting from the pane sends no repository
      // — they are looking at the conversation's own artifacts, and that is unambiguous.
      // Pin before manifest lookup as well: a reviewed file may already be deleted at HEAD.
      const requestedSnapshot = input.repo ? await reviewSnapshot(input.repo, input.revision) : undefined;
      if (input.repo && !requestedSnapshot) return snapshotError;
      const found = await locateInHistory(
        input.file,
        input.repo ?? repo ?? "",
        options.roots,
        await siblingConversationDirs(options.conversationReposDir, repo),
        requestedSnapshot?.commitId ?? input.revision,
      );
      if (found === undefined) {
        return { error: `cannot annotate ${input.file}: it is not a file in any repository this conversation can see` };
      }
      // **Anchor against the revision asked for, not the working copy.** A review covers a
      // revision — often not the tip, because a series is a stack — and the line numbers in the
      // request are that revision's. Annotating `@` made every finding land wherever the working
      // copy's edit put that number: a review of commit 3 in a seven-commit series anchored its
      // findings onto whatever line 51 meant *now*. `@` stays the default for a comment with no
      // revision, which is a person pointing at what they are looking at.
      const snapshot = requestedSnapshot ?? await reviewSnapshot(found.repo, input.revision);
      if (!snapshot) return snapshotError;
      let lines: AnnotatedLine[];
      try {
        lines = await annotate(found.repo, snapshot.commitId, found.path);
      } catch (error) {
        return { error: `cannot annotate ${input.file}: ${(error as Error).message}` };
      }
      // A rendered document reports text, not line numbers: a paragraph is not a
      // line. So the source — which the annotation already carries — is searched
      // for that text, and the *host* decides where the anchor goes. The client
      // never supplies a position it could get wrong.
      let selection = input.selection;
      if (selection.line === undefined) {
        const source = lines.map((line) => line.content).join("\n");
        if (!selection.quote) return { error: "a selection needs a line, or a quote" };
        const span = deriveQuoteSelection(source, selection.quote, selection.occurrence ?? 0);
        if (!span) {
          return {
            error: "that text could not be located in the file; select within a line and try again",
          };
        }
        selection = { ...selection, ...selectionFromOffsets(source, span.start, span.end) };
      }

      const anchored = anchorsForSelection(lines, selection);
      if ("error" in anchored) return anchored;

      // Two quotes, one comment. The *anchor* addresses source text, which is
      // what jj annotates; the quote is what the reader actually selected, which
      // is what the rendered view searches for when it paints its own highlight
      // and what the model should see. For a source selection they are the same
      // string; for a rendered one they differ by markup, and swapping them would
      // make the highlight impossible to find.
      const shown = selection.quote?.trim();
      const quote = shown === undefined || shown === "" ? anchored.quote : shown.slice(0, 400);

      const id = newCommentId();
      // The revision this comment is written *against*, recorded now: it is the one
      // fact that lets a later edit be mapped instead of guessed at. Best-effort —
      // a repository that cannot answer is a lost mapping, not a lost comment.
      // The repository this file was *found* in, which may be another conversation's: a finding
      // about a reviewer's subject belongs to the author's history, not the reviewer's.
      const atRevision = snapshot.changeId;
      const atCommit = snapshot.commitId;
      const atFingerprint = await contentFingerprint(found.repo, atCommit).catch(() => undefined);
      const stored = {
        id,
        repo: found.repo,
        file: input.file,
        anchors: anchored.anchors,
        ...(quote === undefined || quote === "" ? {} : { quote }),
        ...(anchored.charStart === undefined ? {} : { charStart: anchored.charStart }),
        ...(anchored.charEnd === undefined ? {} : { charEnd: anchored.charEnd }),
        ...(selection.occurrence === undefined ? {} : { occurrence: selection.occurrence }),
        text,
        at: Date.now(),
        // Always stated, for the reason the other two say: an unattributed comment
        // cannot tell the reviewer from the asking agent.
        author: input.author ?? "user",
        // Writing subscribes: this conversation is told about the thread's replies.
        subscribers: [String(conversationId)],
        atRevision,
        atCommit,
        ...(atFingerprint === undefined ? {} : { atFingerprint }),
      };
      await host.addComment(conversationId, stored);
      // The new comment is live by construction — the anchors came from the
      // annotation it was just written against — so the positions are known
      // without a second annotate.
      return {
        comment: {
          ...stored,
          state: "visible",
          positions: anchored.anchors.map((anchor) => {
            const line = lines.find(
              (candidate) =>
                candidate.changeId === anchor.changeId && candidate.originalLine === anchor.originalLine,
            );
            return line?.line ?? anchor.originalLine;
          }),
        },
      };
    },

    /**
     * The part of a picture a comment selected, cut out of the file.
     *
     * The file is found through the conversation's own artifact *list*, not through the
     * key as a path: that list is the allow-list the viewer serves from, so a comment
     * that names something the conversation never wrote crops nothing rather than
     * reading it. The crop is the same code the artifact origin serves `?region=` with,
     * so what the drawer previews and what the model receives are the same pixels.
     */
    async cropArtifactRegion(
      conversationId: number,
      file: string,
      region: CommentRegion,
    ): Promise<CroppedImage | undefined> {
      const files = await listArtifacts(conversationId);
      const artifact = files?.find((candidate) => candidate.key === file);
      if (artifact === undefined) return undefined;

      // A PDF's rectangle is a rectangle of one *page*, so the page is rendered first
      // and the crop is cut from that picture — the same two steps the artifact origin
      // takes for `?page=N&png&region=`. Cropping the file's bytes directly would cut
      // into compressed document structure.
      let source: { bytes: Buffer; type: string };
      if (isPdf(artifact.key)) {
        const rendered = await renderPdfPage(artifact.path, region.page ?? 1);
        if (rendered === undefined) return undefined;
        source = { bytes: rendered.bytes, type: "image/png" };
      } else {
        const type = imageTypeOf(artifact.key);
        if (type === undefined) return undefined;
        source = { bytes: readArtifactBytes(artifact).bytes, type };
      }

      const cropped = cropRegion(source.bytes, source.type, { ...region, imageWidth: 0, imageHeight: 0 });
      if (cropped === undefined) return undefined;
      return {
        data: cropped.bytes.toString("base64"),
        mimeType: cropped.mimeType,
        width: cropped.width,
        height: cropped.height,
      };
    },

    async resolveComment(
      conversationId: number,
      commentId: string,
      resolved: boolean,
    ): Promise<{ changed: boolean; id: string } | { error: string }> {
      return host.setCommentResolved(conversationId, commentId, resolved);
    },

    async noteCommentSubmission(conversationId: number, commentId: string, submissionId: number): Promise<void> {
      return host.appendCommentSubmission(conversationId, commentId, submissionId);
    },

    async commentThread(conversationId: number, commentId: string): Promise<readonly CommentReply[] | undefined> {
      const stored = await host.comments(conversationId);
      const comment = stored.find((candidate) => candidate.id === commentId);
      if (!comment) return undefined;
      const exchanges: CommentReply[] = [];
      for (const submissionId of comment.submissions ?? []) {
        // A turn that is still running, or one whose answer was lost, leaves the
        // question visible and the answer absent — which is the honest shape.
        const settled = await host.awaitSubmission(submissionId).catch(() => undefined);
        const answer = settled && settled.status === "done" ? settled.text : undefined;
        exchanges.push({ kind: "answer", text: answer ?? "", submissionId });
      }
      for (const reply of comment.replies ?? []) {
        exchanges.push({
          kind: "note",
          text: reply.text,
          at: reply.at,
          ...(reply.author === undefined ? {} : { author: reply.author }),
        });
      }
      return exchanges;
    },

    async state(conversationId: number): Promise<ConversationState | undefined> {
      return host.conversationState(conversationId);
    },

    async models(): Promise<readonly ModelInfo[]> {
      return host.listModels();
    },

    async setModel(
      name: string,
      change: { provider: string; modelId: string; thinkingLevel?: string },
    ): Promise<{ model: string; thinkingLevel?: string }> {
      return host.setModel(name, change);
    },

    async create(name: string, agent: AgentConfig): Promise<NamedConversation> {
      const binding = await host.createNamed(name, agentChange(agent));
      return named(name, binding);
    },

    async bind(name: string, conversationId: number): Promise<NamedConversation | undefined> {
      const binding = await host.bind(name, conversationId);
      return binding === undefined ? undefined : named(name, binding);
    },

    async label(name: string, label: string): Promise<boolean> {
      return host.setLabel(name, label);
    },

    async awaitSubmission(submissionId: number): Promise<Settled> {
      return host.awaitSubmission(submissionId);
    },

    async submission(submissionId: number): Promise<SubmissionState> {
      return host.submissionState(submissionId);
    },

    async write(conversationId: number, entry: AdapterEntry): Promise<number> {
      return host.writeEntry(conversationId, entry);
    },

    async recordVerdict(name: string, verdict: AdapterVerdict): Promise<void> {
      return host.recordVerdict(name, verdict);
    },

    async verdict(name: string): Promise<AdapterVerdict | undefined> {
      return host.verdict(name);
    },

    async firstTurn(conversationId: number): Promise<{ userText: string; assistantText: string } | undefined> {
      return host.firstTurn(conversationId);
    },

    async compact(conversationId: number, instructions?: string): Promise<void> {
      return host.compact(conversationId, instructions);
    },

    async abort(conversationId: number): Promise<boolean> {
      return host.abort(conversationId);
    },

    async secrets(): Promise<readonly { name: string; addedBy?: string }[]> {
      return (options.secrets?.list() ?? []).map((secret) => ({
        name: secret.name,
        ...(secret.addedBy === undefined ? {} : { addedBy: secret.addedBy }),
      }));
    },

    async setSecret(name: string, value: string, addedBy: string) {
      if (!options.secrets) return { error: "no secret store is configured on this bridge" };
      try {
        options.secrets.set(name, value, addedBy);
        return { ok: true as const };
      } catch (error) {
        return { error: (error as Error).message };
      }
    },

    async removeSecret(name: string): Promise<boolean> {
      return options.secrets?.remove(name) ?? false;
    },

    async quota(): Promise<readonly ProviderQuota[]> {
      // The same check the Chat card has always used — one mechanism, two callers. It reads
      // `models.json` and calls the providers, which is why it is here and not in an adapter.
      return checkProviderQuotas(await host.listModels());
    },

    async modelFailures(): Promise<readonly ProviderFailure[]> {
      // Recorded by the failure sink, not probed: this answers "what failed lately",
      // which is answerable while the provider is unreachable — the one time it matters.
      return host.modelFailures();
    },

    async submit(conversationId: number, request: SubmitRequest): Promise<SubmitResult> {
      const conversation = await conversationOf(conversationId);
      if (!conversation) return { error: `no such conversation: ${conversationId}` };
      if (typeof request.content === "string" && request.content.trim() === "") {
        return { error: "empty message" };
      }
      // Before the turn, not after: the walk looks for files newer than this, so
      // the clock has to be read before the first command can touch anything.
      const startedAt = Date.now();
      // Before the turn, and before anything else reads this conversation's context: a notice
      // written by an older bridge poisoned the conversation it was written into, so every
      // retry died in the generation's prepare step before the provider was asked. Repairing
      // here is what makes "send it again" work again — this is the single place both surfaces
      // (Chat and the browser) admit a prompt.
      await host.repairFailureNotices(conversationId);
      const whenBusy = request.whenBusy ?? "steer";
      const submission = await conversation.submit(
        {
          type: "input",
          content: toUserInput(request.content),
          whenBusy,
          ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
          // The clip this was said into, on the entry rather than in the model's context: the
          // agent has no use for an audio id, and a reader has every use for being able to find
          // the recording. Its own kind, because `pi.` is the framework's namespace and an input
          // entry may not use it -- which is how this was found, by the harness refusing it.
          ...(request.clipId === undefined
            ? {}
            : {
                entry: {
                  kind: "app.speech-turn",
                  data: {
                    clipId: request.clipId,
                    ...(request.segment === undefined ? {} : { segment: request.segment }),
                    // Written unsettled: the words are the app's fast transcript, and nothing has
                    // checked them yet. Stage 1 confirms immediately (see `confirmSpeechTurn`);
                    // when verification arrives it is the same transition, only later.
                    state: "received",
                  },
                },
              }),
        },
        host.context,
      );
      // A steer is placed at the next boundary, and the boundary waits for the
      // round's tools. Arm the cap here, at admission, so a tool that never returns
      // costs ten seconds of waiting rather than a wedged conversation. Read the
      // status first, off the reply path: a message that was placed at once (an
      // idle conversation, or one that was already idle) has nothing to watch.
      if (whenBusy === "steer" && steerWaitMs > 0) {
        const target = { conversationId, submissionId: submission.id as unknown as number };
        void submission
          .status(host.context)
          .then((record) => {
            if (record.status !== "queued") return;
            armSteerWatch(
              {
                steerWaitMs,
                isWaiting: async () => (await submission.status(host.context)).status === "queued",
                runningTools: (id) => host.runningToolTasks(id),
                abortTask: (taskId) => host.abortTask(taskId),
                log: (message) => logger.info(message),
              },
              target,
            );
          })
          .catch((error: unknown) => {
            logger.warn(
              `[steer] could not arm the watch for submission ${target.submissionId}: ` +
                `${(error as Error).message}`,
            );
          });
      }
      // Which surface this came from, stamped against the entry the submission
      // created. `recordOrigin` finds that entry itself (it is the newest user entry
      // with no stamp), so the rule about how a submission becomes an entry stays in
      // the host instead of being re-derived by every adapter.
      if (request.origin) {
        await host
          .recordOrigin(conversationId, submission.id as unknown as number, request.origin)
          .catch(() => {});
      }
      // The turn exists now: whoever is listening for that (the activity feed, and through it a
      // long poll) hears it here rather than from whatever surface asked.
      try {
        options.onTurnStarted?.(conversationId);
      } catch {
        // A listener that throws is the listener's problem: the turn is already accepted.
      }
      // Remember that the conversation was used, and what it opened with, for the
      // recent list: a title is a model call away, and the list needs a name now.
      await host.touch(conversationId).catch(() => {});
      const firstText =
        typeof request.content === "string"
          ? request.content
          : request.content.find((part) => part.type === "text")?.text;
      if (firstText) await host.setPreview(conversationId, firstText).catch(() => {});
      // Off the reply path: the answer does not wait for a filesystem walk, and a
      // walk that fails costs a drawer entry, not a turn.
      void observeFiles(conversationId, submission.id as unknown as number, startedAt);
      return { submissionId: submission.id as unknown as number };
    },
  };
}

/**
 * Ask history where the comments that no longer resolve went.
 *
 * Annotation can prove a comment is live but not that it is dead, so an orphaned
 * note is a *question* — and one the diff can usually answer, because the usual
 * reason a line vanished is the turn the reviewer asked for. The mapping is the
 * difference between a review that ends in a list of orphans and one that follows
 * the code to where it went.
 *
 * Best-effort by construction: no repository, no recorded revision, an unreadable
 * file or a failed jj call all leave the comment exactly as annotation left it
 * (`orphaned`), because a lost mapping must never cost a lost review. One diff per
 * revision pair and one annotate per file are shared across the comments that need
 * them, so a thread of ten notes on one file is still two calls.
 */
async function reanchorAll(
  repo: string | undefined,
  classified: readonly ResolvedComment[],
  stored: readonly { id: string; file: string; atRevision?: string; atCommit?: string }[],
  located: ReadonlyMap<string, { repo: string; path: string }>,
  snapshots: ReadonlyMap<string, string>,
  annotateAt: (repo: string, revision: string, file: string) => Promise<readonly AnnotatedLine[] | undefined>,
  diffAt: (repo: string, from: string, to: string) => Promise<Awaited<ReturnType<typeof revisionDiff>> | undefined>,
): Promise<(ResolvedComment & { successor?: CommentSuccessor })[]> {
  if (repo === undefined) return [...classified];
  const out: (ResolvedComment & { successor?: CommentSuccessor })[] = [];
  for (const comment of classified) {
    const original = stored.find((candidate) => candidate.id === comment.id);
    const where = located.get(comment.id);
    const current = snapshots.get(comment.id);
    if (comment.resolved || comment.region !== undefined || comment.anchors.length === 0 || !where || !current) {
      out.push(comment);
      continue;
    }
    const atRevision = original?.atCommit ?? original?.atRevision;
    if (atRevision === undefined || atRevision === current ||
        (original?.atCommit === undefined && comment.state !== "orphaned")) {
      out.push(comment);
      continue;
    }
    // A triple may accidentally match a different line after an amendment. When we
    // have the original snapshot, always ask its diff, even if the triple matched.
    const unknown: ResolvedComment = { ...comment, state: "orphaned", positions: [] };
    const found = await reanchor({ file: comment.file, anchors: comment.anchors, atRevision }, {
      current: async () => current,
      annotate: (revision, file) => annotateAt(where.repo, revision, file),
      diff: (from, to) => diffAt(where.repo, from, to),
    }).catch(() => undefined);
    out.push(found ? { ...comment, ...placeComment(comment.anchors.length, found) } : unknown);
  }
  return out;
}

/** Re-exported so an adapter can name the model ref it passes, without the library. */
export type { AgentConfig, NamedConversation, SessionHost } from "./api.js";
export { parseModel };
