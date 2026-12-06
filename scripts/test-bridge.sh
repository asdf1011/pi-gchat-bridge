#!/usr/bin/env bash
#
# A throwaway bridge for testing, instead of testing against the one people use.
#
# Why: the production bridge's conversation list is the whole deployment's history, so a test
# agent's conversations land in the same list as conversations someone is reading, and "did my
# review notify the right conversation" is answered against 200 unrelated rows. A test bridge
# has its own database, its own ports and its own empty conversation list.
#
# What it is: the *same code*, unpacked from `bazel build //:dist.tar`, with a different
# `.env.durable`. Nothing about the build differs, which is the point — a test instance that
# was built differently is testing a different program.
#
# Usage:
#   scripts/test-bridge.sh up      [--repo <path>]   # build, unpack, start, wait for health
#   scripts/test-bridge.sh status
#   scripts/test-bridge.sh down
#   scripts/test-bridge.sh reset [--yes]             # down, then DELETE the database and everything in it
#   scripts/test-bridge.sh logs
#
# Ports (deliberately in the 18000s, so they cannot collide with the deployment's 8080s).
set -u

DIR="${BRIDGE_TEST_DIR:-/tmp/testbridge}"
PORT="${BRIDGE_TEST_PORT:-18081}"
WEB_PORT=$((PORT + 2))
CHAT_PORT=$((PORT + 3))
ARTIFACTS_PORT=$((PORT + 1))
REPO=""
ASSUME_YES=0

say() { printf '%s\n' "$*"; }
die() { printf 'test-bridge: %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --repo) shift; REPO="${1:-}" ;;
    --yes) ASSUME_YES=1 ;;
    up | down | status | reset | logs) COMMAND="$1" ;;
    -h | --help) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument $1" ;;
  esac
  shift
done
COMMAND="${COMMAND:-up}"

# The repo this script lives in — it is the bridge's own checkout.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="${REPO:-$ROOT}"

pid_file="$DIR/bridge.pid"
log_file="$DIR/bridge.log"

stop() {
  if [ -f "$pid_file" ]; then
    local pid
    pid="$(cat "$pid_file")"
    # Only ever signal the pid this script started, and only if its command line is still our
    # bridge. A bare `pkill -f durable/main.js` matches the deployment's supervisor too — it
    # interrupted a tool call once and could have taken the live bridge down with it.
    # The command line is `node dist/durable/main.js` with a relative path, so it does not name
    # the directory. The cwd does, and that is what distinguishes this bridge from the
    # deployment's — whose process is started from elsewhere.
    case "$(readlink "/proc/$pid/cwd" 2>/dev/null)" in
      "$DIR" | "$DIR"/*) ;;
      *) say "pid $pid is not this test bridge; leaving it alone"; rm -f "$pid_file"; return 0 ;;
    esac
    if kill -0 "$pid" 2>/dev/null; then
      say "stopping test bridge (pid $pid)"
      kill "$pid" 2>/dev/null
      for _ in $(seq 1 40); do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.25
      done
      kill -9 "$pid" 2>/dev/null
    fi
    rm -f "$pid_file"
  fi
}

case "$COMMAND" in
  down)
    stop
    say "test bridge stopped"
    exit 0
    ;;
  reset)
    stop
    # Deleting a database is not something to do by accident, so it says what is there first and
    # needs `--yes` to go ahead. The count is the point: "3 conversations" is a different decision
    # from "0 conversations".
    conversations="$(sqlite3 "$DIR/bridge.sqlite" "select count(*) from documents" 2>/dev/null || echo "?")"
    say "about to delete $DIR"
    say "  this holds $conversations stored documents, and every conversation and transcript in them"
    if [ "$ASSUME_YES" != "1" ]; then
      say "  re-run with --yes to do it"
      exit 1
    fi
    rm -rf "$DIR"
    say "test bridge reset — $DIR is gone"
    exit 0
    ;;
  status)
    if [ -f "$pid_file" ] && kill -0 "$(cat "$pid_file")" 2>/dev/null; then
      say "running (pid $(cat "$pid_file")), health $(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/healthz")"
    else
      say "not running"
    fi
    exit 0
    ;;
  logs)
    tail -n "${2:-40}" "$log_file"
    exit 0
    ;;
esac

# --- up ----------------------------------------------------------------------
stop

say "building"
( cd "$REPO" && bazel build //:dist.tar ) || die "build failed — the bridge's own test suite is the authority on that"

# **`up` does not delete anything.** It used to `rm -rf "$DIR"`, which took the database with it:
# every conversation, every transcript, every review a reviewer had left — gone because somebody
# restarted the bridge. Losing that silently is the worst possible behaviour for a *test* bridge,
# whose whole value is being able to look at what a run did afterwards.
#
# So the two are separate commands with separate names: `reset` deletes, and says that it does.
# `up` is idempotent — it unpacks the build over whatever is there and leaves the data alone.
mkdir -p "$DIR/workspace" "$DIR/artifacts"

# The default model, per test bridge.
#
# Not a `.pi/settings.json` in the workspace: `defaultSettings()` reads project settings with
# `projectTrusted: false`, so a repo-supplied file is deliberately ignored — a test bridge cannot
# opt in that way, and should not want to.
#
# What it does instead is give the bridge its own *global* settings directory, via
# `PI_CODING_AGENT_DIR`. Without one the bridge inherits `~/.pi/agent`, whose default is
# `deepseek` — a provider this container has no key for, so every conversation a fresh test bridge
# creates fails to start with "No API key found", and the failure looks like the bridge being
# broken rather than the model being unreachable.
mkdir -p "$DIR/agent"
python3 - "$DIR/agent/settings.json" "${BRIDGE_TEST_PROVIDER:-zai}" "${BRIDGE_TEST_MODEL:-glm-5-turbo}" <<'PY_SETTINGS'
import json, sys

path, provider, model = sys.argv[1], sys.argv[2], sys.argv[3]
settings = {"defaultProvider": provider, "defaultModel": model, "defaultThinkingLevel": "medium"}
with open(path, "w") as handle:
    json.dump(settings, handle, indent=1)
PY_SETTINGS
# The credentials live in the machine's global directory, so link the one file that carries them
# rather than copying a secret into a throwaway tree.
ln -s /root/.pi/agent/auth.json "$DIR/agent/auth.json" 2>/dev/null
ln -s /root/.pi/agent/models.json "$DIR/agent/models.json" 2>/dev/null

say "unpacking"
# Over the top of the previous build, not into a fresh directory: the database is beside it and
# must survive, and program files are replaced wholesale anyway.
tar xf "$REPO/bazel-bin/dist.tar" -C "$DIR" || die "could not unpack dist.tar"
# The web page and its client scripts are read at runtime by path, not imported, so they are
# not in the tarball: `dist/web/client-scripts.js` looks beside itself and then at `src/web/`.
mkdir -p "$DIR/src/web"
cp -r "$REPO/src/web/client" "$DIR/src/web/"
cp "$REPO"/src/web/*.js "$REPO"/src/web/*.png "$REPO"/src/web/*.svg "$REPO"/src/web/page.html "$DIR/src/web/" 2>/dev/null

say "installing links"
# `node_modules` is resolved from the package root, which is the tree holding `dist/` — so the
# link goes beside it, and `package.json` has to travel too: it is what marks the tree as ESM
# and what names the dependencies the modules import.
# The checkout may have no `node_modules` of its own (a clone does not) and a fresh
# `npm ci` is 233M: the deployed tree's is already installed and is the same dependency set.
DEPS="${BRIDGE_TEST_DEPS:-}"
if [ -z "$DEPS" ]; then
  for candidate in "$REPO/node_modules" /workspace/deploy/pi-gchat-bridge/node_modules; do
    [ -d "$candidate" ] && DEPS="$candidate" && break
  done
fi
[ -n "$DEPS" ] || die "no node_modules to link: set BRIDGE_TEST_DEPS"
ln -s "$DEPS" "$DIR/node_modules"
cp "$REPO/package.json" "$DIR/package.json"

# A database of its own, and *no* subscription: this bridge pulls nothing from Pub/Sub, so it
# cannot race the deployment over a message and cannot answer anybody in Chat by accident.
# Every port is its own, so nothing collides.
cat > "$DIR/.env.durable" <<ENV
PUBSUB_SUBSCRIPTION=
BRIDGE_DB=$DIR/bridge.sqlite
PORT=$PORT
BRIDGE_WEB_PORT=$WEB_PORT
BRIDGE_CHAT_PORT=$CHAT_PORT
BRIDGE_ARTIFACTS_PORT=$ARTIFACTS_PORT
BRIDGE_ARTIFACTS_DIR=$DIR/artifacts
BRIDGE_STATE_FILE=$DIR/state.json
PI_CWD=$DIR/workspace
PI_CODING_AGENT_DIR=$DIR/agent
BRIDGE_WEB_ORIGIN=http://127.0.0.1:$WEB_PORT
# No second web adapter: its default port is the deployment's, so a test bridge without this
# fights the real one for 8085 and crash-loops its own dev adapter.
BRIDGE_WEB_DEV_PORT=
BRIDGE_DEV_PROXY=
# No Chat: this bridge has no subscription, and the adapter refuses to start without one. "No
# receiver" is a supported state and says so in the log, which is better than a crash-loop.
RECEIVER=none
GOOGLE_SERVICE_ACCOUNT_JSON=/workspace/deploy/data/chat-bot-key.json
ENV

say "starting"
(
  cd "$DIR" || exit 1
  set -a
  . ./.env.durable
  set +a
  # `setsid`: the bridge must not die with the shell that started it. The first version used a
  # bare `nohup ... &`, and when a long test client was killed by a tool timeout the signal
  # went to the whole process group and took the bridge down with it — mid-review.
  setsid nohup node dist/durable/main.js >> "$log_file" 2>&1 &
  echo $! > "$pid_file"
)

# 90 seconds, not 20: the durable engine takes ~9s to open the store and fork its adapters on
# this disk, and `npm`-warm runs are faster but a cold one is not. Reporting failure before the
# bridge has had a chance to bind is the sort of flake that trains people to ignore the script.
for _ in $(seq 1 180); do
  sleep 0.5
  if [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/healthz" 2>/dev/null)" = "200" ]; then
    say "test bridge up: http://127.0.0.1:$WEB_PORT/web  (api $PORT, db $DIR/bridge.sqlite)"
    say "logs: $log_file"
    exit 0
  fi
done

say "it did not come up; last lines of $log_file:"
tail -20 "$log_file"
exit 1
