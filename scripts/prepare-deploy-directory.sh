#!/usr/bin/env bash
#
# Stage a *checkout* at a deploy directory, ready to be swapped in — without touching what runs.
#
# Why: `/workspace/pi-gchat-bridge` was both the source tree and the thing that runs. That is two
# jobs in one directory, and every symptom of the mixing has cost an hour at a time:
#
#   - the running process holds a *snapshot* of files read at startup (`page.html` and the icon go
#     into `WEB_PAGE` once), so an edit to the tree changes nothing until a restart, and nothing in
#     the tree says which revision is live;
#   - `git clean -xdf` in the source tree deletes the live database, because `data/` and
#     `bridge.sqlite` are inside it;
#   - a `jj` operation, a branch switch or a rebase rewrites files underneath a running bridge, and
#     the half-restarted result is neither revision;
#   - `node_modules/` and `dist/` are in the working tree, so "what is running" is a build nobody
#     recorded, not a content-addressed artifact.
#
# So this separates the two: a revision goes to a deploy directory, and the deploy directory is what
# runs.
#
# **This script only prepares. It does not deploy anything.** It builds a complete tree at
# `<dir>.staging`, checks that it would start, and stops. The live directory, the running process
# and the old tree are all left exactly as they were. `deploy.sh` is what swaps it in, and only
# once the idle gate says the bridge is calm.
#
# The ordering is not cosmetic. Swapping the tree out from under a running process is the one
# destructive act in a deploy: the moment the old tree is moved aside and deleted, the process's
# working directory is a deleted inode and it is executing files that no longer exist. On
# 2026-12-07 that is precisely what happened — a swap at 23:16 with the restart declining for
# three hours afterwards left a healthy-looking bridge serving deleted files. Nothing here can make
# that mistake, because nothing here moves anything.
#
# Usage:
#   scripts/prepare-deploy-directory.sh                    # stage origin/main
#   scripts/prepare-deploy-directory.sh <rev>              # stage a named revision
#   scripts/prepare-deploy-directory.sh --from-worktree    # stage the working copy
#   scripts/prepare-deploy-directory.sh --check            # say what would happen, change nothing
#
# A named revision must be reachable from a branch on the remote. Staging one that is not makes
# the staged tree the only copy of it.
#
# Options:
#   --dir <path>          deploy directory (default /workspace/deploy/pi-gchat-bridge)
#   --data-root <p>       where the store, sessions and .env.durable live (default /workspace/deploy/data)
#   --source <path>       the repository to take the revision from (default: this checkout)
#   --no-build            extract and install, but do not compile
#   --allow-unpushed      stage a revision that is on no remote branch (recorded; see below)
#   --allow-divergent     stage even if the revision does not descend from the live one
#
# It refuses a revision that does not descend from the one currently deployed. Swapping it in
# would drop whatever is live now -- silently, with a green build and a healthy bridge. That is the
# worst shape of failed deploy, so it is a refusal here rather than a thing to remember.
# Overridable with --allow-divergent when the drop is deliberate.
#
# What it does *not* do: it does not swap, restart, or delete anything. It stages a sibling
# directory and names it at the end. State lives outside the deploy directory on purpose -- see
# STATE below.
set -u

SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
SOURCE_DIR="$(cd "$(dirname "$SELF")/.." && pwd)"
DEPLOY_DIR="/workspace/deploy/pi-gchat-bridge"
# Overridable so a test can point it at a scratch root: the deploy's most important
# behaviours are about what happens when this directory is missing something, and that cannot
# be tested against the real one without removing a file the bridge is using.
DATA_ROOT="${BRIDGE_DATA_ROOT:-/workspace/deploy/data}"
REV=""
MODE=rev          # rev | worktree
CHECK=0
BUILD=1
# Set by --allow-unpushed: a person has decided a revision that is on no remote branch may be
# deployed anyway. There is no way for an agent to reach for this without being asked.
ALLOW_UNPUSHED=0
# Set by --allow-divergent: a person has decided that dropping the live change is intended.
ALLOW_DIVERGENT=0

say() { echo "prepare-deploy: $*"; }
# Exit codes: 2 for a usage error (the caller asked for something wrong, nothing was touched),
# 1 for a refusal or a failure. `deploy.sh` uses the same split.
usage() { echo "prepare-deploy: $*" >&2; exit 2; }
die() { echo "prepare-deploy: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --from-worktree) MODE=worktree ;;
    --check) CHECK=1 ;;
    --no-build) BUILD=0 ;;
    --allow-unpushed) ALLOW_UNPUSHED=1 ;;
    --allow-divergent) ALLOW_DIVERGENT=1 ;;
    --dir) shift; [ $# -gt 0 ] || usage "--dir needs a path"; DEPLOY_DIR="$1" ;;
    --data-root) shift; [ $# -gt 0 ] || usage "--data-root needs a path"; DATA_ROOT="$1" ;;
    --source) shift; [ $# -gt 0 ] || usage "--source needs a path"; SOURCE_DIR="$1" ;;
    -h | --help) sed -n '2,57p' "$SELF" | sed 's/^# \{0,1\}//' | sed '/^set -u$/d'; exit 0 ;;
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
  # `origin/main` where there is a remote, `main` where there is not. A bare repository *is*
  # the origin and has no remote-tracking branch of its own, so a script that only looked for
  # `origin/main` could not be pointed at it -- which is where deploys actually take their
  # revision from now.
  if [ -z "$REV" ]; then
    if git -C "$SOURCE_DIR" rev-parse --verify -q origin/main >/dev/null 2>&1; then
      REV="origin/main"
    else
      REV="main"
    fi
  fi
  REV_SHA="$(git -C "$SOURCE_DIR" rev-parse --verify "$REV^{commit}" 2>/dev/null)" ||
    die "cannot resolve revision '$REV' in $SOURCE_DIR"
  REV_LABEL="$(git -C "$SOURCE_DIR" log -1 --format='%h %s' "$REV_SHA")"
fi

# --- A deploy must be a revision somebody else can see ------------------------
#
# On 2026-11-30 this tree was deployed from a revision that had never been pushed. Its
# `.deployed-rev` named a commit no repository contained, it was edited afterwards, and the
# only surviving copy of that work was this directory -- which the next deploy deletes. A
# deploy tree that is the sole record of a revision is not a deployment, it is a filing
# system nobody knows they are using.
#
# So: the revision has to be reachable from a branch that is on the remote. Not "equal to
# origin/main", because deploying a landed series tip before main moves is ordinary. The
# check is that a future reader could still find the commit after this tree is replaced.
#
# `--from-worktree` is exempt because it is already the declared exception, and because the
# point of it is a fix that does not exist anywhere yet.
if [ "$MODE" = "rev" ] && [ "$ALLOW_UNPUSHED" = "1" ]; then
  # An overriding deploy is a decision a person made, and the failure it lets through is the one
  # this check exists to prevent. Write it down where the deploy tree keeps its own record, so
  # "this tree was deployed from nowhere" is findable afterwards rather than inferred later.
  mkdir -p "$DATA_ROOT" 2>/dev/null
  {
    printf '%s  prepare-deploy: staged %s from %s, which is on no remote branch\n' \
      "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$REV_SHA" "$SOURCE_DIR"
    printf '             by %s (--allow-unpushed)\n' "${USER:-person}"
  } >> "$DATA_ROOT/unpushed-deploys.log" 2>/dev/null ||
    say "WARNING: could not record the override in $DATA_ROOT/unpushed-deploys.log"
  say "OVERRIDE: deploying $REV_SHA, which is on no remote branch (recorded)"
elif [ "$MODE" = "rev" ]; then
  # The branch that "landed" means differs by repository: a clone has `origin/main`, while a
  # bare repository is the origin and has plain `main`. Compare against whichever exists.
  if git -C "$SOURCE_DIR" rev-parse --verify -q origin/main >/dev/null 2>&1; then
    MAIN_REF="origin/main"
  elif git -C "$SOURCE_DIR" rev-parse --verify -q main >/dev/null 2>&1; then
    MAIN_REF="main"
  else
    MAIN_REF=""
  fi
  if [ -z "$MAIN_REF" ]; then
    say "WARNING: $SOURCE_DIR has no main or origin/main; cannot tell whether $REV_SHA is pushed"
  elif ! git -C "$SOURCE_DIR" merge-base --is-ancestor "$REV_SHA" "$MAIN_REF" 2>/dev/null; then
    # Ancestry of any remote-tracking branch also counts: a series tip that has been pushed
    # under its own bookmark is recoverable, which is all this check is about.
    FOUND=""
    # Every branch a future reader could find the commit from: remote-tracking refs in a clone,
    # local branches in a bare repository (which is where they are the pushed ones).
    for ref in $(git -C "$SOURCE_DIR" for-each-ref \
                   --format='%(refname:short)' refs/remotes/origin refs/heads); do
      if git -C "$SOURCE_DIR" merge-base --is-ancestor "$REV_SHA" "$ref" 2>/dev/null; then
        FOUND="$ref"
        break
      fi
    done
    if [ -z "$FOUND" ]; then
      echo "prepare-deploy: $REV_SHA is on no branch that exists on the remote." >&2
      echo "prepare-deploy: push it first. A staged tree holding the only copy of a revision is" >&2
      echo "prepare-deploy: how the work of 2026-11-30 was nearly lost." >&2
      echo "prepare-deploy: a person may override with --allow-unpushed, which is recorded." >&2
      die "refusing to deploy an unpushed revision"
    fi
    say "note: $REV_SHA is reachable from $FOUND (pushed, not on $MAIN_REF)"
  fi
fi

say "revision: $REV_LABEL"
say "deploy:   $DEPLOY_DIR"
say "data:     $DATA_ROOT"

# --- Is the tree still what .deployed-rev says it is? ------------------------
#
# `.deployed-rev` is written once, when the tree is extracted. Nothing re-checks it afterwards,
# so an edit made in the live tree is invisible: the file goes on naming the revision the tree
# passed through while the content moves on. That is exactly what had happened by 2026-12-02 --
# the recorded commit had been edited over, and the discrepancy only surfaced days later by
# comparing files by hand.
#
# The comparison is content, not the label: hash every tracked file in the live tree and compare
# the resulting tree object with the recorded revision's own tree. A build output, a `data/`
# symlink or an untracked scratch file is not part of either, so it correctly does not count as
# drift -- only an edit to a *tracked* file does.
tree_of_deployed() {
  local rev="$1" idx mode type path hash
  idx="$(mktemp -u "${TMPDIR:-/tmp}/deployed-idx.XXXXXX")" || return 2
  # The mode comes from the revision's own tree rather than a guess: 57 of this repository's
  # 274 files are 100755, and forcing 100644 made every clean deploy compare as drifted. A
  # check that reports drift when there is none is worse than no check, because the next real
  # drift looks like the same noise.
  GIT_INDEX_FILE="$idx" git -C "$SOURCE_DIR" ls-tree -r "$rev" 2>/dev/null |
    while IFS=$'\t' read -r meta path; do
      mode="${meta%% *}"; type="$(printf '%s' "$meta" | awk '{print $2}')"
      [ "$type" = "blob" ] || continue
      [ -f "$DEPLOY_DIR/$path" ] || continue
      # `-w`, because `write-tree` needs the blob to *exist* in the object database: an edited
      # file hashes to a blob the repository has never seen, and without `-w` the tree cannot be
      # written at all -- which is what made every comparison silently report "cannot compare".
      hash="$(git -C "$SOURCE_DIR" hash-object -w -- "$DEPLOY_DIR/$path" 2>/dev/null)" || continue
      GIT_INDEX_FILE="$idx" git -C "$SOURCE_DIR" update-index --add \
        --cacheinfo "$mode,$hash,$path" 2>/dev/null
    done
  GIT_INDEX_FILE="$idx" git -C "$SOURCE_DIR" write-tree 2>/dev/null
  rm -f "$idx"
}

# Empty output means "cannot tell", which is reported as such rather than as agreement.
tree_drift() {
  local recorded="$1" want got
  want="$(git -C "$SOURCE_DIR" rev-parse -q --verify "${recorded}^{tree}" 2>/dev/null)" || return 0
  got="$(tree_of_deployed "$recorded")"
  [ -n "$got" ] || return 0
  [ "$want" = "$got" ] && return 1 || return 2
}

if [ "$CHECK" = "1" ]; then
  say "would extract $REV_LABEL"
  say "would install dependencies and$([ "$BUILD" = "1" ] || echo " NOT") build"
  if [ ! -f "$DEPLOY_DIR/.deployed-rev" ]; then
    say "currently deployed: nothing ($DEPLOY_DIR has no .deployed-rev)"
    exit 0
  fi
  RECORDED="$(sed -n '2p' "$DEPLOY_DIR/.deployed-rev")"
  say "currently deployed: $(head -1 "$DEPLOY_DIR/.deployed-rev")"
  drift=0
  tree_drift "$RECORDED"; drift=$?
  case "$drift" in
    0) say "drift: cannot compare — $RECORDED is not in $SOURCE_DIR" ;;
    1) say "drift: none — the tree still matches $RECORDED" ;;
    *)
      say "drift: THE TREE HAS BEEN EDITED since it was deployed"
      say "drift: $RECORDED does not describe what is in $DEPLOY_DIR now"
      say "drift: commit the changes to a clone, then deploy that revision"
      ;;
  esac
  exit 0
fi

# --- Extract ----------------------------------------------------------------
#
# A tarball from `git archive`, so the tree is exactly the revision: no `.git`, no
# `node_modules`, no `data/`, no stale `dist/`, and nothing a `.gitignore` was meant to
# keep out.
#
# Staged at a **fixed** path, `<dir>.staging`, rather than a random mktemp name, because it is not
# only this script that needs to find it: `deploy.sh` swaps whatever is there once the idle gate
# opens, and a caller that ran this by hand needs to be able to say where the result is. One tree
# can be staged at a time and a re-run replaces it, which is the honest model — two staged trees
# would only raise the question of which one a swap should take.
command -v git >/dev/null 2>&1 || die "git is required"
mkdir -p "$(dirname "$DEPLOY_DIR")" || die "cannot create $(dirname "$DEPLOY_DIR")"

STAGING="${DEPLOY_DIR}.staging"
# A previous run's tree, or a hand-made one. Cleared rather than reused: half a tree left by a
# failure looks exactly like a complete one from the outside, and swapping *that* in is worse than
# staging again.
rm -rf "$STAGING" || die "cannot clear the old staging directory $STAGING"
mkdir -p "$STAGING" || die "cannot create a staging directory at $STAGING"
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
#   data/            the Pi Durable store (168M), the search index (150M), the ledger,
#                    backups and logs. This is the bridge's entire history.
#   sessions/        session files
#
# They live in `DATA_ROOT` and are **not linked into the tree**. A symlink here would be a
# path that `rm -rf` follows: every `rm -rf "$DEPLOY_DIR"`, every staging cleanup, every
# rollback-as-delete is one `-rf` away from the database. The tree also has no reason to
# hold a second name for it — the process is told where the store is by `BRIDGE_DB` in
# `.env.durable`, and nothing in the tree's own code reads `./data`.
#
# What the tree *does* get is its own `.env.durable`: a copy of the deployment's environment
# with the paths resolved, so it starts without depending on anything outside itself.
# --- The tree's environment --------------------------------------------------
#
# `.env.durable` is written *into* the tree rather than linked, because a link is a path that
# outlives the tree it belongs to and the file it pointed at is disposable. The values are the
# ones the deployment already runs with, with the paths this tree should use; anything the
# operator set for the bridge is carried over, so a deploy does not silently change behaviour.
#
# Precedence, highest first: this script's own `--data-root`, then the deployment's
# `.env.durable` in `DATA_ROOT`, then the source checkout's (a machine that has not moved its
# state out yet). `BRIDGE_DB` is always resolved to an absolute path in `DATA_ROOT`, which is
# the one value a tree must not inherit from wherever the operator happened to edit it.
write_env() {
  local out="$STAGING/.env.durable" src="" line
  [ -d "$DATA_ROOT" ] || die "no data directory at $DATA_ROOT"
  if [ -f "$DATA_ROOT/.env.durable" ]; then
    src="$DATA_ROOT/.env.durable"
  elif [ -f "$SOURCE_DIR/.env.durable" ]; then
    src="$SOURCE_DIR/.env.durable"
  else
    die "no .env.durable in $DATA_ROOT or $SOURCE_DIR"
  fi
  # Everything the operator set, except the paths this tree resolves for itself.
  while IFS= read -r line; do
    case "$line" in
      BRIDGE_DB=*|BRIDGE_LEDGER_PATH=*|BRIDGE_TALK_DIR=*) continue ;;
      *) printf '%s\n' "$line" ;;
    esac
  done < "$src" > "$out"
  {
    printf '\n'
    printf '%s\n' "# Written by scripts/prepare-deploy-directory.sh: the paths this tree uses. Not a link -- a"
    printf '%s\n' "# deployed tree is replaceable, and a link inside it would outlive it."
    printf 'BRIDGE_DB=%s/bridge.sqlite\n' "$DATA_ROOT"
    printf 'BRIDGE_LEDGER_PATH=%s/bridge-ledger.json\n' "$DATA_ROOT"
  } >> "$out"
  say "wrote .env.durable (BRIDGE_DB=$DATA_ROOT/bridge.sqlite)"
}

# `.env` is NOT optional: `dist/config.js` starts with `import "dotenv/config"`, so *both*
# engines read it from the deploy tree's cwd, and the durable engine's required
# `GOOGLE_SERVICE_ACCOUNT_JSON` lives here (the `.env.durable` the supervisor sources carries
# the subscription and the database, not this).
#
# It is **copied, not linked**, for the same reason `.env.durable` is written: a link is a path
# that outlives the tree it belongs to. It was a link, and 72da8ea ("no symlinks into the store
# from the tree") replaced the `link_state` helper with `write_env()` but left the five calls
# that followed it, so every deploy from that revision on called a function that no longer
# existed, produced a tree with no `.env`, and died on `Missing required env var
# GOOGLE_SERVICE_ACCOUNT_JSON` at every restart. The refusal further down caught it, which is
# the only reason it was not a second eight-hour outage like the 2026-12-03 09:14 one.
#
# The data root first, the checkout second: after `move-state-out.sh` the checkout
# (`/workspace/deploy-source`) has no `.env` at all. "Neither candidate exists" is worth saying
# out loud rather than skipping quietly.
link_env() {
  local src
  for src in "$DATA_ROOT/.env" "$SOURCE_DIR/.env"; do
    [ -f "$src" ] || continue
    cp "$src" "$STAGING/.env" || die "could not copy $src into the tree"
    chmod 600 "$STAGING/.env"
    say "copied .env from $src"
    return 0
  done
  say "WARNING: no .env in $DATA_ROOT or $SOURCE_DIR -- the durable engine will fail to start (GOOGLE_SERVICE_ACCOUNT_JSON)"
  return 0
}
link_env

# --- Dependencies and build -------------------------------------------------
cd "$STAGING" || die "cannot enter $STAGING"

write_env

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

# --- Would this tree start? --------------------------------------------------
#
# Checked here, *before* the swap, because the alternative is discovering it afterwards. On
# 2026-12-03 a deploy produced a tree with no `.env`; it swapped in fine, reported success,
# and the bridge then crash-looped for eight hours on `Missing required env var
# GOOGLE_SERVICE_ACCOUNT_JSON`. The deploy never said anything was wrong, because nothing it
# checked was wrong: the tree was the right revision, the build had succeeded, and the file
# it could not start without was simply not in the list of things anybody looked at.
#
# These are the conditions the engine itself fails on, checked from outside so the failure
# arrives in the deploy's output rather than in a log nobody is reading. Not exhaustive --
# it cannot be, without starting the thing -- but each line here is one that has actually
# taken the bridge down.
missing=""
[ -f "$STAGING/.env" ] || missing="$missing .env"
[ -x "$STAGING/start-bridge.sh" ] || missing="$missing start-bridge.sh"
# `--no-build` installs production dependencies only, and `tsc` is a devDependency: nothing in
# such a tree can produce the entrypoint, and the archive it came from has no `dist/` either.
# Found on 2026-12-07 -- a `--no-build` deploy at 16:48 swapped in a tree with no `dist/`,
# wrote `.deployed-rev` saying it was deployed, and the bridge crash-looped for four hours
# until somebody built it by hand. The install being lean is what makes this permanent, so it
# is checked here rather than discovered by the next restart.
if [ "$BUILD" = "0" ] && [ ! -f "$STAGING/dist/durable/main.js" ]; then
  missing="$missing dist/durable/main.js (--no-build installs no compiler to make it)"
fi
# The durable engine reads `.env` through dotenv and requires this one variable from it.
if [ -f "$STAGING/.env" ] && ! grep -qE '^[[:space:]]*(export[[:space:]]+)?GOOGLE_SERVICE_ACCOUNT_JSON=' "$STAGING/.env"; then
  missing="$missing GOOGLE_SERVICE_ACCOUNT_JSON"
fi
if [ -n "$missing" ]; then
  # `die` leaves the running tree alone: the point is to refuse, not to half-deploy and then
  # apologise. Naming what is missing is the whole value: "deploy failed" sends the next
  # person to the build, which is not where the problem is.
  say "REFUSING to deploy ${REV_SHA:0:7}: the tree cannot start without:$missing"
  say "  (the running tree at $DEPLOY_DIR is untouched)"
  die "deploy refused"
fi

# Record what this tree is, so "what is running" is answerable without reading a git log.
#
# Three lines here — label, SHA, when it was *staged* — and the fourth line is added by `deploy.sh`
# once it has swapped the tree in and seen a bridge running from it. Until that line exists,
# everything in this file is a claim about a directory nobody is executing yet. That distinction is
# the one that was missing on 2026-12-07: a tree whose `.deployed-rev` said "deployed" while the
# process was still running a deleted predecessor.
{
  echo "$REV_LABEL"
  echo "$REV_SHA"
  date -u '+%Y-%m-%dT%H:%M:%SZ'
} > "$STAGING/.deployed-rev"

# --- Finished: a staged tree, and nothing touched -----------------------------
#
# No `mv` of the live directory, and no deletion of it. That is the whole point of this script: the
# running process's working directory stays a real, present tree for as long as anything is
# running, and the swap happens in `deploy.sh` when the idle gate says it is safe.
#
# `trap - EXIT` disarms the cleanup that removes a *failed* staging dir, so the finished one stays.
trap - EXIT

say "staged $REV_LABEL"
say "  tree: $STAGING"
say "  live: $DEPLOY_DIR (untouched — still what is running)"

# --- What has to happen next ------------------------------------------------
#
# The swap is a millisecond of renames, but it is still the one destructive act in a deploy: it is
# what makes the running process's tree disappear. So it does not happen here — it happens after
# the idle gate, which lives with the restart because a restart is what needs the gate.
say ""
say "next:"
say "  cd $DEPLOY_DIR && npm run deploy            # swap when idle, then restart"
say "  cd $DEPLOY_DIR && npm run deploy -- --now   # or without waiting for idle"
