/**
 * `scripts/deploy-tree.sh`: the contract is "a deploy directory is a revision, and it is not
 * the source tree".
 *
 * The two things worth pinning are the ones that were wrong in the old arrangement: that the
 * extracted tree carries no `.git`, no `dist/` and no runtime state of its own, and that a
 * revision that does not resolve fails *before* anything is moved into place. Both are assertions
 * about a real `git archive`, run against this repository, rather than a copy of the script's
 * statements — the failure they prevent (a deploy directory that is quietly the old tree, or a
 * deploy that half-replaced a running one) has no symptom.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SCRIPT = path.resolve(import.meta.dirname, "../scripts/deploy-tree.sh");
const REPO = path.resolve(import.meta.dirname, "..");
/** The deploy's data root, which is where `.env`, `.env.durable` and the store live. */
const DATA_ROOT = "/workspace/deploy/data";

function run(
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile("bash", [SCRIPT, ...args], { cwd: REPO, env: { ...process.env, ...extraEnv } }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : ((error.code as number | undefined) ?? 1), out: `${stdout}${stderr}` });
    });
  });
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "deploy-tree-test-"));
}

/** Whether this checkout has git history to deploy from. */
function hasGit(): boolean {
  try {
    fs.accessSync(path.join(REPO, ".git"));
    return true;
  } catch {
    // jj's colocated checkouts may carry the store elsewhere; ask git rather than guess.
    try {
      execFile("git", ["-C", REPO, "rev-parse", "HEAD"], () => undefined);
      return true;
    } catch {
      return false;
    }
  }
}

test("--help documents the deploy directory and the state it keeps out of it", async () => {
  const { code, out } = await run(["--help"]);
  assert.equal(code, 0);
  assert.match(out, /\/workspace\/deploy\/pi-gchat-bridge/);
  assert.match(out, /--from-worktree/);
  // The script body must not leak into its own help.
  assert.doesNotMatch(out, /^set -u$/m);
});

test("an unknown option is refused rather than ignored, and needs an argument", async () => {
  assert.equal((await run(["--nope"])).code, 2);
  assert.equal((await run(["--dir"])).code, 2);
  assert.equal((await run(["--source"])).code, 2);
});

test("a revision that does not resolve fails without creating the deploy directory", async () => {
  const dir = tempDir();
  const target = path.join(dir, "deploy", "pi-gchat-bridge");
  try {
    const { code, out } = await run(["--dir", target, "--no-build", "no-such-revision-xyz"]);
    assert.equal(code, 1, "a bad revision is a failure, not a deploy of whatever is around");
    assert.match(out, /cannot resolve revision/);
    assert.equal(fs.existsSync(target), false, "and nothing was moved into place");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--check reports and changes nothing", async () => {
  const dir = tempDir();
  const target = path.join(dir, "deploy", "pi-gchat-bridge");
  try {
    const { code, out } = await run(["--dir", target, "--check"]);
    // With no git history this branch cannot resolve a revision; that is still a refusal and
    // still leaves nothing behind, which is the property being tested.
    if (code === 0) assert.match(out, /would extract/);
    assert.equal(fs.existsSync(target), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the extracted tree is the revision: no .git, no runtime state, and a build of its own", async (t) => {
  if (!hasGit()) {
    t.skip("no git history in this checkout");
    return;
  }
  const dir = tempDir();
  const target = path.join(dir, "deploy", "pi-gchat-bridge");
  // A data root of its own: the tree is given its environment from there, and a test must not
  // read the deployment's real one.
  const data = path.join(dir, "data");
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, ".env.durable"), "BRIDGE_DB=/somewhere/else/bridge.sqlite\nALLOWED_SPACES=\n");
  // `.env` is copied into the tree, not linked: `dotenv/config` reads it from the tree's cwd,
  // and the deploy refuses a tree without it. A real data root always has one.
  fs.writeFileSync(
    path.join(data, ".env"),
    "GOOGLE_SERVICE_ACCOUNT_JSON=/etc/chat-bot-key.json\n",
  );
  try {
    // The build is minutes and is not what this is asserting, but it is no longer optional:
    // `--no-build` installs without a compiler, so the tree it produced could never be
    // started, and refusing that tree is what 2026-12-07's crash loop bought. The extraction
    // and the environment are the subject here; the build is the price of a tree at all.
    const { code, out } = await run(["--dir", target, "--data-root", data, "HEAD"]);
    assert.equal(code, 0, out);

    assert.equal(fs.existsSync(path.join(target, ".git")), false, "a deploy is not a clone");
    // `dist/` is the deploy's own build, not a stale copy of the checkout's: the archive has
    // none, and the tree is only swapped in once that build has produced the entrypoint.
    assert.ok(
      fs.existsSync(path.join(target, "dist/durable/main.js")),
      "the tree can start what it deployed",
    );
    // `node_modules` is expected: the deploy installs its own. What must not be there is a
    // *copy* of the source tree's 233M, which is what an `rsync`-style deploy would carry.
    //
    // Nothing in the tree points at the store. A symlink here would be a path that `rm -rf`
    // follows — deleting a deploy tree recursively would be one `-rf` away from the database —
    // so the tree carries no `data`, no `sessions`, and no `.env.durable.keys`, and no link to
    // any of them. What it carries is its own `.env.durable`, written with the paths resolved.
    //
    // `.env` is the exception, and is a *copy*: `dist/config.js` reads it through dotenv from
    // the tree's cwd, so a tree without it cannot start at all. `.env` being absent here was
    // 72da8ea's own claim, and its own code comment contradicted it — see the assertions below.
    for (const name of ["data", "sessions", ".env.durable.keys"]) {
      assert.equal(fs.existsSync(path.join(target, name)), false, `${name} must not be in the tree`);
    }
    const envPath = path.join(target, ".env.durable");
    assert.ok(fs.existsSync(envPath), "the tree carries its own environment");
    assert.equal(fs.lstatSync(envPath).isSymbolicLink(), false, "written, not linked");
    const env = fs.readFileSync(envPath, "utf8");
    assert.match(env, /^BRIDGE_DB=\//m, "BRIDGE_DB is an absolute path, not whatever the operator last wrote");
    assert.match(env, /^BRIDGE_LEDGER_PATH=\//m);

    // `.env` carries GOOGLE_SERVICE_ACCOUNT_JSON, which the durable engine requires, and
    // `dist/config.js` reads it with dotenv from the tree's cwd. A deploy without it produces a
    // tree that looks complete and dies on the first start -- that was 2026-12-03, for eight
    // hours. Asserted only when this machine has the real data root, since that is where the
    // file lives now; a checkout without one cannot produce it either.
    //
    // It is copied rather than linked because a link is a path that outlives the tree it belongs
    // to, which is the same reason `.env.durable` is written. (It *was* linked, and the tests
    // here asserted the link; 72da8ea removed links from the tree and left the assertion.)
    const envInDataRoot = path.join(data, ".env");
    if (fs.existsSync(envInDataRoot)) {
      const copied = path.join(target, ".env");
      assert.ok(fs.existsSync(copied), "the deploy tree must carry .env or the bridge cannot start");
      assert.equal(fs.lstatSync(copied).isSymbolicLink(), false, ".env is copied, not linked");
      assert.equal(
        fs.readFileSync(copied, "utf8"),
        fs.readFileSync(envInDataRoot, "utf8"),
        "and it is the data root's, byte for byte",
      );
    }

    // The sources that matter are present — a tree that extracted nothing would pass the
    // assertions above.
    assert.ok(fs.existsSync(path.join(target, "package.json")));
    assert.ok(fs.existsSync(path.join(target, "src", "web", "page.html")));
    assert.ok(fs.existsSync(path.join(target, ".restart-when-idle.sh")), "deploy.sh is unusable without it");

    // The keys file is state too, and for a specific reason: `start-bridge.sh` reads it to
    // learn which variables the *previous* config defined, so a key someone deleted can be
    // unset rather than surviving in the inherited environment. A deploy that reset it would
    // make "delete the line and restart" silently do nothing. When the data root has one, the
    // tree must point at it rather than carry a copy that the next deploy discards.
    // It is not linked either: the tree holds no runtime state at all, and the supervisor reads
    // this file from the data root.
    const keysInDataRoot = path.join(DATA_ROOT, ".env.durable.keys");
    if (fs.existsSync(keysInDataRoot)) {
      assert.equal(
        fs.existsSync(path.join(target, ".env.durable.keys")),
        false,
        ".env.durable.keys stays in the data root, not in the tree",
      );
    }

    // What is running has to be answerable from the tree itself.
    const rev = fs.readFileSync(path.join(target, ".deployed-rev"), "utf8");
    assert.match(rev, /^[0-9a-f]{40}$/m, "it records the commit it was made from");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a lean install is refused: --no-build produces a tree with no compiler and no entrypoint", async (t) => {
  if (!hasGit()) {
    t.skip("no git history in this checkout");
    return;
  }
  const dir = tempDir();
  const target = path.join(dir, "deploy", "pi-gchat-bridge");
  // Everything else a deploy checks is in order here: an environment that can start, a data
  // root with a store, a revision that resolves. What is missing is the entrypoint, and the
  // reason it is missing is the flag -- `--no-build` installs without `tsc`, so nothing in
  // the tree can ever produce it. 2026-12-07: a `--no-build` deploy at 16:48 swapped in this
  // exact tree, recorded itself as deployed, and the bridge crash-looped until someone built
  // it by hand. The refusal is the whole fix, so the assertion is on the refusal.
  const dataRoot = path.join(dir, "data");
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.writeFileSync(path.join(dataRoot, ".env"), "GOOGLE_SERVICE_ACCOUNT_JSON=/tmp/not-read.json\n");
  fs.writeFileSync(path.join(dataRoot, ".env.durable"), "BRIDGE_DB=/somewhere/else/bridge.sqlite\n");
  try {
    const { code, out } = await run(["--dir", target, "--no-build", "HEAD"], { BRIDGE_DATA_ROOT: dataRoot });
    assert.notEqual(code, 0, "it must fail rather than deploy a tree that cannot start");
    assert.match(out, /REFUSING/, "it says so before the swap");
    assert.match(out, /dist\/durable\/main\.js/, "and names the entrypoint nothing here can produce");
    assert.match(out, /--no-build/, "and the flag that made the tree, so the fix is obvious");
    assert.equal(fs.existsSync(target), false, "the running tree is untouched");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a tree that cannot start is refused before the swap, not deployed", async (t) => {
  if (!hasGit()) {
    t.skip("no git history in this checkout");
    return;
  }
  const dir = tempDir();
  const target = path.join(dir, "deploy", "pi-gchat-bridge");
  // A data root with no `.env` reproduces 2026-12-03: the tree extracts and builds fine and
  // then dies on `Missing required env var GOOGLE_SERVICE_ACCOUNT_JSON`. The deploy must say
  // so and leave the running tree alone, because "deployed, then crash-loops" looks exactly
  // like "deployed" from the outside.
  const dataRoot = path.join(dir, "data");
  fs.mkdirSync(dataRoot, { recursive: true });
  // The environment is present and fine; it is `.env` that is missing. Without this the run
  // stops earlier, at `no .env.durable`, and never reaches the refusal this is about.
  fs.writeFileSync(path.join(dataRoot, ".env.durable"), "BRIDGE_DB=/somewhere/else/bridge.sqlite\n");
  try {
    const { code, out } = await run(["--dir", target, "--no-build", "HEAD"], { BRIDGE_DATA_ROOT: dataRoot });
    assert.notEqual(code, 0, "the deploy must fail rather than produce a tree that cannot start");
    assert.match(out, /REFUSING/, "it says why, before the swap");
    assert.match(out, /\.env/, "and names what is missing");
    assert.equal(fs.existsSync(target), false, "nothing was installed: the running tree is untouched");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
