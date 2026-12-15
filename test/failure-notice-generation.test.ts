/**
 * A failure notice must not break the conversation it is explaining.
 *
 * The bug this is about was invisible to `failure-notice-entry.test.ts`, and that is the
 * point of the file: those tests asked whether the notice is *readable*, and it always
 * was. What nobody asked is what happens on the *next* turn. A notice was written as a
 * bare `{ role, content, timestamp }`, which the durable engine stores happily and then
 * chokes on — `estimateContext()` in pi-durable's `harness/compaction.js` calls
 * `calculateContextTokens(message.usage)` on every assistant contribution, and a message
 * with no `usage` throws there. That is the generation's `prepare` step, before the
 * provider is asked, so every later turn in the conversation faulted, and every retry
 * faulted the same way in the same place. Several reviewer conversations were stuck in
 * exactly that state.
 *
 * So these tests run a real Harness and a real turn against a fake provider, and ask two
 * questions a transcript read cannot answer:
 *
 *   1. does the turn after a notice reach the provider at all?
 *   2. does a conversation holding a notice written by the *old* code become usable again
 *      — and does repairing it leave the notice where the person reading can see it?
 *
 * The fake provider is deliberate. What is under test is the bridge's use of the engine,
 * not a provider: a fake model returns one assistant message and records that it was
 * called, which is exactly the evidence "the turn got that far" needs.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { Harness, MemoryStorage, createRegistry, GenerationTask, LiveDoc, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { BridgeHost } from "../src/durable/host.js";
import {
  failureNoticeMessage,
  isModelContextSafe,
  NOTICE_ENTRY_KIND,
  NOTICE_REPAIR_KIND,
} from "../src/durable/failure-notice.js";
import { inProcessSessionHost } from "../src/session-host/inprocess.js";

const PROVIDER = "fake";
const MODEL_ID = "fake-1";
const AGENT = { model: { provider: PROVIDER, modelId: MODEL_ID } };

/** A usage record a real provider would have filled in. */
function usage(input: number, output: number) {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/**
 * A provider that answers every request with the next reply and remembers being asked.
 *
 * `streamSimple` is the only method generation calls on a model collection for a turn
 * (see `streamResponse` in pi-durable's `harness/generation.js`); everything else is here
 * because a `Models` has it.
 */
function fakeProvider(replies: readonly string[]) {
  const asked: { messages: readonly unknown[] }[] = [];
  const queue = [...replies];
  const model = {
    id: MODEL_ID,
    provider: PROVIDER,
    name: "fake",
    api: "fake",
    contextWindow: 128_000,
    maxTokens: 4096,
  };
  const answer = (text: string) => ({
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "fake",
    provider: PROVIDER,
    model: MODEL_ID,
    usage: usage(40, 3),
    stopReason: "stop" as const,
    timestamp: Date.now(),
  });
  const models = {
    getProvider: () => ({ id: PROVIDER, getModels: () => [model] }),
    getProviders: () => [{ id: PROVIDER, getModels: () => [model] }],
    getModel: (provider: string, id: string) =>
      provider === PROVIDER && id === MODEL_ID ? model : undefined,
    getModels: () => [model],
    getAllModels: () => [model],
    getAvailable: async () => [model],
    getAllAvailable: async () => [model],
    getAuth: () => undefined,
    streamSimple: (_model: unknown, context: { messages: readonly unknown[] }) => {
      asked.push({ messages: [...context.messages] });
      // No partial events: the turn wants the terminal message, which `result()` answers.
      return {
        [Symbol.asyncIterator]: () => (async function* () {})(),
        result: async () => answer(queue.shift() ?? "no reply left"),
      };
    },
    completeSimple: async (_model: unknown, context: { messages: readonly unknown[] }) => {
      asked.push({ messages: [...context.messages] });
      return answer(queue.shift() ?? "no reply left");
    },
  };
  return { asked, models };
}

/** A host over memory storage, the seam both surfaces talk to, and one conversation. */
async function rig(replies: readonly string[], storage: Storage = new MemoryStorage(), resume = true) {
  const provider = fakeProvider(replies);
  const harness = await Harness.open(
    storage,
    { models: provider.models as never, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  if (resume) harness.resume();
  const host = Object.create(BridgeHost.prototype) as BridgeHost;
  Object.assign(host, {
    harness,
    context: BACKGROUND_CONTEXT,
    // Only used to resolve a thinking level and to list models; the turn itself runs
    // through the Harness's own model collection above.
    modelRuntime: {
      getModel: () => undefined,
      getModels: () => [],
      getAllAvailable: async () => [],
    } as unknown as ModelRuntime,
    cwd: "/tmp",
    dbPath: ":memory:",
    pending: new Map(),
  });
  const seam = inProcessSessionHost({ host, roots: [] });
  const created = await host.createNamed("threads/web", AGENT);
  const conversationId = created.conversationId;
  return { host, seam, provider, conversationId, storage };
}

/** One turn through the seam, as Chat and the browser both do it. */
async function turn(
  seam: ReturnType<typeof inProcessSessionHost>,
  conversationId: number,
  content: string,
) {
  const submitted = await seam.submit(conversationId, { content } as never);
  assert.ok("submissionId" in submitted, `submit refused: ${JSON.stringify(submitted)}`);
  return seam.awaitSubmission((submitted as { submissionId: number }).submissionId);
}

/** The notice as the old code wrote it: an assistant message with everything that matters missing. */
function legacyNotice(text: string, at = Date.now()) {
  return {
    kind: NOTICE_ENTRY_KIND,
    data: { text, reason: "model_error" },
    model: [{ role: "assistant", content: [{ type: "text", text }], timestamp: at }],
  };
}

/** Write an entry the way a stored conversation from before the fix holds one. */
async function store(
  host: BridgeHost,
  conversationId: number,
  entry: Record<string, unknown>,
): Promise<number> {
  const conversation = await host.harness.conversation(conversationId as never, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  const written = await conversation!.commit(
    (tx) => tx.appendEntry(conversationId as never, entry as never),
    BACKGROUND_CONTEXT,
  );
  return (written as { id: number }).id;
}

/** Every entry of one kind, oldest first. */
async function entriesOfKind(host: BridgeHost, conversationId: number, kind: string) {
  const conversation = await host.harness.conversation(conversationId as never, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  const page = await conversation!.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT);
  return page.items.filter((entry) => entry.kind === kind);
}

test("the notice the bridge writes is a message the engine can read", () => {
  // The two properties that make the next turn possible, asserted on the functions
  // themselves rather than through a turn: a usage record with numbers in it, and a stop
  // reason that keeps the message out of model context. `calculateContextTokens` is the
  // exact function that threw, so calling it here is the reproduction in miniature.
  const message = failureNoticeMessage("The model provider refused the turn: Insufficient Balance.");
  assert.equal(calculateContextTokens(message.usage), 0);
  assert.equal(message.stopReason, "error");
  assert.equal(isModelContextSafe(message), true);
  // And the shape that broke conversations is rejected, not silently accepted.
  const legacy = legacyNotice("Insufficient Balance").model[0];
  assert.equal(isModelContextSafe(legacy), false);
  assert.throws(() => calculateContextTokens((legacy as { usage?: never }).usage as never));
});

test("the turn after a notice reaches the provider, and the notice is still in the transcript", async () => {
  const { host, seam, provider, conversationId } = await rig(["answered after a notice"]);
  const notice = await host.writeFailureNotice(conversationId, 1, "The provider refused the turn.");

  const settled = await turn(seam, conversationId, "are you there?");
  assert.deepEqual(settled, { status: "done", text: "answered after a notice" });
  assert.equal(provider.asked.length, 1, "the generation reached the provider");
  // The notice was never sent as if the model had said it.
  const sent = JSON.stringify(provider.asked[0]?.messages ?? []);
  assert.ok(!sent.includes("The provider refused the turn."), "the notice is not model context");

  const history = (await host.history(conversationId)) ?? [];
  const found = history.find((message) => message.entryId === notice);
  assert.ok(found, "the notice is still visible");
  assert.match(found!.text, /refused the turn/);
  assert.equal((found!.data as { reason?: string }).reason, "model_error");
});

test("a notice written by the old code breaks the next turn, and repairing it fixes the retry", async () => {
  // The reproduction, through a real turn: the provider is never asked, the turn settles
  // unanswered, and the detail is the TypeError from `calculateContextTokens`. This is
  // what "provider-error notices poison conversations" looked like from the outside.
  //
  // Admitted on the conversation, not through the seam, because the seam now repairs
  // before it admits anything — a poisoned conversation cannot be reached through it any
  // more, which is the fix. What is left to show is that the engine really does die on
  // this entry, so that the repair is a repair and not a superstition.
  const { host, provider, conversationId } = await rig(["back in business"]);
  const noticeId = await store(host, conversationId, legacyNotice("The provider refused the turn: Insufficient Balance."));

  const conversation = await host.harness.conversation(conversationId as never, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  const broken = await (
    await conversation!.submit({ type: "input", content: "try again" } as never, BACKGROUND_CONTEXT)
  ).wait(BACKGROUND_CONTEXT);
  assert.equal(broken.status, "unanswered");
  assert.match(String((broken as { detail?: unknown }).detail ?? ""), /totalTokens/);
  assert.equal(provider.asked.length, 0, "it died before the provider was asked");

  // The retry the bridge now runs before admitting a prompt.
  assert.deepEqual(await host.repairFailureNotices(conversationId), [noticeId]);
  const seam = inProcessSessionHost({ host, roots: [] });
  const repaired = await turn(seam, conversationId, "try again");
  assert.deepEqual(repaired, { status: "done", text: "back in business" });
  assert.equal(provider.asked.length, 1, "the repaired conversation reaches the provider");

  // Non-destructive: the repair took the notice out of model context and left it in the
  // transcript, where a person reading still sees why the turn failed.
  const history = (await host.history(conversationId)) ?? [];
  const notice = history.find((message) => message.entryId === noticeId);
  assert.ok(notice, "the notice is still visible after the repair");
  assert.match(notice!.text, /Insufficient Balance/);
  assert.equal((notice!.data as { reason?: string }).reason, "model_error");
  // And it is not sent as model speech either.
  const sent = JSON.stringify(provider.asked[0]?.messages ?? []);
  assert.ok(!sent.includes("Insufficient Balance"), "the repaired notice is not model context");
});

test("sending a message to a poisoned conversation repairs it, so the retry works with no extra step", async () => {
  // The production path: nobody calls the repair. The next attempt at using the
  // conversation is what repairs it — `seam.submit` is the single place both surfaces
  // admit a prompt, whether a person typed it or another agent sent it.
  const { host, seam, provider, conversationId } = await rig(["recovered"]);
  await store(host, conversationId, legacyNotice("The provider is out of credit."));

  const settled = await turn(seam, conversationId, "hello again");
  assert.deepEqual(settled, { status: "done", text: "recovered" });
  assert.equal(provider.asked.length, 1);
  assert.equal((await entriesOfKind(host, conversationId, NOTICE_REPAIR_KIND)).length, 1);
});

test("repairing twice repairs nothing the second time, and repeated retries keep working", async () => {
  const { host, seam, provider, conversationId } = await rig(["one", "two", "three"]);
  const noticeId = await store(host, conversationId, legacyNotice("Provider error."));

  assert.deepEqual(await host.repairFailureNotices(conversationId), [noticeId]);
  assert.deepEqual(await host.repairFailureNotices(conversationId), [], "already repaired");
  assert.deepEqual(await host.repairFailureNotices(conversationId), []);
  assert.equal((await entriesOfKind(host, conversationId, NOTICE_REPAIR_KIND)).length, 1);

  // Repeated retries, which is what a stalled conversation sees: every one of them works.
  assert.deepEqual(await turn(seam, conversationId, "one"), { status: "done", text: "one" });
  assert.deepEqual(await turn(seam, conversationId, "two"), { status: "done", text: "two" });
  assert.deepEqual(await turn(seam, conversationId, "three"), { status: "done", text: "three" });
  assert.equal(provider.asked.length, 3);
  // Each retry ran the repair again (once per admitted prompt) and added nothing.
  assert.equal((await entriesOfKind(host, conversationId, NOTICE_REPAIR_KIND)).length, 1);
});

test("two surfaces repairing at once append one repair", async () => {
  // Chat and a notification can admit a prompt into the same conversation at the same moment,
  // which is the case the tail re-read inside the write exists for. Both calls start before
  // either commits; exactly one of them claims the notice and the other finds it claimed.
  const { host, conversationId } = await rig([]);
  const noticeId = await store(host, conversationId, legacyNotice("Provider error."));

  const [first, second] = await Promise.all([
    host.repairFailureNotices(conversationId),
    host.repairFailureNotices(conversationId),
  ]);
  assert.deepEqual([...(first ?? []), ...(second ?? [])], [noticeId]);
  const repairs = await entriesOfKind(host, conversationId, NOTICE_REPAIR_KIND);
  assert.equal(repairs.length, 1, "one repair, not one per surface");
});

test("the repair takes the notice out of context and leaves the rest of the history in it", async () => {
  // The narrow claim: one message stops contributing. Everything the conversation really did
  // — the question and the answer — is still sent, or the repair would have "fixed" the
  // conversation by forgetting it.
  const { host, seam, provider, conversationId } = await rig(["the real answer", "answered again"]);
  assert.deepEqual(await turn(seam, conversationId, "a real question"), {
    status: "done",
    text: "the real answer",
  });
  const noticeId = await store(host, conversationId, legacyNotice("Provider error."));
  assert.deepEqual(await host.repairFailureNotices(conversationId), [noticeId]);

  assert.deepEqual(await turn(seam, conversationId, "and another"), {
    status: "done",
    text: "answered again",
  });
  const sent = JSON.stringify(provider.asked[1]?.messages ?? []);
  assert.ok(sent.includes("a real question"), "the prompt the notice was about is still context");
  assert.ok(sent.includes("the real answer"), "and so is the answer it did get");
  assert.ok(!sent.includes("Provider error."), "the notice is not");
});

test("a notice the active context no longer reaches is not repaired", async () => {
  // Compaction puts a head marker in front of what it summarised. A notice behind one
  // contributes nothing to the request already, so appending an edit for it would be an
  // entry that changes nothing — and the derived view is what says so.
  const { host, conversationId } = await rig([]);
  await store(host, conversationId, legacyNotice("Provider error."));
  await store(host, conversationId, { kind: "app.bookkeeping", head: "self" });

  assert.deepEqual(await host.repairFailureNotices(conversationId), []);
  assert.equal((await entriesOfKind(host, conversationId, NOTICE_REPAIR_KIND)).length, 0);
});

test("a healthy conversation is left alone", async () => {
  const { host, conversationId } = await rig([]);
  await host.writeFailureNotice(conversationId, 1, "The provider refused the turn.");
  const before = await entriesOfKind(host, conversationId, NOTICE_ENTRY_KIND);
  assert.deepEqual(await host.repairFailureNotices(conversationId), []);
  assert.equal((await entriesOfKind(host, conversationId, NOTICE_ENTRY_KIND)).length, before.length);
  assert.equal((await entriesOfKind(host, conversationId, NOTICE_REPAIR_KIND)).length, 0);
});

test("the repair touches only the failure path's own notices", async () => {
  // Narrow on purpose. A preview fixture's notice is also a bare assistant message, and it
  // is left exactly as it is: the repair is for the entries `writeFailureNotice` wrote, not
  // for every entry whose shape is inconvenient.
  const { host, conversationId } = await rig([]);
  const failure = await store(host, conversationId, legacyNotice("real failure"));
  await store(host, conversationId, {
    kind: NOTICE_ENTRY_KIND,
    data: { preview: true },
    model: [{ role: "assistant", content: [{ type: "text", text: "preview fixture" }], timestamp: Date.now() }],
  });

  assert.deepEqual(await host.repairFailureNotices(conversationId), [failure]);
  const repairs = await entriesOfKind(host, conversationId, NOTICE_REPAIR_KIND);
  assert.equal(repairs.length, 1);
  const edited = (repairs[0]?.edits ?? []).map((edit) => edit.target as unknown as number);
  assert.deepEqual(edited, [failure], "the preview notice is untouched");
});

test("a notification and /compact repair first as well", async () => {
  // The other two places a stalled conversation is picked up: a message from another agent
  // (how a reviewer is resumed), and `/compact`, which is what the failure notice itself
  // recommends. Both repair before they admit anything.
  const { host, conversationId } = await rig([]);
  const byNotice = await store(host, conversationId, legacyNotice("the provider refused the turn"));

  await host.notify(conversationId, "please carry on");
  const afterNotify = await host.repairFailureNotices(conversationId);
  assert.ok(afterNotify, "the conversation exists, so the repair has an answer");
  assert.equal(afterNotify.length, 0, "the notification's own repair covered the notice");

  const second = await store(host, conversationId, legacyNotice("and again"));
  await host.compact(conversationId);
  const repairs = await entriesOfKind(host, conversationId, NOTICE_REPAIR_KIND);
  const edited = repairs.flatMap((entry) => (entry.edits ?? []).map((edit) => edit.target as unknown as number));
  assert.deepEqual(edited, [byNotice, second]);
});

test("no such conversation is not an error, because the repair runs on a failure path", async () => {
  const { host } = await rig([]);
  assert.equal(await host.repairFailureNotices(999_999), undefined);
});


test("concurrent repairs paginate past 50 targets and intervening entries", async (t) => {
  const { host, conversationId } = await rig([]);
  t.after(() => host.harness.close(BACKGROUND_CONTEXT));
  const targets = [];
  for (let i = 0; i < 65; i++) targets.push(await store(host, conversationId, legacyNotice(`failure ${i}`)));

  // Force both callers to hold the same unrepaired view. Add enough unrelated
  // writes to require pagination even when the other caller appends only one edit.
  const getConversation = host.harness.conversation.bind(host.harness);
  let captured = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  t.mock.method(host.harness, "conversation", async (...args: Parameters<typeof getConversation>) => {
    const conversation = await getConversation(...args);
    if (!conversation) return conversation;
    return new Proxy(conversation, {
      get(target, property, receiver) {
        if (property !== "context") {
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return async (...contextArgs: Parameters<typeof conversation.context>) => {
          const view = await conversation.context(...contextArgs);
          captured++;
          if (captured === 2) {
            await conversation.commit(async (tx) => {
              for (let i = 0; i < 60; i++) await tx.appendEntry(conversation.id, { kind: "app.unrelated" });
            }, BACKGROUND_CONTEXT);
            release();
          }
          await barrier;
          return view;
        };
      },
    });
  });
  const results = await Promise.all([
    host.repairFailureNotices(conversationId), host.repairFailureNotices(conversationId),
  ]);
  assert.deepEqual(results.flat().sort((a, b) => a! - b!), targets);
  const conversation = await getConversation(conversationId as never, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  const view = await conversation.context(BACKGROUND_CONTEXT);
  const repairs = view.entries.filter((entry) => entry.kind === NOTICE_REPAIR_KIND);
  assert.equal(repairs.length, 65, "one repair per target even across multiple pages");
});

test("open repairs persisted pending generation before the scheduler resumes", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "notice-reopen-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "bridge.sqlite");
  const { host, conversationId, provider: before } = await rig([], await openNodeSqliteStorage(dbPath), false);
  const notice = await store(host, conversationId, legacyNotice("failure before shutdown"));
  const conversation = await host.harness.conversation(conversationId as never, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  // Persist the same records as an admitted, not-yet-run generation. submit()
  // would enable scheduling, defeating the interrupted-before-prepare fixture.
  const submissionId = await conversation.commit(async (tx) => {
    const entry = await tx.appendEntry(conversation.id, {
      kind: "pi.user", model: [{ role: "user", content: "resume my question", timestamp: Date.now() }],
    });
    const submission = await tx.createSubmission({
      conversationId: conversation.id, type: "input", status: "placed", entry: entry.id,
    });
    const taskId = await tx.createTask(GenerationTask, {}, { ownership: { kind: "conversation" } });
    (await tx.doc(LiveDoc, conversation.id)).run = { taskId, inputs: [submission.id], turns: 0 };
    return submission.id;
  }, BACKGROUND_CONTEXT);
  assert.equal((await host.harness.inspect(BACKGROUND_CONTEXT)).scheduling, "paused");
  await host.harness.close(BACKGROUND_CONTEXT);
  assert.equal(before.asked.length, 0);

  const provider = fakeProvider(["resumed successfully"]);
  const reopened = await BridgeHost.open({ dbPath, cwd: dir, modelRuntime: provider.models as unknown as ModelRuntime });
  t.after(() => reopened.close());
  const submission = await reopened.harness.submission(submissionId, BACKGROUND_CONTEXT);
  assert.ok(submission);
  const settled = await submission.wait(BACKGROUND_CONTEXT);
  assert.equal(settled.status, "done", JSON.stringify(settled));
  assert.equal(provider.asked.length, 1);
  assert.equal((await entriesOfKind(reopened, conversationId, NOTICE_REPAIR_KIND)).length, 1);
  assert.ok((await reopened.history(conversationId))?.some((message) => message.entryId === notice));
});

test("a failed admission repair produces a visible harness notice, not a provider outage", async (t) => {
  const { host, seam, provider, conversationId } = await rig([]);
  t.after(() => host.harness.close(BACKGROUND_CONTEXT));
  const original = await store(host, conversationId, legacyNotice("old failure"));
  // A recovery error, not a broken database: fatal storage errors terminate the
  // entire session and cannot promise a transcript write in that same store.
  t.mock.method(host as unknown as { repairFailureNoticesIn: () => Promise<number[]> },
    "repairFailureNoticesIn", async () => { throw new Error("injected recovery failure"); });
  const settled = await turn(seam, conversationId, "try despite broken repair");
  assert.equal(settled.status, "unanswered");
  assert.equal(provider.asked.length, 0);
  // Observation is asynchronous; wait for the actual transcript write, not a formatter call.
  let notice;
  for (let i = 0; i < 100; i++) {
    notice = (await host.history(conversationId))?.find((message) =>
      (message.data as { reason?: string } | undefined)?.reason === "harness_error");
    if (notice) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(notice, "a harness fault is explained in the visible transcript");
  assert.match(notice.text, /internal error/);
  assert.match(notice.text, /Send your message once more/);
  assert.match(notice.text, /If it fails again, stop retrying/);
  assert.notEqual(notice.origin, undefined, "the notice is stamped as an answer");
  assert.deepEqual(await host.modelFailures(), [], "no provider outage was recorded");
  assert.ok((await host.history(conversationId))?.some((message) => message.entryId === original));
  const conversation = await host.harness.conversation(conversationId as never, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  const view = await conversation.context(BACKGROUND_CONTEXT);
  assert.ok(!JSON.stringify(view.messages).includes("An internal error stopped this turn"), "new notice is not model context");
});
