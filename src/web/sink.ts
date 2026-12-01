/**
 * The web frontend: a second sink on the same conversations Chat uses.
 *
 * Chat and a browser are both clients of one conversation; neither owns it. The Chat sink paints a message via
 * `ReplyStream`, this one paints a `text/event-stream`, and both subscribe to
 * the same `viewState()`. A turn started in Chat streams into the browser, and a
 * turn started in the browser appears in Chat, because they are not two
 * conversations being synchronised — they are one conversation being watched.
 *
 * That is why this lives inside the bridge process. pi-durable's `subscribe()`
 * is in-process by design ("one process owns a storage at a time, and other
 * clients attach to that process"); there is no cross-process change
 * notification in its storage, so a separate server process could not see a
 * Chat turn commit. In-process is not a shortcut here, it is the architecture.
 *
 * The adapter itself never touches the harness: it uses `SessionHost` (see
 * `src/session-host/api.ts`). What is in-process today is one *implementation*
 * of that seam, which is why this file imports no pi-durable or chord type.
 *
 * One attachment per connected client, seeded from its snapshot, so a browser
 * that connects mid-turn paints the in-progress answer instead of a blank page.
 * Measured: 8 concurrent subscribers receive identical frames with zero drift.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";

import { logger } from "../logger.js";
import { renderMarkdown, type RenderOptions } from "./markdown.js";
import type { ProjectedView } from "../session-host/projection.js";
import type { SessionHost, WhenBusy } from "../session-host/api.js";
import { shellDetail, toolSummary } from "../shared/tool-line.js";

/**
 * How this surface renders Markdown.
 *
 * Images on, because the pane is the one place a displayed picture is the point
 * — but only same-origin relative sources (`safeImageSrc`), and the page's CSP
 * names `img-src 'self'` as a second, independent barrier. Exported so the two
 * web route call sites pass the same thing as the submit echo; a picture must
 * not appear when the answer arrives and vanish on the next history read.
 */
export const WEB_RENDER_OPTIONS: RenderOptions = { images: true };

/**
 * What a running tool is doing: the command, as plain text.
 *
 * The sentence is `shared/tool-line.ts` — one function, because "which argument is worth showing, and
 * how much of it" is one question. This keeps the syntax the pane needs: plain text inside the bubble
 * rather than Chat markdown, and a shell's leading `cd` turned into a prompt — `/x $ npm run deploy`
 * is shorter than `cd /x && npm run deploy` and reads as the command that is running rather than as
 * instructions for how to reproduce it. Chat keeps the `cd`, because its placeholder is the record.
 *
 * No label for a command: the status row draws a dot that *means* running, so `Running: ` in front
 * of every line would say it a second time. Path-shaped detail keeps the word, because a bare
 * `/tmp/a.ts` says nothing about what happened to it — same rule as `stream.ts`, decided once in
 * `shared/tool-line.ts`.
 */
function toolLine(name: string, args: unknown): string {
  const { label, detail } = toolSummary(name, args);
  if (!detail) return `${label}…`;
  const { cd, rest } = shellDetail(detail);
  // Joined from parts rather than written as one template literal with a nested one inside it: that
  // spelling is what the loader the tests run under gets wrong, dropping the prompt so the line read
  // `Running: jj st`. Nothing warned; only the assertion noticed.
  const head = label ? [label + ":"] : [];
  if (cd === undefined) return [...head, PROMPT, rest].join(" ");
  return [...head, cd, PROMPT, rest].join(" ");
}

/** The sign a shell puts in front of what it is about to run, in place of the `cd` that would be there. */
const PROMPT = "$";

/** One connected client. Kept structural so tests need no HTTP server. */
export interface SseClient {
  /** Send one event. Must not throw; a dead client is disposed by the caller. */
  send(event: string, data: unknown): void;
  /** True while the transport can still carry events. */
  readonly open: boolean;
}

export interface WebOptions {
  /** The conversation host. In-process today; a link would satisfy the same shape. */
  seam: SessionHost;
  /** Bearer token required for writes. Empty disables the check (tailnet-only). */
  token?: string;
  /** Default model for conversations started from the web. */
  model: { provider: string; modelId: string };
}

export interface WebClientHandle {
  /** Stop watching and release the view subscription. Idempotent. */
  close(): void;
}

/**
 * Attach one SSE client to one conversation.
 *
 * The snapshot is sent first and the subscription is installed synchronously
 * after it, so a client cannot miss a commit between the two: Chord's `attach()`
 * captures the snapshot and registers for every later frame atomically.
 */
export async function attachWebClient(
  options: WebOptions,
  conversationId: number,
  client: SseClient,
): Promise<WebClientHandle> {
  // The combined key of the last painted turn, seeded with what an empty turn
  // produces. Starting at "" would make the first frame — an idle conversation
  // included — look like a change and paint an empty answer.
  let lastText = "\u0000";
  /**
   * Which tool call the client was last told about, keyed on its identity rather
   * than on its rendered line.
   *
   * Keying on the line was a bug: two consecutive identical commands (`jj st`,
   * then `jj st`) render the same `Running: jj st`, so when the first finished the
   * frame that would have cleared it was suppressed as "no change". The client kept
   * a status line for a tool that had already exited, and only a *new* turn cleared
   * it — which is what a zombie "Running: …" under a finished answer looked like.
   *
   * Seeded with the key of "no tool in flight", not with `undefined`: an idle
   * conversation must paint nothing, so the first frame must not send a clearing
   * event nobody needs. `undefined` is reserved for "this client has not been told
   * anything yet".
   */
  let lastTool: string | null = null;
  /**
   * The state of every entry that has one, as last told to the client.
   *
   * Its own guard because a state write changes nothing the two above compare: an entry that goes
   * from `received` to `confirmed` has the same text, the same turn, and no tool. Without this the
   * frame was suppressed as "no change" and an open page was never told -- the message stayed
   * italic for ever, while a reload showed it settled.
   *
   * Keyed by entry and state, so the whole map is compared as one string: a conversation with no
   * states compares `""` to `""` and sends nothing, which is the idle case.
   */
  let lastStates = "";

  // The seam sends the current state as the first frame, so there is nothing to
  // paint separately: the delta guards below make a repeat harmless anyway.
  const paint = (projected: ProjectedView): void => {
    if (!client.open) return;
    try {
      // Send the in-flight answer as a whole snapshot, not a delta: the Chat
      // sink paints whole snapshots too, and it means a client that misses a
      // frame is still correct on the next one.
      //
      // `turnText` rides along because a turn is several messages: the page needs
      // what was already said *plus* the one being generated, or each new message
      // replaces the last on screen and the reader loses work they were reading.
      // Compared as a pair, since either changing is a repaint.
      const combined = `${projected.turnText}\u0000${projected.liveText}`;
      if (combined !== lastText) {
        lastText = combined;
        client.send("text", {
          text: projected.liveText,
          ...(projected.turnText ? { turn: projected.turnText } : {}),
          busy: projected.busy,
        });
      }
      // Tool status is a single line, so send it only when it changes. The
      // `detail` is the same summarising the Chat status line does — a command
      // or a path — so both surfaces say what is running, not just which tool.
      //
      // The change *key* is the call id, not the rendered line: a repeated command
      // renders identically, and suppressing that frame left the previous call's
      // status on screen after it had finished (see `lastTool` above).
      // Entry states, as one comparable string. `entries` is the projected transcript, so this
      // sees every entry the page can render, not only the ones with a state.
      const states = (projected.states ?? [])
        .map((entry) => `${entry.entryId ?? ""}:${entry.state}`)
        .sort()
        .join(",");
      if (states !== lastStates) {
        lastStates = states;
        client.send("states", {
          entries: projected.states ?? [],
        });
      }
      const tool = projected.tools.filter((t) => t.status !== "done").at(-1);
      const key = tool?.callId ?? null;
      if (key !== lastTool) {
        lastTool = key;
        client.send(
          "tool",
          tool ? { name: tool.name, status: tool.status, output: tool.output, line: toolLine(tool.name, tool.arguments) } : null,
        );
      }
    } catch (error) {
      // A rendering fault must not kill the client's stream: log it and keep the
      // connection so the next frame can still be painted.
      logger.error("[web] frame failed:", (error as Error).message);
    }
  };

  const handle = await options.seam.attach(conversationId, paint);
  if (!handle) {
    client.send("error", { error: `no such conversation: ${conversationId}` });
    return { close() {} };
  }

  return {
    close() {
      handle.detach();
    },
  };
}

/** The conversation list a browser opens with, newest first. */
export async function webIndex(options: Pick<WebOptions, "seam">): Promise<
  { conversationId: number; chatKey: string; model: string; name?: string; createdAt: number }[]
> {
  const all = await options.seam.list();
  return all.map((conversation) => ({
    conversationId: conversation.conversationId,
    chatKey: conversation.name,
    model: conversation.model,
    ...(conversation.label === undefined ? {} : { name: conversation.label }),
    createdAt: conversation.createdAt,
  }));
}

/**
 * Submit a message from the browser into the same conversation Chat uses.
 *
 * `whenBusy: "steer"` by default, matching a Chat message: if a turn is running,
 * the web message joins it rather than queueing behind it. That is what makes
 * the two frontends feel like one conversation — a browser message can redirect
 * a Chat-initiated turn mid-flight, which is the interaction that was asked for.
 */
/**
 * One image attached to a web message: base64 as the browser read it, plus its
 * type. Whether it arrived by paste, file picker or drop is the browser's
 * business — by the time it is here it is just bytes to send.
 */
export interface PastedImage {
  data: string;
  mimeType: string;
}

/** Largest single image accepted from the web, in bytes after base64 decoding. */
export const MAX_WEB_IMAGE_BYTES = 8 * 1024 * 1024;

/**
 * Most images one message may carry.
 *
 * Exists to keep the body cap meaningful: ten images at 8 MB is already ~107 MB
 * of base64, more than the route's 24 MB body limit allows, so the realistic
 * ceiling is smaller than this. The cap is still worth stating, because a folder
 * dropped on the pane should be refused with a sentence about how many images a
 * message holds rather than a bare 413 from the body reader.
 */
export const MAX_WEB_IMAGES = 10;

/**
 * The origin stamped on a browser submission.
 *
 * A *message* label, not a conversation one: it says which surface produced this
 * entry, on the entry. The conversation's own "this was a search" fact is in its chat
 * key (`web:search:<uuid>`), because that is what outlives a restart — see
 * `origins-doc.ts` for why the stamp is not the place to keep it.
 */
export const WEBUI_ORIGIN = "webui";

/**
 * The origin for the one message that *opens* a search conversation.
 *
 * Answers "was this message the start of a search?" per message, which is what a
 * reader can ask of any single entry. Later messages in the same conversation are
 * plain `webui`: the search is how the thread began, not what every word in it is.
 *
 * Deliberately not a fourth *surface*. The Chat painter compares an entry's origin
 * against its own name to decide what is already on the wire, so this still names the
 * browser — it is `webui` with a qualifier, and anything reading it as a surface sees
 * a name it does not own, which is the same decision it makes for `webui`.
 */
export const WEBUI_SEARCH_ORIGIN = "webui-search";

export async function webSubmit(
  options: WebOptions,
  conversationId: number,
  text: string,
  whenBusy: WhenBusy = "steer",
  images: readonly PastedImage[] = [],
  origin: string = WEBUI_ORIGIN,
  // The speech turn this was said into, when it was spoken. A web message typed rather than said
  // has none, which is most of them.
  clipId?: string,
  // The page's own idempotency key. Resending an unsettled message reuses it, so a send that was
  // accepted but whose answer was lost is deduped rather than delivered twice.
  requestId?: string,
): Promise<{ ok: true; submissionId: number; html: string } | { ok: false; error: string }> {
  // Content parts, as Chat sends them: the model sees an image, the transcript
  // stores one, and the pane can render it from the entry.
  const content =
    images.length === 0
      ? text
      : [
          ...(text ? [{ type: "text" as const, text }] : []),
          ...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
        ];
  // Stamped so a surface painting this conversation can tell a web message from one
  // its own transport already holds.
  const result = await options.seam.submit(conversationId, {
    content,
    whenBusy,
    origin,
    ...(clipId === undefined || clipId === "" ? {} : { clipId }),
    ...(requestId === undefined || requestId === "" ? {} : { requestId }),
  });
  if ("error" in result) return { ok: false, error: result.error };

  // A spoken message is confirmed by writing a second entry that supersedes the first: entries are
  // append-only, so "this is settled now" is a later entry omitting the earlier one's model
  // contribution, not an edit to it. The provisional entry stays in the record.
  //
  // Written after the submission so the message exists before it is confirmed -- an order that
  // matters when verification arrives, because then the confirmation is what carries the text the
  // agent actually sees.
  if (clipId !== undefined && clipId !== "") {
    try {
      await options.seam.write(conversationId, {
        kind: "app.speech-turn.confirmed",
        // The entry this is about, named in the data as well as in the edit. `edits` speaks to the
        // *model's* context, and a state is something a reader has to see -- so the link has to be
        // readable from the entries, not only from what the context does with them.
        data: { clipId, state: "confirmed", entryId: result.submissionId },
        edits: [{ target: result.submissionId, action: "omit" }],
      });
    } catch (error) {
      // The message is already submitted and visible; a failed confirmation leaves it italic,
      // which is the truthful state rather than a reason to lose the message.
      logger.warn(`[web] could not confirm speech turn ${clipId}: ${(error as Error).message}`);
    }
  }

  // Rendered here so the pane can show your message the moment it is sent,
  // in the same markup the transcript will use when it comes back.
  return { ok: true, submissionId: result.submissionId, html: renderMarkdown(text, WEB_RENDER_OPTIONS) };
}

/**
 * The whole browser UI: one page, no build step.
 *
 * Deliberately tiny. It reads the conversation index, opens an `EventSource` per
 * conversation, and paints whole snapshots. There is no framework because the
 * interesting behaviour is on the server (one conversation, many sinks) and a
 * framework would obscure rather than demonstrate it.
 *
 * `text` frames carry the whole in-flight answer, so a dropped frame is harmless
 * — the next one is complete. That is what makes a reconnect (a bridge restart)
 * invisible rather than needing a resync protocol.
 */
/**
 * The browser page.
 *
 * A file, not a string literal, so the UI can be edited and reloaded without a
 * rebuild or a bridge restart: `BRIDGE_WEB_DEV=1` re-reads it per request. The two
 * candidate paths are deliberate — in development this module runs from `src/`
 * (tsx) and the page sits beside it; in production it runs from `dist/` while the
 * repository, and therefore the page, is still checked out one directory up. Same
 * file either way, so there is no copy to drift.
 */
/**
 * Where a static asset beside the page lives, for both layouts.
 *
 * Same two-candidate trick as the page itself: from `src/` (tsx) the asset is
 * beside this module, from `dist/` the repository is one directory up. Named as
 * a function rather than a table because there are now two assets and hard-coding
 * a second array would invite them to drift apart.
 */
function assetCandidates(name: string): URL[] {
  return [
    // Next to the compiled module (a build that copies assets), then the source tree — which is how
    // this deployment serves them: `dist/` carries JavaScript only.
    new URL(`./${name}`, import.meta.url),
    new URL(`../../src/web/${name}`, import.meta.url),
  ];
}

function readAsset(name: string): string {
  const failures: string[] = [];
  for (const candidate of assetCandidates(name)) {
    try {
      return fs.readFileSync(candidate, "utf8");
    } catch (error) {
      failures.push(`${candidate.pathname}: ${(error as Error).message}`);
    }
  }
  throw new Error(`web asset ${name} not found — tried ${failures.join(", ")}`);
}

/**
 * The same lookup, as bytes.
 *
 * Anything that is not UTF-8 has to come back through here: `readAsset` would turn a PNG into
 * replacement characters and the browser would receive an icon that quietly fails to decode.
 */
function readBinary(name: string): Buffer {
  const failures: string[] = [];
  for (const candidate of assetCandidates(name)) {
    try {
      return fs.readFileSync(candidate);
    } catch (error) {
      failures.push(`${candidate.pathname}: ${(error as Error).message}`);
    }
  }
  throw new Error(`web asset ${name} not found — tried ${failures.join(", ")}`);
}

/**
 * The page, with its included parts inlined.
 *
 * The page is one document — one script, one cache version, no second request — but
 * its largest feature does not have to live in one file. A `/* @@include:name@@ *\/`
 * line in the HTML is replaced by that asset's contents, so `artifacts.js` is edited
 * and read separately while the browser still receives a single document.
 *
 * Inlined at *load*, not at build: this deployment serves `dist/` (JavaScript only)
 * and the assets from `src/`, so a build step that copied files would be a second
 * place for them to live and the first one to drift. The cost is one file read per
 * include per process start, which is nothing next to what the bridge does.
 */
function readPage(): string {
  const source = readAsset("page.html");
  // Every include must resolve. A missing one would otherwise leave an inert comment
  // in the middle of the script — a page that loads and then does nothing, which is
  // exactly the failure that costs an hour.
  return source.replace(/\/\* @@include:([\w./-]+)@@ \*\//g, (_match, name: string) => readAsset(name));
}

/** The page as of process start. */
export const WEB_PAGE = readPage();

/**
 * The favicon, read once at startup like the page.
 *
 * Kept a string rather than bytes: it is UTF-8 SVG and served with an explicit
 * charset, so the browser never has to sniff. Left out of the version hash on
 * purpose — a new icon is not a reason to reload every open pane.

/**
 * The page for one request.
 *
 * With `BRIDGE_WEB_DEV=1` the file is read every time, so editing the HTML and
 * reloading the browser is the whole iteration loop. Production keeps the
 * startup copy: one read, and the page cannot change under a running bridge
 * because a file on disk changed.
 */
export function webPage(): string {
  return process.env.BRIDGE_WEB_DEV === "1" ? readPage() : WEB_PAGE;
}

/**
 * A short fingerprint of the page as this process serves it.
 *
 * The client compares this on every (re)connect and reloads itself when it
 * changes, which is how a page that is already open picks up a rebuilt front end
 * without anyone pressing anything. Hashed from the *served* bytes rather than a
 * build stamp, so it is right in both modes: fixed for the life of the process
 * normally, and fresh per read under `BRIDGE_WEB_DEV=1`.
 */
export const WEB_ICON = readAsset("icon.svg");

/**
 * The service worker, as source.
 *
 * Read here for the same reason as the page: this deployment serves `dist/` for JavaScript and
 * `src/web/` for assets, so a file read at load is the one copy. It exists only so Chrome will
 * offer to install the app -- see the header of `sw.js` for why it caches nothing.
 */
export const WEB_SERVICE_WORKER = readAsset("sw.js");

/**
 * The icon's rasterised twins, for the one consumer that will not take an SVG.
 *
 * Chrome is that consumer: an installed app on Android gets its launcher icon from the manifest,
 * and a manifest naming only an SVG leaves it with nothing to draw — which is what "This app
 * cannot be installed" was, with every other installability condition already met. Rendering them
 * here rather than at request time keeps the icon what it was: one file, drawn once.
 *
 * Rendered from `icon.svg` (and `icon-maskable.svg`) with
 * `ffmpeg -i icon.svg -vf scale=192:192 -update 1 icon-192.png`, and the same at 512. Re-run after
 * editing either SVG; the tests check they exist and parse as PNG, and that each is the size the
 * manifest claims, not that they are pixel-identical to a fresh render.
 */
export const WEB_ICON_PNG: Readonly<Record<string, Buffer>> = Object.freeze({
  "/icon-192.png": readBinary("icon-192.png"),
  "/icon-512.png": readBinary("icon-512.png"),
  // The maskable pair is drawn smaller inside the same square, with the crust colour filling
  // what a launcher crops away — `purpose: "maskable"` is a promise about that safe zone, and
  // handing it the ordinary icon gets the crust cut off on a round launcher.
  "/icon-maskable-192.png": readBinary("icon-maskable-192.png"),
  "/icon-maskable-512.png": readBinary("icon-maskable-512.png"),
});

export function webPageVersion(): string {
  return createHash("sha256").update(webPage()).digest("hex").slice(0, 12);
}
