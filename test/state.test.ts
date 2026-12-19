import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { PURGATORY_AFTER_MS, StateStore } from "../src/state.js";

function tempStateFile(): string {
  return `/tmp/pi-gchat-state-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
}

test("topic cards are taken exactly once, so a card can't be re-titled", () => {
  const file = tempStateFile();
  try {
    const store = new StateStore(file);
    store.setTopicCard("spaces/S/threads/T", { messageName: "spaces/S/messages/M", modelLabel: "LFm (local)" });
    assert.deepEqual(store.takeTopicCard("spaces/S/threads/T"), {
      messageName: "spaces/S/messages/M",
      modelLabel: "LFm (local)",
    });
    // Gone: the next turn must not run the summarizer again.
    assert.equal(store.takeTopicCard("spaces/S/threads/T"), undefined);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test("a pending topic card survives a restart (bridge may exit before the title lands)", () => {
  const file = tempStateFile();
  try {
    const first = new StateStore(file);
    first.setTopicCard("key", { messageName: "m1", modelLabel: "model" });
    // A fresh instance re-reads state.json, as after a restart.
    const second = new StateStore(file);
    assert.deepEqual(second.takeTopicCard("key"), { messageName: "m1", modelLabel: "model" });
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test("topic cards survive alongside existing state (no clobbering of dedupe or resume state)", () => {
  const file = tempStateFile();
  try {
    const store = new StateStore(file);
    store.markProcessed("spaces/S", "spaces/S/messages/A");
    store.setResumeTarget("key", "/tmp/other.jsonl");
    store.setTopicCard("key", { messageName: "m1", modelLabel: "model" });
    store.save();

    const reopened = new StateStore(file);
    assert.deepEqual(reopened.getSpaceState("spaces/S").processed, ["spaces/S/messages/A"]);
    assert.equal(reopened.getResumeTarget("key"), "/tmp/other.jsonl");
    assert.equal(reopened.takeTopicCard("key")?.messageName, "m1");
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test("an unreadable or legacy state file still yields an empty topic-card map", () => {
  const file = tempStateFile();
  try {
    // Pre-feature state.json: no topicCards key at all.
    fs.writeFileSync(file, JSON.stringify({ spaces: {}, resumeMap: {} }));
    const store = new StateStore(file);
    assert.equal(store.takeTopicCard("key"), undefined);
    store.setTopicCard("key", { messageName: "m1", modelLabel: "model" });
    assert.equal(store.takeTopicCard("key")?.messageName, "m1");
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test("the pending topic-card map is bounded so it can't grow forever", () => {
  const file = tempStateFile();
  try {
    const store = new StateStore(file);
    for (let i = 0; i < 250; i++) {
      store.setTopicCard(`key-${i}`, { messageName: `m${i}`, modelLabel: "model" });
    }
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { topicCards: Record<string, unknown> };
    assert.equal(Object.keys(saved.topicCards).length, 200);
    // Newest survive, oldest are dropped.
    assert.ok(saved.topicCards["key-249"]);
    assert.equal(saved.topicCards["key-0"], undefined);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

// --- Per-conversation delivery order and purgatory --------------------------

test("only the oldest message for a conversation may go, and completing it advances the queue", () => {
  const store = new StateStore(tempStateFile());
  assert.deepEqual(store.admitPending("conversation", "m1"), { status: "head" });
  assert.deepEqual(store.admitPending("conversation", "m2"), { status: "waiting", ahead: "m1" });
  assert.deepEqual(
    store.pendingSnapshot().conversations.conversation?.map((entry) => entry.messageName),
    ["m1", "m2"],
  );
  store.completePending("conversation", "m1");
  assert.deepEqual(store.admitPending("conversation", "m2"), { status: "head" });
  store.completePending("conversation", "m2");
  assert.deepEqual(store.pendingSnapshot().conversations, {});
});

test("a redelivered message already in order is not queued twice", () => {
  const store = new StateStore(tempStateFile());
  assert.equal(store.admitPending("conversation", "m1").status, "head");
  assert.equal(store.admitPending("conversation", "m2").status, "waiting");
  assert.equal(store.admitPending("conversation", "m2").status, "waiting");
  assert.equal(store.admitPending("conversation", "m1").status, "head");
  assert.equal(store.pendingSnapshot().conversations.conversation?.length, 2);
});

test("conversations have independent delivery orders", () => {
  const store = new StateStore(tempStateFile());
  assert.equal(store.admitPending("a", "m1").status, "head");
  assert.equal(store.admitPending("b", "m2").status, "head");
  assert.equal(store.admitPending("a", "m3").status, "waiting");
});

test("pending order survives a restart in the existing state file", () => {
  const file = tempStateFile();
  const first = new StateStore(file);
  assert.equal(first.admitPending("conversation", "m1", { display: "Space" }).status, "head");
  assert.equal(first.admitPending("conversation", "m2").status, "waiting");

  const second = new StateStore(file);
  assert.deepEqual(
    second.pendingSnapshot().conversations.conversation?.map((entry) => [entry.messageName, entry.display]),
    [["m1", "Space"], ["m2", undefined]],
  );
  assert.equal(second.admitPending("conversation", "m2").status, "waiting");
  second.completePending("conversation", "m1");
  assert.equal(second.admitPending("conversation", "m2").status, "head");
});

test("an expired head moves to purgatory and stops blocking the next message", () => {
  let now = 10_000;
  const store = new StateStore(tempStateFile(), { now: () => now });
  assert.equal(store.admitPending("conversation", "m1").status, "head");
  now += PURGATORY_AFTER_MS - 1_000;
  assert.equal(store.admitPending("conversation", "m2").status, "waiting");

  now += 2_000;
  assert.equal(store.admitPending("conversation", "m2").status, "head");
  const snapshot = store.pendingSnapshot();
  assert.equal(snapshot.conversations.conversation?.length, 1);
  assert.equal(snapshot.purgatory.length, 1);
  assert.equal(snapshot.purgatory[0]?.messageName, "m1");
});

test("redelivering an expired message parks it without blocking again", () => {
  const file = tempStateFile();
  let now = 10_000;
  const store = new StateStore(file, { now: () => now });
  assert.equal(store.admitPending("conversation", "m1").status, "head");
  now += PURGATORY_AFTER_MS + 1;

  assert.deepEqual(store.admitPending("conversation", "m1", { display: "Space" }), {
    status: "purgatory",
  });
  assert.deepEqual(store.admitPending("conversation", "m1"), { status: "purgatory" });

  const reloaded = new StateStore(file, { now: () => now });
  const snapshot = reloaded.pendingSnapshot();
  assert.equal(snapshot.purgatory.length, 1);
  assert.equal(snapshot.purgatory[0]?.display, "Space");
});

test("loading releases an order whose head expired while the bridge was down", () => {
  const file = tempStateFile();
  let now = 10_000;
  const first = new StateStore(file, { now: () => now });
  first.admitPending("conversation", "m1");
  now += PURGATORY_AFTER_MS - 1_000;
  first.admitPending("conversation", "m2");

  now += 2_000;
  const second = new StateStore(file, { now: () => now });
  assert.equal(second.pendingSnapshot().conversations.conversation?.[0]?.messageName, "m2");
  assert.equal(second.pendingSnapshot().purgatory[0]?.messageName, "m1");
});
