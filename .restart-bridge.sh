#!/bin/bash
# Delayed, detached restart of pi-gchat-bridge.
#
# Why hand-rolled: the bridge's pi sessions run IN the bridge node process, so a
# restart triggered by the agent must not run as its child (the bridge TERMs its
# children on shutdown) and must not be immediate (the reply has to flush first).
# Run under setsid, sleep, then kill the bridge: PID 1 (start-bridge.sh) is a
# `while true` loop, so it restarts node and picks up the rebuilt dist/.
#
# Usage: setsid nohup ./.restart-bridge.sh [delaySeconds] &
#
# It tracks BOTH entrypoints (`dist/durable/main.js` on the durable engine,
# `dist/index.js` on the SDK host) and reads the health port from the env the
# supervisor uses, because a restart script that looks for the wrong process
# reports success without changing anything — so this one logs its verdict to
# `data/bridge-restart.log` and exits non-zero, which only a foreground caller can
# see. Armed the documented way (`setsid nohup`, above) there is no terminal to
# return a status to; the log is what the owner reads.
set -u

# Where this script lives, not where it was once written down. The literal
# `/workspace/pi-gchat-bridge` outlived the move to `/workspace/deploy`, and the failure was the one
# the header above describes: no lock found, `bridge_pid` empty, nothing killed, HEALTHY reported
# against the old process. `BRIDGE_PROJECT_DIR` still overrides.
PROJECT="${BRIDGE_PROJECT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
# Logs go where the state goes, with the bridge's own log, resolved as `db_path` below resolves
# the store: environment first, then `.env.durable`, then the historical `data/` in the tree.
data_dir() {
  local configured="${BRIDGE_DATA_DIR:-}"
  if [ -z "$configured" ] && [ -f "$PROJECT/.env.durable" ]; then
    configured=$(sed -n 's/^BRIDGE_DATA_DIR=//p' "$PROJECT/.env.durable" | tail -1)
  fi
  echo "${configured:-$PROJECT/data}"
}
DATA_DIR="$(data_dir)"
DELAY="${1:-30}"

log() { echo "$(date -u '+%F %T') $*" >> "$LOG"; }

# Assignments and function definitions only above this marker -- `test/scripts.test.ts` runs this
# text on its own, in a scratch tree, to check `PROJECT` resolves from the script's own location.
# It is above `mkdir` and the log move on purpose: those are the first things here that *do*
# something, and a probe that ran them would be writing outside its scratch tree.
# -- probe cut --

mkdir -p "$DATA_DIR"
LOG="$DATA_DIR/bridge-restart.log"
[ -f "$PROJECT/bridge-restart.log" ] && [ ! -f "$LOG" ] && mv "$PROJECT/bridge-restart.log" "$LOG"

# The engine the supervisor will start, and the port it will listen on. Both come
# from the same files start-bridge.sh reads, so a restart cannot check a port the
# new process will not bind.
engine_port() {
  local port
  port=$(grep -h '^PORT=' "$PROJECT/.env" "$PROJECT/.env.durable" 2>/dev/null | tail -1 | cut -d= -f2)
  echo "${port:-8081}"
}

# The bridge's pid.
#
# The database lock is the authority: whichever process owns `bridge.sqlite.lock`
# is the one serving, and it is the one to restart. Matching on the command line
# alone was wrong in a way that cost three restarts: a *scratch* instance run from
# this directory (`BRIDGE_DB=/tmp/… node dist/durable/main.js`) matches the same
# pattern, so the script killed the developer's throwaway process and declared the
# real bridge healthy — healthy because it had never been touched.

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
  local lock="$(db_path).lock"
  if [ -f "$lock" ]; then
    local owner
    owner=$(cat "$lock" 2>/dev/null || true)
    if [ -n "$owner" ] && kill -0 "$owner" 2>/dev/null; then
      echo "$owner"
      return
    fi
  fi
  # Fallback: the process whose *cwd* is this project, so a test instance started
  # elsewhere is not mistaken for the bridge.
  for p in /proc/[0-9]*; do
    c=$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null)
    case "$c" in
      "node dist/durable/main.js "*|"node dist/index.js "*)
        if [ "$(readlink "$p/cwd" 2>/dev/null)" = "$PROJECT" ]; then
          basename "$p"
          return
        fi
        ;;
    esac
  done
}

PORT=$(engine_port)
healthy() { curl -sf --max-time 5 "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; }

log "armed: restarting in ${DELAY}s (bridge pid $(bridge_pid))"
sleep "$DELAY"

pid=$(bridge_pid)
# An empty pid is a note, not an error: a restart armed against a fresh or moved store has no lock to
# read, and the loop below still reports UNHEALTHY if nothing comes up.
if [ -n "$pid" ]; then
  log "killing bridge pid $pid"
  kill "$pid" 2>/dev/null
else
  log "no bridge pid found to kill — nothing owns the lock at $PROJECT"
fi

# None of this block is covered by a test. Exercising it needs a stub bridge that answers /healthz
# under a chosen pid and keeps owning the lock, which is more machinery than this script should carry;
# the evidence that it works is the production restart it was written from, not a check that fails
# later. Said here so the comment above is not mistaken for a proof.
#
# "Healthy" alone is not evidence of a restart: the old process answers the health check too, and it
# can still own the lock (a surviving session host keeps its inherited copy of the socket), in which
# case `bridge_pid` keeps returning the pid we were supposed to have killed and every check passes
# against the thing that never moved. So a restart counts only when the answering process is a
# different one.
i=0
while [ "$i" -lt 18 ]; do
  sleep 5
  i=$((i + 1))
  now="$(bridge_pid)"
  if healthy; then
    if [ -n "$pid" ] && [ "$now" = "$pid" ]; then
      log "WARNING: port $PORT answers as pid $now, the process this script tried to kill — not a restart"
      exit 1
    fi
    # An empty `now` is "not yet", not "healthy": it is what a lock momentarily unreadable looks
    # like, which is also the state the surviving old process leaves, so the loop keeps waiting
    # rather than declaring a restart. Anything `bridge_pid` does return is already known to be
    # running -- its lock branch checks, its fallback read /proc -- so no `kill -0` is needed here,
    # and `.restart-when-idle.sh` dropped the same test for the same reason.
    if [ -n "$now" ]; then
      log "HEALTHY after restart (port $PORT, pid $now, replacing pid $pid)"
      exit 0
    fi
  fi
done

# One last read before calling it a crash. The loop above only notices a surviving old process on a
# tick where the port answers; if its socket is not reachable at any of those instants, the line below
# would report a crash to investigate for a process that is alive and still holding the lock.
#
# Only when something was actually killed: with an empty `pid`, `bridge_pid` falls back to the cwd
# scan and can name any bridge serving this tree, which is not a process this script failed to
# replace -- there was nothing to replace.
if [ -n "$pid" ]; then
  now="$(bridge_pid)"
  if [ "$now" = "$pid" ]; then
    log "WARNING: port $PORT never came back, and pid $now still owns the lock — the old process was never replaced"
    exit 1
  fi
  log "UNHEALTHY after ~90s on port $PORT (killed pid $pid, but no different process owns the lock) — check $PROJECT/bridge-durable.log"
else
  log "UNHEALTHY after ~90s on port $PORT (nothing was killed: no lock was found at $PROJECT) — check $PROJECT/bridge-durable.log"
fi
exit 1
