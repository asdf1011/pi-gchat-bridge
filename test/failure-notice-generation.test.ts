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
 * So these tests run a real Harness and a real turn against a fake provider, and ask the
 * question a transcript read cannot answer: does the turn after a notice reach the provider
 * at all?
 *
 * The fake provider is deliberate. What is under test is the bridge's use of the engine,
 * not a provider: a fake model returns one assistant message and records that it was
 * called, which is exactly the evidence "the turn got that far" needs.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { BridgeHost } from "../src/durable/host.js";
import { failureNoticeMessage } from "../src/durable/failure-notice.js";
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
async function rig(replies: readonly string[]) {
  const provider = fakeProvider(replies);
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: provider.models as never, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  harness.resume();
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
  return { host, seam, provider, conversationId };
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

test("the notice the bridge writes is a message the engine can read", () => {
  // The property that makes the next turn possible, asserted on the function itself rather
  // than through a turn: a usage record with numbers in it. `calculateContextTokens` is the
  // exact function that threw on a notice written as a bare assistant message, so calling it
  // here is the reproduction in miniature.
  const message = failureNoticeMessage("The model provider refused the turn: Insufficient Balance.");
  assert.equal(calculateContextTokens(message.usage), 0);
  assert.equal(message.stopReason, "error");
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
