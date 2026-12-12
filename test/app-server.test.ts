import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { APP_MANIFEST, appByPath, appsIn, appProblem, serverProblem, validAppPath, type AppServer } from "../src/durable/apps.js";
import { AppServerPool, AppStartError, type AppServerSpec } from "../src/durable/app-server.js";

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const httpServer = `require('http').createServer((req,res) => res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');`;

function fixture(t: TestContext): { root: string; pool: AppServerPool; spec: (name: string, code: string, server?: Partial<AppServer>) => AppServerSpec } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "app-server-"));
  const pool = new AppServerPool(23100, () => {});
  t.after(async () => { await pool.stopAll(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, pool, spec: (name, code, server = {}) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    return { conversationId: 1, appPath: name, dir, server: {
      cmd: [process.execPath, "-e", code], ready: { timeoutMs: 5000 }, ...server,
    } };
  } };
}

async function until(condition: () => boolean, timeout = 5000): Promise<void> {
  const end = Date.now() + timeout;
  while (!condition()) {
    assert.ok(Date.now() < end, "condition timed out");
    await delay(20);
  }
}

test("manifest validation refuses unusable argv, readiness, durations and paths", () => {
  for (const value of ["foo-dev", "Foo_2.0"]) assert.equal(validAppPath(value), true);
  for (const value of ["foo/bar", "..", ".", ".hidden", "foo\\bar", "", 42]) assert.equal(validAppPath(value), false);
  assert.equal(serverProblem(undefined), undefined);
  assert.equal(serverProblem({ cmd: ["./run.sh"] }), undefined);
  for (const value of [null, [], { cmd: [] }, { cmd: [""] }, { cmd: ["x\0"] },
    { cmd: ["x"], ready: "yes" }, { cmd: ["x"], ready: { line: 1 } },
    { cmd: ["x"], ready: { timeoutMs: 0 } }, { cmd: ["x"], ready: { timeoutMs: Infinity } },
    { cmd: ["x"], idleStopMs: 2 ** 31 }, { cmd: ["x"], env: { "A=B": "x" } },
    { cmd: ["x"], env: { A: 1 } }]) {
    assert.ok(serverProblem(value as AppServer), JSON.stringify(value));
  }
  for (const port of [0, -1, NaN, 65535, 1.5]) assert.throws(() => new AppServerPool(port));
});

test("static markers retain their URLs; backend paths are explicit and all duplicate claims are refused", (t) => {
  const { root } = fixture(t);
  const manifests = {
    legacy: {}, backend: { server: { cmd: ["x"] } },
    good: { path: "good-dev", server: { cmd: ["x"] } },
    alpha: { path: "shared" }, beta: { path: "shared" },
    broken: { path: "broken", server: null },
  };
  for (const [name, manifest] of Object.entries(manifests)) {
    fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, name, APP_MANIFEST), JSON.stringify(manifest));
  }
  assert.deepEqual(appsIn(root).map((app) => app.path), ["good-dev", "legacy"]);
  assert.match(appProblem(root, "backend")!, /path/);
  assert.match(appProblem(root, "alpha")!, /duplicate/);
  assert.match(appProblem(root, "beta")!, /duplicate/);
  assert.equal(appByPath(root, "good"), undefined);
  assert.equal(appByPath(root, "good-dev")?.id, "good");
});

test("concurrent cold requests share a child; different apps reserve different ports before binding", async (t) => {
  const { pool, spec } = fixture(t);
  const slow = spec("slow", `setTimeout(() => { ${httpServer} }, 200)`);
  const other = spec("other", `setTimeout(() => { ${httpServer} }, 200)`);
  const [a, b, c] = await Promise.all([pool.ensure(slow), pool.ensure(slow), pool.ensure(other)]);
  assert.equal(a.port, b.port);
  assert.notEqual(a.port, c.port);
  assert.equal(pool.states().length, 2);
  assert.equal(await (await fetch(`http://127.0.0.1:${a.port}`)).text(), "ok");
  a.release(); b.release(); c.release();
});

test("readiness handles silent servers and split lines printed before bind", async (t) => {
  const { pool, spec } = fixture(t);
  const a = await pool.ensure(spec("silent", httpServer));
  a.release();
  const b = await pool.ensure(spec("early", `process.stdout.write('REA'); setTimeout(() => {
    process.stdout.write('DY'); setTimeout(() => { ${httpServer} }, 100);
  }, 50);`, { ready: { line: "READY", timeoutMs: 5000 } }));
  assert.equal(await (await fetch(`http://127.0.0.1:${b.port}`)).text(), "ok");
  b.release();
});

test("idle starts only after the last lease is released, and restart is on demand", async (t) => {
  const { pool, spec } = fixture(t);
  const app = spec("idle", httpServer, { idleStopMs: 60 });
  const [a, b] = await Promise.all([pool.ensure(app), pool.ensure(app)]);
  const oldPid = pool.states()[0]!.pid;
  a.release(); a.release();
  await delay(120);
  assert.equal(pool.states()[0]!.inFlight, 1);
  b.release();
  await until(() => pool.states().length === 0);
  const c = await pool.ensure(app);
  assert.notEqual(pool.states()[0]!.pid, oldPid);
  c.release();
});

test("failed starts return diagnostics and a corrected command can retry", async (t) => {
  const { pool, spec } = fixture(t);
  const app = spec("broken", "console.error('missing config'); process.exit(3)");
  const results = await Promise.allSettled([pool.ensure(app), pool.ensure(app)]);
  for (const result of results) {
    assert.equal(result.status, "rejected");
    if (result.status === "rejected") {
      assert.ok(result.reason instanceof AppStartError);
      assert.match(result.reason.detail, /missing config/);
    }
  }
  assert.equal(pool.states().length, 0);
  const lease = await pool.ensure(spec("broken", httpServer));
  lease.release();
  assert.equal(fs.readFileSync(path.join(app.dir, "server.log"), "utf8"), "");
});

test("missing executable, readiness timeout, missing cwd and log I/O failure leave no entry", async (t) => {
  const { pool, spec } = fixture(t);
  const missing = spec("missing", "", { cmd: ["/does-not-exist/app"] });
  await assert.rejects(pool.ensure(missing), /could not spawn/);
  await assert.rejects(pool.ensure(spec("timeout", "setInterval(()=>{},1000)", { ready: { timeoutMs: 80 } })), /timed out/);
  await assert.rejects(pool.ensure(spec("cwd", "", { cwd: "../../.." })), /escapes/);
  await assert.rejects(pool.ensure(spec("absent", "", { cwd: "missing" })), /missing/);
  const log = spec("log", httpServer);
  fs.mkdirSync(path.join(log.dir, "server.log"));
  await assert.rejects(pool.ensure(log), /cannot open server.log/);
  const symlink = spec("symlink", httpServer);
  const target = path.join(symlink.dir, "untouched");
  fs.writeFileSync(target, "keep");
  fs.symlinkSync(target, path.join(symlink.dir, "server.log"));
  await assert.rejects(pool.ensure(symlink), /cannot open server.log/);
  assert.equal(fs.readFileSync(target, "utf8"), "keep");
  assert.equal(pool.states().length, 0);
});

test("child gets only allowlisted ambient values, app-local HOME, explicit opt-ins, and managed PORT", async (t) => {
  const { pool, spec } = fixture(t);
  const injected = { GH_TOKEN: "test-gh-secret", GOOGLE_SERVICE_ACCOUNT_JSON: "test-google-secret",
    BRIDGE_DB: "/live/store", PUBSUB_SUBSCRIPTION: "live-subscription", NODE_OPTIONS: "--trace-warnings",
    UNRECOGNIZED_SECRET: "test-unknown-secret", HOME: "/not-the-app" };
  const saved = Object.fromEntries(Object.keys(injected).map((key) => [key, process.env[key]]));
  Object.assign(process.env, injected);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const app = spec("env", `const fs=require('fs'); fs.writeFileSync('env.json', JSON.stringify({
    absent: ${JSON.stringify(Object.keys(injected).filter((key) => key !== "HOME"))}.every(k => process.env[k] === undefined),
    home: process.env.HOME, path: process.env.PATH, explicit: process.env.EXPLICIT,
    port: process.env.PORT, base: process.env.APP_BASE_PATH, argv: process.argv[1]
  })); ${httpServer}`, { env: { EXPLICIT: "opted-in", PORT: "1", APP_BASE_PATH: "/wrong" } });
  app.server.cmd.push("$PORT");
  const lease = await pool.ensure(app);
  const env = JSON.parse(fs.readFileSync(path.join(app.dir, "env.json"), "utf8"));
  assert.equal(env.absent, true);
  assert.equal(env.home, app.dir);
  assert.equal(env.path, process.env.PATH);
  assert.equal(env.explicit, "opted-in");
  assert.equal(env.port, String(lease.port));
  assert.equal(env.base, "/apps/1/env");
  assert.equal(env.argv, String(lease.port));
  lease.release();
});

test("shutdown cancels pending starts and refuses new ones", async (t) => {
  const { pool, spec } = fixture(t);
  const pending = pool.ensure(spec("pending", "setInterval(()=>{},1000)"));
  const rejected = assert.rejects(pending, /cancelled|stopped/);
  await pool.stopAll();
  await rejected;
  assert.equal(pool.states().length, 0);
  await assert.rejects(pool.ensure(spec("late", httpServer)), /shutting down/);
});

test("shutdown kills the process group even when TERM is ignored", async (t) => {
  const { pool, spec } = fixture(t);
  const descendant = `process.on('SIGTERM',()=>{}); ${httpServer}`;
  const app = spec("group", `process.on('SIGTERM',()=>{});
    const child=require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], {stdio:'inherit'});
    require('fs').writeFileSync('descendant', String(child.pid));
    setInterval(()=>{},1000);`);
  const lease = await pool.ensure(app);
  const pid = Number(fs.readFileSync(path.join(app.dir, "descendant"), "utf8"));
  await pool.stopAll();
  await assert.rejects(fetch(`http://127.0.0.1:${lease.port}`));
  await until(() => {
    try { return fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(" ")[2] === "Z"; }
    catch { return true; }
  });
});

test("leader exit also terminates surviving descendants", async (t) => {
  const { pool, spec } = fixture(t);
  const app = spec("exit", `const child=require('child_process').spawn(process.execPath,
    ['-e', ${JSON.stringify(httpServer)}], {stdio:'inherit'});
    require('fs').writeFileSync('leader', String(process.pid)); setInterval(()=>{},1000);`);
  const lease = await pool.ensure(app);
  process.kill(Number(fs.readFileSync(path.join(app.dir, "leader"), "utf8")), "SIGKILL");
  await until(() => pool.states().length === 0);
  await assert.rejects(fetch(`http://127.0.0.1:${lease.port}`));
});
