import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { createConnection } from "node:net";
import path from "node:path";
import test from "node:test";

const root = path.resolve(".");

test("browser discovery audit rejects omitted specs, exclusions and manual targets", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "browser-audit-"));
  const build = fs.readFileSync("BUILD.bazel", "utf8");
  const config = fs.readFileSync("playwright.config.ts", "utf8");
  fs.mkdirSync(path.join(scratch, "e2e/nested"), { recursive: true });
  fs.writeFileSync(path.join(scratch, "e2e/nested/new.spec.ts"), "");
  const check = (b: string, c = config) => {
    fs.writeFileSync(path.join(scratch, "BUILD.bazel"), b);
    fs.writeFileSync(path.join(scratch, "playwright.config.ts"), c);
    return JSON.parse(execFileSync("python3", ["-I", "-c", `
import importlib.util,json,sys
s=importlib.util.spec_from_file_location('audit',sys.argv[1])
a=importlib.util.module_from_spec(s);s.loader.exec_module(a)
a.ROOT=sys.argv[2]
print(json.dumps(a.e2e_target_problems()))
`, path.join(root, "bazel/audit.py"), scratch], { encoding: "utf8" })) as string[];
  };
  try {
    assert.deepEqual(check(build), [], "nested future specs are included by the target and matcher");
    assert.match(check(build.replace('name = "web-page-e2e"', 'name = "missing"')).join(), /missing/);
    assert.match(check(build.replaceAll('srcs = glob(["e2e/**/*.ts"])', 'srcs = ["e2e/web-page.spec.ts"]')).join(), /stage all/);
    assert.match(check(build.replace('["browser", "integration"]', '["browser", "integration", "manual"]')).join(), /manual/);
    assert.match(check(build, config.replace('testMatch: "**/*.spec.ts"', 'testMatch: "web-page.spec.ts"')).join(), /discover all/);
    fs.writeFileSync(path.join(scratch, "e2e/forgotten.spec.js"), "");
    assert.match(check(build).join(), /unsupported/);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test("browser runner refuses missing declared browser instead of using a user cache", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "browser-missing-"));
  try {
    const result = spawnSync(process.execPath, ["scripts/e2e-runner.mjs"], {
      encoding: "utf8", timeout: 30_000,
      env: { PATH: process.env.PATH, HOME: scratch, PLAYWRIGHT_BROWSERS_PATH: scratch, E2E_OUTPUTS: scratch },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Declared lock-matched Chromium failed preflight/);
    assert.doesNotMatch(result.stdout, /Isolated browser fixture/);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test("fixture servers use separate ephemeral ports and close even after a refused API call", async () => {
  const { startPageServer } = await import(new URL("../scripts/e2e-page-server.mjs", import.meta.url).href);
  const first = await startPageServer();
  const second = await startPageServer();
  const close = async (server: import("node:http").Server) => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  const a = `http://127.0.0.1:${first.address().port}`;
  const b = `http://127.0.0.1:${second.address().port}`;
  try {
    assert.notEqual(a, b);
    assert.equal((await fetch(a + "/")).status, 200);
    assert.equal((await fetch(b + "/")).status, 200);
    // HTTP/1.0 permits no Host. Use a raw request so the client cannot supply it.
    const withoutHost = await new Promise<string>((resolve, reject) => {
      const socket = createConnection(first.address().port, "127.0.0.1", () => {
        socket.write("GET / HTTP/1.0\r\nConnection: close\r\n\r\n");
      });
      let response = "";
      socket.setEncoding("utf8");
      socket.on("data", chunk => { response += chunk; });
      socket.once("end", () => resolve(response));
      socket.once("error", reject);
      socket.setTimeout(5000, () => socket.destroy(new Error("hostless request timed out")));
    });
    assert.match(withoutHost, /^HTTP\/1\.[01] 200 /);
    assert.equal((await fetch(a + "/")).status, 200, "server survives a request without Host");
    const refused = await fetch(a + "/api/conversations");
    assert.equal(refused.status, 503);
    assert.match(await refused.text(), /no session host/);
    await close(first);
    await assert.rejects(fetch(a + "/"));
    assert.equal((await fetch(b + "/")).status, 200);
  } finally { await close(first); await close(second); }
});

test("runner termination fails and reaps workers even when the CLI exits first", { timeout: 20_000 }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "browser-termination-"));
  const modules = path.join(scratch, "node_modules/@playwright/test");
  fs.mkdirSync(modules, { recursive: true });
  // Only lifecycle is under test here; the real browser's dependency failure is tested above.
  fs.copyFileSync("scripts/e2e-runner.mjs", path.join(scratch, "runner.mjs"));
  fs.writeFileSync(path.join(scratch, "e2e-page-server.mjs"), `
    import http from 'node:http';
    export async function startPageServer() {
      const server = http.createServer((req, res) => res.end('fixture'));
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      return server;
    }
  `);
  fs.writeFileSync(path.join(modules, "package.json"), JSON.stringify({ type: "module", exports: "./index.js" }));
  fs.writeFileSync(path.join(modules, "index.js"), `export const chromium = { launch: async () => ({version: () => 'fixture', close: async () => {}}) };`);
  fs.writeFileSync(path.join(modules, "cli.js"), `
    import {spawn} from 'node:child_process'; import fs from 'node:fs';
    fs.writeFileSync('cli.pid', String(process.pid));
    spawn(process.execPath, ['worker.mjs'], {stdio:'ignore'});
    setInterval(() => {}, 1000);
  `);
  fs.writeFileSync(path.join(scratch, "worker.mjs"), `
    import fs from 'node:fs';
    process.on('SIGTERM', () => {});
    fs.writeFileSync('worker.pid', String(process.pid));
    setInterval(() => {}, 1000);
  `);
  const runner = spawn(process.execPath, ["runner.mjs"], {
    cwd: scratch, stdio: "ignore",
    env: { PATH: process.env.PATH, HOME: scratch, E2E_OUTPUTS: scratch, PLAYWRIGHT_BROWSERS_PATH: scratch },
  });
  const exited = new Promise<number | null>((resolve, reject) => { runner.once("exit", resolve); runner.once("error", reject); });
  try {
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(path.join(scratch, "worker.pid")) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const worker = Number(fs.readFileSync(path.join(scratch, "worker.pid"), "utf8"));
    runner.kill("SIGTERM");
    assert.equal(await exited, 1, "cancellation must not turn a CLI exit into a passing test");
    // Linux can retain an already-dead orphan as a zombie until init reaps it.
    const stat = `/proc/${worker}/stat`;
    const state = fs.existsSync(stat) ? fs.readFileSync(stat, "utf8").split(") ")[1]!.split(" ")[0] : undefined;
    assert.ok(state === undefined || state === "Z", `worker still running after runner cleanup: ${state}`);
  } finally {
    runner.kill("SIGKILL");
    const pid = path.join(scratch, "cli.pid");
    if (fs.existsSync(pid)) {
      try { process.kill(-Number(fs.readFileSync(pid, "utf8")), "SIGKILL"); } catch { /* Already reaped. */ }
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
