/** Exercise the compiled primary adapter, not only a resolver supplied by a test. */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AppServerPool } from "../src/durable/app-server.js";
import { acceptAdapterLink } from "../src/session-host/fork-adapter.js";
import { serveSessionHost } from "../src/session-host/link.js";
import type { SessionHost } from "../src/session-host/api.js";
import { startArtifactsServer } from "../src/web/artifacts-server.js";

test("primary origin refuses backend source and speech discovery; artifact backend and legacy speech still work", { timeout: 60000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "primary-app-boundary-"));
  const conversationDir = path.join(root, "conversation", "1");
  const write = (name: string, manifest: unknown): void => {
    const dir = path.join(conversationDir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "app.json"), JSON.stringify(manifest));
    fs.writeFileSync(path.join(dir, "index.html"), "<script>primaryOriginAuthority()</script>");
    fs.writeFileSync(path.join(dir, "source.js"), "source must not be exposed");
    fs.writeFileSync(path.join(dir, "speech.html"), "legacy speech");
  };
  // Sorted before legacy, so the old speech discovery would choose the backend.
  write("a-checkout", { path: "backend", speech: true, server: {
    cmd: [process.execPath, "-e", "require('http').createServer((req,res)=>res.end('backend '+req.url)).listen(Number(process.env.PORT),'127.0.0.1')"],
    ready: { timeoutMs: 5000 },
  } });
  write("b-invalid", { path: "invalid", speech: true, server: null });
  write("legacy", { speech: true });
  const seam = { info: async () => ({ dbPath: "unused", cwd: root, startedAt: 1 }) } as SessionHost;
  const objectHost = serveSessionHost(seam);
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const child = fork(new URL("../dist/web-host.js", import.meta.url), [], {
    execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "advanced",
    env: { PATH: process.env.PATH, HOME: root, BRIDGE_WEB_PORT: String(port), BRIDGE_ARTIFACTS_DIR: root,
      BRIDGE_WEB_DEFAULT_PROVIDER: "preview", BRIDGE_WEB_DEFAULT_MODEL: "disabled" },
  });
  const ready = { ready: false, startedAt: Date.now() };
  acceptAdapterLink(objectHost, child, "primary-boundary-test", ready);
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const pool = new AppServerPool(24800, () => {});
  const artifacts = await startArtifactsServer({ port: 0, seam, appServers: pool, conversationDirFor: () => conversationDir });
  t.after(async () => {
    child.kill("SIGKILL"); await exited;
    await pool.stopAll(); artifacts.closeAllConnections();
    await new Promise<void>((resolve) => artifacts.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("primary adapter did not start: " + output)), 30000);
    child.stdout!.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("WEB_ADAPTER_LISTENING ")) { ready.ready = true; clearTimeout(timer); resolve(); }
    });
    child.stderr!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.once("exit", () => { clearTimeout(timer); reject(new Error("adapter exited: " + output)); });
  });
  const primary = `http://127.0.0.1:${port}`;
  for (const app of ["a-checkout", "b-invalid", "backend"]) {
    for (const file of ["index.html", "source.js", "app.json", "speech.html"]) {
      assert.equal((await fetch(`${primary}/apps/1/${app}/${file}`)).status, 404, `${app}/${file}`);
    }
    assert.equal((await fetch(`${primary}/apps/1/${app}/report`, { method: "POST", body: "{}" })).status, 404);
  }
  const speech = await fetch(`${primary}/api/c/1/speech`);
  assert.equal(speech.status, 200);
  assert.match(await speech.text(), /\/apps\/1\/legacy\/speech.html/);
  assert.equal(await (await fetch(`${primary}/apps/1/legacy/speech.html`)).text(), "legacy speech");
  const artifactOrigin = `http://127.0.0.1:${(artifacts.address() as net.AddressInfo).port}`;
  const backend = await fetch(`${artifactOrigin}/apps/1/backend/index.html`);
  assert.equal(backend.status, 200);
  assert.equal(await backend.text(), "backend /apps/1/backend/index.html");
  assert.equal((await fetch(`${artifactOrigin}/apps/1/invalid/index.html`)).status, 404);
});
