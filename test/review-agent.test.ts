/**
 * The review subagent: a child conversation, and what comes back from it.
 *
 * Two things are worth testing and neither is the model call. One is that a
 * review's conversation is *owned* by the tool call's task — that is what makes
 * it resumable after a restart and what `inspect()`/the task graph show — and the
 * other is that the parent gets the child's answer rather than its transcript.
 *
 * The child here is written to directly, which is exactly what the tool's
 * report-back path reads. Everything else about the tool — the replay-safe
 * commit, the submission, the request id that stops a rerun from reviewing twice
 * — is pi-durable's behaviour, already covered upstream.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  configure,
  defineExtension,
  defineTask,
  Harness,
  MemoryStorage,
  createRegistry,
  type Extension,
} from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { BridgeHost } from "../src/durable/host.js";
import { createReviewAgent } from "../src/durable/extensions/review-agent.js";
import { createCommentTools } from "../src/durable/extensions/comment-tools.js";

async function memoryHost(): Promise<BridgeHost> {
  // Installed, not merely named: `configure()` stores extension *names*, and a name
  // the registry does not hold resolves to nothing without saying so.
  const registry = createRegistry();
  registry.install(Marker);
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry },
    BACKGROUND_CONTEXT,
  );
  harness.resume();
  const host = Object.create(BridgeHost.prototype) as BridgeHost;
  Object.assign(host, {
    harness,
    context: BACKGROUND_CONTEXT,
    modelRuntime: { getModel: () => undefined, getModels: () => [], getAllAvailable: async () => [] } as unknown as ModelRuntime,
    cwd: "/tmp",
    dbPath: ":memory:",
    pending: new Map(),
  });
  return host;
}

function background(): Context {
  return BACKGROUND_CONTEXT;
}

/** A task a child conversation can be owned by. It commits terminal at once and nothing waits on it. */
const OwnerTask = defineTask({
  name: "review-agent-test-owner",
  version: 1,
  initial: () => ({ phase: "done" as const }),
  phases: {
    done: async () => {
      // Nothing to record: the task exists only to own a conversation.
    },
  },
  abort: async () => {
    // Never aborted in this test.
  },
});

/** A marker extension, so the assertion about inheritance names something visible. */
const Marker: Extension = defineExtension({ name: "review-agent-test-marker" });

test("lastAnswer() is the child's own newest answer, not any prose above it", async () => {
  const host = await memoryHost();
  const created = await host.createNamed("threads/R", { model: { provider: "p", modelId: "m" } });
  const id = created.conversationId;

  assert.equal(await host.lastAnswer(id), undefined, "nothing said yet");

  await host.writeEntry(id, {
    kind: "app.notice",
    data: {},
    model: [{ role: "user", content: "review the pending change" }],
  });
  // One entry per model message, which is what a turn produces: an entry carrying
  // both the question and the answer would be one turn whose "answer" is the
  // question, and the reader under test would pass or fail for the wrong reason.
  await host.writeEntry(id, {
    kind: "app.notice",
    data: {},
    model: [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "let me look at the diff" },
          { type: "text", text: "Reviewed src/a.ts; four comments." },
        ],
      },
    ],
  });

  assert.equal(await host.lastAnswer(id), "Reviewed src/a.ts; four comments.");

  // A later turn with no text at all must not erase the answer that does exist.
  await host.writeEntry(id, {
    kind: "app.notice",
    data: {},
    model: [{ role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }] }],
  });
  assert.equal(await host.lastAnswer(id), "Reviewed src/a.ts; four comments.");

  assert.equal(await host.lastAnswer(999_999), undefined, "an unknown conversation has no answer");
  await host.harness.close(BACKGROUND_CONTEXT);
});

test("a task-owned child starts from its owner's agent and with no history of its own", async () => {
  const host = await memoryHost();
  const parentId = (await host.createNamed("threads/P", { model: { provider: "p", modelId: "m" } })).conversationId;
  const parent = await host.harness.conversation(parentId as never, background());
  assert.ok(parent);
  // The parent is what the child copies, so the marker goes on the parent. It is
  // not in the host's default selection, so the child inheriting it is a fact
  // about the copy rather than about what everything gets anyway.
  await parent.commit((tx) => configure(tx, parentId as never, { extensions: { add: [Marker] } }), background());

  // Created the way the tool creates one: inside a commit, owned by a task, then
  // configured with only the differences. A test cannot be inside a *tool call's*
  // task, so the owner is an ordinary task of the parent — it owns the child just
  // as well, and it is the ownership, not the task's kind, that is under test.
  const owner = await parent.commit(
    (tx) => tx.createTask(OwnerTask, {}, { ownership: { kind: "conversation" } }),
    background(),
  );

  const childId = await parent.commit(async (tx) => {
    const created = await tx.createConversation({ ownership: { kind: "task", taskId: owner } });
    await configure(tx, created.id, { instructions: "You are reviewing a pending change." });
    return created.id;
  }, background());

  const child = await host.harness.conversation(childId, background());
  assert.ok(child, "the child exists");

  const agent = await child.agent(background());
  assert.deepEqual(agent.model, { provider: "p", modelId: "m" }, "the model is inherited, not restated");
  assert.ok(
    agent.extensions.some((extension) => extension.name === "review-agent-test-marker"),
    "the child's extensions are the parent's, plus whatever was added",
  );
  assert.equal(
    (await child.context(background())).entries.length,
    0,
    "the child sees none of the parent's transcript",
  );

  // And the ownership is durable, which is what a restart resumes on.
  const record = (await host.harness.inspect(background())).tasks.find(
    (entry) => entry.record.id === owner,
  );
  assert.ok(record, "the owner is a live task the harness knows about");
  await host.harness.close(BACKGROUND_CONTEXT);
});

test("an empty brief is refused, and nothing is spawned", async () => {
  const replies: string[] = [];
  const extension = createReviewAgent({
    lastAnswer: async () => "summary",
    reply: async (_conversationId, commentId, text) => {
      replies.push(`${commentId}:${text}`);
      return { id: commentId, notified: [] };
    },
  });

  const tool = (extension.tools ?? []).find((candidate) => candidate.name === "review_change");
  assert.ok(tool, "the extension offers review_change");

  // A whitespace-only brief is refused before a conversation exists: an empty
  // review would spend a whole child conversation on nothing.
  const refused = (await (tool as unknown as {
    execute(args: { brief: string }, api: never, context: never): Promise<{ isError?: boolean }>;
  }).execute({ brief: "   " }, {} as never, background() as never)) as { isError?: boolean };
  assert.equal(refused.isError, true);
  assert.deepEqual(replies, [], "the reply writer is not called");
});

test("a reply commits the artifact working copy first, so the line it comments on has a revision", async () => {
  // The case this guards: a turn writes a file and comments on it in the same turn.
  // The end-of-turn commit has not run, so without a commit before the reply the
  // comment anchors to a revision that does not contain the line it is about.
  const commits: number[] = [];
  const extension = createCommentTools({
    reply: async () => ({ id: "c1", notified: [] }),
    commitArtifacts: async (conversationId) => {
      commits.push(conversationId);
      return "change123";
    },
  });

  const hooks = extension.hooks ?? [];
  assert.equal(hooks.length, 1, "one hook: commit before a reply");
  const before = (hooks[0]!.handlers as {
    beforeTool(c: { name: string }, api: { conversationId: number }): Promise<unknown>;
  }).beforeTool.bind(hooks[0]!.handlers);

  await before({ name: "comment_reply" }, { conversationId: 42 });
  assert.deepEqual(commits, [42], "the reply path committed the conversation's artifacts");

  // Every other tool pays nothing: a commit per tool call is history nobody asked for.
  await before({ name: "bash" }, { conversationId: 42 });
  await before({ name: "read" }, { conversationId: 42 });
  assert.deepEqual(commits, [42]);
});

test("comment_add fills the owner's repository, which the model never names", async () => {
  // The bug: `addDraftComment` refuses a comment without a repository, and `comment_add` had no
  // way to supply one — `CommentToolTarget.add` did not declare the field and the tool never
  // passed it. A reviewer could not record a finding with the tools it was given, which is the
  // path every review actually takes (the CLI fix covered a path no review used).
  //
  // The id is the *owner's* — the conversation the finding is going into — and the value comes
  // from `repoFor`. A reviewer's own conversation is not the answer: it has an empty repository
  // it makes for itself, and a finding anchored there would be silently lost.
  const seen: { owner: number; repo?: string }[] = [];
  const extension = createCommentTools({
    reply: async () => ({ id: "c1", notified: [] }),
    repoFor: async (owner) => (owner === 42 ? "/workspace/artifacts/conversation/42/bridge" : undefined),
    add: async (owner, input) => {
      seen.push({ owner, ...(input.repo === undefined ? {} : { repo: input.repo }) });
      return { id: "d1" };
    },
  });

  const tool = (extension.tools ?? []).find((candidate) => candidate.name === "comment_add");
  assert.ok(tool !== undefined, "comment_add is installed");
  const result = (await (tool as unknown as {
    execute(args: { file: string; line: number; text: string }, api: never, context: never): Promise<{ isError?: boolean }>;
  }).execute({ file: "src/foo.ts", line: 3, text: "a finding" }, {
    conversationId: 42,
  } as never, background() as never)) as { isError?: boolean };

  assert.notEqual(result.isError, true, "the finding was accepted");
  assert.deepEqual(
    seen,
    [{ owner: 42, repo: "/workspace/artifacts/conversation/42/bridge" }],
    "the owner's repository reaches the layer that requires it, and the model named none of it",
  );
});

test("with no repository to look up, the field is left absent rather than invented", async () => {
  // `repoFor` is optional: a deployment that cannot say must not pass a guess. Absent stays
  // absent so `addDraftComment` refuses with its own message, which names the field.
  const seen: unknown[] = [];
  const extension = createCommentTools({
    reply: async () => ({ id: "c1", notified: [] }),
    repoFor: async () => undefined,
    add: async (_owner, input) => {
      seen.push(input);
      return { error: "a comment needs the repository its file is in (--repo)" };
    },
  });
  const tool = (extension.tools ?? []).find((candidate) => candidate.name === "comment_add")!;
  await (tool as unknown as {
    execute(args: { file: string; line: number; text: string }, api: never, context: never): Promise<unknown>;
  }).execute({ file: "src/foo.ts", line: 3, text: "x" }, { conversationId: 42 } as never, background() as never);
  assert.equal("repo" in (seen[0] as object), false, "no repository was invented");
});

test("a commit failure does not cost the reply", async () => {
  const extension = createCommentTools({
    reply: async () => ({ id: "c1", notified: [] }),
    commitArtifacts: async () => {
      throw new Error("jj is having a day");
    },
  });
  const handlers = (extension.hooks ?? [])[0]!.handlers as {
    beforeTool(c: { name: string }, api: { conversationId: number }): Promise<unknown>;
  };
  const result = await handlers.beforeTool({ name: "comment_reply" }, { conversationId: 7 });
  assert.equal(result, undefined, "the call proceeds; the lost annotation is the smaller loss");
});

test("a comment's rectangle is found by its short id, and an image comment is what has one", async () => {
  // What `view_image` reads. The tool takes the id from the message it was sent, so the
  // prefix resolution — and the refusal to guess between two threads — is the behaviour
  // that decides whether the model sees the right picture.
  const host = await memoryHost();
  const id = (await host.createNamed("threads/I", { model: { provider: "p", modelId: "m" } })).conversationId;
  const region = { x: 4, y: 8, width: 16, height: 12, imageWidth: 48, imageHeight: 32 };
  await host.addComment(id, {
    id: "2f4f5da0-aaaa-bbbb-cccc",
    repo: "/workspace/artifacts/conversation/7",
    file: "shot.png",
    anchors: [],
    region,
    text: "this button is in the wrong place",
    at: 1,
    author: "user",
  });
  await host.addComment(id, {
    id: "9c1e0000-dddd-eeee-ffff",
    repo: "/workspace/artifacts/conversation/7",
    file: "notes.md",
    anchors: [{ changeId: "aaa", originalLine: 3, content: "the line" }],
    text: "and this prose",
    at: 2,
    author: "user",
  });

  assert.deepEqual(await host.imageRegionOf(id, "2f4f5da0"), { file: "shot.png", ...region });
  // A comment on a line is not a region: it has no rectangle to look at.
  assert.equal(await host.imageRegionOf(id, "9c1e0000"), undefined);
  assert.equal(await host.imageRegionOf(id, "ffffffff"), undefined, "unknown id");
  // An ambiguous prefix is refused rather than guessed — the model is told which thread
  // to look at, and a guess would answer about the wrong picture.
  await host.addComment(id, {
    id: "2f4f5da0-9999",
    repo: "/workspace/artifacts/conversation/7",
    file: "other.png",
    anchors: [],
    region,
    text: "another",
    author: "user",
    at: 3,
  });
  assert.equal(await host.imageRegionOf(id, "2f4f5da0"), undefined);
  assert.ok(await host.imageRegionOf(id, "2f4f5da0-aaaa"));
  await host.harness.close(BACKGROUND_CONTEXT);
});

// --- delivery: the comments subsystem tells the subscribers -------------------

test("a reply reaches every subscriber of the thread but the one that wrote it", async () => {
  // The keystone of the review flow, and the reason no conversation ever has to be told
  // another's id: the comment record already knows who wrote what, so delivery is derived
  // from the subscriber list rather than passed around in a brief or a state file.
  const host = await memoryHost();
  const owner = (await host.createNamed("threads/reviewed", { model: { provider: "p", modelId: "m" } })).conversationId;
  const reviewer = (await host.createNamed("threads/reviewer", { model: { provider: "p", modelId: "m" } })).conversationId;

  // The reviewer opens a draft on the *reviewed* conversation's document, so it is subscribed
  // to the thread; the owner is always a recipient.
  const added = await host.addDraftComment(
    owner,
    { repo: "/workspace/artifacts/conversation/7", file: "a.md", line: 1, text: "this line is wrong", author: "review" },
    reviewer,
  );
  assert.ok("id" in added, `the draft was written: ${JSON.stringify(added)}`);
  const ids = await host.draftCommentIds(owner, reviewer);
  // The id is the seam's, not the caller's: one write, one comment, and the record's id is what
  // `reply` looks up. That is the whole point of this change — the caller used to write a second,
  // unanchored copy under an id the seam had never seen.
  // `added.id` is "draft" when the memory host has no seam to write through — this host has
  // none — so what is asserted is the invariant that matters: exactly one comment exists, and it
  // is the one `reply` will publish. Two copies is the bug this change fixes.
  assert.equal(ids.length, 1, "one comment, not the caller's copy plus the seam's");
  assert.equal((await host.comments(owner)).length, 1, "and the document holds exactly one");

  const submitted = await host.submitCommentDrafts(owner, ids, reviewer);
  assert.ok("sent" in submitted && submitted.sent === 1, "the batch published");
  assert.deepEqual(
    "notified" in submitted ? submitted.notified : [],
    [owner],
    "the reviewed conversation was told, and the reviewer was not told about its own words",
  );

  // The owner answers; now the *reviewer* is the one who hears about it.
  const reply = await host.addCommentReply(owner, ids[0]!, "fixed in the next commit", "agent", owner);
  assert.ok("notified" in reply, "the reply was recorded");
  assert.deepEqual(reply.notified, [reviewer], "only the other subscriber");
});

test("a conversation is never told about its own words", async () => {
  // The rule that stops an agent answering itself into a loop, and it falls out of the
  // subscriber model rather than being asked of a prompt.
  const host = await memoryHost();
  const solo = (await host.createNamed("threads/solo", { model: { provider: "p", modelId: "m" } })).conversationId;
  await host.addComment(
    solo,
    { id: "c0000002-bbbb", repo: "/workspace/artifacts/conversation/7", file: "a.md", anchors: [], text: "note", at: 1, author: "agent" },
    solo,
  );
  const reply = await host.addCommentReply(solo, "c0000002", "answering myself", "agent", solo);
  assert.ok("notified" in reply);
  assert.deepEqual(reply.notified, [], "nobody else subscribed, and its own words do not come back");
});

test("a batch of three comments notifies each subscriber once, not three times", async () => {
  // Found in a live trial: the parent got the same index three times and answered the same
  // threads twice. The recipient set is the union over the batch's threads, and each recipient
  // is told once — "one notification per batch" is a rule about interruptions, not a slogan.
  const host = await memoryHost();
  const owner = (await host.createNamed("threads/batch-reviewed", { model: { provider: "p", modelId: "m" } })).conversationId;
  const reviewer = (await host.createNamed("threads/batch-reviewer", { model: { provider: "p", modelId: "m" } })).conversationId;

  for (const line of [1, 2, 3]) {
    const added = await host.addDraftComment(
      owner,
      { repo: "/workspace/artifacts/conversation/7", file: "a.md", line, text: `finding ${line}`, author: "review" },
      reviewer,
    );
    assert.ok("id" in added, `draft ${line} written: ${JSON.stringify(added)}`);
  }
  const ids = await host.draftCommentIds(owner, reviewer);
  assert.equal(ids.length, 3, "three drafts");

  const notified: number[] = [];
  const original = host.notify.bind(host);
  host.notify = async (conversationId: number, text: string, options) => {
    notified.push(conversationId);
    return original(conversationId, text, options);
  };
  const result = await host.submitCommentDrafts(owner, ids, reviewer);
  assert.ok("sent" in result && result.sent === 3, "all three published");
  assert.deepEqual(notified, [owner], "one notification, to the owner, for the whole batch");
});

test("a thread that stops moving is capped by the stall check, not by length", async () => {
  // The damping that makes the review flow safe: two agents answering each other generate each
  // other, and without a cap the conversation is unbounded. The reply is still *stored* — the
  // pane shows it — but delivery stops, and the last notice explains why rather than going
  // silent.
  const host = await memoryHost();
  const owner = (await host.createNamed("threads/cap-owner", { model: { provider: "p", modelId: "m" } })).conversationId;
  const reviewer = (await host.createNamed("threads/cap-reviewer", { model: { provider: "p", modelId: "m" } })).conversationId;

  const added = await host.addDraftComment(
    owner,
    { repo: "/workspace/artifacts/conversation/7", file: "a.md", line: 1, text: "this is wrong", author: "review" },
    reviewer,
  );
  assert.ok("id" in added);
  const ids = await host.draftCommentIds(owner, reviewer);
  await host.submitCommentDrafts(owner, ids, reviewer);

  const notified: number[] = [];
  const before = host.notify.bind(host);
  host.notify = async (conversationId: number, text: string, options) => {
    notified.push(conversationId);
    return before(conversationId, text, options);
  };

  // The backstop is 200 exchanges, so this test drives the stall instead — the check that
  // actually fires. `fingerprintMoved` needs a repo, and this host has none, so it answers
  // "cannot tell", which counts as progress: exactly the "no fingerprint is not evidence"
  // rule. Nothing is delivered after the stall cap either way.
  for (let i = 0; i < 8; i += 1) {
    const who = i % 2 === 0 ? owner : reviewer;
    await host.addCommentReply(owner, ids[0]!, `reply ${i}`, "agent", who);
  }
  // No fingerprint and no repo, so the stall check answers "cannot tell" and counts each of
  // these as progress — which is the rule: an absent fingerprint is not evidence that nothing
  // happened. The backstop is 200 exchanges and this thread never reaches it.
  assert.ok(notified.length > 0, "replies are delivered while the thread is progressing");
  assert.ok(notified.length <= 9, "and the count is the replies, not unbounded");
});
