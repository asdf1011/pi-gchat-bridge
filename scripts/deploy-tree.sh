#!/usr/bin/env bash
#
# Put a *checkout* at /workspace/deploy/pi-gchat-bridge, from a revision, and leave
# the build tree out of it.
#
# Why: `/workspace/pi-gchat-bridge` was both the source tree and the thing that runs.
# That is two jobs in one directory, and every symptom of the mixing has cost an hour
# at a time:
#
#   - the running process holds a *snapshot* of files read at startup (`page.html` and
#     the icon go into `WEB_PAGE` once), so an edit to the tree changes nothing until a
#     restart, and nothing in the tree says which revision is live;
#   - `git clean -xdf` in the source tree deletes the live database, because
#     `data/` and `bridge.sqlite` are inside it;
#   - a `jj` operation, a branch switch or a rebase rewrites files underneath a
#     running bridge, and the half-restarted result is neither revision;
#   - `node_modules/` (233M) and `dist/` are in the working tree, so "what is running"
#     is a build nobody recorded, not a content-addressed artifact.
#
# So this separates the two: a revision goes to a deploy directory, and the deploy
# directory is what runs. `deploy.sh` still does build+restart, but now in the deploy
# directory rather than in the checkout.
#
# Usage:
#   scripts/deploy-tree.sh                    # deploy origin/main (the pushed revision)
#   scripts/deploy-tree.sh <rev>              # deploy a named revision
#   scripts/deploy-tree.sh --from-worktree    # deploy the working copy, uncommitted edits included
#   scripts/deploy-tree.sh --check            # say what would happen, change nothing
#
# Options:
#   --dir <path>     deploy directory (default /workspace/deploy/pi-gchat-bridge)
#   --source <path>  the repository to take the revision from (default: this checkout)
#   --no-build       extract and install, but do not compile
#   --keep-old       keep the previous tree as <dir>.previous instead of deleting it
#
# What it does *not* do: it does not restart anything, and it does not touch runtime
# state. State lives outside the deploy directory on purpose -- see STATE below.
set -u

SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
SOURCE_DIR="$(cd "$(dirname "$SELF")/.." && pwd)"
DEPLOY_DIR="/workspace/deploy/pi-gchat-bridge"
DATA_ROOT="/workspace/deploy/data"
REV=""
MODE=rev          # rev | worktree
CHECK=0
BUILD=1
KEEP_OLD=0

say() { echo "deploy-tree: $*"; }
# Exit codes: 2 for a usage error (the caller asked for something wrong, nothing was touched),
# 1 for a refusal or a failure. `deploy.sh` uses the same split.
usage() { echo "deploy-tree: $*" >&2; exit 2; }
die() { echo "deploy-tree: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --from-worktree) MODE=worktree ;;
    --check) CHECK=1 ;;
    --no-build) BUILD=0 ;;
    --keep-old) KEEP_OLD=1 ;;
    --dir) shift; [ $# -gt 0 ] || usage "--dir needs a path"; DEPLOY_DIR="$1" ;;
    --source) shift; [ $# -gt 0 ] || usage "--source needs a path"; SOURCE_DIR="$1" ;;
    -h | --help) sed -n '2,40p' "$SELF" | sed 's/^# \{0,1\}//' | sed '/^set -u$/d'; exit 0 ;;
    -*) usage "unknown option $1 (try --help)" ;;
    *) REV="$1" ;;
  esac
  shift
done

[ -d "$SOURCE_DIR" ] || die "no source directory at $SOURCE_DIR"

# --- The revision -----------------------------------------------------------
#
# A deploy is a *revision*, not a directory listing. `--from-worktree` exists for the
# case that actually comes up while working -- a fix that is not committed yet -- but
# it is the exception and it says so, because a deploy made from uncommitted edits
# cannot be reproduced or rolled back to.
if [ "$MODE" = "worktree" ]; then
  REV_LABEL="working copy of $SOURCE_DIR (uncommitted edits included)"
  REV_SHA="$(git -C "$SOURCE_DIR" rev-parse HEAD 2>/dev/null || echo worktree)"
else
  [ -n "$REV" ] || REV="origin/main"
  REV_SHA="$(git -C "$SOURCE_DIR" rev-parse --verify "$REV^{commit}" 2>/dev/null)" ||
    die "cannot resolve revision '$REV' in $SOURCE_DIR"
  REV_LABEL="$(git -C "$SOURCE_DIR" log -1 --format='%h %s' "$REV_SHA")"
fi

say "revision: $REV_LABEL"
say "deploy:   $DEPLOY_DIR"
say "data:     $DATA_ROOT"

if [ "$CHECK" = "1" ]; then
  say "would extract $REV_LABEL"
  say "would install dependencies and$([ "$BUILD" = "1" ] || echo " NOT") build"
  if [ -f "$DEPLOY_DIR/.deployed-rev" ]; then
    say "currently deployed: $(cat "$DEPLOY_DIR/.deployed-rev")"
  else
    say "currently deployed: nothing ($DEPLOY_DIR has no .deployed-rev)"
  fi
  exit 0
fi

# --- Extract ----------------------------------------------------------------
#
# A tarball from `git archive`, so the tree is exactly the revision: no `.git`, no
# `node_modules`, no `data/`, no stale `dist/`, and nothing a `.gitignore` was meant to
# keep out. Extracted to a sibling and moved into place, so a failure part-way leaves
# the running deploy untouched rather than half-written.
command -v git >/dev/null 2>&1 || die "git is required"
mkdir -p "$(dirname "$DEPLOY_DIR")" || die "cannot create $(dirname "$DEPLOY_DIR")"

STAGING="$(mktemp -d "$(dirname "$DEPLOY_DIR")/.deploy-staging.XXXXXX")" ||
  die "cannot create a staging directory beside $DEPLOY_DIR"
trap 'rm -rf "$STAGING"' EXIT

say "extracting"
if [ "$MODE" = "worktree" ]; then
  # The working copy as files, still without the ignored things: `git archive` cannot
  # see uncommitted edits, so `rsync` is the honest tool -- but only for tracked files.
  git -C "$SOURCE_DIR" ls-files -z \
    | tar --null -T - -c -C "$SOURCE_DIR" | tar -x -C "$STAGING" ||
    die "could not copy the working tree"
else
  git -C "$SOURCE_DIR" archive "$REV_SHA" | tar -x -C "$STAGING" ||
    die "could not extract $REV_SHA"
fi

[ -f "$STAGING/package.json" ] || die "extracted tree has no package.json — wrong revision?"

# --- State, which is deliberately outside the deploy directory ---------------
#
# These are *not* part of a revision and must not be lost by a deploy:
#
#   .env.durable     the environment the bridge runs with (PUBSUB_SUBSCRIPTION etc.)
#   data/            the Pi Durable store (168M), the search index (150M), the ledger,
#                    backups and logs. This is the bridge's entire history.
#   sessions/        session files
#
# They currently live inside `/workspace/pi-gchat-bridge`. They are linked rather than
# copied: a deploy must not fork the database, and two copies of a 168M SQLite file
# diverging silently is the worst possible outcome. A link also means the *source*
# tree keeps working during the transition, so this does not cut over until the state
# has actually been moved.
# The target is created at the *default* path unless `--dir` was given, and creating it here
# is how a test run against a scratch `--dir` left an empty `/workspace/deploy/data` behind.
# The staging directory already exists, so nothing needs making unless state is being linked
# to a path that does not exist yet — which is `move-state-out.sh`'s job, not this one's.
# `data/` and `sessions/` are looked for in the *data root* first. They used to live inside the
# checkout and now live beside it (`scripts/move-state-out.sh`), and linking only from the
# checkout meant a deployed tree got no `data` at all — so the bridge would start, find no
# database, and create an empty one at `./bridge.sqlite`. It would look healthy and have none of
# the history. Checked before this ran for real.
# `DATA_ROOT` *is* the data directory (`/workspace/deploy/data`), so the tree's `data` links to
# it directly rather than to a `data` inside it. `sessions/` is a subdirectory of it, and
# `.env.durable` stays beside it. Each has a checkout fallback for a machine that has not been
# through `move-state-out.sh` yet.
link_state() {
  local dest="$1" src destpath
  destpath="$STAGING/$1"
  shift
  for src in "$@"; do
    # Never link a path to itself: the first run produced `.env.durable -> .env.durable`, because
    # the staging tree is created before this and a candidate resolved back into it. A self-link
    # is an ELOOP that surfaces as "file not found" from every reader.
    [ "$(readlink -f "$src" 2>/dev/null)" = "$(readlink -f "$destpath" 2>/dev/null)" ] && continue
    if [ -e "$src" ]; then
      ln -sfn "$src" "$destpath" || die "could not link $dest"
      return 0
    fi
  done
  return 0
}
link_state data "$DATA_ROOT" "$SOURCE_DIR/data"
link_state sessions "$DATA_ROOT/sessions" "$SOURCE_DIR/sessions"
link_state .env.durable "$SOURCE_DIR/.env.durable" "$DATA_ROOT/.env.durable"
link_state .env.durable.keys "$SOURCE_DIR/.env.durable.keys"
say "linked state (data -> $([ -L "$STAGING/data" ] && readlink "$STAGING/data" || echo none))"

# `.env` is read by the legacy SDK engine only; link it when it is there so a rollback
# with BRIDGE_ENGINE=sdk still works.
[ -f "$SOURCE_DIR/.env" ] && ln -sfn "$SOURCE_DIR/.env" "$STAGING/.env"

# --- Dependencies and build -------------------------------------------------
cd "$STAGING" || die "cannot enter $STAGING"

say "installing dependencies"
# Full dependencies, not `--omit=dev`: `tsc` is a devDependency, so a production-only
# install has no compiler and the build fails with "sh: 1: tsc: not found". Found by
# running it. When the build is skipped there is nothing to compile, so the lean
# install is right; when it is not, the compiler has to be there.
INSTALL_FLAGS="--no-audit --no-fund"
[ "$BUILD" = "1" ] || INSTALL_FLAGS="--omit=dev $INSTALL_FLAGS"
if [ -f package-lock.json ]; then
  npm ci $INSTALL_FLAGS >>"$STAGING/.deploy-install.log" 2>&1 ||
    { tail -20 "$STAGING/.deploy-install.log" >&2; die "npm ci failed"; }
else
  npm install $INSTALL_FLAGS >>"$STAGING/.deploy-install.log" 2>&1 ||
    { tail -20 "$STAGING/.deploy-install.log" >&2; die "npm install failed"; }
fi
rm -f "$STAGING/.deploy-install.log"

if [ "$BUILD" = "1" ]; then
  say "building"
  if ! BUILD_LOG=$(npm run build 2>&1); then
    printf '%s\n' "$BUILD_LOG" | tail -30 >&2
    die "build FAILED — the running deploy is untouched"
  fi
  [ -f dist/durable/main.js ] || die "build produced no dist/durable/main.js"
  # Deliberately *not* pruned afterwards. `npm run deploy` re-runs `tsc` on every deploy,
  # so a pruned tree makes the documented next step fail with "sh: 1: tsc: not found" --
  # found by running it. The compiler has to stay for the deploy path to work at all.
fi

# Record what this tree is, so "what is running" is answerable without reading a git log.
{
  echo "$REV_LABEL"
  echo "$REV_SHA"
  date -u '+%Y-%m-%dT%H:%M:%SZ'
} > "$STAGING/.deployed-rev"

# --- Swap -------------------------------------------------------------------
#
# `mv` of a directory onto an existing one fails, so the old tree steps aside first.
# The gap is milliseconds — this is a directory rename, not a copy — but anything that
# reads the path mid-swap (a restart script) could still see nothing, so the caller is
# expected to restart afterwards rather than during.
PREVIOUS="${DEPLOY_DIR}.previous"
if [ -e "$DEPLOY_DIR" ]; then
  rm -rf "$PREVIOUS"
  mv "$DEPLOY_DIR" "$PREVIOUS" || die "could not move the old tree aside"
fi
# The staging dir is beside the target, so this is a rename on one filesystem.
mv "$STAGING" "$DEPLOY_DIR" || {
  say "swap FAILED — restoring the previous tree"
  [ -e "$PREVIOUS" ] && mv "$PREVIOUS" "$DEPLOY_DIR"
  die "could not move the new tree into place"
}
trap - EXIT

say "deployed $REV_LABEL"
say "  $DEPLOY_DIR (.deployed-rev)"

if [ "$KEEP_OLD" = "1" ]; then
  say "previous tree kept at $PREVIOUS"
else
  rm -rf "$PREVIOUS"
fi

# --- What still has to happen ----------------------------------------------
#
# This script deliberately does not restart. A restart kills every tool the agent is
# running, so it needs the idle gate in `.restart-when-idle.sh`, and that belongs to
# `npm run deploy`, not here. Saying the next step is cheaper than a half-deploy that
# looks complete.
say ""
say "next:"
say "  cd $DEPLOY_DIR && npm run deploy -- --check   # or --now to restart immediately"
