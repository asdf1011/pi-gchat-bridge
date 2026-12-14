import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { AppServerPool } from "../src/durable/app-server.js";
import { startArtifactsServer, type ArtifactsServerOptions } from "../src/web/artifacts-server.js";
import type { SessionHost } from "../src/session-host/api.js";

interface Listed { items: { conversationId: number; chatKey: string; name: string }[] }

test("built checkout preview: prefixed WebUI, isolated fixtures, SSE, local mutations and persistent cold restart", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "checkout-preview-"));
  const app = path.join(root, "preview-app");
  fs.mkdirSync(app);
  const script = path.resolve(import.meta.dirname, "../dist/scripts/checkout-preview.js");
  assert.ok(fs.existsSync(script), "the Bazel target must build the checkout first");
  const poison = path.join(root, "must-not-open.sqlite");
  fs.writeFileSync(path.join(app, ".env"), `BRIDGE_DB=${poison}\nGOOGLE_SERVICE_ACCOUNT_JSON=must-not-load\n`);
  fs.writeFileSync(path.join(app, "app.json"), JSON.stringify({ path: "preview", server: {
    cmd: [process.execPath, script], idleStopMs: 300,
    env: { BRIDGE_DB: poison, PI_CODING_AGENT_DIR: path.join(root, "must-not-use-agent") },
    // This is a routing/isolation test, not a cold-start performance test. Use the
    // pool's normal readiness budget when the compiled fixture starts under full-suite load.
    ready: { line: "PREVIEW_READY" },
  } }));
  let pool = new AppServerPool(24100, () => {});
  const options: ArtifactsServerOptions = { port: 0, seam: {} as SessionHost,
    conversationDirFor: () => root, appServers: pool };
  const server = await startArtifactsServer(options);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/apps/1/preview`;
  t.after(async () => {
    await pool.stopAll(); server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const json = async (url: string, body?: unknown) => {
    const response = await fetch(base + url, body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.ok(response.ok, `${url}: ${response.status} ${response.ok ? "" : await response.text()}`);
    return response.json();
  };
  const slashless = await fetch(base + "?fixture=1", { redirect: "manual" });
  assert.equal(slashless.status, 308, `preview cold start: ${await slashless.text()}`);
  assert.equal(slashless.headers.get("location"), "/apps/1/preview/?fixture=1");
  const page = await fetch(base + "/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy")!, /base-uri 'self'/);
  assert.equal(page.headers.get("cross-origin-embedder-policy"), "require-corp");
  assert.match(await page.text(), /id="index/);
  const list = await json("/api/conversations") as Listed;
  assert.equal(list.items.length, 3);
  assert.deepEqual(list.items.map((item) => item.chatKey).sort(), ["code-review/preview", "spaces/preview/threads/chat", "web:preview"]);
  const id = list.items.find((item) => item.chatKey === "web:preview")!.conversationId;
  assert.equal((await fetch(`${base}/${id}`, { redirect: "manual" })).headers.get("location"), `/apps/1/preview/${id}/`);
  assert.equal((await fetch(`${base}/${id}/`)).status, 200);
  const history = await json(`/api/c/${id}/history`);
  assert.match(JSON.stringify(history), /Synthetic webui fixture/);
  assert.match(JSON.stringify(history), /model submissions and compaction are disabled/);
  for (const file of ["favicon.svg", "icon-192.png", "manifest.webmanifest"]) {
    assert.equal((await fetch(`${base}/${file}`)).status, 200, file);
  }
  const worker = await fetch(`${base}/sw.js`);
  assert.equal(worker.headers.get("service-worker-allowed"), "/apps/1/preview/");
  const manifest = await json("/manifest.webmanifest");
  assert.equal(manifest.scope, "/apps/1/preview/");
  const stream = await fetch(`${base}/api/c/${id}/events`);
  assert.match(stream.headers.get("content-type")!, /text\/event-stream/);
  const reader = stream.body!.getReader();
  assert.match(Buffer.from((await reader.read()).value!).toString(), /stream open/);
  await reader.cancel();
  const created = await json("/api/conversations", {});
  await json(`/api/c/${created.conversationId}/commands`, { text: "/name Persistent scratch" });
  const refused = await fetch(`${base}/api/c/${id}/message`, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "do not call a provider" }) });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /disabled/);
  assert.equal(fs.existsSync(poison), false);
  assert.equal(fs.existsSync(path.join(root, "must-not-use-agent")), false);
  for (const name of ["workspace", "agent", "home", "bridge.sqlite"]) {
    assert.ok(fs.existsSync(path.join(app, ".preview", name)), name);
  }
  await pool.stopAll();
  pool = new AppServerPool(24100, () => {});
  options.appServers = pool;
  const restarted = await json("/api/conversations") as Listed;
  assert.equal(restarted.items.length, 4, "fixtures must not duplicate after restart");
  assert.equal(restarted.items.find((item) => item.conversationId === created.conversationId)?.name, "Persistent scratch");
});
