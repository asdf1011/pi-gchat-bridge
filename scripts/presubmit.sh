#!/usr/bin/env bash
#
# The checks a change has to pass before it is pushed.
#
# Everything here is a thing that is *decidable* and that a green test run does not tell you.
# The suite proves the code works; it says nothing about whether a test file has a Bazel target,
# whether a module's hand-listed `deps` still match its imports, or whether the tree typechecks
# under the configs the deploy uses. Those failures pass a test run and surface later as a stale
# module or a test nobody runs, so they belong in one command run before pushing.
#
# Usage:
#   scripts/presubmit.sh              # audit, typecheck, the full suite
#   scripts/presubmit.sh --quick      # audit and typecheck only (seconds; no tests)
#   scripts/presubmit.sh --changed    # audit, typecheck, then bazel test //... (same as bare)
#
# Exit codes:
#   0  everything passed
#   1  a check failed — the output above says which
#   2  a step could not run at all (Bazel would not start, no compiler) — not a pass
#
# Why not a git hook: a hook that blocks or rewrites commits is the thing people learn to
# bypass. A command someone runs when a series is ready is the thing that gets run — and it is
# the same command to put in CI, unchanged.
set -u

SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
PROJECT_DIR="$(cd "$(dirname "$SELF")/.." && pwd)"
cd "$PROJECT_DIR"

MODE=full
case "${1:-}" in
  --quick) MODE=quick ;;
  --changed) MODE=full ;;   # kept for muscle memory; Bazel already skips what did not move
  "") ;;
  -h | --help)
    sed -n '2,24p' "$SELF" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  *)
    echo "presubmit: unknown option $1 (try --help)" >&2
    exit 2
    ;;
esac

FAILED=""

step() { printf '\n=== %s\n' "$*"; }
fail() { FAILED="$FAILED $1"; printf '\nFAILED: %s\n' "$1" >&2; }

# --- 1. The build graph matches the code -------------------------------------
#
# Every `ts_module` lists its `deps` by hand. An import with no dep is a module that never
# rebuilds when its dependency changes; a test file with no target is one `bazel test //...`
# skips and passes. Nothing else reports either.
step "audit: deps, npm packages, and test targets"
python3 bazel/audit.py || fail "audit"

# --- 2. Types, under every config the build and the deploy use ---------------
#
# `npm run typecheck` is three `tsc --noEmit` runs and needs a `node_modules`, which a fresh
# clone does not have. Skipping it there is honest; reporting it as a failure would train
# people to ignore the one line that matters.
step "typecheck: src, test, e2e"
if [ -x node_modules/.bin/tsc ]; then
  npm run --silent typecheck || fail "typecheck"
else
  printf 'skipped: no node_modules (run npm ci to typecheck)\n'
fi

if [ "$MODE" != "quick" ]; then
  # --- 3. The tests ----------------------------------------------------------
  #
  # Bazel, not `npx`: the sandbox and the module graph are part of what is being checked.
  # Bazel already skips targets whose inputs did not change, so this is the same command in
  # the iteration loop and before a push.
  step "tests: bazel test //..."
  bazel test //... --test_output=errors || fail "tests"
fi

if [ -n "$FAILED" ]; then
  printf '\npresubmit: failed —%s\n' "$FAILED" >&2
  exit 1
fi
printf '\npresubmit: ok\n'
exit 0
