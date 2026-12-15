# Working in this repo

How to work in a repo here is the **`coding` skill** (`/workspace/skills/coding/SKILL.md`):
clone per conversation, work on a bookmark in a series of commits, presubmit before pushing,
no merges, and no undo. That covers every repo; this file is what is true of *this* one.

Two specifics that belong here rather than in the skill:

- **The gate is the shared one in the skills repo**, not a script here:
  `/workspace/readonly/skills/head/bin/presubmit.sh --repo .`. It is one script for any Bazel
  repo — it runs this repo's `bazel/audit.py` because it finds it by name, then the suite, then
  asks for a review of each unapproved commit, and exits 0/1/2 (1 = a check failed, 2 = could not
  run, which is not a pass). This repo used to carry its own 92-line copy that did the first two
  and none of the rest, so `presubmit: ok` here could never mean "reviewed" and nobody could tell
  from the output. Read `docs/coding-principles.md` before arguing with a review.
- **Releasing** is the `bridge-dev` skill: `npm run deploy` stages a revision, waits for idle, swaps
  it in and restarts — in that order, and the order is the point. `prepare-deploy-directory.sh` is
  the staging step and is safe to run alone (it touches nothing that is running), but it never
  swaps anything itself. See the skill for the traps.

# Run tests with Bazel

**Tests run under Bazel: `bazel test //:name --test_output=errors`. Never `npx tsx --test`, never
`npm test`, never `npm run test:all` — they are aliases at best and wrong at worst (they miss the
sandbox, the module graph, and any target added after them).** Details, the benchmark that decides
this, and the one test that cannot run under Bazel are in "Tests run under Bazel" below.

If a target is missing for a test file you added, add one to `BUILD.bazel` — do not fall back to
`npx`. If Bazel will not start, say so in your answer and stop; do not silently substitute another
runner, because a cold server, a broken build file and a missing target all show up as "Bazel was
inconvenient" and all of them are worth knowing about.


## Browser tests are in the normal gate

`bazel test //...` executes `//:web-page-e2e`, not just `//:typecheck-e2e`.
`npm run test:e2e` delegates to the same Bazel runtime target. Use
`bazel test //:web-page-e2e --test_filter='index' --test_output=errors` for a quick
local slice; use the unfiltered target/full presubmit before handoff. Browser tests
are tagged `browser,integration`, not `manual`. Measure execution with
`--nocache_test_results`; a cached pass is reported as cached, not a fresh browser run.

See [browser-tests.md](docs/browser-tests.md) for the lock-matched browser dependency,
one-time OS-library provisioning, ephemeral fixture server, isolation, timings and
failure artifacts. Do not use a live browser/CDP session, production bridge or user
browser cache as a substitute for this target.

## Conversation artifacts are tracked in jj

When `BRIDGE_ARTIFACTS_DIR` is set, each conversation owns
`<dir>/conversation/<id>/`, and that directory is a jj repository. The harness
commits it once per turn that changed anything, described `turn <submissionId>`.

- **Unset means off.** Without the variable nothing is created and the mtime walk
  in `observed-files.ts` is the only witness — the status quo.
- **One repo per conversation**, never shared. A shared working copy would
  serialise concurrent turns from different conversations, and `jj log` would
  interleave unrelated histories.
- **Separate logical identity from the reviewed snapshot.** `atRevision` keeps the
  logical `change_id`; `atCommit` pins the immutable commit selected by the reviewer.
  Anchors name `(change id, line, content)` within that snapshot. Never normalize a
  supplied commit back to a mutable change before reading its source or manifest.
- **Content, not just position.** A comment is only `visible` when its change id,
  line number *and* line text all still match. Change id plus line number alone
  reports false positives: delete line 2 and the old line 3 slides up, still
  attributed to the same revision. Across amendments, even an exact triple can name
  a different occurrence: map from `atCommit` through the diff. Text-only fallback
  is not proof, and disappearing duplicate occurrences are conservatively orphaned.
- **Annotate is a display witness, never the source of truth.** It cannot prove a
  comment is dead — a deleted or moved line annotates to something else — so a
  miss means `orphaned` (still open, no longer visible). Only an explicit action
  resolves a comment.
- **Never push, never rewrite.** Only `init`, `describe`, `new`, and reads. The
  harness is not a place to publish.
- **Reads pass `--ignore-working-copy`** so a display request cannot snapshot a
  half-written file mid-turn.
- **Bookkeeping never fails a turn.** Both the walk and the commit are wrapped
  separately; a broken repo costs the revision, not the answer.
- **Teardown is `rm -rf`** the conversation directory. That is the whole cleanup
  story, and it only stays this cheap because the repos are not shared.

## Tests run under Bazel

The build and the test suite are Bazel targets (`//src/...` one per module, `//:name` one per
test file). Run them with Bazel, not `npx` or `npm run`:

```
bazel test //... --test_output=summary          # everything
bazel test //:web-routes --test_output=errors   # one file, with its log on failure
bazel build //:dist.tar                         # the compiled tree
npx tsx --test test/prepare-deploy-directory.test.ts          # the one that cannot run under Bazel
```

- **`test/prepare-deploy-directory.test.ts` has no Bazel target, on purpose.** It asserts against a real
  `git archive HEAD` of this repository; the test rule stages sources into a temp tree with no
  `.git`, so it fails at "cannot resolve revision 'HEAD'" before reaching an assertion. It also
  only runs by hand, so `bazel test //...` is 72 targets and the on-disk suite is 73 files.
  `bazel/audit.py` knows it by name and does not report it as untargeted. Run it by hand when
  touching `scripts/prepare-deploy-directory.sh`.

- **Bazel, whenever it is available.** The standing rule is that the tests run under Bazel; there
  is no case where `npx` is the better default. Measured on this machine:

  | | bazel | npx |
  |---|---|---|
  | one file, warm server | 13s | 8s |
  | one file, cold server | 71s | 4s |
  | everything unchanged | 4s | 8s |
  | full suite | 6m50s | over 15m |

  Bazel's worst case is five seconds behind `npx` (13s against 8s); its best case is minutes
  ahead (4s against 8s unchanged, 6m50s against over 15m for the suite). The one column `npx`
  wins is a single file against a *cold* server — 71s against 4s — and paying 67 seconds once is
  better than never having the graph. So keep the server warm rather than switching tools: one
  `bazel test` of anything starts it.
- **The first run after a `git merge` or a build change is slower** — it recompiles before any
  test runs, which is what a 50-second single-file run usually is. Later runs of the same shape
  are ~13s.
- **`--test_output=errors` replaces what `npx` gave you.** It prints the failing test's output;
  there is no need to leave Bazel to see a log.
- **Every test file has a target, and `bazel/audit.py` says when one is missing.** It is the same
  audit that checks module deps: it reports a `test/*.test.ts` with no `//:name` target and a
  target whose file is gone. Run it after adding or renaming a test, in the same breath as adding
  the target.
- **The package scripts are aliases, not an escape hatch.** `npm test` runs `bazel test //...`, so
  reaching for it is never wrong — but it is also never *narrower* than Bazel, which is the thing
  a single failing file needs.
- **The sandbox is part of the test.** These tests touch temp directories, ports and SQLite. A
  pass outside the sandbox and a failure inside it usually means the test depends on something
  in the shell's state, which is worth knowing.
- **`bazel build //:dist.tar` builds** (measured 2026-12-03: 78s, 1.9 MB). It previously failed
  with `Cannot find module '../lib/tsc.js'`, which was this checkout's `node_modules` layout
  rather than a broken change; that is fixed.
- **There is no `npm run typecheck`.** Type checking is three Bazel targets: the 93 `//src/...`
  modules, `//:typecheck-test` for `test/` and `//:typecheck-e2e` for `e2e/`. `tsx` strips types
  without checking them, which is why the last two exist — `bazel test //...` builds all of them.
- **`bazel/audit.py` checks the module graph.** The per-module `deps` are hand-listed from each
  file's imports; the audit reports an import with no dep and a dep with no import. Run it after
  adding an import:

  ```
  python3 bazel/audit.py
  ```
- **`node_modules` is cached by content, not by its directory path.** `@npm` writes a digest of
  `package.json`, `package-lock.json` and the host platform/arch into its marker
  (`bazel/dependency_identity.mjs`), and `//:node_modules` keys its tree artifact on that marker,
  so a lockfile change invalidates typechecks and test runtime instead of reusing an older tree
  from the shared disk cache. `bazel test //:dependency-identity-test` verifies both the marker
  identity and that installed package versions match `package-lock.json`.
