/**
 * `scripts/move-state-out.sh`: the contract is "move the database, point the environment at
 * it, and be able to put both back".
 *
 * The failures worth pinning are the ones that were silent while writing it:
 *
 *   - `mkdir -p <target>` before `mv` wraps the directory (`mv data /x/data` moves it *into*
 *     `/x/data`, giving `/x/data/data`), leaving a tree that looks plausible with no database
 *     at the path the environment was then pointed at;
 *   - a rollback that assumes the default location restores the environment and leaves the
 *     data behind, which reads as success;
 *   - the idle gate firing on a bridge that is running.
 *
 * These run against a throwaway project and an idle stub, never the real bridge or database.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile, execFileSync, spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SCRIPT = path.resolve(import.meta.dirname, "../scripts/move-state-out.sh");

/**
 * A clean environment: every `BRIDGE_*` variable removed before the overrides go in.
 *
 * The tests themselves run *inside* the bridge — a tool call inherits its environment — so
 * `BRIDGE_DB`, `BRIDGE_STATE_FILE` and friends are already set and point at the real
 * database. Inheriting them made the script find the live bridge and refuse to move, which
 * looked like a bug in the script and was the test leaking production into it.
 */
function cleanEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("BRIDGE_")) env[key] = value;
  }
  return { ...env, ...overrides };
}

function run(args: string[], env: Record<string, string> = {}, script = SCRIPT): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile("bash", [script, ...args], { env: cleanEnv(env) }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : ((error.code as number | undefined) ?? 1), out: `${stdout}${stderr}` });
    });
  });
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "move-state-test-"));
}

/** A project with a script copy, an `.env.durable`, and a WAL-mode database with one row. */
function makeProject(root: string): string {
  const project = path.join(root, "proj");
  fs.mkdirSync(path.join(project, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(project, "data"), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(project, "scripts", "move-state-out.sh"));
  fs.writeFileSync(
    path.join(project, ".env.durable"),
    `BRIDGE_DB=${project}/data/bridge.sqlite\nBRIDGE_STATE_FILE=${project}/data/state.json\nKEEP=this\n`,
  );
  execFileSyncNode(`
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(path.join(project, "data", "bridge.sqlite"))});
    db.exec("PRAGMA journal_mode=wal");
    db.exec("create table t(x)");
    db.exec("insert into t values ('hello')");
    db.close();
  `);
  fs.writeFileSync(path.join(project, "data", "bridge.log"), "a log\n");
  return project;
}

function execFileSyncNode(source: string): void {
  // Synchronous on purpose: the database has to exist before anything is asserted about it,
  // and a fire-and-forget `execFile` here raced the first assertion.
  execFileSync("node", ["-e", source]);
}

/** Rows from a database, to prove the move carried the contents and not just the file name. */
async function rows(dbPath: string): Promise<unknown[]> {
  return new Promise((resolve) => {
    execFile(
      "node",
      ["-e", `const {DatabaseSync}=require("node:sqlite");console.log(JSON.stringify(new DatabaseSync(${JSON.stringify(dbPath)},{readOnly:true}).prepare("select * from t").all()))`],
      (_error, stdout) => resolve(JSON.parse(stdout) as unknown[]),
    );
  });
}

/** An endpoint that always answers "idle", so the move can run without the real bridge. */
async function idleStub(): Promise<{ url: string; close(): void }> {
  const server = http.createServer((_req, res) => res.end("idle"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { url: `http://127.0.0.1:${port}/idle`, close: () => server.close() };
}

test("--help documents the data directory and the rollback", async () => {
  const { code, out } = await run(["--help"]);
  assert.equal(code, 0);
  assert.match(out, /\/workspace\/deploy\/data/);
  assert.match(out, /--rollback/);
  assert.doesNotMatch(out, /^set -u$/m);
});

test("no mode is a refusal, not a guess", async () => {
  const root = tempDir();
  try {
    const project = makeProject(root);
    const { code, out } = await run([], {}, localScript(project));
    assert.equal(code, 2);
    assert.match(out, /nothing to do/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** The copy inside a throwaway project: the script resolves its project from its own location. */
function localScript(project: string): string {
  return path.join(project, "scripts", "move-state-out.sh");
}

test("a move puts the database at the exact path, not nested inside it", async () => {
  const root = tempDir();
  const stub = await idleStub();
  try {
    const project = makeProject(root);
    const target = path.join(root, "deploy", "data");
    const { code, out } = await run(["--now", "--data-dir", target, "--wait", "5"], { BRIDGE_IDLE_URL: stub.url }, localScript(project));
    assert.equal(code, 0, out);

    // The bug this pins: `mkdir -p` before `mv` produced `deploy/data/data`.
    assert.equal(fs.existsSync(target), true, "the data is at the path asked for");
    assert.equal(fs.existsSync(path.join(target, "data")), false, "and not nested one level down");
    assert.deepEqual(await rows(path.join(target, "bridge.sqlite")), [{ x: "hello" }], "contents came with it");

    assert.equal(fs.existsSync(path.join(project, "data")), false, "the checkout no longer holds the database");

    const env = fs.readFileSync(path.join(project, ".env.durable"), "utf8");
    assert.match(env, new RegExp(`^BRIDGE_DB=${target}/bridge\\.sqlite$`, "m"));
    assert.match(env, new RegExp(`^BRIDGE_DATA_DIR=${target}$`, "m"), "logs follow the data");
    assert.match(env, new RegExp(`^BRIDGE_STATE_FILE=${target}/state\\.json$`, "m"));
    assert.match(env, /^KEEP=this$/m, "unrelated settings are left alone");
    assert.ok(fs.existsSync(path.join(project, ".env.durable.before-move")), "the original is kept");
  } finally {
    stub.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rollback puts the data and the environment back without being told where they went", async (t) => {
  const root = tempDir();
  const stub = await idleStub();
  try {
    const project = makeProject(root);
    const target = path.join(root, "deploy", "data");
    const moved = await run(["--now", "--data-dir", target, "--wait", "5"], { BRIDGE_IDLE_URL: stub.url }, localScript(project));
    assert.equal(moved.code, 0, moved.out);

    // No `--data-dir` here on purpose: the location is read from the file being replaced, so a
    // rollback cannot silently restore the env and leave the database behind.
    const { code, out } = await run(["--rollback"], {}, localScript(project));
    assert.equal(code, 0, out);
    assert.match(out, /moved the data back/);

    assert.equal(fs.existsSync(path.join(project, "data", "bridge.sqlite")), true);
    assert.deepEqual(await rows(path.join(project, "data", "bridge.sqlite")), [{ x: "hello" }]);
    const env = fs.readFileSync(path.join(project, ".env.durable"), "utf8");
    assert.match(env, /BRIDGE_DB=.*\/proj\/data\/bridge\.sqlite/, "back to the original path");
  } finally {
    stub.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a busy bridge is refused, not surprised", async () => {
  const root = tempDir();
  try {
    const project = makeProject(root);
    const target = path.join(root, "deploy", "data");
    // No idle endpoint: "cannot tell" has to count as busy, or a move lands under a live query.
    const { code, out } = await run(["--now", "--data-dir", target, "--wait", "0"], {
      BRIDGE_IDLE_URL: "http://127.0.0.1:9/idle",
    }, localScript(project));
    assert.equal(code, 1);
    assert.match(out, /never went idle/);
    assert.equal(fs.existsSync(path.join(project, "data", "bridge.sqlite")), true, "nothing was moved");
    assert.equal(fs.existsSync(target), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a non-empty target is refused rather than merged", async (t) => {
  const root = tempDir();
  const stub = await idleStub();
  try {
    const project = makeProject(root);
    const target = path.join(root, "deploy", "data");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "someone-elses.sqlite"), "not ours");
    const { code, out } = await run(["--now", "--data-dir", target, "--wait", "5"], { BRIDGE_IDLE_URL: stub.url }, localScript(project));
    assert.equal(code, 1);
    assert.match(out, /not empty/);
    assert.equal(fs.existsSync(path.join(project, "data", "bridge.sqlite")), true, "the original is intact");
  } finally {
    stub.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a running bridge is stopped and held down, so the supervisor cannot restart it mid-move", async () => {
  // The case the script has to get right on the real machine: `start-bridge.sh` is PID 1 in a
  // loop that re-executes node the moment it exits, so waiting for the process to die is not
  // enough — it comes back and opens the database the move is halfway through.
  //
  // The lever is the *database* lock, not `.start-bridge.pid`: PID 1 checks the supervisor lock
  // once on the way into its loop and never again, so claiming it does nothing to a PID 1 that
  // is already running. The database lock is checked on every start, and exit 75 makes the
  // supervisor sleep rather than retry. A decoy process stands in for the bridge.
  const root = tempDir();
  const stub = await idleStub();
  const decoys: number[] = [];
  try {
    const project = makeProject(root);
    const target = path.join(root, "deploy", "data");

    // The "bridge": a live process whose pid is in the database lock.
    const bridge = spawn("node", ["-e", "setTimeout(() => {}, 120000)"]);
    decoys.push(bridge.pid!);
    fs.writeFileSync(path.join(project, "data", "bridge.sqlite.lock"), String(bridge.pid));

    const { code, out } = await run(["--now", "--data-dir", target, "--wait", "5"], { BRIDGE_IDLE_URL: stub.url }, localScript(project));
    assert.equal(code, 0, out);
    assert.match(out, /stopping the bridge/);

    // The lock has to be gone afterwards or the bridge never comes back — the failure this
    // leaves behind is that the bot simply stops answering, with nothing in the log. It moves
    // *with* the data (it lives inside `data/`), so the release has to follow it there.
    assert.equal(
      fs.existsSync(path.join(target, "bridge.sqlite.lock")),
      false,
      "the hold is released after the move",
    );
    assert.equal(fs.existsSync(path.join(target, "bridge.sqlite")), true, "and the data still moved");
  } finally {
    for (const pid of decoys) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    stub.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a refusal happens before the bridge is touched", async (t) => {
  // Every check that can fail runs first. Otherwise a refusal leaves the bridge stopped *and*
  // the supervisor held, for a move that then does not happen.
  const root = tempDir();
  const stub = await idleStub();
  const decoys: number[] = [];
  try {
    const project = makeProject(root);
    const target = path.join(root, "deploy", "data");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "someone-elses.sqlite"), "not ours");

    const bridge = spawn("node", ["-e", "setTimeout(() => {}, 120000)"]);
    decoys.push(bridge.pid!);
    fs.writeFileSync(path.join(project, "data", "bridge.sqlite.lock"), String(bridge.pid));
    const supervisor = spawn("node", ["-e", "setTimeout(() => {}, 120000)"]);
    decoys.push(supervisor.pid!);
    fs.writeFileSync(path.join(project, ".start-bridge.pid"), String(supervisor.pid));

    const { code } = await run(["--now", "--data-dir", target, "--wait", "5"], { BRIDGE_IDLE_URL: stub.url }, localScript(project));
    assert.equal(code, 1);
    // The decoy is still alive: the bridge was never stopped for a move that was going to fail.
    assert.doesNotThrow(() => process.kill(bridge.pid!, 0), "the bridge is still running");
    assert.equal(
      fs.readFileSync(path.join(project, ".start-bridge.pid"), "utf8").trim(),
      String(supervisor.pid),
      "and the supervisor lock is untouched",
    );
  } finally {
    for (const pid of decoys) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    stub.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
