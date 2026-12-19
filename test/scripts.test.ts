/**
 * The shell scripts in this repository must stay executable, in git.
 *
 * Not a style rule — a production incident. The container's command is a path to
 * `start-bridge.sh`, and the image is `node:*-slim`, whose `docker-entrypoint.sh`
 * prepends `node` when its argument is not a command on `PATH`. A script whose
 * executable bit had been lost in the repository therefore became
 *
 *     node /workspace/pi-chat-bridge/start-bridge.sh
 *     ERR_UNKNOWN_FILE_EXTENSION: Unknown file extension ".sh"
 *
 * and `restart: unless-stopped` turned that into a death loop. The bit is stored
 * in git, so a checkout or export restores whatever was committed: this test is
 * the thing that notices when it is committed as `100644`.
 *
 * It checks the working tree, which is what the container bind-mounts, and it
 * names the fix rather than just failing.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";

const projectRoot = new URL("..", import.meta.url).pathname;

/**
 * Every shell script a human or a supervisor is meant to run directly.
 *
 * `.restart-when-idle.sh` joins so its marker is asserted; `start-bridge-sdk.sh` was already gone
 * before this change. Two one-shot migrations were deleted in the same commit -- `.upgrade-restart.sh`
 * (completed, and it restarted a `dist/index.js` that no longer exists) and `.move-state-to-data.sh`
 * (its store move has happened; a dead `$PROJECT` would rewrite the live `BRIDGE_DB`).
 */
const SCRIPTS = ["start-bridge.sh", ".restart-bridge.sh", ".restart-when-idle.sh"];

test("the shell scripts are executable, with a shebang", () => {
  for (const name of SCRIPTS) {
    const file = path.join(projectRoot, name);
    if (!fs.existsSync(file)) continue; // a script may legitimately be removed

    const mode = fs.statSync(file).mode;
    assert.ok(
      (mode & 0o111) !== 0,
      `${name} is not executable — the container would run it as "node ${name}". ` +
        `Fix: chmod +x ${name} && jj commit (or git update-index --chmod=+x ${name})`,
    );

    const firstLine = fs.readFileSync(file, "utf8").split("\n", 1)[0] ?? "";
    assert.match(firstLine, /^#!\//, `${name} must start with a shebang, or the entrypoint cannot exec it`);
  }
});

/**
 * The restart scripts resolve the tree they are running in, and one of them used not to.
 *
 * `.restart-bridge.sh` carried the literal `/workspace/pi-gchat-bridge`, which stopped existing when
 * the deploy tree moved. Nothing failed: the lock was not found, `bridge_pid` came back empty,
 * nothing was killed, and the health check then reported HEALTHY against the process that had never
 * been asked to stop. A deploy logged success without deploying.
 *
 * So this runs each script's prologue and reads back what it resolved, rather than asserting a regex
 * against its text: a regex has to be edited alongside the bug it is meant to catch, while a run
 * reports the path it actually chose. `BRIDGE_PROJECT_DIR` is blanked so the probe cannot inherit an
 * export from whatever started the test run — not because the override would let a literal pass,
 * which it cannot: while the override is set the script never reads its own literal at all.
 *
 * The cut is a marker line the script itself carries, not a parse of its contents. An earlier version
 * counted braces and stopped at the first `mkdir`, which is a small bash parser that any new brace
 * mis-cuts; `# -- probe cut --` says in one line what the test needs to know.
 */
test("every script resolves its project from its own location", () => {
  for (const name of SCRIPTS) {
    const script = path.join(projectRoot, name);
    if (!fs.existsSync(script)) continue;
    const lines = fs.readFileSync(script, "utf8").split("\n");
    const cut = lines.findIndex((line) => line.trim() === "# -- probe cut --");
    // Not "required for the probe to work" -- a script with no marker is skipped here. What the
    // assertion buys is that a rewrite cannot *silently* drop the marker: removing it, or moving the
    // `PROJECT` assignment below it, fails loudly here instead of passing under a weaker check.
    assert.ok(cut > 0, `${name} must carry a "# -- probe cut --" marker above its first side effect`);

    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "restart-probe-"));
    try {
      const probe = path.join(scratch, "probe.sh");
      fs.writeFileSync(
        probe,
        // The scripts name it `PROJECT` or `PROJECT_DIR`; whichever is defined is the one to read.
        `${lines.slice(0, cut).join("\n")}\nprintf '%s\\n' "${"${PROJECT:-$PROJECT_DIR}"}"\n`,
        { mode: 0o755 },
      );
      const project = execFileSync("bash", [probe], {
        env: { ...process.env, BRIDGE_PROJECT_DIR: "", BRIDGE_DATA_DIR: scratch },
        encoding: "utf8",
        timeout: 15_000,
      }).trim();

      // The probe lives in `scratch`, so "the script's own directory" is `scratch`. That is the whole
      // property: the path comes from `BASH_SOURCE`, not from a literal somewhere in the text.
      assert.equal(
        fs.realpathSync(project),
        fs.realpathSync(scratch),
        `${name}: PROJECT must be the directory the script runs from, not a literal`,
      );
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
});

/**
 * The verdict at the end of `.restart-when-idle.sh`'s 90 s window.
 *
 * This block is the deploy path's answer to "did the restart happen", and it was wrong in both
 * directions: an old process still owning the store exited 0 as "cannot tell", and a different
 * process that never answered also exited 0. Testing the 90 s loop needs a stub bridge and 90
 * seconds, so this drives the decision alone -- the block from the last `bridge_pid` read to its
 * `exit`, with `bridge_pid` and `log` stubbed.
 */
test("the restart window's verdict distinguishes the three outcomes", () => {
  const script = path.join(projectRoot, ".restart-when-idle.sh");
  const lines = fs.readFileSync(script, "utf8").split("\n");
  const start = lines.findIndex((line) => line.includes("The loop is over"));
  assert.ok(start > 0, "the verdict block must be findable by its comment");
  const end = lines.findIndex((line, at) => at > start && line.includes("CANNOT SAY"));
  assert.ok(end > start, "the verdict block must end with the CANNOT SAY line");
  const block = [...lines.slice(start, end + 1), "exit 0"].join("\n");

  const run = (fakeNow: string): { status: number; log: string } => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-"));
    try {
      const probe = path.join(dir, "probe.sh");
      fs.writeFileSync(
        probe,
        [
          "set -u",
          "PORT=8081",
          "current=999",
          "bridge_pid() { printf '%s\\n' \"$FAKE_NOW\"; }",
          'log() { printf "LOG: %s\\n" "$*"; }',
          block,
        ].join("\n"),
        { mode: 0o755 },
      );
      try {
        const out = execFileSync("bash", [probe], {
          env: { ...process.env, FAKE_NOW: fakeNow },
          encoding: "utf8",
          timeout: 15_000,
        });
        return { status: 0, log: out };
      } catch (error) {
        const e = error as { status?: number; stdout?: string };
        return { status: e.status ?? -1, log: e.stdout ?? "" };
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  // The outcome the window exists for: a live process still owns the store and was never replaced.
  const same = run("999");
  assert.equal(same.status, 1, "the old process still owning the store is a failure, not a note");
  assert.match(same.log, /never replaced/, "and the line says so");

  // Something else took the store but never answered: a failed start, not an unidentifiable one.
  const other = run("1234");
  assert.equal(other.status, 1, "a different owner that never answered is a failure");
  assert.match(other.log, /did not answer within 90 s/, "and the line says which case it is");

  // Nothing owns the lock: honestly "cannot say", so the deploy is not failed on a guess.
  const none = run("");
  assert.equal(none.status, 0, "no owner is not evidence of a failed restart");
  assert.match(none.log, /CANNOT SAY/, "and it does not claim to know");
});

/**
 * The idle gate's allowlist of long-lived children.
 *
 * A permanent child the gate does not recognise keeps it shut until the deadline, and a deploy
 * armed behind it never lands. The adapters earned their place in the list that way, and the
 * Antigravity provider's `agy acp --stdio` session joined them for the same reason: pi-antigravity
 * keeps one ACP child for the life of the bridge, between turns too. This runs the script's own
 * classifier rather than matching its source, so the list can be reworded without breaking the
 * test, and asserts on the other side that ordinary work is still work.
 */
test("the idle gate ignores long-lived adapters and provider sessions", () => {
  const script = path.join(projectRoot, ".restart-when-idle.sh");
  const lines = fs.readFileSync(script, "utf8").split("\n");
  const start = lines.findIndex((line) => line.startsWith("is_long_lived_child()"));
  assert.ok(start > 0, "is_long_lived_child must be findable by its definition");
  const end = lines.findIndex((line, at) => at > start && line === "}");
  assert.ok(end > start, "is_long_lived_child must end with a closing brace");
  const fn = lines.slice(start, end + 1).join("\n");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "long-lived-"));
  try {
    const probe = path.join(dir, "probe.sh");
    fs.writeFileSync(
      probe,
      `${fn}\nfor c in "$@"; do if is_long_lived_child "$c"; then echo ignored; else echo busy; fi; done\n`,
      { mode: 0o755 },
    );
    const cases: Array<[string, string]> = [
      ["/root/.local/bin/agy acp --stdio ", "ignored"],
      ["/usr/local/bin/node /workspace/deploy/pi-gchat-bridge/dist/web-host.js", "ignored"],
      ["/usr/local/bin/node /workspace/deploy/pi-gchat-bridge/dist/chat-host.js", "ignored"],
      ["/usr/bin/bash -c sleep 30", "busy"],
      ["/root/.local/bin/agy --version ", "busy"],
    ];
    const out = execFileSync("bash", [probe, ...cases.map(([cmd]) => cmd)], {
      encoding: "utf8",
      timeout: 15_000,
    })
      .trim()
      .split("\n");
    assert.deepEqual(out, cases.map(([, expected]) => expected));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
