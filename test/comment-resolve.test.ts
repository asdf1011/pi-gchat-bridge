/**
 * Resolving a thread by the id the message carried.
 *
 * The finding this exists for: a reviewer reproduced `code-review resolve-comment --comment
 * <8-char id>` answering HTTP 200 `changed: false` — "already resolved" — while the thread was
 * still open, and the full UUID worked. `setCommentResolved` matched ids exactly, so a prefix
 * matched nothing, `changed` was false, and the route reported that false as success.
 *
 * Run against the real `BridgeHost` on in-memory storage and over a real HTTP request, because
 * every layer between them had a way to answer the same question differently: the store, the
 * route's status, and — see `session-host-link.test.ts` — the wire.
 */
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { BridgeHost } from "../src/durable/host.js";
import { handleV1 } from "../src/session-host/v1-routes.js";
import type { SessionHost } from "../src/session-host/api.js";

/** The real store, on memory: the document is the one a deployment writes. */
async function memoryHost(): Promise<BridgeHost> {
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  harness.resume();
  const host = Object.create(BridgeHost.prototype) as BridgeHost;
  Object.assign(host, {
    harness,
    context: BACKGROUND_CONTEXT,
    modelRuntime: { getModel: () => undefined, getModels: () => [], getAllAvailable: async () => [] } as unknown as ModelRuntime,
    cwd: "/tmp",
    dbPath: ":memory:",
    pending: new Map(),
  });
  return host;
}

const reviewer = 9;

/**
 * Two comments in one conversation, written by the reviewer — so it is subscribed.
 *
 * The conversation id is returned rather than assumed: it is the store's, and a fixture that
 * guessed `1` would pass while naming a conversation that does not exist.
 */
async function seeded(): Promise<{ host: BridgeHost; owner: number }> {
  const host = await memoryHost();
  const owner = (await host.createNamed("threads/owner", { model: { provider: "p", modelId: "m" } }))
    .conversationId;
  await host.addComment(
    owner,
    {
      id: "2f4f5da0-aaaa-bbbb-cccc-dddd",
      repo: "/workspace/artifacts/conversation/7",
      file: "a.md",
      anchors: [],
      text: "this line is wrong",
      at: 1,
      author: "review",
    },
    reviewer,
  );
  await host.addComment(
    owner,
    {
      id: "9c1e0000-eeee-ffff-0000-1111",
      repo: "/workspace/artifacts/conversation/7",
      file: "b.md",
      anchors: [],
      text: "and so is this",
      at: 2,
      author: "review",
    },
    reviewer,
  );
  return { host, owner };
}

test("a thread closes by the short id the notification carried", async () => {
  const { host, owner } = await seeded();
  const result = await host.setCommentResolved(owner, "2f4f5da0", true);
  assert.deepEqual(
    result,
    { changed: true, id: "2f4f5da0-aaaa-bbbb-cccc-dddd" },
    "a prefix is the id a reviewer was sent, and the answer names the comment it became",
  );
  const [comment] = await host.comments(owner);
  assert.equal(comment?.id, "2f4f5da0-aaaa-bbbb-cccc-dddd");
  assert.equal(comment?.resolved, true, "the record, not just the answer");
  assert.notEqual((await host.comments(owner))[1]?.resolved, true, "and nothing else was touched");
  await host.harness.close(BACKGROUND_CONTEXT);
});

test("resolving twice answers changed: false — and now does so about a named comment", async () => {
  const { host, owner } = await seeded();
  const target = { changed: true, id: "2f4f5da0-aaaa-bbbb-cccc-dddd" };
  assert.deepEqual(await host.setCommentResolved(owner, "2f4f5da0", true), target);
  assert.deepEqual(
    await host.setCommentResolved(owner, "2f4f5da0", true),
    { changed: false, id: target.id },
    "an idempotent close, still naming the comment it is a no-op about",
  );
  // The other direction is a change, not a no-op: reopening is how a fix gets re-reviewed.
  assert.deepEqual(await host.setCommentResolved(owner, "2f4f5da0", false), target);
  assert.notEqual((await host.comments(owner))[0]?.resolved, true);
  await host.harness.close(BACKGROUND_CONTEXT);
});

test("a full id still works", async () => {
  const { host, owner } = await seeded();
  assert.deepEqual(
    await host.setCommentResolved(owner, "2f4f5da0-aaaa-bbbb-cccc-dddd", true),
    { changed: true, id: "2f4f5da0-aaaa-bbbb-cccc-dddd" },
    "the id the pane has always sent",
  );
  await host.harness.close(BACKGROUND_CONTEXT);
});

test("an unknown id is refused, and the document is not written", async () => {
  const { host, owner } = await seeded();
  const before = await host.comments(owner);
  const result = await host.setCommentResolved(owner, "ffffffff", true);
  assert.ok("error" in result, `refused rather than "already resolved": ${JSON.stringify(result)}`);
  assert.match(result.error, /no comment with id ffffffff/);
  assert.deepEqual(await host.comments(owner), before, "not one comment changed state");
  await host.harness.close(BACKGROUND_CONTEXT);
});

test("an ambiguous prefix is refused rather than guessed, and neither thread moves", async () => {
  const { host, owner } = await seeded();
  await host.addComment(owner, {
    id: "2f4f5da0-9999-4444-5555",
    repo: "/workspace/artifacts/conversation/7",
    file: "c.md",
    anchors: [],
    text: "a second thread under the same prefix",
    at: 3,
    author: "review",
  });
  const result = await host.setCommentResolved(owner, "2f4f5da0", true);
  assert.ok("error" in result);
  assert.match(result.error, /more than one comment starts with 2f4f5da0/);
  const resolved = (await host.comments(owner)).filter((comment) => comment.resolved === true);
  assert.deepEqual(resolved, [], "guessing here closes the wrong review");
  // A longer prefix is the escape hatch, and it still works — naming the thread it chose.
  assert.deepEqual(await host.setCommentResolved(owner, "2f4f5da0-9999", true), {
    changed: true,
    id: "2f4f5da0-9999-4444-5555",
  });
  await host.harness.close(BACKGROUND_CONTEXT);
});

test("resolving does not unsubscribe the reviewer", async () => {
  // The policy that must not drift: resolution is the reviewer saying it is satisfied about
  // *this finding*, not that it wants to stop hearing about the file.
  const { host, owner } = await seeded();
  const before = (await host.comments(owner))[0]?.subscribers;
  await host.setCommentResolved(owner, "2f4f5da0", true);
  assert.deepEqual((await host.comments(owner))[0]?.subscribers, before, "the subscriber list is untouched");
  const reply = await host.addCommentReply(owner, "2f4f5da0", "answered after the close", "agent", owner);
  assert.ok("notified" in reply);
  assert.deepEqual(reply.notified, [reviewer], "a resolved thread still reaches its reviewer");
  await host.harness.close(BACKGROUND_CONTEXT);
});

// --- over HTTP, which is what the CLI actually calls ---------------------------

/**
 * The `/v1` comments wiring, as `host-routes.ts` wires it: straight to the store.
 *
 * The seam is stubbed because the comment routes do not use it — this is the route over the real
 * host, which is the pair whose disagreement produced the bug.
 */
async function served(): Promise<{
  baseUrl: string;
  host: BridgeHost;
  owner: number;
  close: () => Promise<void>;
}> {
  const { host, owner } = await seeded();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    handleV1(req, res, url, {
      seam: {} as SessionHost,
      conversations: async () => [],
      comments: {
        add: (id, input, wroteFrom) => host.addDraftComment(id, input, wroteFrom),
        reply: (id, commentId, text, author, wroteFrom) =>
          host.addCommentReply(id, commentId, text, author, wroteFrom),
        submit: (id, ids, wroteFrom) => host.submitCommentDrafts(id, ids, wroteFrom),
        drafts: (id, wroteFrom) => host.draftCommentIds(id, wroteFrom),
        view: (id) => host.comments(id),
        resolve: (id, commentId, resolved) => host.setCommentResolved(id, commentId, resolved),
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
    host,
    owner,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function resolveRequest(baseUrl: string, owner: number, commentId: string): Promise<Response> {
  return fetch(`${baseUrl}/v1/conversations/${owner}/comments/${encodeURIComponent(commentId)}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // The CLI sends these on every comment write, resolve included.
    body: JSON.stringify({ author: "review", wroteFrom: 9 }),
  });
}

test("the resolve route closes by a short id, and says so once", async () => {
  const { baseUrl, host, owner, close } = await served();
  try {
    const first = await resolveRequest(baseUrl, owner, "2f4f5da0");
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), {
      ok: true,
      changed: true,
      id: "2f4f5da0-aaaa-bbbb-cccc-dddd",
    });
    assert.equal((await host.comments(owner))[0]?.resolved, true, "closed in the store the CLI reaches");

    const again = await resolveRequest(baseUrl, owner, "2f4f5da0");
    assert.equal(again.status, 200);
    assert.deepEqual(
      await again.json(),
      { ok: true, changed: false, id: "2f4f5da0-aaaa-bbbb-cccc-dddd" },
      'the CLI\'s "(already resolved)" — and only when the answer names the comment',
    );
  } finally {
    await close();
  }
});

test("an unknown id over HTTP is a refusal, not a 200 that claims the thread is closed", async () => {
  // The reported bug in one assertion: 200 with `changed: false` is what the reviewer was shown
  // while the thread stayed open.
  const { baseUrl, host, owner, close } = await served();
  try {
    const response = await resolveRequest(baseUrl, owner, "ffffffff");
    assert.equal(response.status, 400, "not 200");
    const body = (await response.json()) as { ok: boolean; error: string };
    assert.equal(body.ok, false);
    assert.match(body.error, /no comment with id ffffffff/);
    assert.deepEqual(
      (await host.comments(owner)).map((comment) => comment.resolved === true),
      [false, false],
      "and nothing was closed",
    );
  } finally {
    await close();
  }
});

test("an ambiguous id over HTTP is refused too, and mutates nothing", async () => {
  const { baseUrl, host, owner, close } = await served();
  try {
    await host.addComment(owner, {
      id: "2f4f5da0-9999-4444-5555",
      repo: "/workspace/artifacts/conversation/7",
      file: "c.md",
      anchors: [],
      text: "same prefix",
      at: 3,
      author: "review",
    });
    const response = await resolveRequest(baseUrl, owner, "2f4f5da0");
    assert.equal(response.status, 400);
    assert.match(
      ((await response.json()) as { error: string }).error,
      /more than one comment starts with/,
    );
    const resolved = (await host.comments(owner)).filter((comment) => comment.resolved === true);
    assert.deepEqual(resolved, [], "refused rather than resolved to the first match");
  } finally {
    await close();
  }
});
