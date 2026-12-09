#!/usr/bin/env bash
#
# pi-gchat-bridge startup script. THE SUPERVISOR -- not the container's command.
#
# Who runs it: the container command is a small launcher outside the deploy tree
# (/workspace/docker/entrypoint.sh in this deployment) that execs this file by
# absolute path. The indirection is deliberate: a deploy replaces this whole tree,
# so a container pointed straight at this file loses its own entrypoint mid-deploy
# and cannot then restart the bridge it just killed. See the comment in the restart
# loop, and README.md's production note.
#
# Runs the bridge on the Pi Durable engine (dist/durable/main.js).
#
# History worth knowing: this file used to launch the SDK host (dist/index.js).
# The migration to Pi Durable is complete, so the durable engine is now the one
# on the entrypoint. The SDK host is kept runnable — via BRIDGE_ENGINE=sdk — so
# rollback is an env change and a restart rather than a git checkout. Anything
# that reverts this file to the old script will silently take the bridge back to
# the legacy engine on the next container restart.
#
# Keep the container startup path: this file, reached through a launcher that lives
# outside the tree. Do not "fix" the engine choice by editing what the container runs.
#
# - Runs the bridge from anywhere (resolves its own project dir).
# - Restarts the bridge automatically if it exits (crash, OOM, etc.).
# - Logs to data/bridge.log (override with BRIDGE_LOG_FILE, or BRIDGE_DATA_DIR for the dir).
# - Shuts down cleanly on SIGTERM/SIGINT (Docker stop, Synology shutdown).
#
# Engine selection:
#   BRIDGE_ENGINE=durable (default)  dist/durable/main.js  — pi-durable harness
#   BRIDGE_ENGINE=sdk               dist/index.js         — legacy SDK host
#
# The durable engine reads `.env.durable` (falling back to `.env`) for its own
# subscription / database / allow-list, so it does not have to share the legacy
# settings files. The two engines must never pull the same Pub/Sub subscription:
# each message goes to whichever instance pulls it first, so sharing one looks
# like the bot ignoring people at random.
#
# Startup services: the llama.cpp router and cron are started here in both
# engine modes. They are not bridge-engine-specific, and dropping them is what
# makes local models fail with "Connection error" after a container recreate.

set -u

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# -- probe cut --
cd "$PROJECT_DIR"

# Where the *siblings* live: `cron/` (which also supplies the llama.cpp router) and the
# `pi-agent` config snapshot. This used to be spelled `${PROJECT_DIR}/..`, which was correct
# only while the bridge was a directory directly under /workspace. Once the runtime moves to
# /workspace/deploy/pi-gchat-bridge, `..` is /workspace/deploy — where cron is not — and every
# one of these lookups would log a WARNING and carry on without it: no scheduled jobs, no local
# models. A warning in a log is not how that should be found.
#
# Default keeps the old behaviour for a checkout in /workspace; BRIDGE_ROOT points it elsewhere.
SIBLINGS="${BRIDGE_ROOT:-$PROJECT_DIR/..}"
[ -d "$SIBLINGS/cron" ] || SIBLINGS="/workspace"

ENGINE="${BRIDGE_ENGINE:-durable}"
case "$ENGINE" in
  durable) ENTRYPOINT="dist/durable/main.js" ;;
  sdk)     ENTRYPOINT="dist/index.js" ;;
  *)
    echo "$(date '+%F %T') [start] ERROR: BRIDGE_ENGINE must be durable or sdk, got '$ENGINE'" >&2
    exit 1
    ;;
esac

# Guard against the failure that actually happened: `node` invoked with a shell
# script as its argument (`ERR_UNKNOWN_FILE_EXTENSION: Unknown file extension
# ".sh"`), which crash-loops the container without saying why. Failing once, with
# the reason, is better than looping.
case "$ENTRYPOINT" in
  *.js) ;;
  *)
    echo "$(date '+%F %T') [start] ERROR: ENTRYPOINT is not a .js file: '$ENTRYPOINT'" >&2
    exit 1
    ;;
esac

# Logs live with the state, not with the source.
#
# `data/` is where the store, the cursor and the backups already are; the logs belong
# beside them for the same reason — at the repository root they were inside the working
# tree, where a `grep -r` reads them and a `git clean -xdf` deletes them. The directory is
# created here because this script is PID 1 and may run before anything else has.
#
# The move happens on the restart that picks this file up (bash parses it once, so an edit
# is inert until then): anything already written to the old path is moved across first, so
# a restart does not look like the log was wiped.
#
# Where that directory is can be said in two places: the environment the supervisor is
# started with, and the tree's `.env.durable` -- which is where the deployment says it,
# because `prepare-deploy-directory.sh` copies the operator's file into every tree it builds. The
# environment alone is not enough. On 2026-12-06 it did not carry the variable, the default
# below pointed at `$PROJECT_DIR/data`, and the deploy that replaced this tree deleted it:
# the log, its keys file and every log line the supervisor wrote from then on went with it.
# Reading the file in full is `load_durable_env`, further down -- it logs while it does it,
# so it cannot be the first thing that runs; the one line is read here instead.
data_dir_from_env_file() {
  local file="$PROJECT_DIR/.env.durable" line
  [ -f "$file" ] || return 0
  line="$(grep -E '^[[:space:]]*(export[[:space:]]+)?BRIDGE_DATA_DIR=' "$file" | tail -1)" || return 0
  [ -n "$line" ] || return 0
  line="${line#*=}"
  # One layer of matching quotes: the file is shell, and a path may be written quoted.
  case "$line" in
    \"*\") line="${line#\"}"; line="${line%\"}" ;;
    \'*\') line="${line#\'}"; line="${line%\'}" ;;
  esac
  printf '%s' "$line"
}
DATA_DIR="${BRIDGE_DATA_DIR:-$(data_dir_from_env_file)}"
DATA_DIR="${DATA_DIR:-$PROJECT_DIR/data}"
mkdir -p "$DATA_DIR"
if [ "$ENGINE" = "durable" ]; then
  LOG_FILE="${BRIDGE_LOG_FILE:-$DATA_DIR/bridge-durable.log}"
  for old in "$PROJECT_DIR/bridge-durable.log"; do
    [ -f "$old" ] && [ ! -f "$LOG_FILE" ] && mv "$old" "$LOG_FILE"
  done
else
  LOG_FILE="${BRIDGE_LOG_FILE:-$DATA_DIR/bridge.log}"
  for old in "$PROJECT_DIR/bridge.log"; do
    [ -f "$old" ] && [ ! -f "$LOG_FILE" ] && mv "$old" "$LOG_FILE"
  done
fi
# The tunnel's log is written by the child started further down, so it moves here too.
if [ -f "$PROJECT_DIR/cloudflared.log" ] && [ ! -f "$DATA_DIR/cloudflared.log" ]; then
  mv "$PROJECT_DIR/cloudflared.log" "$DATA_DIR/cloudflared.log"
fi
NODE_PID=""
TUNNEL_PID=""

# Everything the supervisor says goes to the log file -- so if the log file cannot be
# opened, everything it says disappears. That is not a thing to find out afterwards:
# it is what the 2026-12-06 outage looked like from outside (a bridge that had been
# down for nine hours and a supervisor log with no entries in it). Fall back to stderr,
# which is the container's `docker logs`, rather than failing silently.
log() {
  local line
  line="$(date '+%F %T') [start] $*"
  printf '%s\n' "$line" >> "$LOG_FILE" 2>/dev/null || printf '%s (log file %s not writable)\n' "$line" "$LOG_FILE" >&2
}

shutdown() {
  log "shutdown signal received, stopping bridge (pid ${NODE_PID:-none})"
  if [ -n "$NODE_PID" ]; then
    kill "$NODE_PID" 2>/dev/null
    wait "$NODE_PID" 2>/dev/null
  fi
  # The tunnel is useless without the bridge, and leaving it up would keep a
  # public hostname pointed at a dead port.
  if [ -n "$TUNNEL_PID" ]; then
    kill "$TUNNEL_PID" 2>/dev/null
    wait "$TUNNEL_PID" 2>/dev/null
  fi
  exit 0
}
trap shutdown TERM INT

# --- One supervisor per project directory ---
#
# Nothing used to stop a second copy of this script existing, and one did: pid 1
# was this script, and a second copy ran as its child, each spawning a bridge.
# The bridge's own database lock refused the duplicate, so it retried forever --
# 1,138 restart lines, one attempt every 5s at 100% CPU, burying a real model
# failure in the log. The bridge lock cannot fix this because the pointless
# process is the *supervisor*, not the bridge.
#
# This is a pid file on the script itself. A stale one (container killed) is
# taken over; a live one exits immediately.
SUPERVISOR_LOCK="$PROJECT_DIR/.start-bridge.pid"
if [ -f "$SUPERVISOR_LOCK" ]; then
  OTHER="$(cat "$SUPERVISOR_LOCK" 2>/dev/null || true)"
  if [ -n "$OTHER" ] && [ "$OTHER" != "$$" ] && kill -0 "$OTHER" 2>/dev/null; then
    echo "$(date '+%F %T') [start] another supervisor is already running (pid $OTHER) — exiting" >&2
    # Also to the log file: this line is the difference between "the container is
    # in a restart loop" and "a second supervisor is holding the lock", and the
    # container's own stdout is not where anyone looks.
    LOG_FILE="${BRIDGE_LOG_FILE:-$DATA_DIR/bridge-durable.log}"
    echo "$(date '+%F %T') [start] refused to start: supervisor lock held by pid $OTHER (lock: $SUPERVISOR_LOCK)" >> "$LOG_FILE"
    exit 0
  fi
fi
echo "$$" > "$SUPERVISOR_LOCK"
SUPERVISOR_CLEANUP=0
cleanup_supervisor() {
  if [ "$SUPERVISOR_CLEANUP" = "0" ]; then
    SUPERVISOR_CLEANUP=1
    if [ "$(cat "$SUPERVISOR_LOCK" 2>/dev/null)" = "$$" ]; then
      rm -f "$SUPERVISOR_LOCK"
    fi
  fi
}
trap cleanup_supervisor EXIT

# Restore pi's global config (~/.pi/agent: provider creds, extensions, skills)
# from the persistent snapshot if the container was recreated (ephemeral layer
# is wiped on recreate, only survives plain restarts).
SNAPSHOT_DIR="${SIBLINGS}/pi-agent"
if [ -d "$SNAPSHOT_DIR" ] && [ ! -f "$HOME/.pi/agent/models.json" ]; then
  log "restoring pi config from $SNAPSHOT_DIR"
  mkdir -p "$HOME/.pi/agent"
  cp -rn "$SNAPSHOT_DIR/." "$HOME/.pi/agent/"
fi

# --- Startup services: cron (daily scheduled checks) ---
# Delegate to the self-contained cron service (installs cron, restores gmcli
# credentials + crontab from its persistent snapshots, starts the daemon).
if [ -x "$SIBLINGS/cron/start-cron.sh" ]; then
  "$SIBLINGS/cron/start-cron.sh"
else
  log "WARNING: $SIBLINGS/cron/start-cron.sh not found - cron not started"
fi

# --- Startup services: llama.cpp router (local models on :8090) ---
# The router is a plain nohup'd llama-server process, so a container restart
# kills it and nothing else would bring it back — pi models listed under
# llama-local would then fail every request with "Connection error".
# `ensure` is idempotent (health check first), so this is a no-op on a plain
# bridge restart and never leaves two routers running.
LFM_SERVER="$SIBLINGS/cron/lfm-server.sh"
if [ -x "$LFM_SERVER" ]; then
  if "$LFM_SERVER" ensure; then
    log "llama.cpp router up on :8090"
  else
    log "WARNING: llama.cpp router failed to start (see /workspace/logs/lfm-router.log)"
  fi
else
  log "WARNING: $LFM_SERVER not found - local models unavailable"
fi

# Build once if compiled output is missing or stale.
NEEDS_BUILD=0
if [ ! -f "$ENTRYPOINT" ]; then
  NEEDS_BUILD=1
else
  # Any newer source file means stale output. Cheap, and the failure it prevents
  # is a bridge that silently runs the previous build.
  if [ -n "$(find src -name '*.ts' -newer "$ENTRYPOINT" -print -quit 2>/dev/null)" ]; then
    NEEDS_BUILD=1
  fi
fi
if [ "$NEEDS_BUILD" = "1" ]; then
  log "$ENTRYPOINT missing or stale — building..."
  # A tree deployed with `--no-build` was installed with `--omit=dev`, and `tsc` is a
  # devDependency, so there is no compiler here and retrying the build can only ever fail.
  # That is what 2026-12-07 looked like from the inside: `sh: 1: tsc: not found`, then
  # `ERROR: build failed`, every five minutes from 20:30 until somebody installed by hand at
  # 21:06. The install is the missing step, so perform it rather than reporting on it — and
  # if a compiler still cannot be had, say which deploy flag produced a tree like this.
  if [ ! -x node_modules/.bin/tsc ] && [ -f package-lock.json ]; then
    log "no compiler in this tree — installing the full dependency tree before building"
    npm ci --no-audit --no-fund >> "$LOG_FILE" 2>&1 || log "ERROR: npm ci failed (see $LOG_FILE)"
  fi
  if [ ! -x node_modules/.bin/tsc ]; then
    log "ERROR: no compiler (tsc) and none to install — this tree was deployed with --no-build;"
    log "       deploy it with a build: scripts/prepare-deploy-directory.sh <rev>"
  else
    npm run build >> "$LOG_FILE" 2>&1 || log "ERROR: build failed (see $LOG_FILE)"
  fi
  # Say it here, where the cause is known, instead of letting node fail on the path with
  # MODULE_NOT_FOUND — an error that names the symptom and not the deploy that made it.
  if [ ! -f "$ENTRYPOINT" ]; then
    log "ERROR: $ENTRYPOINT still missing after the build attempt; not starting"
    exit 1
  fi
fi

# Load the durable engine's own environment. Called at startup AND before every
# restart of the bridge.
#
# Note which edits this applies to: values in `.env.durable` are re-read per restart, but
# edits to *this script* are not — bash parses a file once, so a change here is inert until
# the container restarts and PID 1 re-parses it. Found the hard way: the key-removal fix
# below was written, committed and believed for an hour while the running supervisor kept
# executing the old copy, so a deleted key stayed in the environment.
#
# Sourcing this once, before the loop, meant an edit to `.env.durable` needed a
# *container* restart to take effect: the loop re-executes node, node inherits
# this shell's environment, and this shell had already exported the old values.
# Deploying BRIDGE_ARTIFACTS_PORT made that concrete — the file was correct,
# `.restart-bridge.sh` restarted node, and the new listener never started.
#
# Sourcing can add or change a variable but cannot remove one, so the keys the file
# defined *last* time are remembered in `.env.durable.keys` and any that are no longer
# in the file are unset before sourcing. Without that, deleting a line and restarting
# does nothing: the old value survives in this shell's environment and every child
# inherits it — which is precisely the operation a rollback needs (turn the painter
# off, delete the key, restart).
load_durable_env() {
  if [ "$ENGINE" != "durable" ]; then
    return 0
  fi
  local file="$PROJECT_DIR/.env.durable"
  if [ ! -f "$file" ]; then
    return 0
  fi
  log "loading .env.durable"
  # Beside the state, not in the tree. The tree is replaced wholesale on every deploy, so a
  # keys file written there was reset each time -- and its whole job is to remember what the
  # *previous* file defined so a deleted key can be unset. Reset, it forgets, and a key
  # somebody removed comes back from this shell's inherited environment on the next start,
  # which is exactly the operation the file exists to make work (turn a feature off by
  # deleting its line, restart).
  local keys="$DATA_DIR/.env.durable.keys"
  if [ -f "$keys" ]; then
    while read -r key; do
      [ -n "$key" ] || continue
      grep -q "^${key}=" "$file" || unset "$key"
    done < "$keys"
  fi
  set -a
  # shellcheck disable=SC1091
  . "$file"
  set +a
  grep -oE '^[A-Za-z_][A-Za-z0-9_]*=' "$file" | tr -d '=' > "$keys"
}

load_durable_env

# The talking-mode toolchain, if this machine recorded one.
#
# `docker/provision.sh` writes it because a build needs to know where emsdk and the emscripten
# cache live, and "the environment of the process that provisioned" does not outlive that
# process. Nothing read the file, so a build started from here — or by an agent, or by
# `presubmit.sh` — looked for `emcmake` at the app's documented fallback `/tmp/emsdk` and failed
# with `command not found` on a machine that had the toolchain somewhere else entirely.
#
# Sourced after `.env.durable` and not into it: it is not part of the bridge's own configuration,
# it is a fact about the machine, and it belongs to whatever builds the app rather than to the
# process that serves Chat.
TALK_TOOLCHAIN="$DATA_DIR/talk-toolchain.env"
if [ -f "$TALK_TOOLCHAIN" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$TALK_TOOLCHAIN"
  set +a
  log "talking-mode toolchain: TALK_EMSDK=${TALK_EMSDK:-unset}"
else
  log "talking-mode toolchain: no $TALK_TOOLCHAIN — a build will need TALK_EMSDK set by hand"
fi

# Refuse to start when the durable engine has no subscription: it would pull
# nothing and look healthy while answering no one.
if [ "$ENGINE" = "durable" ] && [ -z "${PUBSUB_SUBSCRIPTION:-}" ]; then
  log "ERROR: PUBSUB_SUBSCRIPTION is not set — the durable engine would pull nothing"
  exit 1
fi
if [ "$ENGINE" = "durable" ]; then
  # The tunnel token comes from the secret store and nowhere else:
  #
  #     /secret set CLOUDFLARE_TUNNEL_TOKEN            (value on a card)
  #     /secret set CLOUDFLARE_TUNNEL_TOKEN --file /etc/cloudflared/token
  #
  # No environment fallback on purpose. A token in `.env.durable` would be
  # exported by `load_durable_env` into the bridge and inherited by every `bash`
  # tool call the agent runs — the exact exposure the store exists to avoid. If
  # the secret is absent the tunnel simply does not start, which is a supported
  # state: the bridge is reachable other ways.
  #
  # Read through `secret-get`, which uses SecretStore, rather than re-parsing
  # secrets.json here: one format, one implementation, so migration and
  # file-backed secrets behave identically in the supervisor and the bridge.
  CLOUDFLARE_TUNNEL_TOKEN=""
  getter="$PROJECT_DIR/dist/scripts/secret-get.js"
  if [ -f "$getter" ] && command -v node >/dev/null 2>&1; then
    CLOUDFLARE_TUNNEL_TOKEN="$(BRIDGE_DB="${BRIDGE_DB:-$PROJECT_DIR/bridge.sqlite}" \
      node "$getter" CLOUDFLARE_TUNNEL_TOKEN 2>/dev/null)" || CLOUDFLARE_TUNNEL_TOKEN=""
  else
    log "cloudflared: $getter missing (run 'npm run build') — cannot read CLOUDFLARE_TUNNEL_TOKEN"
  fi
  if [ -n "$CLOUDFLARE_TUNNEL_TOKEN" ]; then
    log "cloudflared: CLOUDFLARE_TUNNEL_TOKEN found in the secret store"
  fi
  # Absence is reported by start_tunnel(), which is also what decides not to
  # start. Logging it here too made every start say it twice.
  log "engine=durable db=${BRIDGE_DB:-$PROJECT_DIR/bridge.sqlite} subscription=$PUBSUB_SUBSCRIPTION spaces=${ALLOWED_SPACES:-(all)}"
else
  log "engine=sdk subscription=${PUBSUB_SUBSCRIPTION:-(unset)}"
fi

# --- Cloudflare Tunnel (optional) ---
#
# Only for the durable engine, and only when a config and credentials exist. The
# tunnel is what makes the web UI reachable without a Tailscale client, so it is
# started here rather than by a separate unit: if the bridge dies, the public
# hostname must stop answering rather than 502.
CF_CONFIG="$PROJECT_DIR/cloudflared.yml"
CF_BIN="${CLOUDFLARED_BIN:-}"
start_tunnel() {
  if [ "$ENGINE" != "durable" ]; then return 0; fi
  if [ ! -f "$CF_CONFIG" ]; then
    log "cloudflared: no $CF_CONFIG — tunnel not started"
    return 0
  fi
  if [ -z "$CF_BIN" ]; then
    CF_BIN="$(command -v cloudflared 2>/dev/null || true)"
  fi
  if [ -z "$CF_BIN" ] || [ ! -x "$CF_BIN" ]; then
    log "cloudflared: binary not found (set CLOUDFLARED_BIN) — tunnel not started"
    return 0
  fi
  # Refuse to expose a bridge that is listening on every interface: the tunnel
  # is only a security boundary if it is the ONLY way in.
  if [ "${BRIDGE_BIND:-127.0.0.1}" != "127.0.0.1" ]; then
    log "cloudflared: WARNING BRIDGE_BIND=${BRIDGE_BIND} — the bridge is reachable WITHOUT the tunnel and its Access policy"
  fi
  # No token means no tunnel. That is a supported state, not a failure: the
  # bridge is reachable through Google Chat regardless, so a missing secret must
  # not stop the process or flood the log with respawns.
  if [ -z "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]; then
    log "cloudflared: no CLOUDFLARE_TUNNEL_TOKEN secret — tunnel not started (set it with /secret in Chat)"
    return 0
  fi

  # `--config` is passed even though the token supplies credentials: without it
  # cloudflared pulls ingress from the Cloudflare dashboard, which has no
  # `disableChunkedEncoding` — and without that the edge buffers the /web event
  # stream, so the page stays blank while the model replies.
  log "cloudflared: starting tunnel with CLOUDFLARE_TUNNEL_TOKEN + local ingress ($CF_CONFIG)"
  "$CF_BIN" tunnel --config "$CF_CONFIG" run --token "$CLOUDFLARE_TUNNEL_TOKEN" \
    >> "$DATA_DIR/cloudflared.log" 2>&1 &
  TUNNEL_PID=$!
}

log "pi-gchat-bridge starting (log: $LOG_FILE)"
start_tunnel

# Restart backoff for the bridge itself.
#
# A fixed 5s retry is right for a one-off restart and wrong for a crash loop: the
# bridge once restarted 1,138 times at 100% CPU, which buried the real error under
# identical log lines. The delay now doubles to a five-minute ceiling, and resets
# once a run has lasted long enough to count as healthy — so a single restart is
# still immediate.
BACKOFF_MIN=5
BACKOFF_MAX=300
HEALTHY_AFTER=60
backoff=$BACKOFF_MIN
while true; do
  # Re-create the log/state directory before anything in this pass writes to it, for
  # the same reason the cwd is re-anchored below: it may be *inside the tree that was
  # just swapped away*. `mkdir` at the top of this file runs once, at startup, so a
  # directory that disappears later stays gone.
  #
  # Missing it is not a small failure. The spawn below opens "$LOG_FILE" for append in
  # the child: when that redirect cannot be opened the child dies before node runs, so
  # the bridge never starts, `wait` returns at once, and the backoff climbs to its
  # five-minute ceiling. That is what took Chat and /web down on 2026-12-06 -- the
  # deploy stopped putting `data/` in the tree, the supervisor's DATA_DIR was inside the
  # tree, and every respawn after the swap failed at the redirection.
  mkdir -p "$DATA_DIR" 2>/dev/null || log "WARNING: cannot create $DATA_DIR — the spawn below will fail at the log redirection"
  # Re-read `.env.durable` every time the bridge is re-executed, so a bridge
  # restart applies an environment change without restarting the container.
  load_durable_env
  # Re-anchor the cwd and the entrypoint before every spawn.
  #
  # This process's cwd lives *inside* the directory `prepare-deploy-directory.sh` swaps: the container
  # entrypoint is `/workspace/pi-chat-bridge/start-bridge.sh`, a symlink into the deploy
  # tree, so `cd "$PROJECT_DIR"` above put us in the tree that gets moved aside and
  # `rm -rf`'d. A running process keeps the deleted inode as its cwd, and node resolves a
  # *relative* entrypoint through `process.cwd()`, which fails at bootstrap with
  # `ENOENT ... uv_cwd` before one line of the bridge runs. Every retry fails identically,
  # so a deploy that restarts the bridge takes the service down until the container is
  # restarted by hand -- which is what happened on 2026-11-30 04:57, after the directory
  # was swapped at 04:55. The path exists again the moment the new tree lands, so a `cd`
  # and an absolute entrypoint make the loop survive the swap. (Verified: node starts fine
  # with a deleted cwd as long as the script path is absolute.)
  cd "$PROJECT_DIR" 2>/dev/null || log "WARNING: cannot cd to $PROJECT_DIR — spawning from a stale cwd"
  started=$(date +%s)
  node "$PROJECT_DIR/$ENTRYPOINT" >> "$LOG_FILE" 2>&1 &
  NODE_PID=$!
  wait "$NODE_PID"
  code=$?
  ran=$(( $(date +%s) - started ))
  if [ "$ran" -ge "$HEALTHY_AFTER" ]; then
    backoff=$BACKOFF_MIN
  else
    backoff=$(( backoff * 2 ))
    [ "$backoff" -gt "$BACKOFF_MAX" ] && backoff=$BACKOFF_MAX
  fi
  # 75 = another process owns the bridge database (see src/durable/main.ts).
  # That is a refusal, not a crash: the owner is already serving Chat, so
  # retrying every 5s would bury any real error under identical log lines.
  # Wait far longer instead — long enough to notice, short enough to recover
  # on its own once the other process exits.
  if [ "$code" = "75" ]; then
    log "bridge refused to start: database owned by another process — retrying in 120s"
    sleep 120
    continue
  fi
  log "bridge exited (code $code) after ${ran}s — restarting in ${backoff}s"
  # The tunnel outlives a bridge restart on purpose (cloudflared reconnects and
  # the edge returns 502 for a few seconds, which is better than a DNS change).
  # But if cloudflared itself died, bring it back.
  if [ -n "$TUNNEL_PID" ] && ! kill -0 "$TUNNEL_PID" 2>/dev/null; then
    log "cloudflared exited — restarting"
    TUNNEL_PID=""
    start_tunnel
  fi
  sleep "$backoff"
done
