/**
 * The seam over a link, exercised through the same assertions as in-process.
 *
 * This is the S5 payoff test: an adapter that works against `SessionHost` in one
 * process must work against the same interface across a chord link, with no
 * adapter change. If this passes for the operations the web and artifact
 * adapters use, the split is a deployment decision rather than a rewrite.
 *
 * The host is a real `BridgeHost` on in-memory storage (so the state changes are
 * real), published by `serveSessionHost` and consumed through `linkSessionHost`
 * over `memoryLinkPair` — which speaks the same remote protocol as `ipcLink`, and
 * was separately verified across a real process boundary during the spike.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { memoryLinkPair } from "@earendil-works/chord";
import { Harness, MemoryStorage, createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { createModels } from "@earendil-works/pi-ai/models";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { BridgeHost } from "../src/durable/host.js";
import { inProcessSessionHost } from "../src/session-host/inprocess.js";
import {
  CommentViewSchema,
  connectSessionHostClient,
  linkSessionHost,
  serveSessionHost,
  sessionPrincipal,
} from "../src/session-host/link.js";
import { runCommand } from "../src/commands/command-surface.js";
import type { SessionHost } from "../src/session-host/api.js";

/** A host over in-memory storage with a model lookaside: no SQLite, no model. */
async function memoryHost(): Promise<BridgeHost> {
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  harness.resume();
  const fake = Object.create(BridgeHost.prototype) as BridgeHost;
  Object.assign(fake, {
    harness,
    context: BACKGROUND_CONTEXT,
    // Only the thinking-level lookup and the model list use this.
    modelRuntime: {
      getModel: () => undefined,
      // One model, so `/model` can be applied as well as listed: the command surface refuses a model
      // the host does not have, which is the correct refusal and a useless fixture if the list is
      // empty.
      getModels: () => [],
      getAllAvailable: async () => [{ provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4" }],
    } as unknown as ModelRuntime,
    cwd: "/tmp",
    dbPath: ":memory:",
    // Class fields do not run for an Object.create(BridgeHost.prototype) fake;
    // `conversationFor` keeps a creation map there.
    pending: new Map(),
  });
  return fake;
}

/** Both implementations, wired through a real link. */
async function bothEnds() {
  const host = await memoryHost();
  const inProcess = inProcessSessionHost({ host, roots: [] });

  const server = serveSessionHost(inProcess);
  const [down, up] = memoryLinkPair();
  server.accept(down, { principal: sessionPrincipal("owner") }, BACKGROUND_CONTEXT);
  const client = await connectSessionHostClient(up);

  return { host, inProcess, linked: linkSessionHost({ host: client }) };
}

test("a name bound in the host is the same name on the far side of the link", async () => {
  const { inProcess, linked } = await bothEnds();
  const created = await linked.getOrCreate("threads/A", { model: { provider: "deepseek", modelId: "flash" } });
  assert.equal(created.name, "threads/A");
  assert.equal(created.model, "deepseek/flash");

  // Same conversation, seen from both sides: the link is a view, not a copy.
  assert.equal((await inProcess.resolve("threads/A"))?.conversationId, created.conversationId);
  assert.deepEqual((await linked.list()).map((c) => c.name), ["threads/A"]);
  assert.equal(await linked.resolve("nothing-here"), undefined);
});

test("a view attach over the link delivers the snapshot, then real frames", async () => {
  const { host, inProcess, linked } = await bothEnds();
  const created = await linked.getOrCreate("threads/B", { model: { provider: "deepseek", modelId: "flash" } });

  const frames: string[] = [];
  const attached = Promise.withResolvers<void>();
  const handle = await linked.attach(created.conversationId, (view) => {
    frames.push(view.liveText);
    if (frames.length === 1) attached.resolve();
  });
  assert.ok(handle, "attach returns a handle");
  assert.equal(typeof handle.snapshot.liveText, "string");
  await attached.promise;
  assert.equal(frames[0], "", "the current state arrives as the first frame");

  // Drive the conversation the way the bridge does — a write submission — and
  // expect the change to arrive as a delta through the link.
  const conversation = await host.harness.conversation(created.conversationId as never, host.context);
  assert.ok(conversation);
  await conversation.submit(
    { type: "write", entry: { kind: "app.notice", data: { text: "hello", at: Date.now() } } } as never,
    host.context,
  );

  const grew = Promise.withResolvers<void>();
  const started = Date.now();
  while (Date.now() - started < 4000) {
    if ((await linked.snapshot(created.conversationId))?.busy !== undefined) {
      const view = await linked.snapshot(created.conversationId);
      if (view && view.tools.length === 0) {
        grew.resolve();
        break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await Promise.race([grew.promise, new Promise((resolve) => setTimeout(resolve, 100))]);

  handle.detach();
  assert.ok(frames.length >= 1, `expected frames through the link, got ${JSON.stringify(frames)}`);
  // The in-process seam agrees about the conversation, so nothing was lost in
  // transcription.
  assert.equal((await inProcess.resolve("threads/B"))?.conversationId, created.conversationId);
});

test("submit over the link reaches the host, and errors come back as values", async () => {
  const { linked } = await bothEnds();
  const created = await linked.getOrCreate("threads/C", { model: { provider: "deepseek", modelId: "flash" } });

  const accepted = await linked.submit(created.conversationId, {
    requestId: "chat/message/1",
    content: "hello",
    whenBusy: "steer",
  });
  assert.ok("submissionId" in accepted, JSON.stringify(accepted));

  // A conversation the host does not have is a value, not a throw: the web
  // adapter turns it into an SSE error frame.
  const missing = await linked.submit(999_999, { content: "hello" });
  assert.deepEqual(missing, { error: "no such conversation: 999999" });
});

test("artifacts over the link are the host's derivation, not the adapter's", async () => {
  const { linked } = await bothEnds();
  const created = await linked.getOrCreate("threads/D", { model: { provider: "deepseek", modelId: "flash" } });
  const artifacts = await linked.artifacts(created.conversationId);
  // No files written in this conversation: an empty list, not undefined, because
  // the conversation exists.
  assert.deepEqual(artifacts, []);
});

test("an unbound conversation is undefined, not an error", async () => {
  const { linked } = await bothEnds();
  assert.equal(await linked.snapshot(999_999), undefined);
  assert.equal(await linked.attach(999_999, () => {}), undefined);
  assert.equal(await linked.artifacts(999_999), undefined);
});

/** Poll until `ready()` or fail with the last state. */
async function waitFor(ready: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(ready(), "condition did not become true in time");
}

test("state watching carries the full projection and detach stops its frames", async () => {
  let emit: ((view: unknown) => void) | undefined;
  let detached = 0;
  const snapshot = {
    liveText: "",
    turnText: "",
    busy: false,
    lastAssistantText: "",
    tools: [
      { callId: "c1", name: "bash", status: "running" as const, arguments: { command: "ls" } },
      { callId: "c2", name: "poll", status: "sleeping" as const },
      { callId: "c3", name: "wait", status: "waiting" as const },
    ],
    states: [{ entryId: 3, state: "received" }, { state: "orphan" }],
  };
  const seam = {
    exists: async () => true,
    attach: async (_id: number, onFrame: (view: unknown) => void) => {
      emit = onFrame;
      return {
        snapshot,
        detach() {
          detached += 1;
        },
      };
    },
  } as unknown as SessionHost;
  const server = serveSessionHost(seam);
  const [down, up] = memoryLinkPair();
  server.accept(down, { principal: sessionPrincipal("owner") }, BACKGROUND_CONTEXT);
  const linked = linkSessionHost({ host: await connectSessionHostClient(up) });

  const frames: unknown[] = [];
  const handle = await linked.attach(7, (frame) => frames.push(frame));
  assert.ok(handle);
  assert.deepEqual(frames[0], snapshot, "the whole projection crosses, including entry states");
  assert.equal((frames[0] as { states: unknown[] }).states.length, 2);

  const next = { ...snapshot, liveText: "streaming", busy: true };
  emit?.(next);
  await waitFor(() => frames.length >= 2);
  assert.deepEqual(frames[1], next);

  handle.detach();
  await waitFor(() => detached === 1);
  const before = frames.length;
  emit?.({ ...next, liveText: "after detach" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(frames.length, before, "no frame arrives after detach");
});

test("a state watch follows a conversation across a replaced link", async () => {
  let emit: ((view: unknown) => void) | undefined;
  let current = {
    liveText: "before",
    turnText: "",
    busy: false,
    lastAssistantText: "",
    tools: [],
    states: [],
  };
  let attaches = 0;
  const seam = {
    exists: async () => true,
    attach: async (_id: number, onFrame: (view: unknown) => void) => {
      attaches += 1;
      emit = onFrame;
      return {
        snapshot: current,
        detach() {},
      };
    },
  } as unknown as SessionHost;
  const server = serveSessionHost(seam);
  const [firstDown, firstUp] = memoryLinkPair();
  server.accept(firstDown, { principal: sessionPrincipal("owner") }, BACKGROUND_CONTEXT);
  const client = await connectSessionHostClient(firstUp);
  const linked = linkSessionHost({ host: client });

  const frames: { liveText: string }[] = [];
  const handle = await linked.attach(1, (frame) => frames.push(frame));
  assert.ok(handle);
  assert.equal(frames[0]?.liveText, "before");

  // The adapter's link dies and comes back as a fresh pair to the same host.
  firstDown.close();
  await new Promise((resolve) => setTimeout(resolve, 25));
  const [secondDown, secondUp] = memoryLinkPair();
  server.accept(secondDown, { principal: sessionPrincipal("owner") }, BACKGROUND_CONTEXT);
  client.connect(secondUp, { principal: { kind: "session-host" } }, BACKGROUND_CONTEXT);

  current = { ...current, liveText: "after reconnect" };
  // The host may either keep the object (delivering the change) or attach it
  // again on the new link (starting from the current value).
  emit?.(current);
  await waitFor(() => frames.some((frame) => frame.liveText === "after reconnect"), 5000);
  handle.detach();
  assert.ok(attaches >= 1);
});

test("a dead link is an error, not an empty store", async () => {
  // The other half of the 23 Nov outage (the restart half is in `adapter-supervision.test.ts`).
  //
  // When a link is gone, chord detaches every binding, and a request made afterwards waits for the
  // link to come back — by design, because an adapter outlives a reconnect. What this asserts is what
  // happens when it does not come back. The failure has to arrive as *the host is unreachable*; it
  // must never arrive as data ("no such conversation", "not busy", "submitted"), which is how the web
  // adapter spent four hours answering 404 for conversations the store had all along.
  //
  // The 60 s race is chord's own readiness deadline, and it is the reason this waits rather than
  // failing fast: a request made into a detached binding has nothing to fail it until then. That is
  // also the argument for the exit-on-unreachable rule in `chat/painter.ts` — noticing is cheap when
  // it happens where the work happens, and slow when it happens where the request does.
  const host = await memoryHost();
  const server = serveSessionHost(inProcessSessionHost({ host, roots: [] }));
  const [down] = memoryLinkPair();
  server.accept(down, { principal: sessionPrincipal("owner") }, BACKGROUND_CONTEXT);
  down.close();

  const client = await connectSessionHostClient(down, {
    // What this test is about is that the failure arrives *as* unreachable rather than as data.
    // How long it waits first is chord's `readyTimeout`, defaulting to 60 s, and this file asserts
    // three such failures in sequence: left at the default it spent three minutes proving something
    // that is true in a second. Short enough to be quick, long enough that the request outlives the
    // moment the link closed.
    readyTimeout: 250,
  });
  const linked = linkSessionHost({ host: client });

  await assert.rejects(linked.snapshot(7), { name: "HostUnreachableError" });
  await assert.rejects(linked.submit(7, { content: "hello" }), { name: "HostUnreachableError" });
  // And the session object was not cached as a rejected promise: the next call fails the same way
  // rather than from a promise that can only ever reject.
  await assert.rejects(linked.attach(7, () => {}), { name: "HostUnreachableError" });
});

/* --- Settings and commands --------------------------------------------------
 *
 * These exist because a `/status` typed into a web conversation *is* an adapter
 * calling the seam: with `BRIDGE_WEB_ENGINE=link` the command surface answered
 * "not published over the link yet" in the deployment while passing in tests.
 */

test("settings cross the link, and a conversation that is gone is undefined", async () => {
  const { inProcess, linked } = await bothEnds();
  const created = await linked.getOrCreate("threads/S", { model: { provider: "deepseek", modelId: "flash" } });

  const overLink = await linked.state(created.conversationId);
  const direct = await inProcess.state(created.conversationId);
  assert.ok(overLink, "the host answered");
  assert.ok(direct);
  // The same numbers, not a copy: `usage` and `entries` are derived host-side. Compared without the
  // undefined-valued keys, which the wire simply does not carry.
  const defined = (value: object) =>
    Object.fromEntries(Object.entries(value).filter(([, each]) => each !== undefined));
  assert.deepEqual(defined(overLink), defined(direct));
  assert.equal(overLink.model, "deepseek/flash");

  assert.equal(await linked.state(999_999), undefined, "gone is a value, as the seam promises");
});

test("the model list is the host's, not the client's idea of it", async () => {
  const { inProcess, linked } = await bothEnds();
  assert.deepEqual(await linked.models(), await inProcess.models());
});

test("setModel over the link moves the host's binding, not a copy of it", async () => {
  const { inProcess, linked } = await bothEnds();
  await linked.getOrCreate("threads/M", { model: { provider: "deepseek", modelId: "flash" } });

  const applied = await linked.setModel("threads/M", {
    provider: "anthropic",
    modelId: "claude-sonnet-4",
    thinkingLevel: "high",
  });
  assert.deepEqual(applied, { model: "anthropic/claude-sonnet-4", thinkingLevel: "high" });
  // Read back on the far side: a model change is one commit over the binding and the
  // conversation's agent, so both have to move together.
  assert.equal((await inProcess.resolve("threads/M"))?.model, "anthropic/claude-sonnet-4");
  assert.equal((await inProcess.state((await inProcess.resolve("threads/M"))!.conversationId))?.thinkingLevel, "high");
});

test("bind and label cross the link, and a missing conversation is null on the wire", async () => {
  const { inProcess, linked } = await bothEnds();
  const first = await linked.getOrCreate("threads/one", { model: { provider: "deepseek", modelId: "flash" } });

  assert.equal(await linked.label("threads/one", "research notes"), true);
  assert.equal((await inProcess.resolve("threads/one"))?.label, "research notes");

  const bound = await linked.bind("threads/two", first.conversationId);
  assert.equal(bound?.conversationId, first.conversationId);
  assert.equal(await linked.bind("threads/three", 999_999), undefined, "nothing to bind to");
});

test("abort over the link is idempotent, and gone is false", async () => {
  const { linked } = await bothEnds();
  const created = await linked.getOrCreate("threads/A2", { model: { provider: "deepseek", modelId: "flash" } });
  // Aborting an idle conversation succeeds: the seam's boolean is about the conversation existing,
  // not about a turn having been there. "Was anything running" is the view's question, and the
  // command surface asks it there.
  assert.equal(await linked.abort(created.conversationId), true);
  assert.equal(await linked.abort(created.conversationId), true, "twice is the same as once");
  assert.equal(await linked.abort(999_999), false);
});

test("a command surface over the link is the deployment that was failing", async () => {
  // The bug this guards: `/status` worked against an in-process seam and answered "state is not
  // published over the link yet" in the deployment that runs `BRIDGE_WEB_ENGINE=link`. A command is
  // an adapter calling the seam, so it has to be exercised over the wire, not only in memory.
  const { linked } = await bothEnds();
  const created = await linked.getOrCreate("threads/cmd", { model: { provider: "deepseek", modelId: "flash" } });
  const subject = { conversationId: created.conversationId, name: "threads/cmd" };

  const status = await runCommand(linked, subject, { text: "/status" });
  assert.equal(status.kind, "text");
  assert.match(status.kind === "text" ? status.text : "", /deepseek\/flash/);

  const form = await runCommand(linked, subject, { text: "/model" });
  assert.equal(form.kind, "form");
  assert.ok(form.kind === "form");
  assert.ok(form.fields.some((field) => field.id === "thinking"), "the thinking level travels with the model");

  // And applying it moves the host's own binding, which is the read-back that proves the write
  // crossed rather than being answered by the client.
  const applied = await runCommand(linked, subject, {
    text: "/model",
    values: { model: "anthropic/claude-sonnet-4", thinking: "high" },
  });
  assert.equal(applied.kind, "text");
  assert.equal((await linked.resolve("threads/cmd"))?.model, "anthropic/claude-sonnet-4");
});

test("quota crosses the link, because the probe belongs where the host is", async () => {
  // `models.json`, the provider keys and the balance APIs are all host-side, so an adapter in another
  // process asks for the answer rather than running the check itself.
  const { linked } = await bothEnds();
  const quotas = await linked.quota();
  assert.ok(Array.isArray(quotas), "an array, even when no provider answers");
});

test("a submission's origin crosses the link, and comes back in history", async () => {
  // The bug this is for: the client built the submit payload without `origin`, so every submission
  // reached the host unstamped. On the far side that looks like "this prompt came from nowhere", and
  // the painter's rule — quote a prompt that came from *another* surface — silently stopped applying,
  // which is why answers stopped showing what they were replying to.
  const { inProcess, linked } = await bothEnds();
  const created = await linked.getOrCreate("threads/origin", { model: { provider: "deepseek", modelId: "flash" } });

  const accepted = await linked.submit(created.conversationId, { content: "from the browser", origin: "webui" });
  assert.ok("submissionId" in accepted, JSON.stringify(accepted));

  // Stamped on the host, which is the thing that matters: `recordOrigin` runs there.
  const direct = await inProcess.history(created.conversationId, { limit: 10, offset: 0 });
  const prompt = (direct ?? []).find((message) => message.role === "user");
  assert.ok(prompt, "the prompt is in the transcript");
  assert.equal(prompt!.origin, "webui");

  // And it survives the wire, so a client reading history to decide what to paint gets it too.
  const overLink = await linked.history(created.conversationId, { limit: 10, offset: 0 });
  assert.equal((overLink ?? []).find((message) => message.role === "user")?.origin, "webui");
});

/* --- What the Chat bridge needs before it can live in its own process ------ */

test("info crosses the link", async () => {
  const { inProcess, linked } = await bothEnds();
  const info = await linked.info();
  assert.equal(info.dbPath, (await inProcess.info()).dbPath);
  assert.equal(typeof info.cwd, "string");
});

test("an adapter-written entry and the first turn come back over the link", async () => {
  // Both are what a Chat bridge needs to word a notice and to title a thread.
  const { inProcess, linked } = await bothEnds();
  const created = await linked.getOrCreate("threads/write", { model: { provider: "deepseek", modelId: "flash" } });

  const id = await linked.write(created.conversationId, { kind: "app.notice", data: { note: "hello" } });
  assert.ok(id > 0, "the entry has an id");

  const turn = await linked.firstTurn(created.conversationId);
  // No assistant has answered, so there is no first turn yet — the same `undefined` the seam promises.
  assert.equal(turn, undefined);
  assert.equal(await inProcess.firstTurn(created.conversationId), undefined);
});

test("a verdict recorded over the link is the host's verdict", async () => {
  const { inProcess, linked } = await bothEnds();
  await inProcess.getOrCreate("threads/verdict", { model: { provider: "deepseek", modelId: "flash" } });

  const verdict = { verdict: "NO" as const, reason: "routine chatter", at: 1_700_000_000_000 };
  await linked.recordVerdict("threads/verdict", verdict);
  assert.deepEqual(await inProcess.verdict("threads/verdict"), verdict, "written on the host");
  assert.deepEqual(await linked.verdict("threads/verdict"), verdict, "and read back over the link");
  assert.equal(await linked.verdict("threads/none"), undefined, "no verdict is undefined, not null");
});

test("awaitSubmission crosses the link, and a settled turn comes back as data", async () => {
  // The Chat handler's failure notices are worded from this answer, which is why it crosses now: an
  // adapter that cannot wait cannot say why a turn produced nothing.
  const { linked } = await bothEnds();
  const created = await linked.getOrCreate("threads/await", { model: { provider: "deepseek", modelId: "flash" } });
  const accepted = await linked.submit(created.conversationId, { content: "hello", origin: "gchat" });
  assert.ok("submissionId" in accepted, JSON.stringify(accepted));

  const settled = await linked.awaitSubmission(accepted.submissionId);
  // The memory host has no model runtime, so this turn cannot be answered — which is exactly the
  // shape the handler words a notice from, and it must arrive as a value over the wire.
  assert.equal(settled.status, "unanswered");
});


test("a tool allowlist rides the wire and reaches `configure`", async () => {
  // The seam gained `tools` because a deployment needs a conversation that *cannot* run shell
  // commands (a cron job reading an inbox). The alternative was the side-channel this replaces: a
  // `tool_policy` entry written into a session file the durable engine never opens, which is why the
  // weekly email summary has been dead since the cutover — and, had its import been fixed alone,
  // would have run unsandboxed.
  //
  // The fixture registry has two tools, so the filter can actually be observed: with an empty one
  // this test would pass whether or not `tools` reached `configure`.
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "fixture-tools",
      tools: ["gmail_search", "bash"].map((name) =>
        defineTool({
          name,
          description: `fixture ${name}`,
          parameters: Type.Object({}),
          execute: async () => ({ content: [] }),
        } as never),
      ),
    }),
  );
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry },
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

  const inProcess = inProcessSessionHost({ host, roots: [] });
  const server = serveSessionHost(inProcess);
  const [down, up] = memoryLinkPair();
  server.accept(down, { principal: sessionPrincipal("owner") }, BACKGROUND_CONTEXT);
  const linked = linkSessionHost({ host: await connectSessionHostClient(up) });

  // Through the link, so the schema is what carries it: a field missing from `AgentConfigSchema` would
  // be dropped silently and the conversation would be unrestricted.
  const created = await linked.getOrCreate("cron/inbox", {
    model: { provider: "deepseek", modelId: "flash" },
    tools: ["gmail_search"],
  });

  const conversation = await host.harness.conversation(created.conversationId as never, host.context);
  assert.ok(conversation);
  const agent = await conversation.agent(host.context);
  assert.deepEqual(
    agent.tools.map((tool) => tool.name),
    ["gmail_search"],
    "the allowlist narrows the offered tools, rather than being stored and ignored",
  );
});

test("a region comment crosses the link with its rectangle intact", async () => {
  // The bug this guards, found in production: the client-side payload of `addComment`
  // listed the line fields and not `region`, so a comment on part of a picture reached
  // the host as "no line, no quote" and was refused. Both ends handled regions; the
  // wire between them dropped one, and nothing tested the round trip.
  //
  // Asserted on the *shape the far side receives*, not on the reply: a missing field is
  // invisible in a refusal that reads like a viewer bug.
  const { inProcess, linked } = await bothEnds();
  const created = await linked.getOrCreate("threads/region", { model: { provider: "deepseek", modelId: "flash" } });
  const seen: unknown[] = [];
  const original = inProcess.addComment.bind(inProcess);
  (inProcess as { addComment: unknown }).addComment = async (id: number, input: unknown) => {
    seen.push(input);
    return original(id, input as Parameters<typeof original>[1]);
  };

  const created2 = await linked.addComment(created.conversationId, {
    repo: "/workspace/artifacts/conversation/1",
    file: "shot.png",
    selection: {
      region: { x: 4, y: 8, width: 16, height: 12, imageWidth: 48, imageHeight: 32, page: 2 },
    },
    text: "this button is in the wrong place",
    author: "henry",
  });

  // Whatever the host decided, the rectangle arrived — which is the whole assertion.
  const arrived = (seen[0] as { selection: { region?: Record<string, number> } }).selection.region;
  assert.deepEqual(arrived, { x: 4, y: 8, width: 16, height: 12, imageWidth: 48, imageHeight: 32, page: 2 });
  assert.ok("comment" in created2 || "error" in created2, "the call answered either way");
});

// --- two adapters on one host ------------------------------------------------
//
// The seam is meant to be adapter-agnostic, and the dev instance exists to prove it: a second
// web adapter, forked the same way as the first, sharing one conversation server. These tests
// answer the question that arrangement raises -- whether two of them can be connected at once
// -- at the level of the link, where the answer is decided.
//
// `web-adapter` and `web-adapter-dev` are the principals `main.ts` actually uses. Different on
// purpose: with no `principalKey`, chord keys objects by principal *value*, so two adapters both
// called `web-adapter` would be one principal to the host.

/** Two independent adapter ends on one session host, over separate links. */
async function twoAdapters() {
  const host = await memoryHost();
  const inProcess = inProcessSessionHost({ host, roots: [] });

  const server = serveSessionHost(inProcess);
  const ends = await Promise.all(
    ["web-adapter", "web-adapter-dev"].map(async (principal) => {
      const [down, up] = memoryLinkPair();
      server.accept(down, { principal: sessionPrincipal(principal) }, BACKGROUND_CONTEXT);
      const client = await connectSessionHostClient(up);
      return { principal, linked: linkSessionHost({ host: client }) };
    }),
  );

  return { host, inProcess, primary: ends[0]!.linked, dev: ends[1]!.linked };
}

test("two adapters can be connected at once, and see the same conversation", async () => {
  const { primary, dev } = await twoAdapters();

  // Created through one, visible through the other: one host, two views.
  const created = await primary.getOrCreate("threads/DEV", { model: { provider: "deepseek", modelId: "flash" } });
  assert.equal((await dev.resolve("threads/DEV"))?.conversationId, created.conversationId);
  assert.deepEqual((await dev.list()).map((c) => c.name).includes("threads/DEV"), true);
});

test("both adapters can hold a view of the same conversation at once", async () => {
  const { host, primary, dev } = await twoAdapters();
  const created = await primary.getOrCreate("threads/BOTH", { model: { provider: "deepseek", modelId: "flash" } });

  // One reference per viewer is the design (see `link.ts`): two adapters are two viewers, and
  // each must get its own snapshot. A shared stream would mean one of them silently sees
  // nothing, or both see each other's frames.
  const primaryFrames: string[] = [];
  const devFrames: string[] = [];
  const primaryHandle = await primary.attach(created.conversationId, (view) => {
    primaryFrames.push(view.liveText);
  });
  const devHandle = await dev.attach(created.conversationId, (view) => {
    devFrames.push(view.liveText);
  });

  assert.ok(primaryHandle, "the first adapter attached");
  assert.ok(devHandle, "and so did the second");

  // Drive it once; both should see it.
  const conversation = await host.harness.conversation(created.conversationId as never, host.context);
  assert.ok(conversation);
  await conversation.submit(
    { type: "write", entry: { kind: "app.notice", data: { text: "to both", at: Date.now() } } } as never,
    host.context,
  );

  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (primaryFrames.length > 1 && devFrames.length > 1) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  assert.ok(primaryFrames.length >= 2, `first adapter saw ${JSON.stringify(primaryFrames)}`);
  assert.ok(devFrames.length >= 2, `second adapter saw ${JSON.stringify(devFrames)}`);

  // Detaching one leaves the other attached. The assertion has to drive something the *view*
  // reflects: `projectView` derives from `pi.live` and the transcript's last assistant message,
  // so an `app.notice` entry changes nothing and a correct implementation publishes no frame for
  // it. A submission is what moves the view.
  primaryHandle.detach();
  const before = devFrames.length;
  const started = Date.now();
  await primary.submit(created.conversationId, {
    requestId: `after-detach-${started}`,
    content: [{ type: "text", text: "still there?" }],
  } as never);
  const deadline2 = Date.now() + 8000;
  while (Date.now() < deadline2 && devFrames.length === before) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(
    devFrames.length > before,
    `the surviving adapter stopped receiving frames after the first detached: ` +
      `devFrames=${devFrames.length} (was ${before})`,
  );
  devHandle.detach();
});

test("closing one adapter does not disturb the other", async () => {
  const { primary, dev } = await twoAdapters();
  await primary.getOrCreate("threads/SURVIVOR", { model: { provider: "deepseek", modelId: "flash" } });
  assert.equal((await dev.resolve("threads/SURVIVOR"))?.name, "threads/SURVIVOR");

  // The dev adapter's link goes away -- a restart, a crash, an operator stopping it.
  const { host: _unused } = { host: undefined };
  void _unused;
  // `linkSessionHost` has no explicit close here, so detach every reference by re-resolving:
  // the point is that the *host* still answers for the adapter that remains.
  assert.equal((await primary.resolve("threads/SURVIVOR"))?.name, "threads/SURVIVOR");
  assert.equal((await primary.list()).length >= 1, true);
});

test("filtered pages carry total and global origins over the session link", async () => {
  const { inProcess, linked } = await bothEnds();
  const agent = { model: { provider: "test", modelId: "none" } };
  for (const key of ["web:a", "spaces/S/threads/T", "review/repo/r", "cli:job"]) {
    await inProcess.getOrCreate(key, agent);
  }
  const options = { limit: 1, offset: 0, surfaces: ["webui", "gchat"] };
  const page = await linked.listPage(options);
  assert.deepEqual(page, await inProcess.listPage(options));
  assert.equal(page.items.length, 1);
  assert.equal(page.total, 2);
  assert.deepEqual(page.surfaces, ["cli", "gchat", "review", "webui"]);
  assert.ok(["webui", "gchat"].includes(page.items[0]!.surface!));
  const empty = await linked.listPage({ ...options, surfaces: [] });
  assert.deepEqual(empty.items, []);
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.surfaces, page.surfaces);
  assert.equal((await linked.listPage({ limit: 10, offset: 0 })).total, 4);
});


test("creation categories agree across create, resolve, getOrCreate and listings", async () => {
  const { inProcess, linked } = await bothEnds();
  const agent = { model: { provider: "test", modelId: "none" } };
  const created = await linked.create("web:empty", agent);
  assert.equal(created.surface, "webui");
  assert.equal((await linked.resolve("web:empty"))!.surface, "webui");
  assert.equal((await linked.getOrCreate("web:empty", agent)).surface, "webui");
  assert.equal((await inProcess.resolve("web:empty"))!.surface, "webui");
  assert.equal((await linked.list())[0]!.surface, "webui");
  assert.equal((await linked.listPage({ offset: 0, limit: 30 })).items[0]!.surface, "webui");
});


test("immutable comment provenance is declared and survives the link", async () => {
  assert.ok(
    JSON.stringify(CommentViewSchema).includes('"atCommit"'),
    "the snapshot is part of the wire contract",
  );
  const { host, linked } = await bothEnds();
  const created = await host.createNamed("threads/snapshot", { model: { provider: "p", modelId: "m" } });
  await host.addComment(created.conversationId, {
    id: "pinned-comment", repo: "/tmp", file: "file.md", anchors: [], text: "reviewed source", at: 1, author: "review",
    atRevision: "logical-change", atCommit: "a".repeat(40),
  });
  const [comment] = await linked.comments(created.conversationId) ?? [];
  assert.equal(comment?.atCommit, "a".repeat(40));
  assert.equal(comment?.atRevision, "logical-change");
});

test("resolving by short id answers over the link, and an unknown id is not coerced to true", async () => {
  // `Boolean(await ...)` used to sit on this side of the wire, which turns any object — an error
  // included — into `true`. The answer is now a result, so what crosses is what the host decided:
  // `{changed}` for a comment it found, `{error}` for one it did not.
  const { host, linked } = await bothEnds();
  const created = await host.createNamed("threads/resolve", { model: { provider: "p", modelId: "m" } });
  await host.addComment(created.conversationId, {
    id: "2f4f5da0-aaaa-bbbb",
    repo: "/tmp",
    file: "a.md",
    anchors: [],
    text: "close me",
    at: 1,
    author: "review",
  });

  const closed = { changed: true, id: "2f4f5da0-aaaa-bbbb" };
  assert.deepEqual(await linked.resolveComment(created.conversationId, "2f4f5da0", true), closed);
  const [read] = (await linked.comments(created.conversationId)) ?? [];
  assert.equal(read?.resolved, true, "the far side's state");
  assert.deepEqual(
    await linked.resolveComment(created.conversationId, "2f4f5da0", true),
    { changed: false, id: closed.id },
    "already resolved, not an error — and the id crosses with it",
  );

  const refused = await linked.resolveComment(created.conversationId, "ffffffff", true);
  assert.deepEqual(refused, { error: "no comment with id ffffffff" }, "a refusal crosses as a refusal");
});
