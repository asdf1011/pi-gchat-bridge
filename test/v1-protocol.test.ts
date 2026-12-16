/**
 * The protocol, and the second bridge that proves it.
 *
 * Two halves, tested against each other: the `/v1` handlers over a fake seam, and the CLI
 * client over a real HTTP server wrapping those handlers. That pairing is the point — the
 * claim being checked is not "the CLI works" but "a new surface needs no server changes",
 * and a conformance test is the only way to know whether the two ends agree.
 *
 * The cursor rule gets the most attention, because it is the one that decides whether a
 * bridge can be closed for a week: a first read adopts at the head (nothing replays), and
 * a second read resumes from the CLI's own file (nothing repeats).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import { handleV1, type ConversationAddress, type V1Deps, type V1CommentDeps } from "../src/session-host/v1-routes.js";
import { ActivityFeed } from "../src/durable/activity.js";
import {
  ensureConversation,
  review,
  sendMessage,
  runCli,
  loadState,
  saveState,
  say,
  tail,
  watch,
} from "../src/scripts/bridge-cli.js";
import type { SessionHost, TranscriptMessage } from "../src/session-host/api.js";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "v1-"));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
const statePath = (): string => path.join(scratch, `state-${++counter}.json`);

/** A conversation as the protocol sees it: entries with origins, and a submit that appends. */
function fakeSeam(
  messages: { entryId: number; role: "user" | "assistant"; text: string; origin?: string }[],
  options: { conversations?: number[] } = {},
) {
  const known = new Set(options.conversations ?? [1]);
  const submitted: { conversationId: number; text: string; origin?: string }[] = [];
  const seam = {
    history: async (conversationId: number, page?: { limit?: number; offset?: number }) => {
      if (!known.has(conversationId)) return undefined;
      const limit = page?.limit ?? 20;
      const offset = page?.offset ?? 0;
      const end = Math.max(0, messages.length - offset);
      return messages.slice(Math.max(0, end - limit), end) as readonly TranscriptMessage[];
    },
    submit: async (conversationId: number, request: { content: string; origin?: string }) => {
      submitted.push({ conversationId, text: request.content, ...(request.origin ? { origin: request.origin } : {}) });
      return { submissionId: 99 };
    },
  } as unknown as SessionHost;
  return { seam, submitted, messages };
}

/** The `/v1` routes behind a real socket, so the CLI is exercised over HTTP. */
async function serve(
  seam: SessionHost,
  addresses: ConversationAddress[] = [{ conversationId: 1, address: "spaces/S/threads/T", name: "test" }],
  token?: string,
): Promise<{ baseUrl: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void handleV1(req, res, url, {
      seam,
      conversations: async () => addresses,
      defaultAgent: { model: { provider: "deepseek", modelId: "flash" } },
      ...(token ? { token } : {}),
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("entries are grouped by entry and carry their origin", async () => {
  const { seam } = fakeSeam([
    { entryId: 4, role: "user", text: "from the browser", origin: "webui" },
    { entryId: 5, role: "assistant", text: "checking", },
    { entryId: 6, role: "assistant", text: "the answer", origin: "webui" },
  ]);
  const served = await serve(seam);
  try {
    const body = (await (await fetch(`${served.baseUrl}/v1/conversations/1/entries?since=3`)).json()) as {
      entries: { entryId: number; role: string; origin?: string }[];
      newest: number;
    };
    assert.deepEqual(
      body.entries.map((entry) => [entry.entryId, entry.origin]),
      [
        [4, "webui"],
        [5, undefined],
        [6, "webui"],
      ],
      "an unstamped entry is commentary, and absence is reported as absence",
    );
    assert.equal(body.newest, 6);
  } finally {
    await served.close();
  }
});

test("`since` is a filter, not a page offset", async () => {
  const { seam } = fakeSeam([
    { entryId: 10, role: "user", text: "old" },
    { entryId: 11, role: "assistant", text: "older answer" },
  ]);
  const served = await serve(seam);
  try {
    const body = (await (await fetch(`${served.baseUrl}/v1/conversations/1/entries?since=10`)).json()) as {
      entries: { entryId: number }[];
    };
    assert.deepEqual(body.entries.map((entry) => entry.entryId), [11], "strictly after the cursor");
  } finally {
    await served.close();
  }
});

test("an unknown conversation is 404, not an empty page", async () => {
  const { seam } = fakeSeam([], { conversations: [] });
  const served = await serve(seam);
  try {
    // A reader must be able to tell "nothing new" from "gone": both would otherwise look
    // like an empty list, and a bridge would keep adopting a conversation that is not there.
    assert.equal((await fetch(`${served.baseUrl}/v1/conversations/7/entries?since=0`)).status, 404);
  } finally {
    await served.close();
  }
});

test("a submission carries an origin, so it is a first-class message", async () => {
  const { seam, submitted } = fakeSeam([]);
  const served = await serve(seam);
  try {
    const response = await fetch(`${served.baseUrl}/v1/conversations/1/submissions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello from a terminal", origin: "cli" }),
    });
    assert.equal(response.status, 202);
    assert.deepEqual(submitted, [{ conversationId: 1, text: "hello from a terminal", origin: "cli" }]);
  } finally {
    await served.close();
  }
});

test("writes need the token when one is configured; reads do not", async () => {
  const { seam, submitted } = fakeSeam([{ entryId: 1, role: "user", text: "hi" }]);
  const served = await serve(seam, [{ conversationId: 1, address: "spaces/S" }], "s3cret");
  try {
    assert.equal((await fetch(`${served.baseUrl}/v1/conversations`)).status, 200);
    const denied = await fetch(`${served.baseUrl}/v1/conversations/1/submissions`, {
      method: "POST",
      body: JSON.stringify({ text: "nope" }),
    });
    assert.equal(denied.status, 401);
    assert.deepEqual(submitted, []);
  } finally {
    await served.close();
  }
});

test("the CLI adopts at the head on a first read, then resumes from its own file", async () => {
  const { seam } = fakeSeam([{ entryId: 7, role: "user", text: "already happened" }]);
  const served = await serve(seam);
  const file = statePath();
  const lines: string[] = [];
  const deps = { baseUrl: served.baseUrl, statePath: file, out: (line: string) => lines.push(line) };
  try {
    // First run: a captured conversation is not replayed at a person's terminal.
    await tail(deps, { conversationId: 1 });
    assert.match(lines.join("\n"), /adopted at entry 7/);
    assert.equal((await loadState(file)).conversations["1"]?.cursor, 7);

    // A new entry arrives; the second run prints it — and only it.
    seam.history = async (_id: number, page?: { limit?: number }) =>
      (page?.limit ?? 20) >= 2
        ? ([
            { entryId: 7, role: "user", text: "already happened" },
            { entryId: 8, role: "assistant", text: "and then this", origin: "gchat" },
          ] as readonly TranscriptMessage[])
        : ([{ entryId: 8, role: "assistant", text: "and then this", origin: "gchat" }] as readonly TranscriptMessage[]);
    lines.length = 0;
    await tail(deps, { conversationId: 1 });
    assert.deepEqual(lines, ["[8] assistant:gchat: and then this"]);

    // And a third run has nothing to say.
    lines.length = 0;
    await tail(deps, { conversationId: 1 });
    assert.deepEqual(lines, []);
  } finally {
    await served.close();
  }
});

test("the CLI speaks into the conversation, and names itself", async () => {
  const { seam, submitted } = fakeSeam([]);
  const served = await serve(seam);
  try {
    const lines: string[] = [];
    await say({ baseUrl: served.baseUrl, out: (line: string) => lines.push(line) }, 1, "say this");
    assert.deepEqual(submitted, [{ conversationId: 1, text: "say this", origin: "cli" }]);
    assert.match(lines[0] ?? "", /origin cli/);
  } finally {
    await served.close();
  }
});

test("the command line behaves like a person would expect", async () => {
  const { seam } = fakeSeam([{ entryId: 3, role: "user", text: "hi" }]);
  const served = await serve(seam);
  const lines: string[] = [];
  const deps = {
    baseUrl: served.baseUrl,
    statePath: statePath(),
    out: (line: string) => lines.push(line),
  };
  try {
    assert.equal(await runCli(["list"], deps), 0);
    assert.match(lines.join("\n"), /spaces\/S\/threads\/T/);

    lines.length = 0;
    assert.equal(await runCli(["tail"], deps), 2, "tail without a conversation is a usage error");
    assert.match(lines[0] ?? "", /needs --conversation/);

    lines.length = 0;
    assert.equal(await runCli(["say", "--conversation", "1"], deps), 2, "say without words is a usage error");
  } finally {
    await served.close();
  }
});

/* --- the two verbs a bridge needs to not be in-process ------------------------------ */

test("one conversation's state is a snapshot, not a subscription", async () => {
  // What the painter's busy check and the restart gate's quiet test both need: a question with an
  // answer, not a watch.
  const { seam } = fakeSeam([]);
  (seam as unknown as Record<string, unknown>).snapshot = async (id: number) =>
    id === 1 ? { liveText: "half", busy: true, lastAssistantText: "", tools: [] } : undefined;
  const served = await serve(seam);
  try {
    const body = (await (await fetch(`${served.baseUrl}/v1/conversations/1`)).json()) as {
      view: { busy: boolean; liveText: string };
    };
    assert.equal(body.view.busy, true);
    assert.equal(body.view.liveText, "half");
    assert.equal((await fetch(`${served.baseUrl}/v1/conversations/9`)).status, 404);
  } finally {
    await served.close();
  }
});

/* --- the log as a stream ------------------------------------------------------------ */

/** Read SSE events (skipping heartbeats) until `count` of them have arrived. */
async function readEvents(response: Response, count: number): Promise<{ event: string; data: string }[]> {
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const events: { event: string; data: string }[] = [];
  let buffer = "";
  while (events.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index = buffer.indexOf("\n\n");
    while (index !== -1) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? "message";
      const data = /^data: (.*)$/m.exec(block)?.[1] ?? "";
      if (event !== "heartbeat") events.push({ event, data });
      index = buffer.indexOf("\n\n");
    }
  }
  reader.cancel().catch(() => {});
  return events;
}

/** A seam whose history a test can grow, plus an activity feed to trigger the read-forward. */
function streamSeam(
  initial: {
    conversationId: number;
    entries: { entryId: number; role: "user" | "assistant"; text: string; origin?: string }[];
  }[],
) {
  const state = initial.map((conversation) => ({ ...conversation, entries: [...conversation.entries] }));
  const seam = {
    history: async (id: number, page?: { limit?: number; offset?: number }) => {
      const conversation = state.find((candidate) => candidate.conversationId === id);
      if (!conversation) return undefined;
      const limit = page?.limit ?? 20;
      const offset = page?.offset ?? 0;
      const end = Math.max(0, conversation.entries.length - offset);
      return conversation.entries.slice(Math.max(0, end - limit), end) as readonly TranscriptMessage[];
    },
    // The activity feed watches a turn to know when it settles; these tests only drive boundaries,
    // so the watch simply never reports an end.
    attach: async () => ({ snapshot: { liveText: "", busy: true, lastAssistantText: "", tools: [] }, detach() {} }),
    // `observe=1` asks for the running turn alongside the content.
    snapshot: async () => ({ liveText: "", busy: false, lastAssistantText: "", tools: [] }),
  } as unknown as SessionHost;
  return {
    seam,
    add(
      conversationId: number,
      entry: { entryId: number; role: "user" | "assistant"; text: string; origin?: string },
    ) {
      state.find((candidate) => candidate.conversationId === conversationId)?.entries.push(entry);
    },
  };
}

/** The `/v1` routes behind a socket, with an activity feed the test can drive. */
async function serveEvents(
  seam: SessionHost, addresses: ConversationAddress[], feed?: ActivityFeed, globalEntries?: V1Deps["globalEntries"],
) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    handleV1(req, res, url, {
      seam, conversations: async () => addresses, ...(feed ? { activity: feed } : {}),
      ...(globalEntries ? { globalEntries } : {}),
    })
      .then((handled) => {
        if (!handled && !res.headersSent) {
          res.writeHead(404);
          res.end("unhandled");
        }
      })
      .catch((error: unknown) => {
        console.error("v1 threw:", error);
        if (!res.headersSent) res.writeHead(500);
        res.end(String(error));
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    // An SSE connection is still open when the test finishes, and `close()` waits for it: drop the
    // sockets explicitly, or every stream test hangs in its own teardown.
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/**
 * The comments route, with the seam stubbed so the *route* is what is under test.
 *
 * `add` records what it was handed, which is the whole point: the failure this exists for was a
 * field the route accepted from the client and then did not pass on, and only the seam can see
 * that.
 */
async function serveComments(
  add: V1CommentDeps["add"],
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    handleV1(req, res, url, {
      seam: {} as SessionHost,
      conversations: async () => [],
      comments: {
        add,
        reply: async () => ({ id: "x", notified: [] }),
        resolve: async () => ({ changed: true, id: "x" }),
        drafts: async () => [],
        submit: async () => ({ sent: 0, notified: [] }),
        view: async () => [],
      },
    })
      .then((handled) => {
        if (!handled && !res.headersSent) {
          res.writeHead(404);
          res.end("unhandled");
        }
      })
      .catch((error: unknown) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(error));
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

test("a comment carries its repository from the request to the seam", async () => {
  // The bug this exists for: `addDraftComment` requires `repo`, the CLI sent it, and the route
  // declared its body type without it — so it was dropped in the middle and every write was
  // refused with "a comment needs the repository its file is in (--repo)". Three reviewers each
  // spent a turn discovering that no client could satisfy the requirement.
  const seen: unknown[] = [];
  const served = await serveComments(async (_owner, input) => {
    seen.push(input);
    return { id: "abc" };
  });
  try {
    const response = await fetch(`${served.baseUrl}/v1/conversations/7/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        file: "src/foo.ts",
        line: 12,
        text: "this allocates per call",
        author: "review",
        wroteFrom: 9,
        revision: "krlmzoqm",
        repo: "/workspace/artifacts/conversation/7/repo",
      }),
    });
    assert.equal(response.status, 201);
    assert.equal(seen.length, 1, "the seam was called");
    assert.equal(
      (seen[0] as { repo?: string }).repo,
      "/workspace/artifacts/conversation/7/repo",
      "the repository reaches the layer that requires it",
    );
  } finally {
    await served.close();
  }
});

test("a comment with no repository is refused, and the refusal names the field", async () => {
  // The route does not invent one: `addDraftComment` already refuses, and the honest answer is to
  // pass the absence through so the message is the one whose fix is obvious.
  //
  // The stub refuses *because the input says so*, rather than returning the refusal
  // unconditionally. Returning it unconditionally made this test unable to fail for its own
  // reason: the status and the message held whether or not the route passed `repo`, so only the
  // `undefined` assertion below was testing the route at all — and a route that dropped the field
  // entirely would have satisfied that too.
  const seen: unknown[] = [];
  const served = await serveComments(async (_owner, input) => {
    seen.push(input);
    if (input.repo === undefined) return { error: "a comment needs the repository its file is in (--repo)" };
    return { id: "abc" };
  });
  try {
    const response = await fetch(`${served.baseUrl}/v1/conversations/7/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file: "src/foo.ts", line: 1, text: "x", author: "review", wroteFrom: 9 }),
    });
    assert.equal(response.status, 400);
    assert.equal((seen[0] as { repo?: string }).repo, undefined, "absent stays absent");
    assert.match(((await response.json()) as { error: string }).error, /--repo/);
  } finally {
    await served.close();
  }
});

test("a poll returns what is after the cursor, and does not wait for more", async () => {
  const { seam } = streamSeam([
    {
      conversationId: 1,
      entries: [
        { entryId: 10, role: "user", text: "old" },
        { entryId: 11, role: "assistant", text: "new", origin: "gchat" },
      ],
    },
  ]);
  const served = await serveEvents(seam, [{ conversationId: 1, address: "spaces/S/threads/T" }]);
  try {
    const body = (await (await fetch(`${served.baseUrl}/v1/poll?since=10&wait=0`)).json()) as {
      cursor: number;
      entries: { entryId: number; text: string }[];
    };
    assert.deepEqual(body.entries.map((entry) => entry.entryId), [11]);
    assert.equal(
      (body.entries[0] as unknown as { conversationId?: number }).conversationId,
      1,
      "an unfiltered poll labels each entry; without it a global reader routes on undefined",
    );
    assert.equal(body.cursor, 11, "the cursor is the last thing handed over, so a client can resume");
  } finally {
    await served.close();
  }
});

test("a poll waits for a turn and comes back with its burst in one response", async () => {
  // The shape this replaces a subscription with: block until something happens, then answer. The
  // batch window is why a turn's prompt and answer arrive together rather than as two round trips.
  const { seam, add } = streamSeam([{ conversationId: 1, entries: [] }]);
  const feed = new ActivityFeed({ seam });
  const served = await serveEvents(seam, [{ conversationId: 1, address: "spaces/S/threads/T" }], feed);
  try {
    const started = Date.now();
    const pending = fetch(`${served.baseUrl}/v1/poll?since=0&wait=5&batch=80&conversation=1`);
    await new Promise((resolve) => setTimeout(resolve, 30));

    add(1, { entryId: 20, role: "user", text: "the prompt", origin: "gchat" });
    feed.started(1);
    // The answer lands inside the batch window, so one response carries both.
    await new Promise((resolve) => setTimeout(resolve, 20));
    add(1, { entryId: 21, role: "assistant", text: "the answer", origin: "gchat" });

    const body = (await (await pending).json()) as { cursor: number; entries: { entryId: number }[] };
    assert.deepEqual(body.entries.map((entry) => entry.entryId), [20, 21], "one response, in order");
    assert.equal(body.cursor, 21);
    assert.ok(Date.now() - started < 5_000, "it came back on the event, not on the timeout");
  } finally {
    await served.close();
    feed.close();
  }
});

test("a poll with nothing to report times out and says so by returning the same cursor", async () => {
  const { seam } = streamSeam([{ conversationId: 1, entries: [] }]);
  const served = await serveEvents(seam, [{ conversationId: 1, address: "spaces/S/threads/T" }]);
  try {
    const started = Date.now();
    const body = (await (await fetch(`${served.baseUrl}/v1/poll?since=99&wait=0.15`)).json()) as {
      cursor: number;
      entries: unknown[];
    };
    assert.deepEqual(body.entries, []);
    assert.equal(body.cursor, 99, "a timeout is an ordinary answer, not an error");
    assert.ok(Date.now() - started >= 100, "and it did wait");
  } finally {
    await served.close();
  }
});

test("observe adds the running turn to the same response, and needs a conversation", async () => {
  const { seam } = streamSeam([{ conversationId: 1, entries: [] }]);
  (seam as unknown as Record<string, unknown>).snapshot = async () => ({
    liveText: "half",
    busy: true,
    lastAssistantText: "",
    tools: [],
  });
  const served = await serveEvents(seam, [{ conversationId: 1, address: "spaces/S/threads/T" }]);
  try {
    const body = (await (await fetch(`${served.baseUrl}/v1/poll?since=0&wait=0&conversation=1&observe=1`)).json()) as {
      busy: boolean;
      view: { liveText: string };
    };
    assert.equal(body.busy, true);
    assert.equal(body.view.liveText, "half", "live text arrives in the same response as content");

    // Unfiltered observation would be a view snapshot per conversation — refused, as with live=1.
    assert.equal((await fetch(`${served.baseUrl}/v1/poll?observe=1&wait=0`)).status, 400);
  } finally {
    await served.close();
  }
});

test("a poll that carried entries is cacheable, an empty one never is", async () => {
  // The distinction is prefix-ness. "Everything after X" is a prefix of an append-only log, so an
  // answer with entries stays true for ever and a cached chain gives catch-up without the origin.
  // An *empty* answer is a state: cached, every later poll gets an instant "nothing new" and the
  // client spins while the tunnel looks busy.
  const { seam } = streamSeam([
    { conversationId: 1, entries: [{ entryId: 11, role: "assistant", text: "news", origin: "gchat" }] },
  ]);
  const served = await serveEvents(seam, [{ conversationId: 1, address: "spaces/S/threads/T" }]);
  try {
    const withNews = await fetch(`${served.baseUrl}/v1/poll?since=10&wait=0&conversation=1`);
    assert.match(withNews.headers.get("cache-control") ?? "", /max-age=3600/);
    assert.match(withNews.headers.get("cache-control") ?? "", /immutable/);
    assert.match(
      withNews.headers.get("cache-control") ?? "",
      /private/,
      "not `public`: one cache that drops Vary would merge two readers' answers",
    );
    assert.equal(withNews.headers.get("vary"), "Authorization", "scope is not in the URL, so it must vary");

    // Observation is live state, so it de-duplicates the cacheable answer above.
    const observed = await fetch(`${served.baseUrl}/v1/poll?since=10&wait=0&conversation=1&observe=1`);
    assert.match(observed.headers.get("cache-control") ?? "", /no-store/);

    // Nothing new: a state, never a fact.
    const empty = await fetch(`${served.baseUrl}/v1/poll?since=99&wait=0&conversation=1`);
    assert.match(empty.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(empty.headers.get("cdn-cache-control"), "no-store");
  } finally {
    await served.close();
  }
});

test("a poll reports how long it waited, so a cached empty answer is detectable", async () => {
  const { seam } = streamSeam([{ conversationId: 1, entries: [] }]);
  const served = await serveEvents(seam, [{ conversationId: 1, address: "spaces/S/threads/T" }]);
  try {
    const response = await fetch(`${served.baseUrl}/v1/poll?since=5&wait=0.15`);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(response.headers.get("pragma"), "no-cache");

    const body = (await response.json()) as { waitedMs: number; cursor: number };
    assert.ok(body.waitedMs >= 100, "it reports its own patience, which is what makes a cached answer detectable");
    assert.equal(response.headers.get("x-poll-waited-ms"), String(body.waitedMs));
    assert.equal(body.cursor, 5, "and the cursor is unchanged, so a client resumes exactly where it was");
  } finally {
    await served.close();
  }
});

test("the CLI's watch follows by long poll and remembers its position", async () => {
  // The reference client after the move to polling: ask with the cursor, print what comes back,
  // remember it, ask again. No connection, so nothing to reconnect — which is the whole argument.
  const { seam } = streamSeam([
    { conversationId: 1, entries: [{ entryId: 60, role: "assistant", text: "the answer", origin: "gchat" }] },
  ]);
  const served = await serveEvents(seam, [{ conversationId: 1, address: "spaces/S/threads/T" }]);
  const file = path.join(scratch, `watch-${Date.now()}.json`);
  const lines: string[] = [];
  const stop = new AbortController();
  let running: Promise<number> | undefined;
  try {
    // Adopt first, so the pre-existing entry is deliberately not printed.
    await saveState(file, { version: 1, conversations: { "1": { cursor: 59 } } });
    running = watch(
      { baseUrl: served.baseUrl, statePath: file, out: (line) => lines.push(line) },
      { conversationId: 1, signal: stop.signal, waitSeconds: 1 },
    );
    for (let i = 0; i < 200 && !lines.some((line) => line.includes("[60]")); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(lines.some((line) => line.includes("[60] assistant:gchat: the answer")), lines.join("\n"));
    // The position is saved after the line is printed, so seeing the line does not mean the write has
    // landed — wait for it rather than racing the client's own ordering.
    let saved = (await loadState(file)).conversations["1"];
    for (let i = 0; i < 100 && saved?.cursor !== 60; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      saved = (await loadState(file)).conversations["1"];
    }
    assert.deepEqual(saved, { cursor: 60 });
  } finally {
    stop.abort();
    await running?.catch(() => {});
    await served.close();
  }
});

test("an observing poll waits for the view to change, not just for entries", async () => {
  // The point of `observe`: a bridge painting a turn gets the draft when it changes, so a live update
  // is not stuck behind a 25-second `wait` — which is what waiting only on turn boundaries did.
  let live = "first";
  const { seam } = streamSeam([{ conversationId: 1, entries: [] }]);
  const replaced = seam as unknown as Record<string, unknown>;
  replaced.snapshot = async () => ({ liveText: live, busy: true, lastAssistantText: "", tools: [] });
  replaced.attach = async (_id: number, onFrame: (view: unknown) => void) => {
    // The first frame is the state the caller already has; the second is the news.
    setTimeout(() => onFrame({ liveText: "first", busy: true, tools: [] }), 10);
    setTimeout(() => {
      live = "second"; // the view moved, which is what the next read must see
      onFrame({ liveText: "second", busy: true, tools: [] });
    }, 60);
    return { detach() {} };
  };

  const served = await serveEvents(seam, [{ conversationId: 1, address: "spaces/S/threads/T" }]);
  try {
    const started = Date.now();
    const body = (await (
      await fetch(`${served.baseUrl}/v1/poll?since=0&wait=5&conversation=1&observe=1`)
    ).json()) as { view?: { liveText?: string }; waitedMs: number };
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2000, `answered when the view changed, not when wait expired (${elapsed}ms)`);
    // Read after waking, so the answer is the newest state rather than the frame that woke us.
    assert.equal(body.view?.liveText, "second");
  } finally {
    await served.close();
  }
});

test("entries can be read backwards, with a flag that says when the start is reached", async () => {
  // What the pane needs for "show earlier": the entries before the oldest one it holds. Offsets are
  // counted from the newest and move under a running turn, so an anchor id is the only stable way to
  // ask, and `atStart` is the answer to "is there anything older" without a second request.
  const seam = {
    history: async (_id: number, options?: { limit?: number; offset?: number }) => {
      const all = Array.from({ length: 10 }, (_, index) => ({
        entryId: index + 1,
        role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        text: `entry ${index + 1}`,
      }));
      const limit = options?.limit ?? 50;
      const offset = options?.offset ?? 0;
      const end = Math.max(0, all.length - offset);
      return all.slice(Math.max(0, end - limit), end);
    },
  } as unknown as SessionHost;
  const served = await serveEvents(seam, [{ conversationId: 7, address: "spaces/S/threads/T" }]);
  try {
    const page = (await (
      await fetch(`${served.baseUrl}/v1/conversations/7/entries?before=5&limit=3`)
    ).json()) as { entries: { entryId: number }[]; atStart: boolean };
    assert.deepEqual(
      page.entries.map((entry) => entry.entryId),
      [2, 3, 4],
      "the three entries immediately before the anchor, oldest first",
    );
    assert.equal(page.atStart, false, "there is older content");

    const first = (await (
      await fetch(`${served.baseUrl}/v1/conversations/7/entries?before=3&limit=5`)
    ).json()) as { entries: { entryId: number }[]; atStart: boolean };
    assert.deepEqual(first.entries.map((entry) => entry.entryId), [1, 2]);
    assert.equal(first.atStart, true, "and this page reaches the beginning");
  } finally {
    await served.close();
  }
});

test("an unanchored backward read is the newest page", async () => {
  // What a surface paints first. `since=0` cannot ask for it — that reads forward from the oldest —
  // so `before=0` means "no anchor", and `atStart` still answers whether older content exists.
  const seam = {
    history: async (_id: number, options?: { limit?: number; offset?: number }) => {
      const all = Array.from({ length: 10 }, (_, index) => ({
        entryId: index + 1,
        role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        text: `entry ${index + 1}`,
      }));
      const limit = options?.limit ?? 50;
      const offset = options?.offset ?? 0;
      const end = Math.max(0, all.length - offset);
      return all.slice(Math.max(0, end - limit), end);
    },
  } as unknown as SessionHost;
  const served = await serveEvents(seam, [{ conversationId: 7, address: "spaces/S/threads/T" }]);
  try {
    const page = (await (
      await fetch(`${served.baseUrl}/v1/conversations/7/entries?before=0&limit=4`)
    ).json()) as { entries: { entryId: number }[]; atStart: boolean };
    assert.deepEqual(page.entries.map((entry) => entry.entryId), [7, 8, 9, 10], "the newest four, oldest first");
    assert.equal(page.atStart, false, "there is more before them");
  } finally {
    await served.close();
  }
});

test("a message that is only a picture keeps its images on the way out", async () => {
  // The v1 routes rebuild each entry field by field, so any field the `EntryView` interface does not
  // name is dropped silently. A message consisting of a photograph is exactly where that is fatal:
  // `text` is empty, so the images are the whole of it, and a reader that never learns they exist
  // renders an empty bubble.
  const seam = {
    history: async (_id: number, options?: { limit?: number; offset?: number }) => {
      const all = [
        { entryId: 1, role: "user" as const, text: "before", images: undefined },
        { entryId: 2, role: "user" as const, text: "", images: [{ mimeType: "image/png" }] },
      ];
      const limit = options?.limit ?? 50;
      const offset = options?.offset ?? 0;
      const end = Math.max(0, all.length - offset);
      return all.slice(Math.max(0, end - limit), end);
    },
  } as unknown as SessionHost;
  const served = await serveEvents(seam, [{ conversationId: 7, address: "spaces/S/threads/T" }]);
  try {
    const page = (await (
      await fetch(`${served.baseUrl}/v1/conversations/7/entries?before=0&limit=10`)
    ).json()) as { entries: { entryId: number; images?: { mimeType: string }[] }[] };
    const picture = page.entries.find((entry) => entry.entryId === 2);
    assert.deepEqual(picture?.images, [{ mimeType: "image/png" }], "the picture survives the walk");
    const words = page.entries.find((entry) => entry.entryId === 1);
    assert.equal(words?.images, undefined, "and a message without pictures gains no field");
  } finally {
    await served.close();
  }
});

test("an address becomes a conversation, once", async () => {
  // A cron job knows its thread and not a conversation id, and the catalogue could only *return* an
  // address. POST is idempotent by address so a scheduled job can always POST and read the id back:
  // 201 the first time, 200 after, and one conversation either way.
  const created: { name: string; agent: unknown }[] = [];
  const known = new Map<string, number>([["spaces/S/already", 12]]);
  let next = 40;
  const seam = {
    resolve: async (name: string) => {
      const id = known.get(name);
      return id === undefined
        ? undefined
        : { conversationId: id, name, model: "deepseek/flash", createdAt: 1 };
    },
    getOrCreate: async (name: string, agent: unknown) => {
      created.push({ name, agent });
      const id = next++;
      known.set(name, id);
      return { conversationId: id, name, model: "deepseek/flash", createdAt: 1 };
    },
  } as unknown as SessionHost;
  const served = await serve(seam);
  const post = (body: unknown) =>
    fetch(`${served.baseUrl}/v1/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const fresh = await post({ address: "spaces/S/new" });
    assert.equal(fresh.status, 201);
    assert.equal(((await fresh.json()) as { conversationId: number }).conversationId, 40);

    const again = await post({ address: "spaces/S/new" });
    assert.equal(again.status, 200, "a retry finds what the first call made");
    assert.equal(((await again.json()) as { conversationId: number }).conversationId, 40);

    assert.deepEqual(
      created.map((entry) => entry.name),
      ["spaces/S/new"],
      "one conversation, and the existing one is not re-created",
    );
    // The default agent comes from the deployment, so a caller that names none still gets one.
    assert.deepEqual((created[0]?.agent as { model: unknown }).model, { provider: "deepseek", modelId: "flash" });

    assert.equal((await post({ address: "  " })).status, 400);
    assert.equal(
      (await post({ address: "spaces/S/tools", agent: { model: { provider: "p", modelId: "m" }, tools: ["read"] } })).status,
      201,
    );
    assert.deepEqual(
      (created[1]?.agent as { tools?: string[] }).tools,
      ["read"],
      "a sandbox request reaches the seam rather than being dropped",
    );
  } finally {
    await served.close();
  }
});

test("a submission's state is a question, and the wait is bounded", async () => {
  // Re-added for a consumer: `bridge-cli ask --await` decides whether a cron job retries or marks an
  // email seen, and that turns on *why* a turn produced nothing — which the log cannot answer, because
  // a failed turn leaves no entry.
  const states = ["queued", "placed", "done"] as const;
  let calls = 0;
  const seam = {
    submission: async (submissionId: number) => {
      const status = states[Math.min(calls++, states.length - 1)] as (typeof states)[number];
      return status === "done"
        ? { status, answerId: 7, text: "the answer" }
        : { status };
    },
  } as unknown as SessionHost;
  const served = await serve(seam);
  try {
    const once = (await (await fetch(`${served.baseUrl}/v1/submissions/5`)).json()) as { status: string };
    assert.equal(once.status, "queued", "no wait means one question, answered now");

    calls = 0;
    const waited = (await (await fetch(`${served.baseUrl}/v1/submissions/5?wait=5`)).json()) as {
      status: string;
      text?: string;
    };
    assert.equal(waited.status, "done", "a wait follows the state until it settles");
    assert.equal(waited.text, "the answer");
  } finally {
    await served.close();
  }
});

test("a submission that never settles returns its last state rather than hanging", async () => {
  const seam = {
    submission: async () => ({ status: "placed" as const }),
  } as unknown as SessionHost;
  const served = await serve(seam);
  try {
    const started = Date.now();
    const body = (await (await fetch(`${served.baseUrl}/v1/submissions/9?wait=1`)).json()) as { status: string };
    assert.equal(body.status, "placed", "still running is an answer");
    assert.ok(Date.now() - started < 5_000, "the wait is a cap, not a promise");
  } finally {
    await served.close();
  }
});

test("the catalogue pages, and says whether there is more", async () => {
  // It returned every binding: 178 on this deployment and growing, which is cheap today and a shape
  // nobody wants to inherit. `more` answers "is there another page" without a second count query.
  const addresses = Array.from({ length: 5 }, (_, index) => ({
    conversationId: index + 1,
    address: `spaces/S/threads/${index + 1}`,
  }));
  const seam = { exists: async () => true } as unknown as SessionHost;
  const served = await serve(seam, addresses);
  try {
    const first = (await (await fetch(`${served.baseUrl}/v1/conversations?limit=2`)).json()) as {
      items: { conversationId: number }[];
      more: boolean;
      limit: number;
      offset: number;
    };
    assert.deepEqual(first.items.map((item) => item.conversationId), [1, 2]);
    assert.equal(first.more, true);
    assert.equal(first.limit, 2);

    const last = (await (await fetch(`${served.baseUrl}/v1/conversations?limit=2&offset=4`)).json()) as {
      items: { conversationId: number }[];
      more: boolean;
    };
    assert.deepEqual(last.items.map((item) => item.conversationId), [5]);
    assert.equal(last.more, false, "a short final page says it is the final page");
  } finally {
    await served.close();
  }
});

test("a submission with no origin is not stamped with an invented one", async () => {
  // The route used to substitute the literal "unknown", which no painter declares — so an unstamped
  // submission looked like a third surface rather than like an omission.
  const { seam, submitted } = fakeSeam([]);
  const served = await serve(seam);
  try {
    await fetch(`${served.baseUrl}/v1/conversations/1/submissions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "no origin here" }),
    });
    assert.deepEqual(submitted, [{ conversationId: 1, text: "no origin here" }], "absent stays absent");
  } finally {
    await served.close();
  }
});

// --- bridge-cli: ensure and review -------------------------------------------
//
// The two commands that make a review something a script can ask for. What they must get
// right is not the HTTP: it is that asking twice is asking the same conversation, and that
// waiting is resumable from a cursor on disk.

test("ensure creates or reuses a conversation at an address, and the address is the key", async () => {
  // Idempotent by address is the whole reason a re-review lands where the earlier
  // comments are rather than in a fresh conversation with nothing to check.
  const calls: { path: string; body?: unknown }[] = [];
  const deps = {
    baseUrl: "http://bridge",
    out: () => undefined,
    fetch: async (input: string, init?: { method?: string; body?: string }) => {
      calls.push({ path: input, ...(init?.body === undefined ? {} : { body: JSON.parse(init.body) }) });
      return {
        ok: true,
        status: 201,
        json: async () => ({ conversationId: 42, created: true }),
      };
    },
  } as unknown as Parameters<typeof ensureConversation>[0];

  await ensureConversation(deps, { address: "review/bridge/abc123" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.path, "http://bridge/v1/conversations");
  assert.deepEqual(calls[0]!.body, { address: "review/bridge/abc123" }, "the agent is left to the deployment's default");
});

test("review watches the submission and returns the reviewer's answer", async () => {
  // The submission, not the transcript. A submission that is admitted and never placed looks
  // exactly like an empty conversation in the entry log, which is how the first version of
  // this waited twenty minutes on thirteen reviews that had never started a turn.
  //
  // This test is the one that holds the *watching* assertions: the submission is what is read,
  // and it is read with `wait` so the client is not bare-polling. The "gives up" test below
  // holds the queued-forever case, and the "says why" test holds the reason.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-cli-"));
  const brief = path.join(dir, "brief.txt");
  fs.writeFileSync(brief, "review the change at @");
  const submissions: unknown[] = [];
  const statusReads: string[] = [];
  const deps = {
    baseUrl: "http://bridge",
    out: () => undefined,
    statePath: path.join(dir, "state.json"),
    fetch: async (input: string, init?: { body?: string }) => {
      if (input.includes("/submissions") && init?.body !== undefined) {
        submissions.push(JSON.parse(init.body));
        return { ok: true, status: 202, json: async () => ({ ok: true, submissionId: 7 }) };
      }
      if (input.includes("/v1/submissions/7")) {
        statusReads.push(input);
        return { ok: true, status: 200, json: async () => ({ submissionId: 7, status: "done", text: "LGTM, two notes" }) };
      }
      if (input.endsWith("/v1/conversations")) {
        return { ok: true, status: 200, json: async () => ({ conversationId: 42, created: false }) };
      }
      // Only the head adoption reaches this stub: `review` returns as soon as the submission
      // says `done`, before it advances the cursor past the conversation. A second arm here
      // would be a branch nothing exercises.
      return { ok: true, status: 200, json: async () => ({ newest: 9, entries: [] }) };
    },
  } as unknown as Parameters<typeof review>[0];

  let answer = "";
  const code = await review(
    { ...deps, out: (line: string) => (answer = line) },
    { address: "review/bridge/abc123", briefFile: brief, intervalMs: 1, deadlineMs: 2_000 },
  );
  assert.equal(code, 0);
  assert.equal(answer, "LGTM, two notes");
  assert.equal(submissions.length, 1, "one ask, not one per poll");
  assert.deepEqual((submissions[0] as { origin: string }).origin, "cli");
  assert.ok(statusReads.length > 0, "it asked the submission how it went");
  assert.match(statusReads[0]!, /wait=\d+/, "and held the request server-side rather than bare-polling");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an unanswered review exits 1 and says why", async () => {
  // The reason is the whole value: "no_model" in seconds is a diagnosis, where a silent
  // wait was twenty minutes of nothing.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-cli-"));
  const brief = path.join(dir, "brief.txt");
  fs.writeFileSync(brief, "review it");
  const deps = {
    baseUrl: "http://bridge",
    out: () => undefined,
    statePath: path.join(dir, "state.json"),
    fetch: async (input: string, init?: { body?: string }) => {
      // The create call and the submission are both POSTs; they differ by path.
      if (init?.body !== undefined && input.endsWith("/v1/conversations")) {
        return { ok: true, status: 200, json: async () => ({ conversationId: 42 }) };
      }
      if (init?.body !== undefined) return { ok: true, status: 202, json: async () => ({ submissionId: 7 }) };
      if (input.includes("/v1/submissions/7")) {
        return { ok: true, status: 200, json: async () => ({ submissionId: 7, status: "unanswered", reason: "no_model" }) };
      }
      return { ok: true, status: 200, json: async () => ({ newest: 0, entries: [] }) };
    },
  } as unknown as Parameters<typeof review>[0];

  let said = "";
  const code = await review(
    { ...deps, out: (line: string) => (said = line) },
    { address: "review/bridge/abc123", briefFile: brief, intervalMs: 1, deadlineMs: 2_000 },
  );
  assert.equal(code, 1);
  assert.match(said, /no_model/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("review gives up rather than polling for ever", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-cli-"));
  const brief = path.join(dir, "brief.txt");
  fs.writeFileSync(brief, "review it");
  const deps = {
    baseUrl: "http://bridge",
    out: () => undefined,
    fetch: async (input: string, init?: { body?: string }) => {
      if (init?.body !== undefined && input.endsWith("/v1/conversations")) {
        return { ok: true, status: 200, json: async () => ({ conversationId: 42 }) };
      }
      if (init?.body !== undefined) return { ok: true, status: 202, json: async () => ({ submissionId: 7 }) };
      if (input.includes("/v1/submissions/7")) {
        // Admitted, never placed: the case that used to hang.
        return { ok: true, status: 200, json: async () => ({ submissionId: 7, status: "queued" }) };
      }
      return { ok: true, status: 200, json: async () => ({ newest: 0, entries: [] }) };
    },
  } as unknown as Parameters<typeof review>[0];

  const code = await review(deps, {
    address: "review/bridge/abc123",
    briefFile: brief,
    intervalMs: 1,
    deadlineMs: 50,
  });
  assert.equal(code, 1, "an unanswered review is a failure, not a pass");
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- steering another conversation -------------------------------------------

test("send-message waits by default, and only interrupts when told to", async () => {
  // The whole distinction between a notification and a steer: `followUp` is placed at the
  // turn's final boundary and never aborts a running tool, which is what one agent telling
  // another something should be. `--now` is the opt-in interrupt a person would use.
  const sent: { text: string; whenBusy?: string }[] = [];
  const deps = {
    baseUrl: "http://bridge",
    out: () => undefined,
    fetch: async (_input: string, init?: { body?: string }) => {
      const body = JSON.parse(init!.body!) as { text: string; whenBusy?: string };
      sent.push(body);
      return { ok: true, status: 202, json: async () => ({ ok: true, submissionId: 3 }) };
    },
  } as unknown as Parameters<typeof sendMessage>[0];

  await sendMessage(deps, 42, "a review has landed");
  await sendMessage(deps, 42, "stop, I need your attention", { whenBusy: "steer" });

  assert.equal(sent[0]!.whenBusy, "followUp", "a notification waits");
  assert.equal(sent[1]!.whenBusy, "steer", "and only an explicit one interrupts");
  assert.equal(sent[0]!.text, "a review has landed");
});

test("send-message reports a refusal rather than pretending it was sent", async () => {
  const deps = {
    baseUrl: "http://bridge",
    out: () => undefined,
    fetch: async () => ({ ok: false, status: 404, json: async () => ({ error: "no such conversation" }) }),
  } as unknown as Parameters<typeof sendMessage>[0];
  const result = await sendMessage(deps, 999, "hello");
  assert.ok("error" in result, "a missing conversation is an error, not a silent success");
});

test("global poll uses the index before and after waiting; a scoped poll still reads its own history", async () => {
  const { seam } = streamSeam([{ conversationId: 1, entries: [{ entryId: 9, role: "user", text: "scoped" }] }]);
  const reads: number[] = [];
  const history = seam.history;
  seam.history = (id, options) => { reads.push(id); return history(id, options); };
  const addresses = Array.from({ length: 500 }, (_, i) => ({ conversationId: i + 1, address: `web:${i}` }));
  let calls = 0;
  const served = await serveEvents(seam, addresses, undefined, async (since, limit, scope) => {
    assert.equal(since, 5);
    assert.equal(limit, 1);
    if (++calls === 1) return [];
    assert.equal((await scope()).size, 500);
    return [{ conversationId: 2, entryId: 8, role: "user", text: "new" }];
  });
  try {
    const poll = await fetch(`${served.baseUrl}/v1/poll?since=5&limit=1&wait=0.01&batch=0`);
    assert.equal((await poll.json() as { cursor: number }).cursor, 8);
    assert.equal(calls, 2);
    assert.deepEqual(reads, []);
    const scoped = await fetch(`${served.baseUrl}/v1/poll?conversation=1&wait=0`);
    assert.equal((await scoped.json() as { cursor: number }).cursor, 9);
    assert.deepEqual(reads, [1]);
    assert.equal((await fetch(`${served.baseUrl}/v1/poll?conversation=501&wait=0`)).status, 404);
  } finally {
    await served.close();
  }
});

test("an indexed poll keeps waiting after out-of-scope activity", async () => {
  const { seam } = streamSeam([{ conversationId: 1, entries: [] }]);
  const feed = new ActivityFeed({ seam });
  let calls = 0;
  const served = await serveEvents(seam, [{ conversationId: 1, address: "web:1" }], feed, async () => {
    // Schedule each event *after* the poll has subscribed, without racing a sleep.
    if (++calls === 1) setImmediate(() => feed.started(99));
    else if (calls === 2) setImmediate(() => feed.started(1));
    else return [{ conversationId: 1, entryId: 11, role: "user", text: "new" }];
    return [];
  });
  try {
    const poll = await fetch(`${served.baseUrl}/v1/poll?since=5&wait=5&batch=0`);
    assert.equal((await poll.json() as { cursor: number }).cursor, 11);
    assert.equal(calls, 3);
    assert.equal(feed.size, 0);
  } finally {
    await served.close();
    feed.close();
  }
});
