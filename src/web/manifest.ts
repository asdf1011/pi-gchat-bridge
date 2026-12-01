/**
 * The page as an installable app.
 *
 * There is no service worker here, and that is a decision rather than an omission.
 * An installed pane is the *same conversation* as the Chat thread, so it is worth
 * nothing offline: no history to page, no message to submit, no model to answer.
 * A worker would therefore exist only to serve a shell that cannot do anything,
 * while adding the one part of this front end that can go stale behind a version
 * check the page already has (`api/environment` → `pageVersion`). What makes it an
 * app is the manifest plus the iOS meta tags; a brief offline window is covered by
 * the HTTP cache instead (see `web-host.ts`), which has no update protocol to get
 * wrong.
 *
 * The icons are the one part that has to be raster as well as vector: Chrome takes an
 * installed app's launcher icon from the manifest and will not rasterise an SVG for it, so
 * an SVG-only manifest is offered as a plain shortcut ("This app cannot be installed") on
 * Android however correct everything else is. `icon-192.png` and `icon-512.png` are rendered
 * from `icon.svg`, `icon-maskable-*.png` from `icon-maskable.svg`, and all are served beside
 * it; the SVG stays, for the browsers that prefer it.
 *
 * The manifest is generated per request instead of being a file, for the same
 * reason every URL in the page is relative: the page may be mounted at `/web/`,
 * at `/pi/web/` behind a proxy that keeps its prefix, or at `/` when the proxy
 * strips it. A static `manifest.json` can only name one of those roots, so its
 * `start_url` and `scope` would be wrong on the other two deployments — and a
 * wrong `start_url` means the installed icon opens the wrong place.
 */
import { createHash } from "node:crypto";

/** Everything a manifest has to be able to say about this deployment. */
export interface ManifestInput {
  /** The mount root the page was served from: "/", "/pi/", and so on. Ends in "/". */
  root: string;
  /** The icon, same-origin and mount-relative. */
  icon: string;
  /**
   * The rasterised icons, same-origin and mount-relative, keyed by the size they are.
   *
   * Passed in rather than derived, because the size is the file's identity here: a manifest
   * claims a size and the browser trusts it, so a wrong number is an install that renders a
   * blurry icon.
   */
  pngIcons?: { src: string; size: number; maskable?: boolean }[];
  /** Whether the app was installed from the origin root, which decides its name. */
  bare?: boolean;
}

/**
 * The mount root, recovered from the request path.
 *
 * The same three shapes `mountRoot()` in the page accepts, because the server and
 * the client must agree on where the app lives: a conversation page (`/<id>/`), the
 * mount itself (`/web/`, `/pi/web/`), and the bare root a prefix-stripping proxy
 * forwards. Returns "" when the path is not one of them, which the caller treats as
 * "no manifest" rather than guessing a root and installing the app somewhere wrong.
 */
export function mountRootOf(pathname: string): string | undefined {
  // The manifest's own path first, then the conversation id, in that order. The other order was
  // the bug: `/94471/manifest.webmanifest` does not *end* in a conversation id, so the digit
  // strip never fired and the manifest declared `scope: "/94471/"` -- an app for one conversation,
  // with an `id` that differs per conversation, so every conversation installed as a separate app.
  if (pathname.endsWith("/manifest.webmanifest")) {
    const withoutManifest = pathname.slice(0, -"manifest.webmanifest".length);
    const conversation = /^(.*?)\d+\/?$/.exec(withoutManifest);
    if (conversation) return conversation[1];
    return withoutManifest === "" ? "/" : withoutManifest;
  }
  const conversation = /^(.*?)\d+\/?$/.exec(pathname);
  if (conversation) return conversation[1];
  if (/\/web\/?$/.test(pathname)) return pathname.replace(/\/?$/, "/");
  if (pathname === "/" || pathname === "") return "/";
  return undefined;
}

/**
 * The manifest for one mount.
 *
 * `display: standalone` rather than `minimal-ui`: this is a pane with its own
 * back button in the header, so browser chrome on top of it is a second set of
 * controls saying less. `start_url` is the mount root — the conversation index —
 * because installing is "put the app on my home screen", and which conversation
 * you were reading when you did so is not the app.
 *
 * `id` is pinned to the root explicitly. Without it the identity is `start_url`,
 * which is what it is anyway, but naming it means a later change to `start_url`
 * cannot silently install a second copy of the same app.
 */
export function webManifest(input: ManifestInput): string {
  const root = input.root.endsWith("/") ? input.root : `${input.root}/`;
  // `/pi/web/` on a shared host is not this app, and an icon called "pi bridge" there
  // says the origin serves the bridge when it serves other things too.
  const name = input.bare === false ? "pi" : "pi bridge";
  return JSON.stringify(
    {
      id: root,
      name,
      // Under a home-screen icon this is all that fits; it should be the product,
      // not the deployment's hostname.
      short_name: "pi",
      description: "Talk to the pi coding agent — the same conversations as Chat.",
      start_url: root,
      // Conversation pages are nested documents under the same mount, and the
      // artifact drawer lives on them. A narrow scope would make an installed app
      // open conversation links in a browser tab instead.
      scope: root,
      display: "standalone",
      // `standalone` first and only, because it is the mode that *has* no frame. Chrome
      // reads `display_override` ahead of `display`, so naming a fallback here is safe:
      // a container that cannot go frameless falls back to it rather than refusing the
      // install. A frame that survives this is drawn by the launcher or a wrapper around
      // the webview, outside the web contents, where no manifest can reach it.
      display_override: ["standalone", "minimal-ui"],
      orientation: "any",
      // The status bar and the splash: the page's own chrome colour, not the icon's crust red.
      //
      // It was the crust, so the icon and the status bar agreed — and the installed app opened
      // with a red band above a header that already names the conversation, which read as two
      // title bars. Chrome should look like the page it sits on; the accent stays on the icon.
      // The light value, because a manifest is read before any stylesheet and a splash that
      // flickers dark-then-light is worse than one that is simply wrong in dark mode.
      theme_color: "#ffffff",
      background_color: "#ffffff",
      lang: "en",
      icons: [
        // The PNGs are what makes this installable on Android. Chrome takes the launcher icon
        // from the manifest and will not rasterise an SVG for it, so a manifest listing only the
        // SVG gets "This app cannot be installed" while every other condition — start_url, scope,
        // display, a served manifest — is already satisfied.
        //
        // Two per size, and not one with `any maskable`: `maskable` promises the picture survives a
        // crop to a circle, which is only true of the variant drawn small on the crust colour.
        // Claiming it for the ordinary icon is the crust sliced off on a round launcher.
        ...(input.pngIcons ?? []).map((png) => ({
          src: png.src,
          sizes: `${png.size}x${png.size}`,
          type: "image/png",
          purpose: png.maskable === true ? "maskable" : "any",
        })),
        // SVG last: one file, sharp at every size, and the same bytes as the favicon so there is
        // nothing to keep in step. The sizes are declared because a manifest without one is not
        // installable, and `any` on an SVG means "ask the browser to scale it".
        { src: input.icon, sizes: "any", type: "image/svg+xml", purpose: "any" },
      ],
    },
    null,
    2,
  );
}

/**
 * A short fingerprint of the manifest as served.
 *
 * Not part of `pageVersion`: the page and the manifest change together only
 * sometimes, and a manifest nobody has installed should not force open panes to
 * reload. Kept here because a cache validator has to come from the bytes actually
 * sent, exactly as the page's does.
 */
export function manifestVersion(body: string): string {
  return createHash("sha256").update(body).digest("hex").slice(0, 12);
}
