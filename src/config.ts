import "dotenv/config";
import fs from "node:fs";
import path from "node:path";

import { isInsideRoot } from "./durable/artifacts.js";

export interface Config {
  /** Path to the service account JSON key (the Chat app's bot identity). */
  serviceAccountPath: string;
  pubsubSubscription: string;
  /** HTTP health endpoint port (0 disables). */
  healthPort: number;
  /**
   * Address the HTTP server binds to. Loopback by default: behind a tunnel or
   * reverse proxy, nothing else should be able to reach the bridge directly,
   * because the Access headers it trusts can otherwise be forged by anyone who
   * can open a socket to it.
   */
  bindAddress: string;
  /**
   * Where Cloudflare Access (or any identity-aware proxy) connects from.
   * The identity header is honoured only for requests whose socket peer is this
   * address; empty means never trust it.
   */
  trustedProxy: string;
  /** Working directory pi sessions operate in. */
  cwd: string;
  /**
   * Root of the per-conversation artifact directories, or empty to disable them.
   *
   * Each conversation gets `<artifactsDir>/conversation/<id>/`, which is a jj
   * repository, so scratch scripts written there can be annotated and commented
   * on per revision. Empty means "do not track artifacts in version control" and
   * leaves the mtime walk as the only witness.
   */
  artifactsDir: string;
  /**
   * Directories inside the agent's working directory that churn without a conversation
   * writing anything: the bridge's own data, the deploy tree it runs from, the database.
   *
   * Subtracted from the artifact roots and skipped by the end-of-turn walk. Without this a
   * deploy rewrites a few hundred files and they become the next turn's artifacts — which is
   * how one conversation's drawer filled with 169 files nobody wrote, pushing its own
   * screenshots off the end of a capped list.
   *
   * Derived here rather than configured, because the answer follows from the layout the
   * bridge already knows: the database's directory, the tree this process runs from, and
   * the artifact directory itself.
   */
  artifactSkipRoots: string[];
  /**
   * Where the talking-mode app lives, or empty when it has not been built.
   *
   * One directory for the whole deployment: `webtalk.git` builds it, and every conversation
   * frames the same files. Serving it from here rather than from a conversation's artifacts is
   * what makes the app's version a property of the build instead of of whichever conversation
   * last wrote one.
   */
  talkDir: string;
  /**
   * Extra skill directories, read in addition to pi's own (`~/.pi/agent/skills`).
   *
   * `<repo>/published/<name>` by default -- the read-only view `bin/publish-code.sh` writes from
   * a landed revision. Skills are developed in a clone under `/workspace/artifacts/conversation`
   * and reach this tree only by being published, so a half-finished edit cannot become what
   * every other conversation is reading. The container's own config directory is worse still: it
   * is the writable layer, so a skill written there is lost on a recreate.
   */
  skillsDirs: string[];
  stateFile: string;
  /** Steer: how long to wait for an in-flight tool call before aborting to redirect (ms). */
  steerWaitMs: number;
  /** Restrict responding to these spaces (resource name or ID). Empty = all. */
  allowedSpaces: string[];
  /** Restrict which users can trigger pi (resource name or ID). Empty = all. */
  allowedUsers: string[];
  /**
   * Restrict who may use `/secret` (resource name or ID). Empty = inherit
   * `allowedUsers`.
   *
   * Separate from `allowedUsers` because the two risks differ: triggering pi
   * spends tokens and can run tools; listing secrets reveals which names exist
   * and the last few characters of each. Someone may reasonably be allowed to
   * chat without being allowed to see the secret inventory.
   */
  secretUsers: string[];
  /** Optional shared secret required on POST /notify (Authorization: Bearer …). Empty = no auth. */
  notifyToken: string;
  /** Bearer token for web writes. Empty means no check (tailnet-only deployment). */
  webToken: string;
  /** Origin of the chat UI, allowed to frame artifact documents. */
  webOrigin: string;
  /** Re-title the /model "Model switched" card with a local-model topic (gchat display only). */
  topicSummary: boolean;
  /** OpenAI-compatible base URL of the LOCAL model used for titles (e.g. llama.cpp). */
  topicSummaryBaseUrl: string;
  /** Model id to request from that server. */
  topicSummaryModel: string;
  /** Give up on a title after this long — CPU inference is slow and shared. */
  topicSummaryTimeoutMs: number;
  /** Bearer token for a hosted titler; empty for the local llama.cpp one. */
  topicSummaryApiKey: string;
  /**
   * Streaming placeholder: post a fresh final message and delete the placeholder
   * (true, the historical behaviour — costs a "Message deleted" stub but the
   * final create is the notification), or keep the patched placeholder as the
   * answer (false — no stub, renders Markdown live).
   */
  replaceOnFinish: boolean;
  /**
   * Where the bridge's own cursor lives. Empty means "beside the database".
   *
   * The bridge's only durable state: "how much of this have I seen" is a fact about one surface,
   * and a conversation outlives any surface. The server has no memory of its readers, so it
   * cannot store this for us.
   */
  ledgerPath: string;
  /** How often the sweep runs where there is no push path — in-process mode's mechanism. */
  ledgerIntervalMs: number;
  /**
   * How the painter watches a running turn: `in-process` or `poll`.
   *
   * `in-process` attaches through the seam (one function call). `stream` subscribes to this
   * process's own `GET /v1/view` over HTTP — the same bytes a separate bridge would read.
   * The switch exists to rehearse the extraction: same painter, same port, socket instead
   * of function call, so the split becomes a change of configuration rather than a rewrite.
   */
  viewMode: "in-process" | "poll";
  /** The base URL the poll mode talks to. Derived from the listen port by default. */
  selfUrl: string;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var ${name}. Copy .env.example to .env and fill it in.`);
  }
  return value;
}

/** Parse a comma-separated env var into a trimmed, non-empty list. */
function listEnv(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Directories under the agent's working directory that a conversation never writes.
 *
 * The walk that finds a turn's artifacts covers `PI_CWD`, which in this deployment also holds
 * the bridge's own life: the deploy tree it runs from, the source checkout it was built from,
 * its mirror, its database and logs, and the per-conversation artifact directories. A deploy
 * rewrites a few hundred files there at once, and they used to be recorded as an artifact of
 * whichever conversation finished a turn next — 169 of one conversation's 200 entries.
 *
 * Recognised by shape rather than by name, because names are a deployment's choice: a
 * directory is the bridge's own if it carries a checkout marker, if it is where this process
 * runs from, if it labels itself with a deploy revision, or if it holds the database. Only
 * children of `cwd` are kept — a bridge whose data lives elsewhere has nothing to subtract,
 * and subtracting `cwd` itself would hide every file a conversation does write.
 */
function artifactSkipRootsFor(cwd: string, artifactsDir = ""): string[] {
  const inside = (entry: string): boolean => isInsideRoot(path.resolve(cwd), path.resolve(entry));
  const candidates = [
    path.dirname(path.resolve(process.env.BRIDGE_DB ?? path.join(cwd, "bridge.sqlite"))),
    artifactsDir,
    // The tree this process runs from: the ordinary case is `node dist/durable/main.js` with
    // its cwd set there, which is what the supervisor does. `BRIDGE_PROJECT_DIR` is set by the
    // supervisor and by `npm run deploy`; `process.cwd()` is the fallback for a source
    // checkout, and cannot match a loose working directory because it has no `dist/`.
    path.resolve(process.env.BRIDGE_PROJECT_DIR ?? process.cwd()),
  ];

  // What is directly under `cwd`: checkouts (and the `X.git` mirror beside each of them),
  // directories that identify as a deploy tree, and the parent of whatever we run from — a
  // deploy directory sits inside the directory holding `data/`, `cron/` and the last release.
  let names: string[] = [];
  try {
    names = fs.readdirSync(cwd);
  } catch {
    names = [];
  }
  for (const name of names) {
    const full = path.join(cwd, name);
    if (!inside(full)) continue;
    if (isBridgeOwned(full)) candidates.push(full);
    if (isBridgeOwned(`${full}.git`)) candidates.push(`${full}.git`);
  }
  for (const start of [process.env.BRIDGE_PROJECT_DIR, process.cwd()]) {
    if (!start) continue;
    const tree = path.resolve(start);
    const parent = path.dirname(tree);
    if (inside(parent)) candidates.push(parent);
  }

  return [...new Set(candidates.map((entry) => path.resolve(entry)).filter(inside))];
}

/**
 * Whether a directory is the bridge's own code or state rather than a conversation's work.
 *
 * Four markers, each true of a deployment layout and none true of a scratch directory a turn
 * wrote: a checkout (`.jj`/`.git`), a built tree (`dist/durable/main.js`), a deployed tree
 * (`.deployed-rev`), a mirror (`objects/` beside `refs/`). `pi-chat-bridge`, the symlink the
 * container starts, resolves to the deploy tree and is caught as that tree.
 */
function isBridgeOwned(dir: string): boolean {
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
  } catch {
    return false;
  }
  return (
    fs.existsSync(path.join(dir, ".jj"))
    || fs.existsSync(path.join(dir, ".git"))
    || fs.existsSync(path.join(dir, ".deployed-rev"))
    || fs.existsSync(path.join(dir, "dist", "durable", "main.js"))
    || (fs.existsSync(path.join(dir, "objects")) && fs.existsSync(path.join(dir, "refs")))
  );
}

export function loadConfig(): Config {
  const serviceAccountPath = required("GOOGLE_SERVICE_ACCOUNT_JSON");
  if (!fs.existsSync(serviceAccountPath)) {
    throw new Error(`Service account file not found: ${serviceAccountPath}`);
  }

  const cwd = process.env.PI_CWD ?? process.cwd();
  if (!fs.existsSync(cwd)) {
    throw new Error(`PI_CWD does not exist: ${cwd}`);
  }


  const stateFile = path.resolve(process.env.BRIDGE_STATE_FILE ?? "./state.json");

  // Empty by default: enabling this creates a repository per conversation, which
  // is a deployment's choice to make, not something a fresh checkout should do
  // behind the operator's back.
  const artifactsDir = (process.env.BRIDGE_ARTIFACTS_DIR ?? "").trim();

  // Where the talking-mode app is served from. Empty by default: a checkout that has never
  // built it should say "no speech app" rather than serve a frame that fails to load.
  //
  // A build output, not a conversation's artifact: `webtalk.git` builds it (`./build.sh`), and
  // it is the same app for every conversation. The scan of conversation artifacts that used to
  // find one is gone -- it made the app that talks a property of whichever conversation happened
  // to have written it, at whatever version, with `ready` and `listen` agreeing only by luck.
  const talkDir = (process.env.BRIDGE_TALK_DIR ?? "").trim();

  // Where else to look for skills. `BRIDGE_SKILLS_DIR` takes a colon-separated list, so a
  // deployment can add a directory without a code change; unset means the default below.
  // The list is passed through as given: the loader drops a directory that is not there.
  //
  // `/workspace/readonly/` is the published view, not a checkout. A default that pointed at a
  // working copy is what let an agent's in-progress edit reach every other conversation.
  const skillsDirs = (process.env.BRIDGE_SKILLS_DIR ?? "/workspace/readonly/skills/head")
    .split(":")
    .map((dir) => dir.trim())
    .filter((dir) => dir !== "")
    .map((dir) => path.resolve(dir));

  return {
    serviceAccountPath,
    pubsubSubscription: process.env.PUBSUB_SUBSCRIPTION ?? "",
    healthPort: Number(process.env.PORT ?? 8080),
    bindAddress: process.env.BRIDGE_BIND ?? "127.0.0.1",
    trustedProxy: process.env.BRIDGE_TRUSTED_PROXY ?? "",
    cwd,
    artifactsDir: artifactsDir === "" ? "" : path.resolve(artifactsDir),
    artifactSkipRoots: artifactSkipRootsFor(cwd, artifactsDir === "" ? "" : path.resolve(artifactsDir)),
    talkDir: talkDir === "" ? "" : path.resolve(talkDir),
    skillsDirs,
    stateFile,
    steerWaitMs: Number(process.env.BRIDGE_STEER_WAIT_MS ?? 10_000),
    allowedSpaces: listEnv("ALLOWED_SPACES"),
    allowedUsers: listEnv("ALLOWED_USERS"),
    secretUsers: listEnv("SECRET_USERS"),
    notifyToken: process.env.BRIDGE_NOTIFY_TOKEN ?? "",
    webToken: process.env.BRIDGE_WEB_TOKEN ?? "",
    // Derived from the artifact base's sibling by default is impossible to guess,
    // so it is explicit; unset means "same origin only".
    webOrigin: process.env.BRIDGE_WEB_ORIGIN ?? "",
    topicSummary: (process.env.BRIDGE_TOPIC_SUMMARY ?? "1") !== "0",
    // The TITLER's own server, not the conversation router. Sharing one meant
    // every title evicted a conversation's KV prefix, which on a 2-slot server
    // is the whole cache. Default port 8091 is lfm-server.sh's titler instance.
    topicSummaryBaseUrl: process.env.BRIDGE_TOPIC_SUMMARY_BASE_URL ?? "http://127.0.0.1:8091/v1",
    topicSummaryApiKey: process.env.BRIDGE_TOPIC_SUMMARY_API_KEY ?? "",
    topicSummaryModel: process.env.BRIDGE_TOPIC_SUMMARY_MODEL ?? "lfm3-vl-2b-q8",
    // 15 min: CPU inference is slow, and the titler shares this machine with whatever conversations
    // are running. The job is detached, so waiting costs nothing.
    topicSummaryTimeoutMs: Number(process.env.BRIDGE_TOPIC_SUMMARY_TIMEOUT_MS ?? 15 * 60 * 1000),
    replaceOnFinish: (process.env.BRIDGE_REPLACE_ON_FINISH ?? "1") !== "0",
    ledgerPath: (process.env.BRIDGE_LEDGER_PATH ?? "").trim(),
    ledgerIntervalMs: Number(process.env.BRIDGE_LEDGER_INTERVAL_MS ?? 60_000),
    viewMode: (process.env.BRIDGE_VIEW ?? "").trim().toLowerCase() === "poll" ? "poll" : "in-process",
    selfUrl: (process.env.BRIDGE_SELF_URL ?? "").trim(),
  };
}
