/**
 * The browser front end's HTTP surface, in one place.
 *
 * Extracted so the same routes can be served from either side of the seam: the
 * bridge process today, and a separate adapter process once
 * web adapter process. The routes only ever touch `SessionHost`, so
 * moving them is a deployment change rather than a port.
 *
 * It handles `/` (redirect), `/web/` (the page), and the API routes the page calls. It
 * deliberately does **not** handle `/healthz` or `/notify`: those belong to the
 * session host, and an adapter process should never be able to answer a health
 * probe on its behalf.
 *
 * ## Why these routes are not `/v1`
 *
 * The page cannot call `/v1`. It is served by the adapter, on the adapter's own port, and
 * `/v1` is served by the session host on another — so a fetch to `/v1/...` would be a
 * cross-origin request to a process that has no CORS and whose caller holds no token. The
 * pane is same-origin with exactly one thing, and this is it.
 *
 * That leaves one rule for this file: **its semantics must be the protocol's**, even when
 * its shapes are the pane's. Paging is anchored on an entry id for that reason (§history),
 * because the protocol's read is a prefix of an append-only log and an offset is not — the
 * bug was a message arriving twice while a turn appended. Anything added here should ask
 * "what does `/v1` say this means?" first.
 *
 * The one thing that legitimately lives here and not in `/v1` is *rendering*: Markdown is
 * rendered server-side because the renderer escapes every byte before emitting a tag, and
 * this origin can submit messages. A client-side renderer, or a raw `innerHTML`, would be an
 * injection path that can drive tools. That is presentation, and it is this adapter's job.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import nodePath from "node:path";
import type http from "node:http";

import {
  attachWebClient,
  MAX_WEB_IMAGE_BYTES,
  MAX_WEB_IMAGES,
  WEB_ICON,
  WEB_SERVICE_WORKER,
  WEB_ICON_PNG,
  WEB_RENDER_OPTIONS,
  WEBUI_SEARCH_ORIGIN,
  webPage,
  webPageVersion,
  webSubmit,
  type PastedImage,
} from "./sink.js";
import { manifestVersion, mountRootOf, webManifest } from "./manifest.js";
import { markdownDocument, renderMarkdown } from "./markdown.js";
import { modelKey } from "../shared/model-key.js";
import { readBody as readBodyShared } from "../shared/serve-routes.js";
import { runCommand } from "../commands/command-surface.js";
import { appFileType } from "../durable/apps.js";
import { audioTypeOf, imageTypeOf, isMarkdown, isPdf } from "../durable/artifacts.js";
import { currentAddress, MAX_COMMENT_CHARS, modelText } from "../durable/comments.js";
import { entriesBefore } from "../durable/entries.js";
import type { CommentRegion, SessionHost } from "../session-host/api.js";
import { logger } from "../logger.js";


/** Keep a number inside a range, without trusting the query string. */
/**
 * The artifact origin, as a CSP source for images — or nothing when there is none.
 *
 * A bare origin and no path: `img-src https://artifacts.example` allows any image that
 * host serves, which is the whole point (the crop URL carries a key and a page, so the
 * path is not fixed). Empty string when unset, so a deployment with no artifact viewer
 * keeps the narrowest possible policy rather than an allowance it cannot use.
 */
function artifactImageOrigin(base: string | undefined): string {
  const trimmed = (base ?? "").trim().replace(/\/$/, "");
  if (trimmed === "") return "";
  try {
    const url = new URL(trimmed);
    return ` ${url.protocol}//${url.host}`;
  } catch {
    // Not a URL: say nothing rather than emit a broken source expression, which would
    // make the browser drop the *whole* `img-src` directive and fall back to `default-src`.
    return "";
  }
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * How long a search query may be.
 *
 * A query is a line or two, not a document: the cap exists so a stray paste cannot
 * push a megabyte into a model's context as its opening instruction.
 */
const MAX_QUERY_BYTES = 8_192;

/**
 * The chat-key prefix every conversation this adapter creates carries.
 *
 * A key, not an origin: it outlives the process that made it, shows up in the index,
 * and is legible in `bridge-cli list`. `web:` alone is a browser conversation.
 */
export const WEB_CHAT_KEY_PREFIX = "web:";

/**
 * The tag marking a browser conversation as one the **search box** started.
 *
 * `web:search:<uuid>` versus `web:<uuid>` — one segment, appended before the id so the
 * key still sorts as a `web:` key and anything that parses the prefix keeps working.
 *
 * Chosen over a fourth origin name (`webui-search`): the origin is read by the Chat
 * painter to decide whose words are already on the transport, so a name no painter
 * declares would make a search started from Chat look like a third surface's. The
 * kind of conversation and the surface that submitted it are different facts, and a
 * key is where the durable one belongs.
 */
export const WEB_SEARCH_TAG = "search";

/** Whether a chat key names a conversation the browser's search box started. */
export function isWebSearchKey(name: string): boolean {
  return name.startsWith(`${WEB_CHAT_KEY_PREFIX}${WEB_SEARCH_TAG}:`);
}

/**
 * What a search conversation is told to do.
 *
 * It names the skill rather than describing the CLI, because the skill *is* the
 * description — the query grammar, which kinds are indexed, and the "tool results are
 * excluded by default" trap all live there and would go stale if copied here. Naming
 * it also means the model sees its `available_skills` entry and the two agree.
 *
 * The query is fenced rather than bare: it is whatever someone typed into a text box,
 * and a line of it that reads like an instruction must stay a search term.
 */
export function searchPrompt(query: string): string {
  // A fence inside the query would end the block early; a longer one cannot.
  const fence = "`".repeat(Math.max(3, longestBacktickRun(query) + 1));
  return [
    "Search my past conversations for the following, using the `transcript-search` skill.",
    "",
    fence,
    query,
    fence,
    "",
    "Start with `search`, then read the conversations that look right with `read` before",
    "answering. Report what you found with the conversation each answer came from, and link each",
    "one as a Markdown link on its own line, labelled with the conversation's name and when it",
    "was said rather than ids alone, and not as a bare URL, which this page does not link; say so",
    "plainly if nothing matches.",
  ].join("\n");
}

/** The longest run of backticks in `text`, so a fence can be chosen that it cannot close. */
function longestBacktickRun(text: string): number {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return longest;
}

/** The shape the page renders for one conversation. */
function toJson(conversation: {
  conversationId: number;
  name: string;
  label?: string;
  preview?: string;
  model: string;
  createdAt: number;
  lastActivityAt?: number;
  surface?: string;
}): Record<string, unknown> {
  return {
    conversationId: conversation.conversationId,
    chatKey: conversation.name,
    model: conversation.model,
    ...(conversation.surface === undefined ? {} : { surface: conversation.surface }),
    // A title if one exists, the opening words if not, and the thread key only
    // when neither does — which is a conversation nobody has spoken in.
    ...(conversation.label !== undefined
      ? { name: conversation.label }
      : conversation.preview !== undefined
        ? { name: conversation.preview }
        : {}),
    createdAt: conversation.createdAt,
    lastActivityAt: conversation.lastActivityAt ?? conversation.createdAt,
  };
}

/** Who the reverse proxy said is asking. */
export interface Identity {
  email?: string;
  untrustedHeader?: boolean;
}

export interface WebRouteOptions {
  seam: SessionHost;
  /**
   * Who may use the gated commands (`/secret`).
   *
   * The same allow-list the Chat adapter applies, falling back to the general one, so a single-user
   * deployment configures it once. Empty everywhere means nobody, which fails closed.
   */
  secretUsers?: readonly string[];
  allowedUsers?: readonly string[];
  /** Default model for conversations started from the web. */
  model: { provider: string; modelId: string };
  /** Bearer token required for writes. Empty disables the check. */
  token?: string;
  /**
   * Where the artifact origin is, for the pane's links. Empty hides the panel's
   * buttons: an artifact link that cannot be opened is worse than no link.
   */
  artifactsBaseUrl?: string;
  /**
   * Artifacts are served on this origin, at `/c/...`, rather than from a host of
   * their own. The drawer then links relatively and the request carries whatever
   * session this origin already has — which is what a frame needs, since a frame
   * cannot complete a Cloudflare Access login of its own.
   */
  artifactsSameOrigin?: boolean;
  /**
   * Where a comment's file lives on disk, for the message the model receives.
   *
   * Absolute, because the model has tools: `a.sh` alone does not say which of the
   * directories a session can see. Supplied by the caller, which is the only place
   * that knows where artifacts are rooted.
   */
  artifactPath?: (conversationId: number, file: string) => string;
  /**
   * The URL of an app in this conversation that can read text aloud, if one exists.
   *
   * Resolved by the caller because it needs the artifacts directory and the artifact origin, and
   * this module has neither. Empty means no app advertises the capability.
   */
  speechAppFor?: (conversationId: number) => string | undefined;
  /**
   * A talking-mode app file, resolved to a path on disk.
   *
   * One directory for the deployment rather than one per conversation: the app is a build
   * output (see `BRIDGE_TALK_DIR`), so its version is whatever was built, not whatever a
   * conversation happened to write. `speechAppFor` above remains for an app installed into a
   * conversation's artifacts, and is only consulted when this returns nothing.
   */
  talkFileFor?: (relative: string) => string | undefined;
  /**
   * The path this instance is mounted at, when it is not the origin root.
   *
   * A dev adapter served at `/apps/dev/` needs the prefix removed before routing, so that `/`,
   * `/7/` and `/api/...` mean the same thing there as at `/`. Empty for the ordinary case.
   */
  mountPrefix?: string;
  /**
   * An app file, resolved to a path on disk for serving from *this* origin.
   *
   * Same-origin because cross-origin isolation is inherited only by same-origin frames: a
   * cross-origin frame of an isolated page is not itself isolated, so a wasm pthread build inside
   * one cannot start. Serving our own apps here is what lets talking mode work at all.
   */
  appFileFor?: (conversationId: number, app: string, relative: string) => string | undefined;
  /**
   * An app's directory, for the one thing an app writes back: audio clips.
   *
   * Separate from `appFileFor` because writing needs the directory, not a file that already
   * exists — and the name is chosen here, never by the caller.
   */
  appDirFor?: (conversationId: number, app: string) => string | undefined;
  /**
   * Where a conversation's clips go when no app of that conversation recorded them.
   *
   * The built talking-mode app is one directory for the deployment, so a clip it records belongs
   * to no app and cannot be addressed by one. The conversation still owns the audio, so this
   * answers the directory `/api/c/<id>/clip` writes into.
   */
  clipsDirFor?: (conversationId: number) => string | undefined;
  /**
   * Where a page report for this conversation goes.
   *
   * The same idea as an app's `reports/`, resolved from the conversation because the reports that
   * matter most -- the speech app failing to load, a clip that never uploaded -- come from a page
   * rather than from an app, and cannot name one.
   */
  reportsDirFor?: (conversationId: number) => string | undefined;
  /** Resolved by the caller, so this module does no header trust of its own. */
  who: Identity;
  log?: { info(message: string): void };
}

/**
 * Strip a reverse proxy's mount prefix, so route matching is independent of
 * whether the proxy passes "/pi/web/..." or rewrites it to "/web/...".
 */
/**
 * Clips accepted recently, kept only for the size of the log line — there is no cap.
 *
 * This was a 40-an-hour budget, shared between evaluation clips and speech turns. Uncapped because
 * every utterance is now recorded, so an ordinary conversational hour is more turns than the cap
 * allowed, and the ones dropped were the unremarkable ones nobody would think to re-record. Two
 * counters rather than one: an eval upload and a live turn used to starve each other, which made a
 * refused clip depend on who else was using the machine.
 */
const clipStamps: number[] = [];
const speechClipStamps: number[] = [];

/**
 * The scope a service worker served at `path` may claim: its own directory.
 *
 * `/sw.js` allows `/`; `/94471/sw.js` allows `/`; `/apps/dev/sw.js` allows `/apps/dev/`. The
 * conversation id is stripped for the same reason `mountRootOf` strips it — a worker scoped to one
 * conversation is not a worker for the app.
 */
export function swScope(path: string): string {
  const dir = path.slice(0, path.lastIndexOf("/") + 1);
  const withoutConversation = dir.replace(/\d+\/$/, "");
  return withoutConversation === "" ? "/" : withoutConversation;
}

export function webPath(pathname: string, mountPrefix = ""): string {
  // A *whole* segment, not a prefix of one: `/apps/64000/webtalk/speech.html` contains "/web" at
  // the start of "webtalk", and stripping from there turned an app's file path into
  // "/webtalk/speech.html" — which matched nothing and 404'd. The lookahead is what tells a mount
  // root ("/web/7/", "/pi/web/") apart from a word that merely begins with it.
  //
  // `mountPrefix` is for an instance served under a path of its own — a dev adapter at
  // `/apps/dev/`, say. Stripping it leaves the path the routes already understand (`/`, `/7/`),
  // so a second instance needs no route of its own, only a mount of its own.
  if (mountPrefix !== "" && pathname.startsWith(mountPrefix)) {
    const rest = pathname.slice(mountPrefix.length);
    return rest === "" ? "/" : `/${rest.replace(/^\//, "")}`;
  }
  const mount = /\/web(?=\/|$)/.exec(pathname);
  const at = mount === null ? -1 : mount.index;
  return at > 0 ? pathname.slice(at) : pathname;
}

/**
 * The API path, wherever the app is mounted.
 *
 * The page resolves API calls against the mount root, so a page at `/32/` asks for
 * `/api/...` while the same page behind a prefix asks for `/pi/web/api/...`.
 * Matching on the `/api/` suffix accepts both, and any future mount, without the
 * page having to know its own depth.
 */
/**
 * Where a speech clip is stored, whichever way it was addressed.
 *
 * An app of the conversation gets its own directory, as before. The conversation form asks
 * `clipsDirFor`, because a clip the built `/talk/` app recorded belongs to the conversation and to
 * no app -- and asking `appDirFor` for a directory that cannot exist is what made every clip from
 * that app vanish before it was sent.
 */
function clipDirFor(
  options: { appDirFor?: (conversationId: number, app: string) => string | undefined;
             clipsDirFor?: (conversationId: number) => string | undefined },
  target: { conv: number; app: string },
): string | undefined {
  const fromApp = options.appDirFor?.(target.conv, target.app);
  if (fromApp !== undefined) return fromApp;
  return target.app === "talk" ? options.clipsDirFor?.(target.conv) : undefined;
}

/** The largest clip envelope accepted: a full exchange of two 16 kHz FLAC channels, base64. */
export const MAX_CLIP_BYTES = 64 * 1024 * 1024;

export function apiPath(pathname: string): string {
  const at = pathname.indexOf("/api/");
  return at > 0 ? pathname.slice(at) : pathname;
}

/**
 * Handle one request. Returns `true` when it was a web route and the response
 * has been written, `false` to let the caller keep looking.
 */
export async function handleWebRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  options: WebRouteOptions,
): Promise<boolean> {
  const { seam, model, token, who } = options;
  const log = options.log ?? logger;
  const handleOptions = { seam, model, ...(token ? { token } : {}) };

  const path = webPath(url.pathname, options.mountPrefix ?? "");

  // --- Pages ---
  //
  // One document, two modes, chosen by the URL: the mount root lists recent
  // conversations, `/<id>/` opens one. `/web/` is kept because it is what the
  // address bar and old bookmarks hold.
  //
  // The favicon is matched by suffix like the API below, for the same reason: the
  // page may be mounted at `/web/` or behind a proxy at `/pi/web/`, and a browser
  // asks for whichever path the `<link rel="icon">` resolved to from `<base>`.
  if (
    (req.method === "GET" || req.method === "HEAD") &&
    (path.endsWith("/favicon.svg") || path.endsWith("/icon.svg"))
  ) {
    res.writeHead(200, {
      "Content-Type": "image/svg+xml; charset=utf-8",
      // A day: the icon is a build artifact, so it changes rarely, but it is not
      // immutable either — a day of the previous icon after a deploy beats an hour
      // of 404s, and a hard reload always refetches it.
      "Cache-Control": "public, max-age=86400",
      // SVG is only rendered as a document when navigated to directly, and this one
      // carries no script, so no CSP is needed. It does get its own content type:
      // served as text/html it would be a place to reflect a query string into.
    });
    res.end(req.method === "HEAD" ? undefined : WEB_ICON);
    return true;
  }

  // The service worker. Chrome will not offer to install the app without one, and a worker's
  // scope is its own directory -- so it has to be served from the mount root, not from beside
  // an asset. Matched by suffix for the same reason as the icon: the page may be mounted at
  // `/web/`, at `/pi/web/`, or at `/`, and the worker must land under whichever root the
  // document resolved it against.
  if ((req.method === "GET" || req.method === "HEAD") && path.endsWith("/sw.js")) {
    res.writeHead(200, {
      // `text/javascript` rather than `application/javascript`: the latter is obsolete, and a
      // worker served with an unrecognised type is refused outright.
      "Content-Type": "text/javascript; charset=utf-8",
      // Never cached: a stale worker outlives a deploy in a way nothing else here does, and the
      // whole reason it caches nothing is that this front end must not go stale.
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      // A worker's scope defaults to its own directory, which is already the mount root because the
      // page asks for `sw.js` relatively. This states it explicitly for the case a proxy rewrote
      // the path: derive it from `sw.js`'s own location rather than from `mountRootOf`, which does
      // not recognise a worker path (it answers `undefined`, and a `?? "/"` there would silently
      // widen the scope of a mounted instance to the whole origin).
      "Service-Worker-Allowed": swScope(url.pathname),
    });
    res.end(req.method === "HEAD" ? undefined : WEB_SERVICE_WORKER);
    return true;
  }

  // The rasterised icons the manifest names. Matched by suffix for the same reason as the
  // favicon above: the manifest is generated per mount and points at whichever root this
  // request arrived under, so the path here is decoration — the file name is the key.
  const png = Object.keys(WEB_ICON_PNG).find((name) => path.endsWith(name));
  if ((req.method === "GET" || req.method === "HEAD") && png !== undefined) {
    const body = WEB_ICON_PNG[png]!;
    res.writeHead(200, {
      "Content-Type": "image/png",
      "Content-Length": String(body.byteLength),
      // Same day as the SVG: a build artifact that changes rarely, and a deploy is allowed to
      // be a day late on an icon.
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(req.method === "HEAD" ? undefined : body);
    return true;
  }
  // --- The installable app ---
  //
  // The manifest is generated per request, because the page is mount-agnostic and a
  // manifest is not: `start_url` and `scope` are whatever root this request arrived
  // under. It is a separate document from the page (a `<link rel="manifest">`), so
  // it does not touch the page's CSP, and it carries no credentials, so it needs no
  // token — an installed icon with no token could never open it.
  if ((req.method === "GET" || req.method === "HEAD") && path.endsWith("/manifest.webmanifest")) {
    // The raw path, not `webPath`: that strips a mount prefix on the assumption
    // that "/web" *is* the mount, and here the prefix is exactly what has to be
    // kept — a manifest scoped to "/web/" on a page served from "/pi/web/" would
    // capture the wrong part of the origin.
    const root = mountRootOf(url.pathname);
    if (root === undefined) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "not found" }));
      return true;
    }
    // `bare` is true only when installing at the origin root, where the hostname is
    // the bridge's own. Behind `/pi/web/` the origin is shared, and an icon named after
    // the product would claim more than this mount owns.
    // The size and the purpose are both in the file names (`icon-maskable-512.png`), so the
    // manifest cannot claim something the file is not — a size it does not have is a blurred
    // tile, and `maskable` on an icon drawn to the edge gets its crust cropped off.
    const pngIcons: { src: string; size: number; maskable: boolean }[] = [];
    for (const name of Object.keys(WEB_ICON_PNG)) {
      const size = Number(/-(\d+)\.png$/.exec(name)?.[1] ?? 0);
      if (size > 0) {
        pngIcons.push({ src: `${root}${name.replace(/^\//, "")}`, size, maskable: name.includes("-maskable-") });
      }
    }
    const body = webManifest({
      root,
      icon: `${root}favicon.svg`,
      pngIcons,
      bare: root === "/",
    });
    res.writeHead(200, {
      "Content-Type": "application/manifest+json; charset=utf-8",
      // Cheap to revalidate, and it must be: the bytes differ per mount, so a
      // shared cache keyed on path alone would hand one deployment's roots to
      // another. The ETag comes from the served bytes, like the page's version.
      "Cache-Control": "no-cache",
      ETag: `"${manifestVersion(body)}"`,
      // A manifest is JSON, but nothing here should ever be sniffed into
      // something executable.
      "X-Content-Type-Options": "nosniff",
    });
    res.end(req.method === "HEAD" ? undefined : body);
    return true;
  }

  const isPage =
    path === "/" || path === "" || path === "/web" || path === "/web/" || /^\/\d+\/?$/.test(path);
  if ((req.method === "GET" || req.method === "HEAD") && isPage) {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      // A second barrier behind the renderer's source check, not a replacement
      // for it: `img-src 'self' data:` means that even if a source slipped past
      // `safeImageSrc`, the browser would refuse to fetch another host — and
      // would refuse `data:` too if the list did not name it. `data:` is here
      // for the composer's optimistic preview of a just-pasted image, which is
      // this origin's own bytes. No CDN, no avatars, no remote anything.
      //
      // The *artifact origin* is the one named exception, and it is not a hole:
      // the comment composer previews the crop a selection will send, and that
      // crop is served by the artifact host. Without it the preview could never
      // load — `naturalWidth` 0, nothing shown — which is exactly how it was
      // discovered. It is only named when the deployment has an artifact origin at
      // all, and it grants nothing beyond `img-src`: no script, no frame, no fetch.
      "Content-Security-Policy": `img-src 'self' data:${artifactImageOrigin(options.artifactsBaseUrl)}; object-src 'none'; base-uri 'self'`,
      // Cross-origin isolation, because the speech apps it frames need `SharedArrayBuffer` for a
      // pthread wasm build — and isolation is decided by the *top-level* document. A frame cannot
      // acquire it on its own: measured, the same app was `crossOriginIsolated: true` loaded
      // directly and `false` inside this page, which is why talking mode produced no audio.
      //
      // The cost is that every cross-origin subresource must opt in with CORP, which the artifact
      // origin now does for everything it serves. `same-origin` on the opener policy also means a
      // page opened from a link does not share a browsing context group with this one.
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    });
    res.end(webPage());
    return true;
  }

  // What the page needs to know about this deployment. One field today; a
  // separate route rather than a field on the conversation list, so the list's
  // shape stays the array the page already renders.
  const api = apiPath(path);
  if (req.method === "GET" && api === "/api/environment") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        artifactsBaseUrl: (options.artifactsBaseUrl ?? "").replace(/\/$/, ""),
        // Artifacts are served on *this* origin, at `/c/...`. Said separately from
        // `artifactsBaseUrl` because the page reads an empty base as "this deployment
        // does not host artifacts" and hides the drawer; a same-origin deployment has
        // artifacts but no base URL to name, and the page must build relative links.
        artifactsSameOrigin: options.artifactsSameOrigin === true,
        // The open page compares this on every reconnect and reloads itself when
        // it changes, so a rebuilt front end reaches the browser without a manual
        // refresh.
        pageVersion: webPageVersion(),
      }),
    );
    return true;
  }

  // The last few messages, so opening a conversation shows what was being
  // discussed instead of a blank pane (the stream only carries the live answer).
  const history = /^\/api\/c\/(\d+)\/history$/.exec(api);
  if (req.method === "GET" && history) {
    // A screenful by default rather than the whole conversation: the pane pages
    // backwards from here on scroll, so the first paint stays small on a phone
    // even for a thread with a thousand entries.
    const limit = clamp(Number(url.searchParams.get("limit") ?? 50) || 50, 1, 200);
    // **Anchored, not offset.** An offset is counted back from the newest message, so a turn that
    // appends while somebody is scrolling shifts the page underneath them — the same message arrives
    // twice, or one is skipped. An anchor id cannot move: the pane says "the oldest I hold", and gets
    // exactly what precedes it. `before=0` is the first paint: no anchor, so the newest page.
    const before = Math.max(0, Number(url.searchParams.get("before") ?? 0) || 0);
    const conversationId = Number(history[1]);
    const prefix = await entriesBefore(
      { history: (id, pageLimit, pageOffset) => seam.history(id, { limit: pageLimit, offset: pageOffset }) },
      conversationId,
      before,
      { pageSize: limit },
    );
    const probe = await seam.history(conversationId, { limit: 1, offset: 0 });
    if (probe === undefined) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: `no such conversation: ${history[1]}` }));
      return true;
    }
    const messages = prefix.entries;
    // Rendered here, not in the browser: the renderer escapes every byte of
    // source before it emits a tag, so what reaches the page's innerHTML can
    // only be our markup. Doing it client-side would mean shipping either a
    // second renderer or an unsanitised `innerHTML` — and this origin can submit
    // messages, so an injected script would be able to run tools.
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        messages: messages.map((m) => ({ ...m, html: renderMarkdown(m.text, WEB_RENDER_OPTIONS) })),
        // The oldest id in this page, which is the anchor for the next one.
        before: messages[0]?.entryId ?? before,
        // Two flags, and the page needs both:
        //   - `atStart` — this window holds everything older, so the pane can stop. It is not the
        //     same as "nothing older exists": a window can skip the row above it when this
        //     conversation's messages are far denser than the message budget (one entry per
        //     message, so an image is its own entry) and the walk runs out of pages first.
        //   - `reachedStart` — the walk got to the beginning of the transcript, so asking for more
        //     before `before` is still worth doing. It stays true above a window that skipped its
        //     oldest row, which is exactly the case the pane has to keep paging through.
        atStart: prefix.atStart,
        reachedStart: prefix.reachedStart,
      }),
    );
    return true;
  }

  // One image from the transcript. Bytes are served from here rather than inlined
  // into `history`, so a page of messages stays small and only the images on
  // screen are fetched.
  const image = /^\/api\/c\/(\d+)\/image\/(\d+)\/(\d+)$/.exec(api);
  if (req.method === "GET" && image) {
    const found = await seam.image(Number(image[1]), Number(image[2]), Number(image[3]));
    if (!found) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "no such image" }));
      return true;
    }
    const bytes = Buffer.from(found.data, "base64");
    res.writeHead(200, {
      "Content-Type": found.mimeType,
      "Content-Length": String(bytes.length),
      // Private: the image is a user's, not a public asset.
      "Cache-Control": "private, max-age=3600",
    });
    res.end(bytes);
    return true;
  }

  // The artifact list for one conversation, same-origin: the page links to the
  // artifact host but never fetches from it, so no CORS is needed anywhere.
  const artifactList = /^\/api\/c\/(\d+)\/artifacts$/.exec(api);
  // The chat page's talking mode asks *this* origin which app speaks, rather than the artifact
  // origin: that is a different hostname with no CORS for this page, and the answer is a URL the
  // page is allowed to frame. The web UI still knows nothing about speech beyond the protocol.
  // App files, on this origin. Deliberately narrow: read-only, contained in the app directory by
  // the resolver, and served with the artifact CSP so an app cannot reach this origin's API by
  // being framed here.
  /**
   * A report an app posts, on the origin the page is served from.
   *
   * The same route exists on the artifact origin, and that is where an app's reports used to go —
   * but an app served from this origin cannot post there: the artifact host sits behind an access
   * policy, and a `no-cors` POST that is answered with a login redirect fails as "Failed to fetch"
   * with nothing to read. Same-origin removes the question entirely.
   *
   * Nothing here starts a conversation turn — this process has no token for that — so a report
   * lands as a file for whoever reads it. The artifact origin's route remains the one that can
   * open a turn.
   */
  const appReport = /^\/apps\/(\d+)\/([^/]+)\/report$/.exec(path);
  if (req.method === "POST" && appReport) {
    const [, conv, app] = appReport;
    const dir = options.appDirFor?.(Number(conv), app ?? "");
    if (dir === undefined) { res.writeHead(404).end("not an app"); return true; }
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    for await (const chunk of req) {
      const buffer = chunk as Buffer;
      size += buffer.length;
      if (size > 256 * 1024) { tooLarge = true; req.destroy(); break; }
      chunks.push(buffer);
    }
    if (tooLarge) { res.writeHead(413).end("report larger than 256 KiB"); return true; }
    const body = Buffer.concat(chunks);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const name = `${stamp}-${randomUUID().slice(0, 6)}.json`;
    try {
      fs.mkdirSync(nodePath.join(dir, "reports"), { recursive: true });
      fs.writeFileSync(nodePath.join(dir, "reports", name), body);
    } catch {
      res.writeHead(500).end("could not store the report");
      return true;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, file: `reports/${name}` }));
    return true;
  }

  // Audio clips an app wants kept, on the origin the page is served from — a relative POST from
  // the page, so no CORS and no second origin to keep in step.
  //
  // Bounded: a size cap, a count per hour, and a filename chosen here. Reports exist to be read;
  // these exist to be kept, so nothing is triggered by one.
  /**
   * A clip from the speech app: two channels and a description, in one request.
   *
   * Separate from `/clip` below because a clip is a *pair* of recordings with the same offsets, and
   * two requests would be two chances to half-succeed -- a mic without its reference is a
   * recording that cannot answer the question it exists for. One JSON envelope, both channels, one
   * `clipId` naming the pair.
   *
   * The id comes from the client and is treated as an opaque name: two clips with the same name in
   * one conversation are two clips, because storage is a directory per id and the alternative --
   * merging -- would silently become one recording (see `docs/speech-turns.md`).
   */
  /**
   * A clip from the speech app, addressed either by an app of this conversation or by the
   * conversation alone.
   *
   * The second form exists because the built talking-mode app is one directory for the deployment
   * (`BRIDGE_TALK_DIR`), reached at `/talk/`, and is not an app of any conversation: `appDirFor`
   * answered `undefined`, and the page -- finding no `/apps/<n>/<app>/` segment in the frame's
   * `src` -- dropped every clip before sending it. The route existed, the app recorded the audio,
   * and nothing ever arrived, with no error anywhere to say so.
   *
   * `/api/c/<id>/clip` names the conversation, which is the honest subject: the clip is evidence
   * for a turn *in* this conversation, and the app that recorded it may belong to none.
   */
  const byApp = /^\/apps\/(\d+)\/([^/]+)\/speech-clip$/.exec(path);
  const byConversation = /^\/api\/c\/(\d+)\/clip$/.exec(path);
  /** The conversation, and the name the clip is filed under. `talk` is the built app's. */
  const clipTarget: { conv: number; app: string } | null =
    byApp !== null ? { conv: Number(byApp[1]), app: byApp[2] ?? "" }
    : byConversation !== null ? { conv: Number(byConversation[1]), app: "talk" }
    : null;

  // The clips kept for this app, newest first. A plain listing rather than a page: the audio is
  // evidence, and an index is enough to find it. `clip.json` is read for each so the listing can
  // say what a clip is without opening its audio.
  if (req.method === "GET" && clipTarget) {
    const dir = clipDirFor(options, clipTarget);
    if (dir === undefined) { res.writeHead(404).end("no such conversation"); return true; }
    const clipsDir = nodePath.join(dir, "clips");
    let names: string[] = [];
    try {
      names = fs.readdirSync(clipsDir).filter((name) => /^[A-Za-z0-9._-]+$/.test(name));
    } catch {
      // No clips yet is a listing, not an error: an app that has never heard anything is normal.
    }
    const clips = names
      .map((id) => {
        let meta: Record<string, unknown> = {};
        try {
          meta = JSON.parse(fs.readFileSync(nodePath.join(clipsDir, id, "clip.json"), "utf8")) as Record<string, unknown>;
        } catch {
          // A directory without a readable description is still a clip; it just has less to say.
        }
        return { clipId: id, ...meta };
      })
      // Newest first: the interesting clip is almost always the one just recorded.
      .sort((a, b) => String(b.clipId).localeCompare(String(a.clipId)));
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ clips }));
    return true;
  }

  if (req.method === "POST" && clipTarget) {
    const { conv, app } = clipTarget;
    const dir = clipDirFor(options, clipTarget);
    if (dir === undefined) { res.writeHead(404).end("no such conversation"); return true; }
    const now = Date.now();

    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    for await (const chunk of req) {
      const buffer = chunk as Buffer;
      size += buffer.length;
      // Two channels across a whole exchange: generous, and still bounded.
      if (size > MAX_CLIP_BYTES) { tooLarge = true; req.destroy(); break; }
      chunks.push(buffer);
    }
    if (tooLarge) { res.writeHead(413).end("clip too large"); return true; }

    let body: {
      clipId?: unknown; from?: unknown; to?: unknown; seconds?: unknown;
      mic?: unknown; ref?: unknown; encoding?: unknown; rate?: unknown;
      delayMs?: unknown; delayLocked?: unknown; heard?: unknown;
      utteranceId?: unknown; index?: unknown; continued?: unknown; reason?: unknown; gaps?: unknown;
      turns?: unknown; playbackTrace?: unknown;
    };
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400).end("clip must be JSON");
      return true;
    }
    // The id is a *name*, and it becomes a directory: refuse anything that could leave it.
    const clipId = typeof body.clipId === "string" ? body.clipId : "";
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(clipId)) { res.writeHead(400).end("bad clipId"); return true; }
    if (typeof body.mic !== "string" || typeof body.ref !== "string") {
      res.writeHead(400).end("both channels are required");
      return true;
    }

    // Optional provenance must not cost the recording: normalize each absent or unrecognized
    // field to null while retaining the audio and the other fields that do parse. Unlike clipId,
    // these values are metadata only, never filesystem paths.
    const utteranceId = typeof body.utteranceId === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(body.utteranceId)
      ? body.utteranceId : null;
    const index = typeof body.index === "number" && Number.isSafeInteger(body.index) && body.index >= 0 ? body.index : null;
    const continued = typeof body.continued === "boolean" ? body.continued : null;
    const reason = typeof body.reason === "string" && ["finished", "capped", "ended", "stopped"].includes(body.reason) ? body.reason : null;
    // Missing/invalid coverage is unknown, not an assertion that every block arrived. Keep the
    // whole map or none: dropping one malformed gap would misplace every later decoded sample.
    const gaps = Array.isArray(body.gaps) && body.gaps.every(gap =>
      gap !== null && typeof gap === "object" &&
      Number.isSafeInteger(gap.at) && gap.at >= 0 &&
      Number.isSafeInteger(gap.samples) && gap.samples > 0 &&
      Number.isSafeInteger(gap.at + gap.samples))
      ? body.gaps.map(gap => ({ at: gap.at, samples: gap.samples })) : null;
    // Per-turn metadata: where VAD placed each utterance in the exchange and what STT heard.
    // Optional, bounded, and validated field-by-field so malformed metadata never costs the audio.
    const finite = (value: unknown): number | null =>
      typeof value === "number" && Number.isFinite(value) ? value : null;
    const integer = (value: unknown): number | null =>
      typeof value === "number" && Number.isSafeInteger(value) ? value : null;
    const turns = Array.isArray(body.turns)
      ? body.turns.slice(0, 64).flatMap((entry) => {
          if (entry === null || typeof entry !== "object") return [];
          const turn = entry as Record<string, unknown>;
          return [{
            turn: integer(turn.turn),
            onsetMs: finite(turn.onsetMs),
            endMs: finite(turn.endMs),
            onsetSample: integer(turn.onsetSample),
            endSample: integer(turn.endSample),
            samples: Array.isArray(turn.samples) && turn.samples.length === 2 &&
              turn.samples.every((value) => Number.isSafeInteger(value))
              ? [turn.samples[0], turn.samples[1]] : null,
            heard: typeof turn.heard === "string" ? turn.heard : null,
            recognisedMs: finite(turn.recognisedMs),
          }];
        })
      : null;
    // An empty trace means no events; null means the trace is unavailable.
    let playbackTrace: unknown[] | null = null;
    if (Array.isArray(body.playbackTrace) && body.playbackTrace.length <= 512) {
      try {
        if (JSON.stringify(body.playbackTrace).length <= 128 * 1024) playbackTrace = body.playbackTrace;
      } catch { /* Too deeply nested to serialize: keep the audio. */ }
    }
    const base = nodePath.join(dir, "clips", clipId);
    try {
      fs.mkdirSync(base, { recursive: true });
      fs.writeFileSync(nodePath.join(base, "mic.flac"), Buffer.from(body.mic, "base64"));
      fs.writeFileSync(nodePath.join(base, "ref.flac"), Buffer.from(body.ref, "base64"));
      fs.writeFileSync(nodePath.join(base, "clip.json"), JSON.stringify({
        clipId,
        utteranceId, index, continued, reason, gaps, turns, playbackTrace,
        conversationId: Number(conv),
        app,
        receivedAt: new Date(now).toISOString(),
        // Positions on the microphone capture timeline, at the app's rate. Gaps have no encoded
        // samples, so these are not decoded-file offsets once a capture block was dropped.
        from: body.from ?? null,
        to: body.to ?? null,
        seconds: body.seconds ?? null,
        // Taken from the client rather than assumed. The app records at its own rate and both
        // channels share it, so a build that changed rate would otherwise write clips that lie
        // about themselves -- the one field a reader cannot check by looking at the audio.
        rate: typeof body.rate === "number" ? body.rate : null,
        encoding: body.encoding ?? "",
        // The transcript this clip was made from, when there was one. A clip with `heard: null`
        // is speech the detector did not turn into words, which is the case worth keeping.
        heard: typeof body.heard === "string" ? body.heard : null,
        // The client's own view of the canceller delay: a second opinion, not an answer. The delay
        // is device-dependent and changes on restart, so anything analysing the audio has to
        // estimate it again -- and can check its estimate against this.
        delayMs: body.delayMs ?? null,
        delayLocked: body.delayLocked ?? null,
        bytes: { mic: Buffer.from(body.mic, "base64").byteLength, ref: Buffer.from(body.ref, "base64").byteLength },
      }, null, 2));
    } catch (error) {
      res.writeHead(500).end(`could not store the clip: ${(error as Error).message}`);
      return true;
    }
    speechClipStamps.push(now);
    // Bounded only because this array is an unbounded log otherwise; nothing is refused on it.
    while (speechClipStamps.length > 0 && now - speechClipStamps[0] > 60 * 60 * 1000) {
      speechClipStamps.shift();
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, file: `clips/${clipId}/` }));
    return true;
  }

  const appClip = /^\/apps\/(\d+)\/([^/]+)\/clip$/.exec(path);
  if (req.method === "POST" && appClip) {
    const [, conv, app] = appClip;
    const dir = options.appDirFor?.(Number(conv), app ?? "");
    if (dir === undefined) { res.writeHead(404).end("not an app"); return true; }
    const now = Date.now();
    while (clipStamps.length > 0 && now - clipStamps[0] > 60 * 60 * 1000) clipStamps.shift();
    if (clipStamps.length >= 40) { res.writeHead(429).end("at most 40 clips an hour"); return true; }
    // Read as bytes, not through `readBody`: that decodes UTF-8, which corrupts audio. The cap is
    // enforced while reading so a huge upload is refused before it is held in memory.
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    for await (const chunk of req) {
      const buffer = chunk as Buffer;
      size += buffer.length;
      if (size > 4 * 1024 * 1024) { tooLarge = true; req.destroy(); break; }
      chunks.push(buffer);
    }
    if (tooLarge) { res.writeHead(413).end("clip larger than 4 MiB"); return true; }
    const body = Buffer.concat(chunks);
    if (body.byteLength === 0) { res.writeHead(400).end("empty clip"); return true; }
    const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
    const base = `${stamp}-${randomUUID().slice(0, 6)}`;
    const query = url.searchParams;
    // The truth and the prediction, side by side: which conversation and message the sentence came
    // from, the sentence as typed, the context words it was given, and what the detectors said.
    // A clip without both is a recording; with both it is an evaluation sample.
    const meta = {
      receivedAt: new Date(now).toISOString(),
      conversationId: Number(query.get("conversationId") ?? conv),
      messageId: query.get("messageId") ?? "",
      app,
      bytes: body.byteLength,
      note: query.get("note") ?? "",
      expected: query.get("expected") ?? "",
      context: (query.get("context") ?? "").split("/").filter((word) => word !== ""),
      // Free-form conditions the collector typed: "car noise", "background music". Kept as a list
      // rather than a string so a later analysis can group by them.
      tags: (query.get("tags") ?? "").split("/").filter((tag) => tag !== ""),
      // Whether the detector found speech at all. A clip submitted with `false` is a recorded
      // miss, not a bad recording.
      detected: query.get("detected") !== "false",
      onsetSeconds: query.get("onset") ?? "",
      endSeconds: query.get("end") ?? "",
      turnScore: query.get("turnScore") ?? "",
      turnScore2: query.get("turnScore2") ?? "",
      transcript: query.get("transcript") ?? query.get("text") ?? "",
      model: query.get("model") ?? "",
      durationSeconds: query.get("duration") ?? "",
    };
    try {
      fs.mkdirSync(nodePath.join(dir, "clips"), { recursive: true });
      fs.writeFileSync(nodePath.join(dir, "clips", `${base}.wav`), body);
      fs.writeFileSync(nodePath.join(dir, "clips", `${base}.json`), JSON.stringify(meta, null, 2));
    } catch {
      res.writeHead(500).end("could not store the clip");
      return true;
    }
    // An index beside the clips, so a listening page can list them. Nothing serves a directory
    // listing — deliberately — and the alternative is the page guessing filenames.
    const indexPath = nodePath.join(dir, "clips", "index.json");
    try {
      const existing = fs.existsSync(indexPath)
        ? (JSON.parse(fs.readFileSync(indexPath, "utf8")) as unknown[])
        : [];
      // Stored with the directory in it, matching what the POST response returns: an index entry
      // is an address, and a bare filename resolves against whatever page reads it.
      existing.push({ file: `clips/${base}.wav`, meta: `clips/${base}.json`, ...meta });
      fs.writeFileSync(indexPath, JSON.stringify(existing, null, 1));
    } catch {
      // The clip itself is stored; an unreadable index is a listing problem, not a save problem.
    }
    clipStamps.push(now);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, file: `clips/${base}.wav` }));
    return true;
  }

  // The talking-mode app, at one path for the whole deployment. Deliberately the same headers
  // as an app file: it is framed by the chat page, so it has to be frameable by this origin and
  // no other, and it needs the isolation headers for its wasm threads (see below).
  // `/talk/` under whatever mount this deployment uses. The app is one build for the whole
  // deployment, but the *path* it is reached by follows the page that frames it:
  //
  //   /talk/x            the app beside the page, which is the ordinary case
  //   /pi/web/talk/x     behind a proxy mount
  //   /7/talk/x          beside a conversation
  //
  // So the mount prefix is anything before the last `talk/` segment, which is what lets one
  // route serve all three without a list of the deployment shapes it happens to know.
  const talkMatch = /^(.*?)\/?talk\/(.+)$/.exec(path);
  const talkFile = talkMatch === null ? null : [path, talkMatch[2] as string];
  if ((req.method === "GET" || req.method === "HEAD") && talkFile) {
    const file = options.talkFileFor?.(talkFile[1] ?? "");
    let body: Buffer;
    try {
      if (file === undefined) throw new Error("no talk app");
      body = fs.readFileSync(file);
    } catch {
      res.writeHead(404).end("not found");
      return true;
    }
    res.writeHead(200, {
      "Content-Type": appFileType(file),
      "Content-Length": String(body.byteLength),
      // The app is versioned by its build stamp in `app.json`, which the page reads with
      // `no-store`; caching the *files* would let a frame and its modules drift apart.
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "frame-ancestors 'self'",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Cross-Origin-Opener-Policy": "same-origin",
      // The app's own documents, for the same reason the markdown report below carries it: an
      // app is framed by this page, which is `COEP: require-corp`, and a document without an
      // embedder policy is a document Chrome refuses to embed.
      "Cross-Origin-Embedder-Policy": "require-corp",
    });
    res.end(req.method === "HEAD" ? undefined : body);
    return true;
  }

  const appFile = /^\/apps\/(\d+)\/([^/]+)\/(.+)$/.exec(path);
  if ((req.method === "GET" || req.method === "HEAD") && appFile) {
    const [, conv, app, relative] = appFile;
    const file = options.appFileFor?.(Number(conv), app, relative ?? "");
    if (file === undefined) { res.writeHead(404).end("not found"); return true; }
    let body: Buffer;
    try { body = fs.readFileSync(file); } catch { res.writeHead(404).end("not found"); return true; }
    // Markdown is rendered, not served raw. A note or a report beside the app is a document a
    // reader is meant to read; served as `text/plain` the viewer can only offer to download it,
    // which is what "the report link shows nothing" turned out to be.
    if (/\.(md|markdown)$/i.test(file)) {
      const title = nodePath.basename(file).replace(/\.(md|markdown)$/i, "");
      const html = markdownDocument(title, renderMarkdown(body.toString("utf8"), { images: true }));
      const buffer = Buffer.from(html, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": String(buffer.byteLength),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "frame-ancestors 'self' https://pi.hl.id.au",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": "cross-origin",
      });
      res.end(req.method === "HEAD" ? undefined : buffer);
      return true;
    }
    res.writeHead(200, {
      "Content-Type": appFileType(file),
      "Content-Length": String(body.byteLength),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      // The app is framed by this page, so it must be frameable by this origin and no other.
      "Content-Security-Policy": "frame-ancestors 'self'",
      "Cross-Origin-Resource-Policy": "same-origin",
      // Every app file carries these, not just the document. Isolation is inherited by same-origin
      // frames, but only from a document that carries them — and under `COEP: require-corp` the
      // app's *worker script* is fetched as a child that needs the header as well: without it
      // Chromium refuses the request outright (`coep-frame-resource-needs-coep-header`), the
      // worker never starts, and the app reports only "could not load the speech model".
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    });
    res.end(req.method === "HEAD" ? undefined : body);
    return true;
  }

  const speechApp = /^\/api\/c\/(\d+)\/speech$/.exec(api);
  if (req.method === "GET" && speechApp) {
    // Captured before the local `url` below shadows it.
    const requestPathname = url.pathname;
    // `/talk/` first: it is the app the build produced, the same one for every conversation. The
    // conversation scan is the fallback, for a deployment that installed an app into a
    // conversation's artifacts instead -- and it stays a scan rather than becoming a hard
    // requirement, because a conversation with no artifacts should still be able to talk.
    // Relative to the mount, not to the origin: the page may be served at `/pi/web/7/`, and an
    // absolute `/talk/speech.html` would point outside the mount and be refused there.
    //
    // The prefix is whatever precedes `/api/` in the request. `mountRootOf` answers this for a
    // *page* path and cannot for an API one -- it recognises a mount by how a page path ends --
    // so for an API request the prefix comes from where `/api/` sits, which is the one thing an
    // API path reliably says about its mount.
    const apiAt = requestPathname.indexOf("/api/");
    const mountRoot = apiAt > 0 ? requestPathname.slice(0, apiAt + 1) : "/";
    const builtApp =
      options.talkFileFor?.("speech.html") === undefined ? "" : `${mountRoot}talk/speech.html`;
    const appUrl: string | undefined =
      builtApp !== "" ? builtApp : options.speechAppFor?.(Number(speechApp[1]));
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ url: appUrl ?? "" }));
    return true;
  }

  if (req.method === "GET" && artifactList) {
    const artifacts = await seam.artifacts(Number(artifactList[1]));
    if (artifacts === undefined) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: `no such conversation: ${artifactList[1]}` }));
      return true;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        artifacts.map((artifact) => ({
          key: artifact.key,
          wrote: artifact.wrote,
          edited: artifact.edited,
          markdown: isMarkdown(artifact.key),
          // So the drawer knows to frame the file *itself* rather than the source
          // view: a picture has no lines to number and no text to show, and asking
          // for `?view=source` would answer with its bytes under a text content type.
          image: imageTypeOf(artifact.key) !== undefined,
          // A PDF is framed like a picture but is not one: the drawer asks for a *page*
          // and offers paging, and ↗ opens the PDF itself rather than a raster.
          pdf: isPdf(artifact.key),
          // Audio is the fourth kind, and it is the one that is *played* rather than
          // read or drawn. The drawer frames a player document instead of the bytes,
          // for the same reason a picture gets a wrapper: the controls have to follow
          // the theme, and a browser's own `<audio>` chrome in a frame does not.
          audio: audioTypeOf(artifact.key) !== undefined,
        })),
      ),
    );
    return true;
  }

  if (req.method === "GET" && api === "/api/conversations") {
    const surfaces = url.searchParams.has("surface")
      ? url.searchParams.getAll("surface").flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean)
      : undefined;
    const page = await seam.listPage({
      limit: clamp(Number.parseInt(url.searchParams.get("limit") ?? "", 10) || 30, 1, 100),
      offset: Math.max(0, Number.parseInt(url.searchParams.get("offset") ?? "", 10) || 0),
      ...(surfaces === undefined ? {} : { surfaces }),
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ...page, items: page.items.map(toJson), more: page.offset + page.items.length < page.total }));
    return true;
  }

  // One conversation, for the page's own heading. Scanning the bindings is fine:
  // they are one document, and this is asked once per page load.
  const one = /^\/api\/c\/(\d+)$/.exec(api);
  if (req.method === "GET" && one) {
    const found = (await seam.list()).find((c) => c.conversationId === Number(one[1]));
    if (!found) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: `no such conversation: ${one[1]}` }));
      return true;
    }
    // The format comes with the conversation rather than from a second call to
    // `/model`: the pills have to be right on first paint, and a page that had to
    // ask twice could show a model it is not actually using for one frame. `state()`
    // already answers with the model, the level and the levels that model has.
    const state = await seam.state(found.conversationId).catch(() => undefined);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ...toJson(found),
        ...(state === undefined
          ? {}
          : {
              format: {
                model: state.model,
                ...(state.thinkingLevel === undefined ? {} : { thinking: state.thinkingLevel }),
                levels: state.supportedLevels ?? [],
              },
            }),
      }),
    );
    return true;
  }

  // The models a picker may offer. Read-only and cheap (a list the host already has),
  // and deliberately *not* derived from `/model`'s form: a surface that parses a form
  // to find the models is reimplementing the command, and would break the day the
  // form grows a field. Levels travel with each model because that is the pair the
  // picker shows — asking for them separately is a second chance to disagree.
  if (req.method === "GET" && api === "/api/models") {
    if (token && req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      return true;
    }
    const models = await seam.models();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        models: models.map((model) => ({
          provider: model.provider,
          id: model.id,
          key: modelKey({ provider: model.provider, modelId: model.id }),
          label: model.label,
          levels: model.thinkingLevels ?? [],
        })),
      }),
    );
    return true;
  }

  // "New chat": a conversation nobody has named yet, created from the default
  // model. The client navigates to /<id>/ afterwards.
  //
  // An optional `{ query }` body turns it into a **search**: the same conversation,
  // with the query as its first message, phrased so the agent reaches for the
  // `transcript-search` skill. The search is not an endpoint of its own because it
  // is not a thing of its own — it is a conversation, and the pane that reads
  // conversations is the one that shows the answer (§plan: agentic search).
  //
  // The chat key says which: `web:search:<uuid>` for a search, `web:<uuid>` for a
  // plain new chat. The key is the one durable, listable field a conversation
  // carries before it has a title, so it is where a surface records *how* a
  // conversation began — the same job `spaces/<space>/<threadKey>` does for a
  // thread a cron job opened. It is deliberately not the origin stamp: that names
  // the process that submitted (`webui`, and the Chat painter compares against it),
  // while this names the kind of conversation, and a search started from Chat
  // would have to say both.
  if (req.method === "POST" && api === "/api/conversations") {
    let query = "";
    if (req.headers["content-length"] !== undefined || req.headers["transfer-encoding"] !== undefined) {
      const body = await readBody(req, MAX_QUERY_BYTES);
      if (body === null) {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "request body too large" }));
        return true;
      }
      try {
        const parsed = body.trim() === "" ? {} : (JSON.parse(body) as { query?: unknown });
        query = typeof parsed.query === "string" ? parsed.query.trim() : "";
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid JSON body" }));
        return true;
      }
    }
    const name = `${WEB_CHAT_KEY_PREFIX}${query === "" ? "" : `${WEB_SEARCH_TAG}:`}${randomUUID()}`;
    const created = await seam.create(name, { model });
    // The conversation is made first and stays made even if the message is refused: an
    // empty one in the index is recoverable, a search that silently did nothing is not.
    // The page navigates to it either way, so the refusal shows where the answer would.
    // The opening message carries the search label as well as the key, so both ways of
    // asking are answerable: "is this conversation a search" (key) and "was this
    // message the one that started it" (origin).
    const sent =
      query === ""
        ? undefined
        : await webSubmit(
            handleOptions,
            created.conversationId,
            searchPrompt(query),
            "steer",
            [],
            WEBUI_SEARCH_ORIGIN,
          );
    res.writeHead(201, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ...toJson(created),
        ...(sent === undefined ? {} : { submitted: sent.ok }),
        ...(sent !== undefined && !sent.ok ? { error: sent.error } : {}),
      }),
    );
    return true;
  }

  const events = /^\/api\/c\/(\d+)\/events$/.exec(api);
  if (req.method === "GET" && events) {
    const conversationId = Number(events[1]);
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      // No CORS: the page is served from this origin only.
    });
    // Node does not put headers on the wire until the first write or an explicit
    // flush. Without this, a conversation whose first frame is slow (idle threads,
    // where nothing arrives to flush) leaves the browser waiting for headers that
    // exist only in memory — the page showed a blank pane for exactly this reason.
    res.flushHeaders();
    // And a first byte now, so the headers are actually on the wire rather than
    // waiting for the first frame.
    res.write(": stream open\n\n");
    let alive = true;
    const client = {
      open: alive,
      send(event: string, data: unknown) {
        if (!alive) return;
        try {
          // Answer frames carry the raw text *and* its rendering. Rendering here
          // rather than in the page is deliberate: our renderer escapes every
          // byte before emitting a tag, so the HTML the pane assigns cannot
          // contain a script — and this origin can submit messages, so an
          // injected one could drive tools.
          // Both halves of the live turn are rendered here, for the same reason:
          // our renderer escapes every byte before emitting a tag, so the HTML the
          // pane assigns cannot contain a script, and this origin can submit
          // messages. `turnHtml` is the part already said; `html` is the message in
          // flight. Rendering only the latter was why a turn's earlier paragraphs
          // could not be shown while it went on to the next one.
          const turn = event === "text" ? (data as { turn?: unknown }).turn : undefined;
          const payload =
            event === "text" && typeof (data as { text?: unknown }).text === "string"
              ? {
                  ...(data as object),
                  html: renderMarkdown((data as { text: string }).text, WEB_RENDER_OPTIONS),
                  ...(typeof turn === "string" && turn !== ""
                    ? { turnHtml: renderMarkdown(turn, WEB_RENDER_OPTIONS) }
                    : {}),
                }
              : data;
          res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
        } catch {
          alive = false;
        }
      },
    };
    // A comment line keeps proxies from closing an idle stream.
    const keepalive = setInterval(() => {
      if (!alive) return;
      try {
        res.write(": keepalive\n\n");
      } catch {
        alive = false;
      }
    }, 15_000);
    const handle = await attachWebClient(handleOptions, conversationId, client);
    req.on("close", () => {
      alive = false;
      clearInterval(keepalive);
      handle.close();
    });
    return true;
  }

  // The live state, as one answer, for a page that has just reconnected.
  //
  // A stream's frames are *deltas* — a frame is only sent when the live text changed — so a stream that
  // opens on a turn which said nothing since the last viewer left draws nothing at all. The first frame
  // is the snapshot, but it reaches the page only if the page is still holding the stream that sent it;
  // a reconnect that races the old stream's last frame is the case this route exists for. It is the same
  // shape a `text` frame carries, rendered the same way, so the page applies it with the same function.
  const state = /^\/api\/c\/(\d+)\/events\/state$/.exec(api);
  if (req.method === "GET" && state) {
    const conversationId = Number(state[1]);
    const view = await seam.snapshot(conversationId);
    if (view === undefined) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: `no such conversation: ${state[1]}` }));
      return true;
    }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(
      JSON.stringify({
        text: view.liveText,
        ...(view.turnText ? { turn: view.turnText, turnHtml: renderMarkdown(view.turnText, WEB_RENDER_OPTIONS) } : {}),
        html: renderMarkdown(view.liveText, WEB_RENDER_OPTIONS),
        busy: view.busy,
      }),
    );
    return true;
  }

  /**
   * A report from the page: something broke in a browser the server cannot open.
   *
   * The same idea as `/apps/<conv>/<app>/report`, addressed by the conversation instead of by an
   * app -- because the things worth reporting include failures *of* the app and of the page that
   * framed it, neither of which can name a working app directory. `kind` says what happened, and
   * it is the one field the route will not invent: it names the file, the log line, and (later)
   * whether the report is worth a turn.
   *
   * Store-only is the default. A kind nobody named in configuration is evidence and a log line and
   * goes no further -- the same rule an app gets from `autoSubmit`, expressed as configuration.
   */
  const convReport = /^\/api\/c\/(\d+)\/report$/.exec(api);
  if (req.method === "POST" && convReport) {
    // Same guard as `/message`: when a token is configured the page is not the only possible
    // caller, and a write route that skips the check is a hole beside one that has it.
    if (token && req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      return true;
    }
    const conv = Number(convReport[1]);
    const kind = (url.searchParams.get("kind") ?? "").trim();
    // A kind becomes a directory listing and a log line: bound it so it cannot traverse, cannot be
    // empty, and reads the same everywhere it appears.
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(kind)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "kind is required and must be a slug" }));
      return true;
    }
    const dir = options.reportsDirFor?.(conv);
    if (dir === undefined) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "no such conversation" }));
      return true;
    }
    const body = await readBody(req, 8 * 1024);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "report too large" }));
      return true;
    }
    const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 6)}.json`;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(nodePath.join(dir, name), body);
    } catch (error) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: `could not store the report: ${(error as Error).message}` }));
      return true;
    }
    // The log line matters as much as the file: it is what an operator or an agent already
    // tailing sees, without knowing to go looking in a reports directory.
    options.log?.info(`[web] conversation ${conv}: report ${kind} stored as ${name}`);
    res.writeHead(204).end();
    return true;
  }

  const send = /^\/api\/c\/(\d+)\/message$/.exec(api);
  if (req.method === "POST" && send) {
    if (token && req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      return true;
    }
    // Room for several images: base64 inflates by a third, and the cap below is
    // per image. The page caps the count before it sends; this is the backstop
    // for anything posting here directly.
    const body = await readBody(req, 24_000_000);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "request body too large" }));
      return true;
    }
    let text = "";
    let clipId = "";
    let requestId = "";
    let images: PastedImage[] = [];
    try {
      const parsed = JSON.parse(body) as {
        text?: unknown; images?: unknown; clipId?: unknown; requestId?: unknown;
      };
      text = typeof parsed.text === "string" ? parsed.text : "";
      // A name, and only a name: it becomes a path segment when the clip is looked up, so anything
      // with a slash or a dot-dot in it is not a clip id.
      clipId = typeof parsed.clipId === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(parsed.clipId)
        ? parsed.clipId
        : "";
      // The same shape, and the same reason: it is an idempotency key, and the host dedupes on it.
      requestId = typeof parsed.requestId === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(parsed.requestId)
        ? parsed.requestId
        : "";
      images = Array.isArray(parsed.images)
        ? parsed.images.flatMap((entry) => {
            const image = entry as { data?: unknown; mimeType?: unknown };
            if (typeof image.data !== "string" || typeof image.mimeType !== "string") return [];
            // An attached file is untrusted input, whether it came from the
            // clipboard or the file picker: refuse anything that is not an
            // image, and anything too big to send to a model.
            if (!image.mimeType.startsWith("image/")) return [];
            if (Buffer.byteLength(image.data, "base64") > MAX_WEB_IMAGE_BYTES) return [];
            return [{ data: image.data, mimeType: image.mimeType }];
          })
        : [];
      if (Array.isArray(parsed.images) && images.length !== parsed.images.length) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unsupported or oversized image" }));
        return true;
      }
      // Its own message, because it is the one refusal a person can act on
      // without knowing anything about bytes: send fewer pictures.
      if (images.length > MAX_WEB_IMAGES) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: `at most ${MAX_WEB_IMAGES} images per message` }));
        return true;
      }
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "invalid JSON body" }));
      return true;
    }
    const result = await webSubmit(
      handleOptions,
      Number(send[1]),
      text,
      "steer",
      images,
      undefined,
      clipId,
      requestId,
    );
    if (result.ok) {
      // Nothing is posted here any more. Chat learns about this turn the way it learns
      // about every turn: the painter reads the entry past its cursor and posts the
      // answer, quoting this prompt because the entry carries another surface's origin.
      // A second poster would be a second message, and "who submitted this" belongs in
      // the log either way.
      log.info(
        `[web] ${who.email ?? "anonymous"}: submitted to conversation ${send[1]} (submission ${result.submissionId})`,
      );
    }
    res.writeHead(result.ok ? 202 : 400, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
    return true;
  }

  // Slash commands. The page types `/status` and gets a *shape* back — text, a list, a choice, or a
  // form with several fields — which is the same vocabulary every surface renders, so a command added
  // here shows up in all of them without any of them knowing its name.
  const command = /^\/api\/c\/(\d+)\/commands$/.exec(api);
  if (req.method === "POST" && command) {
    if (token && req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      return true;
    }
    const body = await readBody(req, 64_000);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "request body too large" }));
      return true;
    }
    let text = "";
    let values: Record<string, string> = {};
    let preview = false;
    try {
      const parsed = JSON.parse(body) as { text?: unknown; values?: unknown; preview?: unknown };
      text = typeof parsed.text === "string" ? parsed.text : "";
      preview = parsed.preview === true;
      if (parsed.values && typeof parsed.values === "object") {
        // A form's answer, as strings. Anything else in there is not a value and is dropped rather
        // than passed on: the executor validates what it needs, so this only has to be the right
        // *shape*.
        for (const [key, value] of Object.entries(parsed.values as Record<string, unknown>)) {
          if (typeof value === "string") values[key] = value;
        }
      }
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "invalid JSON body" }));
      return true;
    }
    const conversationId = Number(command[1]);
    // Commands that change settings are keyed by the adapter's *name* for a conversation, so the
    // name has to come from the store rather than from the caller.
    const named = (await seam.list()).find((row) => row.conversationId === conversationId);
    if (!named) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: `no such conversation: ${conversationId}` }));
      return true;
    }
    let response;
    try {
      // The secret gate is decided where identity is: the same allow-list Chat uses, falling back to
      // the general one, so a single-user deployment needs no extra configuration. A reader the proxy
      // could not identify is refused rather than trusted.
      const secretUsers =
        (options.secretUsers ?? []).length > 0 ? options.secretUsers! : (options.allowedUsers ?? []);
      response = await runCommand(
        seam,
        {
          conversationId,
          name: named.name,
          surface: "webui",
          ...(who.email === undefined ? {} : { actor: who.email }),
          secretAllowed: who.email !== undefined && secretUsers.includes(who.email),
        },
        { text, values, preview },
      );
    } catch (error) {
      // A command failing is data, not a broken route: the surface shows the reason the same way it
      // shows any other text response.
      response = { kind: "text", text: `That did not work: ${(error as Error).message}` };
    }
    log.info(`[web] ${who.email ?? "anonymous"}: ${text.split(/\s+/)[0]} in conversation ${conversationId}`);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(response));
    return true;
  }

  // --- Review comments -----------------------------------------------------
  //
  // A comment is two things at once, and the order matters: a durable record
  // (so the review survives a restart) and a turn (so the agent can act on it).
  // The record is written first — losing the answer is recoverable, losing the
  // reviewer's words is not.
  // One pattern, matched once: the list and the create are the same path with different methods, and
  // compiling the same regex in two adjacent branches is how a missing method guard hides.
  const commentPath = /^\/api\/c\/(\d+)\/comments$/.exec(api);
  if (req.method === "GET" && commentPath) {
    const comments = await seam.comments(Number(commentPath[1]));
    if (comments === undefined) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: `no such conversation: ${commentPath[1]}` }));
      return true;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        comments.map((comment) => ({
          id: comment.id,
          file: comment.file,
          // Formatted here, so the page and the Chat message can never disagree about how a
          // comment is cited — and pointed at where the comment *is now*: a comment that moved
          // three sections down was still cited as `#L121`, so its link highlighted a line nobody
          // had commented on.
          address: currentAddress(comment, comment.positions),
          anchors: comment.anchors,
          // A picture's position. Present instead of `positions` for an image comment,
          // and carried to the page so a thread can show which part was pointed at.
          ...(comment.region === undefined ? {} : { region: comment.region }),
          ...(comment.quote === undefined ? {} : { quote: comment.quote }),
          text: comment.text,
          at: comment.at,
          ...(comment.author === undefined ? {} : { author: comment.author }),
          state: comment.state,
          resolved: comment.resolved === true,
          positions: comment.positions,
          // Where the lines went, when the revision that replaced them is known.
          // The page draws the note against that section instead of filing it under
          // "orphaned", which was the successful review being reported as a failure.
          ...(comment.successor === undefined ? {} : { successor: comment.successor }),
          replies: (comment.submissions ?? []).length,
        })),
      ),
    );
    return true;
  }

  if (req.method === "POST" && commentPath) {
    if (token && req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      return true;
    }
    const body = await readBody(req, 64_000);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "request body too large" }));
      return true;
    }
    let parsed: {
      file?: unknown;
      line?: unknown;
      endLine?: unknown;
      charStart?: unknown;
      charEnd?: unknown;
      quote?: unknown;
      occurrence?: unknown;
      /** A rectangle of a picture, in the picture's own pixels. See `normalizeRegion`. */
      region?: unknown;
      text?: unknown;
    };
    try {
      parsed = JSON.parse(body) as typeof parsed;
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "invalid JSON body" }));
      return true;
    }
    const conversationId = Number(commentPath[1]);
    if (typeof parsed.file !== "string" || parsed.file === "") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "missing file" }));
      return true;
    }
    if (typeof parsed.text !== "string" || parsed.text.trim() === "") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "empty comment" }));
      return true;
    }
    const number = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isFinite(value) ? value : undefined;
    const selection = {
      ...(number(parsed.line) === undefined ? {} : { line: number(parsed.line)! }),
      ...(number(parsed.endLine) === undefined ? {} : { endLine: number(parsed.endLine)! }),
      ...(number(parsed.charStart) === undefined ? {} : { charStart: number(parsed.charStart)! }),
      ...(number(parsed.charEnd) === undefined ? {} : { charEnd: number(parsed.charEnd)! }),
      ...(typeof parsed.quote === "string" && parsed.quote.trim() !== "" ? { quote: parsed.quote } : {}),
      ...(number(parsed.occurrence) === undefined ? {} : { occurrence: number(parsed.occurrence)! }),
      // Not trusted, and deliberately not checked here: the host normalises it against
      // the picture's own bounds, and a route that also clamped would be a second rule
      // to keep in step with the first.
      ...(parsed.region === undefined ? {} : { region: parsed.region as CommentRegion }),
    };
    const speaker = (who.email ?? "someone").split("@")[0]!;
    // **The repository is looked up here, once, and stored.** A person commenting in the viewer
    // selects a line in a file the conversation already lists, so the list says exactly which
    // file on disk that is — its absolute path. Passing only the key would leave a reader to
    // work out which repository the key belonged to on every later read, which is the cost this
    // field removes.
    const listed = await seam.artifacts(conversationId);
    const target = (listed ?? []).find((file) => file.key === parsed.file);
    // A file the conversation does not list has no repository here, so there is nothing to store.
    // It is passed through as an empty repo *rather than refused here*, so the refusal comes from
    // the host — which is where the rule lives, and which knows whether this deployment versions
    // artifacts at all. A route that answered 409 first would report the wrong reason for a
    // deployment that has no artifact list because it has no version control.
    const created = await seam.addComment(conversationId, {
      repo: target === undefined ? "" : target.root,
      // Relative to the repository, which is what the host stores and what `jj` reads from its
      // root. The list's absolute `path` is the file; its root is the repository the viewer keys.
      file: target === undefined
        ? parsed.file
        : nodePath.relative(target.root, target.path).split(nodePath.sep).join("/"),
      selection,
      text: parsed.text,
      author: speaker,
    });
    if ("error" in created) {
      // Not a 500: "this deployment does not version artifacts" is an ordinary
      // answer, and the page shows it next to the selection.
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: created.error }));
      return true;
    }

    // The turn. Rendered by the host's own rule for what a comment looks like to
    // a model, so the message and the review pane cannot drift apart.
    const path = options.artifactPath?.(conversationId, parsed.file) ?? parsed.file;
    // The host returns the comment it stored — anchors and resolved quote
    // included — so the message is worded from what was recorded, never from
    // what the request claimed.
    const stored = created.comment;
    const message = modelText({ ...stored, author: speaker }, { path });
    // A comment on part of a picture travels as *two parts*: the words that say which
    // file and which rectangle, and the rectangle itself, cut out of the file. The
    // words are the whole message for a model without image input, which is why they
    // never depend on the picture having been cropped successfully.
    //
    // The crop is best-effort. Unable to decode the file (an SVG, a `.png` that holds
    // text, a deployment without the image library) the comment is still sent, with a
    // sentence saying where to look — losing the attachment is recoverable, losing the
    // review is not.
    const crop =
      stored.region === undefined
        ? undefined
        : await seam
            .cropArtifactRegion(conversationId, stored.file, stored.region)
            .catch(() => undefined);
    const content =
      crop === undefined
        ? message
        : [
            { type: "text" as const, text: message },
            { type: "image" as const, data: crop.data, mimeType: crop.mimeType },
          ];
    const result = await seam.submit(conversationId, {
      content,
      whenBusy: "steer",
      // A review comment is words from the browser, whoever typed them.
      origin: "webui",
      // One comment, one turn: a double-click or a retry must not start two.
      requestId: `comment:${stored.id}`,
    });
    if ("error" in result) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: result.error, id: stored.id }));
      return true;
    }
    await seam.noteCommentSubmission(conversationId, stored.id, result.submissionId).catch(() => {});

    // A Chat reader cannot see the web pane, so the thread is told what is being
    // reviewed — with the address as a link into the viewer — and then the answer
    // follows it, in one message (see the submit path above).
    // Chat learns about this comment the same way it learns about any other turn: the
    // painter reads the entry and posts the answer, quoting the address this prompt
    // carries. There is no separate "tell Chat" step any more.
    log.info(`[web] ${who.email ?? "anonymous"}: commented on ${parsed.file} (submission ${result.submissionId})`);

    res.writeHead(201, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, id: stored.id, submissionId: result.submissionId }));
    return true;
  }

  const commentReply = /^\/api\/c\/(\d+)\/comments\/([^/]+)\/reply$/.exec(api);
  if (req.method === "POST" && commentReply) {
    if (token && req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      return true;
    }
    const conversationId = Number(commentReply[1]);
    const commentId = decodeURIComponent(commentReply[2]!);
    const body = await readBody(req, 64_000);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "request body too large" }));
      return true;
    }
    let text = "";
    try {
      text = (JSON.parse(body) as { text?: unknown }).text as string;
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "invalid JSON body" }));
      return true;
    }
    if (typeof text !== "string" || text.trim() === "" || text.length > MAX_COMMENT_CHARS) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "a reply needs text, under the length limit" }));
      return true;
    }
    const stored = (await seam.comments(conversationId))?.find((candidate) => candidate.id === commentId);
    if (!stored) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "no such comment" }));
      return true;
    }
    // A reply is a follow-up in the same thread, so it names the comment it
    // belongs to — the model sees the address again and knows what it is about.
    const path = options.artifactPath?.(conversationId, stored.file) ?? stored.file;
    const reply = `${modelText(stored, { path })}\n\n(reply from ${(who.email ?? "someone").split("@")[0]})\n\n${text.trim()}`;
    const result = await seam.submit(conversationId, {
      content: reply,
      whenBusy: "followUp",
      origin: "webui",
    });
    if ("error" in result) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: result.error }));
      return true;
    }
    await seam.noteCommentSubmission(conversationId, commentId, result.submissionId).catch(() => {});
    // Mirrored by the painter like any other turn: a comment that starts a turn is a submission, and
    // the painter is the only mouth.
    res.writeHead(202, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, submissionId: result.submissionId }));
    return true;
  }

  const commentThread = /^\/api\/c\/(\d+)\/comments\/([^/]+)\/thread$/.exec(api);
  if (req.method === "GET" && commentThread) {
    const replies = await seam.commentThread(Number(commentThread[1]), decodeURIComponent(commentThread[2]!));
    if (replies === undefined) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "no such comment" }));
      return true;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        replies.map((reply) => ({
          kind: reply.kind,
          ...(reply.submissionId === undefined ? {} : { submissionId: reply.submissionId }),
          ...(reply.at === undefined ? {} : { at: reply.at }),
          ...(reply.author === undefined ? {} : { author: reply.author }),
          text: reply.text,
          html: renderMarkdown(reply.text),
        })),
      ),
    );
    return true;
  }

  const commentResolve = /^\/api\/c\/(\d+)\/comments\/([^/]+)\/resolve$/.exec(api);
  if (req.method === "POST" && commentResolve) {
    if (token && req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      return true;
    }
    const body = await readBody(req, 4096);
    let resolved = true;
    if (body !== null && body.trim() !== "") {
      try {
        const parsed = JSON.parse(body) as { resolved?: unknown };
        if (typeof parsed.resolved === "boolean") resolved = parsed.resolved;
      } catch {
        // A body-less resolve is the common case; a malformed one resolves too.
      }
    }
    const result = await seam.resolveComment(
      Number(commentResolve[1]),
      decodeURIComponent(commentResolve[2]!),
      resolved,
    );
    // Two answers, and they are different: an id that names no comment is a refusal with a reason,
    // and a request that closed nothing because the thread was already closed is a successful
    // no-op. Answering 404 to both is how a typo and a no-op became indistinguishable here.
    if ("error" in result) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: result.error }));
      return true;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, changed: result.changed, id: result.id, resolved }));
    return true;
  }

  return false;
}

/**
 * A request body as text, or `null` when it is too large.
 *
 * Kept as a thin adapter over `shared/serve-routes.ts` because the pane's routes treat "too large" as
 * the only refusal a body can produce (they parse JSON themselves and answer 400 for that); the shared
 * reader is where the reading and the cap live, and it distinguishes what the *protocol* needs to
 * distinguish.
 */
export async function readBody(req: http.IncomingMessage, maxBytes: number): Promise<string | null> {
  const body = await readBodyShared(req, maxBytes);
  return body.ok ? body.text : null;
}
