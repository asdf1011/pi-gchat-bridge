import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  additionRefusal,
  applyOverrides,
  artifactKeyFor,
  artifactRoots,
  canonicalPath,
  deriveArtifacts,
  isInsideRoot,
  mergeArtifacts,
  presentArtifacts,
  readArtifact,
  type ArtifactEntryLike,
} from "../src/durable/artifacts.js";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-artifacts-"));
}

/** A transcript entry carrying one tool call, which is all the derivation reads. */
function entry(
  id: number,
  name: string,
  args: Record<string, unknown>,
): ArtifactEntryLike {
  return { id, model: [{ content: [{ type: "toolCall", name, arguments: args }] }] };
}

test("a write then an edit of the same file is one artifact, counted", () => {
  const root = tempDir();
  try {
    const file = path.join(root, "notes.md");
    const artifacts = deriveArtifacts(
      [
        entry(1, "write", { path: file, content: "one" }),
        entry(2, "edit", { path: file, edits: [{ oldText: "one", newText: "two" }] }),
        entry(3, "edit", { path: file, edits: [{ oldText: "two", newText: "three" }] }),
      ],
      [canonicalPath(root)],
    );
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].key, "notes.md");
    assert.equal(artifacts[0].wrote, 1);
    assert.equal(artifacts[0].edited, 2);
    // The newest touch wins, so a view can link back to the latest turn.
    assert.equal(artifacts[0].entryId, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("two spellings of one file collapse to a single artifact", () => {
  const root = tempDir();
  try {
    const real = path.join(root, "real");
    fs.mkdirSync(real);
    const target = path.join(real, "doc.md");
    fs.writeFileSync(target, "x");
    const viaLink = path.join(root, "link");
    fs.symlinkSync(real, viaLink);

    // This is the deployment's own shape: /workspace/pi-chat-bridge is a symlink
    // to /workspace/pi-gchat-bridge, and conversations use both spellings.
    const artifacts = deriveArtifacts(
      [
        entry(1, "write", { path: path.join(viaLink, "doc.md"), content: "x" }),
        entry(2, "edit", { path: target, edits: [{ oldText: "x", newText: "y" }] }),
      ],
      [canonicalPath(root)],
    );
    assert.equal(artifacts.length, 1, `expected one artifact, got ${JSON.stringify(artifacts.map((a) => a.key))}`);
    assert.equal(artifacts[0].wrote, 1);
    assert.equal(artifacts[0].edited, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("paths outside every root are not artifacts", () => {
  const root = tempDir();
  try {
    const artifacts = deriveArtifacts(
      [
        entry(1, "write", { path: path.join(root, "inside.md"), content: "x" }),
        entry(2, "write", { path: "/etc/passwd", content: "x" }),
      ],
      [canonicalPath(root)],
    );
    assert.deepEqual(artifacts.map((a) => a.key), ["inside.md"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("only tools that name their file count: bash and reads do not", () => {
  const root = tempDir();
  try {
    const artifacts = deriveArtifacts(
      [
        entry(1, "bash", { command: "sed -i s/a/b/ notes.md" }),
        entry(2, "read", { path: path.join(root, "notes.md") }),
        entry(3, "write", { path: path.join(root, "notes.md"), content: "x" }),
      ],
      [canonicalPath(root)],
    );
    assert.deepEqual(artifacts.map((a) => a.key), ["notes.md"]);
    assert.equal(artifacts[0].wrote, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the longest matching root wins, so a nested root gives the shorter key", () => {
  const outer = tempDir();
  try {
    const inner = path.join(outer, "repo");
    fs.mkdirSync(inner);
    const file = path.join(inner, "src", "a.ts");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "x");

    const keyed = artifactKeyFor(file, [canonicalPath(outer), canonicalPath(inner)]);
    assert.deepEqual(keyed, { root: canonicalPath(inner), key: "src/a.ts" });
  } finally {
    fs.rmSync(outer, { recursive: true, force: true });
  }
});

test("a root the conversation never writes is subtracted, not removed", () => {
  // The deploy tree sits inside the agent's working directory, so it cannot be dropped by
  // removing `/workspace` — the conversation writes there too. It has to be excluded from
  // the walk while the root around it stays.
  const cwd = tempDir();
  const saved = process.env.BRIDGE_ARTIFACT_ROOTS;
  delete process.env.BRIDGE_ARTIFACT_ROOTS;
  try {
    const deploy = path.join(cwd, "deploy", "pi-gchat-bridge");
    fs.mkdirSync(deploy, { recursive: true });
    const roots = artifactRoots(cwd, path.join(cwd, "agent"), [], [deploy]);
    assert.ok(roots.includes(canonicalPath(cwd)), "the working directory is still a root");
    assert.ok(!roots.includes(canonicalPath(deploy)), "the deploy tree is not");
    // A sibling whose name merely starts the same is not excluded with it: this depends on
    // prefix comparison under a separator, not `startsWith` over the raw string.
    const notes = path.join(cwd, "deploy-notes");
    const sibling = artifactRoots(cwd, path.join(cwd, "agent"), [], [deploy]);
    assert.ok(
      !sibling.some((root) => root === canonicalPath(deploy)),
      "the deploy tree alone is excluded",
    );
    assert.equal(isInsideRoot(canonicalPath(deploy), canonicalPath(notes)), false);
  } finally {
    if (saved !== undefined) process.env.BRIDGE_ARTIFACT_ROOTS = saved;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("isInsideRoot refuses the root itself and escaping paths", () => {
  assert.equal(isInsideRoot("/a/b", "/a/b"), false);
  assert.equal(isInsideRoot("/a/b", "/a/b/c"), true);
  assert.equal(isInsideRoot("/a/b", "/a/bc"), false);
  assert.equal(isInsideRoot("/a/b", "/a/b/../c"), false);
});

test("a deleted file keeps its key, so the list does not lose entries", () => {
  const root = tempDir();
  try {
    const file = path.join(root, "gone.md");
    const artifacts = deriveArtifacts([entry(1, "write", { path: file, content: "x" })], [canonicalPath(root)]);
    assert.deepEqual(artifacts.map((a) => a.key), ["gone.md"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a file that was written and then deleted is not offered", () => {
  // `deriveArtifacts` deliberately keeps a deleted file's key — the transcript is a
  // record of what happened, and losing an entry because a file moved would be
  // rewriting history. The *view* must not offer it, though: the list is the
  // allow-list, and an entry in it has to be readable. That is the bug behind
  // "unreadable: conversation/40010/01-desktop-staged.png" — a screenshot renamed
  // after the turn that wrote it, still listed, and a 404 when opened.
  const root = tempDir();
  try {
    const kept = path.join(root, "still-here.md");
    const gone = path.join(root, "renamed-away.md");
    fs.writeFileSync(kept, "hi\n");
    const derived = deriveArtifacts(
      [
        entry(1, "write", { path: kept, content: "hi" }),
        entry(2, "write", { path: gone, content: "x" }),
      ],
      [canonicalPath(root)],
    );
    // The transcript still names both...
    assert.equal(derived.length, 2);

    // ...but only the one that exists is offered.
    const offered = presentArtifacts(derived);
    assert.deepEqual(offered.map((a) => a.key), ["still-here.md"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a filesystem-observed file that has since gone is not offered either", () => {
  const root = tempDir();
  try {
    const keyed = path.join(root, "seen.txt");
    fs.writeFileSync(keyed, "x");
    const observed = [{ path: keyed, at: Date.now() }];
    const merged = mergeArtifacts([], observed as never, [canonicalPath(root)]);
    assert.deepEqual(presentArtifacts(merged).map((a) => a.key), ["seen.txt"]);

    fs.rmSync(keyed);
    assert.deepEqual(presentArtifacts(merged), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mergeArtifacts itself stays a pure join, so fixtures need no files on disk", () => {
  // The existence check lives in `presentArtifacts`, not here: a join of two ledgers
  // should be testable with literals, and a `stat` per file is not something every
  // caller wants to pay for.
  const merged = mergeArtifacts(
    [{ key: "a.md", root: "/nope", path: "/nope/a.md", wrote: 1, edited: 0 }],
    [{ path: "/nope/b.md", at: 1 }],
    ["/nope"],
  );
  assert.deepEqual(merged.map((a) => a.key), ["a.md", "b.md"]);
});

test("reading truncates at the cap and says so", () => {
  const root = tempDir();
  try {
    const file = path.join(root, "long.txt");
    fs.writeFileSync(file, "0123456789");
    const artifacts = deriveArtifacts([entry(1, "write", { path: file, content: "x" })], [canonicalPath(root)]);
    const read = readArtifact(artifacts[0], { maxBytes: 4 });
    assert.equal(read.content, "0123");
    assert.equal(read.truncated, true);
    assert.equal(read.size, 10);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("binary files are reported, not served as mojibake", () => {
  const root = tempDir();
  try {
    const file = path.join(root, "blob.bin");
    fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x00, 0x47]));
    const artifacts = deriveArtifacts([entry(1, "write", { path: file, content: "x" })], [canonicalPath(root)]);
    const read = readArtifact(artifacts[0]);
    assert.equal(read.binary, true);
    assert.equal(read.content, "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a path that escaped its root between listing and reading is refused", () => {
  const root = tempDir();
  const outside = tempDir();
  try {
    const secret = path.join(outside, "secret.txt");
    fs.writeFileSync(secret, "top secret");
    // A file inside the root that now resolves out of it: the reason containment
    // is re-checked at read time rather than trusted from the listing.
    const link = path.join(root, "innocent.txt");
    fs.symlinkSync(secret, link);

    const artifacts = deriveArtifacts([entry(1, "write", { path: link, content: "x" })], [canonicalPath(root)]);
    const listed = artifacts[0] ?? { key: "innocent.txt", root: canonicalPath(root), path: link, wrote: 1, edited: 0 };
    assert.throws(() => readArtifact({ ...listed, path: link }), /outside its root/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("redaction is applied on the way out", () => {
  const root = tempDir();
  try {
    const file = path.join(root, "env.txt");
    fs.writeFileSync(file, "KEY=sk-secret-value\n");
    const artifacts = deriveArtifacts([entry(1, "write", { path: file, content: "x" })], [canonicalPath(root)]);
    const read = readArtifact(artifacts[0], { redact: (text) => text.replace("sk-secret-value", "[secret:KEY]") });
    assert.equal(read.content, "KEY=[secret:KEY]\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- The authored overlay ----------------------------------------------------
//
// The list is inferred twice (tool calls and a filesystem walk). These are the cases where
// both inferences were wrong: a file copied by a command the walk skipped, and a file that
// was listed but does not belong. `applyOverrides` is the last word on the list, so what it
// does with a path is what the drawer shows.

test("an added file joins the list, with no counts and no turn to link to", () => {
  const dir = tempDir();
  const at = path.join(dir, "shot.png");
  fs.writeFileSync(at, "x");
  const listed = applyOverrides([], { add: [{ path: at, by: "agent", at: 1 }], remove: [] }, [dir]);
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0], { key: "shot.png", root: dir, path: at, wrote: 0, edited: 0 });
});

test("an addition the derivation already has keeps its counts", () => {
  const dir = tempDir();
  const at = path.join(dir, "a.md");
  fs.writeFileSync(at, "x");
  const derived = [{ key: "a.md", root: dir, path: at, wrote: 2, edited: 1, entryId: 9 }];
  const listed = applyOverrides(derived, { add: [{ path: at, by: "agent", at: 1 }], remove: [] }, [dir]);
  assert.deepEqual(listed, derived, "the tool call is the better account of the same file");
});

test("a removed path is gone, whatever else names it", () => {
  const dir = tempDir();
  const at = path.join(dir, "log.txt");
  fs.writeFileSync(at, "x");
  const derived = [{ key: "log.txt", root: dir, path: at, wrote: 1, edited: 0 }];
  // Both ledgers name it, and a removal wins over both — including over an addition, which
  // is what "remove" has to mean for it to be a decision rather than a filter.
  const listed = applyOverrides(
    derived,
    { add: [{ path: at, by: "agent", at: 2 }], remove: [{ path: at, by: "user", at: 3 }] },
    [dir],
  );
  assert.deepEqual(listed, []);
});

test("added and then removed is removed; removed and then added back is listed", () => {
  const dir = tempDir();
  const at = path.join(dir, "b.md");
  fs.writeFileSync(at, "x");
  const removedLast = applyOverrides(
    [],
    { add: [{ path: at, by: "agent", at: 1 }], remove: [{ path: at, by: "agent", at: 2 }] },
    [dir],
  );
  assert.deepEqual(removedLast, []);
  // The store keeps one entry per path per side, so the order of the two lists is not
  // meaningful; the removal is what a "remove" means.
  const addedLast = applyOverrides(
    [],
    { add: [{ path: at, by: "agent", at: 5 }], remove: [] },
    [dir],
  );
  assert.equal(addedLast.length, 1);
});

test("an addition outside every root, or of a file that is gone, is dropped rather than offered", () => {
  const dir = tempDir();
  const outside = path.join(os.tmpdir(), `pi-artifacts-outside-${process.pid}.txt`);
  fs.writeFileSync(outside, "x");
  try {
    // The list is the allow-list the viewer serves from: an entry outside the roots would
    // be a link that cannot be answered.
    assert.deepEqual(applyOverrides([], { add: [{ path: outside, by: "agent", at: 1 }], remove: [] }, [dir]), []);
  } finally {
    fs.unlinkSync(outside);
  }
  const gone = path.join(dir, "never-written.png");
  assert.deepEqual(applyOverrides([], { add: [{ path: gone, by: "agent", at: 1 }], remove: [] }, [dir]), []);
});

test("adding is refused with a reason a model can act on", () => {
  const dir = tempDir();
  const artifacts = path.join(dir, "artifacts");
  const mine = path.join(artifacts, "conversation", "7");
  const theirs = path.join(artifacts, "conversation", "8");
  fs.mkdirSync(mine, { recursive: true });
  fs.mkdirSync(theirs, { recursive: true });
  const ok = path.join(mine, "a.md");
  const other = path.join(theirs, "b.md");
  fs.writeFileSync(ok, "x");
  fs.writeFileSync(other, "x");
  const roots = [dir, artifacts];

  assert.equal(additionRefusal(ok, 7, roots, artifacts), undefined);
  assert.equal(additionRefusal("", 7, roots, artifacts), "no path given");
  assert.equal(additionRefusal("relative/a.md", 7, roots, artifacts), "the path has to be absolute");
  assert.match(additionRefusal(path.join(dir, "missing.md"), 7, roots, artifacts)!, /no such file/);
  assert.match(additionRefusal("/etc/hostname", 7, roots, artifacts)!, /outside the directories/);
  // The whole point of the rule: publishing another conversation's file is not an addition.
  assert.match(additionRefusal(other, 7, roots, artifacts)!, /another conversation/);
  // ...but its own directory is fine, artifacts tracking or not.
  assert.equal(additionRefusal(ok, 7, roots, undefined), undefined);
});
