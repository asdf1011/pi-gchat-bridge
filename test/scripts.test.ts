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
