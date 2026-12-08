/**
 * The reading primitive every surface shares.
 *
 * Two rules carry the weight, and both are about the unit a surface deals in: one *entry* becomes
 * one message (even when the transcript holds several messages for it), and a cursor the pages
 * cannot reach is reported as such rather than silently skipped — which is what lets a caller
 * decide to adopt instead of replaying.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { entriesAfter, entriesBefore, type MessageLike } from "../src/durable/entries.js";

function historyOf(messages: MessageLike[]) {
  const reads: { limit: number; offset: number }[] = [];
  return {
    reads,
    history: async (_id: number, limit: number, offset: number) => {
      reads.push({ limit, offset });
      const end = Math.max(0, messages.length - offset);
      return messages.slice(Math.max(0, end - limit), end);
    },
  };
}

const entry = (entryId: number, messages: MessageLike[]) =>
  messages.map((message) => ({ ...message, entryId }));

test("entries come back in order, one per entry id", async () => {
  const messages = [
    ...entry(3, [{ role: "user" as const, text: "a question", origin: "gchat" }]),
    ...entry(4, [
      { role: "assistant" as const, text: "checking" },
      { role: "assistant" as const, text: "the answer", origin: "gchat" },
    ]),
  ];
  const window = await entriesAfter(historyOf(messages), 1, 2);
  assert.deepEqual(
    window.entries.map((row) => [row.entryId, row.role, row.text]),
    [
      [3, "user", "a question"],
      [4, "assistant", "the answer"],
    ],
    "the last message of an entry is the one a surface renders",
  );
  assert.equal(window.newest, 4);
  assert.equal(window.reachedCursor, true);
});

test("nothing after the cursor reads one page and stops", async () => {
  const messages = [...entry(1, [{ role: "user" as const, text: "old", origin: "gchat" }])];
  const fake = historyOf(messages);
  const window = await entriesAfter(fake, 1, 1, { pageSize: 10 });
  assert.deepEqual(window.entries, []);
  assert.equal(window.reachedCursor, true, "the cursor was seen, so there is nothing to replay");
  assert.equal(fake.reads.length, 1, "one page, because the cursor was in it");
});

test("a cursor beyond the page budget is reported, not silently skipped", async () => {
  // This is the signal a caller uses to adopt instead of painting a week of missed answers.
  const messages: MessageLike[] = [];
  for (let id = 2; id <= 40; id += 1) messages.push(...entry(id, [{ role: "assistant" as const, text: `e${id}` }]));
  const window = await entriesAfter(historyOf(messages), 1, 1, { pageSize: 5, maxPages: 2 });
  assert.equal(window.reachedCursor, false, "the pages ran out before the cursor");
  assert.equal(window.newest, 40, "and the newest entry is still known, for adoption");
});

test("an empty conversation is a real answer, not an error", async () => {
  const window = await entriesAfter(historyOf([]), 1, 0);
  assert.deepEqual(window.entries, []);
  assert.equal(window.newest, 0);
  assert.equal(window.reachedCursor, true);
});

test("an unreadable conversation is reported as such", async () => {
  // `undefined` from the host means "no such conversation", which a caller must be able to tell
  // apart from "nothing new".
  const window = await entriesAfter({ history: async () => undefined }, 9, 0);
  assert.deepEqual(window.entries, []);
  assert.equal(window.newest, 0);
});

test("a short page is the end of the transcript, not a possible gap", async () => {
  // Paging counts back from the newest, so a page shorter than asked for means the beginning was
  // reached. Missing this made a three-entry conversation look like it might have more history,
  // and the /v1/events stream reported a resync for a gap that did not exist.
  const messages = [
    ...entry(1, [{ role: "user" as const, text: "only entry", origin: "gchat" }]),
  ];
  const window = await entriesAfter(historyOf(messages), 1, 0, { pageSize: 200 });
  assert.equal(window.reachedCursor, true);
  assert.deepEqual(window.entries.map((row) => row.entryId), [1]);
});

// --- reading backwards -------------------------------------------------------
//
// The bug these exist for: a sent image did not appear in the web UI's history. Every message is
// its own entry, so a 50-message window is a handful of turns and ran past the walk budget; the
// conversation's *oldest* entry then came back holding only messages beyond the window, the trim
// dropped them, and the caller was told "atStart" because the id had been seen. The pane drew
// "Start of conversation" above a turn it had skipped.

test("a window that skipped its oldest row is not the start of the conversation", async () => {
  // Ten entries, two messages each, and a walk that may read one page of two messages. The oldest
  // entry's second message is outside the budget; its first is in it.
  const messages: MessageLike[] = [];
  for (let id = 1; id <= 10; id += 1) {
    messages.push(...entry(id, [
      { role: "user" as const, text: `e${id}a` },
      { role: "user" as const, text: `e${id}b` },
    ]));
  }
  const prefix = await entriesBefore(historyOf(messages), 1, 0, { pageSize: 2, maxPages: 1 });
  assert.deepEqual(
    prefix.entries.map((row) => [row.entryId, row.text]),
    [[10, "e10b"]],
    "the newest entry, at the message the window reaches",
  );
  assert.equal(prefix.atStart, false, "entry 10's first message is still missing, so this is not the start");
  assert.equal(prefix.reachedStart, false, "and the walk did not reach the beginning either");
});

test("a walk that reached the beginning still reports a window that skips a row", async () => {
  // The case that actually shipped: the read gets back to the oldest entry, and yet the window
  // cannot hold all of it. `atStart` must be false — a message above this window is on screen
  // nowhere — while `reachedStart` is true, because asking again would fetch nothing new.
  //
  // Five entries, a budget of three: pages are (3,4,5) and (1,2). The walk reaches the first entry
  // and holds all five — the last page being short is what ended it — but only three fit, and taking
  // the newest three leaves entries 1 and 2 *above* the window with nothing on screen to show for
  // them. This is the state the web UI was being told was the start of the conversation.
  const messages: MessageLike[] = [1, 2, 3, 4, 5].map((id) =>
    entry(id, [{ role: "user" as const, text: `e${id}`, origin: "webui" }]),
  ).flat();
  const prefix = await entriesBefore(historyOf(messages), 1, 0, { pageSize: 3, maxPages: 10 });
  assert.deepEqual(prefix.entries.map((row) => row.entryId), [3, 4, 5], "the three nearest the end");
  assert.equal(prefix.atStart, false, "entries 1 and 2 are above this window, so this is not the start");
  assert.equal(prefix.reachedStart, true, "even though the read did get back to the first entry");
});

test("a window that holds everything says so on both flags", async () => {
  const messages: MessageLike[] = [
    ...entry(1, [{ role: "user" as const, text: "one", origin: "webui" }]),
    ...entry(2, [{ role: "assistant" as const, text: "two", origin: "webui" }]),
  ];
  const prefix = await entriesBefore(historyOf(messages), 1, 0, { pageSize: 50 });
  assert.deepEqual(prefix.entries.map((row) => row.entryId), [1, 2]);
  assert.equal(prefix.atStart, true);
  assert.equal(prefix.reachedStart, true);
});

test("before an anchor, the same two questions are answered about the window above it", async () => {
  const messages: MessageLike[] = [];
  for (let id = 1; id <= 6; id += 1) {
    messages.push(...entry(id, [{ role: "user" as const, text: `e${id}` }]));
  }
  const window = await entriesBefore(historyOf(messages), 1, 5, { pageSize: 10 });
  assert.deepEqual(window.entries.map((row) => row.entryId), [1, 2, 3, 4], "everything before the anchor");
  assert.equal(window.atStart, true);
  assert.equal(window.reachedStart, true);

  // Anchored at 4 with room for two: the walk steps over the page holding only ids 5 and 6 (they are
  // at or after the anchor, so they are not what was asked for), collects 3, 4, 1 and 2, and keeps
  // the newest two of those. Entry 1 is older than the window, so `atStart` is false while
  // `reachedStart` is true — the very pair of answers that keeps a paging surface moving.
  const short = await entriesBefore(historyOf(messages), 1, 4, { pageSize: 2 });
  assert.deepEqual(short.entries.map((row) => row.entryId), [2, 3]);
  assert.equal(short.atStart, false, "entry 1 is older than this window, so a row above it is missing");
  assert.equal(short.reachedStart, true, "even though the walk did reach the beginning");
});

// --- pictures ------------------------------------------------------------------
//
// A message that is only a picture. Host history attaches `images` to it, but `EntryRef` did not
// carry the field, so every walk dropped it and the web UI drew an empty bubble for a message that
// was a photograph. That is the "my pasted image did not appear" report, and it is not about paging
// at all.

test("an image-only message keeps its images through a forward walk", async () => {
  const messages: MessageLike[] = entry(1, [
    { role: "user" as const, text: "", origin: "webui", images: [{ mimeType: "image/png" }] },
  ]);
  const window = await entriesAfter(historyOf(messages), 1, 0);
  assert.equal(window.entries.length, 1, "a message with no text is still a message");
  assert.deepEqual(window.entries[0]?.images, [{ mimeType: "image/png" }]);
  assert.equal(window.entries[0]?.text, "");
});

test("an image-only message keeps its images through a backward walk", async () => {
  const messages: MessageLike[] = entry(7, [
    { role: "user" as const, text: "", origin: "webui", images: [{ mimeType: "image/png" }] },
  ]);
  const prefix = await entriesBefore(historyOf(messages), 1, 0);
  assert.equal(prefix.entries.length, 1);
  assert.deepEqual(prefix.entries[0]?.images, [{ mimeType: "image/png" }]);
  assert.equal(prefix.atStart, true, "and it is the whole conversation");
});

test("text and pictures on one message both survive", async () => {
  const messages: MessageLike[] = entry(3, [
    {
      role: "user" as const,
      text: "look at this",
      origin: "webui",
      images: [{ mimeType: "image/png" }, { mimeType: "image/jpeg" }],
    },
  ]);
  const prefix = await entriesBefore(historyOf(messages), 1, 0);
  assert.equal(prefix.entries[0]?.text, "look at this");
  assert.deepEqual(prefix.entries[0]?.images, [{ mimeType: "image/png" }, { mimeType: "image/jpeg" }]);
});

test("a message with no pictures has no images field at all", async () => {
  const messages: MessageLike[] = entry(1, [{ role: "user" as const, text: "just words" }]);
  const prefix = await entriesBefore(historyOf(messages), 1, 0);
  assert.equal("images" in (prefix.entries[0] ?? {}), false, "absent, not an empty array");
});
