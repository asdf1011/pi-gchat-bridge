/**
 * The page as an installable app.
 *
 * Two things are worth pinning, and they are the two ways this can be wrong
 * without anybody noticing:
 *
 *   1. **The manifest's roots match the mount.** The page works at `/web/`, at
 *      `/pi/web/` behind a prefix-keeping proxy, and at `/` when the proxy strips
 *      the prefix. A manifest with the wrong `start_url` installs an icon that opens
 *      the wrong place, and nothing in a browser test would fail — the page itself
 *      is fine.
 *   2. **The scopes are narrow.** `scope: "/"` on a deployment mounted at
 *      `/pi/web/` would claim the whole origin for the installed app, which is a
 *      security-shaped mistake (it captures navigation the app has no business
 *      capturing) and an ordinary one (it breaks every other thing on the host).
 *
 * The shape checks are deliberately about the *promise* the file makes — icons that
 * exist, colours that match the page — rather than about its bytes, so restyling the
 * app does not fail a test that was never about styling.
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { handleWebRequest, swScope } from "../src/web/routes.js";
import { WEB_ICON, WEB_PAGE } from "../src/web/sink.js";
import { mountRootOf } from "../src/web/manifest.js";
import type { SessionHost } from "../src/session-host/api.js";

/** No conversation is needed: the manifest is answered before anything asks the seam. */
const seam = {} as SessionHost;

interface Served {
  base: string;
  close(): Promise<void>;
}

/** A real socket, so the path is what a browser would send. */
async function serve(options: { artifactsBaseUrl?: string } = {}): Promise<Served> {
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const handled = await handleWebRequest(req, res, url, {
        seam,
        model: { provider: "p", modelId: "m" },
        who: {},
        ...(options.artifactsBaseUrl === undefined ? {} : { artifactsBaseUrl: options.artifactsBaseUrl }),
      });
      if (!handled) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "not found" }));
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface Manifest {
  id: string;
  name: string;
  short_name: string;
  start_url: string;
  scope: string;
  display: string;
  display_override?: string[];
  theme_color: string;
  icons: { src: string; sizes: string; type: string; purpose?: string }[];
}

async function manifestAt(base: string, path: string): Promise<Manifest> {
  const response = await fetch(`${base}${path}`);
  assert.equal(response.status, 200, path);
  return (await response.json()) as Manifest;
}

test("the manifest is served wherever the page is mounted, with that mount's roots", async () => {
  const served = await serve();
  try {
    // One case per deployment shape: the mount itself, behind a prefix that is
    // kept, and a bare root. Each must scope the app to where it actually lives.
    const cases: [string, string][] = [
      ["/web/manifest.webmanifest", "/web/"],
      ["/pi/web/manifest.webmanifest", "/pi/web/"],
      ["/manifest.webmanifest", "/"],
    ];
    for (const [path, root] of cases) {
      const manifest = await manifestAt(served.base, path);
      assert.equal(manifest.start_url, root, path);
      assert.equal(manifest.scope, root, path);
      // Same root as the id, so a later change to start_url is not a second app.
      assert.equal(manifest.id, root, path);
      // Every icon is on the same mount, which is why they are built from the root
      // rather than written down.
      assert.deepEqual(
        manifest.icons.map((icon) => icon.src).sort(),
        [
          `${root}favicon.svg`,
          `${root}icon-192.png`,
          `${root}icon-512.png`,
          `${root}icon-maskable-192.png`,
          `${root}icon-maskable-512.png`,
        ].sort(),
        path,
      );
    }
  } finally {
    await served.close();
  }
});

test("a scope wider than the mount is never claimed", async () => {
  const served = await serve();
  try {
    const manifest = await manifestAt(served.base, "/pi/web/manifest.webmanifest");
    // The narrow claim is the whole point: "standalone" for the app, and the rest
    // of the origin left alone.
    assert.notEqual(manifest.scope, "/");
    assert.ok(manifest.scope.startsWith("/pi/web"), manifest.scope);
  } finally {
    await served.close();
  }
});

test("the manifest is a complete install, not a hint", async () => {
  const served = await serve();
  try {
    const response = await fetch(`${served.base}/web/manifest.webmanifest`);
    // The type a manifest must be served with; browsers refuse `application/json`.
    assert.match(response.headers.get("content-type") ?? "", /application\/manifest\+json/);
    // Revalidated rather than reused: the bytes differ per mount, so a shared
    // cache keyed on path alone would hand one deployment's roots to another.
    assert.match(response.headers.get("cache-control") ?? "", /no-cache/);
    assert.match(response.headers.get("etag") ?? "", /^"[0-9a-f]{12}"$/);

    const manifest = (await response.json()) as Manifest;
    // `standalone` is the frameless window. It is also named in `display_override`,
    // which Chrome reads first: a fallback there is what keeps a container that cannot
    // go frameless (an in-app browser, a side panel) installing at all instead of
    // opening a tab.
    assert.deepEqual(manifest.display_override, ["standalone", "minimal-ui"]);
    // What browsers require before offering to install: a name, a display mode
    // other than the default, a start URL in scope, and an icon that will parse.
    assert.ok(manifest.name.length > 0);
    assert.ok(manifest.short_name.length > 0);
    assert.equal(manifest.display, "standalone");
    // A raster icon *and* the SVG. Chrome will not rasterise an SVG for a launcher icon, so a
    // manifest without one is not installable on Android however correct the rest is — which is
    // exactly the failure "This app cannot be installed" beside this manifest.
    const pngs = manifest.icons.filter((icon) => icon.type === "image/png");
    // Two of each size: the ordinary tile and the maskable one. A single icon marked
    // `any maskable` is the usual shortcut and it is wrong — the maskable promise is about a
    // safe zone the ordinary drawing does not keep.
    assert.deepEqual(
      pngs.map((icon) => `${icon.sizes} ${icon.purpose}`).sort(),
      ["192x192 any", "192x192 maskable", "512x512 any", "512x512 maskable"],
    );
    assert.equal(manifest.icons.filter((icon) => icon.type === "image/svg+xml").length, 1);
    for (const icon of manifest.icons) {
      assert.doesNotMatch(icon.src, /^https?:|^\/\//, icon.src);
    }

    // Every icon is served, with the type it claims: an icon that 404s is an app that
    // installs with a blank tile, and a PNG served as text/html is one that does not
    // decode at all.
    const svg = manifest.icons.find((icon) => icon.type === "image/svg+xml")!;
    const icon = await fetch(`${served.base}${svg.src}`);
    assert.equal(icon.status, 200, svg.src);
    assert.equal(await icon.text(), WEB_ICON);
    for (const png of pngs) {
      const response = await fetch(`${served.base}${png.src}`);
      assert.equal(response.status, 200, png.src);
      assert.equal(response.headers.get("content-type"), "image/png");
      const [width, height] = png.sizes.split("x").map(Number);
      const bytes = Buffer.from(await response.arrayBuffer());
      // A real PNG, of the size the manifest claims: Chrome trusts the number, so a wrong one
      // is an install with a blurry or squashed tile.
      assert.equal(bytes.subarray(1, 4).toString("latin1"), "PNG", png.src);
      assert.equal(bytes.readUInt32BE(16), width, `${png.src} width`);
      assert.equal(bytes.readUInt32BE(20), height, `${png.src} height`);
    }
  } finally {
    await served.close();
  }
});

test("the manifest's theme is the page's light theme", async () => {
  const served = await serve();
  try {
    const manifest = await manifestAt(served.base, "/web/manifest.webmanifest");
    // Two places draw this colour, not three: the manifest's theme and the page's theme-color
    // meta. The icon used to be the third — its crust was the theme colour, so a tapped icon led
    // to a splash in its own colour. That changed deliberately: the crust red painted a band
    // across the top of the installed app, above a header that already names the conversation,
    // so the status bar became the page's own chrome colour and the accent stayed on the icon.
    // Asserting the icon matches would now be asserting the bug back.
    //
    // The page carries *two* theme-color metas, one per colour scheme, while the manifest can
    // hold only one: a manifest is read before any stylesheet, so it states the light value and
    // a dark-mode install gets a light splash rather than a flicker. So the assertion is that
    // the manifest's colour is the page's light one — not that there is only one tag. Matching
    // the bare form only made this pass on a page that predated dark mode.
    assert.match(WEB_PAGE, new RegExp(`<meta name="theme-color" content="${manifest.theme_color}"[^>]*>`));
    // And it is the *light* meta, so a dark-scheme install does not get a white splash from a
    // manifest that never saw the preference.
    assert.match(WEB_PAGE, new RegExp(`content="${manifest.theme_color}" media="\\(prefers-color-scheme: light\\)"`));
    // The icon is still cherry crust: the accent lives there and nowhere else.
    assert.match(WEB_ICON.toLowerCase(), /#a51f34/);
  } finally {
    await served.close();
  }
});

test("the page keeps its content out from under a frameless window's system bars", async () => {
  const served = await serve();
  try {
    const page = await (await fetch(`${served.base}/web/`)).text();
    // `viewport-fit=cover` is what lets the page paint under the status bar in an
    // installed app. The padding that uses the resulting insets has to be there too:
    // cover without it puts the header under the clock.
    assert.match(page, /<meta name="viewport" content="[^"]*viewport-fit=cover/);
    assert.match(page, /env\(safe-area-inset-top/);
  } finally {
    await served.close();
  }
});

test("the page names the manifest relatively, after the base", async () => {
  const served = await serve();
  try {
    const page = await (await fetch(`${served.base}/web/`)).text();
    // Relative for the same reason the icon is: a leading slash would point at the
    // proxy's root and install an app for a document that is not this one.
    //
    // Credentialed, because the deployment is behind Cloudflare Access and an uncredentialed
    // fetch is answered with a 302 to the login page -- which Chrome reads as "no manifest".
    assert.match(page, /<link rel="manifest" href="manifest\.webmanifest" crossorigin="use-credentials">/);
    assert.doesNotMatch(page, /rel="manifest" href="\//);
    // After <base>, because a base href only rebinds the links that follow it.
    assert.ok(page.indexOf('<base href="">') < page.indexOf('rel="manifest"'));
  } finally {
    await served.close();
  }
});

test("the page carries what iOS needs, because the manifest is not enough there", async () => {
  const served = await serve();
  try {
    const page = await (await fetch(`${served.base}/web/`)).text();
    // Safari installs from the share sheet and ignores the manifest for display
    // mode, so a home-screen icon is a bookmark unless these say otherwise.
    assert.match(page, /<meta name="apple-mobile-web-app-capable" content="yes">/);
    assert.match(page, /<meta name="apple-mobile-web-app-title" content="pi">/);
    // The icon iOS rasterises. It is the same SVG as the tab icon, which iOS does
    // accept for apple-touch-icon; declaring nothing would get a screenshot of the
    // page instead.
    assert.match(page, /<link rel="apple-touch-icon" href="favicon\.svg">/);
  } finally {
    await served.close();
  }
});

test("an installed app still gets the page's CSP and its no-store", async () => {
  const served = await serve();
  try {
    // The landing document of a standalone window is the same document, so the
    // barriers around it must not have been traded away for installability.
    for (const path of ["/web/", "/7/"]) {
      const response = await fetch(`${served.base}${path}`);
      assert.match(response.headers.get("cache-control") ?? "", /no-store/, path);
      assert.match(response.headers.get("content-security-policy") ?? "", /img-src 'self' data:/, path);
    }
  } finally {
    await served.close();
  }
});

test("the service worker caches nothing, so there is no stale shell to serve", async () => {
  // This test used to assert there was *no* worker at all, on the grounds that an installed pane
  // has no offline story worth caching and a worker would add an update protocol on top of the
  // `pageVersion` reload the page already does. Both halves of that are still true, and Chrome
  // does not care: it will not offer to install an app without a worker that has a `fetch`
  // handler, so every other install condition being met still left "This app cannot be installed".
  //
  // The compromise is a worker that satisfies the check and caches nothing. What that rules out
  // is the failure the original test was guarding: a cached shell outliving a deploy.
  const served = await serve();
  try {
    const body = await (await fetch(`${served.base}/sw.js`)).text();
    // No cache API, and no `respondWith`: a request the worker does not answer goes to the
    // network exactly as it would without a worker at all.
    assert.doesNotMatch(body, /caches\.(open|match|add)/, "the worker must not cache anything");
    assert.doesNotMatch(body, /respondWith/, "and must not intercept a request");
    // It still has to listen, because that listener is the install criterion.
    assert.match(body, /addEventListener\("fetch"/);
  } finally {
    await served.close();
  }
});

test("the mount root agrees with the page's own idea of it", () => {
  // The server and the page must resolve the same deployment to the same root, or
  // the manifest would scope the app somewhere the page never resolves URLs to.
  assert.equal(mountRootOf("/web/"), "/web/");
  assert.equal(mountRootOf("/web"), "/web/");
  assert.equal(mountRootOf("/pi/web/"), "/pi/web/");
  assert.equal(mountRootOf("/7/"), "/");
  assert.equal(mountRootOf("/pi/web/7/"), "/pi/web/");
  assert.equal(mountRootOf("/manifest.webmanifest"), "/");
  assert.equal(mountRootOf("/pi/web/manifest.webmanifest"), "/pi/web/");  // A path that is not a page is not a mount either: nothing serves the app there,
  // so there is no root to install it at.
  assert.equal(mountRootOf("/nonsense"), undefined);
});

test("the artifact origin is the one host the page may load an image from", async () => {
  // The comment composer previews the crop a selection will send, and that crop is served
  // by the artifact origin — a different host. Without this the preview loads and paints
  // nothing (`naturalWidth` 0), which is how the gap was found: a PDF's page crop is the
  // visible picture, so a broken preview is a broken comment.
  //
  // The allowance is exactly that origin and nothing more: no script, no frame, no
  // connect. And a deployment with no artifact viewer keeps the original, narrowest form.
  const withArtifacts = await serve({ artifactsBaseUrl: "https://artifacts.example" });
  try {
    const csp = (await fetch(`${withArtifacts.base}/7/`)).headers.get("content-security-policy") ?? "";
    assert.match(csp, /img-src 'self' data: https:\/\/artifacts\.example;/, csp);
    // Still closed everywhere else, and the whole origin is named — not a path, which a
    // crop URL (a key, a page and a region) could not fit inside.
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /base-uri 'self'/);
    assert.doesNotMatch(csp, /script-src[^;]*artifacts/);
    assert.doesNotMatch(csp, /connect-src/);
  } finally {
    await withArtifacts.close();
  }

  const without = await serve();
  try {
    const csp = (await fetch(`${without.base}/7/`)).headers.get("content-security-policy") ?? "";
    assert.match(csp, /img-src 'self' data:;/, "no allowance nobody can use");
  } finally {
    await without.close();
  }
});

test("an artifact base that is not a URL is ignored rather than breaking img-src", async () => {
  // A malformed source expression makes the browser drop the whole directive, which would
  // fall back to `default-src` and quietly change what the page may load. Saying nothing
  // is the safe failure.
  const served = await serve({ artifactsBaseUrl: "not a url" });
  try {
    const csp = (await fetch(`${served.base}/7/`)).headers.get("content-security-policy") ?? "";
    assert.match(csp, /img-src 'self' data:;/, csp);
  } finally {
    await served.close();
  }
});

test("a conversation's manifest is the app's manifest, not the conversation's", async () => {
  const served = await serve();
  try {
    // Installed from a conversation page, the manifest used to declare `scope: "/94471/"` and an
    // `id` naming that conversation -- so Chrome offered an app for one conversation, and every
    // conversation installed as a *separate* app with the same name. `mountRootOf` stripped the
    // conversation id from a page path but not from a manifest path, because
    // `/94471/manifest.webmanifest` does not end in a digit.
    const fromConversation = await (await fetch(`${served.base}/94471/manifest.webmanifest`)).json();
    const fromIndex = await (await fetch(`${served.base}/manifest.webmanifest`)).json();
    assert.equal(fromConversation.scope, "/", "the app is the deployment, not one conversation");
    assert.equal(fromConversation.id, "/", "and it has one identity, however it was installed");
    assert.equal(fromConversation.start_url, "/", "opening it lands on the conversation list");
    assert.deepEqual(fromConversation, fromIndex, "the same manifest wherever it is asked for");
  } finally {
    await served.close();
  }
});

test("the service worker is served from the mount root, uncached", async () => {
  const served = await serve();
  try {
    // Chrome on Android will not offer to install the app without a worker that has a `fetch`
    // handler; without one the page said "This app cannot be installed" everywhere it mattered.
    // Served for a conversation page too, because that is where the install prompt is actually
    // pressed -- and a worker's scope is its own directory, so it has to come from the root.
    for (const path of ["/sw.js", "/94471/sw.js"]) {
      const response = await fetch(`${served.base}${path}`);
      assert.equal(response.status, 200, `${path} is served`);
      // `application/javascript` is obsolete, and a worker with an unrecognised type is refused.
      assert.match(response.headers.get("content-type") ?? "", /^text\/javascript/);
      // A stale worker outlives a deploy in a way nothing else here does.
      assert.equal(response.headers.get("cache-control"), "no-store");
      const body = await response.text();
      assert.match(body, /addEventListener\("fetch"/, "it has the handler Chrome looks for");
    }

    // The page registers it, relatively, for the same reason every other URL here is relative.
    const page = await (await fetch(`${served.base}/94471/`)).text();
    // Matched loosely because the call is chained onto logging: what matters is the URL it
    // resolves through `rel`, not how the promise is continued.
    assert.match(page, /serviceWorker\s*\n?\s*\.register\(rel\('sw\.js'\)\)/);
  } finally {
    await served.close();
  }
});

test("a mounted instance's worker is scoped to its mount, not to the origin", async () => {
  // `/apps/dev/sw.js` must claim `/apps/dev/`: scoped to `/` it would control the primary page
  // from the dev instance, which is the opposite of what a separate instance is for.
  assert.equal(swScope("/sw.js"), "/");
  assert.equal(swScope("/94471/sw.js"), "/", "a conversation is not a scope");
  assert.equal(swScope("/pi/web/sw.js"), "/pi/web/");
  assert.equal(swScope("/apps/dev/sw.js"), "/apps/dev/");
});
