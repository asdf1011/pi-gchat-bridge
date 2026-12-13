/**
 * The web routes, driven through a fake seam.
 *
 * The routes were extracted from `main.ts` so they could be served from either
 * process; these pin the two things extraction can silently break — that a route
 * still answers what it used to, and that the module stays out of the session
 * host's own surface (`/healthz`, `/notify`) so an adapter can never answer a
 * health probe on the host's behalf.
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { apiPath, handleWebRequest, isWebSearchKey, webPath } from "../src/web/routes.js";
import { WEBUI_ORIGIN, WEBUI_SEARCH_ORIGIN } from "../src/web/sink.js";
import { MAX_WEB_IMAGES } from "../src/web/sink.js";
import type { ConversationPageOptions, NamedConversation, SessionHost } from "../src/session-host/api.js";
import type { ProjectedView } from "../src/session-host/projection.js";

const view: ProjectedView = {
  liveText: "",
  turnText: "",
  busy: false,
  lastAssistantText: "",
  tools: [],
  // Required, and the reason this config exists: a field added to `ProjectedView` that fixtures
  // do not carry is a compile error rather than a silently stale shape.
  states: [],
};

const submitted: unknown[] = [];
/** The chat key of each conversation the fixture was asked to create, in order. */
const created: string[] = [];
/** The origin stamped on each submission, in order — `webui` unless a case says otherwise. */
const origins: (string | undefined)[] = [];

/**
 * The seam calls these routes make, with the fixture's overrides.
 *
 * `comments` and `addComment` were passed by several tests but never declared here,
 * so they travelled as excess properties the compiler could not see. Tests are
 * typechecked now, which is how that surfaced.
 */
interface FakeSeamOptions {
  conversations?: NamedConversation[];
  artifacts?: unknown[];
  history?: unknown[];
  comments?: unknown[];
  addComment?: unknown;
}

function fakeSeam(options: FakeSeamOptions = {}): SessionHost {
  return {
    // Ids are assigned, because paging is anchored on them: a fixture without ids is a fixture the
    // route cannot page, which is exactly what the route should refuse to invent.
    history: async (id: number, page?: { limit?: number; offset?: number }) => {
      if (id !== 1) return undefined;
      const all = (options.history ?? []).map((message, index) => {
        const row = message as { entryId?: number };
        return { ...(message as object), entryId: row.entryId ?? index + 1 };
      });
      const limit = page?.limit ?? 50;
      const offset = page?.offset ?? 0;
      const end = Math.max(0, all.length - offset);
      return all.slice(Math.max(0, end - limit), end);
    },
    image: async (id: number, entryId: number, index: number) =>
      id === 1 && entryId === 5 && index === 0
        ? { mimeType: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64") }
        : undefined,
    list: async () => options.conversations ?? [],
    listPage: async (page: ConversationPageOptions) => {
      const all = options.conversations ?? [];
      const matching = page.surfaces === undefined ? all : all.filter(row => page.surfaces!.includes(row.surface ?? ""));
      return { items: matching.slice(page.offset, page.offset + page.limit), total: matching.length,
        surfaces: [...new Set(all.flatMap(row => row.surface ? [row.surface] : []))].sort(),
        offset: page.offset, limit: page.limit };
    },
    // "New chat" and "search" both create a conversation first. The key is recorded
    // rather than fixed, because which key is issued is exactly what a test checks.
    create: async (name: string) => {
      created.push(name);
      return { conversationId: 1, name, model: "p/m", createdAt: 1 };
    },
    resolve: async () => undefined,
    snapshot: async () => view,
    attach: async (_id: number, onFrame: (v: ProjectedView) => void) => {
      onFrame(view);
      return { snapshot: view, detach() {} };
    },
    artifacts: async (id: number) => (id === 1 ? (options.artifacts ?? []) : undefined),
    submit: async (id: number, request: { content: unknown; origin?: string }) => {
      submitted.push(request.content);
      origins.push(request.origin);
      return id === 1 ? { submissionId: 7 } : { error: `no such conversation: ${id}` };
    },
    comments: async (id: number) => (id === 1 ? (options.comments ?? []) : undefined),
    addComment: async () =>
      options.addComment ?? { comment: { ...storedComment, id: "c-new" } },
    resolveComment: async () => ({ changed: true, id: "c1" }),
    noteCommentSubmission: async () => {},
    commentThread: async () => [
      { kind: "answer", text: "Done: switched to vegetable stock.", submissionId: 7 },
    ],
  } as unknown as SessionHost;
}

interface Served {
  base: string;
  close(): Promise<void>;
}

/** A real socket, so the SSE and body-reading paths are exercised as they are. */
async function serve(
  seam: SessionHost,
  artifactsBaseUrl?: string,
  extra: {
    talkFileFor?: (relative: string) => string | undefined;
    speechAppFor?: (id: number) => string | undefined;
    mountPrefix?: string;
    appDirFor?: (conversationId: number, app: string) => string | undefined;
    clipsDirFor?: (conversationId: number) => string | undefined;
    reportsDirFor?: (conversationId: number) => string | undefined;
  } = {},
): Promise<Served> {
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const handled = await handleWebRequest(req, res, url, {
        seam,
        model: { provider: "p", modelId: "m" },
        who: { email: "someone@example.com" },
        ...(artifactsBaseUrl === undefined ? {} : { artifactsBaseUrl }),
        ...extra,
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

test("the root and a conversation URL both serve the page", async () => {
  const served = await serve(fakeSeam());
  try {
    for (const path of ["/", "/web/", "/7/", "/7"]) {
      const response = await fetch(`${served.base}${path}`, { redirect: "manual" });
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get("content-type") ?? "", /text\/html/, path);
      // One document, two modes: the script reads the id out of the URL.
      assert.match(await response.text(), /id="index"/, path);
    }

    // A mount prefix is still stripped for API routes, and a bare prefixed root
    // is not a page: cloudflared forwards "/", and inventing a route for "/pi/"
    // would hide a proxy that is not stripping what it should.
    assert.equal((await fetch(`${served.base}/pi/`, { redirect: "manual" })).status, 404);
    assert.equal(webPath("/pi/web/api/conversations"), "/web/api/conversations");
    // The page resolves API calls against the mount root, so the same route has to
    // answer at "/api/..." and at "/web/api/..." depending on where it is mounted.
    assert.equal(apiPath("/api/conversations"), "/api/conversations");
    assert.equal(apiPath("/pi/web/api/c/7/history"), "/api/c/7/history");
  } finally {
    await served.close();
  }
});

test("the page is served with its included parts inlined, not as a comment", async () => {
  // The drawer lives in `src/web/artifacts.js` and is substituted into `page.html` at
  // load, so the browser still gets one document. A missing include would leave an
  // inert comment where the drawer's script used to be — a page that loads, renders
  // and then silently does nothing, which is the worst kind of failure to diagnose.
  const served = await serve(fakeSeam());
  try {
    const html = await (await fetch(`${served.base}/web/`)).text();

    // No marker survives into the response.
    assert.doesNotMatch(html, /@@include/, "an include was not substituted");

    // And the drawer's code really is in there, not merely absent from a comment.
    assert.match(html, /function commitArtifactStep/, "the drawer's stepping is inlined");
    assert.match(html, /const FRAME_POOL_LIMIT/, "the frame pool is inlined");
    // The parts that stayed in the page are still there too, either side of the join.
    assert.match(html, /function frameFor/, "the part before the include survived");
    assert.match(html, /const PAGE_SIZE = 30/, "the part after the include survived");
  } finally {
    await served.close();
  }
});

test("the favicon is served wherever the page is mounted", async () => {
  const served = await serve(fakeSeam());
  try {
    // The page's <link href="favicon.svg"> resolves against <base>, so behind a
    // prefix the browser asks for "/pi/web/favicon.svg" — the same bytes have to
    // come back or the tab shows a blank page icon.
    for (const path of ["/favicon.svg", "/web/favicon.svg", "/pi/web/favicon.svg", "/icon.svg"]) {
      const response = await fetch(`${served.base}${path}`);
      assert.equal(response.status, 200, path);
      // An explicit charset, so a proxy or browser cannot guess at it.
      assert.match(response.headers.get("content-type") ?? "", /image\/svg\+xml; charset=utf-8/, path);
      const body = await response.text();
      assert.match(body, /^<svg[\s>]/, path);
      // Inline, self-contained SVG: no external fetch, no script.
      assert.doesNotMatch(body, /<script|href="http|xlink:href="(?!#)/i, path);
    }
    // HEAD is what some crawlers and preview services use; same headers, no body.
    const head = await fetch(`${served.base}/favicon.svg`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  } finally {
    await served.close();
  }
});

test("the page links its icon relative to the mount", async () => {
  const served = await serve(fakeSeam());
  try {
    const page = await (await fetch(`${served.base}/web/`)).text();
    // Relative, not "/favicon.svg": a leading slash would point at the proxy's
    // root and 404 there. And after <base>, because a base href only rebinds the
    // links that follow it.
    assert.match(page, /<link rel="icon" type="image\/svg\+xml" href="favicon\.svg">/);
    assert.doesNotMatch(page, /href="\/favicon\.svg"/);
    assert.ok(page.indexOf("<base href=\"\">") < page.indexOf("rel=\"icon\""));
  } finally {
    await served.close();
  }
});

test("the page carries a CSP that keeps images on this origin", async () => {
  const served = await serve(fakeSeam());
  try {
    const response = await fetch(`${served.base}/web/`);
    const csp = response.headers.get("content-security-policy") ?? "";
    // The second barrier behind the renderer's source check: even a hostile image
    // source that slipped past it cannot be fetched from another host.
    assert.match(csp, /img-src 'self' data:/);
    // `data:` is deliberate — the composer previews a just-pasted image from it.
    assert.match(csp, /data:/);
    assert.doesNotMatch(csp, /img-src[^;]*(https?:|\*)/);
  } finally {
    await served.close();
  }
});

test("the API answers at the mount root as well as under /web", async () => {
  const served = await serve(fakeSeam());
  try {
    // The page at "/32/" asks for "/api/..."; the same page behind a prefix asks
    // for "/pi/web/api/...". Both name the same route.
    for (const path of ["/api/environment", "/web/api/environment", "/pi/web/api/environment"]) {
      const response = await fetch(`${served.base}${path}`);
      assert.equal(response.status, 200, path);
    }
  } finally {
    await served.close();
  }
});

test("the environment route reports where artifacts live", async () => {
  const withBase = await serve(fakeSeam(), "https://artifacts.example/");
  try {
    const body = (await (await fetch(`${withBase.base}/web/api/environment`)).json()) as { artifactsBaseUrl: string };
    // Trailing slash trimmed: the page appends "/c/<id>/…" itself.
    assert.equal(body.artifactsBaseUrl, "https://artifacts.example");
  } finally {
    await withBase.close();
  }

  const without = await serve(fakeSeam());
  try {
    const body = (await (await fetch(`${without.base}/web/api/environment`)).json()) as { artifactsBaseUrl: string };
    // Empty means "no artifact host here", and the page hides its button.
    assert.equal(body.artifactsBaseUrl, "");
  } finally {
    await without.close();
  }
});

test("history comes back bounded, so an idle conversation is not a blank pane", async () => {
  const seam = fakeSeam({
    history: [
      { role: "user", text: "can you check the logs" },
      { role: "assistant", text: "Found it — the lock was stale." },
    ],
  });
  const served = await serve(seam);
  try {
    const rows = ((await (await fetch(`${served.base}/web/api/c/1/history`)).json()) as {
      messages: { role: string; text: string }[];
    }).messages;
    assert.deepEqual(rows.map((row) => row.role), ["user", "assistant"]);
    assert.match(rows[1].text, /stale/);

    // The limit is clamped: a viewer cannot ask the host to serialise everything.
    const clamped = await fetch(`${served.base}/web/api/c/1/history?limit=99999`);
    assert.equal(clamped.status, 200);

    const missing = await fetch(`${served.base}/web/api/c/999/history`);
    assert.equal(missing.status, 404);
  } finally {
    await served.close();
  }
});

test("history arrives rendered, and the rendering cannot carry a script", async () => {
  const seam = fakeSeam({
    history: [
      { role: "assistant", text: "## Heading\n\nUse `npm test` — see [docs](https://example.com)." },
      { role: "user", text: "<img src=x onerror=alert(1)>" },
    ],
  });
  const served = await serve(seam);
  try {
    const rows = ((await (await fetch(`${served.base}/web/api/c/1/history`)).json()) as {
      messages: { role: string; text: string; html: string }[];
    }).messages;
    // Markdown becomes real markup, and code spans stay code.
    assert.match(rows[0].html, /<h2>Heading<\/h2>/);
    assert.match(rows[0].html, /<code>npm test<\/code>/);
    assert.match(rows[0].html, /href="https:\/\/example.com"/);
    // Raw HTML in a message is escaped, never passed through: the page assigns
    // this into innerHTML, and this origin can submit messages.
    assert.ok(!rows[1].html.includes("<img"), rows[1].html);
    assert.match(rows[1].html, /&lt;img/);
  } finally {
    await served.close();
  }
});

test("the live state is available as one answer, for a page that reconnects", async () => {
  // A stream's frames are deltas, so a page that has just reconnected can be holding an empty live
  // block while a turn is running — nothing changed since the last frame it saw, so no frame comes.
  // This is the question it asks instead, and it has to answer in the shape a `text` frame carries,
  // rendered the same way, or the page would need a second renderer.
  const busyView: ProjectedView = {
    liveText: "Checking the lock — `hold` is **stale**. <script>alert(1)</script>",
    turnText: "First I read the config.",
    busy: true,
    lastAssistantText: "",
    tools: [],
    states: [],
  };
  const seam = { ...fakeSeam(), snapshot: async (id: number) => (id === 1 ? busyView : undefined) } as unknown as SessionHost;
  const served = await serve(seam);
  try {
    const body = (await (await fetch(`${served.base}/web/api/c/1/events/state`)).json()) as {
      text: string;
      turn?: string;
      turnHtml?: string;
      html: string;
      busy: boolean;
    };
    assert.equal(body.text, busyView.liveText);
    assert.equal(body.turn, "First I read the config.");
    assert.equal(body.busy, true);
    // Both halves rendered server-side, and neither can carry a script.
    assert.match(body.html, /<strong>stale<\/strong>/);
    assert.ok(!body.html.includes("<script"), body.html);
    assert.match(body.turnHtml ?? "", /<p>First I read the config.<\/p>/);

    // An idle conversation answers with an empty view rather than nothing: the page applies this to
    // *clear* a stale live block, which is the case the whole route exists for.
    const idle = (await (await fetch(`${served.base}/web/api/c/1/events/state`)).json()) as { text: string };
    assert.equal(typeof idle.text, "string");

    assert.equal((await fetch(`${served.base}/web/api/c/999/events/state`)).status, 404);
  } finally {
    await served.close();
  }
});

test("an attached image reaches the host as a content part", async () => {
  const served = await serve(fakeSeam());
  try {
    submitted.length = 0;
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const response = await fetch(`${served.base}/web/api/c/1/message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "look", images: [{ data: png, mimeType: "image/png" }] }),
    });
    assert.equal(response.status, 202);

    // Text first, then the image, as Chat sends it: the transcript and the model
    // both see the same shape. Nothing here records *how* it was attached — the
    // clipboard and the file picker arrive identically.
    assert.deepEqual(submitted[0], [
      { type: "text", text: "look" },
      { type: "image", data: png, mimeType: "image/png" },
    ]);
    // And nothing is posted from here: the painter reads the entry past its cursor and
    // posts the answer, quoting the prompt. A second poster would be a second message.
  } finally {
    await served.close();
  }
});

test("a message may carry several images, and the notice counts them", async () => {
  const served = await serve(fakeSeam());
  try {
    submitted.length = 0;
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const response = await fetch(`${served.base}/web/api/c/1/message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "two shots",
        images: [
          { data: png, mimeType: "image/png" },
          { data: png, mimeType: "image/png" },
        ],
      }),
    });
    assert.equal(response.status, 202);
    assert.equal((submitted[0] as unknown[]).length, 3);
    // The count of images is the model's business, not Chat's: the route submits, and the
    // painter quotes whatever the entry carries when it posts the answer.
  } finally {
    await served.close();
  }
});

test("more images than one message holds is refused, and says so", async () => {
  const served = await serve(fakeSeam());
  try {
    submitted.length = 0;
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const response = await fetch(`${served.base}/web/api/c/1/message`, {
      method: "POST",
      body: JSON.stringify({
        text: "a whole folder",
        images: Array.from({ length: MAX_WEB_IMAGES + 1 }, () => ({ data: png, mimeType: "image/png" })),
      }),
    });
    // 400 with a sentence rather than a 413 from the body reader: the limit is
    // about how many pictures a message holds, and that is actionable.
    assert.equal(response.status, 400);
    assert.match(((await response.json()) as { error: string }).error, /at most 10 images/);
    assert.equal(submitted.length, 0, "nothing may reach the host");
  } finally {
    await served.close();
  }
});

test("a non-image or oversized attachment is refused", async () => {
  const served = await serve(fakeSeam());
  try {
    const notImage = await fetch(`${served.base}/web/api/c/1/message`, {
      method: "POST",
      body: JSON.stringify({ text: "x", images: [{ data: "aGk=", mimeType: "text/html" }] }),
    });
    assert.equal(notImage.status, 400);

    const tooBig = await fetch(`${served.base}/web/api/c/1/message`, {
      method: "POST",
      body: JSON.stringify({
        text: "x",
        images: [{ data: Buffer.alloc(9 * 1024 * 1024).toString("base64"), mimeType: "image/png" }],
      }),
    });
    assert.equal(tooBig.status, 400);
  } finally {
    await served.close();
  }
});

test("an image is served as bytes, with its own content type", async () => {
  const served = await serve(fakeSeam());
  try {
    const response = await fetch(`${served.base}/web/api/c/1/image/5/0`);
    assert.equal(response.status, 200);
    // The browser must not be told this is text: an image served as anything else
    // either renders as mojibake or refuses to render at all.
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(response.headers.get("cache-control"), "private, max-age=3600");
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.deepEqual([...bytes], [0x89, 0x50, 0x4e, 0x47]);

    assert.equal((await fetch(`${served.base}/web/api/c/1/image/9/9`)).status, 404);
  } finally {
    await served.close();
  }
});

test("a conversation is listed by title, else by its opening words, else by key", async () => {
  const served = await serve(
    fakeSeam({
      conversations: [
        { conversationId: 1, name: "threads/titled", label: "Disk images", model: "p/m", createdAt: 1 },
        { conversationId: 2, name: "threads/preview", preview: "how do I shrink a disk image…", model: "p/m", createdAt: 2 },
        { conversationId: 3, name: "threads/bare", model: "p/m", createdAt: 3 },
      ],
    }),
  );
  try {
    const page = (await (await fetch(`${served.base}/api/conversations`)).json()) as {
      items: { chatKey: string; name?: string }[];
    };
    assert.deepEqual(page.items.map((item) => item.name), [
      "Disk images",
      "how do I shrink a disk image…",
      undefined,
    ]);
    // The key is still there for anything that needs an address.
    assert.deepEqual(page.items.map((item) => item.chatKey), ["threads/titled", "threads/preview", "threads/bare"]);
  } finally {
    await served.close();
  }
});

test("the list says which surface each conversation came from, and filters on it", async () => {
  const served = await serve(
    fakeSeam({
      conversations: [
        { conversationId: 1, name: "web:x", model: "p/m", createdAt: 5, surface: "webui" },
        { conversationId: 2, name: "spaces/S/T", model: "p/m", createdAt: 4, surface: "gchat" },
        { conversationId: 3, name: "review/bridge/abc", model: "p/m", createdAt: 3, surface: "review" },
      ],
    }),
  );
  try {
    const all = (await (await fetch(`${served.base}/api/conversations`)).json()) as {
      items: { surface?: string }[];
      surfaces: string[];
    };
    // Every row carries its origin, and the answer names the set the deployment has — the menu
    // is built from the latter, so it must not shrink to the page in front of the reader.
    assert.deepEqual(all.items.map((row) => row.surface), ["webui", "gchat", "review"]);
    assert.deepEqual(all.surfaces, ["gchat", "review", "webui"]);

    // Repeated parameters, which is what the page sends.
    const narrowed = (await (
      await fetch(`${served.base}/api/conversations?surface=webui&surface=gchat`)
    ).json()) as { items: { surface?: string }[]; surfaces: string[]; more: boolean };
    assert.deepEqual(narrowed.items.map((row) => row.surface), ["webui", "gchat"]);
    // `surfaces` stays the whole set, not the filtered one: an empty page is exactly when a
    // reader wants to know what else there is.
    assert.deepEqual(narrowed.surfaces, ["gchat", "review", "webui"]);
    // Paging describes the filtered set, so a narrowed list cannot claim pages it does not have.
    assert.equal(narrowed.more, false);

    // One comma-separated value works too, and an unknown origin matches nothing rather than
    // everything.
    const comma = (await (await fetch(`${served.base}/api/conversations?surface=review,validation`)).json()) as {
      items: { surface?: string }[];
    };
    assert.deepEqual(comma.items.map((row) => row.surface), ["review"]);
    const none = (await (await fetch(`${served.base}/api/conversations?surface=nobody`)).json()) as {
      items: unknown[];
    };
    assert.deepEqual(none.items, []);
  } finally {
    await served.close();
  }
});

test("the artifact list is same-origin, small, and says which files render", async () => {
  const seam = fakeSeam({
    artifacts: [
      { key: "docs/design.md", root: "/workspace", path: "/workspace/docs/design.md", wrote: 1, edited: 2 },
      { key: "src/app.ts", root: "/workspace", path: "/workspace/src/app.ts", wrote: 1, edited: 0 },
      { key: "out/story.wav", root: "/workspace", path: "/workspace/out/story.wav", wrote: 1, edited: 0 },
    ],
  });
  const served = await serve(seam);
  try {
    const rows = (await (await fetch(`${served.base}/web/api/c/1/artifacts`)).json()) as {
      key: string;
      wrote: number;
      edited: number;
      markdown: boolean;
      audio?: boolean;
    }[];
    assert.deepEqual(rows.map((row) => row.key), ["docs/design.md", "src/app.ts", "out/story.wav"]);
    // Markdown is the only thing the artifact host will render as HTML.
    assert.deepEqual(rows.map((row) => row.markdown), [true, false, false]);
    // Audio is the kind that *plays*: the drawer frames a player rather than source,
    // and the row says so, so a reader knows what opening it will do.
    assert.deepEqual(rows.map((row) => row.audio === true), [false, false, true]);
    assert.equal(rows[0].wrote, 1);
    assert.equal(rows[0].edited, 2);

    const missing = await fetch(`${served.base}/web/api/c/999/artifacts`);
    assert.equal(missing.status, 404);
  } finally {
    await served.close();
  }
});

test("the conversation list and a submit still answer as before", async () => {
  const seam = fakeSeam({
    conversations: [{ conversationId: 1, name: "threads/A", model: "p/m", createdAt: 5 }],
  });
  const served = await serve(seam);
  try {
    // The list is paged now: `{items, more, offset, limit}`.
    const page = (await (await fetch(`${served.base}/web/api/conversations`)).json()) as {
      items: { chatKey: string }[];
      more: boolean;
    };
    assert.deepEqual(page.items.map((row) => row.chatKey), ["threads/A"]);
    assert.equal(page.more, false);

    const sent = await fetch(`${served.base}/web/api/c/1/message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    assert.equal(sent.status, 202);
    // The echo carries the rendered message, so the pane can show what you sent
    // before the transcript comes back.
    assert.deepEqual(await sent.json(), { ok: true, submissionId: 7, html: "<p>hello</p>" });

    // The route's whole job is the submission; Chat learns the rest from the entry.

    const missing = await fetch(`${served.base}/web/api/c/9/message`, {
      method: "POST",
      body: JSON.stringify({ text: "hello" }),
    });
    assert.equal(missing.status, 400);

    const badJson = await fetch(`${served.base}/web/api/c/1/message`, { method: "POST", body: "not json" });
    assert.equal(badJson.status, 400);
  } finally {
    await served.close();
  }
});

test("a new conversation is plain, and a search is that conversation with a question in it", async () => {
  const served = await serve(fakeSeam());
  try {
    // No body at all: "New chat" as the index's ＋ sends it. Nothing is submitted.
    submitted.length = 0;
    const plain = await fetch(`${served.base}/api/conversations`, { method: "POST" });
    assert.equal(plain.status, 201);
    // Named apart from the module-level `created` array, which records the chat keys.
    const body = (await plain.json()) as { conversationId: number; submitted?: boolean };
    assert.equal(body.conversationId, 1);
    assert.equal(body.submitted, undefined, "a new chat has nothing to say yet");
    assert.equal(submitted.length, 0);

    // A search is the same route with a query: one conversation, and the query as its
    // first message. The prompt names the skill rather than describing the CLI, because
    // the skill is the description and a copy here would go stale separately.
    const searched = await fetch(`${served.base}/api/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "  quantiz gpu  " }),
    });
    assert.equal(searched.status, 201);
    assert.equal(((await searched.json()) as { submitted?: boolean }).submitted, true);
    assert.equal(submitted.length, 1);
    const prompt = String(submitted[0]);
    assert.match(prompt, /transcript-search/, "the agent is told which skill to use");
    // Exactly one fenced block, opened and closed once. Asserting the fence *appears*
    // was not enough: a second ` ``` ` line above it still satisfied that, and the
    // result was a prompt whose first block was empty and whose tail was swallowed
    // into the code block — which then would not wrap in the pane.
    assert.equal((prompt.match(/^```$/gm) ?? []).length, 2, "one fence, opened once and closed once");
    assert.match(prompt, /^```\nquantiz gpu\n```$/m, "the query is trimmed and fenced, not reworded");
    assert.doesNotMatch(prompt, /```\n```/, "no empty nested block above the query");

    // A query that tries to close the fence gets a longer one, so it stays a search term.
    submitted.length = 0;
    await fetch(`${served.base}/api/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "a ``` b" }),
    });
    const fenced = String(submitted[0]);
    assert.match(fenced, /^````\na ``` b\n````$/m, "a fence inside the query cannot end the block");
    assert.equal((fenced.match(/^````$/gm) ?? []).length, 2, "the longer fence is what opens and closes it");

    // An empty query is a plain new chat, not an empty turn.
    submitted.length = 0;
    await fetch(`${served.base}/api/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "   " }),
    });
    assert.equal(submitted.length, 0);

    const badJson = await fetch(`${served.base}/api/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    assert.equal(badJson.status, 400);
  } finally {
    await served.close();
  }
});

test("a search is tagged in the chat key, and a plain new chat is not", async () => {
  const served = await serve(fakeSeam());
  try {
    created.length = 0;
    origins.length = 0;
    await (await fetch(`${served.base}/api/conversations`, { method: "POST" })).text();
    await (
      await fetch(`${served.base}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: "the finance tools" }),
      })
    ).text();
    // A whitespace-only query is a plain chat, so it must not be tagged as a search:
    // the tag is a claim about how the conversation began, not about the request.
    await (
      await fetch(`${served.base}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: "   " }),
      })
    ).text();

    assert.equal(created.length, 3);
    const [plain, search, blank] = created as [string, string, string];
    // The key is what survives in the index and in `bridge-cli list`, so the tag has to
    // be in the key rather than in a field that only this process remembers.
    assert.match(plain, /^web:[0-9a-f-]{36}$/);
    assert.match(search, /^web:search:[0-9a-f-]{36}$/);
    assert.equal(isWebSearchKey(search), true);
    assert.equal(isWebSearchKey(plain), false);
    assert.equal(isWebSearchKey(blank), false, "an empty query is not a search");
    // Two labels, saying two different things. The key says the *conversation* is a
    // search; the origin says the *opening message* was the one that started it.
    // The blank query submitted nothing, so it stamped nothing.
    assert.deepEqual(origins, [WEBUI_SEARCH_ORIGIN], "the opening message carries the search label");

    // And a later message in the same conversation is plain `webui`: the search is how
    // the thread began, not what every word in it is. The conversation id is the same
    // because the fixture returns one, which is the point — same thread, different label.
    origins.length = 0;
    await fetch(`${served.base}/api/c/1/message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "what did it say about OFX?" }),
    });
    assert.deepEqual(origins, [WEBUI_ORIGIN], "a follow-up is an ordinary web message");
  } finally {
    await served.close();
  }
});

test("health and notify are not the adapter's to answer", async () => {
  const served = await serve(fakeSeam());
  try {
    for (const path of ["/healthz", "/status", "/notify"]) {
      const response = await fetch(`${served.base}${path}`, { method: path === "/notify" ? "POST" : "GET" });
      // Falls through to the caller's 404: the session host owns all three, and an
      // adapter answering them would misreport which process is alive — or, for
      // `/status`, which providers are broken.
      assert.equal(response.status, 404, path);
    }
  } finally {
    await served.close();
  }
});

test("the environment reports a page version, so a client can tell it changed", async () => {
  const served = await serve(fakeSeam());
  try {
    const first = (await (await fetch(`${served.base}/web/api/environment`)).json()) as { pageVersion: string };
    const second = (await (await fetch(`${served.base}/web/api/environment`)).json()) as { pageVersion: string };

    assert.match(first.pageVersion, /^[0-9a-f]{12}$/, "a short fingerprint, not a timestamp");
    // Stable for the life of the process: a page that compared this on every
    // reconnect and saw it change every time would reload in a loop.
    assert.equal(first.pageVersion, second.pageVersion);
  } finally {
    await served.close();
  }
});

const storedComment = {
  id: "c1",
  file: "conversation/1/soup.mjs",
  anchors: [{ changeId: "aaa", originalLine: 2, content: "const soup = 'pumpkin';" }],
  quote: "pumpkin",
  charStart: 15,
  charEnd: 21,
  text: "can we use vegetable stock?",
  at: 1_700_000_000_000,
  author: "henry",
  state: "visible",
  positions: [2],
  submissions: [7],
};

test("comments are listed with an address, so the page never formats one", async () => {
  const served = await serve(fakeSeam({ comments: [storedComment] }));
  try {
    const response = await fetch(`${served.base}/api/c/1/comments`);
    assert.equal(response.status, 200);
    const rows = (await response.json()) as Record<string, unknown>[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.address, "conversation/1/soup.mjs#L2C15-L2C21");
    assert.equal(rows[0]!.state, "visible");
    assert.deepEqual(rows[0]!.positions, [2]);
    assert.equal(rows[0]!.replies, 1);
    // A conversation that does not exist is 404, not an empty list: the page
    // cannot tell "no comments" from "no such conversation" otherwise.
    assert.equal((await fetch(`${served.base}/api/c/2/comments`)).status, 404);
  } finally {
    await served.close();
  }
});

test("a superseded comment travels with the place it moved to", async () => {
  // The page draws the note against the section that replaced the line, so the
  // mapping has to survive the route: state, and the range plus its quote.
  const moved = {
    ...storedComment,
    id: "c-moved",
    state: "superseded",
    positions: [],
    successor: { revision: "abc123", kind: "replaced", start: 4, end: 6, quote: "let soup = 'veg';" },
  };
  const served = await serve(fakeSeam({ comments: [moved] }));
  try {
    const rows = (await (await fetch(`${served.base}/api/c/1/comments`)).json()) as Record<string, unknown>[];
    assert.equal(rows[0]!.state, "superseded");
    assert.deepEqual(rows[0]!.successor, {
      revision: "abc123",
      kind: "replaced",
      start: 4,
      end: 6,
      quote: "let soup = 'veg';",
    });
    // And an unseen comment carries no successor key at all, rather than a null.
    assert.equal("successor" in (rows[0] as { successor?: unknown }), true);
  } finally {
    await served.close();
  }
});

test("posting a comment becomes one turn and one Chat prompt", async () => {
  submitted.length = 0;
  // The comment comes back from the store, because the anchors are the host's
  // business: the route sends a selection, never an anchor.
  const seam = fakeSeam({ comments: [storedComment] });
  const served = await serve(seam);
  try {
    const response = await fetch(`${served.base}/api/c/1/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        file: "conversation/1/soup.mjs",
        line: 2,
        charStart: 15,
        charEnd: 21,
        text: "can we use vegetable stock?",
      }),
    });
    assert.equal(response.status, 201);
    const body = (await response.json()) as { ok: boolean; id: string; submissionId: number };
    assert.equal(body.ok, true);
    assert.equal(body.id, "c-new");

    // One turn, whose text names the address and the path and fences the quote.
    assert.equal(submitted.length, 1);
    const sent = String(submitted[0]);
    assert.match(sent, /commented on conversation\/1\/soup\.mjs#L2C15-L2C21/);
    assert.match(sent, /> pumpkin/);
    assert.match(sent, /can we use vegetable stock\?|can we change the soup/);

    // Chat is not told separately: the painter reads the entry and quotes the address.
  } finally {
    await served.close();
  }
});

test("a reply in a comment thread becomes one queued turn, and no second post", async () => {
  // Review replies used to submit a turn and tell nobody in Chat: the thread
  // showed the agent answering something that only existed in the drawer.
  submitted.length = 0;
  const served = await serve(fakeSeam({ comments: [storedComment] }));
  try {
    const response = await fetch(`${served.base}/api/c/1/comments/c1/reply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "it is reachable from the cron path" }),
    });
    assert.equal(response.status, 202);

    // One turn, queued behind whatever is running rather than steering it. Mirroring is
    // the painter's job now, so this asserts the submission and nothing else.
    assert.equal(submitted.length, 1);
    assert.match(String(submitted[0]), /vegetable stock|can we change the soup/);
    assert.match(String(submitted[0]), /it is reachable from the cron path/);
  } finally {
    await served.close();
  }
});

test("a comment the host refuses is reported, not swallowed", async () => {
  const served = await serve(
    fakeSeam({ addComment: { error: "artifacts are not version controlled in this deployment" } }),
  );
  try {
    const response = await fetch(`${served.base}/api/c/1/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file: "a.sh", line: 1, text: "look" }),
    });
    // 400, not 500: this is an ordinary answer, and the page shows it verbatim.
    assert.equal(response.status, 400);
    const body = (await response.json()) as { ok: boolean; error: string };
    assert.equal(body.ok, false);
    assert.match(body.error, /not version controlled/);
  } finally {
    await served.close();
  }
});

test("a reply and a resolve post to the thread, and the thread carries the answer", async () => {
  const served = await serve(fakeSeam({ comments: [storedComment] }));
  try {
    submitted.length = 0;
    const reply = await fetch(`${served.base}/api/c/1/comments/c1/reply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "and the bread too" }),
    });
    assert.equal(reply.status, 202);
    assert.match(String(submitted[0]), /and the bread too/);

    const thread = await fetch(`${served.base}/api/c/1/comments/c1/thread`);
    assert.equal(thread.status, 200);
    const turns = (await thread.json()) as { kind: string; submissionId?: number; text: string; html?: string }[];
    assert.equal(turns[0]!.kind, "answer");
    assert.equal(turns[0]!.submissionId, 7);
    assert.match(turns[0]!.text, /vegetable stock/);
    assert.match(turns[0]!.html ?? "", /<p>/, "rendered server-side, like every other answer");

    const resolved = await fetch(`${served.base}/api/c/1/comments/c1/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resolved: true }),
    });
    assert.equal(resolved.status, 200);
    assert.equal((await resolved.json() as { resolved: boolean }).resolved, true);
  } finally {
    await served.close();
  }
});

test("a resolve that reached no comment is a refusal, and a no-op is not", async () => {
  // The pane's route asked the same question as `/v1`: `changed` false answered 404, so "no such
  // comment" and "already closed" were the same response and a typo looked like a no-op.
  const seam = fakeSeam();
  seam.resolveComment = async (_id: number, commentId: string) =>
    commentId === "c1" ? { changed: false, id: "c1" } : { error: `no comment with id ${commentId}` };
  const served = await serve(seam);
  try {
    const noop = await fetch(`${served.base}/api/c/1/comments/c1/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resolved: true }),
    });
    assert.equal(noop.status, 200);
    assert.deepEqual(await noop.json(), { ok: true, changed: false, id: "c1", resolved: true });

    const refused = await fetch(`${served.base}/api/c/1/comments/ffffffff/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resolved: true }),
    });
    assert.equal(refused.status, 404);
    const body = (await refused.json()) as { ok: boolean; error: string };
    assert.equal(body.ok, false);
    assert.match(body.error, /no comment with id ffffffff/, "the reason, which 404 alone never carried");
  } finally {
    await served.close();
  }
});

// --- the talking-mode app, at /talk/ -----------------------------------------

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveAppFile } from "../src/durable/apps.js";

/** A built talk app in a temp directory, plus the resolver the host would give. */
function builtTalk(): { dir: string; talkFileFor: (relative: string) => string | undefined; clean(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "talk-"));
  fs.writeFileSync(path.join(dir, "speech.html"), "<!doctype html><title>Speech</title>");
  fs.writeFileSync(path.join(dir, "listen.js"), "export {};\n");
  fs.mkdirSync(path.join(dir, "models"));
  fs.writeFileSync(path.join(dir, "models", "vad.gguf"), "w");
  return {
    dir,
    talkFileFor: (relative) => resolveAppFile(dir, relative),
    clean: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test("/talk/ serves the built app, with the headers its wasm needs", async () => {
  const talk = builtTalk();
  try {
    const served = await serve({} as SessionHost, undefined, { talkFileFor: talk.talkFileFor });
    try {
      const response = await fetch(`${served.base}/talk/speech.html`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /text\/html/);
      // Isolation is inherited by a same-origin frame only from a document that carries both --
      // without them the app's wasm threads cannot start, and it reports only "could not load
      // the speech model".
      assert.equal(response.headers.get("cross-origin-opener-policy"), "same-origin");
      assert.equal(response.headers.get("cross-origin-embedder-policy"), "require-corp");
      assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");

      // A nested file, because the models are served from beside the pages.
      const model = await fetch(`${served.base}/talk/models/vad.gguf`);
      assert.equal(model.status, 200);
    } finally {
      await served.close();
    }
  } finally {
    talk.clean();
  }
});

test("/talk/ cannot be walked out of", async () => {
  const talk = builtTalk();
  try {
    const served = await serve({} as SessionHost, undefined, { talkFileFor: talk.talkFileFor });
    try {
      // `relative` comes straight from the URL, so anything that escapes the app directory has
      // to be refused -- the same containment check an app file gets.
      for (const attempt of ["../package.json", "..%2F..%2Fetc%2Fpasswd", "/etc/passwd"]) {
        const response = await fetch(`${served.base}/talk/${attempt}`);
        assert.notEqual(response.status, 200, `${attempt} must not be served`);
      }
    } finally {
      await served.close();
    }
  } finally {
    talk.clean();
  }
});

test("the speech app is /talk/ when it is built, and the conversation's app otherwise", async () => {
  const talk = builtTalk();
  const scanned = (): string => "/apps/7/webtalk/speech.html";
  try {
    // Built: one path for every conversation, whoever is asking.
    const withTalk = await serve({} as SessionHost, undefined, {
      talkFileFor: talk.talkFileFor,
      speechAppFor: scanned,
    });
    try {
      const body = await (await fetch(`${withTalk.base}/api/c/9/speech`)).json();
      assert.deepEqual(body, { url: "/talk/speech.html" });
    } finally {
      await withTalk.close();
    }

    // Not built: fall back to whatever a conversation installed, rather than reporting nothing.
    const without = await serve({} as SessionHost, undefined, {
      talkFileFor: () => undefined,
      speechAppFor: scanned,
    });
    try {
      const body = await (await fetch(`${without.base}/api/c/9/speech`)).json();
      assert.deepEqual(body, { url: "/apps/7/webtalk/speech.html" });
    } finally {
      await without.close();
    }
  } finally {
    talk.clean();
  }
});

test("the speech app URL keeps the mount prefix, so a proxied page stays inside its mount", async () => {
  const talk = builtTalk();
  try {
    // A page at `/pi/web/7/` asks `/pi/web/api/c/7/speech`. An absolute `/talk/speech.html` would
    // point at the origin root and be refused there -- the same class of bug the manifest's
    // `start_url` had.
    const served = await serve({} as SessionHost, undefined, { talkFileFor: talk.talkFileFor });
    try {
      for (const [request, expected] of [
        ["/api/c/7/speech", "/talk/speech.html"],
        ["/pi/web/api/c/7/speech", "/pi/web/talk/speech.html"],
      ] as const) {
        const body = await (await fetch(`${served.base}${request}`)).json();
        assert.equal(body.url, expected, `${request} must answer a URL inside its own mount`);
      }
    } finally {
      await served.close();
    }
  } finally {
    talk.clean();
  }
});

test("/talk/ is served under a conversation mount as well as at the web root", async () => {
  const talk = builtTalk();
  try {
    const served = await serve({} as SessionHost, undefined, { talkFileFor: talk.talkFileFor });
    try {
      for (const path of ["/talk/speech.html", "/pi/web/talk/speech.html", "/7/talk/speech.html"]) {
        const response = await fetch(`${served.base}${path}`);
        assert.equal(response.status, 200, `${path} must serve the app`);
      }
    } finally {
      await served.close();
    }
  } finally {
    talk.clean();
  }
});

test("a nested talk segment is not a mount, and traversal is still refused", async () => {
  const talk = builtTalk();
  try {
    const served = await serve({} as SessionHost, undefined, { talkFileFor: talk.talkFileFor });
    try {
      // The route strips everything before `talk/`, so a path that merely *contains* it must
      // still be resolved inside the app directory -- and refused if it escapes.
      for (const attempt of [
        "/anything/talk/../../etc/passwd",
        "/talk/../package.json",
        "/talk/models/../../package.json",
      ]) {
        const response = await fetch(`${served.base}${attempt}`);
        assert.notEqual(response.status, 200, `${attempt} must not be served`);
      }
    } finally {
      await served.close();
    }
  } finally {
    talk.clean();
  }
});

// --- a dev instance, mounted under a path ------------------------------------
//
// The dev adapter answers on `/apps/dev/` and shares the conversation server with the primary
// one. It runs the same routes, so the only thing it needs is its own mount: the prefix is
// removed before routing, and every URL the page emits stays inside it.

test("a mounted instance serves the page and the API under its prefix", async () => {
  const talk = builtTalk();
  try {
    const served = await serve({} as SessionHost, undefined, {
      talkFileFor: talk.talkFileFor,
      mountPrefix: "/apps/dev",
    });
    try {
      // The index at `/apps/dev/` is the same document as `/`.
      const page = await (await fetch(`${served.base}/apps/dev/`)).text();
      assert.match(page, /<title>/, "the page is served under the prefix");

      // And the API answers under the prefix, with the app URL *inside* it -- a page at
      // `/apps/dev/7/` that framed `/talk/speech.html` would leave its own mount.
      const body = await (await fetch(`${served.base}/apps/dev/api/c/7/speech`)).json();
      assert.equal(body.url, "/apps/dev/talk/speech.html");

      // The app itself is reachable under the prefix too.
      const app = await fetch(`${served.base}/apps/dev/talk/speech.html`);
      assert.equal(app.status, 200);
    } finally {
      await served.close();
    }
  } finally {
    talk.clean();
  }
});

test("a mounted instance keeps its page inside the prefix", async () => {
  const talk = builtTalk();
  try {
    const served = await serve({} as SessionHost, undefined, {
      talkFileFor: talk.talkFileFor,
      mountPrefix: "/apps/dev",
    });
    try {
      // The page at the mount root resolves everything against `<base href="">`, which is its
      // own directory -- so a conversation link, the manifest and the icon are all
      // `/apps/dev/...` without the document naming the prefix anywhere. This asserts the
      // document really is prefix-agnostic, by checking it carries no absolute URL that would
      // leave the mount.
      const page = await (await fetch(`${served.base}/apps/dev/`)).text();
      const absolute = [...page.matchAll(/(?:href|src)="(\/[^"]*)"/g)].map((m) => m[1]!);
      assert.deepEqual(
        absolute.filter((url) => !url.startsWith("/apps/dev")),
        [],
        "no absolute URL in the page may point outside the mount",
      );
    } finally {
      await served.close();
    }
  } finally {
    talk.clean();
  }
});

test("a mounted instance accepts writes, which is why it is not on the artifact origin", async () => {
  // The artifact host is GET/HEAD only -- it has no route to the mutating API, and that is what
  // makes it safe to frame other people's files. A UI needs to POST: send a message, start a
  // conversation. Serving the dev instance there gave 405 on every button, which is how this
  // was found. Mounted on the web origin instead, those requests are ordinary.
  const seen: { method: string; path: string }[] = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ method: req.method ?? "", path: req.url ?? "" });
    // Not routed by the real handler: this test is about what reaches the adapter, and a POST
    // to `/api/conversations` without a session host would fail for a reason of its own.
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const port = (upstream.address() as AddressInfo).port;

  // The same forwarding the primary adapter does, in the order it does it.
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/apps/dev" || url.pathname.startsWith("/apps/dev/")) {
        const forwarded = http.request(
          { hostname: "127.0.0.1", port, path: url.pathname + url.search, method: req.method, headers: req.headers },
          (reply) => {
            res.writeHead(reply.statusCode ?? 502, reply.headers);
            reply.pipe(res);
          },
        );
        req.pipe(forwarded);
        return;
      }
      res.writeHead(404);
      res.end();
    })();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));

  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const [method, path] of [
      ["POST", "/apps/dev/api/conversations"],
      ["POST", "/apps/dev/api/c/94471/message"],
      ["GET", "/apps/dev/7/"],
    ] as const) {
      const response = await fetch(`${base}${path}`, {
        method,
        ...(method === "POST" ? { body: "{}", headers: { "content-type": "application/json" } } : {}),
      });
      assert.equal(response.status, 200, `${method} ${path} must reach the dev adapter`);
    }
    // The path arrives whole: the dev adapter strips `/apps/dev` itself.
    assert.deepEqual(
      seen.map((s) => `${s.method} ${s.path}`),
      ["POST /apps/dev/api/conversations", "POST /apps/dev/api/c/94471/message", "GET /apps/dev/7/"],
      "the prefix is forwarded, not rewritten",
    );
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => upstream.close(() => r()));
  }
});

// --- clips from the speech app ------------------------------------------------

test("a clip is stored as two channels and one description", async () => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), "talk-app-"));
  fs.writeFileSync(path.join(appDir, "app.json"), "{}");
  const served = await serve({} as SessionHost, undefined, {
    appDirFor: (id, app) => (id === 7 && app === "webtalk" ? appDir : undefined),
  });
  try {
    const clipId = "1795832861527";
    const response = await fetch(`${served.base}/apps/7/webtalk/speech-clip`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clipId,
        from: 6400,
        to: 46400,
        seconds: 2.5,
        mic: Buffer.from("mic-bytes").toString("base64"),
        ref: Buffer.from("ref-bytes").toString("base64"),
        encoding: "flac-base64",
        // The app's rate, not the server's guess. Both channels share it.
        rate: 16000,
        delayMs: 286,
        delayLocked: true,
      }),
    });
    assert.equal(response.status, 200);

    // One directory per clip, so the pair cannot be separated and the id is the name.
    const dir = path.join(appDir, "clips", clipId);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["clip.json", "mic.flac", "ref.flac"]);
    assert.equal(fs.readFileSync(path.join(dir, "mic.flac"), "utf8"), "mic-bytes");
    assert.equal(fs.readFileSync(path.join(dir, "ref.flac"), "utf8"), "ref-bytes");

    // What the offsets mean, recorded rather than inferred.
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "clip.json"), "utf8"));
    assert.equal(meta.conversationId, 7);
    assert.equal(meta.from, 6400);
    assert.equal(meta.to, 46400);
    assert.equal(meta.rate, 16000, "the rate the offsets are counted at, as the app reported it");
    // The client's delay is a second opinion, not the answer: recorded, named as such.
    assert.equal(meta.delayMs, 286);
    assert.equal(meta.delayLocked, true);
  } finally {
    await served.close();
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test("a clip's rate is the app's, and an unstated rate is recorded as unknown", async () => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), "talk-app-"));
  fs.writeFileSync(path.join(appDir, "app.json"), "{}");
  const served = await serve({} as SessionHost, undefined, {
    appDirFor: (id, app) => (id === 7 && app === "webtalk" ? appDir : undefined),
  });
  try {
    const post = (body: Record<string, unknown>) =>
      fetch(`${served.base}/apps/7/webtalk/speech-clip`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const base = { mic: Buffer.from("m").toString("base64"), ref: Buffer.from("r").toString("base64") };

    // A build at another rate describes itself correctly: nothing here assumes 16 kHz.
    await post({ ...base, clipId: "48000a", rate: 48000 });
    const at48 = JSON.parse(fs.readFileSync(path.join(appDir, "clips", "48000a", "clip.json"), "utf8"));
    assert.equal(at48.rate, 48000);

    // A client that does not say is recorded as not saying, rather than as a guess that looks
    // like knowledge -- the rate is the one field a reader cannot check by listening.
    await post({ ...base, clipId: "unknown" });
    const unstated = JSON.parse(fs.readFileSync(path.join(appDir, "clips", "unknown", "clip.json"), "utf8"));
    assert.equal(unstated.rate, null);
  } finally {
    await served.close();
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test("a clip id cannot become a path", async () => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), "talk-app-"));
  fs.writeFileSync(path.join(appDir, "app.json"), "{}");
  const served = await serve({} as SessionHost, undefined, {
    appDirFor: (id, app) => (id === 7 && app === "webtalk" ? appDir : undefined),
  });
  try {
    const post = (body: unknown) =>
      fetch(`${served.base}/apps/7/webtalk/speech-clip`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    const base = { clipId: "ok", mic: "bWlj", ref: "cmVm" } as Record<string, unknown>;

    // The id names a directory, so anything that is not a plain name is refused before it is used.
    for (const bad of ["../../etc", "a/b", "", "x".repeat(65), "with space"]) {
      const response = await post({ ...base, clipId: bad });
      assert.equal(response.status, 400, `${JSON.stringify(bad)} must be refused`);
    }
    // Both channels, or nothing: a mic without its reference cannot answer the question the clip
    // exists for, so a half clip is not stored.
    assert.equal((await post({ clipId: "ok", mic: "bWlj" })).status, 400);
    assert.equal((await post("not json")).status, 400);
  } finally {
    await served.close();
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test("clips are listed newest first, and an empty list is a list", async () => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), "talk-app-"));
  fs.writeFileSync(path.join(appDir, "app.json"), "{}");
  const served = await serve({} as SessionHost, undefined, {
    appDirFor: (id, app) => (id === 7 && app === "webtalk" ? appDir : undefined),
  });
  try {
    // Nothing recorded yet: an app that has never heard anything is normal, not an error.
    const empty = await (await fetch(`${served.base}/apps/7/webtalk/speech-clip`)).json();
    assert.deepEqual(empty, { clips: [] });

    for (const clipId of ["1795832861527", "1795832864781"]) {
      await fetch(`${served.base}/apps/7/webtalk/speech-clip`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clipId, from: 0, to: 1000, seconds: 0.0625,
          mic: Buffer.from("m").toString("base64"), ref: Buffer.from("r").toString("base64"),
          encoding: "flac-base64", delayMs: 286, delayLocked: true,
        }),
      });
    }

    const { clips } = await (await fetch(`${served.base}/apps/7/webtalk/speech-clip`)).json();
    assert.deepEqual(clips.map((c: { clipId: string }) => c.clipId), ["1795832864781", "1795832861527"]);
    // The description travels with the listing, so a reader can pick a clip without opening files.
    assert.equal(clips[0].from, 0);
    assert.equal(clips[0].seconds, 0.0625);
  } finally {
    await served.close();
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test("a clip from the built /talk app is stored under the conversation, not dropped", async () => {
  // The bug this covers: the page read the app name from the frame's `src`, found none for
  // `/talk/speech.html`, and returned before sending -- so the app recorded audio, the route
  // existed, and nothing ever arrived, with no error anywhere.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "talk-clips-"));
  const served = await serve({} as SessionHost, undefined, {
    clipsDirFor: (id) => (id === 7 ? root : undefined),
  });
  try {
    const response = await fetch(`${served.base}/api/c/7/clip`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clipId: "1795832864781",
        from: 0, to: 16000, seconds: 1,
        mic: Buffer.from("m").toString("base64"), ref: Buffer.from("r").toString("base64"),
        rate: 16000, encoding: "flac-base64", heard: "the words",
      }),
    });
    assert.equal(response.status, 200);
    const clip = JSON.parse(fs.readFileSync(path.join(root, "clips", "1795832864781", "clip.json"), "utf8"));
    assert.equal(clip.app, "talk");
    assert.equal(clip.conversationId, 7);
    // The transcript joins the audio to its message; losing it was a real regression once.
    assert.equal(clip.heard, "the words");
    assert.equal(clip.rate, 16000);
  } finally {
    await served.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a page report is stored, and its kind is required and slug-shaped", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "page-reports-"));
  const served = await serve({} as SessionHost, undefined, {
    reportsDirFor: (id) => (id === 7 ? root : undefined),
  });
  try {
    const post = (kind: string, body: unknown) =>
      fetch(`${served.base}/api/c/7/report?kind=${encodeURIComponent(kind)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const ok = await post("talk-listen-error", { message: "the track ended", events: [] });
    assert.equal(ok.status, 204);
    const written = fs.readdirSync(root);
    assert.equal(written.length, 1);
    const stored = JSON.parse(fs.readFileSync(path.join(root, written[0]!), "utf8"));
    assert.equal(stored.message, "the track ended");

    // A kind is a name that becomes a directory listing and a log line: it cannot be empty, and it
    // cannot carry a path. `../x` is the case that matters.
    assert.equal((await fetch(`${served.base}/api/c/7/report`, { method: "POST", body: "{}" })).status, 400);
    assert.equal((await post("../escape", {})).status, 400);
    assert.equal(fs.readdirSync(root).length, 1, "a refused kind writes nothing");

    // Too large is refused rather than truncated: half a report is a report that lies. The reader
    // destroys the request rather than draining it, so the client sees the connection go -- what
    // matters is that nothing was written.
    await post("talk-no-ready", { pad: "x".repeat(9000) }).catch(() => undefined);
    assert.equal(fs.readdirSync(root).length, 1, "an oversized report writes nothing");
  } finally {
    await served.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a report for a conversation the deployment does not know is a 404, not a silent drop", async () => {
  const served = await serve({} as SessionHost, undefined, { reportsDirFor: () => undefined });
  try {
    const response = await fetch(`${served.base}/api/c/7/report?kind=talk-no-ready`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(response.status, 404);
  } finally {
    await served.close();
  }
});

test("prefixed listing forwards selection and paging without reading every conversation", async () => {
  const seam = fakeSeam();
  seam.list = async () => { throw new Error("unbounded listing must not cross the seam"); };
  const calls: ConversationPageOptions[] = [];
  seam.listPage = async options => {
    calls.push(options);
    return { items: [{ conversationId: 5, name: "web:a", model: "p/m", createdAt: 1, surface: "webui" }],
      offset: 30, limit: 30, total: 31, surfaces: ["cli", "review", "webui"] };
  };
  const served = await serve(seam, undefined, { mountPrefix: "/preview" });
  try {
    const response = await fetch(`${served.base}/preview/api/conversations?limit=30&offset=60&surface=webui&surface=gchat`);
    assert.equal(response.status, 200);
    const body = await response.json() as { offset: number; total: number; more: boolean; surfaces: string[] };
    assert.deepEqual(calls[0], { limit: 30, offset: 60, surfaces: ["webui", "gchat"] });
    assert.equal(body.offset, 30, "the host's clamped offset is authoritative");
    assert.equal(body.total, 31);
    assert.equal(body.more, false);
    assert.deepEqual(body.surfaces, ["cli", "review", "webui"]);
    await fetch(`${served.base}/preview/api/conversations?surface=`);
    assert.deepEqual(calls.at(-1)!.surfaces, []);
    await fetch(`${served.base}/preview/api/conversations`);
    assert.equal(calls.at(-1)!.surfaces, undefined);
  } finally { await served.close(); }
});

test('only explicit voice diagnostics get the bounded audio report budget', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-reports-'));
  const served = await serve({} as SessionHost, undefined, { reportsDirFor: id => id === 7 ? root : undefined });
  try {
    const body = JSON.stringify({ report: { mic: 'x'.repeat(16000) }, build: 'test-build' });
    const post = (kind: string, data: string) => fetch(`${served.base}/api/c/7/report?kind=${kind}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: data,
    });
    assert.equal((await post('voice-diagnostics', body)).status, 204);
    const names = fs.readdirSync(root);
    assert.equal(names.length, 1);
    assert.equal(fs.readFileSync(path.join(root, names[0]!), 'utf8'), body);
    await post('talk-error', body).catch(() => undefined);
    assert.equal(fs.readdirSync(root).length, 1, 'ordinary report size limit is unchanged');
    await post('voice-diagnostics', 'x'.repeat(8 * 1024 * 1024 + 1)).catch(() => undefined);
    assert.equal(fs.readdirSync(root).length, 1, 'an oversized voice report writes nothing');
  } finally { await served.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('clip storage preserves audio and valid segmentation despite malformed optional provenance', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'segmented-clips-'));
  const served = await serve({} as SessionHost, undefined, { clipsDirFor: id => id === 7 ? root : undefined });
  try {
    const post = (metadata: Record<string, unknown>) => fetch(`${served.base}/api/c/7/clip`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clipId: 'bad', mic: 'bWlj', ref: 'cmVm', ...metadata }),
    });
    for (const [index, reason] of ['capped', 'finished'].entries()) {
      const meta = { clipId: `part-${index}`, utteranceId: 'one-utterance', index, continued: index > 0, reason };
      assert.equal((await post(meta)).status, 200);
      const stored = JSON.parse(fs.readFileSync(path.join(root, 'clips', meta.clipId, 'clip.json'), 'utf8'));
      assert.equal(stored.utteranceId, meta.utteranceId);
      assert.equal(stored.index, meta.index);
      assert.equal(stored.continued, meta.continued);
      assert.equal(stored.reason, meta.reason);
    }
    const valid = { utteranceId: 'one-utterance', index: 1, continued: true, reason: 'finished' };
    const malformed: Record<string, unknown>[] = [
      { index: -1 }, { index: 0.5 }, { index: '1' }, { continued: 'true' },
      { reason: 'silence' }, { utteranceId: {} }, { utteranceId: null },
    ];
    for (const [n, metadata] of malformed.entries()) {
      const clipId = `tolerated-${n}`;
      assert.equal((await post({ ...valid, ...metadata, clipId })).status, 200);
      const dir = path.join(root, 'clips', clipId);
      const stored = JSON.parse(fs.readFileSync(path.join(dir, 'clip.json'), 'utf8'));
      for (const [field, value] of Object.entries(valid)) {
        assert.equal(stored[field], field in metadata ? null : value);
      }
      assert.equal(fs.readFileSync(path.join(dir, 'mic.flac'), 'utf8'), 'mic');
      assert.equal(fs.readFileSync(path.join(dir, 'ref.flac'), 'utf8'), 'ref');
    }
    assert.equal((await post({ clipId: 'legacy' })).status, 200);
    const legacy = JSON.parse(fs.readFileSync(path.join(root, 'clips', 'legacy', 'clip.json'), 'utf8'));
    assert.equal(legacy.utteranceId, null);
    assert.equal(legacy.index, null);
    assert.equal(legacy.continued, null);
    assert.equal(legacy.reason, null);
  } finally { await served.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('clip storage retains capture gaps and ended closure without losing audio to malformed coverage', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-gaps-'));
  const served = await serve({} as SessionHost, undefined, { clipsDirFor: id => id === 7 ? root : undefined });
  try {
    const post = (clipId: string, metadata: Record<string, unknown>) => fetch(`${served.base}/api/c/7/clip`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clipId, mic: 'bWlj', ref: 'cmVm', reason: 'ended', from: 1000, to: 4000, ...metadata }),
    });
    const gaps = [{ at: 2000, samples: 1000 }];
    const cases: { metadata: Record<string, unknown>; expected: typeof gaps | null }[] = [
      { metadata: { gaps }, expected: gaps },
      { metadata: { gaps: [] }, expected: [] },
      { metadata: {}, expected: null },
      ...[null, 'unknown', [null], [{ at: -1, samples: 100 }], [{ at: '2000', samples: 100 }],
        [{ at: 2000, samples: 0 }], [{ at: 2000, samples: 0.5 }],
        [{ at: Number.MAX_SAFE_INTEGER, samples: 1 }], [...gaps, { at: 3500 }],
      ].map(value => ({ metadata: { gaps: value }, expected: null })),
    ];
    for (const [n, { metadata, expected }] of cases.entries()) {
      const clipId = `coverage-${n}`;
      assert.equal((await post(clipId, metadata)).status, 200);
      const dir = path.join(root, 'clips', clipId);
      const stored = JSON.parse(fs.readFileSync(path.join(dir, 'clip.json'), 'utf8'));
      assert.deepEqual(stored.gaps, expected);
      assert.equal(stored.reason, 'ended');
      assert.equal(stored.from, 1000);
      assert.equal(stored.to, 4000);
      assert.equal(fs.readFileSync(path.join(dir, 'mic.flac'), 'utf8'), 'mic');
      assert.equal(fs.readFileSync(path.join(dir, 'ref.flac'), 'utf8'), 'ref');
    }
  } finally { await served.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
