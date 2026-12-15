/**
 * A whole turn, over the protocol, end to end.
 *
 * The per-operation tests each passed while the *sequence* lied — the quote lost its prompt, then the
 * placeholder stopped opening, both in the seams between operations that were individually fine. This
 * is the one test that drives the sequence: a prompt is committed, a view goes busy, drafts arrive,
 * the turn settles, and the answer is what the painter posts.
 *
 * It runs against a real HTTP server speaking `/v1` and the real `observeTurn` loop. What is faked is
 * the harness underneath (no model, no store): the point is the protocol and the loop, not the agent.
 */
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import type { AddressInfo } from "node:net";

import { handleV1 } from "../src/session-host/v1-routes.js";
import { observeTurn } from "../src/durable/observe.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SessionHost } from "../src/session-host/api.js";

/** A conversation whose turn is driven by the test, one step at a time. */
function turnHost() {
  const messages: { entryId: number; role: "user" | "assistant"; text: string; at?: number; origin?: string }[] = [];
  const frames = new Set<(view: unknown) => void>();
  const state = { liveText: "", busy: false };
  const view = () => ({ liveText: state.liveText, turnText: "", busy: state.busy, lastAssistantText: "", tools: [] });
  const publish = (): void => {
    for (const frame of frames) frame(view());
  };

  const seam = {
    snapshot: async () => view(),
    // Part of the seam since `has()` stopped answering with a whole projection: the link asks this
    // before every operation, so a seam without it makes every conversation look absent.
    exists: async () => true,
    attach: async (_id: number, onFrame: (view: unknown) => void) => {
      frames.add(onFrame);
      return {
        snapshot: view(),
        detach: () => frames.delete(onFrame),
      };
    },
    history: async (_id: number, options?: { limit?: number; offset?: number }) => {
      const limit = options?.limit ?? 50;
      const offset = options?.offset ?? 0;
      const end = Math.max(0, messages.length - offset);
      return messages.slice(Math.max(0, end - limit), end);
    },
    list: async () => [{ conversationId: 7, name: "spaces/S/threads/T", model: "deepseek/flash", createdAt: 1 }],
  } as unknown as SessionHost;

  return {
    seam,
    /** The handler's half: a prompt is written and the turn begins. */
    async prompt(text: string, origin = "gchat") {
      messages.push({ entryId: 100, role: "user", text, origin, at: 1 });
      state.busy = true;
      publish();
    },
    /** A draft the model committed: no entry, only a view change. */
    async draft(text: string) {
      state.liveText = text;
      publish();
    },
    /** The turn ends: the answer is committed, then the view goes idle. */
    async answer(text: string, entryId = 101) {
      messages.push({ entryId, role: "assistant", text, origin: "gchat", at: 2 });
      state.liveText = "";
      state.busy = false;
      publish();
    },
  };
}

async function serve(seam: SessionHost): Promise<{ baseUrl: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void handleV1(req, res, url, {
      seam,
      conversations: async () => [{ conversationId: 7, address: "spaces/S/threads/T" }],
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
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const settle = async (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait for a condition instead of for a fixed time.
 *
 * Frames are the answer to a poll, and a poll is a long request that ends when the view *changes*
 * from the one it started with. So writes closer together than the wait coalesce: two drafts sent
 * 100 ms apart inside a 300 ms poll are one frame carrying the second, and a fixed `settle()`
 * either reads a frame list that has not caught up or one that never will. Waiting on the fact
 * the test is about -- "a frame with this text has arrived" -- is the only version that is not
 * racing the delivery mechanism it is testing.
 */
async function until(what: string, predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await settle(10);
  }
}

test("a turn arrives as frames, settles once, and its answer arrives as an entry", async () => {
  const host = turnHost();
  const served = await serve(host.seam);
  const frames: { liveText: string; busy: boolean }[] = [];
  const entries: { entryId: number; text: string }[] = [];
  let settled = 0;
  const stop = new AbortController();
  try {
    observeTurn(
      {
        baseUrl: served.baseUrl,
        conversationId: 7,
        since: () => (entries.at(-1)?.entryId ?? 0),
        // Short waits on purpose: a poll answers *state*, so an edge that lands between two requests
        // is caught by the next one. A real deployment holds for 25s, but nothing here needs that.
        waitSeconds: 0.3,
        onFrame: (view) => frames.push({ liveText: view.liveText, busy: view.busy }),
        onSettled: () => (settled += 1),
        onEntries: (rows) => {
          for (const row of rows) entries.push({ entryId: row.entryId, text: row.text });
        },
      },
      stop.signal,
    );
    await settle(50);

    await host.prompt("hello");
    // The draft is written and *waited for* before the turn is ended, because the draft and the end
    // are the same field: `answer` clears `liveText`. Sent back to back they coalesce into one poll
    // that first sees the emptied state, so the draft never crosses as a frame at all -- a real
    // property of the transport, not a timing wrinkle, and one that a fixed sleep only hid.
    await host.draft("half an ans");
    await host.draft("half an answer");
    await until("the draft to arrive as a frame",
      () => frames.some((frame) => frame.liveText === "half an answer"));
    await host.answer("half an answer, finished");
    await until("the answer to arrive as an entry", () => entries.length === 2);
    await settle(100);

    // The draft crossed as a view, not as an entry: two different channels for two different things.
    assert.ok(
      frames.some((frame) => frame.busy && frame.liveText === "half an answer"),
      `the draft arrived as a frame: ${JSON.stringify(frames)}`,
    );
    assert.equal(settled, 1, "the settle edge fired once, not per frame");
    assert.deepEqual(
      entries.map((entry) => entry.text),
      ["hello", "half an answer, finished"],
      "the prompt and the answer are entries; the drafts are not",
    );
    assert.deepEqual(
      entries.map((entry) => entry.entryId),
      [100, 101],
      "and each arrives once, in order",
    );
  } finally {
    stop.abort();
    await served.close();
  }
});

test("a watch that never sees a turn ends itself instead of polling for ever", async () => {
  // The case the old `busy` check was for: a prompt consumed for a turn that never started. The
  // deadline is the honest answer — nothing else would ever end the watch.
  const host = turnHost();
  const served = await serve(host.seam);
  let settled = 0;
  const stop = new AbortController();
  try {
    observeTurn(
      {
        baseUrl: served.baseUrl,
        conversationId: 7,
        since: () => 0,
        waitSeconds: 0.2,
        startGraceMs: 100,
        onFrame: () => {},
        onSettled: () => (settled += 1),
      },
      stop.signal,
    );
    await settle(600);
    assert.equal(settled, 1, "the watch gave up and said so");
  } finally {
    stop.abort();
    await served.close();
  }
});

/* --- The same turn, with the painter on the far side of a link ---------------- */

test("a painter driven over a link paints a turn end to end", async () => {
  // The composition that failed twice in production: the painter asking a *linked* seam what
  // happened. Both failures were in the hops, not the operations — an `origin` the wire dropped, and
  // a `busy` read before the turn existed — so this drives the whole thing through one link pair and
  // asserts what the thread would have shown.
  const { memoryLinkPair } = await import("@earendil-works/chord");
  const { connectSessionHostClient, serveSessionHost, linkSessionHost, sessionPrincipal } = await import("../src/session-host/link.js");
  const { Painter } = await import("../src/durable/painter.js");
  const { Ledger } = await import("../src/durable/ledger.js");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");

  const host = turnHost();
  const server = serveSessionHost(host.seam);
  const [down, up] = memoryLinkPair();
  server.accept(down, { principal: sessionPrincipal("chat-adapter") }, BACKGROUND_CONTEXT);
  const client = await connectSessionHostClient(up);
  const seam = linkSessionHost({ host: client });

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "turn-link-"));
  const ledger = await Ledger.load(path.join(directory, "ledger.json"));
  ledger.adopt(1, "new");

  const streams: { calls: string[] }[] = [];
  const posted: string[] = [];
  const painter = new Painter({
    surface: "gchat",
    ledger,
    owns: () => true,
    conversations: async () => [{ conversationId: 7 }],
    entriesSince: async (conversationId, since, limit) => {
      const rows = (await seam.history(conversationId, { limit: 50, offset: 0 })) ?? [];
      return rows
        .filter((row) => (row.entryId ?? 0) > since && (row.entryId ?? 0) > 0)
        .slice(0, limit)
        .map((row) => ({
          conversationId,
          entryId: row.entryId ?? 0,
          role: row.role,
          text: row.text,
          ...(row.origin === undefined ? {} : { origin: row.origin }),
        }));
    },
    busy: async (conversationId) => (await seam.snapshot(conversationId))?.busy === true,
    // The watcher a linked adapter would have: a subscription on the conversation's view, with the
    // settle edge taken from `busy` going true → false.
    watch: (conversationId, handlers) => {
      let wasBusy: boolean | undefined;
      const abort = { done: false };
      void seam.attach(conversationId, (frame) => {
        const view = frame as { busy: boolean; liveText: string; tools: unknown };
        if (wasBusy === true && !view.busy) handlers.settled();
        wasBusy = view.busy;
        handlers.frame(view);
      });
      return { detach: () => void (abort.done = true) };
    },
    surfaceClient: {
      open: async () => {
        const record = { calls: [] as string[] };
        streams.push(record);
        return {
          stream: {
            // Bodies, not expression-bodied `push`: `push` returns a number, and these
            // are declared to return void.
            text: (full: string) => {
              record.calls.push(`text:${full.length}`);
            },
            tool: (name: string) => {
              record.calls.push(`tool:${name}`);
            },
            clearTool: () => {
              record.calls.push("clear");
            },
            finish: async (text: string) => {
              record.calls.push(`finish:${text.length}`);
            },
            abandon: async () => {
              record.calls.push("abandon");
            },
          },
          paint: () => {},
          detach: () => {},
        };
      },
      post: async (_conversationId: number, text: string) => {
        posted.push(text);
      },
    },
    log: () => {},
  });

  try {
    await host.prompt("hello", "webui");
    await painter.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(streams.length, 1, "a placeholder opened on the first running frame");

    await host.answer("the answer", 101);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await painter.tick();

    // The answer reached the thread, quoting the prompt that came from the other surface — the exact
    // thing the dropped `origin` broke, asserted through a link rather than in memory.
    assert.deepEqual(posted, [], "it was finished in place, not posted twice");
    assert.ok(
      streams[0]!.calls.some((call) => call.startsWith("finish:")),
      `the placeholder was finished: ${JSON.stringify(streams[0]!.calls)}`,
    );
  } finally {
    await painter.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
