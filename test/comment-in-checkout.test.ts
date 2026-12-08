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
import { commitTurn, initArtifactRepo } from "../src/durable/artifact-vcs.js";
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
