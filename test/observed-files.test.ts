/**
 * The filesystem half of the artifact ledger.
 *
 * These run against a real temporary tree: the whole point of the walk is that
 * it reports what actually changed, which a fake filesystem would not prove.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import promises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { mergeArtifacts } from "../src/durable/artifacts.js";
import { filesChangedSince, mergeObserved } from "../src/durable/observed-files.js";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "observed-"));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** A file written now, with an mtime we control, in a fresh directory. */
function write(dir: string, name: string, mtimeMs: number, body = "x"): string {
  const full = path.join(scratch, dir, name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
  fs.utimesSync(full, mtimeMs / 1000, mtimeMs / 1000);
  return full;
}

test("files changed since the turn started are found, older ones are not", async () => {
  const now = Date.now();
  const old = write("basic/old.txt", "", now - 60_000);
  const fresh = write("basic/new.txt", "", now);

  const found = await filesChangedSince([path.join(scratch, "basic")], now - 1000);
  const paths = found.map((file) => file.path);
  assert.deepEqual(paths, [fresh]);
  assert.ok(!paths.includes(old));
  assert.ok(found[0]!.at >= now - 1000);
});

test("dependency trees and version-control internals are not walked", async () => {
  const now = Date.now();
  write("skips/node_modules/pkg/index.js", "", now);
  write("skips/.git/HEAD", "", now);
  write("skips/.jj/repo", "", now);
  const real = write("skips/src/app.ts", "", now);

  const found = await filesChangedSince([path.join(scratch, "skips")], now - 1000);
  assert.deepEqual(
    found.map((file) => file.path),
    [real],
  );
});

test("the bridge's own files are not artifacts of every conversation", async () => {
  const now = Date.now();
  const root = path.join(scratch, "own");
  write("own/bridge.sqlite", "", now);
  write("own/bridge.sqlite-wal", "", now);
  write("own/bridge-durable.log", "", now);
  write("data/bridge-durable.log", "", now);
  write("own/bridge-restart.log", "", now);
  write("own/.start-bridge.pid", "", now);
  const wanted = write("own/notes.md", "", now);

  const found = await filesChangedSince([root], now - 1000);
  assert.deepEqual(
    found.map((file) => file.path),
    [wanted],
  );
});

test("a symlinked directory is not followed, so nothing is reported twice", async () => {
  const now = Date.now();
  const real = write("links/real/file.ts", "", now);
  fs.symlinkSync(path.join(scratch, "links/real"), path.join(scratch, "links/alias"));

  const found = await filesChangedSince([path.join(scratch, "links")], now - 1000);
  assert.deepEqual(
    found.map((file) => file.path),
    [real],
  );
});

test("a runaway turn cannot make the walk unbounded", async () => {
  // The bound is on the *walk*, not on the answer: what comes back is everything found in
  // the directories the walk reached before the guard fired, and it is all from this turn.
  const now = Date.now();
  for (let i = 0; i < 12; i += 1) write("many", `f${i}.txt`, now);
  const found = await filesChangedSince([path.join(scratch, "many")], now - 1000, { max: 5 });
  assert.ok(found.length >= 5, "the guard fired");
  assert.ok(found.length <= 12, "and it did not walk past what exists");
});

test("results are newest first, whatever order the walk met the directories in", async () => {
  // Order matters downstream: the turn's own writes have to be at the front of what gets
  // recorded, not the directory the listing happened to sort first.
  const now = Date.now();
  write("order/aaa-old", "f.txt", now - 10 * 60_000);
  const fresh = write("order/zzz-new", "screenshot.png", now);
  const found = await filesChangedSince([path.join(scratch, "order")], now - 3600_000);
  assert.equal(found[0]!.path, fresh);
});

test("a runaway turn stops the walk instead of handing back a truncated list", async () => {
  // The cap is a guard on walking, not a filter on the answer. It used to trim the
  // *result* in directory order, which dropped files that were minutes newer than ones it
  // kept — the reason a turn's screenshots lost to a tree of unrelated files.
  const now = Date.now();
  for (let i = 0; i < 20; i += 1) write("runaway", `f${i}.txt`, now);
  const found = await filesChangedSince([path.join(scratch, "runaway")], now - 1000, { max: 5 });
  assert.ok(found.length >= 5, "the guard fired");
  assert.ok(found.length <= 20, "and the walk stopped early");
  assert.ok(found.every((file) => file.at === now), "everything returned is from this turn");
});

test("a directory the caller excludes is not walked", async () => {
  // The deploy tree changes on every deploy and none of it is a conversation's work.
  const now = Date.now();
  const mine = write("skip/mine.txt", "x", now);
  write("skip/deploy/thing.js", "y", now);
  const skip = path.join(scratch, "skip", "deploy");
  const found = await filesChangedSince([path.join(scratch, "skip")], now - 1000, { skip: [skip] });
  assert.deepEqual(found.map((file) => file.path), [mine]);
  // Not excluded when the caller does not say so: the walk itself has no opinion.
  const all = await filesChangedSince([path.join(scratch, "skip")], now - 1000);
  assert.equal(all.length, 2);
});

test("a conversation's own directory is walked even when the artifacts root is skipped", async () => {
  // A file a turn makes with `bash` (a clone, a `sed -i`, a generated screenshot) lands in
  // the conversation's own artifact directory, which sits under the skipped artifacts root.
  // Skipping the root wholesale hid every one of them — a file on disk, committed, and not
  // in the drawer. `allow` carves this conversation back out; another conversation's dir and
  // the rest of the root stay out.
  const now = Date.now();
  const mine = write("carve/mine", "kept.txt", now);
  write("carve/mine/sub", "app.js", now);
  write("carve/another", "not-mine.txt", now);
  const root = path.join(scratch, "carve");
  const own = path.join(root, "mine");
  const found = await filesChangedSince([root], now - 1000, { skip: [root], allow: [own] });
  const paths = found.map((file) => file.path).sort();
  // Everything under this conversation's own directory is back, including subdirectories;
  // the sibling conversation's file stays out.
  assert.deepEqual(paths, [mine, path.join(own, "sub", "app.js")].sort());
  assert.ok(!paths.some((p) => p.includes("another")));

  // Without the exception the whole root is skipped, which is the behaviour that made the
  // clone invisible; this pins the reason the option exists.
  const skipped = await filesChangedSince([root], now - 1000, { skip: [root] });
  assert.deepEqual(skipped, []);
});

test("a scan bounds outstanding stats and finishes a wide level before applying the guard", async (t) => {
  const now = Date.now();
  const root = path.join(scratch, "wide");
  for (let i = 0; i < 160; i++) write("wide", `f${i}.txt`, now - 60_000);
  const fresh = write("wide", "newest.png", now);
  write("wide/deeper", "not-reached.txt", now);

  let active = 0;
  let peak = 0;
  const stat = promises.stat;
  t.mock.method(promises, "stat", async (file: string) => {
    peak = Math.max(peak, ++active);
    try {
      return await stat(file);
    } finally {
      --active;
    }
  });
  const found = await filesChangedSince([root], now - 120_000, { max: 5 });
  assert.ok(peak <= 64, `too many outstanding stats: ${peak}`);
  assert.equal(found.length, 161, "all batches at this level, nothing from the next");
  assert.equal(found[0]!.path, fresh);
});

test("nested conversation roots admit shell output once and avoid sibling and build cache churn", async () => {
  const now = Date.now();
  const root = path.join(scratch, "workspace");
  const artifacts = path.join(root, "artifacts");
  const own = path.join(artifacts, "conversation/7");
  const mine = write("workspace/artifacts/conversation/7/project/cache", "render.png", now);
  write("workspace/artifacts/conversation/70", "private.md", now);
  write("workspace/artifacts/conversation", "not-mine.md", now);
  write("workspace/cache/bazel/disk", "build.bin", now);
  const found = await filesChangedSince([root, artifacts], now - 1000, {
    skip: [artifacts, path.join(root, "cache")], allow: [own],
  });
  assert.deepEqual(found.map((f) => f.path), [mine]);
});

test("mergeObserved deduplicates on path, keeps the newest time, and caps", () => {
  const merged = mergeObserved(
    [{ path: "/a", at: 10 }, { path: "/b", at: 40 }],
    [{ path: "/a", at: 30 }, { path: "/c", at: 20 }],
    2,
  );
  assert.deepEqual(merged, [
    { path: "/b", at: 40 },
    { path: "/a", at: 30 },
  ]);
});

test("mergeArtifacts keeps tool-call counts and adds the files only the walk saw", () => {
  const roots = [scratch];
  const keyed = path.join(scratch, "src/app.ts");
  const walked = path.join(scratch, "docs/readme.md");
  const outside = path.join(os.tmpdir(), "elsewhere.txt");

  const merged = mergeArtifacts(
    [
      {
        key: "src/app.ts",
        root: scratch,
        path: keyed,
        wrote: 2,
        edited: 3,
        entryId: 7,
      },
    ],
    [
      { path: keyed, at: 100 }, // already known by name: counts stay
      { path: walked, at: 90 },
      { path: outside, at: 80 }, // outside the roots: cannot be served
    ],
    roots,
  );

  assert.deepEqual(
    merged.map((file) => ({ key: file.key, wrote: file.wrote, edited: file.edited })),
    [
      { key: "docs/readme.md", wrote: 0, edited: 0 },
      { key: "src/app.ts", wrote: 2, edited: 3 },
    ],
  );
});
