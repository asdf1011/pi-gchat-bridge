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
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createHost, hostNamed, isChordError, method, remote, type Host } from "@earendil-works/chord";
import { Type, type Static } from "typebox";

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
  ConversationState,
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

/**
 * How long a quiet link may stay open before a keepalive closes it.
 *
 * Chord's default is 45 s, and on this machine that is not long enough to tell *starved* from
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
 *
 * Set on both ends: the supervisor's `accept` and each adapter's `upstream`. A child that starves
 * would otherwise close the link itself, and the close would look exactly like a crash.
 */
export const LINK_PING_TIMEOUT_MS = 120_000;

/**
 * Publish an in-process `SessionHost` as chord objects.
 *
 * The returned host is a plain chord host: accept links on it however the
 * deployment prefers (memory pair in tests, `ipcLink` for a child process,
 * `webSocketLink` for a browser-ish client).
 */
export function serveSessionHost(seam: SessionHost): Host {
  const host = createHost({ self: SESSION_HOST_NAME, name: SESSION_HOST_NAME });

  host.serve(SessionContract, (_input, _principal, self) => ({
    variant: "default" as const,
    list: ({ limit, offset }: { limit?: number; offset?: number }) =>
      seam.list({
        ...(limit === undefined ? {} : { limit }),
        ...(offset === undefined ? {} : { offset }),
      }),
    listPage: (options: ConversationPageOptions) => seam.listPage(options),
    create: ({ name, agent }: { name: string; agent: AgentConfig }) => seam.create(name, agent),
    resolve: async ({ name }) => (await seam.resolve(name)) ?? null,
    getOrCreate: async ({ name, agent }) => seam.getOrCreate(name, agent),
    has: async ({ conversation }) => seam.exists(conversation),
    models: () => seam.models() as Promise<ModelInfo[]>,
    setModel: ({ name, provider, modelId, thinkingLevel }) =>
      seam.setModel(name, {
        provider,
        modelId,
        ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      }),
    bind: async ({ name, conversation }) => (await seam.bind(name, conversation)) ?? null,
    label: ({ name, label }) => seam.label(name, label),
    quota: () => seam.quota() as Promise<ProviderQuota[]>,
    modelFailures: () => seam.modelFailures() as Promise<ProviderFailure[]>,
    secrets: () => seam.secrets() as Promise<{ name: string; addedBy?: string }[]>,
    setSecret: ({ name, value, addedBy }: { name: string; value: string; addedBy: string }) =>
      seam.setSecret(name, value, addedBy),
    removeSecret: ({ name }: { name: string }) => seam.removeSecret(name),
    info: () => seam.info(),
    awaitSubmission: ({ submissionId }: { submissionId: number }) => seam.awaitSubmission(submissionId),
    submission: ({ submissionId }: { submissionId: number }) => seam.submission(submissionId),
    recordVerdict: async ({ name, verdict }: { name: string; verdict: AdapterVerdict }) => {
      await seam.recordVerdict(name, verdict);
      return null;
    },
    verdict: async ({ name }: { name: string }) => (await seam.verdict(name)) ?? null,
  }));

  // The factory is synchronous by contract; the wiring it needs is asynchronous,
  // so it lives in a task — which is also the right lifetime (see below).
  host.serve(ConversationContract, ({ conversation }, _principal, self) => {
    const view = self.state("view", ViewSchema, {
      liveText: "",
      turnText: "",
      busy: false,
      lastAssistantText: "",
      tools: [],
    });

    // The conversation's view is the object's state: a task owns the pi-durable
    // subscription and its abort signal is the last viewer letting go.
    //
    // ONE subscription per conversation, opened lazily and kept for the object's
    // lifetime. The first version opened a new one on every attach and closed it
    // when the viewer went away — which left the session host holding hundreds of
    // chord watches over a day of traffic, and new attaches queued behind them.
    // A subscription that nobody is watching costs almost nothing; a stampede of
    // them costs the event loop.
    self.task(async (ctx) => {
      const handle = await seam.attach(conversation, (frame) => {
        try {
          view.change(ctx, () => frame);
        } catch {
          // The object was released; nothing left to publish to.
        }
      });
      if (handle) view.change(ctx, () => handle.snapshot);
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) resolve();
        else ctx.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      handle?.detach();
    });

    return {
      variant: "default" as const,
      view,
      // `state` is the word for the replicated view above, so the seam's `state` travels as
      // `settings`: one word for two things inside one object is how a reader loses an afternoon.
      settings: async () => (await seam.state(conversation)) ?? null,
      busy: () => seam.busy(conversation),
      compact: async ({ instructions }: { instructions?: string }) => {
        await seam.compact(conversation, instructions);
        return null;
      },
      abort: () => seam.abort(conversation),
      write: ({ kind, data, model }: { kind: string; data: unknown; model?: readonly unknown[] }) =>
        seam.write(conversation, {
          kind,
          data,
          ...(model === undefined ? {} : { model }),
        }),
      firstTurn: async () => (await seam.firstTurn(conversation)) ?? null,
      // The wire shape is deliberately loose (TypeBox cannot express a
      // discriminated union of content parts cheaply), so the cast back to the
      // seam's `MessageContent` is where the two meet.
      submit: ({
        requestId,
        content,
        whenBusy,
        origin,
      }: {
        requestId?: string;
        content: unknown;
        whenBusy?: string;
        origin?: string;
      }): Promise<SubmitResult> =>
        seam.submit(conversation, {
          ...(requestId === undefined ? {} : { requestId }),
          content: content as SubmitRequest["content"],
          ...(whenBusy === undefined ? {} : { whenBusy: whenBusy as SubmitRequest["whenBusy"] }),
          ...(origin === undefined ? {} : { origin }),
        }),
      artifacts: async () => [...((await seam.artifacts(conversation)) ?? [])],
      history: async ({ limit, offset }: { limit: number; offset: number }) => [
        ...((await seam.history(conversation, { limit, offset })) ?? []),
      ],
      image: async ({ entryId, index }: { entryId: number; index: number }) =>
        (await seam.image(conversation, entryId, index)) ?? null,
      comments: async () => [...((await seam.comments(conversation)) ?? [])],
      addComment: async (input: {
        file: string;
        line?: number;
        endLine?: number;
        charStart?: number;
        charEnd?: number;
        quote?: string;
        occurrence?: number;
        region?: CommentRegion;
        text: string;
        author?: string;
        repo: string;
      }) => {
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
        // The wire shape is two optional fields; the seam's is a union. This is
        // where they meet, and a "neither" answer is turned into a refusal rather
        // than a lie about which one it was.
        if ("error" in result) return { error: result.error };
        return { comment: result.comment };
      },
      cropArtifactRegion: async ({ file, region }: { file: string; region: CommentRegion }) =>
        (await seam.cropArtifactRegion(conversation, file, region)) ?? null,
      resolveComment: async ({ commentId, resolved }: { commentId: string; resolved: boolean }) =>
        seam.resolveComment(conversation, commentId, resolved),
      noteCommentSubmission: async ({
        commentId,
        submissionId,
      }: {
        commentId: string;
        submissionId: number;
      }) => {
        await seam.noteCommentSubmission(conversation, commentId, submissionId);
        return null;
      },
      commentThread: async ({ commentId }: { commentId: string }) => [
        ...((await seam.commentThread(conversation, commentId)) ?? []),
      ],
    };
  });

  return host;
}

export interface LinkSessionHostOptions {
  /** A chord host on the *client* side, already connected upstream. */
  host: Host;
}

/** The seam, from the far side of a link. */
export function linkSessionHost(options: LinkSessionHostOptions): SessionHost {
  const { host } = options;

  const session = once(async () => host.get(SessionContract, {}));

  return {
    info: async () => {
      const root = await session();
      return (await host.root((ctx) => root.info({}, ctx))) as HostInfo;
    },

    list: async (options?: { limit?: number; offset?: number }) => {
      const ref = await session();
      return host.root((ctx) =>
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
      return host.root((ctx) => ref.listPage({
        limit: options.limit,
        offset: options.offset,
        ...(options.surfaces === undefined ? {} : { surfaces: [...options.surfaces] }),
      }, ctx));
    },

    resolve: async (name: string) => {
      const ref = await session();
      const found = await host.root((ctx) => ref.resolve({ name }, ctx));
      return found ?? undefined;
    },

    getOrCreate: async (name: string, agent: AgentConfig) => {
      const ref = await session();
      return host.root((ctx) => ref.getOrCreate({ name, agent: wireAgent(agent) }, ctx));
    },

    exists: async (conversationId: number) => {
      const root = await session();
      // The session-level `has` rather than a conversation reference: the whole point is not to open
      // one for a conversation that may not exist.
      return Boolean(await host.root((ctx) => root.has({ conversation: conversationId }, ctx)));
    },

    snapshot: (conversationId: number) =>
      withRef(host, session, conversationId, undefined, async (ref) => ref.view.value as ProjectedView),


    attach: async (conversationId: number, onFrame: (view: ProjectedView) => void): Promise<ViewHandle | undefined> => {
      const ref = await conversationRef(host, conversationId, session);
      if (!ref) return undefined;
      const snapshot = ref.view.value as ProjectedView;
      // The seam's contract: the current state arrives as the first frame, so a
      // caller never paints a stale snapshot over a newer one.
      onFrame(snapshot);
      const stop = ref.view.subscribe((value) => onFrame(value as ProjectedView));
      let detached = false;
      return {
        snapshot,
        detach() {
          if (detached) return;
          detached = true;
          stop();
          ref.release();
        },
      };
    },

    artifacts: (conversationId: number) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        (await host.root((ctx) => ref.artifacts({}, ctx))) as readonly ArtifactFile[],
      ),

    submit: (conversationId: number, request: SubmitRequest): Promise<SubmitResult> =>
      withRef(host, session, conversationId, { error: `no such conversation: ${conversationId}` }, async (ref) => {
        const result = await host.root((ctx) =>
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
        return ("submissionId" in result && result.submissionId !== undefined
          ? { submissionId: result.submissionId }
          : { error: result.error ?? "submit failed" }) as SubmitResult;
      }),

    history: (conversationId: number, options?: { limit?: number; offset?: number }) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        (await host.root((ctx) =>
          ref.history({ limit: options?.limit ?? 20, offset: options?.offset ?? 0 }, ctx),
        )) as readonly TranscriptMessage[],
      ),

    image: (conversationId: number, entryId: number, index: number) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        (await host.root((ctx) => ref.image({ entryId, index }, ctx))) ?? undefined,
      ),

    comments: (conversationId: number) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        (await host.root((ctx) => ref.comments({}, ctx))) as readonly CommentView[],
      ),

    addComment: (conversationId: number, input: CommentInput) =>
      withRef(host, session, conversationId, { error: `no such conversation: ${conversationId}` }, async (ref) => {
        const result = (await host.root((ctx) =>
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
        )) as { comment?: CommentView; error?: string };
        if (result.comment === undefined) {
          return { error: result.error ?? "the host declined the comment" };
        }
        return { comment: result.comment };
      }),

    cropArtifactRegion: (conversationId: number, file: string, region: CommentRegion) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        (await host.root((ctx) => ref.cropArtifactRegion({ file, region }, ctx))) ?? undefined,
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
          const result = (await host.root((ctx) => ref.resolveComment({ commentId, resolved }, ctx))) as
            | { changed?: boolean; id?: string; error?: string }
            | null;
          if (typeof result?.changed === "boolean" && typeof result.id === "string") {
            return { changed: result.changed, id: result.id };
          }
          return { error: result?.error ?? "the session host did not answer" };
        },
      ),

    noteCommentSubmission: (conversationId: number, commentId: string, submissionId: number) =>
      withRef(host, session, conversationId, undefined, async (ref) => {
        await host.root((ctx) => ref.noteCommentSubmission({ commentId, submissionId }, ctx));
      }),


    commentThread: (conversationId: number, commentId: string) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        (await host.root((ctx) => ref.commentThread({ commentId }, ctx))) as readonly CommentReply[],
      ),
    busy: (conversationId: number) =>
      withRef(host, session, conversationId, false, async (ref) =>
        Boolean(await host.root((ctx) => ref.busy({}, ctx))),
      ),
    state: (conversationId: number) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        ((await host.root((ctx) => ref.settings({}, ctx))) as ConversationState | null) ?? undefined,
      ),
    models: async () => {
      const root = await session();
      return (await host.root((ctx) => root.models({}, ctx))) as readonly ModelInfo[];
    },
    setModel: async (name: string, change: { provider: string; modelId: string; thinkingLevel?: string }) => {
      const root = await session();
      return host.root((ctx) =>
        root.setModel(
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
      const root = await session();
      return host.root((ctx) => root.create({ name, agent: wireAgent(agent) }, ctx));
    },
    bind: async (name: string, conversationId: number) => {
      const root = await session();
      const bound = await host.root((ctx) => root.bind({ name, conversation: conversationId }, ctx));
      return bound ?? undefined;
    },
    quota: async () => {
      const root = await session();
      return (await host.root((ctx) => root.quota({}, ctx))) as readonly ProviderQuota[];
    },
    modelFailures: async () => {
      const root = await session();
      return (await host.root((ctx) => root.modelFailures({}, ctx))) as readonly ProviderFailure[];
    },
    secrets: async () => {
      const root = await session();
      return (await host.root((ctx) => root.secrets({}, ctx))) as readonly { name: string; addedBy?: string }[];
    },
    setSecret: async (name: string, value: string, addedBy: string) => {
      const root = await session();
      const result = (await host.root((ctx) => root.setSecret({ name, value, addedBy }, ctx))) as {
        ok?: boolean;
        error?: string;
      };
      return result.ok === true ? { ok: true as const } : { error: result.error ?? "the host declined" };
    },
    removeSecret: async (name: string) => {
      const root = await session();
      return Boolean(await host.root((ctx) => root.removeSecret({ name }, ctx)));
    },
    label: async (name: string, text: string) => {
      const root = await session();
      return Boolean(await host.root((ctx) => root.label({ name, label: text }, ctx)));
    },
    compact: (conversationId: number, instructions?: string) =>
      withRef(host, session, conversationId, undefined, async (ref) => {
        await host.root((ctx) => ref.compact(instructions === undefined ? {} : { instructions }, ctx));
      }),
    // A conversation that is gone is not running anything, which is what `false` already means.
    abort: (conversationId: number) =>
      withRef(host, session, conversationId, false, async (ref) =>
        Boolean(await host.root((ctx) => ref.abort({}, ctx))),
      ),

    awaitSubmission: async (submissionId: number) => {
      const root = await session();
      return (await host.root((ctx) => root.awaitSubmission({ submissionId }, ctx))) as Settled;
    },
    submission: async (submissionId: number) => {
      const root = await session();
      return (await host.root((ctx) => root.submission({ submissionId }, ctx))) as SubmissionState;
    },
    write: async (conversationId: number, entry: AdapterEntry) => {
      // The one operation that throws for a missing conversation rather than reporting it: a notice
      // that could not be written is not a value any caller switches on, and `write` is called from
      // places that would have to invent an answer.
      const written = await withRef(host, session, conversationId, undefined, async (ref) =>
        (await host.root((ctx) =>
          ref.write(
            {
              kind: entry.kind,
              data: entry.data,
              ...(entry.model === undefined ? {} : { model: entry.model }),
            },
            ctx,
          ),
        )) as number,
      );
      if (written === undefined) throw new Error(`no such conversation: ${conversationId}`);
      return written;
    },
    recordVerdict: async (name: string, verdict: AdapterVerdict) => {
      const root = await session();
      await host.root((ctx) => root.recordVerdict({ name, verdict }, ctx));
    },
    verdict: async (name: string) => {
      const root = await session();
      return ((await host.root((ctx) => root.verdict({ name }, ctx))) as AdapterVerdict | null) ?? undefined;
    },
    firstTurn: (conversationId: number) =>
      withRef(host, session, conversationId, undefined, async (ref) =>
        ((await host.root((ctx) => ref.firstTurn({}, ctx))) as {
          userText: string;
          assistantText: string;
        } | null) ?? undefined,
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
  run: (ref: ConversationRef) => Promise<T>,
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
type Session = (() => Promise<Record<string, any>>) & { forget(): void };

/** A chord reference to one conversation object, as this module uses it. */
type ConversationRef = {
  readonly view: { readonly value: unknown; subscribe(fn: (value: unknown) => void): () => void };
  release(): void;
} & Record<string, any>;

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
): Promise<ConversationRef | undefined> {
  let root: Record<string, any>;
  try {
    root = await session();
    // One extra round trip per open, not per frame: a chord object would
    // otherwise spring into existence for a conversation that does not exist.
    const exists = await host.root((ctx) => root.has({ conversation: conversationId }, ctx));
    if (!exists) return undefined;
    const ref = await host.get(ConversationContract, { conversation: conversationId });
    return ref as { view: { value: unknown; subscribe(fn: (value: unknown) => void): () => void }; release(): void } & Record<string, any>;
  } catch (error) {
    if (isChordError(error) && UNREACHABLE_CODES.has(error.code)) {
      // The session object is resolved once and cached (see `once`), so a promise rejected by a
      // broken link would be handed to every later call forever — including after the link came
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
 * The only difference is `readonly` versus mutable arrays, which TypeBox's `Static` produces as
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
 * Resolve once, then reuse: the session object is a singleton per client host — with a way to forget
 * it when the link that carried it is gone (see `HostUnreachableError`).
 */
function once<T>(factory: () => Promise<T>): { (): Promise<T>; forget(): void } {
  let value: Promise<T> | undefined;
  const once = () => {
    value ??= factory();
    return value;
  };
  return Object.assign(once, {
    forget: () => {
      value = undefined;
    },
  });
}

export const ViewSchema = Type.Object({
  liveText: Type.String(),
  /** What the turn has already said, before the message now being generated. */
  turnText: Type.String(),
  busy: Type.Boolean(),
  lastAssistantText: Type.String(),
  tools: Type.Array(
    Type.Object({
      callId: Type.String(),
      name: Type.String(),
      status: Type.Union([Type.Literal("pending"), Type.Literal("running"), Type.Literal("done")]),
      output: Type.Optional(Type.String()),
      // Tool arguments are whatever the model passed. JSON-safe in practice (they
      // came from a JSON request), and the only consumer is the status line.
      arguments: Type.Optional(Type.Unknown()),
    }),
  ),
});

export type ViewValue = Static<typeof ViewSchema>;

export const NamedConversationSchema = Type.Object({
  surface: Type.Optional(Type.String()),
  conversationId: Type.Number(),
  name: Type.String(),
  label: Type.Optional(Type.String()),
  model: Type.String(),
  thinking: Type.Optional(Type.String()),
  createdAt: Type.Number(),
  lastActivityAt: Type.Optional(Type.Number()),
});

/** Token and cost totals, summed over every model one conversation has used. */
export const UsageTotalsSchema = Type.Object({
  input: Type.Number(),
  output: Type.Number(),
  cacheRead: Type.Number(),
  cacheWrite: Type.Number(),
  total: Type.Number(),
  cost: Type.Number(),
});

/** What a status view needs about one conversation: counts and names, never entries. */
export const ConversationStateSchema = Type.Object({
  conversationId: Type.Number(),
  model: Type.String(),
  provider: Type.String(),
  modelId: Type.String(),
  thinkingLevel: Type.Optional(Type.String()),
  supportedLevels: Type.Optional(Type.Array(Type.String())),
  usage: Type.Optional(UsageTotalsSchema),
  entries: Type.Number(),
});

/** A model as a picker lists it. */
export const ModelInfoSchema = Type.Object({
  provider: Type.String(),
  id: Type.String(),
  label: Type.String(),
  thinkingLevels: Type.Optional(Type.Array(Type.String())),
});

/** Where the host is running. Diagnostics, and the `/engine` report. */
export const HostInfoSchema = Type.Object({
  dbPath: Type.String(),
  cwd: Type.String(),
  startedAt: Type.Number(),
});

/** An adapter's verdict about a conversation — the notification validator's record. */
export const AdapterVerdictSchema = Type.Object({
  verdict: Type.Union([Type.Literal("YES"), Type.Literal("NO")]),
  reason: Type.String(),
  notificationPosted: Type.Optional(Type.Boolean()),
  postFailed: Type.Optional(Type.Boolean()),
  error: Type.Optional(Type.String()),
  at: Type.Number(),
});

/**
 * How a submission ended, as the seam reports it.
 *
 * A loose object rather than a discriminated union, like the comment result: chord's schema language
 * has no cheap union, and `status` is the discriminator both ends already switch on.
 */
export const SettledSchema = Type.Object({
  status: Type.Union([Type.Literal("done"), Type.Literal("unanswered")]),
  text: Type.Optional(Type.String()),
  reason: Type.Optional(Type.String()),
  detail: Type.Optional(Type.Unknown()),
});

/**
 * Where a submission stands, as the seam reports it.
 *
 * `queued`/`placed` are still running; the settled pair carry the answer or the reason. Loose for the
 * same reason `SettledSchema` is: `status` is the discriminator both ends already switch on.
 */
export const SubmissionStateSchema = Type.Object({
  status: Type.Union([
    Type.Literal("queued"),
    Type.Literal("placed"),
    Type.Literal("done"),
    Type.Literal("unanswered"),
  ]),
  text: Type.Optional(Type.String()),
  reason: Type.Optional(Type.String()),
  detail: Type.Optional(Type.Unknown()),
});

/** One provider's quota, as `/quota` shows it. Mirrors `ProviderQuota` at the seam. */
export const ProviderQuotaSchema = Type.Object({
  provider: Type.String(),
  models: Type.Array(Type.String()),
  paid: Type.Boolean(),
  topUpUrl: Type.Optional(Type.String()),
  queried: Type.Boolean(),
  available: Type.Optional(Type.Boolean()),
  balance: Type.Optional(Type.String()),
  note: Type.Optional(Type.String()),
});

/** A recorded provider failure, as `/status` reports it. Mirrors `ProviderFailure` at the seam. */
export const ProviderFailureSchema = Type.Object({
  provider: Type.String(),
  kind: Type.String(),
  action: Type.String(),
  summary: Type.String(),
  persistent: Type.Boolean(),
  at: Type.Number(),
  conversationId: Type.Optional(Type.Number()),
  reason: Type.String(),
});

export const AgentConfigSchema = Type.Object({
  model: Type.Object({ provider: Type.String(), modelId: Type.String() }),
  thinkingLevel: Type.Optional(Type.String()),
  cwd: Type.Optional(Type.String()),
  /**
   * Tool names this conversation may use; absent means every tool.
   *
   * Carried because a deployment needs conversations that *cannot* run shell commands — a cron job
   * reading an inbox, a validator reading an email — and the alternative was a side-channel that
   * bypassed the seam entirely (a `tool_policy` entry written into a session file the durable engine
   * never opens).
   */
  tools: Type.Optional(Type.Array(Type.String())),
});

export const ContentPartSchema = Type.Union([
  Type.String(),
  Type.Array(
    Type.Object({
      type: Type.String(),
      text: Type.Optional(Type.String()),
      data: Type.Optional(Type.String()),
      mimeType: Type.Optional(Type.String()),
    }),
  ),
]);

export const SubmitResultSchema = Type.Object({
  submissionId: Type.Optional(Type.Number()),
  error: Type.Optional(Type.String()),
});

export const TranscriptMessageSchema = Type.Object({
  role: Type.Union([Type.Literal("user"), Type.Literal("assistant")]),
  text: Type.String(),
  at: Type.Optional(Type.Number()),
  entryId: Type.Optional(Type.Number()),
  /**
   * The surface this entry came from, when it was stamped.
   *
   * Carried because the seam's `TranscriptMessage` carries it: a client that reads history to decide
   * what to paint (the painter does exactly that) cannot ask "was this prompt already in my thread?"
   * without it. Absent means unknown, and unknown is handled conservatively.
   */
  origin: Type.Optional(Type.String()),
  images: Type.Optional(Type.Array(Type.Object({ mimeType: Type.String() }))),
});

export const ArtifactSchema = Type.Object({
  key: Type.String(),
  root: Type.String(),
  path: Type.String(),
  wrote: Type.Number(),
  edited: Type.Number(),
  entryId: Type.Optional(Type.Number()),
});

export const CommentAnchorSchema = Type.Object({
  changeId: Type.String(),
  originalLine: Type.Number(),
  content: Type.String(),
});

/**
 * A rectangle of a picture, in the picture's own pixels.
 *
 * The size travels with it for the same reason it is stored: a rectangle without the
 * picture's dimensions cannot tell whether the file it names is still the picture the
 * comment was written against.
 */
export const CommentRegionSchema = Type.Object({
  x: Type.Number(),
  y: Type.Number(),
  width: Type.Number(),
  height: Type.Number(),
  imageWidth: Type.Number(),
  imageHeight: Type.Number(),
  // Present for a PDF: the rectangle is a rectangle of one page.
  page: Type.Optional(Type.Number()),
});

/**
 * One comment, as it crosses the wire.
 *
 * `positions` travels with it because the host resolved them against the live
 * revision: an adapter drawing a highlight must not re-derive them, since it has
 * no repository to annotate against.
 */
export const CommentViewSchema = Type.Object({
  id: Type.String(),
  file: Type.String(),
  anchors: Type.Array(CommentAnchorSchema),
  region: Type.Optional(CommentRegionSchema),
  quote: Type.Optional(Type.String()),
  charStart: Type.Optional(Type.Number()),
  charEnd: Type.Optional(Type.Number()),
  occurrence: Type.Optional(Type.Number()),
  text: Type.String(),
  at: Type.Number(),
  author: Type.Optional(Type.String()),
  resolved: Type.Optional(Type.Boolean()),
  state: Type.Union([
    Type.Literal("visible"),
    Type.Literal("superseded"),
    Type.Literal("orphaned"),
    Type.Literal("resolved"),
    // Written but not yet sent: a reviewer's findings are a batch, so they are
    // invisible to everybody but their author until `comment_submit`.
    Type.Literal("draft"),
  ]),
  draft: Type.Optional(Type.Boolean()),
  positions: Type.Array(Type.Number()),
  successor: Type.Optional(
    Type.Object({
      revision: Type.String(),
      kind: Type.Union([
        Type.Literal("unchanged"),
        Type.Literal("moved"),
        Type.Literal("replaced"),
        Type.Literal("removed"),
      ]),
      start: Type.Number(),
      end: Type.Number(),
      quote: Type.Optional(Type.String()),
    }),
  ),
  atRevision: Type.Optional(Type.String()),
  atCommit: Type.Optional(Type.String()),
  submissions: Type.Optional(Type.Array(Type.Number())),
  replies: Type.Optional(
    Type.Array(
      Type.Object({ text: Type.String(), at: Type.Number(), author: Type.Optional(Type.String()) }),
    ),
  ),
});

export const CommentReplySchema = Type.Object({
  kind: Type.Union([Type.Literal("answer"), Type.Literal("note")]),
  text: Type.String(),
  at: Type.Optional(Type.Number()),
  submissionId: Type.Optional(Type.Number()),
  author: Type.Optional(Type.String()),
});

/**
 * The result of adding a comment.
 *
 * A loose object rather than a union of two shapes: chord's schema language has
 * no cheap discriminated union, and "either the stored comment or a reason it
 * was refused" is exactly two optional fields, which both ends already have to
 * check anyway.
 */
export const CommentCreateResultSchema = Type.Object({
  comment: Type.Optional(CommentViewSchema),
  error: Type.Optional(Type.String()),
});

/**
 * What resolving a thread answered: whether it changed, or why it could not.
 *
 * Two fields rather than a boolean, and the distinction is the bug this replaced: an id that
 * matched nothing came back as `false`, which every caller read as "already resolved" — so a
 * reviewer closed a thread that stayed open. A resolve that reached no comment is an error, and
 * an answer that is neither is not evidence of success either.
 */
export const CommentResolveResultSchema = Type.Object({
  changed: Type.Optional(Type.Boolean()),
  /** The full id the short one resolved to — the target every answer is about. */
  id: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
});

/** One conversation, as a remote object: its view is state, its actions are methods. */
const ConversationContract = remote("pi-bridge.conversation", {
  version: 1,
  input: Type.Object({ conversation: Type.Number() }),
  host: hostNamed("session-host"),
  variants: {
    default: {
      // State, not a stream: chord replicates a snapshot then deltas, which is
      // exactly what `attach` promises — and what makes a reconnect free.
      state: { view: ViewSchema },
      methods: {
        submit: method(
          Type.Object({
            requestId: Type.Optional(Type.String()),
            content: ContentPartSchema,
            whenBusy: Type.Optional(Type.String()),
            // The surface that submitted: `gchat`, `webui`, `cron`. Recorded so a
            // painter can tell its own messages from another surface's.
            origin: Type.Optional(Type.String()),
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
        settings: method(Type.Object({}), Type.Union([ConversationStateSchema, Type.Null()])),
        /**
         * Is a turn running here, right now?
         *
         * A boolean of its own rather than a field of `settings`: three callers ask only this, and
         * `settings` opens the conversation to answer questions they did not ask.
         */
        busy: method(Type.Object({}), Type.Boolean()),
        artifacts: method(Type.Object({}), Type.Array(ArtifactSchema)),
        history: method(
          Type.Object({ limit: Type.Number(), offset: Type.Number() }),
          Type.Array(TranscriptMessageSchema),
        ),
        image: method(
          Type.Object({ entryId: Type.Number(), index: Type.Number() }),
          Type.Union([Type.Object({ mimeType: Type.String(), data: Type.String() }), Type.Null()]),
        ),
        // Review comments. The anchors are derived host-side from the artifact
        // repository's own annotation, so what crosses is a *selection* on the
        // way in and resolved *positions* on the way out.
        comments: method(Type.Object({}), Type.Array(CommentViewSchema)),
        addComment: method(
          Type.Object({
            // The repository the file is in, absolute. Required: a comment names its file and
            // where that file lives, so no reader has to search for it.
            repo: Type.String(),
            file: Type.String(),
            // Optional: a *rendered* document reports the selected text and the
            // host derives the line from it, so this is absent when commenting on
            // Markdown rather than on a numbered source view.
            line: Type.Optional(Type.Number()),
            endLine: Type.Optional(Type.Number()),
            charStart: Type.Optional(Type.Number()),
            charEnd: Type.Optional(Type.Number()),
            quote: Type.Optional(Type.String()),
            occurrence: Type.Optional(Type.Number()),
            // A picture's position: present instead of the line fields when the comment
            // is about part of an image.
            region: Type.Optional(CommentRegionSchema),
            text: Type.String(),
            author: Type.Optional(Type.String()),
          }),
          CommentCreateResultSchema,
        ),
        /** The part of a picture a comment selected, cut out — base64, ready to attach. */
        cropArtifactRegion: method(
          Type.Object({ file: Type.String(), region: CommentRegionSchema }),
          Type.Union([
            Type.Object({
              data: Type.String(),
              mimeType: Type.String(),
              width: Type.Number(),
              height: Type.Number(),
            }),
            Type.Null(),
          ]),
        ),
        resolveComment: method(
          Type.Object({ commentId: Type.String(), resolved: Type.Boolean() }),
          CommentResolveResultSchema,
        ),
        noteCommentSubmission: method(
          Type.Object({ commentId: Type.String(), submissionId: Type.Number() }),
          Type.Null(),
        ),
        commentThread: method(
          Type.Object({ commentId: Type.String() }),
          Type.Array(CommentReplySchema),
        ),
        /**
         * Write an adapter-authored entry into the conversation: a notice, not a model turn.
         *
         * `data` is the adapter's own shape. The host stores it and hands it back to readers; it is
         * deliberately untyped here, because the seam's job is to carry it, not to interpret it.
         */
        write: method(
          Type.Object({
            kind: Type.String(),
            data: Type.Unknown(),
            model: Type.Optional(Type.Array(Type.Unknown())),
          }),
          Type.Number(),
        ),
        /** The first user/assistant exchange, for a title. Extracted host-side, as it always is. */
        firstTurn: method(
          Type.Object({}),
          Type.Union([Type.Object({ userText: Type.String(), assistantText: Type.String() }), Type.Null()]),
        ),
        /** Summarise the history now. Instructions are free text. */
        compact: method(Type.Object({ instructions: Type.Optional(Type.String()) }), Type.Null()),
        /** Stop whatever is running. True when something was stopped. */
        abort: method(Type.Object({}), Type.Boolean()),
      },
    },
  },
});

/** The session-level object: naming and listing. */
const SessionContract = remote("pi-bridge.session", {
  version: 1,
  input: Type.Object({}),
  host: hostNamed("session-host"),
  variants: {
    default: {
      methods: {
        list: method(
          Type.Object({ limit: Type.Optional(Type.Number()), offset: Type.Optional(Type.Number()) }),
          Type.Array(NamedConversationSchema),
        ),
        listPage: method(
          Type.Object({ limit: Type.Number(), offset: Type.Number(), surfaces: Type.Optional(Type.Array(Type.String())) }),
          Type.Object({ items: Type.Array(NamedConversationSchema), surfaces: Type.Array(Type.String()),
            total: Type.Number(), offset: Type.Number(), limit: Type.Number() }),
        ),
        /** Start a conversation nobody has named yet — the web index's "new chat". */
        create: method(
          Type.Object({ name: Type.String(), agent: AgentConfigSchema }),
          NamedConversationSchema,
        ),
        resolve: method(
          Type.Object({ name: Type.String() }),
          Type.Union([NamedConversationSchema, Type.Null()]),
        ),
        getOrCreate: method(
          Type.Object({ name: Type.String(), agent: AgentConfigSchema }),
          NamedConversationSchema,
        ),
        /**
         * Whether a conversation id exists.
         *
         * Needed because a chord object is created on demand: serving one for a
         * conversation the host does not have would make "gone" indistinguishable
         * from "empty", and the seam promises `undefined` for the former.
         */
        has: method(Type.Object({ conversation: Type.Number() }), Type.Boolean()),
        /**
         * The models a picker may offer, with their thinking levels.
         *
         * Session-level rather than per conversation because the list is a property of the
         * deployment, not of a thread — and one request serves every card and every command.
         */
        models: method(Type.Object({}), Type.Array(ModelInfoSchema)),
        /**
         * Change the model (and thinking level) a *named* conversation runs with.
         *
         * Keyed by name, like `create` and `bind`, because a model change has to update the
         * binding record and the conversation's agent in one commit — the binding is the adapter's
         * name → conversation mapping, and a card that changed only the conversation would disagree
         * with the next lookup by name.
         */
        setModel: method(
          Type.Object({
            name: Type.String(),
            provider: Type.String(),
            modelId: Type.String(),
            thinkingLevel: Type.Optional(Type.String()),
          }),
          Type.Object({ model: Type.String(), thinkingLevel: Type.Optional(Type.String()) }),
        ),
        /** Point a name at an existing conversation, keeping the previous label. */
        bind: method(
          Type.Object({ name: Type.String(), conversation: Type.Number() }),
          Type.Union([NamedConversationSchema, Type.Null()]),
        ),
        /** Set a conversation's display label. Adapter-facing text only. */
        label: method(Type.Object({ name: Type.String(), label: Type.String() }), Type.Boolean()),
        /**
         * Provider quotas.
         *
         * Session-level, because the answer is about the deployment's providers rather than about a
         * conversation — and because the check reads `models.json` and calls the providers, so it
         * can only run where the host is.
         */
        quota: method(Type.Object({}), Type.Array(ProviderQuotaSchema)),
        /**
         * Provider failures the bridge recorded, newest first.
         *
         * Unlike `quota`, this makes no network call: it is what the host saw when a turn
         * actually died, so it answers during an outage — which is the only time it is asked.
         */
        modelFailures: method(Type.Object({}), Type.Array(ProviderFailureSchema)),
        /** Where the host is running: storage path, working directory, start time. */
        info: method(Type.Object({}), HostInfoSchema),
        /**
         * Secret *names*, never values.
         *
         * There is deliberately no operation that returns a value: an adapter may write one and can
         * never read one, so a compromised or buggy surface cannot exfiltrate what it was trusted to
         * enter. `set` carries the value once, on the way in.
         */
        secrets: method(Type.Object({}), Type.Array(Type.Object({ name: Type.String(), addedBy: Type.Optional(Type.String()) }))),
        setSecret: method(
          Type.Object({ name: Type.String(), value: Type.String(), addedBy: Type.String() }),
          Type.Object({ ok: Type.Optional(Type.Boolean()), error: Type.Optional(Type.String()) }),
        ),
        removeSecret: method(Type.Object({ name: Type.String() }), Type.Boolean()),
        /**
         * Wait for a submission to settle.
         *
         * Session-level, not conversation-level: the id is enough — that is what makes it durable
         * across a host restart — and the Chat handler words its failure notices from the answer, so
         * an adapter that cannot wait cannot say why a turn produced nothing.
         */
        awaitSubmission: method(Type.Object({ submissionId: Type.Number() }), SettledSchema),
        /**
         * The same submission, answered now instead of when it settles.
         *
         * Beside `awaitSubmission` rather than replacing it: one caller needs the answer and can wait
         * (the Chat handler words its failure notice from it), the other needs to know whether to keep
         * waiting at all (a scheduled job, a status line) and must not hold a request open for a turn.
         */
        submission: method(Type.Object({ submissionId: Type.Number() }), SubmissionStateSchema),
        /**
         * The notification validator's record for a name.
         *
         * Keyed by name rather than conversation because that is what the adapter has: a Chat thread
         * is validated before it is necessarily a conversation.
         */
        recordVerdict: method(Type.Object({ name: Type.String(), verdict: AdapterVerdictSchema }), Type.Null()),
        verdict: method(
          Type.Object({ name: Type.String() }),
          Type.Union([AdapterVerdictSchema, Type.Null()]),
        ),
      },
    },
  },
});
