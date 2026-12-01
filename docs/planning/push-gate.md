# The coding skill, and a per-commit gate before pushing

Status: `pending`. Plan only; no code written.

Today `/workspace/skills/bridge-dev/SKILL.md` is about two thirds general methodology
(commit in a series, test with Bazel, presubmit, do not roll back) and one third facts
about this particular deployment (the deploy scripts, the dev instance, the traps). The
general part applies to `/workspace/webtalk.git` and any other repository worked on here,
and it is currently only readable by a conversation that happens to load a skill named
after the bridge.

This note separates the two, and turns "push a commit" into a procedure with a gate on
each commit. Three parts:

1. A `coding` skill holding the methodology, referenced from each repo's `AGENTS.md`.
2. `docs/coding-principles.md` — the short list a reviewer judges against.
3. A review gate in `scripts/presubmit.sh`: every commit in a series passes tests and a
   review before it can be pushed.

The review machinery this leans on already exists and already falls short of what is
needed — `docs/planning/code-review-agent.md` §9.2 and `docs/planning/change-review.md`
list exactly which pieces are missing. This note does not replace those; it says which
parts the push gate needs first, and in what order.

---

## 1. What "pushing" means here

The repository style is **a single chain, no merges**. `origin/main` is the only line,
and a push is a fast-forward. That has three consequences the procedure has to encode:

- **Every commit stands alone.** If each commit is pushed in sequence, then after each one
  the tree must build, pass its tests, and be in a state worth being the tip. A commit
  that only works together with the next one is not a commit under this rule; it is half
  of one and should be squashed.
- **The series is linear and rebased, not merged.** Before pushing, if `origin/main` is
  not an ancestor of the first commit being pushed, sync first — fetch and rebase the
  series onto it. A merge commit cannot happen, so there is no other way to reconcile.
- **The series is pushed as a unit or not at all.** If commits A, B and C are being
  pushed together, all three must be ready; pushing the first two and leaving the third
  is a broken tip.

What "ready" means for one commit is the subject of §3.

## 2. Where each piece lives

| Piece | Where | Why |
|---|---|---|
| The methodology: clone per conversation, series-not-commit, no undo, presubmit, the push rules | `/workspace/skills/coding/SKILL.md` | Applies to every repo here, and only the skill loader can advertise it |
| `coding-principles.md` | Repo root, `docs/coding-principles.md` | A reviewer is prompted with it by path, and it is reviewed like code |
| `scripts/presubmit.sh` | Each repo | The checks are the repo's own; a shared script would have to be told which repo it is in, which is the coupling the deploy work spent a session removing |
| The procedure for pushing | `AGENTS.md`, in each repo, referencing the skill | `AGENTS.md` is read by every agent in that repo whether or not a skill is loaded |

`AGENTS.md` gains a short section that says: work in a clone, the unit is a series, the
gate is `scripts/presubmit.sh`, and the methodology is in the `coding` skill. The skill
holds the how and the why; `AGENTS.md` holds the pointer and the repo's own tool rules.

`bridge-dev` then keeps only what is true of this deployment: the deploy scripts, the
dev instance, the descent check, the environment pre-flight, and the traps that have
bitten. The sections "The loop" and "Test rules" move to `coding`, except the Bazel
specifics, which point at `AGENTS.md`.

## 3. The gate: what happens to one commit

For each commit, in order, before it is eligible to be pushed:

1. **The tree is the commit.** Check out the commit into a scratch worktree, so the gate
   tests what will be pushed rather than what is in the working copy. A commit that only
   passes with uncommitted edits is not tested by this.
2. **`scripts/presubmit.sh` passes in full** — the audit, the typecheck, and every Bazel
   test target. Not a subset, not "the ones I touched": a commit at the tip of the chain
   has to be green.
3. **A review has approved it.** The review is a separate pi conversation (§4) that reads
   the change and either LGTMs it or leaves blocking comments. A commit with no approval
   is not pushable.
4. **The commit is recorded as approved, against its change id**, so the approval survives
   an amend of only the description and is invalidated by any change to the content.

The gate is per commit, but the push is per series: `presubmit.sh --push` walks the
commits from `origin/main` to `@`, and either every one of them is approved and green, or
it refuses and names the first that is not.

## 4. The review step

A review is an ordinary pi conversation, started in its own context, asked to review one
change. It reads the diff, checks callers and tests, and reports findings as review
comments on the lines they are about.

The prompt it is given has four parts:

- **What to review** — the change id and the revision, resolved host-side. Not "the
  pending change": a description of a revision is not a revision.
- **Check for existing comments first.** Re-running a review must not re-raise what is
  already answered. The prompt says to read the change's current comments and its
  replies before writing anything, because some of what it finds will already have been
  raised and addressed.
- **What to judge against** — `docs/coding-principles.md`, referenced by path:
  - Simplicity is highly valued; the simpler of two working designs wins.
  - Only build what you plan to use imminently (YAGNI).
  - Brevity is a worthy goal.
- **What it may write** — comments only, as drafts, submitted in one batch.

### Comments, and who they belong to

A finding lands where it is read: in the reviewed conversation's comment pane, anchored
to a file and line. So the comments belong to the **reviewed** conversation and are
authored by the reviewer, under its own fixed tag. The pane shows the author on every
note, so a finding is distinguishable from a reply by the asking agent.

The reviewer adds its comments as **drafts** and submits them together, so the asking
conversation is notified once, with an index rather than a wall of text.

### Who may respond to what

- An agent never responds to its own comments. The reviewer does not answer itself; the
  dev agent does not answer itself.
- An agent is notified when *another* agent leaves comments — the reviewer's batch reaches
  the asking conversation as one notification, and the asking agent's replies reach the
  reviewer the same way.
- The reviewer resolves its own comments once satisfied. When every one of its comments is
  resolved, it says **LGTM**, and that is the approval the gate in §3 reads.

The requirements behind this are `docs/planning/code-review-agent.md` §9.1 (R9.1–R9.8);
this note does not restate them. What it adds is that the approval **blocks a push**, and
that it is attached to a change id rather than to a conversation.

## 5. What already exists, and what does not

Exists and is used:

- `scripts/presubmit.sh` — audit, typecheck, `bazel test //...`; exits 0/1/2.
- `review_change`, a tool that runs a review in a conversation of its own
  (`src/durable/extensions/review-agent.ts`).
- Review comments with anchors, a draft/send batching design
  (`docs/planning/change-review.md`), and a comment pane that already shows an author.

Does not exist, and is needed before §3 can be enforced:

- `comment_add` from the host side, and comment ownership as an explicit write parameter.
  This is `code-review-agent.md` §9.2's first two gaps, and without them a reviewer's
  findings are invisible in the pane it is reviewing for.
- Batching in both directions, and the single notification that follows it.
- An explicit author on every write. `StoredReply.author` currently defaults to `"agent"`,
  which cannot tell the reviewer from the dev agent.
- Resolve, scoped to the reviewer's own comments, and an LGTM that is recorded.
- A way for `presubmit.sh` to ask "is this commit approved" — there is no approval
  record today.

## 6. Steps

Each step leaves the repository in a working state on its own. Steps 1–2 need nothing
from the review machinery and can land immediately; 3–6 are the host work from
`code-review-agent.md` §11 in the order that document gives, restricted to what the push
gate needs; 7 depends on all of them.

0. **Split the skill.** Create `/workspace/skills/coding/SKILL.md` from `bridge-dev`'s
   general sections (the loop, series-not-commit, no undo, presubmit, clone per
   conversation). Cut those from `bridge-dev`, leaving the deployment material. Add the
   `AGENTS.md` pointer. Add `docs/coding-principles.md` to this repo.
   *Nothing depends on the bridge's build; this is text.*

1. **`presubmit.sh` grows a per-commit mode.** `--commit <rev>` checks out that revision
   into a scratch worktree and runs the full checks there, so the gate tests the commit
   rather than the working copy. `--series` walks `origin/main..@`, refusing on the first
   commit that is not green, and reports the sync check from §1 (is `origin/main` an
   ancestor?).
   *Testable without any review machinery.*

2. **An approval record.** A small, explicit store: `change id → { approved, by, at,
   revision }`, invalidated when the revision's content changes. Kept beside the ledger,
   not inside a comment thread, because it is the gate's input and must be readable
   without a conversation. `presubmit.sh --push` refuses unless every commit in the range
   has a current approval.
   *The store lands before anything writes to it.*

3. **Comment ownership and author.** Make the owning conversation and the author explicit
   parameters of every comment write; remove the `"agent"` default. This is
   `code-review-agent.md` §11 steps 1–2, and it is the prerequisite for a reviewer's
   findings appearing anywhere useful.
   *Behaviour visible in the pane; testable with the existing comment tests.*

4. **`comment_add` from the host side**, with anchors computed from the repository's
   annotation rather than supplied by the tool (§11 step 3). A reviewer that cannot leave
   a note on an uncommented line has nothing to say.

5. **Batching and the one notification** (§11 step 4, and §8a). The reviewer's findings
   are submitted as one review; the asking conversation is told once, with an index.

6. **Resolve and LGTM** (§11 step 6), scoped to the reviewer's own comments, with LGTM
   writing the approval record from step 2.

7. **The gate in the loop.** `presubmit.sh --push` becomes the thing the coding skill and
   `AGENTS.md` tell people to run; the push itself is a fast-forward of an approved,
   green, linear series. Wire the prompt (§4) into `review_change`'s brief so a review
   always starts by reading existing comments and is always given the principles file.

## 7. Open questions

- **Does an approval survive a rebase?** A rebase rewrites the change id, so an approval
  keyed on it is invalidated by syncing — which would mean every push after a sync needs a
  fresh review of commits whose content did not change. Either the approval is keyed on a
  content hash instead, or the gate accepts "same content, new change id" by comparing the
  tree. The second is cheaper; the first is simpler to reason about.
- **What does the gate do when the reviewer is unavailable?** A model that will not start
  cannot block every push forever. Either reviews are advisory when the reviewer cannot
  run (and the push says so), or the gate refuses — and refusing is the safer default for
  a repository with no rollback.
- **Where does the approval live for a series pushed from a clone that is not the
  deployment?** The record must be readable by `presubmit.sh` wherever it runs, so it
  cannot live in the clone's working tree alone.
- **`origin/main` is stale until fetched.** The sync check in §1 is only meaningful after
  `jj git fetch`; the gate should either fetch or refuse when the last fetch is older than
  the check.
- **The suite is currently red on `main`** (`//:web-manifest`, `//:turn-over-link` fail at
  `1e95838^` as well as at the tip). No commit can pass step 2 until that is fixed, so
  that fix is a prerequisite for turning the gate on rather than part of this plan.
