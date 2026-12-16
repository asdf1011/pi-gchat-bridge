/**
 * `history()` at the host, where the walk over the transcript lives.
 *
 * A fake seam would test the delegation and nothing else, so this one drives a
 * real harness on in-memory storage: write submissions append the messages, then
 * `history()` pages them without cutting off individual messages.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Harness, MemoryStorage, createRegistry, LiveDoc, type ConversationId } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { BridgeHost } from "../src/durable/host.js";
import { inProcessSessionHost } from "../src/session-host/inprocess.js";
import type { ProjectedView } from "../src/session-host/projection.js";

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

test("history() returns the last messages with text, newest last", async () => {
  const host = await memoryHost();
  const created = await host.createNamed("threads/A", { model: { provider: "p", modelId: "m" } });

  await host.writeEntry(created.conversationId, {
    kind: "app.notice",
    data: {},
    model: [{ role: "user", content: "first question" }],
  });
  await host.writeEntry(created.conversationId, {
    kind: "app.notice",
    data: {},
    model: [{ role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "first answer" }] }],
  });
  await host.writeEntry(created.conversationId, {
    kind: "app.notice",
    data: {},
    model: [{ role: "assistant", content: [{ type: "text", text: "second answer" }] }],
  });

  const rows = await host.history(created.conversationId);
  assert.deepEqual(rows?.map((m) => `${m.role}:${m.text}`), [
    "user:first question",
    "assistant:first answer",
    "assistant:second answer",
  ]);

  // `limit` keeps the newest, which is what a viewer opening a long thread needs.
  assert.deepEqual((await host.history(created.conversationId, 1))?.map((m) => m.text), ["second answer"]);
  assert.equal(await host.history(999_999), undefined);
  await host.harness.close(BACKGROUND_CONTEXT);
});

test("offset pages backwards from the newest message, and the last page is short", async () => {
  const host = await memoryHost();
  const created = await host.createNamed("threads/O", { model: { provider: "p", modelId: "m" } });
  for (let i = 0; i < 10; i++) {
    await host.writeEntry(created.conversationId, {
      kind: "app.notice",
      data: {},
      model: [{ role: i % 2 === 0 ? "user" : "assistant", content: "m" + i }],
    });
  }

  // offset counts back from the *newest*, so the window slides towards the start
  // as it grows — which is the direction the pane pages in.
  assert.deepEqual((await host.history(created.conversationId, 3, 0))?.map((m) => m.text), ["m7", "m8", "m9"]);
  assert.deepEqual((await host.history(created.conversationId, 3, 3))?.map((m) => m.text), ["m4", "m5", "m6"]);
  assert.deepEqual((await host.history(created.conversationId, 3, 6))?.map((m) => m.text), ["m1", "m2", "m3"]);

  // The final page runs into the beginning and comes back short: that, and not an
  // error, is how a caller learns there is nothing older.
  assert.deepEqual((await host.history(created.conversationId, 3, 9))?.map((m) => m.text), ["m0"]);
  assert.deepEqual((await host.history(created.conversationId, 3, 12)), []);

  // The pages tile the transcript exactly: no message is skipped or repeated,
  // which is the failure that would be invisible in a pane but wrong.
  const paged: string[] = [];
  for (let offset = 0; offset < 10; offset += 3) {
    paged.unshift(...((await host.history(created.conversationId, 3, offset)) ?? []).map((m) => m.text));
  }
  assert.deepEqual(paged, ["m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9"]);
  await host.harness.close(BACKGROUND_CONTEXT);
});

test("a window from deep in a long transcript still tiles exactly", async () => {
  // `history` now walks entries backwards in pages instead of opening the whole view and slicing, so
  // the risk it introduces is a page boundary: a window that straddles two `entries()` pages, or an
  // offset larger than one page, is where a tiling bug would hide. 120 messages is 20 pages of six.
  const host = await memoryHost();
  const created = await host.createNamed("threads/L", { model: { provider: "p", modelId: "m" } });
  for (let i = 0; i < 120; i++) {
    await host.writeEntry(created.conversationId, {
      kind: "app.notice",
      data: {},
      model: [{ role: i % 2 === 0 ? "user" : "assistant", content: "m" + i }],
    });
  }

  assert.deepEqual((await host.history(created.conversationId, 3, 0))?.map((m) => m.text), ["m117", "m118", "m119"]);
  // A window entirely inside the second page, counted from the newest.
  assert.deepEqual((await host.history(created.conversationId, 3, 100))?.map((m) => m.text), ["m17", "m18", "m19"]);
  // One that straddles a page boundary (page size here is `min(50, want)`).
  const straddle = (await host.history(created.conversationId, 10, 45))?.map((m) => m.text);
  assert.deepEqual(straddle, Array.from({ length: 10 }, (_, index) => "m" + (65 + index)));

  // And every page still tiles the whole transcript, in order, with nothing skipped or repeated.
  const paged: string[] = [];
  for (let offset = 0; offset < 120; offset += 7) {
    paged.unshift(...((await host.history(created.conversationId, 7, offset)) ?? []).map((m) => m.text));
  }
  assert.equal(paged.length, 120);
  assert.deepEqual(paged.slice(0, 3), ["m0", "m1", "m2"]);
  assert.deepEqual(paged.slice(-3), ["m117", "m118", "m119"]);
  assert.deepEqual(paged, Array.from({ length: 120 }, (_, index) => "m" + index));
  await host.harness.close(BACKGROUND_CONTEXT);
});

test("an image-only message is kept, with its entry id so the bytes can be fetched", async () => {
  const host = await memoryHost();
  const created = await host.createNamed("threads/C", { model: { provider: "p", modelId: "m" } });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
  await host.writeEntry(created.conversationId, {
    kind: "app.notice",
    data: {},
    model: [
      {
        role: "user",
        content: [
          { type: "text", text: "what is this" },
          { type: "image", data: png, mimeType: "image/png" },
        ],
      },
    ],
  });

  const rows = await host.history(created.conversationId);
  assert.equal(rows?.length, 1);
  assert.equal(rows?.[0].text, "what is this");
  assert.deepEqual(rows?.[0].images, [{ mimeType: "image/png" }], "the image is announced, not inlined");
  assert.ok(rows?.[0].entryId, "the entry id is what the image URL is built from");

  // And the bytes come back when asked for by that id.
  const found = await host.image(created.conversationId, rows![0].entryId!, 0);
  assert.equal(found?.mimeType, "image/png");
  assert.equal(found?.data, png);
  assert.equal(await host.image(created.conversationId, rows![0].entryId!, 7), undefined);
  await host.harness.close(BACKGROUND_CONTEXT);
});

test("the first message's opening words are kept as a preview, once", async () => {
  const host = await memoryHost();
  const created = await host.createNamed("threads/P", { model: { provider: "p", modelId: "m" } });

  await host.setPreview(created.conversationId, "  how   do I shrink a disk image without losing the partition table  ".repeat(2));
  const rows = await host.recentConversations();
  const row = rows.find((entry) => entry.conversationId === created.conversationId);
  assert.ok(row?.preview, "a conversation with no title still has something to show");
  // Fifteen words, then an ellipsis: the count is the promise, not the marker.
  assert.equal(row!.preview!.replace(/…$/, "").trim().split(" ").length, 15);
  assert.match(row!.preview!, /…$/, "a truncated preview says so");

  // Written once: a later message does not rewrite the opening.
  await host.setPreview(created.conversationId, "a completely different second message");
  const again = (await host.recentConversations()).find((entry) => entry.conversationId === created.conversationId);
  assert.equal(again?.preview, row!.preview);
  await host.harness.close(BACKGROUND_CONTEXT);
});

test("history() keeps complete long user and assistant messages", async () => {
  const host = await memoryHost();
  const created = await host.createNamed("threads/B", { model: { provider: "p", modelId: "m" } });
  const question = "q".repeat(4_100) + " end of prompt";
  const answer = "y".repeat(9_000) + " end of reply";
  await host.writeEntry(created.conversationId, {
    kind: "app.notice", data: {}, model: [{ role: "user", content: question }],
  });
  await host.writeEntry(created.conversationId, {
    kind: "app.notice", data: {}, model: [{ role: "assistant", content: [{ type: "text", text: answer }] }],
  });
  const rows = await host.history(created.conversationId);
  assert.deepEqual(rows?.map((message) => message.text), [question, answer]);
  await host.harness.close(BACKGROUND_CONTEXT);
});

test("a turn's running commentary is not shown as separate replies", async () => {
  // The bug this pins: a long turn says something before every tool call — "Looking
  // at that…", "Now I'll do a focused pass" — and each of those is an assistant entry
  // in the transcript. History handed every one of them to the surface, so a single
  // reply appeared as a dozen pi bubbles stacked down the page. The transcript is
  // right to record them; it is *showing* them as messages that was wrong.
  const host = await memoryHost();
  const created = await host.createNamed("threads/B", { model: { provider: "p", modelId: "m" } });

  await host.writeEntry(created.conversationId, {
    kind: "app.notice",
    data: {},
    model: [{ role: "user", content: "make it prettier" }],
  });
  // Narration: text *and* a tool call, which is how a turn thinks out loud.
  await host.writeEntry(created.conversationId, {
    kind: "app.notice",
    data: {},
    model: [
      {
        role: "assistant",
        content: [
          { type: "text", text: "Looking at that: the radii differ." },
          { type: "toolCall", id: "c1", name: "read", arguments: {} },
        ],
      },
    ],
  });
  await host.writeEntry(created.conversationId, {
    kind: "app.notice",
    data: {},
    model: [
      {
        role: "assistant",
        content: [
          { type: "text", text: "Now I'll do a focused pass." },
          { type: "toolCall", id: "c2", name: "edit", arguments: {} },
        ],
      },
    ],
  });
  // The answer: text and nothing else.
  await host.writeEntry(created.conversationId, {
    kind: "app.notice",
    data: {},
    model: [{ role: "assistant", content: [{ type: "text", text: "Cleaned up and restarted." }] }],
  });

  const rows = await host.history(created.conversationId);
  assert.deepEqual(rows?.map((m) => `${m.role}:${m.text}`), [
    "user:make it prettier",
    "assistant:Cleaned up and restarted.",
  ]);
  await host.harness.close(BACKGROUND_CONTEXT);
});

test("commentary that produced an image is kept, because the picture is content", async () => {
  // The one case the filter must not swallow: a turn that calls a tool and attaches
  // an image is the only record of that image.
  const host = await memoryHost();
  const created = await host.createNamed("threads/C", { model: { provider: "p", modelId: "m" } });

  await host.writeEntry(created.conversationId, {
    kind: "app.notice",
    data: {},
    model: [
      {
        role: "assistant",
        content: [
          { type: "text", text: "Here is the screenshot" },
          { type: "image", data: "aGk=", mimeType: "image/png" },
          { type: "toolCall", id: "c1", name: "read", arguments: {} },
        ],
      },
    ],
  });

  const rows = await host.history(created.conversationId);
  assert.equal(rows?.length, 1);
  assert.equal(rows?.[0]?.images?.length, 1);
  await host.harness.close(BACKGROUND_CONTEXT);
});


test("titles, artifacts, counts and live projection are not truncated to the watch window", async (t) => {
  const host = await memoryHost();
  t.after(() => host.harness.close(BACKGROUND_CONTEXT));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-history-window-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "early.txt");
  fs.writeFileSync(file, "kept");
  const { conversationId } = await host.createNamed("web:long", { model: { provider: "p", modelId: "m" } });
  const append = (kind: string, model: unknown[]) => host.writeEntry(conversationId, { kind, data: {}, model });
  await append("app.prompt", [{ role: "user", content: "first question" }]);
  await append("app.answer", [{ role: "assistant", content: [{ type: "text", text: "first answer" }] }]);
  await append("app.artifact", [{ role: "assistant", content: [{ type: "toolCall", id: "write-1", name: "write", arguments: { path: file } }] }]);
  await host.writeEntry(conversationId, { kind: "app.state", data: { entryId: 1, state: "received" } });
  for (let i = 0; i < 120; i++) await host.writeEntry(conversationId, { kind: "app.noise", data: { i } });
  assert.deepEqual(await host.firstTurn(conversationId), { userText: "first question", assistantText: "first answer" });
  assert.ok((await host.conversationState(conversationId))!.entries > 120);
  const seam = inProcessSessionHost({ host, roots: [dir] });
  assert.ok((await seam.artifacts(conversationId))?.some((artifact) => artifact.key === "early.txt"));
  const snapshot = await seam.snapshot(conversationId);
  assert.deepEqual(snapshot?.states, [{ entryId: 1, state: "received" }]);
});

test("independent real Durable watches survive another viewer detaching", async (t) => {
  const host = await memoryHost();
  t.after(() => host.harness.close(BACKGROUND_CONTEXT));
  const { conversationId } = await host.createNamed("web:watch", { model: { provider: "p", modelId: "m" } });
  const seam = inProcessSessionHost({ host, roots: [] });
  const first: ProjectedView[] = [];
  const second: ProjectedView[] = [];
  const [a, b] = await Promise.all([
    seam.attach(conversationId, (view) => first.push(view)),
    seam.attach(conversationId, (view) => second.push(view)),
  ]);
  assert.ok(a && b);
  t.after(() => { a.detach(); b.detach(); });
  a.detach();
  a.detach();
  const firstLength = first.length;
  await host.harness.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, conversationId as ConversationId);
    live.generation = {
      attempt: 1,
      message: {
        role: "assistant", api: "openai-completions", provider: "p", model: "m",
        content: [{ type: "text", text: "still streaming" }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop", timestamp: 1,
      },
    };
  }, BACKGROUND_CONTEXT);
  // The real watch dispatches asynchronously, unlike a synchronous subscription fake.
  for (let i = 0; i < 100 && second.at(-1)?.liveText !== "still streaming"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(second.at(-1)?.liveText, "still streaming");
  assert.equal(first.length, firstLength);
});

test("global poll seeks past the cursor, filters before limiting, and resumes across raw pages", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-global-log-"));
  const host = await BridgeHost.open({
    cwd: dir, dbPath: path.join(dir, "bridge.sqlite"),
    modelRuntime: createModels() as unknown as ModelRuntime,
  });
  t.after(async () => {
    await host.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const create = async (name: string) => (await host.createNamed(name, { model: { provider: "p", modelId: "m" } })).conversationId;
  const a = await create("web:a");
  const b = await create("threads/b");
  const hidden = await create("web:private");
  const write = (id: number, text: string) => host.writeEntry(id, {
    kind: "app.notice", data: { private: true }, model: [{ role: "user", content: text }],
  });
  await write(a, "old");
  const since = (await host.history(a))![0]!.entryId!;
  for (let i = 0; i < 50; ++i) await write(hidden, "out of scope");
  await host.writeEntry(a, { kind: "app.noise", data: {} });
  await host.writeEntry(a, {
    kind: "app.notice", data: { private: true },
    model: [{ role: "assistant", content: [{ type: "text", text: "checking" }, { type: "toolCall", name: "read" }] }],
  });
  await write(b, "first");
  await host.writeEntry(a, {
    kind: "app.notice", data: { private: true },
    model: [{ role: "assistant", content: [{ type: "image", mimeType: "image/png", data: "AQ==" }], timestamp: 42 }],
  });
  const image = (await host.history(a, 1))![0]!.entryId!;
  await host.recordAnswerOrigin(a, image, 9999);
  await write(b, "last");
  const scope = async () => new Set([a, b]);
  const first = await host.globalEntries(since, 2, scope);
  assert.deepEqual(first.map((row) => row.text), ["first", ""]);
  assert.equal(first[0]!.conversationId, b);
  assert.ok(first[0]!.entryId < image);
  assert.deepEqual(first[1], {
    conversationId: a, entryId: image, role: "assistant", text: "", at: 42,
    images: [{ mimeType: "image/png" }], origin: "unknown",
  });
  const next = await host.globalEntries(image, 2, scope);
  assert.deepEqual(next.map((row) => row.text), ["last"]);
  assert.deepEqual(await host.globalEntries(next[0]!.entryId, 2, async () => {
    throw new Error("an idle poll must not read any bindings");
  }), []);
});
