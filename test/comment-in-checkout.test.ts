/**
 * A comment on a file the *checkout* holds, not the conversation directory.
 *
 * The deployment this bridge runs in keeps `BRIDGE_ARTIFACTS_DIR` inside a checkout:
 * `<repo>/artifacts/conversation/<id>`. `initArtifactRepo` deliberately does not nest a
 * repository inside an existing one, so the conversation directory belongs to the
 * checkout's repository — and a conversation can therefore hold a comment on
 * `src/durable/host.ts` as well as on `conversation/7/a.sh`.
 *
 * That combination used to refuse every comment with
 * `No such path: <repo>/src/durable/docs/…`: the path was derived by stripping two
 * components off the repository directory, which is only right when the repository *is*
 * the conversation directory. These tests pin the fix at the seam a browser actually
 * reaches, rather than only at the path helper.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { BridgeHost } from "../src/durable/host.js";
import { commitTurn, contentFingerprint, initArtifactRepo, reviewSnapshot } from "../src/durable/artifact-vcs.js";
import { inProcessSessionHost } from "../src/session-host/inprocess.js";

function haveJj(): boolean {
  try {
    execFileSync("jj", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const skip = haveJj() ? false : "jj not installed";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "comment-in-checkout-"));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

let counter = 0;

/**
 * A checkout-shaped repository with a conversation directory inside it, and a
 * seam wired the way `durable/main.ts` wires it: one repo for the conversation,
 * and every artifact root in `roots`.
 */
async function deployment(): Promise<{
  seam: ReturnType<typeof inProcessSessionHost>;
  /** The host itself, for the methods the seam does not expose (drafts, addDraftComment). */
  host: BridgeHost;
  conversationId: number;
  repo: string;
  conversation: string;
  parent: string;
}> {
  // `<parent>/checkout`, and `parent` is a root but *not* a repository — the shape of
  // `PI_CWD=/workspace` with the checkout one level below it. A key written against
  // the parent (`checkout/docs/planning/plan.md`) is then correct and yet cannot be
  // resolved by asking the parent, which is the case that refused a comment.
  const parent = path.join(scratch, `parent-${++counter}`);
  const checkout = path.join(parent, "checkout");
  fs.mkdirSync(path.join(checkout, "docs/planning"), { recursive: true });
  fs.mkdirSync(path.join(checkout, "artifacts/conversation/7"), { recursive: true });
  await initArtifactRepo(checkout);

  fs.writeFileSync(path.join(checkout, "docs/planning/plan.md"), "# Plan\n\nThe job.\n");
  fs.writeFileSync(path.join(checkout, "artifacts/conversation/7/a.sh"), "echo hi\n");
  assert.ok(await commitTurn(checkout, 1));

  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  harness.resume();
  const host = Object.create(BridgeHost.prototype) as BridgeHost;
  Object.assign(host, {
    harness,
    context: BACKGROUND_CONTEXT,
    modelRuntime: {
      getModel: () => undefined,
      getModels: () => [],
      getAllAvailable: async () => [],
    } as unknown as ModelRuntime,
    cwd: checkout,
    dbPath: ":memory:",
    pending: new Map(),
  });

  const conversation = path.join(checkout, "artifacts/conversation/7");
  const seam = inProcessSessionHost({
    host,
    // The parent first, as `PI_CWD` is: it is a root the origin keys files against,
    // and it is not a repository, which is exactly what has to be survived.
    roots: [parent, path.join(checkout, "artifacts"), checkout],
    artifactRepoFor: () => conversation,
  });
  const created = await host.createNamed("threads/A", { model: { provider: "p", modelId: "m" } });
  return { seam, host, conversationId: created.conversationId, repo: checkout, conversation, parent };
}

test("a comment on a file in the checkout is accepted and anchors to a real line", { skip }, async () => {
  const { seam, conversationId, repo } = await deployment();

  const created = await seam.addComment(conversationId, {
    repo,
    file: "docs/planning/plan.md",
    selection: { line: 3 },
    text: "who is this for?",
  });
  assert.ok("comment" in created, `expected a comment, got ${JSON.stringify(created)}`);
  assert.equal(created.comment.file, "docs/planning/plan.md");
  assert.equal(created.comment.anchors.length, 1);
  assert.equal(created.comment.anchors[0]!.content, "The job.", "anchored to the line that was named");

  const listed = await seam.comments(conversationId);
  assert.equal(listed?.[0]?.state, "visible");
  assert.deepEqual(listed?.[0]?.positions, [3]);

  // A quote instead of a line number has to land in the same place: a rendered
  // document reports text, and the host is what turns it into an address.
  const quoted = await seam.addComment(conversationId, {
    repo,
    file: "docs/planning/plan.md",
    selection: { quote: "The job." },
    text: "and this heading?",
  });
  assert.ok("comment" in quoted);
  assert.equal(quoted.comment.anchors[0]!.content, "The job.");
});

test("a './'-prefixed key is still a draft, and matches for the duplicate check", { skip }, async () => {
  // `addDraftComment` stores the comment under the *normalised* key, then looked for it under the
  // raw one to set `draft: true`. A finding typed `./docs/planning/plan.md` was therefore stored
  // and never marked a draft — a comment that `submit` cannot find, so the batch reports success
  // and the other side is never told. Silent, and exactly the shape of review this series is
  // about. The duplicate check had the same comparison and merely missed the duplicate.
  const { host, conversationId, conversation } = await deployment();

  const first = await host.addDraftComment(
    conversationId,
    { repo: conversation, file: "./docs/planning/plan.md", line: 3, text: "who is this for?", author: "review" },
    7,
  );
  assert.ok("id" in first, `expected a draft, got ${JSON.stringify(first)}`);

  const drafts = await host.draftCommentIds(conversationId, 7);
  assert.equal(drafts.length, 1, "the comment is a draft under the normalised key, so submit can find it");

  // A second finding on the same file is still attributed to the same stored key — the half of
  // the comparison this fixes. (The duplicate *refusal* additionally compares the anchored line,
  // which needs the seam's annotation and does not fire on a host with no seam. That is a separate
  // gap in the duplicate check, not in the key reading pinned here.)
  await host.addDraftComment(
    conversationId,
    { repo: conversation, file: "./docs/planning/plan.md", line: 4, text: "a different note", author: "review" },
    7,
  );
  const stored = await host.comments(conversationId);
  assert.deepEqual(
    stored.map((comment: { file: string }) => comment.file),
    ["docs/planning/plan.md", "docs/planning/plan.md"],
    "both are stored under the normalised key, not under what the caller typed",
  );
  assert.equal((await host.draftCommentIds(conversationId, 7)).length, 2, "and both are drafts");
});

test("a comment resolves against the repository the caller names, not the conversation's own", { skip }, async () => {
  // The deployment this runs in keeps each conversation's clones *inside* its directory:
  // `conversation/151322/bridge`, `conversation/151322/skills`. The conversation directory itself
  // is not a repository, and the reviewed clone is a nested one beside it, so a key like
  // `src/durable/host.ts` is a file in the clone and nothing at all relative to the conversation.
  //
  // `locateInHistory` was called with the *conversation's* repository no matter what the caller
  // said, and searched outward from there. A reviewer naming the right repository still had its
  // file looked for in the wrong place — the one input that could have answered directly was the
  // one dropped. This pins the parameter that was ignored.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "comment-nested-"));
  const conversation = path.join(dir, "conversation", "151322");
  const clone = path.join(conversation, "bridge");
  fs.mkdirSync(path.join(clone, "artifacts/conversation/151322"), { recursive: true });
  fs.mkdirSync(path.join(conversation, "artifacts/conversation/151322"), { recursive: true });
  // The reviewed clone is its own repository, nested beside the conversation's own directory.
  await initArtifactRepo(clone);
  fs.mkdirSync(path.join(clone, "src/durable"), { recursive: true });
  fs.writeFileSync(path.join(clone, "src/durable/host.ts"), "// reviewed\nconst x = 1;\n");
  assert.ok(await commitTurn(clone, 1));

  try {
    const harness = await Harness.open(
      new MemoryStorage(),
      { models: createModels(), registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    harness.resume();
    const host = Object.create(BridgeHost.prototype) as BridgeHost;
    Object.assign(host, {
      harness,
      context: BACKGROUND_CONTEXT,
      modelRuntime: {
        getModel: () => undefined,
        getModels: () => [],
        getAllAvailable: async () => [],
      } as unknown as ModelRuntime,
      cwd: dir,
      dbPath: ":memory:",
      pending: new Map(),
    });
    const created = await host.createNamed("threads/N", { model: { provider: "p", modelId: "m" } });
    const owner = created.conversationId;
    const seam = inProcessSessionHost({
      host,
      roots: [dir],
      artifactRepoFor: () => path.join(conversation, "artifacts", "conversation", String(owner)),
    });

    // Naming the clone is what should place the file. Without it the key has nowhere to resolve:
    // the conversation's own directory does not hold `src/durable/host.ts`.
    const placed = await seam.addComment(owner, {
      repo: clone,
      file: "src/durable/host.ts",
      selection: { line: 2 },
      text: "the constant is unused",
    });
    assert.ok("comment" in placed, `expected the clone to place the file, got ${JSON.stringify(placed)}`);
    assert.equal(placed.comment.file, "src/durable/host.ts", "the key is relative to the named repository");
    assert.equal(
      placed.comment.anchors[0]?.content,
      "const x = 1;",
      "and the anchor is the line as the *named* repository has it — the conversation's own copy does not have the file at all",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a comment on the conversation's own file still works", { skip }, async () => {
  const { seam, conversationId, repo } = await deployment();
  const created = await seam.addComment(conversationId, {
    repo,
    file: "artifacts/conversation/7/a.sh",
    selection: { line: 1 },
    text: "is this the right script?",
  });
  assert.ok("comment" in created, `expected a comment, got ${JSON.stringify(created)}`);
  assert.equal(created.comment.anchors[0]!.content, "echo hi");
});

test("a comment on a file no repository holds is refused with a reason", { skip }, async () => {
  const { seam, conversationId, repo } = await deployment();
  const created = await seam.addComment(conversationId, {
    repo,
    file: "docs/planning/not-a-file.md",
    selection: { line: 1 },
    text: "nothing here",
  });
  assert.ok("error" in created);
  assert.match(created.error, /cannot annotate docs\/planning\/not-a-file\.md/);
  assert.doesNotMatch(created.error, /No such path/, "the refusal is the host's, not jj's");
});

test("a key written against a non-repository parent still resolves", { skip }, async () => {
  // The deployment's actual key: relative to `PI_CWD`, which is the parent of the
  // checkout and is not itself a repository. Asking the parent for the file answers
  // "not a repository"; asking the conversation's repo answers "no such path". The
  // key has to be turned into a path first, and the repository found from there.
  const { seam, conversationId, repo } = await deployment();

  const created = await seam.addComment(conversationId, {
    repo,
    file: "docs/planning/plan.md",
    selection: { line: 3 },
    text: "keyed against the parent",
  });
  assert.ok("comment" in created, `expected a comment, got ${JSON.stringify(created)}`);
  assert.equal(created.comment.anchors[0]!.content, "The job.");
});


test("a draft created after amendment retains the reviewed commit, then maps from that snapshot", { skip }, async () => {
  const { seam, host, conversationId, repo } = await deployment();
  host.seamForComments = seam;
  const original = await reviewSnapshot(repo);
  assert.ok(original);
  execFileSync("jj", ["edit", original.changeId], { cwd: repo, stdio: "ignore" });
  fs.writeFileSync(path.join(repo, "docs/planning/plan.md"), "New introduction.\n# Plan\n\nThe job.\n");
  execFileSync("jj", ["st"], { cwd: repo, stdio: "ignore" });
  const amended = await reviewSnapshot(repo, original.changeId);
  assert.notEqual(amended?.commitId, original.commitId);

  // This is the same host/service path the comment CLI uses, including draft storage.
  const draft = await host.addDraftComment(conversationId, {
    repo, revision: original.commitId, file: "docs/planning/plan.md", line: 3,
    text: "finding against the immutable source", author: "review",
  }, 7);
  assert.ok("id" in draft, JSON.stringify(draft));
  const stored = (await host.comments(conversationId)).find((comment) => comment.id === draft.id);
  assert.equal(stored?.anchors[0]?.content, "The job.", "not the new blank line at line 3");
  assert.equal(stored?.atCommit, original.commitId);
  assert.equal(stored?.atRevision, original.changeId, "logical identity is separate");
  const displayed = (await seam.comments(conversationId))?.find((comment) => comment.id === draft.id);
  assert.equal(displayed?.state, "visible");
  assert.deepEqual(displayed?.positions, [4]);
  assert.equal(displayed?.atCommit, original.commitId, "remapping does not replace provenance");
  assert.notEqual(displayed?.resolved, true);

  // Historical lookup must use the same pin, including when the file has disappeared.
  fs.unlinkSync(path.join(repo, "docs/planning/plan.md"));
  execFileSync("jj", ["st"], { cwd: repo, stdio: "ignore" });
  const deleted = await host.addDraftComment(conversationId, {
    repo, revision: original.commitId, file: "docs/planning/plan.md", line: 3,
    text: "a finding posted after the file was deleted", author: "review",
  }, 7);
  assert.ok("id" in deleted, JSON.stringify(deleted));
  const historical = (await host.comments(conversationId)).find((comment) => comment.id === deleted.id);
  assert.equal(historical?.anchors[0]?.content, "The job.");
  assert.equal(historical?.atCommit, original.commitId);
});

test("deleting the commented duplicate does not move its finding to the surviving function", { skip }, async () => {
  const { seam, host, conversationId, repo } = await deployment();
  const file = "docs/planning/plan.md";
  fs.writeFileSync(path.join(repo, file), "function first() {\nreturn null;\n}\n\nfunction second() {\nreturn null;\n}\n");
  assert.ok(await commitTurn(repo, 2));
  const original = await reviewSnapshot(repo);
  assert.ok(original);
  const created = await seam.addComment(conversationId, {
    repo, revision: original.commitId, file, selection: { line: 2 }, text: "first function only",
  });
  assert.ok("comment" in created);
  execFileSync("jj", ["edit", original.changeId], { cwd: repo, stdio: "ignore" });
  fs.writeFileSync(path.join(repo, file), "function second() {\nreturn null;\n}\n");
  execFileSync("jj", ["st"], { cwd: repo, stdio: "ignore" });
  const displayed = (await seam.comments(conversationId))?.find((comment) => comment.id === created.comment.id);
  assert.ok(displayed);
  assert.notEqual(displayed.state, "visible", "even an exact renumbered triple cannot prove survival");
  assert.deepEqual(displayed.positions, []);
  assert.notEqual(displayed.resolved, true);
  const stored = (await host.comments(conversationId)).find((comment) => comment.id === created.comment.id);
  assert.equal(stored?.atCommit, original.commitId);
  assert.equal(stored?.anchors[0]?.originalLine, 2, "original evidence is retained");
});


test("legacy summaries and versioned snapshots still warn when a review thread stalls", { skip }, async (t) => {
  const { host, conversationId, repo } = await deployment();
  const snapshot = await reviewSnapshot(repo);
  assert.ok(snapshot);
  const reviewer = await host.createNamed("threads/reviewer", { model: { provider: "p", modelId: "m" } });
  const legacy = execFileSync("jj", ["diff", "-r", snapshot.commitId, "--summary", "--ignore-working-copy"],
    { cwd: repo, encoding: "utf8" }).trim() || "(empty)";
  const tagged = await contentFingerprint(repo, snapshot.commitId);
  assert.ok(tagged?.startsWith("git-v1:"));
  const notices: string[] = [];
  t.mock.method(host, "notify", async (_id: number, text: string) => {
    notices.push(text);
    return { submissionId: 1 };
  });
  for (const [id, atFingerprint] of [["legacy-stall", legacy], ["tagged-stall", tagged]] as const) {
    await host.addComment(conversationId, {
      id, repo, file: "docs/planning/plan.md", anchors: [], text: "finding", at: 1, author: "review",
      atRevision: snapshot.changeId, atFingerprint,
      ...(id === "tagged-stall" ? { atCommit: snapshot.commitId } : {}),
      subscribers: [String(conversationId)],
    });
    notices.length = 0;
    for (let i = 0; i < 4; i++) await host.addCommentReply(conversationId, id, `reply ${i}`, "review", reviewer.conversationId);
    assert.ok(notices.some((text) => text.includes("going in circles")), `${id} keeps the stall warning`);
  }
});

test("comments share snapshot, annotation and evolution reads within a request", { skip }, async (t) => {
  const { seam, host, conversationId, repo } = await deployment();
  const created = await seam.addComment(conversationId, {
    repo, file: "docs/planning/plan.md", selection: { line: 3 }, text: "one source, many findings",
  });
  assert.ok("comment" in created);
  const original = (await host.comments(conversationId))[0]!;
  for (let i = 1; i < 10; i++) await host.addComment(conversationId, { ...original, id: `cache-${i}` });

  // A real jj wrapper counts subprocesses; the responses still come from real repositories.
  const bin = fs.mkdtempSync(path.join(scratch, "count-jj-"));
  const trace = path.join(bin, "calls");
  const real = (process.env.PATH ?? "").split(path.delimiter)
    .map((dir) => path.join(dir, "jj")).find((file) => fs.existsSync(file));
  assert.ok(real);
  fs.writeFileSync(path.join(bin, "jj"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$JJ_TRACE_FILE"\nexec "$JJ_REAL_EXE" "$@"\n', { mode: 0o755 });
  const previous = { PATH: process.env.PATH, JJ_REAL_EXE: process.env.JJ_REAL_EXE, JJ_TRACE_FILE: process.env.JJ_TRACE_FILE };
  Object.assign(process.env, { PATH: `${bin}${path.delimiter}${process.env.PATH}`, JJ_REAL_EXE: real, JJ_TRACE_FILE: trace });
  t.after(() => { for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const calls = (command: string) => fs.readFileSync(trace, "utf8").split("\n").filter((line) => line.startsWith(command)).length;
  const displayed = await seam.comments(conversationId);
  assert.equal(displayed?.length, 10);
  assert.equal(calls("log "), 1, "resolve the logical revision once");
  assert.equal(calls("file annotate "), 1, "annotate one (repo, commit, file) once");

  execFileSync("jj", ["edit", original.atRevision!], { cwd: repo, stdio: "ignore" });
  fs.writeFileSync(path.join(repo, "docs/planning/plan.md"), "Intro.\n# Plan\n\nThe job.\n");
  execFileSync("jj", ["st"], { cwd: repo, stdio: "ignore" });
  fs.writeFileSync(trace, "");
  const moved = await seam.comments(conversationId);
  assert.ok(moved?.every((comment) => comment.state === "visible" && comment.positions[0] === 4));
  assert.equal(calls("log "), 1);
  assert.equal(calls("file annotate "), 2, "one original and one current annotation for all ten mappings");
  assert.equal(calls("diff "), 1, "share the original-to-current diff too");
});

test("an unresolved review revision is named in an actionable refusal", { skip }, async () => {
  const { seam, conversationId, repo } = await deployment();
  for (const revision of ["missing-review-ref", "all()"] ) {
    for (const selection of [{ line: 3 }, {}]) {
      const result = await seam.addComment(conversationId, {
        repo, file: "docs/planning/plan.md", revision, selection, text: "finding",
      });
      assert.ok("error" in result);
      assert.ok(result.error.includes(JSON.stringify(revision)));
      assert.match(result.error, /Re-read the change and pass its full commit SHA/);
    }
  }
});
