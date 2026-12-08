/**
 * `start-bridge.sh`: the retry loop must survive the directory it logs to disappearing
 * under it.
 *
 * Not a style rule — a production incident, 2026-12-06. The supervisor logged to
 * `<tree>/data/bridge-durable.log` because `BRIDGE_DATA_DIR` was not in the container's
 * environment, and a deploy stopped putting `data/` in the tree (72da8ea, "no symlinks into
 * the store"). The swap deleted the directory. Everything after that failed twice over:
 *
 *   - `node … >> "$LOG_FILE"` is a redirection in the child, so an unopenable log file kills
 *     the child *before node runs* — the bridge never started;
 *   - the line saying so went to the file that could not be opened — so the supervisor was
 *     silent for nine hours while it retried, and the only trace was a log that simply
 *     stopped.
 *
 * The loop now recreates `$DATA_DIR` each pass, and `log()` writes to stderr when the file
 * will not open, which is what `docker logs` shows. Both are asserted here, against a
 * throwaway project and a bridge stub — never the real supervisor, which is PID 1.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const SCRIPT = path.resolve(import.meta.dirname, "../start-bridge.sh");

/**
 * A clean environment: every `BRIDGE_*` variable removed before the overrides go in.
 *
 * These tests run *inside* the bridge, so a tool call's environment already names the real
 * database and data directory; inheriting them would point the script under test at the
 * live store.
 */
function cleanEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("BRIDGE_")) env[key] = value;
  }
  return { ...env, ...overrides };
}

async function waitFor<T>(
  what: string,
  timeoutMs: number,
  probe: () => T | undefined | false,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Direct children of a pid, from `/proc` — this image has no `pgrep` for scripts to use. */
function childrenOf(pid: number): number[] {
  const children: number[] = [];
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
      // `pid (comm) state ppid …`: comm can contain spaces, so cut after the last ")".
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(fields[1]) === pid) children.push(Number(entry));
    } catch {
      // Raced with the process exiting. Not a child we can use, and not a failure.
    }
  }
  return children;
}

function cmdline(pid: number): string {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
  } catch {
    return "";
  }
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const timeout = new Promise<void>((resolve) => setTimeout(resolve, 15000).unref());
  await Promise.race([exited, timeout]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

/**
 * A throwaway project the supervisor can start from: the entrypoint exists (so no build is
 * attempted), the environment names a subscription (or the script exits at its refusal), and
 * `cron/` exists beside it so it does not fall back to `/workspace` for its siblings.
 */
function makeProject(root: string, env: string[]): string {
  const project = path.join(root, "proj");
  fs.mkdirSync(path.join(project, "dist", "durable"), { recursive: true });
  fs.mkdirSync(path.join(root, "cron"), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(project, "start-bridge.sh"));
  fs.writeFileSync(path.join(project, ".env.durable"), env.join("\n") + "\n");
  // Stands in for the bridge: stays up long enough to count as healthy, so the retry
  // that follows a kill is the immediate one rather than the escalated backoff.
  fs.writeFileSync(path.join(project, "dist", "durable", "main.js"), "setTimeout(() => {}, 120000);\n");
  return project;
}

test("the restart loop recreates a data directory that disappeared under it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "start-bridge-test-"));
  const project = path.join(root, "proj");
  const dataDir = path.join(project, "data");
  const logFile = path.join(dataDir, "bridge-durable.log");
  const decoys: number[] = [];
  let supervisor: ChildProcess | undefined;
  let output = "";

  try {
    makeProject(root, ["PUBSUB_SUBSCRIPTION=projects/p/subscriptions/s"]);
    const supervisorScript = path.join(project, "start-bridge.sh");

    supervisor = spawn("bash", [supervisorScript], {
      cwd: root,
      env: cleanEnv({ BRIDGE_ROOT: root, BRIDGE_DATA_DIR: dataDir }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    supervisor.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    supervisor.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));

    await waitFor("the supervisor to start the bridge", 30000, () =>
      fs.existsSync(logFile) && fs.readFileSync(logFile, "utf8").includes("engine=durable"),
    );

    const bridgePid = await waitFor("the bridge process", 30000, () =>
      childrenOf(supervisor!.pid!).find((pid) => cmdline(pid).includes("main.js")),
    );
    decoys.push(bridgePid);

    // The deploy's swap, in miniature: the directory the supervisor writes to is gone.
    fs.rmSync(dataDir, { recursive: true, force: true });
    process.kill(bridgePid, "SIGTERM");

    // The line that used to vanish now goes to the container's log — an operator can see
    // why the retries are failing without going to look for the missing file.
    await waitFor("the supervisor to report the unwritable log", 15000, () =>
      /not writable/.test(output),
    );

    // And the next pass puts the directory back, so the retry after that can succeed.
    await waitFor("the data directory to come back", 30000, () =>
      fs.existsSync(logFile) && fs.readFileSync(logFile, "utf8").includes("loading .env.durable"),
    );
  } catch (error) {
    // A failed wait on a background process with no output is unreadable; carry both.
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "(no log file)";
    const walk = (dir: string): string => fs.readdirSync(dir).map((e) => `${dir.split("/").pop()}/${e}`).join(" ");
    const tree = fs.existsSync(root) ? walk(root) + " | proj: " + (fs.existsSync(project) ? walk(project) : "(none)") : "(none)";
    const st = supervisor ? `exitCode=${supervisor.exitCode} signal=${supervisor.signalCode}` : "(no child)";
    throw new Error(`${(error as Error).message}\n${st}\nfiles: ${tree}\nsupervisor output:\n${output}\n${logFile}:\n${log}`);
  } finally {
    // The loop respawns the bridge stub, so collect whatever it has now as well as the
    // one this test killed -- a leaked stub outlives the test and keeps the runner alive.
    if (supervisor?.pid) {
      for (const pid of childrenOf(supervisor.pid)) decoys.push(pid);
    }
    if (supervisor) await stop(supervisor);
    for (const pid of decoys) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already exited: the supervisor's own shutdown killed it.
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * The log directory has to survive a deploy, which means it cannot be a default inside the
 * tree: `prepare-deploy-directory.sh` extracts the revision with `git archive` and puts no `data/` in
 * what it builds, so a directory the supervisor created there is deleted by the next
 * deploy -- taking the log, and `.env.durable.keys`, with it.
 *
 * The tree's `.env.durable` says where the state lives (`prepare-deploy-directory.sh` copies it from the
 * data root), and the supervisor has to believe it rather than the environment it happened
 * to be started with. On 2026-12-06 the environment did not carry `BRIDGE_DATA_DIR` at all.
 */
test("the state directory is the one .env.durable names, not one inside the tree", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "start-bridge-test-"));
  const state = path.join(root, "state");
  const logFile = path.join(state, "bridge-durable.log");
  const decoys: number[] = [];
  let supervisor: ChildProcess | undefined;
  let output = "";

  try {
    const project = path.join(root, "proj");
    makeProject(root, [
      "PUBSUB_SUBSCRIPTION=projects/p/subscriptions/s",
      `BRIDGE_DATA_DIR=${state}`,
    ]);

    // No BRIDGE_DATA_DIR in the environment -- the container's supervisor on the day.
    supervisor = spawn("bash", [path.join(project, "start-bridge.sh")], {
      cwd: root,
      env: cleanEnv({ BRIDGE_ROOT: root }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    supervisor.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    supervisor.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));

    await waitFor("the log to appear where .env.durable says the state is", 30000, () =>
      fs.existsSync(logFile) && fs.readFileSync(logFile, "utf8").includes("engine=durable"),
    );

    assert.equal(
      fs.existsSync(path.join(project, "data")),
      false,
      "the supervisor put its state inside the tree, where the next deploy deletes it",
    );

    decoys.push(...childrenOf(supervisor.pid!));
  } catch (error) {
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "(no log file)";
    throw new Error(`${(error as Error).message}\nsupervisor output:\n${output}\n${logFile}:\n${log}`);
  } finally {
    if (supervisor?.pid) decoys.push(...childrenOf(supervisor.pid));
    if (supervisor) await stop(supervisor);
    for (const pid of decoys) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already exited: the supervisor's own shutdown killed it.
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
