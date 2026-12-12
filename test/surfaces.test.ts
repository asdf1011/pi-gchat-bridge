/**
 * Which surface a conversation belongs to, from its key.
 *
 * The listing's filter is built on this, so the cases that matter are the ones a key actually
 * takes on this deployment — and the two that are easy to get subtly wrong: `web:search:` is
 * still a browser conversation (the tag is appended after the prefix, not the other way round),
 * and a key nothing recognises must get a category of its own rather than be folded into
 * somebody else's. A filter that quietly merges two surfaces is worse than one with an extra
 * row in the menu.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { BridgeHost, surfaceOfKey } from "../src/durable/host.js";

test("the keys this deployment issues map to the surface that speaks them", () => {
  // A browser conversation, plain and from the search box: `web:search:<uuid>` was chosen over a
  // fourth origin name precisely so a search still looks like the browser's to a reader.
  assert.equal(surfaceOfKey("web:b11f0b7e-55a8-4198-839c-41d7c845c534"), "webui");
  assert.equal(surfaceOfKey("web:search:b11f0b7e-55a8-4198-839c-41d7c845c534"), "webui");

  // A Google Chat thread, which is what the Chat adapter binds threads as.
  assert.equal(surfaceOfKey("spaces/sPA7FKAAAAE/threads/0puHYSsp2Hw"), "gchat");
  assert.equal(surfaceOfKey("spaces/sPA7FKAAAAE/chat-api-release-notes-2026-08-15"), "gchat");

  // A change review, opened and submitted by `bridge-cli` — a program, which is the whole
  // reason it is not in the default view.
  assert.equal(surfaceOfKey("review/bridge/b69735c"), "review");
  assert.equal(surfaceOfKey("code-review/preview"), "review");
  assert.equal(surfaceOfKey("cli:worker"), "cli");

  // The notifier's address-collection threads. Nobody started these either.
  assert.equal(surfaceOfKey("validation:spaces/sPA7FKAAAAE/robinhood-gold-card-1a1f5faec63005d0"), "validation");
});

test("an unknown adapter gets its own category, never somebody else's", () => {
  // An adapter this file has never heard of is still one surface, and calling it `webui` would
  // put its conversations in a person's default view.
  // Hypothetical explicit schemes are preserved for adapters that choose them.
  assert.equal(surfaceOfKey("cron:daily-digest"), "cron");
  assert.equal(surfaceOfKey("telegram:12345"), "telegram");

  // Nothing scheme-like at all: a bucket for it, not an exception. The listing has to answer for
  // every key in the bindings document, including one a future adapter invents.
  assert.equal(surfaceOfKey("loose-key"), "cli");
  assert.equal(surfaceOfKey("cron-email-summary"), "cli");
  assert.equal(surfaceOfKey(""), "cli");
});

test("host filters before slicing, and returns global origins plus filtered totals", async () => {
  const host = Object.create(BridgeHost.prototype) as BridgeHost;
  let reads = 0;
  const byChatKey = Object.fromEntries(Array.from({ length: 76 }, (_, i) => {
    const key = i % 2 ? `review/repo/${i}` : `web:${i}`;
    return [key, { conversationId: i + 1, model: "p/m", createdAt: i, updatedAt: i + 100 }];
  }));
  host.bindings = async () => { reads++; return { byChatKey }; };
  const page = await host.recentConversationPage({ limit: 30, offset: 0, surfaces: ["webui"] });
  assert.equal(reads, 1, "metadata and page come from the same bindings snapshot");
  assert.equal(page.items.length, 30);
  assert.equal(page.total, 38);
  assert.equal(page.offset, 0);
  assert.deepEqual(page.surfaces, ["review", "webui"]);
  assert.ok(page.items.every(row => row.surface === "webui"));
  assert.equal(page.items[0]!.chatKey, "web:74");
  const older = await host.recentConversationPage({ limit: 30, offset: 30, surfaces: ["webui"] });
  assert.equal(older.items.length, 8);
  assert.equal(older.total, 38);
  assert.equal(older.offset, 30);
  assert.equal(older.items[7]!.chatKey, "web:0");
  const stale = await host.recentConversationPage({ limit: 30, offset: 9999, surfaces: ["webui"] });
  assert.deepEqual(stale, older, "stale pages clamp to the last page, not an overlapping tail");
  for (const surfaces of [[], ["missing"]]) {
    const empty = await host.recentConversationPage({ limit: 30, offset: 30, surfaces });
    assert.deepEqual(empty.items, []);
    assert.equal(empty.total, 0);
    assert.equal(empty.offset, 0);
    assert.deepEqual(empty.surfaces, ["review", "webui"]);
  }
  assert.equal((await host.recentConversationPage({ limit: 100, offset: 0 })).total, 76);
  // The pre-existing array listing retains its out-of-range semantics.
  assert.deepEqual(await host.recentConversations({ offset: 9999 }), []);
});
