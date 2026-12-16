/**
 * The conversation protocol: what a *second* surface needs, and nothing else.
 *
 * This is the smallest thing that lets something other than the Chat bridge read a
 * conversation. It exists to be a test of the architecture as much as a feature: if a
 * new bridge needs server changes, the abstraction is wrong, and one CLI is a day's work
 * to find that out rather than a week's.
 *
 * Three verbs, chosen by what the caller cannot do without:
 *
 *   GET  /v1/conversations                    which conversations exist, and their addresses
 *   GET  /v1/conversations/{id}/entries       entries after a cursor
 *   POST /v1/conversations/{id}/submissions   put words into the conversation
 *
 * What is deliberately absent is more interesting than what is here:
 *
 *   - **no cursor on the server.** `since` is the caller's own position. A surface that
 *     stops for a week resumes by remembering where it was, not by asking the server what
 *     it missed, and the server is not asked to remember who is reading it: delivery is the
 *     reader's state, and nobody else can hold it.
 *   - **no deliveries endpoint.** Confirming a delivery is for a surface that *posts
 *     somewhere*; a reader's confirmation is its own cursor advancing. Endpoints without a
 *     consumer are how a protocol grows a second, accidental architecture.
 *   - **no streams at all.** Delivery is a poll with a cursor: there is no connection to lose, no
 *     heartbeat to miss and no reconnect ladder, and a timeout is an ordinary answer. Live state
 *     rides along on the same request (`observe=1`), which is enough because text is read, not
 *     watched at sixty frames a second.
 *
 * Reads are grouped by entry, because a surface shows *entries*: one answer is one
 * message even when the transcript holds several messages for it (a turn emits an entry
 * per message, and only the stamped one is the answer).
 */
import type http from "node:http";

import { entriesAfter, entriesBefore } from "../durable/entries.js";
import type { SessionHost } from "../session-host/api.js";
import { bodyFailure, readJsonBody } from "../shared/serve-routes.js";

export interface ConversationAddress {
  conversationId: number;
  /** Where it lives, e.g. `spaces/S/threads/T`. Opaque strings: the server does not parse them. */
  address: string;
  /** A human name, when one has been set. */
  name?: string;
  lastActivityAt?: number;
}

export interface V1Deps {
  seam: SessionHost;
  /** Every conversation a bridge may read, with its address. */
  conversations(): Promise<readonly ConversationAddress[]>;
  /** Indexed global log on the SQLite host. Resolve the authorized scope only when there is news. */
  globalEntries?(
    since: number,
    limit: number,
    scope: () => Promise<ReadonlySet<number>>,
  ): Promise<EntryView[]>;
  /** Bearer token required for writes. Empty disables the check (tailnet-only). */
  token?: string;
  /**
   * Where activity comes from, when the deployment has it.
   *
   * Absent means the route is not served, which is how a deployment (or a test) says "no
   * activity stream here" without a flag.
   */
  activity?: {
    subscribe(listener: (event: { conversationId: number; kind: string; at: number }) => void): () => void;
  };
  /**
   * What a conversation created through this protocol starts as, when the caller names no agent.
   *
   * Host-side rather than in each caller: "the deployment's default model" is a fact about the box,
   * and the versions of it that lived in adapters had to re-derive it from `settings.json` on every
   * start. A caller that says nothing gets the default; a caller that cares says so.
   */
  defaultAgent?: { model: { provider: string; modelId: string }; thinkingLevel?: string };
  /**
   * The comment operations, when the deployment tracks comments at all.
   *
   * Absent means the routes answer 501 rather than 404: "not here" and "not configured" are
   * different answers, and a caller that got the first should not retry.
   */
  comments?: V1CommentDeps;
  /**
   * Add or remove one path in a conversation's artifact list.
   *
   * The protocol's half of the overlay the `artifact_list` tool writes: a person who knows a
   * file belongs in the drawer should not have to spend a model turn saying so. Absent means the
   * deployment has no artifact list, and the route is a 501 rather than a 404 — "not here" and
   * "not configured" are different answers, and a caller that got one should not retry the other.
   */
  artifactOverride?: (
    conversationId: number,
    action: "add" | "remove",
    path: string,
  ) => Promise<{ ok: true; path: string } | { ok: false; error: string }>;

}

export interface V1CommentDeps {
  /**
   * Write a comment into a conversation's document, anchored from the repository's annotation.
   *
   * The caller names a file and a line; the *anchors* are derived host-side, exactly as they are
   * for a person's selection in the viewer. That is the rule this route must not break — a tool
   * or CLI that supplied its own line numbers could pin a comment to a line that had already
   * moved, and the review pane would report it as a false positive for ever.
   */
  add(
    ownerConversationId: number,
    input: {
      file: string;
      line: number;
      endLine?: number;
      text: string;
      author: string;
      revision?: string;
      /**
       * The repository the file is in, absolute — required, and the reason is in
       * `addDraftComment`: a comment is stored against a file in a named repository so a later
       * reader can place it without searching. Declared here because a field the seam type does
       * not name is a field every implementation may drop, which is how this one came to be
       * passed by the client and discarded by the route.
       */
      repo?: string;
    },
    wroteFrom: number,
  ): Promise<{ id: string } | { error: string }>;
  /** Reply in an existing thread; the reply reaches every subscriber but its author. */
  reply(
    ownerConversationId: number,
    commentId: string,
    text: string,
    author: string,
    wroteFrom: number,
  ): Promise<{ id: string; notified: number[] } | { error: string }>;
  /** Publish every draft this conversation wrote, and notify the subscribers. */
  submit(
    ownerConversationId: number,
    draftIds: readonly string[],
    wroteFrom: number,
  ): Promise<{ sent: number; notified: number[] } | { error: string }>;
  /** Which of a conversation's comments are still drafts, for "publish them all". */
  drafts(
    ownerConversationId: number,
    wroteFrom: number,
  ): Promise<readonly string[]>;
  /** Every thread on a conversation's files, as the pane draws them. */
  view?(ownerConversationId: number): Promise<readonly unknown[]>;
  /**
   * Close, or reopen, one thread — by full id, or by the short id a notification carried.
   *
   * An id that names no comment, or two, is an error rather than `changed: false`: this is the
   * verb a reviewer uses to close a finding, and the two answers are not interchangeable. Every
   * success names the full id it resolved to, so a no-op is about a comment that exists.
   */
  resolve?(
    ownerConversationId: number,
    commentId: string,
    resolved: boolean,
  ): Promise<{ changed: boolean; id: string } | { error: string }>;
}

export interface EntryView {
  /**
   * Which conversation the entry belongs to.
   *
   * The log is global, so a reader of `GET /v1/poll` gets entries from every conversation it
   * serves and cannot otherwise tell them apart. Without it the painter consumed each prompt as
   * `conversationId: undefined` and asked the host about a conversation that does not exist —
   * which failed the whole Session, not just that entry.
   */
  conversationId: number;
  entryId: number;
  role: "user" | "assistant";
  text: string;
  at?: number;
  /** The surface that produced it, when stamped at submit time. Absent means unknown. */
  origin?: string;
  /**
   * Images attached to this entry, in order — enough to know a message has pictures and fetch each
   * by `(entryId, index)` on the artifact routes.
   *
   * Carried because dropping it is silent: the field has no reader here yet, but a surface that
   * rebuilds an entry field by field (as every one of these three sites does) loses anything the
   * interface does not name, and the web UI hit exactly that with a message that was only a picture.
   */
  images?: readonly { mimeType: string }[];
}

const MAX_LIMIT = 200;

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function authorized(deps: V1Deps, header: string | undefined): boolean {
  if (!deps.token) return true;
  return header === `Bearer ${deps.token}`;
}

/**
 * Handle one `/v1` request. Returns false when the path is not ours, so the caller can
 * keep its own routing. Never throws for a bad request: a protocol that answers with a
 * stack trace is a protocol nobody can build a client against.
 */
export async function handleV1(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  deps: V1Deps,
): Promise<boolean> {
  if (!url.pathname.startsWith("/v1/")) return false;

  if (req.method === "GET" && url.pathname === "/v1/conversations") {
    const items = await deps.conversations();
    // Paged like every other list here: this returned every binding (178 on this deployment, and
    // growing), which is a shape that is cheap now and a problem the day it is not. `more` says
    // whether another page exists without a second count.
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? items.length) || items.length));
    const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
    const page = items.slice(offset, offset + limit);
    json(res, 200, {
      offset,
      limit,
      more: offset + page.length < items.length,
      items: page.map((conversation) => ({
        conversationId: conversation.conversationId,
        address: conversation.address,
        ...(conversation.name === undefined ? {} : { name: conversation.name }),
        ...(conversation.lastActivityAt === undefined ? {} : { lastActivityAt: conversation.lastActivityAt }),
      })),
    });
    return true;
  }

  // --- Start, or find, the conversation an address names ------------------------
  //
  // The catalogue *returns* an address and could not accept one, which left a caller holding the name
  // it knows (`spaces/S/<threadKey>`) with no route to act on it: it had to page the whole catalogue
  // and hope. A cron job knows exactly one thing, the thread it is about, and this is how it turns that
  // into a conversation it can submit to.
  //
  // Idempotent by address, so a caller may always POST and then read `conversationId` off the answer:
  // 201 when it was created, 200 when it already existed. That is what makes "get or create" safe to
  // retry, which a job that runs on a schedule needs.
  if (req.method === "POST" && url.pathname === "/v1/conversations") {
    if (!authorized(deps, req.headers.authorization)) {
      json(res, 401, { ok: false, error: "unauthorized" });
      return true;
    }
    const parsed = await readJsonBody(req, 64 * 1024);
    if (!parsed.ok) {
      const failure = bodyFailure(parsed.reason);
      json(res, failure.status, { ok: false, error: failure.error });
      return true;
    }
    const body = parsed.value;
    const address = typeof (body as { address?: unknown }).address === "string"
      ? (body as { address: string }).address.trim()
      : "";
    if (address === "") {
      json(res, 400, { ok: false, error: "address is required" });
      return true;
    }
    const requested = (body as { agent?: unknown }).agent;
    const agent =
      requested === undefined
        ? deps.defaultAgent
        : (requested as { model?: { provider?: unknown; modelId?: unknown }; thinkingLevel?: unknown; tools?: unknown });
    if (agent === undefined || typeof agent.model?.provider !== "string" || typeof agent.model?.modelId !== "string") {
      json(res, 400, {
        ok: false,
        error: deps.defaultAgent === undefined
          ? "no default agent is configured, so agent.model is required"
          : "agent.model.provider and agent.model.modelId are required",
      });
      return true;
    }
    const tools = Array.isArray((agent as { tools?: unknown }).tools)
      ? ((agent as { tools: unknown[] }).tools.filter((name): name is string => typeof name === "string"))
      : undefined;

    const existing = await deps.seam.resolve(address);
    if (existing) {
      json(res, 200, {
        conversationId: existing.conversationId,
        address,
        ...(existing.label === undefined ? {} : { name: existing.label }),
      });
      return true;
    }
    const created = await deps.seam.getOrCreate(address, {
      model: { provider: agent.model.provider, modelId: agent.model.modelId },
      ...(typeof (agent as { thinkingLevel?: unknown }).thinkingLevel === "string"
        ? { thinkingLevel: (agent as { thinkingLevel: string }).thinkingLevel }
        : {}),
      ...(tools === undefined || tools.length === 0 ? {} : { tools }),
    });
    json(res, 201, {
      conversationId: created.conversationId,
      address,
      ...(created.label === undefined ? {} : { name: created.label }),
    });
    return true;
  }

  // --- One conversation's current state, once ----------------------------------
  //
  // The busy flag and the live text without a subscription: what a bridge asks when it wants to
  // know "is a turn running here" — the painter's `busy` check, and the restart gate's quiet test.
  // A single snapshot rather than an SSE stream, because it is a question, not a watch.
  const one = /^\/v1\/conversations\/(\d+)$/.exec(url.pathname);
  if (one && req.method === "GET") {
    const conversationId = Number(one[1]);
    const view = await deps.seam.snapshot(conversationId);
    if (!view) {
      json(res, 404, { ok: false, error: `no such conversation: ${conversationId}` });
      return true;
    }
    json(res, 200, {
      conversationId,
      view: {
        liveText: view.liveText,
        turnText: view.turnText,
        busy: view.busy,
        lastAssistantText: view.lastAssistantText,
        tools: view.tools,
      },
    });
    return true;
  }

  // --- One submission, once ----------------------------------------------------
  //
  // This route was deleted for having no consumer, with the note that it would come back with one.
  // It has one now: `bridge-cli ask --await` decides whether a cron job retries next run or marks an
  // email seen, and that decision turns on *why* a turn produced nothing — a question the log cannot
  // answer, because the log holds no failed turn at all.
  //
  // Bounded by construction: `wait` caps how long this may be held, and the default is zero. The
  // alternative — blocking until the turn settles — is a request that can outlive its client, which
  // is why the answer is a *state* with two running values rather than an await.
  const submission = /^\/v1\/submissions\/(\d+)$/.exec(url.pathname);
  if (submission && req.method === "GET") {
    const submissionId = Number(submission[1]);
    const waitSeconds = Math.min(60, Math.max(0, Number(url.searchParams.get("wait") ?? 0) || 0));
    const deadline = Date.now() + waitSeconds * 1000;
    let state = await deps.seam.submission(submissionId);
    while (waitSeconds > 0 && (state.status === "queued" || state.status === "placed") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      state = await deps.seam.submission(submissionId);
    }
    json(res, 200, { submissionId, ...state });
    return true;
  }


  const entries = /^\/v1\/conversations\/(\d+)\/entries$/.exec(url.pathname);
  if (entries && req.method === "GET") {
    const conversationId = Number(entries[1]);
    const since = Math.max(0, Number(url.searchParams.get("since") ?? 0) || 0);
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number(url.searchParams.get("limit") ?? 50) || 50));

    // `undefined` from the host means "no such conversation", which is a 404 rather than
    // an empty list: a reader must be able to tell "nothing new" from "gone".
    const probe = await deps.seam.history(conversationId, { limit: 1, offset: 0 });
    if (probe === undefined) {
      json(res, 404, { ok: false, error: `no such conversation: ${conversationId}` });
      return true;
    }

    // `before=<entryId>` reads the same log the other way, for "show earlier": a surface has the
    // oldest entry it holds and asks what came before it. Without it a reader paging backwards has to
    // know offsets, which are counted from the newest and shift under a running turn.
    // `before=0` is "no anchor": the newest page, which a surface paints first and cannot ask for
    // with `since` (that reads forward from the oldest).
    const beforeParam = url.searchParams.get("before");
    if (beforeParam !== null) {
      const before = Math.max(0, Number(beforeParam) || 0);
      const prefix = await entriesBefore(
        { history: (id, pageLimit, offset) => deps.seam.history(id, { limit: pageLimit, offset }) },
        conversationId,
        before,
        { pageSize: limit },
      );
      json(res, 200, {
        conversationId,
        before,
        // Both, because they answer different questions: `atStart` is "older content exists" for a
        // reader that only has to know when to stop offering it, `reachedStart` is "the walk got to
        // the beginning" for one that may hold a window missing its oldest row.
        atStart: prefix.atStart,
        reachedStart: prefix.reachedStart,
        entries: prefix.entries.map(
          (entry): EntryView => ({
            conversationId,
            entryId: entry.entryId,
            role: entry.role,
            text: entry.text,
            ...(entry.at === undefined ? {} : { at: entry.at }),
            ...(entry.origin === undefined ? {} : { origin: entry.origin }),
            ...(entry.images === undefined ? {} : { images: entry.images }),
          }),
        ),
      });
      return true;
    }

    const window = await entriesAfter({ history: (id, pageLimit, offset) => deps.seam.history(id, { limit: pageLimit, offset }) }, conversationId, since, {
      pageSize: limit,
    });
    const after = window.entries
      .slice(0, limit)
      .map(
        (entry): EntryView => ({
          conversationId,
          entryId: entry.entryId,
          role: entry.role,
          text: entry.text,
          ...(entry.at === undefined ? {} : { at: entry.at }),
          ...(entry.origin === undefined ? {} : { origin: entry.origin }),
          ...(entry.images === undefined ? {} : { images: entry.images }),
        }),
      );
    json(res, 200, { conversationId, since, newest: window.newest, entries: after });
    return true;
  }

  // --- The log as a long poll: the same cursor, without a connection -------------
  //
  // A poll states its position, gets what is after it, and comes back. There is no subscription to
  // lose, no heartbeat to miss, and no reconnect ladder — a dead client is simply a client that
  // stopped asking, and a timeout is an ordinary answer. The replay window of the stream has no
  // meaning here either: a reader that is far behind gets a page and asks again, so nothing has to be
  // declared "too far" at all.
  //
  // `wait` blocks until something happens or the time runs out, and `batch` delays the answer by a
  // few hundred milliseconds after the first sign of life so a turn's burst — prompt, commentary,
  // answer — arrives in one response rather than three. That is not a compromise on promptness: the
  // Chat bridge already coalesces its PATCHes at 250ms, so this is the cadence text has always been
  // rendered at.
  if (url.pathname === "/v1/poll" && req.method === "GET") {
    const since = Math.max(0, Math.floor(Number(url.searchParams.get("since") ?? 0) || 0));
    const onlyParam = url.searchParams.get("conversation");
    const only = onlyParam === null ? undefined : Number(onlyParam);
    if (only !== undefined && !Number.isFinite(only)) {
      json(res, 400, { ok: false, error: "conversation must be a number" });
      return true;
    }
    const observe = url.searchParams.get("observe") === "1";
    if (observe && only === undefined) {
      json(res, 400, { ok: false, error: "observe=1 needs conversation=<id>: a view is per turn" });
      return true;
    }

    const indexed = only === undefined ? deps.globalEntries : undefined;
    const scope = async () => new Set((await deps.conversations()).map((c) => c.conversationId));
    // Scoped reads still use fork-aware conversation history. A host without
    // the global SQLite index can also serve the protocol through its seam.
    const served = indexed ? new Set<number>() : await scope();
    if (only !== undefined && !served.has(only)) {
      json(res, 404, { ok: false, error: `no such conversation: ${only}` });
      return true;
    }
    const target = only === undefined ? served : new Set([only]);
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(url.searchParams.get("limit") ?? 200) || 200)));
    const waitMs = Math.min(60_000, Math.max(0, Number(url.searchParams.get("wait") ?? 25) * 1000 || 0));
    const batchMs = Math.min(2_000, Math.max(0, Number(url.searchParams.get("batch") ?? 250) || 0));
    const startedAt = Date.now();

    const read = async (): Promise<EntryView[]> => {
      if (indexed) return indexed(since, limit, scope);
      const merged: EntryView[] = [];
      for (const conversationId of target) {
        const window = await entriesAfter(
          { history: (id, pageLimit, offset) => deps.seam.history(id, { limit: pageLimit, offset }) },
          conversationId,
          since,
          { pageSize: Math.min(50, limit) },
        );
        merged.push(
          ...window.entries.map(
            (entry): EntryView => ({
              conversationId: entry.conversationId,
              entryId: entry.entryId,
              role: entry.role,
              text: entry.text,
              ...(entry.at === undefined ? {} : { at: entry.at }),
              ...(entry.origin === undefined ? {} : { origin: entry.origin }),
              ...(entry.images === undefined ? {} : { images: entry.images }),
            }),
          ),
        );
      }
      // The same global-order rule as the sweep: one cursor, so the oldest first.
      merged.sort((a, b) => a.entryId - b.entryId);
      return merged.slice(0, limit);
    };

    let entries = await read();
    const observed = observe && only !== undefined;
    let view = observed ? await deps.seam.snapshot(only) : undefined;

    const deadline = startedAt + waitMs;
    while (entries.length === 0 && waitMs > 0) {
      // What to wait for, when a client asks to observe: the *view* as well as the log.
      //
      // Entries only appear at a turn's boundaries, so waiting on them alone would hold a live-update
      // request for the full `wait` and then answer with a draft that is twenty-five seconds old.
      // The view is a plain snapshot, so the wait is "until it differs from the one I am about to
      // send" — a state change, not an event, which is exactly the shape of what is being watched.
      const baseline = view === undefined ? "" : JSON.stringify(view);
      // A frame function rather than a feed event: the activity feed announces turn boundaries and
      // deliberately carries no data, and this needs the data.
      await new Promise<void>((resolve) => {
        let done = false;
        let attached: { detach(): void } | undefined;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          unsubscribe();
          attached?.detach();
          resolve();
        };
        const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
        timer.unref?.();
        const unsubscribe = deps.activity
          ? deps.activity.subscribe((event) => {
              if (indexed || target.has(event.conversationId)) finish();
            })
          : () => {};
        if (observed && only !== undefined) {
          void deps.seam
            .attach(only, (frame) => {
              // The first frame of an attach is the current state, which is what `baseline` already
              // is; only a different one is news.
              if (JSON.stringify(frame) !== baseline) finish();
            })
            .then((handle) => {
              attached = handle ?? undefined;
              if (done) attached?.detach();
            })
            .catch(() => {
              // No view to watch: the timeout is the answer, as it is for a deployment with no feed.
            });
        }
      });
      if (batchMs > 0) await new Promise((resolve) => setTimeout(resolve, batchMs));
      entries = await read();
      if (observed) view = await deps.seam.snapshot(only);
      // An indexed poll listens before it knows its scope. An unrelated wake
      // with no deliverable entries must not end the wait or reset its budget.
      if (!indexed || Date.now() >= deadline) break;
    }

    const cursor = entries.length > 0 ? (entries[entries.length - 1] as EntryView).entryId : since;
    const waitedMs = Date.now() - startedAt;

    // Caching turns on one property: **the answer to "everything after X" is a prefix of an
    // append-only log**, so a response that carried entries stays true for ever — a later reader gets
    // the same prefix plus more, walks to its cursor, and asks again. A cached chain therefore gives
    // catch-up without touching the origin, and the worst a stale short answer costs is one extra
    // hop per entry.
    //
    // What must never be cached is an answer without entries: "nothing new" is a *state*, and cached
    // it would hand every later poll an instant empty response while the tunnel looked busy. Same for
    // `observe`, which is live state by definition. So the response is cacheable exactly when it is a
    // fact — and `waitedMs` remains the client's detector for a cache that got this wrong: no news
    // after 8ms, when it asked to wait 25s, did not come from here.
    const cacheable = entries.length > 0 && !observe;
    res.writeHead(200, {
      "Content-Type": "application/json",
      ...(cacheable
        ? {
            // Immutable prefix: safe to hold, and `must-revalidate` is deliberately absent so a
            // reader does not pay a round trip to be told what it already has. The TTL bounds how
            // stale a *short* prefix can get, which costs hops rather than correctness.
            // `private`, not `public`: the answer is a prefix of the log and cannot go stale, but it is
            // served on a deployment whose reads *can* become per-token, and `Vary: Authorization` is
            // only honoured by caches that bother. One dropped `Vary` merges two readers' answers;
            // a private cache costs a hop and cannot.
            "Cache-Control": "private, max-age=3600, immutable",
            "CDN-Cache-Control": "private, max-age=3600",
            "Surrogate-Control": "max-age=3600",
          }
        : {
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
            "CDN-Cache-Control": "no-store",
            "Surrogate-Control": "no-store",
            Pragma: "no-cache",
          }),
      "X-Poll-Waited-Ms": String(waitedMs),
      // Scope is the *server's* notion of what this caller may read, not part of the URL, so a cache
      // keyed only by URL would be wrong the day scope becomes per-token. Varying on it costs nothing
      // and keeps that door honest.
      Vary: "Authorization",
    });
    res.end(
      JSON.stringify({
        cursor,
        entries,
        waitedMs,
        ...(observe
          ? {
              busy: view?.busy === true,
              view: view === undefined ? null : { liveText: view.liveText, busy: view.busy, tools: view.tools },
            }
          : {}),
      }),
    );
    return true;
  }

  const submissions = /^\/v1\/conversations\/(\d+)\/submissions$/.exec(url.pathname);
  if (submissions && req.method === "POST") {
    if (!authorized(deps, req.headers.authorization)) {
      json(res, 401, { ok: false, error: "unauthorized" });
      return true;
    }
    const parsed = await readJsonBody(req, 64 * 1024);
    if (!parsed.ok) {
      const failure = bodyFailure(parsed.reason);
      json(res, failure.status, { ok: false, error: failure.error });
      return true;
    }
    const body = parsed.value;
    const text = typeof (body as { text?: unknown }).text === "string" ? (body as { text: string }).text : "";
    if (text.trim() === "") {
      json(res, 400, { ok: false, error: "text is required" });
      return true;
    }
    // **Absent means unknown, and unknown is reported as absent.** This used to substitute the literal
    // string "unknown", which no painter declares: a surface that omitted the field was stamped as a
    // surface that does not exist, so a reader could never tell "another surface said this" from "the
    // caller did not say". The seam already treats an absent origin as unknown, correctly.
    const origin = typeof (body as { origin?: unknown }).origin === "string" ? (body as { origin: string }).origin : undefined;
    // What to do when the conversation is mid-turn. Absent keeps `steer`, which is what every
    // caller before this assumed; `followUp` is the mode a *notification* wants — placed at the
    // turn's final boundary, never aborting a running tool. A person's steer stays the default
    // because a person interrupting is asking for exactly that.
    const whenBusyRaw = (body as { whenBusy?: unknown }).whenBusy;
    const whenBusy =
      whenBusyRaw === "followUp" || whenBusyRaw === "reject" || whenBusyRaw === "steer"
        ? whenBusyRaw
        : "steer";
    const result = await deps.seam.submit(Number(submissions[1]), {
      content: text,
      whenBusy,
      ...(origin === undefined ? {} : { origin }),
      ...(typeof (body as { requestId?: unknown }).requestId === "string"
        ? { requestId: (body as { requestId: string }).requestId }
        : {}),
    });
    if ("error" in result) {
      json(res, 400, { ok: false, error: result.error });
      return true;
    }
    json(res, 202, { ok: true, submissionId: result.submissionId });
    return true;
  }

  // --- Comments: the review system's own surface -------------------------------
  //
  // Four routes, because a review has four verbs: open a finding, answer one, publish the
  // batch, close a thread. They are here rather than behind a tool so that a *CLI* can reach
  // them — a sub-agent is an ordinary conversation with `bash`, and every conversation has
  // `bash`, whereas a tool is only present where an extension was installed at creation.
  const comments = /^\/v1\/conversations\/(\d+)\/comments$/.exec(url.pathname);
  const commentReplies = /^\/v1\/conversations\/(\d+)\/comments\/([^/]+)\/replies$/.exec(url.pathname);
  const commentResolve = /^\/v1\/conversations\/(\d+)\/comments\/([^/]+)\/resolve$/.exec(url.pathname);
  const commentSubmit = /^\/v1\/conversations\/(\d+)\/comments\/submit$/.exec(url.pathname);

  if (comments !== null || commentReplies !== null || commentResolve !== null || commentSubmit !== null) {
    if (deps.comments === undefined) {
      json(res, 501, { ok: false, error: "comments are not configured on this deployment" });
      return true;
    }
    if (!authorized(deps, req.headers.authorization)) {
      json(res, 401, { ok: false, error: "unauthorized" });
      return true;
    }
    // A GET has no body, and `readJsonBody` would fail on the empty stream before the route
    // below could answer. Only a write needs one.
    const parsed =
      req.method === "GET"
        ? ({ ok: true as const, value: {} })
        : await readJsonBody(req, 256 * 1024);
    if (!parsed.ok) {
      const failure = bodyFailure(parsed.reason);
      json(res, failure.status, { ok: false, error: failure.error });
      return true;
    }
    const body = parsed.value as {
      file?: unknown;
      line?: unknown;
      endLine?: unknown;
      text?: unknown;
      author?: unknown;
      wroteFrom?: unknown;
      revision?: unknown;
      ids?: unknown;
      /**
       * The repository the file is in, absolute. Required for a new comment — see `addDraftComment`.
       *
       * It was missing from this type while being *required* two layers down, so every write was
       * refused with "a comment needs the repository its file is in (--repo)" and no client could
       * satisfy it: the flag was parsed, sent, and dropped here. Three reviewers spent a turn each
       * discovering that before it was found.
       */
      repo?: unknown;
    };
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const author = typeof body.author === "string" ? body.author.trim() : "";
    // Who is writing, when it is not the owner of the document. A review writes into the
    // *reviewed* conversation's comments and is told about replies there, so the two ids differ
    // — and both have to be stated, or the subscription lands on the wrong conversation.
    const wroteFrom =
      typeof body.wroteFrom === "number" && Number.isFinite(body.wroteFrom)
        ? body.wroteFrom
        : Number((comments ?? commentReplies ?? commentResolve ?? commentSubmit)![1]);
    if (author === "" && req.method !== "GET") {
      json(res, 400, { ok: false, error: "author is required" });
      return true;
    }

    if (comments !== null && req.method === "GET") {
      // The view the pane reads, so a reviewer can see the threads it is about to add to —
      // including the replies already made. A body is not needed, and none is read.
      const view = await deps.comments.view?.(Number(comments[1]));
      if (view === undefined) {
        json(res, 501, { ok: false, error: "reading comments is not configured on this deployment" });
        return true;
      }
      json(res, 200, { ok: true, comments: view });
      return true;
    }

    if (comments !== null && req.method === "POST") {
      const file = typeof body.file === "string" ? body.file.trim() : "";
      const line = typeof body.line === "number" ? body.line : Number(body.line);
      if (file === "" || !Number.isFinite(line)) {
        json(res, 400, { ok: false, error: "file and line are required" });
        return true;
      }
      if (text === "") {
        json(res, 400, { ok: false, error: "a comment needs text" });
        return true;
      }
      const endLine = typeof body.endLine === "number" ? body.endLine : undefined;
      // The change this comment is about. A review covers a revision — often not the tip of the
      // series — and the comment belongs to *that* change. Absent means "whatever is being
      // looked at", which is right for a person in the viewer.
      const revision = typeof body.revision === "string" && body.revision.trim() !== ""
        ? body.revision.trim()
        : undefined;
      // Forwarded, not inferred. `addDraftComment` refuses a comment without it, because placing
      // one means answering "which repository" and a reader should not have to search for the
      // answer. An empty or absent value is passed through as absent so the refusal names the
      // missing field rather than this route inventing one.
      const repo = typeof body.repo === "string" && body.repo.trim() !== "" ? body.repo.trim() : undefined;
      const result = await deps.comments.add(
        Number(comments[1]),
        {
          file,
          line,
          ...(endLine === undefined ? {} : { endLine }),
          text,
          author,
          ...(revision === undefined ? {} : { revision }),
          ...(repo === undefined ? {} : { repo }),
        },
        wroteFrom,
      );
      if ("error" in result) {
        json(res, 400, { ok: false, error: result.error });
        return true;
      }
      json(res, 201, { ok: true, id: result.id, draft: true });
      return true;
    }

    if (commentReplies !== null && req.method === "POST") {
      if (text === "") {
        json(res, 400, { ok: false, error: "a reply needs text" });
        return true;
      }
      const result = await deps.comments.reply(
        Number(commentReplies[1]),
        decodeURIComponent(commentReplies[2]!),
        text,
        author,
        wroteFrom,
      );
      if ("error" in result) {
        json(res, 400, { ok: false, error: result.error });
        return true;
      }
      json(res, 201, { ok: true, id: result.id, notified: result.notified });
      return true;
    }

    if (commentSubmit !== null && req.method === "POST") {
      const ids = Array.isArray(body.ids)
        ? body.ids.filter((id): id is string => typeof id === "string")
        : await deps.comments.drafts(Number(commentSubmit[1]), wroteFrom);
      const result = await deps.comments.submit(Number(commentSubmit[1]), ids, wroteFrom);
      if ("error" in result) {
        json(res, 400, { ok: false, error: result.error });
        return true;
      }
      json(res, 200, { ok: true, sent: result.sent, notified: result.notified });
      return true;
    }

    if (commentResolve !== null && req.method === "POST") {
      // Resolving is the reviewer saying it is satisfied about *this thread*. It does not
      // unsubscribe anyone: a subscription is a delivery decision with its own route, and a
      // reviewer that resolves a thread still hears about a reply the owner writes there.
      if (deps.comments.resolve === undefined) {
        json(res, 501, { ok: false, error: "resolving is not configured on this deployment" });
        return true;
      }
      const result = await deps.comments.resolve(
        Number(commentResolve[1]),
        decodeURIComponent(commentResolve[2]!),
        true,
      );
      // A refusal, not a success with `changed: false`: the caller came here to close a thread, and
      // "no such comment" answered as "already resolved" is how one was reported closed while it
      // was still open. 400 like the reply route above, because the id is the caller's mistake.
      if ("error" in result) {
        json(res, 400, { ok: false, error: result.error });
        return true;
      }
      // The full id, always: `changed: false` without one was the shape that claimed a thread
      // was already closed when the id had matched nothing at all.
      json(res, 200, { ok: true, changed: result.changed, id: result.id });
      return true;
    }
  }

  // POST /v1/conversations/{id}/artifacts -- the artifact list's overlay, without a turn.
  //
  // Named like the conversation-scoped routes above rather than under a second prefix: it is one
  // more thing you can do to a conversation, and a caller that already knows the id should not
  // have to learn where the artifacts live.
  const artifactEdit = /^\/v1\/conversations\/(\d+)\/artifacts$/.exec(url.pathname);
  if (req.method === "POST" && artifactEdit) {
    if (deps.artifactOverride === undefined) {
      json(res, 501, { ok: false, error: "this deployment does not serve artifact lists" });
      return true;
    }
    // The shared reader, like every other POST here: a body that is not JSON and one that is
    // too large are different refusals, and `readJsonBody` already names both.
    const parsed = await readJsonBody(req, 64 * 1024);
    if (!parsed.ok) {
      const failure = bodyFailure(parsed.reason);
      json(res, failure.status, { ok: false, error: failure.error });
      return true;
    }
    const body = parsed.value as { action?: unknown; path?: unknown };
    const action = body.action;
    const target = body.path;
    if (action !== "add" && action !== "remove") {
      json(res, 400, { ok: false, error: 'action must be "add" or "remove"' });
      return true;
    }
    if (typeof target !== "string" || target.trim() === "") {
      json(res, 400, { ok: false, error: "path must be a non-empty string" });
      return true;
    }
    const result = await deps.artifactOverride(Number(artifactEdit[1]), action, target);
    if ("error" in result) {
      // The caller's mistake (outside the roots, another conversation's directory, no such
      // file), so a 400 with the reason rather than a 500 with no reason.
      json(res, 400, { ok: false, error: result.error });
      return true;
    }
    json(res, 200, { ok: true, path: result.path });
    return true;
  }

  json(res, 404, { ok: false, error: "not found" });
  return true;
}

