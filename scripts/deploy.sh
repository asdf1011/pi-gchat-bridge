#!/usr/bin/env bash
#
# Wait for idle, swap a staged tree in, restart — the half of a deploy that needs to know what is
# running.
#
# Why this exists: "committed and built" and "running" are two different facts, and nothing checked
# that they agreed. Twice in one session `dist/` was rebuilt while the bridge kept serving the code
# it had loaded at startup, so a change that was committed, tested and compiled was silently not
# live. The failure is invisible from the outside — the process is healthy, `/healthz` says 200, the
# page renders — which is exactly the kind of gap a person only notices by asking "did we restart?".
#
# A deploy is two commands, because the two halves need different things:
#
#   scripts/prepare-deploy-directory.sh main   # in your clone — needs a source checkout
#   npm run deploy                             # in the deploy tree — needs the running process
#
# and this script is the second one. Its order is the argument:
#
#   1. The idle gate (`.restart-when-idle.sh --wait-only`) waits until the bridge is calm.
#   2. Only then is the staged tree swapped into place, the old one moved aside.
#   3. The bridge is restarted and checked.
#   4. The old tree is deleted — last, and only once a bridge is confirmed running from the new one.
#
# It cannot stage for itself: staging extracts a revision with `git archive`, and the deploy tree
# has no `.git` and no sources of its own. That is a property worth keeping, not an inconvenience.
#
# The order matters because the swap is the only destructive act in a deploy: the moment the old tree
# is moved and deleted, the running process's working directory is a deleted inode and it is
# executing files that no longer exist. Doing that *before* waiting for idle is what left a
# healthy-looking bridge serving deleted files for three hours on 2026-12-07, after a restart the
# gate declined. A swap that has not happened yet costs nothing to abandon.
#
# Usage:
#   npm run deploy                     # swap the staged tree in when idle, then restart
#   npm run deploy -- --now            # skip the wait and restart immediately
#   npm run deploy -- --check          # say what would happen; change nothing
#   npm run deploy -- --container      # reload the supervisor too (see .restart-when-idle.sh)
#   npm run deploy -- --quiet 60 --wait 1800
#   npm run deploy -- --no-restart     # swap, leave the restart to somebody else
#
# Exit codes:
#   0  swapped, restarted and healthy
#   1  nothing staged, or the gate gave up — the running bridge and its tree are untouched
#   1  the swap, the restart or the post-restart check failed; the previous tree is kept
#
# `--now` is the escape hatch and it is a real risk: a restart kills every child of the bridge
# process, and that is where tools run. Use it when you know nothing is in flight.
set -u

SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
PROJECT_DIR="$(cd "$(dirname "$SELF")/.." && pwd)"
cd "$PROJECT_DIR"

# Resolved against the *live* directory, not `$PROJECT_DIR`. This script can be run from a staged
# tree — and must be, when what it is installing is a new deploy that the old one cannot swap — and
# after the swap the directory it started in has been renamed. A path taken from `$PROJECT_DIR`
# then names nothing, which is how the first version of this fix swapped a tree and then failed to
# restart it. `$DEPLOY_DIR` is set below, so the assignment is deferred to after the options.
QUIET=30
MAXWAIT=900
MODE=deploy          # deploy | now | check | no-restart
CONTAINER=()
DEPLOY_DIR="${BRIDGE_DEPLOY_DIR:-/workspace/deploy/pi-gchat-bridge}"
# The tree `prepare-deploy-directory.sh` left beside the live one. Resolved *after* the options,
# because `--dir` can move both. This script cannot prepare it itself: preparing needs a *source*
# checkout (a revision to `git archive`, and `--from-worktree` edits if you ask for those), and the
# deploy tree deliberately has no `.git` and no sources of its own. That is why the two steps stay
# two commands, and why the order between them is something a person drives.
STAGE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --now) MODE=now ;;
    --check) MODE=check ;;
    --no-restart) MODE=no-restart ;;
    --staged-dir) shift; [ $# -gt 0 ] || { echo "deploy: --staged-dir needs a path" >&2; exit 2; }; EXPLICIT_STAGE="$1" ;;
    --dir) shift; [ $# -gt 0 ] || { echo "deploy: --dir needs a path" >&2; exit 2; }; DEPLOY_DIR="$1" ;;
    --container) CONTAINER=(--container) ;;
    --quiet)
      shift
      if ! [ "${1:-}" -ge 0 ] 2>/dev/null; then
        echo "deploy: --quiet needs a number of seconds" >&2
        exit 2
      fi
      QUIET="$1"
      ;;
    --wait)
      shift
      if ! [ "${1:-}" -ge 0 ] 2>/dev/null; then
        echo "deploy: --wait needs a number of seconds" >&2
        exit 2
      fi
      MAXWAIT="$1"
      ;;
    -h | --help)
      # The header is the help: it is the one place allowed to drift from the code,
      # because it is what a person reads before trusting it.
      sed -n '2,47p' "$SELF" | sed 's/^# \{0,1\}//' | sed '/^set -u$/d'
      exit 0
      ;;
    *)
      echo "deploy: unknown option $1" >&2
      echo "deploy: try --help" >&2
      exit 2
      ;;
  esac
  shift
done

say() { echo "deploy: $*"; }

# Options are parsed by now, so the staging path and the gate can be resolved against them.
STAGE="${EXPLICIT_STAGE:-${DEPLOY_DIR}.staging}"
# The gate always belongs to the tree that is live, whichever tree this script was started from.
# It is then *copied* out of the tree before the swap, because the swap renames the directory the
# script lives in: a path into it resolves to nothing the moment the rename happens, which is how
# a deploy swapped a tree and then failed to restart it with "No such file or directory".
RESTART_SRC="$DEPLOY_DIR/.restart-when-idle.sh"
RESTART=""
gate_copy=""

# The restart script resolves its project from its own location, and it is this one. Exported
# rather than assumed so a deploy run through a symlinked checkout (or by absolute path into
# another one) restarts *this* bridge — the one that was just built — rather than whatever the
# script's default happens to find. The two ends disagreeing is silent: the lock is not seen,
# "no bridge owns the lock" is logged, and nothing restarts.
export BRIDGE_PROJECT_DIR="$PROJECT_DIR"

# --- 0. Is there anything to swap? --------------------------------------------
#
# The staging step belongs to `prepare-deploy-directory.sh`, which needs a source checkout to
# extract a revision from — the deploy tree has none, deliberately. So this script's job starts
# with "somebody staged a tree"; if nobody did, that is what it says, rather than staging a
# revision it cannot resolve.
if [ ! -d "$STAGE" ]; then
  say "no staged tree at $STAGE — nothing to swap in" >&2
  say "stage one first, from your clone:" >&2
  say "  scripts/prepare-deploy-directory.sh main" >&2
  exit 1
fi
if [ ! -f "$STAGE/dist/durable/main.js" ]; then
  say "$STAGE has no build — it is an unfinished staging, not a deploy tree" >&2
  say "stage it again from your clone" >&2
  exit 1
fi

# The gate belongs to the live tree, and is only needed once there is something to swap. Checked
# here rather than up front, so "nothing staged" is answered first: it is the more common mistake
# and the one whose fix is a different command.
if ! [ -f "$RESTART_SRC" ]; then
  say "$RESTART_SRC is missing — cannot wait for idle or restart without it" >&2
  exit 1
fi
# Outside the deploy directory, so the swap cannot move it. Removed on the way out either way:
# a stray gate script in /tmp is harmless, a stale one that a later deploy finds is not.
gate_copy="$(mktemp "${TMPDIR:-/tmp}/restart-when-idle.XXXXXX")" || {
  say "cannot make a stable copy of the gate" >&2
  exit 1
}
cp "$RESTART_SRC" "$gate_copy" && chmod +x "$gate_copy" || {
  say "cannot copy the gate to $gate_copy" >&2
  rm -f "$gate_copy"
  exit 1
}
RESTART="$gate_copy"
trap 'rm -f "$gate_copy"' EXIT

if [ "$MODE" = "check" ]; then
  say "staged: $(head -1 "$STAGE/.deployed-rev" 2>/dev/null || echo '(unknown revision)')"
  say "would swap it in and restart when idle"
  # The gate's own report: who is running, whether it is busy, and what is in flight.
  exec bash "$RESTART" "${CONTAINER[@]}" --check
fi

# --- 1. Wait for idle ---------------------------------------------------------
#
# The gate on its own, without restarting: what this buys is not a safer restart but a safer
# *swap*, because the swap is what makes the running process's directory disappear. If the bridge
# never gets calm, the staged tree has cost nothing and the live one is untouched.
if [ "$MODE" = "now" ]; then
  say "not waiting for idle (--now): a running turn and every child tool will be killed"
else
  say "waiting for an idle bridge before swapping (quiet ${QUIET}s, giving up after ${MAXWAIT}s)"
  if ! bash "$RESTART" --wait-only "$QUIET" "$MAXWAIT"; then
    say "the bridge is still busy — NOT swapping" >&2
    say "the staged tree is left at $STAGE; run this again when it is calm, or --now to force it" >&2
    exit 1
  fi
  say "idle — swapping"
fi

# --- 2. Swap ------------------------------------------------------------------
#
# The one destructive act: the live tree becomes `<dir>.previous`, the staged tree becomes live.
# Two renames, milliseconds apart. From here until the restart lands there is a window where the
# path names a tree no process is running from, which is why this happens only after the gate.
PREVIOUS="${DEPLOY_DIR}.previous"
if [ -e "$DEPLOY_DIR" ]; then
  rm -rf "$PREVIOUS"
  mv "$DEPLOY_DIR" "$PREVIOUS" || { say "could not move the live tree aside — nothing swapped" >&2; exit 1; }
fi
if ! mv "$STAGE" "$DEPLOY_DIR"; then
  say "swap FAILED — putting the previous tree back" >&2
  [ -e "$PREVIOUS" ] && mv "$PREVIOUS" "$DEPLOY_DIR"
  exit 1
fi
say "swapped: $(head -1 "$DEPLOY_DIR/.deployed-rev" 2>/dev/null || echo '(unknown revision)') is live on disk"

# --- 3. Restart ---------------------------------------------------------------
#
# Still not the end of it: "swapped" is a fact about a directory, and the process is still running
# the old one until it is replaced. `--no-restart` exists for a caller that has its own way of
# doing this (the container path) and says so rather than pretending.
if [ "$MODE" = "no-restart" ]; then
  say "not restarting (--no-restart): the bridge is still running the PREVIOUS tree" >&2
  say "restart it before anyone trusts what is live" >&2
  exit 0
fi
say "restarting"
if ! bash "$RESTART" "${CONTAINER[@]}" 0 "$MAXWAIT"; then
  say "the restart FAILED — the new tree is in place but no bridge is confirmed running from it" >&2
  say "the previous tree is kept at $PREVIOUS" >&2
  exit 1
fi

# --- 4. Confirm, and only then delete -----------------------------------------
#
# "Swapped" is a fact about a directory; "restarted" is a fact about a process, and this is where
# the two are told apart. It is checked *before* `.deployed-rev` gains its fourth line, because
# that line is a claim and a claim written before the check is a claim nobody made.
#
# Two things went wrong here once, and both were silent:
#   - the gate reported "no bridge process owns the database lock — nothing to restart" after the
#     swap, because it read the lock path from a tree that had just been renamed. It exited 0, and
#     0 was read as "restarted".
#   - the confirmation below then asked `/healthz`, which the *old* process was still answering, so
#     a deploy that restarted nothing wrote `swapped` and looked complete.
#
# So the check is the process's own working directory: a bridge is running this revision only if
# some pid is executing `$DEPLOY_DIR`'s entrypoint from inside `$DEPLOY_DIR`. `/healthz` cannot
# answer that — the process it is asking may be the one that was meant to be replaced.

running_from() {
  local dir="$1" pid cwd exe
  for pid in $(pgrep -f 'dist/durable/main.js' 2>/dev/null); do
    cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || echo "")
    [ "$cwd" = "$dir" ] && { echo "$pid"; return 0; }
  done
  return 1
}

# A restart that only stepped over the swap would have left the old process running from
# `$PREVIOUS` — which still exists at this point, so the pid is checkable.
OLD_PID=""
for pid in $(pgrep -f 'dist/durable/main.js' 2>/dev/null); do
  cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || echo "")
  case "$cwd" in
    "$PREVIOUS"|"$PREVIOUS (deleted)") OLD_PID="$pid" ;;
  esac
done

if ! PID=$(running_from "$DEPLOY_DIR"); then
  if [ -n "$OLD_PID" ]; then
    say "NOT restarted: pid $OLD_PID is still running the previous tree" >&2
    say "the new tree is in place at $DEPLOY_DIR and the old one is kept at $PREVIOUS" >&2
    say "start the bridge before trusting what is live — do NOT delete $PREVIOUS" >&2
  else
    say "NOT restarted: no bridge is running from $DEPLOY_DIR" >&2
    say "the new tree is in place and the old one is kept at $PREVIOUS" >&2
  fi
  exit 1
fi

if ! curl -sf --max-time 5 "http://127.0.0.1:${BRIDGE_PORT:-8081}/healthz" >/dev/null 2>&1; then
  say "NOT healthy: pid $PID is running from $DEPLOY_DIR but /healthz does not answer" >&2
  say "the previous tree is kept at $PREVIOUS" >&2
  exit 1
fi

# Only now, with a process confirmed running this tree and answering, is the claim true.
{
  date -u '+swapped %Y-%m-%dT%H:%M:%SZ'
  echo "pid $PID"
} >> "$DEPLOY_DIR/.deployed-rev"
say "restarted: pid $PID is running $(head -1 "$DEPLOY_DIR/.deployed-rev" 2>/dev/null || echo '(unknown revision)')"

# The old tree is the previous process's working directory, and nothing is running from it now.
# Deleting it is the last thing a deploy does, and only after the process that used it has gone.
rm -rf "$PREVIOUS"
say "previous tree removed"
