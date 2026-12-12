import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";

import { AppServerPool } from "../src/durable/app-server.js";
import { startArtifactsServer } from "../src/web/artifacts-server.js";
import type { SessionHost } from "../src/session-host/api.js";

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) { assert.ok(Date.now() < deadline, "condition timed out"); await delay(20); }
}

async function fixture(t: TestContext, cold = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-proxy-"));
  const app = path.join(dir, "checkout");
  fs.mkdirSync(app);
  fs.writeFileSync(path.join(app, "app.json"), JSON.stringify({ path: "preview", server: {
    cmd: [process.execPath, "server.mjs"], idleStopMs: 80, ready: { timeoutMs: 5000 },
  } }));
  fs.writeFileSync(path.join(app, "server.mjs"), `import http from 'node:http'; import fs from 'node:fs';
    const server = http.createServer(async (req, res) => {
      if (req.url === process.env.APP_BASE_PATH + '/stream') {
        res.writeHead(200, {'Content-Type': 'text/event-stream'}); res.write('data: first\\n\\n');
        const timer=setInterval(()=>res.write('data: next\\n\\n'),20);
        res.on('close',()=>{ clearInterval(timer); fs.writeFileSync('closed','yes'); }); return;
      }
      if (req.url === process.env.APP_BASE_PATH + '/drop') { res.writeHead(200); res.write('partial'); setTimeout(()=>res.destroy(),30); return; }
      const chunks=[]; for await (const chunk of req) chunks.push(chunk);
      res.writeHead(req.url === process.env.APP_BASE_PATH + '/missing' ? 404 : 200, {'Content-Type':'application/json',
        'Connection':'x-private', 'X-Private':'remove', 'X-App':'keep'});
      res.end(JSON.stringify({method:req.method,url:req.url,headers:req.headers,body:Buffer.concat(chunks).toString()}));
    }); setTimeout(()=>server.listen(Number(process.env.PORT),'127.0.0.1'), ${cold ? 250 : 0});`);
  const pool = new AppServerPool(23600, () => {});
  const server = await startArtifactsServer({ port: 0, seam: {} as SessionHost,
    conversationDirFor: (id) => id === 1 ? dir : undefined, appServers: pool });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await pool.stopAll();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, app, pool, origin, base: `${origin}/apps/1/preview` };
}

test("backend owns methods, query strings and report route; proxy strips hop headers and edge credentials", async (t) => {
  const { base, origin } = await fixture(t);
  const response = await fetch(`${base}/api/deep?q=%2F`, { method: "PUT", body: "uploaded",
    headers: { Authorization: "Bearer test-token", Cookie: "CF_Authorization=test-access",
      "Cf-Access-Jwt-Assertion": "test-jwt", "X-Forwarded-Host": "spoofed", "X-Forwarded-For": "spoofed" } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-private"), null);
  assert.equal(response.headers.get("x-app"), "keep");
  const result = await response.json() as { method: string; url: string; body: string; headers: Record<string, string> };
  assert.equal(result.method, "PUT");
  assert.equal(result.url, "/apps/1/preview/api/deep?q=%2F");
  assert.equal(result.body, "uploaded");
  assert.equal(result.headers["x-forwarded-prefix"], "/apps/1/preview");
  assert.equal(result.headers["x-forwarded-host"], new URL(origin).host);
  for (const name of ["authorization", "cookie", "cf-access-jwt-assertion", "x-forwarded-for"]) assert.equal(result.headers[name], undefined);
  const report = await fetch(`${base}/report`, { method: "POST", body: "report" });
  assert.equal(report.status, 200);
  assert.equal((await report.json() as { body: string }).body, "report");
  const missing = await fetch(`${base}/missing`);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json() as { url: string }).url, "/apps/1/preview/missing");
  const escaped = await fetch(`${origin}/apps/1/%70review/api`);
  assert.equal((await escaped.json() as { url: string }).url, "/apps/1/%70review/api");
  assert.equal((await fetch(`${origin}/apps//1/preview/`)).status, 404);
});

test("stream remains held past idle timeout; client disconnect closes upstream and releases the lease", async (t) => {
  const { base, app, pool } = await fixture(t);
  const response = await fetch(`${base}/stream`);
  const reader = response.body!.getReader();
  await reader.read();
  await delay(160);
  assert.equal(pool.states()[0]!.inFlight, 1);
  await reader.cancel();
  await until(() => fs.existsSync(path.join(app, "closed")));
  await until(() => pool.states().length === 0);
});

test("disconnect during cold start does not leak a lease", async (t) => {
  const { base, pool } = await fixture(t, true);
  const req = http.get(`${base}/`);
  req.on("error", () => {});
  await until(() => pool.states().length === 1);
  req.destroy();
  await until(() => pool.states().length === 0);
});

test("upstream truncation ends the downstream rather than leaving a hung response", async (t) => {
  const { base, pool } = await fixture(t);
  const response = await fetch(`${base}/drop`, { signal: AbortSignal.timeout(3000) });
  await assert.rejects(response.text());
  await until(() => pool.states().length === 0);
});

test("reports resolve explicit static paths, malformed escapes are 400, unavailable backends never serve source", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-routes-"));
  const app = path.join(dir, "source");
  fs.mkdirSync(app);
  fs.writeFileSync(path.join(app, "app.json"), JSON.stringify({ path: "public" }));
  let reported: string | undefined;
  const server = await startArtifactsServer({ port: 0, seam: {} as SessionHost,
    conversationDirFor: () => dir, onReport: (report) => { reported = report.appName; } });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/apps/1`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal((await fetch(`${base}/public/report`, { method: "POST", body: "{}" })).status, 204);
  assert.equal(reported, "source");
  assert.equal(fs.readdirSync(path.join(app, "reports")).length, 1);
  assert.equal((await fetch(`${base}/source/report`, { method: "POST", body: "{}" })).status, 404);
  for (const suffix of ["%E0%A4%A/report", "%E0%A4%A/"]) {
    assert.equal((await fetch(`${base}/${suffix}`, { method: "POST", body: "{}" })).status, 400);
  }
  fs.writeFileSync(path.join(app, "index.html"), "must not serve this");
  fs.writeFileSync(path.join(app, "app.json"), JSON.stringify({ path: "public", server: { cmd: ["missing"] } }));
  const unavailable = await fetch(`${base}/public/`);
  assert.equal(unavailable.status, 503);
  assert.doesNotMatch(await unavailable.text(), /must not serve/);
});
