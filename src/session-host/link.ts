/**
 * `SessionHost` over a chord link: the session host in one process, adapters in
 * others.
 *
 * Two halves, both thin:
 *
 *   - `serveSessionHost(seam)` publishes an *existing* in-process `SessionHost` as
 *     chord objects. Nothing about the host changes; the objects are an adapter
 *     over it.
 *   - `linkSessionHost(clientHost)` is the same interface, implemented by calls
 *     and state subscriptions on the other side of the link.
 *
 * The two spikes behind this (`docs/session-host-api.md`, S5) settled the design:
 * a conversation's *view* is replicated state — snapshot then deltas, one
 * reference per viewer, disposed when the last one releases — and actions are
 * ordinary method calls. That is why `attach` needs no callback plumbing: chord
 * has been doing it all along.
 *
 * **What crosses is what a running adapter calls**, and this file is the record of that rule working
 * in both directions. The settings group — `state`, `models`, `setModel`, `bind`, `label`, `compact`,
 * `abort` — was published the day the command surface started calling it, because a `/status` or
 * `/model` typed into a web conversation is an adapter calling the seam. `unbind`, which nothing
 * called, was deleted rather than published. `awaitSubmission` was on the wrong side of the same line
 * for a while: the Chat adapter words its failure notices from a settled turn, so it crosses.
 *
 * Nothing in this module throws "not published over the link yet" any more, and there is no list of
 * operations waiting for a consumer here — `api.ts` is the whole contract, and a method on it that
 * this file does not implement would not compile.
 *
 * Two constraints that cost real debugging and are easy to walk into again:
 *
 *   1. **The two libraries' contexts are not interchangeable.** pi-durable wants
 *      a context carrying its telemetry adapter; chord wants one carrying a span.
 *      Every pi-durable call here uses `BACKGROUND_CONTEXT`; every chord state
 *      write uses the call's own `ctx`.
 *   2. **The IPC channel belongs to `ipcLink`.** Anything else written to
 *      `process.send` is parsed as link frames.
 */
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  arr,
  bool,
  createHost,
  defineFacet,
  hostKind,
  int,
  isChordError,
  method,
  nul,
  num,
  obj,
  oneOf,
  opt,
  remote,
  str,
  union,
  unknown,
  type Ctx,
  type Host,
  type HostError,
  type Link,
  type Principal,
  type Reference,
  type Static,
} from "@earendil-works/chord";

import { logger } from "../logger.js";
import type {
  AgentConfig,
  CommentInput,
  CommentRegion,
  CommentReply,
  CommentView,
  CroppedImage,
  TranscriptMessage,
  AdapterEntry,
  AdapterVerdict,
  ConversationPageOptions,
  HostInfo,
  ModelInfo,
  NamedConversation,
  ProviderFailure,
  ProviderQuota,
  SessionHost,
  Settled,
  SubmissionState,
  SubmitRequest,
  SubmitResult,
  ViewHandle,
} from "./api.js";
import type { ArtifactFile } from "../durable/artifacts.js";
import type { ProjectedView } from "./projection.js";

/** The chord host name every contract in this file points at. */
export const SESSION_HOST_NAME = "session-host";

/** A principal as Chord 1.10 requires: plain JSON with a kind. */
export function sessionPrincipal(kind: string): Principal {
  return { kind };
}

/** The host kind those contracts' `hostAddress` returns. */
const SessionHostKind = hostKind(SESSION_HOST_NAME);
const sessionHostAddress = () => SessionHostKind();

/**
 * How long a quiet link may stay open before a keepalive closes it.
 *
 * Chord's default is 30 s, and on this machine that is not long enough to tell *starved* from
 * *dead*. A `bazel build` saturating the two cores stalled the supervisor's event loop for 43-66 s
 * (measured 2026-12-08; `/workspace/deploy/data/incident-2026-12-09-bridge-502.md`), so three
 * missed pings severed every adapter at once and the supervisor killed all three. Each kill is a
 * ~20 s hole on 8083, which is what a user saw as a Cloudflare 502.
 *
 * Two minutes is more than double the worst stall ever measured here, and it costs nothing in the
 * case this keepalive actually exists for: **a peer that dies is not caught by a ping at all** —
 * its IPC channel closes, the link ends immediately, and the supervisor sees the exit. What the
 * timeout catches is a peer that is alive and wedged, and for that, being slow to notice is much
 * better than killing a healthy adapter during a busy minute.
 */
export const LINK_PING_TIMEOUT_MS = 120_000;

/** How often an idle link sends a ping while it waits for the peer. */
export const LINK_PING_INTERVAL_MS = 15_000;

/**
 * How long a generation may take to announce itself before it is replaced.
 *
 * A *boot* budget, deliberately not the keepalive: "has a serving peer gone quiet" and "how long may
 * loading a module graph take" are different questions. Ten minutes, against a worst measured boot of
 * 220 s on this machine.
 */
export const ADAPTER_BOOT_GRACE_MS = 600_000;

export interface ServeSessionHostOptions {
  /** Where background host failures go; logged through the bridge logger by default. */
  onError?: (error: HostError) => void;
  /** Link heartbeat; the parent keeps a booting adapter's link alive for the boot budget. */
  heartbeat?: { ping?: number; close?: number };
}

/**
 * Publish an in-process `SessionHost` as chord objects.
 *
 * The returned host is a plain chord host: accept links on it however the
 * deployment prefers (memory pair in tests, `ipcLink` for a child process,
 * `webSocketLink` for a browser-ish client).
 */
export function serveSessionHost(seam: SessionHost, options: ServeSessionHostOptions = {}): Host {
  const host = createHost({
    address: sessionHostAddress(),
    principal: { kind: SESSION_HOST_NAME },
    onError:
      options.onError ??
      ((error: HostError) => logger.warn(`[session-host] chord ${error.kind}`, error)),
    heartbeat: options.heartbeat ?? {
      ping: LINK_PING_INTERVAL_MS,
      close: Math.max(LINK_PING_TIMEOUT_MS, ADAPTER_BOOT_GRACE_MS),
    },
    revokedBy: (principal: Principal) => [principal.kind],
  });

  const facet = defineFacet((facetHost) => {
    facetHost.serve(SessionContract, (_params, _principal, _self) => ({
      list: ({ limit, offset }) =>
        seam.list({
          ...(limit === undefined ? {} : { limit }),
          ...(offset === undefined ? {} : { offset }),
        }),
      listPage: (options) => seam.listPage(options),
      create: ({ name, agent }) => seam.create(name, agent),
      resolve: async ({ name }) => (await seam.resolve(name)) ?? null,
      getOrCreate: ({ name, agent }) => seam.getOrCreate(name, agent),
      has: async ({ conversation }) => seam.exists(conversation),
      models: async () => [...(await seam.models())],
      setModel: ({ name, provider, modelId, thinkingLevel }) =>
        seam.setModel(name, {
          provider,
          modelId,
          ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
        }),
      bind: async ({ name, conversation }) => (await seam.bind(name, conversation)) ?? null,
      label: ({ name, label }) => seam.label(name, label),
      quota: async () => [...(await seam.quota())],
      modelFailures: async () => [...(await seam.modelFailures())],
      secrets: async () => [...(await seam.secrets())],
      setSecret: ({ name, value, addedBy }) => seam.setSecret(name, value, addedBy),
      removeSecret: ({ name }) => seam.removeSecret(name),
      info: () => seam.info(),
      awaitSubmission: ({ submissionId }) => seam.awaitSubmission(submissionId),
      submission: ({ submissionId }) => seam.submission(submissionId),
      recordVerdict: async ({ name, verdict }) => {
        await seam.recordVerdict(name, verdict);
        return null;
      },
      verdict: async ({ name }) => (await seam.verdict(name)) ?? null,
    }));

    // The view is followed state, not a hand-managed task: Chord attaches the
    // pi-durable view subscription during activation, detaches it when the object
    // ends, and replicates each whole snapshot to every reference watching it.
    facetHost.serve(ConversationContract, ({ conversation }, _principal, self) => {
      const view = self.follow<ViewValue>(async (observer, ctx) => {
        const handle = await seam.attach(conversation, (frame) => {
          const value = toViewValue(frame);
          observer.advance(
            { kind: "value", value, ops: [["r", value as JsonValue]], retired: false },
            ctx,
          );
        });
        // A conversation that vanished between `has` and the object's creation
        // keeps the empty projection rather than failing the object forever.
        if (!handle) return { value: EMPTY_VIEW, detach: () => {} };
        return { value: toViewValue(handle.snapshot), detach: () => handle.detach() };
      });

      return {
        view,
        // `state` is the word for the replicated view above, so the seam's `state` travels as
        // `settings`: one word for two things inside one object is how a reader loses an afternoon.
        settings: async () => (await seam.state(conversation)) ?? null,
        busy: () => seam.busy(conversation),
        compact: async ({ instructions }) => {
          await seam.compact(conversation, instructions);
          return null;
        },
        abort: () => seam.abort(conversation),
        write: ({ kind, data, model }) =>
          seam.write(conversation, {
            kind,
            data,
            ...(model === undefined ? {} : { model }),
          }),
        firstTurn: async () => (await seam.firstTurn(conversation)) ?? null,
        submit: ({ requestId, content, whenBusy, origin }): Promise<SubmitResult> =>
          seam.submit(conversation, {
            ...(requestId === undefined ? {} : { requestId }),
            content: content as SubmitRequest["content"],
            ...(whenBusy === undefined ? {} : { whenBusy: whenBusy as SubmitRequest["whenBusy"] }),
            ...(origin === undefined ? {} : { origin }),
          }),
        artifacts: async () => [...((await seam.artifacts(conversation)) ?? [])],
        history: async ({ limit, offset }) => [
          ...((await seam.history(conversation, { limit, offset })) ?? []),
        ],
        image: async ({ entryId, index }) =>
          (await seam.image(conversation, entryId, index)) ?? null,
        comments: async () => [...((await seam.comments(conversation)) ?? [])],
        addComment: async (input) => {
          const result = await seam.addComment(conversation, {
            repo: input.repo,
            file: input.file,
            selection: {
              ...(input.line === undefined ? {} : { line: input.line }),
              ...(input.quote === undefined ? {} : { quote: input.quote }),
              ...(input.occurrence === undefined ? {} : { occurrence: input.occurrence }),
              ...(input.endLine === undefined ? {} : { endLine: input.endLine }),
              ...(input.charStart === undefined ? {} : { charStart: input.charStart }),
              ...(input.charEnd === undefined ? {} : { charEnd: input.charEnd }),
              ...(input.region === undefined ? {} : { region: input.region }),
            },
            text: input.text,
            ...(input.author === undefined ? {} : { author: input.author }),
          });
          if ("error" in result) return { error: result.error };
          return { comment: result.comment };
        },
        cropArtifactRegion: async ({ file, region }) =>
          (await seam.cropArtifactRegion(conversation, file, region)) ?? null,
        resolveComment: ({ commentId, resolved }) =>
          seam.resolveComment(conversation, commentId, resolved),
        noteCommentSubmission: async ({ commentId, submissionId }) => {
          await seam.noteCommentSubmission(conversation, commentId, submissionId);
          return null;
        },
        commentThread: async ({ commentId }) => [
          ...((await seam.commentThread(conversation, commentId)) ?? []),
        ],
      };
    });
  });

  void host.load([{ name: SESSION_HOST_NAME, facet }], BACKGROUND_CONTEXT).then(
    (report) => {
      for (const failure of report.failed) {
        logger.error(`[session-host] facet ${failure.plugin} failed to load:`, failure.error);
      }
    },
    (error: unknown) => logger.error("[session-host] load failed:", error),
  );

  return host;
}

export interface SessionHostClientOptions {
  /** Where background link failures go; logged through the bridge logger by default. */
  onError?: (error: HostError) => void;
  /** How long a request waits for an object or a link before failing. */
  readyTimeout?: number;
  /** Link heartbeat; defaults to the child side's two-minute keepalive. */
  heartbeat?: { ping?: number; close?: number };
  /** Who the parent host is, as this client's link stamps it. */
  principal?: Principal;
}

/** Connect an adapter to its own parent session host over a trusted local link. */
export async function connectSessionHostClient(
  link: Link,
  options: SessionHostClientOptions = {},
): Promise<Host> {
  const host = createHost({
    onError:
      options.onError ??
      ((error: HostError) => logger.warn(`[session-client] chord ${error.kind}`, error)),
    ...(options.readyTimeout === undefined ? {} : { readyTimeout: options.readyTimeout }),
    heartbeat: options.heartbeat ?? {
      ping: LINK_PING_INTERVAL_MS,
      close: LINK_PING_TIMEOUT_MS,
    },
  });
  await host.load([], BACKGROUND_CONTEXT);
  host.connect(
    link,
    { principal: options.principal ?? { kind: SESSION_HOST_NAME }, trusted: true },
    BACKGROUND_CONTEXT,
  );
  return host;
}

export interface LinkSessionHostOptions {
  /** A chord host on the *client* side, already connected upstream. */
  host: Host;
}

/** The seam, from the far side of a link. */
export function linkSessionHost(options: LinkSessionHostOptions): SessionHost {
  const { host } = options;

  const session = onceReference(() => host.get(SessionContract, {}, BACKGROUND_CONTEXT));

  const root = <T>(fn: (ctx: Ctx) => Promise<T>): Promise<T> => host.root(fn, BACKGROUND_CONTEXT);

  return {
    info: async () => {
      const ref = await session();
      return await root((ctx) => ref.info(ctx));
    },

    list: async (options?: { limit?: number; offset?: number }) => {
      const ref = await session();
      return root((ctx) =>
        ref.list(
          {
            ...(options?.limit === undefined ? {} : { limit: options.limit }),
            ...(options?.offset === undefined ? {} : { offset: options.offset }),
          },
          ctx,
        ),
      );
    },

    listPage: async (options: ConversationPageOptions) => {
      const ref = await session();
      return root((ctx) =>
        ref.listPage(
          {
            limit: options.limit,
            offset: options.offset,
            ...(options.surfaces === undefined ? {} : { surfaces: [...options.surfaces] }),
          },
          ctx,
        ),
      );
    },

    resolve: async (name: string) => {
      const ref = await session();
      const found = await root((ctx) => ref.resolve({ name }, ctx));
      return found ?? undefined;
    },

    getOrCreate: async (name: string, agent: AgentConfig) => {
      const ref = await session();
      return root((ctx) => ref.getOrCreate({ name, agent: wireAgent(agent) }, ctx));
    },

    exists: async (conversationId: number) => {
      const ref = await session();
      // The session-level `has` rather than a conversation reference: the whole point is not to open
      // one for a conversation that may not exist.
      return Boolean(await root((ctx) => ref.has({ conversation: conversationId }, ctx)));
    },

    snapshot: (conversationId: number) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        ref.view.value as ProjectedView,
      ),

    attach: async (
      conversationId: number,
      onFrame: (view: ProjectedView) => void,
    ): Promise<ViewHandle | undefined> => {
      const ref = await conversationRef(host, conversationId, session);
      if (!ref) return undefined;
      const { context: watchContext, cancel } = withCancel(BACKGROUND_CONTEXT);
      let watch: Awaited<ReturnType<typeof ref.view.watch>>;
      try {
        watch = await ref.view.watch(watchContext);
      } catch (error) {
        cancel();
        ref.release();
        throw error;
      }
      const snapshot = watch.value as ProjectedView;
      let detached = false;
      watch.start(async (call) => {
        if (detached) return;
        if (call.kind === "value") onFrame(call.value as ProjectedView);
      });
      // The seam's contract: the current state arrives as the first frame, so a
      // caller never paints a stale snapshot over a newer one.
      onFrame(snapshot);
      return {
        snapshot,
        detach() {
          if (detached) return;
          detached = true;
          cancel();
          void watch.stop();
          ref.release();
        },
      };
    },

    artifacts: (conversationId: number) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        (await root((ctx) => ref.artifacts(ctx))) as readonly ArtifactFile[],
      ),

    submit: (conversationId: number, request: SubmitRequest): Promise<SubmitResult> =>
      withRef(host, session, conversationId, { error: `no such conversation: ${conversationId}` }, async (ref) => {
        const result = await root((ctx) =>
          ref.submit(
            {
              ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
              content: request.content as never,
              ...(request.whenBusy === undefined ? {} : { whenBusy: request.whenBusy }),
              // The surface that asked. Without it the host cannot stamp the prompt, and a painter
              // on another surface cannot tell its own messages from a browser's — which is exactly
              // what silently stopped the "quoted prompt" above an answer: every submission arrived
              // unstamped, so an answer no longer knew what it was replying to.
              ...(request.origin === undefined ? {} : { origin: request.origin }),
            },
            ctx,
          ),
        );
        return result.submissionId !== undefined
          ? { submissionId: result.submissionId }
          : { error: result.error ?? "submit failed" };
      }),

    history: (conversationId: number, options?: { limit?: number; offset?: number }) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        (await root((ctx) =>
          ref.history({ limit: options?.limit ?? 20, offset: options?.offset ?? 0 }, ctx),
        )) as readonly TranscriptMessage[],
      ),

    image: (conversationId: number, entryId: number, index: number) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        (await root((ctx) => ref.image({ entryId, index }, ctx))) ?? undefined,
      ),

    comments: (conversationId: number) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        (await root((ctx) => ref.comments(ctx))) as readonly CommentView[],
      ),

    addComment: (conversationId: number, input: CommentInput) =>
      withRef(host, session, conversationId, { error: `no such conversation: ${conversationId}` }, async (ref) => {
        const result = await root((ctx) =>
          ref.addComment(
            {
              // The repository, or the whole point of the field is lost at the process boundary:
              // this is the same class of bug the `region` note below records, caught this time by
              // the wire schema refusing args without it.
              repo: input.repo,
              file: input.file,
              ...(input.selection.line === undefined ? {} : { line: input.selection.line }),
              ...(input.selection.quote === undefined ? {} : { quote: input.selection.quote }),
              ...(input.selection.occurrence === undefined ? {} : { occurrence: input.selection.occurrence }),
              ...(input.selection.endLine === undefined ? {} : { endLine: input.selection.endLine }),
              ...(input.selection.charStart === undefined ? {} : { charStart: input.selection.charStart }),
              ...(input.selection.charEnd === undefined ? {} : { charEnd: input.selection.charEnd }),
              // A picture's position. Without this the client-side payload dropped the
              // rectangle before it ever reached the wire, so every region comment
              // arrived at the host as "no line, no quote" — which reads like a viewer
              // bug and is a missing field in the adapter.
              ...(input.selection.region === undefined ? {} : { region: input.selection.region }),
              text: input.text,
              ...(input.author === undefined ? {} : { author: input.author }),
            },
            ctx,
          ),
        );
        if (result.comment === undefined) {
          return { error: result.error ?? "the host declined the comment" };
        }
        return { comment: result.comment };
      }),

    cropArtifactRegion: (conversationId: number, file: string, region: CommentRegion) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        (await root((ctx) => ref.cropArtifactRegion({ file, region }, ctx))) ?? undefined,
      ),

    // Not `Boolean(...)`: the answer is a result, not a flag. Coercing it is how an error object
    // became `true` on this side of the link while the host had resolved nothing.
    resolveComment: (conversationId: number, commentId: string, resolved: boolean) =>
      withRef(
        host,
        session,
        conversationId,
        { error: `no such conversation: ${conversationId}` },
        async (ref) => {
          const result = await root((ctx) => ref.resolveComment({ commentId, resolved }, ctx));
          if (typeof result.changed === "boolean" && typeof result.id === "string") {
            return { changed: result.changed, id: result.id };
          }
          return { error: result.error ?? "the session host did not answer" };
        },
      ),

    noteCommentSubmission: (conversationId: number, commentId: string, submissionId: number) =>
      withRef(host, session, conversationId, undefined, async (ref) => {
        await root((ctx) => ref.noteCommentSubmission({ commentId, submissionId }, ctx));
      }),

    commentThread: (conversationId: number, commentId: string) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        (await root((ctx) => ref.commentThread({ commentId }, ctx))) as readonly CommentReply[],
      ),
    busy: (conversationId: number) =>
      withRef(host, session, conversationId, false, async (ref) =>
        Boolean(await root((ctx) => ref.busy(ctx))),
      ),
    state: (conversationId: number) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        (await root((ctx) => ref.settings(ctx))) ?? undefined,
      ),
    models: async () => {
      const ref = await session();
      return (await root((ctx) => ref.models(ctx))) as readonly ModelInfo[];
    },
    setModel: async (name: string, change: { provider: string; modelId: string; thinkingLevel?: string }) => {
      const ref = await session();
      return root((ctx) =>
        ref.setModel(
          {
            name,
            provider: change.provider,
            modelId: change.modelId,
            ...(change.thinkingLevel === undefined ? {} : { thinkingLevel: change.thinkingLevel }),
          },
          ctx,
        ),
      );
    },
    create: async (name: string, agent: AgentConfig) => {
      const ref = await session();
      return root((ctx) => ref.create({ name, agent: wireAgent(agent) }, ctx));
    },
    bind: async (name: string, conversationId: number) => {
      const ref = await session();
      const bound = await root((ctx) => ref.bind({ name, conversation: conversationId }, ctx));
      return bound ?? undefined;
    },
    quota: async () => {
      const ref = await session();
      return (await root((ctx) => ref.quota(ctx))) as readonly ProviderQuota[];
    },
    modelFailures: async () => {
      const ref = await session();
      return (await root((ctx) => ref.modelFailures(ctx))) as readonly ProviderFailure[];
    },
    secrets: async () => {
      const ref = await session();
      return (await root((ctx) => ref.secrets(ctx))) as readonly { name: string; addedBy?: string }[];
    },
    setSecret: async (name: string, value: string, addedBy: string) => {
      const ref = await session();
      const result = await root((ctx) => ref.setSecret({ name, value, addedBy }, ctx));
      return result.ok === true ? { ok: true as const } : { error: result.error ?? "the host declined" };
    },
    removeSecret: async (name: string) => {
      const ref = await session();
      return Boolean(await root((ctx) => ref.removeSecret({ name }, ctx)));
    },
    label: async (name: string, text: string) => {
      const ref = await session();
      return Boolean(await root((ctx) => ref.label({ name, label: text }, ctx)));
    },
    compact: (conversationId: number, instructions?: string) =>
      withRef(host, session, conversationId, undefined, async (ref) => {
        await root((ctx) => ref.compact(instructions === undefined ? {} : { instructions }, ctx));
      }),
    // A conversation that is gone is not running anything, which is what `false` already means.
    abort: (conversationId: number) =>
      withRef(host, session, conversationId, false, async (ref) =>
        Boolean(await root((ctx) => ref.abort(ctx))),
      ),

    awaitSubmission: async (submissionId: number) => {
      const ref = await session();
      return (await root((ctx) => ref.awaitSubmission({ submissionId }, ctx))) as Settled;
    },
    submission: async (submissionId: number) => {
      const ref = await session();
      return (await root((ctx) => ref.submission({ submissionId }, ctx))) as SubmissionState;
    },
    write: async (conversationId: number, entry: AdapterEntry) => {
      // The one operation that throws for a missing conversation rather than reporting it: a notice
      // that could not be written is not a value any caller switches on, and `write` is called from
      // places that would have to invent an answer.
      const written = await withRef(host, session, conversationId, undefined, async (ref) =>
        root((ctx) =>
          ref.write(
            {
              kind: entry.kind,
              data: entry.data,
              ...(entry.model === undefined ? {} : { model: [...entry.model] }),
            },
            ctx,
          ),
        ),
      );
      if (written === undefined) throw new Error(`no such conversation: ${conversationId}`);
      return written;
    },
    recordVerdict: async (name: string, verdict: AdapterVerdict) => {
      const ref = await session();
      await root((ctx) => ref.recordVerdict({ name, verdict }, ctx));
    },
    verdict: async (name: string) => {
      const ref = await session();
      return (await root((ctx) => ref.verdict({ name }, ctx))) ?? undefined;
    },
    firstTurn: (conversationId: number) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        (await root((ctx) => ref.firstTurn(ctx))) ?? undefined,
      ),
  };
}

/**
 * Open one conversation reference, run one call, and release it whatever happens.
 *
 * Every operation needs the same three steps — open, call, release — and the release is the one that
 * matters. A reference that is not released keeps a chord object alive, and with it the host-side
 * task holding that conversation's `state("view")` subscription: a leak with no symptom until the
 * process is carrying hundreds of watches over a day of traffic.
 *
 * Written out by hand, "forgot the `finally`" was one copied block away, twenty-five times. `attach`
 * is the single exception and says so in place, because its reference has to outlive the call.
 */
async function withRef<T>(
  host: Host,
  session: Session,
  conversationId: number,
  absent: T,
  run: (ref: ConversationContractRef) => Promise<T>,
): Promise<T> {
  const ref = await conversationRef(host, conversationId, session);
  if (!ref) return absent;
  try {
    return await run(ref);
  } finally {
    ref.release();
  }
}

/** The session object's resolver, and the way to drop it when the link it came over is gone. */
type SessionContractRef = Reference<typeof SessionContract>;
type ConversationContractRef = Reference<typeof ConversationContract>;
type Session = (() => Promise<SessionContractRef>) & { forget(): void };

/**
 * The host could not be asked — a different answer from "there is no such conversation".
 *
 * The distinction is not pedantry: it is the whole of one outage. On 23 Nov both adapters lost their
 * link (a keepalive ping missed on a stalled machine), every call afterwards failed `unavailable: no
 * route to session-host`, and because a conversation that cannot be reached was reported the same way
 * as one that does not exist, the web adapter answered "no such conversation" for four hours while a
 * restart would have fixed it. A failure that says what it is can be retried, shown and acted on; a
 * failure that reads like an empty store cannot.
 */
export class HostUnreachableError extends Error {
  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`session host unreachable: ${detail}`, { cause });
    this.name = "HostUnreachableError";
  }
}

/** Codes that mean "the call did not happen", as opposed to "the call happened and was refused". */
const UNREACHABLE_CODES = new Set(["unavailable", "gone"]);

/**
 * A conversation reference, `undefined` when the host says there is no such conversation, and a
 * `HostUnreachableError` when the host could not be asked at all.
 *
 * The one answer that must not be swallowed is a broken link. It propagates, because every caller
 * already handles it the right way by accident: the request is answered with an error rather than
 * with a value that reads like data (`undefined`, `false`, an empty list) and the adapter's own error
 * handler logs the real reason.
 */
async function conversationRef(
  host: Host,
  conversationId: number,
  session: Session,
): Promise<ConversationContractRef | undefined> {
  try {
    const root = await session();
    // One extra round trip per open, not per frame: a chord object would
    // otherwise spring into existence for a conversation that does not exist.
    const exists = await host.root(
      (ctx) => root.has({ conversation: conversationId }, ctx),
      BACKGROUND_CONTEXT,
    );
    if (!exists) return undefined;
    return await host.get(
      ConversationContract,
      { conversation: conversationId },
      BACKGROUND_CONTEXT,
    );
  } catch (error) {
    if (isChordError(error) && UNREACHABLE_CODES.has(error.code)) {
      // The session object is resolved once and cached (see `onceReference`), so a promise rejected
      // by a broken link would be handed to every later call forever — including after the link came
      // back. Forgetting it makes the next call ask again.
      session.forget();
      throw new HostUnreachableError(error);
    }
    // Anything else is the host's answer about this conversation (`invalid`, `forbidden`): there is
    // nothing to open, which is what `undefined` means here.
    return undefined;
  }
}

/**
 * The seam's `AgentConfig` as the wire shape wants it.
 *
 * The only difference is `readonly` versus mutable arrays, which the schema's `Static` produces as
 * mutable. Normalising here rather than loosening the seam keeps "an adapter cannot mutate what it
 * passed" true on the side that owns the value.
 */
function wireAgent(agent: AgentConfig): {
  model: { provider: string; modelId: string };
  thinkingLevel?: string;
  cwd?: string;
  tools?: string[];
} {
  return {
    model: agent.model,
    ...(agent.thinkingLevel === undefined ? {} : { thinkingLevel: agent.thinkingLevel }),
    ...(agent.cwd === undefined ? {} : { cwd: agent.cwd }),
    ...(agent.tools === undefined ? {} : { tools: [...agent.tools] }),
  };
}

/**
 * Resolve once, then reuse: the session object is a singleton per client host — with a way to
 * forget it when the link that carried it is gone (see `HostUnreachableError`). Forgetting releases
 * the old reference when it resolves, so a dead link's reference does not stay held.
 */
function onceReference<T extends { release(): void }>(
  factory: () => Promise<T>,
): (() => Promise<T>) & { forget(): void } {
  let value: Promise<T> | undefined;
  const once = () => {
    value ??= factory();
    return value;
  };
  return Object.assign(once, {
    forget: () => {
      const old = value;
      value = undefined;
      if (old !== undefined) {
        void old.then(
          (ref) => ref.release(),
          () => {},
        );
      }
    },
  });
}

export const ViewSchema = obj({
  liveText: str(),
  /** What the turn has already said, before the message now being generated. */
  turnText: str(),
  busy: bool(),
  lastAssistantText: str(),
  tools: arr(
    obj({
      callId: str(),
      name: str(),
      status: oneOf("pending", "running", "sleeping", "waiting", "done"),
      output: opt(str()),
      // Tool arguments are whatever the model passed. JSON-safe in practice (they
      // came from a JSON request), and the only consumer is the status line.
      arguments: opt(unknown()),
    }),
  ),
  states: arr(
    obj({
      entryId: opt(num()),
      state: str(),
    }),
  ),
});

export type ViewValue = Static<typeof ViewSchema>;

const EMPTY_VIEW: ViewValue = {
  liveText: "",
  turnText: "",
  busy: false,
  lastAssistantText: "",
  tools: [],
  states: [],
};

/** The seam's projection in the wire schema's exact shape (optional fields absent, not undefined). */
function toViewValue(view: Partial<ProjectedView> | undefined): ViewValue {
  const source = view ?? {};
  return {
    liveText: typeof source.liveText === "string" ? source.liveText : "",
    turnText: typeof source.turnText === "string" ? source.turnText : "",
    busy: source.busy === true,
    lastAssistantText: typeof source.lastAssistantText === "string" ? source.lastAssistantText : "",
    tools: Array.isArray(source.tools)
      ? source.tools.map((tool) => ({
          callId: typeof tool.callId === "string" ? tool.callId : "",
          name: typeof tool.name === "string" ? tool.name : "",
          status:
            tool.status === "pending" || tool.status === "running" || tool.status === "sleeping" ||
            tool.status === "waiting" || tool.status === "done"
              ? tool.status
              : "done",
          ...(tool.output === undefined ? {} : { output: String(tool.output) }),
          ...(tool.arguments === undefined ? {} : { arguments: tool.arguments }),
        }))
      : [],
    states: Array.isArray(source.states)
      ? source.states.map((state) => ({
          ...(state.entryId === undefined ? {} : { entryId: state.entryId }),
          state: typeof state.state === "string" ? state.state : "",
        }))
      : [],
  };
}

export const NamedConversationSchema = obj({
  surface: opt(str()),
  conversationId: num(),
  name: str(),
  label: opt(str()),
  preview: opt(str()),
  model: str(),
  thinking: opt(str()),
  createdAt: num(),
  lastActivityAt: opt(num()),
});

/** Token and cost totals, summed over every model one conversation has used. */
export const UsageTotalsSchema = obj({
  input: num(),
  output: num(),
  cacheRead: num(),
  cacheWrite: num(),
  total: num(),
  cost: num(),
});

/** What a status view needs about one conversation: counts and names, never entries. */
export const ConversationStateSchema = obj({
  conversationId: num(),
  model: str(),
  provider: str(),
  modelId: str(),
  thinkingLevel: opt(str()),
  supportedLevels: opt(arr(str())),
  usage: opt(UsageTotalsSchema),
  entries: num(),
});

/** A model as a picker lists it. */
export const ModelInfoSchema = obj({
  provider: str(),
  id: str(),
  label: str(),
  thinkingLevels: opt(arr(str())),
});

/** Where the host is running. Diagnostics, and the `/engine` report. */
export const HostInfoSchema = obj({
  dbPath: str(),
  cwd: str(),
  startedAt: num(),
});

/** An adapter's verdict about a conversation — the notification validator's record. */
export const AdapterVerdictSchema = obj({
  verdict: oneOf("YES", "NO"),
  reason: str(),
  notificationPosted: opt(bool()),
  postFailed: opt(bool()),
  error: opt(str()),
  at: num(),
});

/**
 * How a submission ended, as the seam reports it.
 *
 * A loose object rather than a discriminated union, like the comment result: chord's schema language
 * has no cheap union, and `status` is the discriminator both ends already switch on.
 */
export const SettledSchema = obj({
  status: oneOf("done", "unanswered"),
  text: opt(str()),
  reason: opt(str()),
  detail: opt(unknown()),
});

/**
 * Where a submission stands, as the seam reports it.
 *
 * `queued`/`placed` are still running; the settled pair carry the answer or the reason. Loose for the
 * same reason `SettledSchema` is: `status` is the discriminator both ends already switch on.
 */
export const SubmissionStateSchema = obj({
  status: oneOf("queued", "placed", "done", "unanswered"),
  text: opt(str()),
  reason: opt(str()),
  detail: opt(unknown()),
});

/** One provider's quota, as `/quota` shows it. Mirrors `ProviderQuota` at the seam. */
export const ProviderQuotaSchema = obj({
  provider: str(),
  models: arr(str()),
  paid: bool(),
  topUpUrl: opt(str()),
  queried: bool(),
  available: opt(bool()),
  balance: opt(str()),
  note: opt(str()),
});

/** A recorded provider failure, as `/status` reports it. Mirrors `ProviderFailure` at the seam. */
export const ProviderFailureSchema = obj({
  provider: str(),
  kind: str(),
  action: str(),
  summary: str(),
  persistent: bool(),
  at: num(),
  conversationId: opt(num()),
  reason: str(),
});

export const AgentConfigSchema = obj({
  model: obj({ provider: str(), modelId: str() }),
  thinkingLevel: opt(str()),
  cwd: opt(str()),
  /**
   * Tool names this conversation may use; absent means every tool.
   *
   * Carried because a deployment needs conversations that *cannot* run shell commands — a cron job
   * reading an inbox, a validator reading an email — and the alternative was a side-channel that
   * bypassed the seam entirely (a `tool_policy` entry written into a session file the durable engine
   * never opens).
   */
  tools: opt(arr(str())),
});

export const ContentPartSchema = union([
  str(),
  arr(
    obj({
      type: str(),
      text: opt(str()),
      data: opt(str()),
      mimeType: opt(str()),
    }),
  ),
]);

export const SubmitResultSchema = obj({
  submissionId: opt(num()),
  error: opt(str()),
});

export const TranscriptMessageSchema = obj({
  role: oneOf("user", "assistant"),
  text: str(),
  at: opt(num()),
  entryId: opt(num()),
  /**
   * The surface this entry came from, when it was stamped.
   *
   * Carried because the seam's `TranscriptMessage` carries it: a client that reads history to decide
   * what to paint (the painter does exactly that) cannot ask "was this prompt already in my thread?"
   * without it. Absent means unknown, and unknown is handled conservatively.
   */
  origin: opt(str()),
  images: opt(arr(obj({ mimeType: str() }))),
  data: opt(unknown()),
});

export const ArtifactSchema = obj({
  key: str(),
  root: str(),
  path: str(),
  wrote: num(),
  edited: num(),
  entryId: opt(num()),
});

export const CommentAnchorSchema = obj({
  changeId: str(),
  originalLine: num(),
  content: str(),
});

/**
 * A rectangle of a picture, in the picture's own pixels.
 *
 * The size travels with it for the same reason it is stored: a rectangle without the
 * picture's dimensions cannot tell whether the file it names is still the picture the
 * comment was written against.
 */
export const CommentRegionSchema = obj({
  x: num(),
  y: num(),
  width: num(),
  height: num(),
  imageWidth: num(),
  imageHeight: num(),
  // Present for a PDF: the rectangle is a rectangle of one page.
  page: opt(num()),
});

/**
 * One comment, as it crosses the wire.
 *
 * `positions` travels with it because the host resolved them against the live
 * revision: an adapter drawing a highlight must not re-derive them, since it has
 * no repository to annotate against.
 */
export const CommentViewSchema = obj({
  id: str(),
  file: str(),
  anchors: arr(CommentAnchorSchema),
  region: opt(CommentRegionSchema),
  quote: opt(str()),
  charStart: opt(num()),
  charEnd: opt(num()),
  occurrence: opt(num()),
  text: str(),
  at: num(),
  author: opt(str()),
  resolved: opt(bool()),
  state: oneOf("visible", "superseded", "orphaned", "resolved", "draft"),
  draft: opt(bool()),
  positions: arr(num()),
  successor: opt(
    obj({
      revision: str(),
      kind: oneOf("unchanged", "moved", "replaced", "removed"),
      start: num(),
      end: num(),
      quote: opt(str()),
    }),
  ),
  atRevision: opt(str()),
  atCommit: opt(str()),
  submissions: opt(arr(num())),
  replies: opt(arr(obj({ text: str(), at: num(), author: opt(str()) }))),
});

export const CommentReplySchema = obj({
  kind: oneOf("answer", "note"),
  text: str(),
  at: opt(num()),
  submissionId: opt(num()),
  author: opt(str()),
});

/**
 * The result of adding a comment.
 *
 * A loose object rather than a union of two shapes: chord's schema language has
 * no cheap discriminated union, and "either the stored comment or a reason it
 * was refused" is exactly two optional fields, which both ends already have to
 * check anyway.
 */
export const CommentCreateResultSchema = obj({
  comment: opt(CommentViewSchema),
  error: opt(str()),
});

/**
 * What resolving a thread answered: whether it changed, or why it could not.
 *
 * Two fields rather than a boolean, and the distinction is the bug this replaced: an id that
 * matched nothing came back as `false`, which every caller read as "already resolved" — so a
 * reviewer closed a thread that stayed open. A resolve that reached no comment is an error, and
 * an answer that is neither is not evidence of success either.
 */
export const CommentResolveResultSchema = obj({
  changed: opt(bool()),
  /** The full id the short one resolved to — the target every answer is about. */
  id: opt(str()),
  error: opt(str()),
});

/** One conversation, as a remote object: its view is state, its actions are methods. */
const ConversationContract = remote("pi-bridge.conversation", {
  version: 1,
  params: { conversation: int() },
  hostAddress: () => sessionHostAddress(),
  // State, not a stream: chord replicates a snapshot then deltas, which is
  // exactly what `attach` promises — and what makes a reconnect free.
  state: { view: ViewSchema },
  methods: {
    submit: method(
      obj({
        requestId: opt(str()),
        content: ContentPartSchema,
        whenBusy: opt(str()),
        // The surface that submitted: `gchat`, `webui`, `cron`. Recorded so a
        // painter can tell its own messages from another surface's.
        origin: opt(str()),
      }),
      SubmitResultSchema,
    ),
    /**
     * The conversation's settings and totals, for `/status` and a status card.
     *
     * Named `settings` rather than `state` because `state` is already the word for chord's
     * replicated view in this same contract, and two meanings of one word in one object is how a
     * reader loses an afternoon. Null rather than absent: chord has no `undefined`.
     */
    settings: method(undefined, union([ConversationStateSchema, nul()])),
    /**
     * Is a turn running here, right now?
     *
     * A boolean of its own rather than a field of `settings`: three callers ask only this, and
     * `settings` opens the conversation to answer questions they did not ask.
     */
    busy: method(undefined, bool()),
    artifacts: method(undefined, arr(ArtifactSchema)),
    history: method(
      obj({ limit: num(), offset: num() }),
      arr(TranscriptMessageSchema),
    ),
    image: method(
      obj({ entryId: num(), index: num() }),
      union([obj({ mimeType: str(), data: str() }), nul()]),
    ),
    // Review comments. The anchors are derived host-side from the artifact
    // repository's own annotation, so what crosses is a *selection* on the
    // way in and resolved *positions* on the way out.
    comments: method(undefined, arr(CommentViewSchema)),
    addComment: method(
      obj({
        // The repository the file is in, absolute. Required: a comment names its file and
        // where that file lives, so no reader has to search for it.
        repo: str(),
        file: str(),
        // Optional: a *rendered* document reports the selected text and the
        // host derives the line from it, so this is absent when commenting on
        // Markdown rather than on a numbered source view.
        line: opt(num()),
        endLine: opt(num()),
        charStart: opt(num()),
        charEnd: opt(num()),
        quote: opt(str()),
        occurrence: opt(num()),
        // A picture's position: present instead of the line fields when the comment
        // is about part of an image.
        region: opt(CommentRegionSchema),
        text: str(),
        author: opt(str()),
      }),
      CommentCreateResultSchema,
    ),
    /** The part of a picture a comment selected, cut out — base64, ready to attach. */
    cropArtifactRegion: method(
      obj({ file: str(), region: CommentRegionSchema }),
      union([
        obj({
          data: str(),
          mimeType: str(),
          width: num(),
          height: num(),
        }),
        nul(),
      ]),
    ),
    resolveComment: method(
      obj({ commentId: str(), resolved: bool() }),
      CommentResolveResultSchema,
    ),
    noteCommentSubmission: method(
      obj({ commentId: str(), submissionId: num() }),
    ),
    commentThread: method(
      obj({ commentId: str() }),
      arr(CommentReplySchema),
    ),
    /**
     * Write an adapter-authored entry into the conversation: a notice, not a model turn.
     *
     * `data` is the adapter's own shape. The host stores it and hands it back to readers; it is
     * deliberately untyped here, because the seam's job is to carry it, not to interpret it.
     */
    write: method(
      obj({
        kind: str(),
        data: unknown(),
        model: opt(arr(unknown())),
      }),
      num(),
    ),
    /** The first user/assistant exchange, for a title. Extracted host-side, as it always is. */
    firstTurn: method(
      undefined,
      union([obj({ userText: str(), assistantText: str() }), nul()]),
    ),
    /** Summarise the history now. Instructions are free text. */
    compact: method(obj({ instructions: opt(str()) })),
    /** Stop whatever is running. True when something was stopped. */
    abort: method(undefined, bool()),
  },
});

/** The session-level object: naming and listing. */
const SessionContract = remote("pi-bridge.session", {
  version: 1,
  params: {},
  hostAddress: () => sessionHostAddress(),
  methods: {
    list: method(
      obj({ limit: opt(num()), offset: opt(num()) }),
      arr(NamedConversationSchema),
    ),
    listPage: method(
      obj({ limit: num(), offset: num(), surfaces: opt(arr(str())) }),
      obj({
        items: arr(NamedConversationSchema),
        surfaces: arr(str()),
        total: num(),
        offset: num(),
        limit: num(),
      }),
    ),
    /** Start a conversation nobody has named yet — the web index's "new chat". */
    create: method(
      obj({ name: str(), agent: AgentConfigSchema }),
      NamedConversationSchema,
    ),
    resolve: method(
      obj({ name: str() }),
      union([NamedConversationSchema, nul()]),
    ),
    getOrCreate: method(
      obj({ name: str(), agent: AgentConfigSchema }),
      NamedConversationSchema,
    ),
    /**
     * Whether a conversation id exists.
     *
     * Needed because a chord object is created on demand: serving one for a
     * conversation the host does not have would make "gone" indistinguishable
     * from "empty", and the seam promises `undefined` for the former.
     */
    has: method(obj({ conversation: num() }), bool()),
    /**
     * The models a picker may offer, with their thinking levels.
     *
     * Session-level rather than per conversation because the list is a property of the
     * deployment, not of a thread — and one request serves every card and every command.
     */
    models: method(undefined, arr(ModelInfoSchema)),
    /**
     * Change the model (and thinking level) a *named* conversation runs with.
     *
     * Keyed by name, like `create` and `bind`, because a model change has to update the
     * binding record and the conversation's agent in one commit — the binding is the adapter's
     * name → conversation mapping, and a card that changed only the conversation would disagree
     * with the next lookup by name.
     */
    setModel: method(
      obj({
        name: str(),
        provider: str(),
        modelId: str(),
        thinkingLevel: opt(str()),
      }),
      obj({ model: str(), thinkingLevel: opt(str()) }),
    ),
    /** Point a name at an existing conversation, keeping the previous label. */
    bind: method(
      obj({ name: str(), conversation: num() }),
      union([NamedConversationSchema, nul()]),
    ),
    /** Set a conversation's display label. Adapter-facing text only. */
    label: method(obj({ name: str(), label: str() }), bool()),
    /**
     * Provider quotas.
     *
     * Session-level, because the answer is about the deployment's providers rather than about a
     * conversation — and because the check reads `models.json` and calls the providers, so it
     * can only run where the host is.
     */
    quota: method(undefined, arr(ProviderQuotaSchema)),
    /**
     * Provider failures the bridge recorded, newest first.
     *
     * Unlike `quota`, this makes no network call: it is what the host saw when a turn
     * actually died, so it answers during an outage — which is the only time it is asked.
     */
    modelFailures: method(undefined, arr(ProviderFailureSchema)),
    /** Where the host is running: storage path, working directory, start time. */
    info: method(undefined, HostInfoSchema),
    /**
     * Secret *names*, never values.
     *
     * There is deliberately no operation that returns a value: an adapter may write one and can
     * never read one, so a compromised or buggy surface cannot exfiltrate what it was trusted to
     * enter. `set` carries the value once, on the way in.
     */
    secrets: method(undefined, arr(obj({ name: str(), addedBy: opt(str()) }))),
    setSecret: method(
      obj({ name: str(), value: str(), addedBy: str() }),
      obj({ ok: opt(bool()), error: opt(str()) }),
    ),
    removeSecret: method(obj({ name: str() }), bool()),
    /**
     * Wait for a submission to settle.
     *
     * Session-level, not conversation-level: the id is enough — that is what makes it durable
     * across a host restart — and the Chat handler words its failure notices from the answer, so
     * an adapter that cannot wait cannot say why a turn produced nothing.
     */
    awaitSubmission: method(obj({ submissionId: num() }), SettledSchema),
    /**
     * The same submission, answered now instead of when it settles.
     *
     * Beside `awaitSubmission` rather than replacing it: one caller needs the answer and can wait
     * (the Chat handler words its failure notice from it), the other needs to know whether to keep
     * waiting at all (a scheduled job, a status line) and must not hold a request open for a turn.
     */
    submission: method(obj({ submissionId: num() }), SubmissionStateSchema),
    /**
     * The notification validator's record for a name.
     *
     * Keyed by name rather than conversation because that is what the adapter has: a Chat thread
     * is validated before it is necessarily a conversation.
     */
    recordVerdict: method(obj({ name: str(), verdict: AdapterVerdictSchema })),
    verdict: method(
      obj({ name: str() }),
      union([AdapterVerdictSchema, nul()]),
    ),
  },
});
