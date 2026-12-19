/**
 * The handler's half of delivery: leave a failed message unacked (throw), defer a
 * later message behind it, and release the order only once the host accepts.
 *
 * Pub/Sub's redelivery itself is upstream; these pin the adapter's contract with
 * the receiver and the per-conversation order.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { chatHandler } from "../src/chat/handler.js";
import { StateStore } from "../src/state.js";
import type { DurableRouter, IncomingChatMessage } from "../src/chat/router.js";
import type { SessionHost } from "../src/session-host/api.js";
import type { SecretStore } from "../src/secret-store.js";
import type { Config } from "../src/config.js";
import type { IncomingMessage } from "../src/types.js";

function incoming(name: string, text = "hello", space = "spaces/S"): IncomingMessage {
  return {
    eventType: "MESSAGE",
    space: { name: space, displayName: "Space" },
    message: {
      name: `${space}/messages/${name}`,
      text,
      senderName: "users/u",
      senderType: "HUMAN",
    },
  };
}

function tempStateFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "chat-delivery-")), "state.json");
}

function setup(options: { fail?: () => boolean; state?: StateStore } = {}) {
  const delivered: IncomingChatMessage[] = [];
  const router = {
    deliver: async (message: IncomingChatMessage) => {
      delivered.push(message);
      if (options.fail?.() ?? false) throw new Error("session host unreachable");
      return { conversationId: 1, submissionId: delivered.length };
    },
  } as unknown as DurableRouter;
  const client = {
    fetchMessageAttachments: async () => [],
    sendMessage: async () => ({}),
  };
  const seam = {
    awaitSubmission: async () => ({ status: "done", text: "ok" }),
  } as unknown as SessionHost;
  const config = {
    secretUsers: [],
    allowedUsers: [],
    topicSummary: false,
  } as unknown as Config;
  const handler = chatHandler({
    seam,
    config,
    client: client as never,
    router,
    state: options.state ?? new StateStore(tempStateFile()),
    secrets: {} as SecretStore,
  });
  return { handler, delivered };
}

test("a delivery failure throws so Pub/Sub keeps the message, and the retry succeeds", async () => {
  let fail = true;
  const { handler, delivered } = setup({ fail: () => fail });
  const msg = incoming("m1");

  await assert.rejects(handler(msg), /session host unreachable/);
  assert.equal(delivered.length, 1);

  fail = false;
  assert.equal(await handler(msg), "ok");
  assert.equal(delivered.length, 2);
  assert.equal(delivered[0]!.messageName, delivered[1]!.messageName, "the retry uses the same id");
});

test("a later message on the same conversation is deferred while the head is pending", async () => {
  let fail = true;
  const { handler, delivered } = setup({ fail: () => fail });
  const first = incoming("m1", "first");
  const second = incoming("m2", "second");

  await assert.rejects(handler(first), /session host unreachable/);
  assert.equal(await handler(second), "deferred");
  assert.equal(delivered.length, 1, "the later message is not submitted out of order");

  fail = false;
  assert.equal(await handler(first), "ok");
  assert.equal(await handler(second), "ok");
  assert.deepEqual(delivered.map((message) => message.messageName), [
    "spaces/S/messages/m1",
    "spaces/S/messages/m1",
    "spaces/S/messages/m2",
  ]);
});

test("a message still undelivered after the purgatory window is parked instead of retried", async () => {
  let now = 1_000;
  const state = new StateStore(tempStateFile(), { now: () => now, maxAgeMs: 1_000 });
  let fail = true;
  const { handler, delivered } = setup({ fail: () => fail, state });
  const msg = incoming("m1", "too late");

  await assert.rejects(handler(msg), /session host unreachable/);
  fail = false;
  now += 1_001;
  assert.equal(await handler(msg), "ok");

  assert.equal(delivered.length, 1, "an expired message is not submitted again");
  const snapshot = state.pendingSnapshot();
  assert.equal(snapshot.conversations["spaces/S"], undefined);
  assert.equal(snapshot.purgatory[0]?.messageName, "spaces/S/messages/m1");
});
