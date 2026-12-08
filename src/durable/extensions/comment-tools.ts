/**
 * The tools an agent has for review comments: adding them, replying in a thread, and
 * submitting a batch.
 *
 * **Plumbing, deliberately.** What a tool writes here appears next to the line in the
 * review pane and nowhere else: it is not a submission, so it does not reach Chat and
 * does not become an entry the model reads back on its next turn. The turn's own answer
 * is the thing the conversation sees — that is what makes a comment thread read as "here
 * is the change, and here is why" in Chat while the review pane keeps the line-level
 * conversation.
 *
 * Three tools, and each exists because a reviewer needs it:
 *
 *   - **`comment_add`** — a finding on a line nobody has commented on. Without it a
 *     reviewer can only answer threads a person started, which is no review at all.
 *     The anchors are computed *host-side* from the artifact repository's own
 *     annotation: a tool that supplied its own line numbers could leave a comment on a
 *     line that later moved, and the pane would show it as a false positive for ever.
 *   - **`comment_reply`** — an answer in a thread that already exists.
 *   - **`comment_submit`** — send the batch. Findings are written as drafts and
 *     submitted together, so the other agents are told once, with an index rather than
 *     a wall of text.
 *
 * There is no `comment_resolve` tool: resolving says nothing actionable, and closing a
 * reviewer's note is a human or reviewer decision. There is no `comment_list` either —
 * an agent that goes looking for other people's open notes is an agent inventing work.
 * The comments an agent needs to know about arrive as a user message carrying their ids.
 */
import { defineExtension, defineTool, hook, ToolTask } from "@earendil-works/pi-durable";
import { Type } from "typebox";

/** What the tools need from the host. */
export interface CommentToolTarget {
  /** Write a reply into `ownerConversationId`'s comments., by `author`. */
  reply(
    ownerConversationId: number,
    commentId: string,
    text: string,
    author: string,
    /** The conversation doing the writing. Different from the owner in a review. */
    wroteFrom: number,
  ): Promise<{ id: string; notified: number[] } | { error: string }>;
  /**
   * Open a new comment on a file and line, anchored host-side.
   *
   * `ownerConversationId` is where the comment lives (the conversation whose artifacts
   * and pane it belongs to) and `wroteFrom` is the conversation asking — the reviewer,
   * in the case this exists for.
   */
  add?(
    ownerConversationId: number,
    input: {
      file: string;
      line: number;
      endLine?: number;
      text: string;
      author: string;
      /**
       * The repository the file is in. Filled by the target from the **owner's** repository, never
       * named by the model: `ownerConversationId` is the conversation the finding is going into, and
       * the host knows which repository its files live in.
       *
       * Declared because without it `addDraftComment` refuses every in-process write — a reviewer's
       * `comment_add` could not pass a flag it had no way to supply, which made the review tools
       * unable to record a finding at all while the CLI path was being fixed.
       */
      repo?: string;
    },
    wroteFrom: number,
  ): Promise<{ id: string } | { error: string }>;
  /**
   * The repository a conversation's files live in, for filling `repo` on an `add`.
   *
   * Separate from `repo` on the input because the *tool* must not choose it: the model is not told
   * which repository it is reviewing, and a conversation's own repository is not the answer when a
   * reviewer writes into its parent's comments. Absent means the deployment cannot say, and the
   * comment is refused by the layer below with a message about `--repo`.
   */
  repoFor?(ownerConversationId: number): Promise<string | undefined>;
  /**
   * Send the drafts written since the last submit, and report who was told.
   *
   * The host owns what a "batch" means: it is the same draft→send machinery a person's
   * review uses (`docs/planning/change-review.md`), so an agent's review is a draft batch
   * whose author happens to be an agent rather than a second implementation with its own
   * bugs.
   */
  submit?(
    ownerConversationId: number,
    draftIds: readonly string[],
    wroteFrom: number,
  ): Promise<{ sent: number; notified: number[] } | { error: string }>;
  /** Which of a conversation's comments are still drafts, so "all of them" needs no list. */
  draftsFor?(ownerConversationId: number, wroteFrom: number): Promise<string[]>;
  /**
   * Commit the conversation's artifact working copy, so a comment has a revision
   * to be written against.
   *
   * Called before a write, because that is the only order that works: a comment anchors
   * to lines that exist in a *revision*, and the harness's end-of-turn commit has not
   * happened yet while the turn is still running.
   */
  commitArtifacts?(conversationId: number): Promise<string | undefined>;
  /**
   * Which conversation the reviewer's findings belong to.
   *
   * The reviewer writes into the *reviewed* conversation's comments — that is where the
   * pane is read — so every write needs two ids: the owner and the writer. This resolves
   * the owner from the writer, and is how a child conversation knows which document it
   * is annotating.
   */
  reviewOwnerFor?(conversationId: number): Promise<number | undefined>;
}

/** Who a tool call is writing as. Constant per conversation kind, not per call. */
const AGENT = "agent";
const REVIEWER = "review";

export function createCommentTools(target: CommentToolTarget, role: "agent" | "review" = "agent") {
  const author = role === "review" ? REVIEWER : AGENT;

  /** The owner of the document this conversation writes into, plus the caller's own id. */
  const resolve = async (conversationId: number): Promise<{ owner: number; from: number }> => {
    const owner = (await target.reviewOwnerFor?.(conversationId)) ?? conversationId;
    return { owner, from: conversationId };
  };

  return defineExtension({
    name: "comment-tools",
    hooks: [
      // "Commit as you go", enforced rather than advised.
      //
      // The artifact guidance section tells a conversation to commit its scratch change
      // before asking for a review of it, and the end-of-turn commit catches anything
      // left over. Neither helps the case that actually bites: writing a file and
      // commenting on it in the *same* turn. Without this, the line being commented on
      // has no revision, and the comment is either refused or anchored to yesterday's
      // tree. A failure here is swallowed — a reply that could not be committed for is
      // still better than a reply that was lost.
      hook(ToolTask, {
        beforeTool: async (call, api) => {
          if (call.name !== "comment_reply" && call.name !== "comment_add") return undefined;
          if (target.commitArtifacts === undefined) return undefined;
          await target.commitArtifacts(api.conversationId as unknown as number).catch(() => undefined);
          return undefined;
        },
      }),
    ],
    tools: [
      ...(target.add === undefined
        ? []
        : [
            defineTool({
              name: "comment_add",
              description:
                "Open a review comment on a file and line. Use it for a finding on a line nobody has commented " +
                "on yet; use `comment_reply` to answer a thread that already exists. The comment is anchored " +
                "to the line as the repository currently has it, so name the line you read, not one you " +
                "expect. Written as a draft: call `comment_submit` to send them all.",
              parameters: Type.Object({
                file: Type.String({
                  description: "The file to comment on, relative to the repository root.",
                }),
                line: Type.Number({
                  description: "The line number in the current revision of that file.",
                }),
                endLine: Type.Optional(
                  Type.Number({ description: "The last line, for a comment about a range." }),
                ),
                text: Type.String({
                  description: "What is wrong, and what you would change. Plain text, markdown-free.",
                }),
              }),
              replay: "unsafe",
              async execute(args, api) {
                const { owner, from } = await resolve(api.conversationId as unknown as number);
                // The repository is the *owner's* — the conversation whose files are being
                // reviewed — and it is resolved here rather than named by the model. `owner` is
                // already the id that needs looking up, so the target can answer it without the
                // tool knowing anything about where reviews keep their files.
                const repo = target.repoFor === undefined ? undefined : await target.repoFor(owner);
                const result = await target.add!(
                  owner,
                  {
                    file: args.file,
                    line: args.line,
                    ...(args.endLine === undefined ? {} : { endLine: args.endLine }),
                    text: args.text,
                    author,
                    ...(repo === undefined ? {} : { repo }),
                  },
                  from,
                );
                if ("error" in result) return say(`Could not add the comment: ${result.error}`, true);
                return say(
                  `Added draft comment ${result.id.slice(0, 8)} on ${args.file}:${args.line}. ` +
                    "It becomes visible when `comment_submit` sends the batch.",
                );
              },
            }),
          ]),
      defineTool({
        name: "comment_reply",
        description:
          "Reply inside a review comment's thread. Use it for the short answer that belongs next to " +
          "the line you were asked about — it shows in the review pane and nowhere else, so keep your " +
          "explanation of the change itself in your normal response. Takes the comment id from the " +
          "comment you were sent (a prefix of it is enough).",
        parameters: Type.Object({
          commentId: Type.String({
            description: "The id shown in the comment you were sent, e.g. `2f4f5da0`.",
          }),
          text: Type.String({ description: "What to say in the thread. Plain text, markdown-free." }),
        }),
        // A reply is a small append to a document; replaying one after a restart
        // would duplicate it, so this is not safe to rerun.
        replay: "unsafe",
        async execute(args, api) {
          const { owner, from } = await resolve(api.conversationId as unknown as number);
          const result = await target.reply(owner, args.commentId, args.text, author, from);
          if ("error" in result) return say(`Could not reply: ${result.error}`, true);
          const told = result.notified.length === 0 ? "nobody else is subscribed" : `told ${result.notified.join(", ")}`;
          return say(
            `Replied in comment ${args.commentId}. It is visible in the review pane only — ` +
              `it was not posted to the conversation, so say anything about the change itself in your response. (${told})`,
          );
        },
      }),
      ...(target.submit === undefined
        ? []
        : [
            defineTool({
              name: "comment_submit",
              description:
                "Send the review comments you have added as drafts, and move any comments you were sent that you " +
                "have already replied to. One batch, so the other conversations are told once. Use it when you " +
                "have finished reviewing; a draft nobody submits is a finding nobody sees.",
              parameters: Type.Object({
                commentIds: Type.Optional(
                  Type.Array(Type.String(), {
                    description:
                      "Which drafts to send. Omit to send every draft this conversation added.",
                  }),
                ),
              }),
              replay: "unsafe",
              async execute(args, api) {
                const { owner, from } = await resolve(api.conversationId as unknown as number);
                const ids = await (async () => {
                  if (args.commentIds !== undefined) return args.commentIds;
                  // "Every draft this conversation added" is the host's answer, not the
                  // model's: it knows which comments carry this conversation's author.
                  return target.draftsFor?.(owner, from) ?? [];
                })();
                const result = await target.submit!(owner, ids, from);
                if ("error" in result) return say(`Could not submit: ${result.error}`, true);
                if (result.sent === 0) return say("No drafts to submit.");
                return say(
                  `Submitted ${result.sent} comment${result.sent === 1 ? "" : "s"}. ` +
                    (result.notified.length === 0
                      ? "Nobody else is subscribed, so nobody was told."
                      : `Told ${result.notified.join(", ")}.`),
                );
              },
            }),
          ]),
    ],
  });
}

/** A tool result, in the shape the model reads. */
function say(text: string, isError = false) {
  return { output: [{ type: "text" as const, text }], ...(isError ? { isError: true } : {}) };
}
