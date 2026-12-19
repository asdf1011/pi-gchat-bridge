#!/bin/bash
# Restart the bridge only when it is not in the middle of anything.
#
# Why this exists: a restart kills every child of the bridge process, and that is
# where the agent's tools run. A `bash` tool mid-build, a jj walk, an npm install, a
# long download, a script the owner started — they all die with it. `.restart-bridge.sh`
# waits a fixed number of seconds, which is right for flushing a reply and wrong for a
# five-minute build, so a deploy could take a running turn's work with it (and has:
# two tool calls were interrupted that way).
#
# This waits for an *idle* bridge instead, which is two questions and needs both:
#
#   - no turn running — asked of the bridge itself (`GET /idle`). Process silence is
#     not the same thing: an agent thinking between tool calls is silent for a minute
#     at a time, and a gate built on silence alone fired mid-turn the first time it
#     was used;
#   - no child process other than the long-lived adapters — which is what catches a
#     build, a download, or a script the owner started.
#
# Sustained for a quiet period. If it never gets quiet it does **not** restart — a
# deployment that silently kills a twenty-minute build is the failure this is here to
# prevent, so it logs and gives up instead.
#
# Usage:
#   setsid nohup ./.restart-when-idle.sh [quietSeconds] [maxWaitSeconds] &
#   setsid nohup ./.restart-when-idle.sh --container [quietSeconds] [maxWaitSeconds] &
#   ./.restart-when-idle.sh --check       # say what it sees, change nothing
#   ./.restart-when-idle.sh --wait-only   # block until idle, then exit 0 — restart nothing
#
# `--wait-only` is the gate on its own, for a caller that has to act *before* a restart rather than
# instead of one. `deploy.sh` uses it to put a staged tree in place: the swap is what makes the
# running process's directory disappear, so it must not happen until the bridge is calm, and the
# restart that follows is the ordinary one. Exits 0 when the bridge is idle (or nothing owns the
# lock), 1 when it stayed busy past the deadline.
#
# `--container` kills PID 1 instead of the bridge process, which the container's restart
# policy turns into a *container* restart. That is the only way to reload this supervisor
# script itself: bash parses a file once, so edits to `start-bridge.sh` are inert until PID 1
# is replaced. It also clears the environment completely, which is what finally removes keys
# that were deleted from `.env.durable` before the key-removal fix existed.
#
# Notes / why hand-rolled: this image has no pkill/pgrep, so everything here reads
# /proc. `start-bridge.sh` is PID 1 in a `while true` loop, so killing the node
# process is enough for the wrapper to start it again — but every child it had is
# gone, which is the whole point.
set -u

# Where this script lives, not where it was once written down.
#
# This used to be the literal `/workspace/pi-gchat-bridge`, and the repository is reached
# by more than one path (`pi-chat-bridge` is a symlink to it; a checkout elsewhere is a
# copy, not a symlink). A deploy builds in whichever directory it was run from and then
# hands the restart to this script, so a hardcoded path is how the two ends up disagreeing
# about which database to look at — and that disagreement is silent: the lock is not found,
# "no bridge owns the lock" is logged, and nothing restarts.
#
# Resolved through `cd`/`pwd` so the lock, `.env.durable` and `data/` are all read through
# one real path even when the caller used a symlinked one. Overridable for a scratch copy.
PROJECT="${BRIDGE_PROJECT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
# -- probe cut --
# Logs go where the state goes, with the bridge's own log. See start-bridge.sh: the move
# happens on the restart that picks that file up, and this script is started fresh each time,
# so it can follow immediately.
#
# Resolved the way `db_path` resolves the store, and for the same reason: this runs as its own
# process, without the deployment's environment in scope. The fallback is the historical
# `data/` *inside the tree*, which is the one answer that is always wrong for a deployed
# tree -- the next deploy replaces that directory and the log goes with it (2026-12-07: the
# restart history of a manual arming, deleted by the deploy it was waiting for). A tree that
# carries `.env.durable` is one `deploy-tree.sh` wrote, and that file names the data root.
data_dir() {
  local configured="${BRIDGE_DATA_DIR:-}"
  if [ -z "$configured" ] && [ -f "$PROJECT/.env.durable" ]; then
    configured=$(sed -n 's/^BRIDGE_DATA_DIR=//p' "$PROJECT/.env.durable" | tail -1)
  fi
  echo "${configured:-$PROJECT/data}"
}
DATA_DIR="$(data_dir)"
mkdir -p "$DATA_DIR"
LOG="$DATA_DIR/bridge-restart.log"
[ -f "$PROJECT/bridge-restart.log" ] && [ ! -f "$LOG" ] && mv "$PROJECT/bridge-restart.log" "$LOG"
TARGET="bridge"
if [ "${1:-}" = "--container" ]; then
  TARGET="container"
  shift
fi
QUIET="${1:-60}"
MAXWAIT="${2:-1800}"
CHECK=0
WAIT_ONLY=0
[ "${1:-}" = "--check" ] && { CHECK=1; QUIET=0; MAXWAIT=0; }
[ "${1:-}" = "--wait-only" ] && { WAIT_ONLY=1; shift; QUIET="${1:-60}"; MAXWAIT="${2:-1800}"; }

log() { echo "$(date -u '+%F %T') $*" >> "$LOG"; }
say() { [ "$CHECK" = 1 ] && echo "$*"; log "$*"; }

IDLE_URL="${BRIDGE_IDLE_URL:-http://127.0.0.1:8081/idle}"

# Is a turn running? Asks the bridge, because it is the only thing that knows. A
# failure to answer counts as busy: cannot tell is not idle.
turn_running() {
  if curl -sf --max-time 5 "$IDLE_URL" >/dev/null 2>&1; then
    return 1   # healthy answer = idle
  fi
  return 0
}

# The bridge's pid. The database lock is the authority: whichever process owns
# `bridge.sqlite.lock` is the one serving — matching on a command line instead picks
# up scratch instances and tool subprocesses (see .restart-bridge.sh for that scar).

# Where the database (and its lock) actually is.
#
# The lock is `<BRIDGE_DB>.lock`, so hardcoding `$PROJECT/bridge.sqlite.lock` breaks the
# moment the store moves — and breaks *silently*: these scripts would report "no bridge
# owns the lock" while one is serving, which reads as "nothing to restart". The path is
# read from `.env.durable` here because these run as their own processes, without it in
# the environment, and fall back to the historical location.
db_path() {
  local configured=""
  if [ -f "$PROJECT/.env.durable" ]; then
    configured=$(sed -n 's/^BRIDGE_DB=//p' "$PROJECT/.env.durable" | tail -1)
  fi
  if [ -n "$configured" ]; then
    echo "$configured"
  else
    echo "$PROJECT/bridge.sqlite"
  fi
}

bridge_pid() {
  local lock="$(db_path).lock" owner
  if [ -f "$lock" ]; then
    owner=$(cat "$lock" 2>/dev/null || true)
    if [ -n "$owner" ] && kill -0 "$owner" 2>/dev/null; then
      echo "$owner"
      return
    fi
  fi
}

# Every descendant of $1, printed one per line. Walked breadth-first through
# /proc/<pid>/status, because the image has no procps.
descendants_of() {
  local root="$1" pid ppid p d
  local frontier="$root" next found=""
  while [ -n "$frontier" ]; do
    next=""
    for p in $frontier; do
      for d in /proc/[0-9]*; do
        pid="${d#/proc/}"
        ppid=$(awk '/^PPid:/{print $2; exit}' "$d/status" 2>/dev/null)
        [ "$ppid" = "$p" ] && next="$next $pid"
      done
    done
    found="$found$next"
    frontier="$next"
  done
  printf '%s\n' $found
}

# Pids that are this script's own doing: itself, whatever launched it (a shell tool
# runs *inside* the bridge's process tree, so an honest idle check has to ignore its
# own call chain or it would never see an idle bridge), and the helpers it spawns.
self_pids() {
  local pid="$$" ppid
  while [ -n "$pid" ] && [ "$pid" != 0 ] && [ "$pid" != 1 ]; do
    echo "$pid"
    ppid=$(awk '/^PPid:/{print $2; exit}' "/proc/$pid/status" 2>/dev/null)
    [ "$ppid" = "$pid" ] && break
    pid="$ppid"
  done
  descendants_of "$$"
}

# Long-lived children the gate must not wait for: the adapters (they are replaced *by*
# the restart) and the model provider sessions the bridge keeps open between turns.
# One list, because `--check` must classify them the same way `busy_children` does.
is_long_lived_child() {
  case "$1" in
    # Adapters, one per surface. The chat adapter joined them when it was forked:
    # without it the gate saw a permanent child and never found the bridge idle, so
    # three restarts queued up and none of them fired.
    *dist/web-host.js*) return 0 ;;
    *dist/chat-host.js*) return 0 ;;
    # The Google Antigravity provider (pi-antigravity) spawns `agy acp --stdio` and
    # keeps the ACP session alive for the life of the bridge, between turns too. A
    # permanent child nobody waited for is a gate that never opens.
    *"agy acp --stdio"*) return 0 ;;
  esac
  return 1
}

# Children worth waiting for: not the long-lived ones above (they are replaced *by* the
# restart, or belong to a provider whose session the restart ends anyway), and not this
# script's own call chain.
busy_children() {
  local bridge="$1" pid cmd self
  self=" $(self_pids | tr '\n' ' ') "
  for pid in $(descendants_of "$bridge"); do
    case "$self" in *" $pid "*) continue ;; esac
    # The process can vanish between listing and reading: a transitory tool finishing
    # is exactly the case this waits for, so a missing cmdline is not an error.
    cmd=$( { tr '\0' ' ' < "/proc/$pid/cmdline"; } 2>/dev/null )
    [ -z "$cmd" ] && continue
    is_long_lived_child "$cmd" && continue
    echo "$pid $cmd"
  done
}

BRIDGE=$(bridge_pid)
if [ -z "$BRIDGE" ]; then
  say "no bridge process owns the database lock — nothing to restart"
  exit 0
fi

if [ "$CHECK" = 1 ]; then
  echo "bridge pid: $BRIDGE"
  if turn_running; then
    echo "turn running: yes (GET $IDLE_URL did not report idle)"
  else
    echo "turn running: no"
  fi
  # Printed with the command line, not just the pid: a misclassification here is the
  # one mistake that would let a restart land on somebody's running build, so it has
  # to be visible in the check's own output. (The grep pattern cannot match its own
  # argv, or the grep would list itself as an adapter.)
  self=" $(self_pids | tr '\n' ' ') "
  echo "long-lived children ignored:"
  for p in $(descendants_of "$BRIDGE"); do
    case "$self" in *" $p "*) continue ;; esac
    cmd=$( { tr '\0' ' ' < "/proc/$p/cmdline"; } 2>/dev/null )
    if is_long_lived_child "$cmd"; then echo "  $p ${cmd:0:60}"; fi
  done
  echo "work in flight:"
  busy_children "$BRIDGE" | sed 's/^/  /' || true
  busy_children "$BRIDGE" | grep -q . || echo "  (none — the bridge is idle)"
  exit 0
fi

say "waiting for an idle bridge (pid $BRIDGE) before restarting: quiet ${QUIET}s, giving up after ${MAXWAIT}s"
waited=0
while [ "$waited" -lt "$MAXWAIT" ]; do
  sleep 5
  waited=$((waited + 5))
  work=$(busy_children "$BRIDGE")
  if [ -n "$work" ] || turn_running; then
    quiet_for=0
    continue
  fi
  quiet_for=$(( ${quiet_for:-0} + 5 ))
  if [ "$quiet_for" -ge "$QUIET" ]; then
    # Re-read the owner *now*: a daemon armed earlier may be holding a pid that has since
    # been replaced by another restart, and killing a dead pid logs a restart that never
    # happened (observed: two armed daemons, the second one logged "restarting pid 14849"
    # forty seconds after 14849 was gone).
    current=$(bridge_pid)
    if [ -z "$current" ] || ! kill -0 "$current" 2>/dev/null; then
      log "no live bridge owns the database lock now — nothing to restart"
      exit 0
    fi
    # The gate has opened. `--wait-only` stops here: the caller wanted to know when the bridge was
    # calm, not to have it restarted. Checked after the lock ownership above, so a lock held by no
    # live process still reports as "nothing to do" rather than blocking for the full deadline.
    if [ "$WAIT_ONLY" = "1" ]; then
      log "idle for ${QUIET}s — the bridge is calm (wait-only; not restarting)"
      exit 0
    fi
    if [ "$current" != "$BRIDGE" ]; then
      log "bridge pid changed while waiting ($BRIDGE → $current) — restarting the current one"
    fi
    if [ "$TARGET" = "container" ]; then
      # Killing PID 1 makes the container restart, which re-parses `start-bridge.sh` and
      # rebuilds the environment from scratch: the two things a bridge restart cannot do.
      log "idle for ${QUIET}s — restarting the container (kill 1) so the supervisor reloads"
      kill 1 2>/dev/null
      exit 0
    fi
    log "idle for ${QUIET}s — restarting bridge pid $current"
    kill "$current" 2>/dev/null
    # Wait for the replacement to answer, and say whether it did. Exiting on the kill is how a
    # restart that *did not come back* leaves no trace: the log shows a kill and nothing else, and
    # the only way to tell is to go and look. Ninety seconds is the supervisor's own re-exec plus a
    # startup, with room for a drain.
    # "Healthy" alone is not evidence of a restart: the process we were meant to replace answers the
    # health check too, and a surviving session host can keep owning the lock, so `bridge_pid` goes on
    # returning the pid we killed. A restart counts only when a *different* live process answers --
    # the same rule `.restart-bridge.sh` applies, and the failure both were written for: a deploy that
    # reported success without deploying.
    for attempt in $(seq 1 18); do
      sleep 5
      now="$(bridge_pid)"
      # An empty `now` is "not yet", not "healthy": the loop waits for a *different* pid, because
      # anything else lets a deploy report success against the process it was meant to replace. No
      # `kill -0` -- `bridge_pid` here answers only from the lock, and only for a live owner.
      if [ -n "$now" ] && [ "$now" != "$current" ] \
        && curl -sf --max-time 5 "http://127.0.0.1:${PORT:-8081}/healthz" >/dev/null 2>&1; then
        log "HEALTHY after restart (pid $now, replacing pid $current, attempt ${attempt})"
        exit 0
      fi
    done
    # The loop is over, so read the lock once more and say what it means. This file's `bridge_pid`
    # reads the lock and nothing else -- there is no cwd fallback here, so the "symlinked tree cannot
    # be identified" reasoning that applies to `.restart-bridge.sh` does not apply: on a renamed tree
    # the lock still names a pid, and it is the same string whatever `$PROJECT` is.
    #
    # What an empty read means, then, is that the lock names no live process -- and a clean SIGTERM
    # unlinks it, so empty 90 s after the kill means no bridge has taken the store since.
    now="$(bridge_pid)"
    if [ -n "$now" ] && [ "$now" = "$current" ]; then
      # The one outcome this window exists for: a live process still owns the store and was never
      # replaced. Before this said "cannot tell" and exited 0.
      log "UNHEALTHY: pid $now still owns the store 90 s after the kill — the old process was never replaced"
      exit 1
    fi
    if [ -n "$now" ]; then
      # Something else took the store but never answered, which is a failed start rather than a
      # restart nobody could identify. This path used to exit 0 saying no process could be named.
      log "UNHEALTHY: pid $now owns the store, but port ${PORT:-8081} did not answer within 90 s"
      exit 1
    fi
    # Nothing owns the lock and the port did not answer. Equally consistent with "the replacement is
    # up but could not write a lock" and "it never came back", so this does not claim either.
    log "CANNOT SAY: port ${PORT:-8081} did not answer, and no process has owned the store since the kill — check bridge-durable.log"
    exit 0
    exit 1
  fi
done

# Loud on purpose: a skipped deploy is a decision somebody has to make, whereas a
# restart that killed a running build is a loss nobody asked for.
#
# The reason used to be built by one line of parameter expansion, and it was wrong: `${:+-}`
# has no parameter, so bash reported `bad substitution`, wrote that to stderr and never reached
# the sentence that matters. A deploy that gave up read as a shell error, and the log held no
# "NOT restarting" line at all. Assembled in parts instead — each part is a separate question,
# and a run with only one of them busy is exactly the case worth being able to read.
why=""
if turn_running; then
  why="a turn is still running"
fi
work=$(busy_children "$BRIDGE" | head -1)
if [ -n "$work" ]; then
  why="${why:+$why; }work is in flight (${work:0:80})"
fi
if [ "$WAIT_ONLY" = "1" ]; then
  log "gave up after ${MAXWAIT}s: ${why:-still busy} — the bridge is NOT idle; a swap would have stranded the running one"
else
  log "gave up after ${MAXWAIT}s: ${why:-still busy} — NOT restarting; arm again when it is calm"
fi
exit 1
