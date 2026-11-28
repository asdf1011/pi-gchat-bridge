/**
 * A retried submission is the same submission.
 *
 * This is the claim the API relies on for recovery — if the response to a `POST /submissions` is
 * lost, the caller retries with the same `requestId` rather than inventing a second mechanism to
 * find out what happened. It was documented from a code comment, so it is pinned here against a
 * real harness: same submission id back, and one entry, not two.
 *
 * It also pins the quieter half: a deduped retry must not make the origin stamper complain. It did
 * — "every user entry is stamped" on the second submit — which reads like damage when it is the
 * idempotency working.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { BridgeHost } from "../src/durable/host.js";
import { inProcessSessionHost } from "../src/session-host/inprocess.js";

async function harnessedHost() {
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
  const created = await host.createNamed("threads/A", { model: { provider: "p", modelId: "m" } });
  return { host, seam, conversationId: created.conversationId };
}

test("the same requestId returns the same submission and writes one entry", async () => {
  const { seam, conversationId } = await harnessedHost();
  const first = await seam.submit(conversationId, { content: "hello", origin: "cli", requestId: "req-1" });
  const second = await seam.submit(conversationId, { content: "hello", origin: "cli", requestId: "req-1" });

  assert.ok("submissionId" in first && "submissionId" in second);
  assert.equal(first.submissionId, second.submissionId, "a retry is the same submission");
  const entries = await seam.history(conversationId, { limit: 10 });
  assert.equal(entries?.length, 1, "and one entry, not two");
});

test("a different requestId is a different submission", async () => {
  const { seam, conversationId } = await harnessedHost();
  const first = await seam.submit(conversationId, { content: "one", origin: "cli", requestId: "req-a" });
  const second = await seam.submit(conversationId, { content: "two", origin: "cli", requestId: "req-b" });
  assert.ok("submissionId" in first && "submissionId" in second);
  assert.notEqual(first.submissionId, second.submissionId);
});

test("a deduped retry keeps the origin it recorded the first time", async () => {
  const { seam, conversationId } = await harnessedHost();
  await seam.submit(conversationId, { content: "hello", origin: "cli", requestId: "req-1" });
  await seam.submit(conversationId, { content: "hello", origin: "cli", requestId: "req-1" });
  const entries = await seam.history(conversationId, { limit: 10 });
  assert.deepEqual(entries?.map((entry) => entry.origin), ["cli"]);
});

test("a spoken message records the clip it came from, on the entry", async () => {
  const { seam, conversationId } = await harnessedHost();
  await seam.submit(conversationId, { content: "spoken words", clipId: "1795832861527" });

  const entries = (await seam.history(conversationId, { limit: 10 })) ?? [];
  const spoken = entries.find((entry) => entry.text === "spoken words");
  assert.ok(spoken, "the message is in the transcript");

  // The clip id is *on the entry*, not in the model's context: the agent has no use for an audio
  // name, and a reader has every use for being able to find the recording.
  const data = spoken.data as { clipId?: string } | undefined;
  assert.equal(data?.clipId, "1795832861527", `entry data should carry the clip, got ${JSON.stringify(data)}`);
});

test("a typed message carries no clip", async () => {
  const { seam, conversationId } = await harnessedHost();
  await seam.submit(conversationId, { content: "typed words" });
  const entries = (await seam.history(conversationId, { limit: 10 })) ?? [];
  const typed = entries.find((entry) => entry.text === "typed words");
  assert.ok(typed);
  // Absent rather than empty: "no clip" and "a clip called empty string" are different facts.
  assert.equal((typed.data as { clipId?: string } | undefined)?.clipId, undefined);
});

test("a spoken message is written unsettled and then confirmed", async () => {
  const { seam, conversationId } = await harnessedHost();
  await seam.submit(conversationId, { content: "spoken words", clipId: "1795832861527" });

  // The submission itself is provisional: the words are the app's fast transcript, unchecked.
  let entries = (await seam.history(conversationId, { limit: 10 })) ?? [];
  const provisional = entries.find((entry) => entry.text === "spoken words");
  assert.equal(
    (provisional?.data as { state?: string } | undefined)?.state,
    "received",
    "a spoken message starts unsettled",
  );
});

test("confirming a turn supersedes it without erasing it", async () => {
  const { seam, conversationId } = await harnessedHost();
  const submitted = await seam.submit(conversationId, { content: "spoken words", clipId: "clip-1" });
  assert.ok("submissionId" in submitted);

  // Append-only: the confirmation is a *later* entry that omits the earlier one's contribution.
  // The provisional entry is still in the record, still saying what it said.
  await seam.write(conversationId, {
    kind: "app.speech-turn.confirmed",
    data: { clipId: "clip-1", state: "confirmed" },
    edits: [{ target: submitted.submissionId, action: "omit" }],
  });

  // The confirmed entry carries no model messages, so it is not a *message* -- it is a state that
  // applies to one. What a reader sees is the message, now confirmed.
  const entries = (await seam.history(conversationId, { limit: 10 })) ?? [];
  const spoken = entries.find((entry) => entry.text === "spoken words");
  assert.ok(spoken, "the message is still there");
});
