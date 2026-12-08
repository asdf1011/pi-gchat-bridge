#!/usr/bin/env bash
#
# Move the bridge's runtime data out of the checkout, then point the environment at it.
#
# Why: `/workspace/pi-gchat-bridge` is both the source tree and the running deployment, and
# the bridge's entire history lives inside it — `data/` holds `bridge.sqlite` (162M), the
# search index (144M), `backups/` (144M), the ledger and the logs. That means:
#
#   - `git clean -xdf` or `jj abandon` in the checkout deletes the database;
#   - a deploy that replaces the tree replaces the state with it, unless it is linked back
#     (which is what `scripts/prepare-deploy-directory.sh` has to do today);
#   - "what is running" and "what is checked out" cannot be answered separately.
#
# The fix is to make the data a *thing of its own*, at `$DATA_ROOT`, and point the bridge at
# it with two environment variables. Nothing in `src/` hardcodes the path: the database comes
# from `BRIDGE_DB` and everything beside it — `-search.sqlite`, `bridge-ledger.json`,
# `secrets.json`, `backups/` — is derived from `dirname($BRIDGE_DB)`. So this is a move plus
# an `.env.durable` edit, not a code change.
#
# Usage:
#   scripts/move-state-out.sh --check        # say what it would move, change nothing
#   scripts/move-state-out.sh --arm          # do it as soon as the bridge is idle (recommended)
#   scripts/move-state-out.sh --now          # do it immediately — kills a running turn
#   scripts/move-state-out.sh --rollback     # put it back the way it was
#
#   --data-dir <path>   where the state should live (default /workspace/deploy/data)
#   --wait <seconds>     how long --arm waits for idle before giving up (default 1800)
#
# Why --arm is the default recommendation: moving the database out from under a running
# bridge is the one thing that cannot be done safely. SQLite has the file open, the `-wal` is
# live, and a rename under an open handle leaves the process writing to an inode nothing can
# find again. So the wait is not politeness — it is correctness.
#
# A hard link is not an option, and not because of taste: `ln` refuses directories outright
# ("hard link not allowed for directory"). And a hard-linked SQLite file is *the same file*
# under two names — measured: writing through the link changed both, and the `-wal`/`-shm`
# are separate inodes, so a surviving link would share a WAL between two paths. That is how a
# database gets corrupted days later. The move is a rename instead, which is atomic within a
# filesystem and leaves no second name behind.
set -u

SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
PROJECT="$(cd "$(dirname "$SELF")/.." && pwd)"
DATA_ROOT="/workspace/deploy/data"
MODE=""
WAIT=1800
IDLE_URL="${BRIDGE_IDLE_URL:-http://127.0.0.1:8081/idle}"
HEALTH_PORT="${PORT:-8081}"

say() { echo "move-state-out: $*"; }
# Exit codes: 2 for a usage error (the caller asked for something wrong, nothing was touched),
# 1 for a refusal or a failure (the request was valid, the world said no). `deploy.sh` uses the
# same split, and tests rely on it to tell "you asked wrong" from "it did not work".
usage() { echo "move-state-out: $*" >&2; exit 2; }
die() { echo "move-state-out: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --check) MODE=check ;;
    --arm) MODE=arm ;;
    --now) MODE=now ;;
    --rollback) MODE=rollback ;;
    --data-dir) shift; [ $# -gt 0 ] || usage "--data-dir needs a path"; DATA_ROOT="$1" ;;
    --wait) shift; [ $# -gt 0 ] || usage "--wait needs seconds"; WAIT="$1" ;;
    -h | --help) sed -n '2,40p' "$SELF" | sed 's/^# \{0,1\}//' | sed '/^set -u$/d'; exit 0 ;;
    *) usage "unknown option $1 (try --help)" ;;
  esac
  shift
done

[ -n "$MODE" ] || usage "nothing to do — pass --check, --arm, --now or --rollback (try --help)"

DATA_DIR="$PROJECT/data"
ENV_FILE="$PROJECT/.env.durable"
LOG="$DATA_DIR/move-state-out.log"

# --- What the state is ------------------------------------------------
#
# Everything in `data/`, plus the two variables that point at it. `sessions/` is deliberately
# *not* moved: it is the legacy SDK engine's transcript cache, small (104K), and read through
# its own path. Moving it would be a second thing to get right for no gain.
state_contents() {
  [ -d "$DATA_DIR" ] && find "$DATA_DIR" -maxdepth 1 -mindepth 1 -printf '%f\n' | sort
}

# --- Which database is live, and is the bridge using it? --------------
#
# Read from the running process rather than from `.env.durable`, because they can disagree:
# the file is re-read on a bridge restart but the *supervisor*'s copy is what the process
# inherited, and `.env.durable` is only sourced at start. The process is the truth.
live_db() {
  local pid
  pid="$(bridge_pid)"
  [ -n "$pid" ] || return 1
  tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | sed -n 's/^BRIDGE_DB=//p' | head -1
}

bridge_pid() {
  # The database lock is the authority, not the command line. Matching on `dist/durable/main.js`
  # found a *scratch* instance on its first run (`/tmp/pi-test-bridge/test.sqlite`) and reported
  # it as the live bridge — the same scar `.restart-when-idle.sh` records. Whichever process owns
  # `<BRIDGE_DB>.lock` is the one serving.
  local db lock=""
  db="$(configured_db)"
  [ -n "$db" ] && lock="$db.lock"
  if [ -z "$lock" ] || [ ! -f "$lock" ]; then
    # Fall back to a running process whose *working directory* is this project, so a moved or
    # reconfigured bridge is still found by the lock beside its database. The cwd is what
    # separates this project's bridge from a scratch instance elsewhere: a test bridge in
    # `/tmp/pi-test-bridge` matches on the entrypoint too, and was reported as the live one
    # because it happened to be iterated first.
    local p pid env_db
    for p in /proc/[0-9]*/cmdline; do
      pid="$(basename "$(dirname "$p")")"
      [ -r "$p" ] || continue   # the process can exit between listing and reading
      tr '\0' ' ' < "$p" 2>/dev/null | grep -q "dist/durable/main.js" || continue
      [ "$(readlink "/proc/$pid/cwd" 2>/dev/null)" = "$PROJECT" ] || continue
      env_db="$(tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | sed -n 's/^BRIDGE_DB=//p' | head -1)"
      [ -n "$env_db" ] && [ -f "$env_db.lock" ] && { lock="$env_db.lock"; break; }
    done
  fi
  [ -n "$lock" ] || return 1
  local owner
  owner="$(cat "$lock" 2>/dev/null || true)"
  [ -n "$owner" ] && kill -0 "$owner" 2>/dev/null && { echo "$owner"; return 0; }
  return 1
}

# The database path as configured, read from `.env.durable` because this runs as its own
# process without the supervisor's environment.
configured_db() {
  local configured=""
  [ -f "$ENV_FILE" ] && configured="$(sed -n 's/^BRIDGE_DB=//p' "$ENV_FILE" | tail -1)"
  if [ -n "$configured" ]; then echo "$configured"; else echo "$PROJECT/data/bridge.sqlite"; fi
}

turn_running() {
  # A failure to answer counts as busy: cannot tell is not idle.
  if curl -sf --max-time 5 "$IDLE_URL" >/dev/null 2>&1; then return 1; fi
  return 0
}

healthy() {
  curl -sf --max-time 5 "http://127.0.0.1:$HEALTH_PORT/healthz" >/dev/null 2>&1
}

# --- The checkpoint ---------------------------------------------------
#
# Before the database is moved, its WAL has to be folded back into the main file. `-wal` is a
# separate file holding committed transactions not yet written to the database; moving the
# two files separately, or moving the database while the WAL is live, is how recent messages
# are lost. `busy != 0` means a reader or writer is still attached, and the move must not
# proceed — TRUNCATE keeps retrying otherwise.
#
# `node:sqlite` rather than the `sqlite3` CLI: this image has no `sqlite3` binary (checked),
# and adding one for a single PRAGMA is a dependency the container does not otherwise need.
checkpoint() {
  local db="$1"
  node -e '
    const { DatabaseSync } = require("node:sqlite");
    // Not `readOnly`: a checkpoint has to write the database file.
    const db = new DatabaseSync(process.argv[1]);
    const [row] = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all();
    db.close();
    const busy = Number(row?.busy ?? 1);
    if (busy !== 0) {
      console.error(`wal_checkpoint busy=${busy} log=${row?.log} checkpointed=${row?.checkpointed}`);
      process.exit(3);
    }
    process.exit(0);
  ' "$db"
}

# --- The env edit -----------------------------------------------------
#
# Rewrites the two variables in place and keeps a copy of the original, because this is the
# step that decides which database the bridge opens on its next start — and the failure mode
# of getting it wrong is a bridge that starts cleanly on an empty database and looks healthy.
set_env_paths() {
  local db="$1"
  cp "$ENV_FILE" "$ENV_FILE.before-move"
  # `BRIDGE_DB` may not exist yet; `sed` would silently do nothing and the bridge would fall
  # back to a default path inside whatever directory it runs from.
  if grep -qE '^BRIDGE_DB=' "$ENV_FILE"; then
    sed -i "s|^BRIDGE_DB=.*|BRIDGE_DB=$db|" "$ENV_FILE"
  else
    printf 'BRIDGE_DB=%s\n' "$db" >> "$ENV_FILE"
  fi
  # Logs and the restart script follow BRIDGE_DATA_DIR; without it the logs would be created
  # inside the checkout again, which is the thing being fixed.
  local state
  state="$(dirname "$db")"
  if grep -qE '^BRIDGE_DATA_DIR=' "$ENV_FILE"; then
    sed -i "s|^BRIDGE_DATA_DIR=.*|BRIDGE_DATA_DIR=$state|" "$ENV_FILE"
  else
    printf 'BRIDGE_DATA_DIR=%s\n' "$state" >> "$ENV_FILE"
  fi
  # The state file is read through its own variable, so it has to move too — left alone it
  # would point at the old path and the bridge would recreate `data/` in the checkout on its
  # next start, undoing half of this.
  if grep -qE '^BRIDGE_STATE_FILE=' "$ENV_FILE"; then
    sed -i "s|^BRIDGE_STATE_FILE=.*|BRIDGE_STATE_FILE=$state/state.json|" "$ENV_FILE"
  fi
}

# --- Modes ------------------------------------------------------------

# The database this project is moving: what `.env.durable` says, not what some running process
# says. `live_db` reads the live bridge's environment, and on a machine where this project's own
# bridge is not the one running — or in a test — it reports *the other* database, which the
# checkpoint then opens and checkpoints. Measured: a probe project checkpointed the real
# `/workspace/pi-gchat-bridge/data/bridge.sqlite`.
DB_NOW="$(configured_db)"
[ -n "$DB_NOW" ] || die "could not work out which database to move (no BRIDGE_DB in $ENV_FILE)"

case "$MODE" in
  check)
    say "project:  $PROJECT"
    say "data:     $DATA_ROOT"
    say "database: $DB_NOW (from the running process)"
    pid="$(bridge_pid || true)"
    say "bridge:   ${pid:-not running}"
    if turn_running; then say "busy:     a turn is running (or the bridge did not answer)"
    else say "busy:     idle"; fi
    say "would move:"
    state_contents | sed 's/^/  /'
    if [ -d "$DATA_ROOT" ] && [ -n "$(ls -A "$DATA_ROOT" 2>/dev/null)" ]; then
      say "NOTE: $DATA_ROOT already has contents — this would fail rather than merge"
    fi
    exit 0
    ;;
  rollback)
    [ -f "$ENV_FILE.before-move" ] || die "no $ENV_FILE.before-move — nothing recorded to roll back to"
    pid="$(bridge_pid || true)"
    [ -z "$pid" ] || die "the bridge is running (pid $pid) — stop it first: a rollback moves the database under it"
    # Where the data actually is now, read from the *current* file before it is replaced. A
    # rollback that assumed the default path silently did nothing when the move had used
    # `--data-dir` — the env was restored and the data was left behind, which looks like a
    # successful rollback and is not one.
    moved_db="$(sed -n 's/^BRIDGE_DB=//p' "$ENV_FILE" | tail -1)"
    moved_root=""
    [ -n "$moved_db" ] && moved_root="$(dirname "$moved_db")"
    # An explicit --data-dir wins, so a mistaken guess can be corrected by hand.
    if [ "$DATA_ROOT" = "/workspace/deploy/data" ] && [ -n "$moved_root" ]; then
      DATA_ROOT="$moved_root"
    fi
    cp "$ENV_FILE.before-move" "$ENV_FILE"
    old_db="$(sed -n 's/^BRIDGE_DB=//p' "$ENV_FILE" | tail -1)"
    say "restored $ENV_FILE, which now points at $old_db"
    if [ -d "$DATA_ROOT" ] && [ "$DATA_ROOT" != "$PROJECT/data" ]; then
      [ ! -d "$PROJECT/data" ] || die "both $DATA_ROOT and $PROJECT/data exist — refusing to guess which is current"
      mv "$DATA_ROOT" "$PROJECT/data" || die "could not move the data back"
      say "moved the data back: $DATA_ROOT -> $PROJECT/data"
    elif [ ! -d "$PROJECT/data" ]; then
      say "WARNING: no data found at $DATA_ROOT, and none at $PROJECT/data — the environment is
restored but the database was not moved. Put it back by hand before starting the bridge."
    fi
    say "start the bridge to finish the rollback"
    exit 0
    ;;
esac

# --arm waits for idle, then runs the same body --now runs directly. Detached, because the
# caller is usually a tool call inside a turn: if this waited in the foreground, the turn
# that asked for the move would keep the bridge busy and the gate would never open.
if [ "$MODE" = "arm" ]; then
  mkdir -p "$(dirname "$DATA_DIR")" 2>/dev/null || true
  command -v setsid >/dev/null 2>&1 || die "setsid is required to arm a move"
  setsid nohup "$SELF" --now --data-dir "$DATA_ROOT" --wait "$WAIT" \
    >>"${LOG:-/tmp/move-state-out.log}" 2>&1 &
  say "armed (pid $!), waiting up to ${WAIT}s for the bridge to go idle"
  say "it will move $PROJECT/data -> $DATA_ROOT and edit $ENV_FILE"
  say "follow ${LOG}"
  exit 0
fi

# --now: the idle gate still runs, so a busy bridge is refused rather than surprised.
say "waiting for idle (max ${WAIT}s)"
deadline=$(( $(date +%s) + WAIT ))
while turn_running; do
  if [ "$(date +%s)" -ge "$deadline" ]; then
    die "the bridge never went idle — nothing was moved"
  fi
  sleep 10
done

# The idle answer is not the same as "no process": the bridge could be between turns but
# still holding the database handle. Checked separately, because moving an open database is
# the one failure this script exists to avoid.
#
# Killing the bridge is not enough to get rid of it. `start-bridge.sh` is PID 1 in a
# `while true` loop and re-executes `node` the moment it exits, so a move that merely waited
# for the process to die would race a restart onto the database it is halfway through moving.
#
# The supervisor lock is *not* the lever, which is the obvious guess and is wrong: PID 1 checks
# `.start-bridge.pid` once, on its way into the loop (start-bridge.sh:125), and never again. A
# PID 1 that is already running has passed that gate, so claiming the lock does nothing to it —
# measured, not assumed.
#
# The lever is the *database* lock. `acquireBridgeLock` creates `<BRIDGE_DB>.lock` exclusively
# and exits 75 when a live pid owns it; `start-bridge.sh` treats 75 as a refusal and sleeps 120
# seconds rather than looping. So this claims the database lock itself, kills the bridge, and
# the supervisor's next attempt backs off instead of opening a database in transit. The lock is
# released on every exit path, including refusals — left behind, the bridge never serves again
# and the only symptom is the bot going quiet.
hold_bridge_down() {
  DB_LOCK="$(configured_db).lock"
  # A live bridge holds this lock and the kill below removes it; if there is no live owner there
  # is nothing to hold and nothing to hold off either.
  HELD_LOCK=1
  local pid wait_for owner
  pid="$(bridge_pid || true)"
  if [ -n "$pid" ]; then
    # Reclaim the lock *after* the kill, so the supervisor's restart finds it taken. Writing it
    # first would be deleted by the dying bridge's own exit handler, which only removes the lock
    # if it still names its own pid — so this ordering is what makes the hold survive.
    say "stopping the bridge (pid $pid); its restart will back off while the database is held"
    kill "$pid" 2>/dev/null || true
    for wait_for in $(seq 1 30); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "$pid" 2>/dev/null; then
      say "it did not stop within 30s — sending SIGKILL"
      kill -9 "$pid" 2>/dev/null || true
      sleep 2
    fi
  fi
  # Claim it now: the previous owner is gone, so this cannot race its release.
  rm -f "$DB_LOCK" 2>/dev/null || true
  echo "$$" > "$DB_LOCK" || die "could not claim $DB_LOCK"
  owner="$(cat "$DB_LOCK" 2>/dev/null)"
  [ "$owner" = "$$" ] || die "could not hold $DB_LOCK (owner reads '$owner')"
  say "holding $DB_LOCK for the duration of the move"
}

# Released on any exit path, including the refusals below. The lock names this script's pid, and
# the bridge's own acquisition takes it over once this exits and the supervisor retries.
#
# It follows the database: the lock lives *inside* `data/`, so after the move it is at the new
# path, and a release that only looked at the old one left it behind. A stale lock naming this
# script's pid is worse than none at all — once this exits, nothing removes it, and the bridge
# refuses to start against a pid that is no longer running. Measured: it was left in the
# deploy directory.
release_bridge_hold() {
  if [ "${HELD_LOCK:-0}" = "1" ]; then
    local candidate
    for candidate in "${DB_LOCK:-}" "${DATA_ROOT:-}/bridge.sqlite.lock"; do
      [ -n "$candidate" ] || continue
      if [ "$(cat "$candidate" 2>/dev/null)" = "$$" ]; then
        rm -f "$candidate" 2>/dev/null || true
      fi
    done
    HELD_LOCK=0
  fi
}
trap release_bridge_hold EXIT

# Everything that can refuse to proceed is checked *before* the bridge is stopped. Doing the
# checks afterwards leaves the bridge down and the supervisor held for a move that then does
# not happen — which is the worst of both: no work done, and no bridge serving either.

# Create the *parent* only. `mkdir -p "$DATA_ROOT"` followed by `mv` wraps the directory:
# `mv data /x/y/data` moves it *into* an existing `/x/y/data`, giving `/x/y/data/data`.
# Measured — it produced a tree that looked plausible and had no database at the path the
# environment then pointed at.
mkdir -p "$(dirname "$DATA_ROOT")" || die "cannot create $(dirname "$DATA_ROOT")"
if [ -e "$DATA_ROOT" ]; then
  [ -z "$(ls -A "$DATA_ROOT" 2>/dev/null)" ] ||
    die "$DATA_ROOT is not empty — refusing to merge two sets of state"
  rmdir "$DATA_ROOT" || die "cannot remove the empty $DATA_ROOT"
fi

# Same filesystem? A rename is atomic only within one, and `mv` across filesystems degrades to
# a copy+delete, which is not atomic and can leave half a database in each place.
src_dev="$(stat -c %d "$PROJECT")"
dst_dev="$(stat -c %d "$(dirname "$DATA_ROOT")")"
if [ "$src_dev" != "$dst_dev" ]; then
  die "$PROJECT and $(dirname "$DATA_ROOT") are on different filesystems — a cross-device move is not atomic, and half a database on each side is the worst outcome. Choose a --data-dir on the same filesystem."
fi
if [ ! -d "$DATA_DIR" ]; then
  die "$DATA_DIR does not exist — has the move already been done?"
fi

# --- Past here the bridge is stopped and the move happens ----------------------

still_running="$(bridge_pid || true)"
if [ -n "$still_running" ]; then
  hold_bridge_down
fi
# Not `bridge_pid` here: that reads the lock this script has just claimed, so it would report
# *this script* as a running bridge and refuse its own move. Measured — it did exactly that.
# What matters is that no process other than us is alive against the database.
lingering="$(bridge_pid || true)"
[ -z "$lingering" ] || [ "$lingering" = "$$" ] ||
  die "another process still has the database (pid $lingering) — nothing was moved"

say "checkpointing $DB_NOW"
if ! checkpoint "$DB_NOW"; then
  die "could not checkpoint the database (is another process attached?) — nothing was moved"
fi

say "moving $DATA_DIR -> $DATA_ROOT"
mv "$DATA_DIR" "$DATA_ROOT" || die "move failed"
say "editing $ENV_FILE"
set_env_paths "$DATA_ROOT/bridge.sqlite"
say "moved and pointed the environment at $DATA_ROOT"

# The move is done; the bridge is not running. Restarting is the caller's decision, because a
# container restart needs `--container` semantics and this script cannot know which is right.
say ""
say "done. Next: restart the bridge so it picks up the new paths."
say "  ./.restart-when-idle.sh --container 5   # container restart: start-bridge.sh re-reads .env.durable"
say "  afterwards: curl -sf http://127.0.0.1:${HEALTH_PORT}/healthz && echo ok"
say "rollback if needed: $SELF --rollback"
