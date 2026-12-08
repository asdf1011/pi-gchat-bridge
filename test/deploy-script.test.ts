/**
 * `scripts/deploy.sh`: the contract that matters is "nothing moves until the bridge is idle".
 *
 * Not a shell-script test for its own sake. The whole reason this script exists is that the steps
 * of a deploy were spread across scripts that each half-knew the story, and the one thing that has
 * actually gone wrong is the order: the tree was swapped out before the restart that needs idle,
 * so a declined restart left the running process executing deleted files.
 *
 * So the assertions are about what does *not* happen: a staging failure never reaches the swap, and
 * a gate that never opens leaves the live tree and its contents exactly as they were.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const SCRIPT = path.resolve(import.meta.dirname, "../scripts/deploy.sh");

function run(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile("bash", [SCRIPT, ...args], { env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : ((error.code as number | undefined) ?? 1), out: `${stdout}${stderr}` });
    });
  });
}

test("--help prints the usage and exits 0", async () => {
  const { code, out } = await run(["--help"]);
  assert.equal(code, 0);
  assert.match(out, /npm run deploy/);
  assert.match(out, /--now/);
  // The script body must not leak into its own help.
  assert.doesNotMatch(out, /^set -u$/m);
});

test("an unknown option is refused rather than ignored", async () => {
  const { code, out } = await run(["--nope"]);
  assert.equal(code, 2);
  assert.match(out, /unknown option/);
});

test("--quiet and --wait need numbers", async () => {
  assert.equal((await run(["--quiet", "soon"])).code, 2);
  assert.equal((await run(["--wait"])).code, 2);
});

test("with nothing staged, the live tree is not touched and the next step is named", async () => {
  // deploy.sh cannot stage for itself — the deploy tree has no `.git` to extract a revision from —
  // so its contract starts at "somebody staged a tree". What it owes when nobody did is to stop
  // before the swap and say which command to run, because the swap is what strands a running
  // process.
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "deploy-nostage-"));
  const deployDir = path.join(dir, "pi-gchat-bridge");
  // A live tree, and something in it a swap would destroy.
  fs.mkdirSync(path.join(deployDir, "dist", "durable"), { recursive: true });
  fs.writeFileSync(path.join(deployDir, "dist", "durable", "main.js"), "// the running build\n");
  fs.writeFileSync(path.join(deployDir, ".deployed-rev"), "live-one\n" + "0".repeat(40) + "\n2026-01-01T00:00:00Z\n");

  const { code, out } = await new Promise<{ code: number; out: string }>((resolve) => {
    execFile("bash", [SCRIPT, "--dir", deployDir], { env: process.env }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : ((error.code as number | undefined) ?? 1), out: `${stdout}${stderr}` });
    });
  });
  try {
    assert.equal(code, 1, "non-zero, so a caller cannot ignore it");
    assert.match(out, /no staged tree/);
    assert.match(out, /prepare-deploy-directory\.sh/, "and it names the command that would stage one");
    // Nothing was moved: this is the assertion the 2026-12-07 incident would have failed.
    assert.equal(
      fs.readFileSync(path.join(deployDir, "dist", "durable", "main.js"), "utf8"),
      "// the running build\n",
      "the live tree is exactly as it was",
    );
    assert.match(
      fs.readFileSync(path.join(deployDir, ".deployed-rev"), "utf8"),
      /^live-one$/m,
      "and still says what it said",
    );
    assert.equal(fs.existsSync(`${deployDir}.previous`), false, "nothing was moved aside");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an unfinished staging is refused rather than swapped in", async () => {
  // A `.staging` directory exists but has no build: half a tree from an interrupted prepare. It
  // looks like a tree from the outside, which is why it is refused by name rather than swapped.
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "deploy-halfstage-"));
  const deployDir = path.join(dir, "pi-gchat-bridge");
  fs.mkdirSync(deployDir, { recursive: true });
  fs.mkdirSync(`${deployDir}.staging`, { recursive: true });
  fs.writeFileSync(`${deployDir}.staging/package.json`, "{}\n");
  try {
    const { code, out } = await new Promise<{ code: number; out: string }>((resolve) => {
      execFile("bash", [SCRIPT, "--dir", deployDir], { env: process.env }, (error, stdout, stderr) => {
        resolve({ code: error === null ? 0 : ((error.code as number | undefined) ?? 1), out: `${stdout}${stderr}` });
      });
    });
    assert.equal(code, 1);
    assert.match(out, /no build/);
    assert.ok(fs.existsSync(deployDir), "the live directory is untouched");
    assert.ok(fs.existsSync(`${deployDir}.staging`), "and the half-tree is left for inspection");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a swap that did not restart is reported as NOT restarted, and the old tree is kept", async () => {
  // The failure this exists for: after the swap, the gate found no lock (it read the path from a
  // tree that had just been renamed), logged "nothing to restart", and exited 0 — which deploy.sh
  // read as success. It then wrote `swapped` into .deployed-rev while the old process was still
  // serving, and deleted the old tree. A claim written before the check is a claim nobody made.
  //
  // The stand-in gate here exits 0 without restarting anything, which is exactly that case.
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "deploy-norestart-"));
  const deployDir = path.join(dir, "pi-gchat-bridge");
  const stage = `${deployDir}.staging`;
  // A "live" tree with a revision, and a staging one that is complete enough to swap.
  for (const tree of [deployDir, stage]) {
    fs.mkdirSync(path.join(tree, "dist", "durable"), { recursive: true });
    fs.writeFileSync(path.join(tree, "dist", "durable", "main.js"), `// ${tree}\n`);
  }
  fs.writeFileSync(path.join(deployDir, ".deployed-rev"), "old-one\n" + "0".repeat(40) + "\n2026-01-01T00:00:00Z\n");
  fs.writeFileSync(path.join(stage, ".deployed-rev"), "new-one\n" + "1".repeat(40) + "\n2026-01-02T00:00:00Z\n");
  // A gate that says "nothing to do" and exits 0 — the misleading success.
  fs.writeFileSync(path.join(deployDir, ".restart-when-idle.sh"), "#!/usr/bin/env bash\nexit 0\n");

  const { code, out } = await new Promise<{ code: number; out: string }>((resolve) => {
    execFile("bash", [SCRIPT, "--dir", deployDir, "--now"], { env: { ...process.env, BRIDGE_PORT: "0" } }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : ((error.code as number | undefined) ?? 1), out: `${stdout}${stderr}` });
    });
  });
  try {
    assert.equal(code, 1, "not a success: the bridge is still on the old tree");
    assert.match(out, /NOT restarted/);
    // The swap happened, so the new revision IS on disk — the point is that it is not running.
    assert.match(fs.readFileSync(path.join(deployDir, ".deployed-rev"), "utf8"), /^new-one$/m);
    assert.doesNotMatch(
      fs.readFileSync(path.join(deployDir, ".deployed-rev"), "utf8"),
      /^swapped /m,
      "no claim of a swap-and-restart that did not happen",
    );
    assert.ok(fs.existsSync(`${deployDir}.previous`), "the old tree is kept, so nothing is lost");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--help names the order the steps happen in", async () => {
  const { code, out } = await run(["--help"]);
  assert.equal(code, 0);
  // The gate is the point: a swap before it is the failure this script is arranged to prevent.
  assert.match(out, /wait/i);
  assert.match(out, /swap/i);
  assert.match(out, /prepare-deploy-directory\.sh/);
});
