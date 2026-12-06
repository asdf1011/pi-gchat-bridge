/**
 * A second bridge: a CLI that reads a conversation and can speak into it.
 *
 * It is deliberately the smallest possible surface — no streaming, no tools, no model —
 * because its real job is to be evidence. If adding a surface to this architecture needs
 * server changes, the architecture is wrong, and finding that out here costs a day rather
 * than a week.
 *
 * What it demonstrates, in the order the design claims them:
 *
 *   - **the cursor is the client's.** It keeps its own position per conversation in a
 *     small file, so a CLI that has been closed for a week resumes where it left off —
 *     and a CLI with no file adopts at the head rather than replaying a conversation.
 *   - **reads are pull, and that is enough.** `GET /entries?since=N`. No subscription, no
 *     heartbeat: a tool a person runs is not a service that must be live.
 *   - **writing is a submission, not a message.** `POST /submissions` puts words into the
 *     conversation with an origin of `cli`, so every existing surface treats it like any
 *     other turn — Chat quotes it, the pane renders it, and nothing about the CLI is
 *     special-cased anywhere.
 *
 * Serving it: the server's own HTTP listener answers `/v1` (see `adapter/v1-routes.ts`).
 * This file is only the client, which is why it can be tested against a stub.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** One entry as the protocol reports it. */
export interface CliEntry {
  entryId: number;
  role: "user" | "assistant";
  text: string;
  at?: number;
  origin?: string;
}

export interface CliState {
  version: 1;
  /** Last entry this CLI has printed, per conversation. Its own position, not the server's. */
  conversations: Record<string, { cursor: number }>;
}

export interface CliDeps {
  /** e.g. `http://127.0.0.1:8081` */
  baseUrl: string;
  token?: string;
  statePath?: string;
  /** Where output goes; injected so tests can read it. */
  out?(line: string): void;
  fetch?(input: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<{
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
  }>;
}

export function defaultStatePath(): string {
  return process.env.BRIDGE_CLI_STATE ?? path.join(os.homedir(), ".pi", "bridge-cli.json");
}

/** Load the CLI's positions. A missing or broken file is an empty one — never a crash. */
export async function loadState(file: string): Promise<CliState> {
  try {
    const parsed = JSON.parse(await fsp.readFile(file, "utf8")) as Partial<CliState>;
    if (parsed?.version === 1 && typeof parsed.conversations === "object" && parsed.conversations !== null) {
      return { version: 1, conversations: parsed.conversations as CliState["conversations"] };
    }
  } catch {
    // First run, or a file somebody edited by hand. Both mean "no position".
  }
  return { version: 1, conversations: {} };
}

export async function saveState(file: string, state: CliState): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(temporary, `${JSON.stringify(state, null, 1)}\n`, "utf8");
  await fsp.rename(temporary, file);
}

async function call(deps: CliDeps, pathname: string, init?: { method?: string; body?: unknown }): Promise<unknown> {
  const fetchImpl = deps.fetch ?? ((input, options) => fetch(input, options as RequestInit));
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (deps.token) headers.Authorization = `Bearer ${deps.token}`;
  const response = await fetchImpl(`${deps.baseUrl.replace(/\/$/, "")}${pathname}`, {
    method: init?.method ?? "GET",
    headers,
    ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const body = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }));
  if (!response.ok) {
    const message = (body as { error?: unknown }).error;
    throw new Error(typeof message === "string" ? message : `HTTP ${response.status}`);
  }
  return body;
}

/**
 * `review`: ask a conversation to review a change, and wait for it to answer.
 *
 * Two facts, and both are the point of doing this from a script rather than a conversation:
 *
 *   - **the address is derived**, so asking twice about the same change is asking the same
 *     conversation. A re-review after an amend lands where the earlier comments are, which
 *     is what lets it look before it repeats a finding.
 *   - **waiting is a cursor, not a callback.** The position is kept in a file that outlives
 *     this process (see `statePath`), so an interrupted review resumes from where it got to
 *     instead of replaying the whole thing or sleeping through the answer.
 *
 * Exit codes: 0 the reviewer answered, 1 it did not (or the answer was empty), 2 could not
 * run at all. The gate reads the code, not the output.
 */
export async function review(
  deps: CliDeps,
  options: {
    address: string;
    briefFile: string;
    model?: { provider: string; modelId: string };
    /**
     * Where to keep the cursor. The deployment's data directory, not `~/.pi`: that is the
     * container's writable layer, and a recreate takes it.
     */
    statePath?: string;
    /** Longest wait for an answer, in milliseconds. */
    deadlineMs?: number;
    intervalMs?: number;
  },
): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const brief = fs.readFileSync(options.briefFile, "utf8").trim();
  if (brief === "") {
    out("the brief is empty");
    return 2;
  }
  const conversationId = await ensureConversation(deps, {
    address: options.address,
    ...(options.model === undefined ? {} : { model: options.model }),
  });

  const statePath = options.statePath ?? defaultStatePath();
  const state = await loadState(statePath);
  const key = String(conversationId);
  // A conversation seen for the first time is adopted at the head: we want the answer to
  // *this* brief, not a replay of a review that already happened.
  if (state.conversations[key] === undefined) {
    const head = (await call(deps, `/v1/conversations/${conversationId}/entries?since=0&limit=1`)) as {
      newest?: number;
    };
    state.conversations[key] = { cursor: head.newest ?? 0 };
    await saveState(statePath, state);
  }

  const before = state.conversations[key]!.cursor;
  // Stable per (conversation, brief): a retry of the same ask is the same submission, so a
  // crash between submitting and seeing the answer does not ask twice.
  const requestId = `review:${conversationId}:${createHash("sha256").update(brief).digest("hex").slice(0, 12)}`;
  const asked = (await call(deps, `/v1/conversations/${conversationId}/submissions`, {
    method: "POST",
    body: { text: brief, origin: "cli", requestId },
  })) as { submissionId?: number };
  out(`asked ${options.address} to review (conversation ${conversationId})`);

  // Watch the *submission*, not the transcript.
  //
  // A submission is admitted when it is accepted and placed when a run picks it up, and polling
  // the entry log cannot tell either of those from "nothing happened" — which is exactly how the
  // first version of this waited twenty minutes on thirteen conversations that had never started
  // a turn. `GET /v1/submissions/{id}` answers both, and its `wait` holds the request open
  // server-side so the client is not the thing doing the polling.
  // A deadline of zero (or one already passed) means "submit and go": the caller wants the ask
  // made, not the answer followed. Without this the loop below is entered once and then sits on
  // `wait=10` against the server, which is the opposite of what was asked for.
  const waitMs = options.deadlineMs ?? 30 * 60_000;
  if (waitMs <= 0) {
    out("asked; not waiting for the answer");
    return 0;
  }
  const deadline = Date.now() + waitMs;
  const interval = options.intervalMs ?? 2_000;
  const submissionId = asked.submissionId;
  let last: { status?: string; text?: string; reason?: string } = {};
  while (Date.now() < deadline) {
    if (submissionId !== undefined) {
      last = (await call(deps, `/v1/submissions/${submissionId}?wait=10`)) as typeof last;
      if (last.status === "done") {
        await advancePastConversation(deps, statePath, conversationId, before);
        out((last.text ?? "").trim());
        return 0;
      }
      if (last.status === "unanswered") {
        out(`the review ended without answering${last.reason === undefined ? "" : `: ${last.reason}`}`);
        return 1;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  out(
    "the review did not answer before the deadline" +
      (last.status === "queued" ? " (the submission was never placed — nothing ran it)" : ""),
  );
  return 1;
}

/**
 * Move this CLI's cursor to the end of a conversation it just watched.
 *
 * So the next `tail` or `watch` starts where the review finished rather than replaying it.
 */
async function advancePastConversation(
  deps: CliDeps,
  statePath: string,
  conversationId: number,
  since: number,
): Promise<void> {
  const state = await loadState(statePath);
  const body = (await call(deps, `/v1/conversations/${conversationId}/entries?since=${since}&limit=50`)) as {
    entries?: CliEntry[];
  };
  for (const entry of body.entries ?? []) {
    state.conversations[String(conversationId)] = { cursor: entry.entryId };
  }
  await saveState(statePath, state);
}

/**
 * Create or reuse a conversation at a given address.
 *
 * `POST /v1/conversations` is idempotent by address (201 created, 200 existed), which is
 * exactly what a re-entrant caller needs: asking for the same address twice is asking for
 * the same conversation, so a review that was interrupted resumes rather than starting a
 * second one.
 */
export async function ensureConversation(
  deps: CliDeps,
  options: { address: string; model?: { provider: string; modelId: string } },
): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const body = (await call(deps, "/v1/conversations", {
    method: "POST",
    body: {
      address: options.address,
      ...(options.model === undefined ? {} : { agent: { model: options.model } }),
    },
  })) as { conversationId?: number; created?: boolean; error?: string };
  if (body.conversationId === undefined) {
    throw new Error(body.error ?? "the bridge did not name a conversation");
  }
  out(
    `${body.created === true ? "created" : "reused"} conversation ${body.conversationId} at ${options.address}`,
  );
  return body.conversationId;
}

/** `list`: what conversations this bridge can see, and where its own position is. */
export async function list(deps: CliDeps, state?: CliState): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const body = (await call(deps, "/v1/conversations")) as {
    items?: { conversationId: number; address: string; name?: string; lastActivityAt?: number }[];
  };
  const positions = state ?? (await loadState(deps.statePath ?? defaultStatePath()));
  const items = body.items ?? [];
  for (const item of items) {
    const since = positions.conversations[String(item.conversationId)]?.cursor ?? 0;
    out(
      `${String(item.conversationId).padStart(6)}  ${item.address}` +
        `${item.name === undefined ? "" : `  "${item.name}"`}` +
        `  at ${since === 0 ? "head-on-first-read" : `entry ${since}`}`,
    );
  }
  return items.length;
}

/**
 * `tail`: print entries after this CLI's position and advance it.
 *
 * One pass, or `follow` to keep asking. Polling is honest here: a person watching a
 * terminal is not a service that must be notified, and the design's rule against polling
 * is about a *delivering* bridge that should learn from its transport instead.
 */
export async function tail(
  deps: CliDeps,
  options: { conversationId: number; follow?: boolean; intervalMs?: number; once?: boolean },
): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const file = deps.statePath ?? defaultStatePath();
  const state = await loadState(file);
  const key = String(options.conversationId);

  if (state.conversations[key] === undefined) {
    // Adopt at the head, like every other bridge: a first read prints what happens next
    // rather than a captured conversation.
    const head = (await call(
      deps,
      `/v1/conversations/${options.conversationId}/entries?since=0&limit=1`,
    )) as { newest?: number; entries?: CliEntry[] };
    const newest = head.newest ?? 0;
    state.conversations[key] = { cursor: newest };
    await saveState(file, state);
    out(
      `# adopted at entry ${newest} — this CLI prints what happens from now on ` +
        `(state in ${file})`,
    );
  }

  let printed = 0;
  const pass = async (): Promise<boolean> => {
    const since = state.conversations[key]?.cursor ?? 0;
    const body = (await call(
      deps,
      `/v1/conversations/${options.conversationId}/entries?since=${since}&limit=50`,
    )) as { entries?: CliEntry[] };
    const entries = body.entries ?? [];
    for (const entry of entries) {
      const who = entry.origin === undefined ? entry.role : `${entry.role}:${entry.origin}`;
      out(`[${entry.entryId}] ${who}: ${entry.text.replace(/\s+/g, " ").slice(0, 200)}`);
      state.conversations[key] = { cursor: entry.entryId };
      printed += 1;
    }
    if (entries.length > 0) await saveState(file, state);
    return entries.length > 0;
  };

  await pass();
  if (!options.follow) return printed;

  // Deliberately simple: a fixed interval, no heartbeat, no reconnection ladder. A CLI is
  // run by a person, and Ctrl-C is the supervision.
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 5_000));
    await pass();
  }
}

/** `say`: put words into the conversation. The origin makes it a first-class message. */
export async function say(
  deps: CliDeps,
  conversationId: number,
  text: string,
  /** Stable per attempt, so a retried `say` is the same submission rather than a second message. */
  requestId: string = randomUUID(),
): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const body = (await call(deps, `/v1/conversations/${conversationId}/submissions`, {
    method: "POST",
    body: { text, origin: "cli", requestId },
  })) as { submissionId?: number };
  out(`submitted ${body.submissionId ?? "?"} to conversation ${conversationId} (origin cli)`);
  return body.submissionId ?? 0;
}

/**
 * `send-message`: put words into another conversation, without interrupting it.
 *
 * The difference from `say` is `whenBusy: "followUp"`. A steer goes at the next steering
 * boundary and is subject to the watchdog that aborts a slow tool; a follow-up is placed at the
 * turn's *final* boundary and never touches a running tool. That is the right shape for one
 * agent telling another something: it is information to read when the current work is done, not
 * an instruction to drop it.
 *
 * This is how a sub-agent is steered, how a reviewer is told its findings have been answered,
 * and how a parent is told a review has landed. One primitive, both directions.
 */
export async function sendMessage(
  deps: CliDeps,
  conversationId: number,
  text: string,
  options: { whenBusy?: "followUp" | "steer" | "reject"; requestId?: string } = {},
): Promise<{ submissionId: number } | { error: string }> {
  const out = deps.out ?? ((line: string) => console.log(line));
  // `call` throws on a non-2xx; a caller that is told "no such conversation" should get that
  // as a value it can act on, not as an exception it has to remember to catch.
  const body = (await call(deps, `/v1/conversations/${conversationId}/submissions`, {
    method: "POST",
    body: {
      text,
      origin: "cli",
      whenBusy: options.whenBusy ?? "followUp",
      ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
    },
  }).catch((error: unknown) => ({ error: (error as Error).message }))) as {
    submissionId?: number;
    error?: string;
  };
  if (body.submissionId === undefined) return { error: body.error ?? "the bridge did not accept it" };
  out(
    `sent to conversation ${conversationId} (${options.whenBusy ?? "followUp"}), submission ${body.submissionId}`,
  );
  return { submissionId: body.submissionId };
}

/**
 * `watch`: follow a conversation by long-polling the log.
 *
 * The reference client, and the smallest: ask with the cursor, print what comes back, remember the
 * new cursor, ask again. There is no connection to hold and nothing to reconnect, which is the point
 * of the poll — a terminal that was closed for an hour resumes exactly where it stopped.
 *
 * `observe=1` adds the turn being written, printed on one rewritable line: a terminal has no bubbles,
 * and progress is not content.
 */
export async function watch(
  deps: CliDeps,
  options: { conversationId: number; signal?: AbortSignal; waitSeconds?: number },
): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const file = deps.statePath ?? defaultStatePath();
  const state = await loadState(file);
  const key = String(options.conversationId);

  // No position yet: adopt at the head, like every other bridge — a captured conversation is not
  // replayed at a person's terminal.
  if (state.conversations[key] === undefined) {
    const head = (await call(
      deps,
      `/v1/conversations/${options.conversationId}/entries?since=0&limit=1`,
    )) as { newest?: number };
    const newest = head.newest ?? 0;
    state.conversations[key] = { cursor: newest };
    await saveState(file, state);
    out(`# adopted at entry ${newest} — watching from now on (state in ${file})`);
  }

  let live = "";
  let printed = 0;
  let backoff = 1_000;
  while (!options.signal?.aborted) {
    let body: {
      cursor?: number;
      entries?: { entryId: number; role: string; text?: string; origin?: string }[];
      waitedMs?: number;
      busy?: boolean;
      view?: { liveText?: string } | null;
    };
    try {
      body = (await call(
        deps,
        `/v1/poll?since=${state.conversations[key]?.cursor ?? 0}&conversation=${options.conversationId}` +
          `&observe=1&wait=${options.waitSeconds ?? 25}&batch=250`,
      )) as typeof body;
      backoff = 1_000;
    } catch (error) {
      if (options.signal?.aborted) return printed;
      out(`# poll failed (${(error as Error).message}) — retrying in ${backoff}ms`);
      await new Promise((resolve) => setTimeout(resolve, backoff));
      backoff = Math.min(30_000, backoff * 2);
      continue;
    }

    for (const entry of body.entries ?? []) {
      if (live !== "") out(""); // close the progress line before content
      live = "";
      const who = entry.origin === undefined ? entry.role : `${entry.role}:${entry.origin}`;
      out(`[${entry.entryId}] ${who}: ${String(entry.text ?? "").replace(/\s+/g, " ").slice(0, 200)}`);
      state.conversations[key] = { cursor: entry.entryId };
      await saveState(file, state);
      printed += 1;
    }

    // A cache that answers "nothing new" instantly is a cache to distrust: the ask was to wait.
    if ((body.entries ?? []).length === 0 && body.waitedMs !== undefined && body.waitedMs < (options.waitSeconds ?? 25) * 200) {
      out("# response arrived far sooner than the wait — treating it as cached and retrying");
      continue;
    }

    const text = body.view?.liveText ?? "";
    if (text !== live) {
      live = text;
      if (live !== "") out(`\r… ${live.replace(/\s+/g, " ").slice(-80)}`);
    }
  }
  return printed;
}

const USAGE = [
  "usage: bridge-cli <command> [options]",
  "",
  "  list                       conversations this bridge can see, with its own position",
  "  tail   --conversation <id> [--follow]     print new entries, then remember where it got to",
  "  watch  --conversation <id>                follow the conversation by long poll, with live text",
  "  say    --conversation <id> <words…>       submit a message as the cli surface",
  "  send-message --conversation <id> [--now] <words…>",
  "                                            message another conversation; waits by default",
  "  ensure --address <a> [--model <p/i>]      create or reuse the conversation at that address",
  "  review --address <a> --brief <file> [--model <p/i>] [--wait <seconds>]",
  "                                            ask for a review of a change and wait for the answer",
  "",
  "env: BRIDGE_URL (default http://127.0.0.1:8081), BRIDGE_WEB_TOKEN,",
  "     BRIDGE_CLI_STATE (default ~/.pi/bridge-cli.json)",
].join("\n");

/** The command line, in one function so a test can drive it as a person would. */
export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const [command, ...rest] = argv;
  const conversationAt = rest.indexOf("--conversation");
  const conversationId = conversationAt === -1 ? undefined : Number(rest[conversationAt + 1]);
  // Every flag here takes a value, and none of them are words to submit: `say` joins the
  // positionals, so a flag left in would put its own name in the message.
  const VALUE_FLAGS = ["--conversation", "--address", "--brief", "--model", "--wait"];
  const flagValues = new Set<number>();
  for (const flag of VALUE_FLAGS) {
    const at = rest.indexOf(flag);
    if (at !== -1) flagValues.add(at + 1);
  }
  // Value-less flags are not words either: `send-message ... --now` must not send "--now".
  const BARE_FLAGS = ["--follow", "--now"];
  const positional = rest.filter(
    (value, index) => !VALUE_FLAGS.includes(value) && !flagValues.has(index) && !BARE_FLAGS.includes(value),
  );
  const follow = rest.includes("--follow");
  const modelAt = rest.indexOf("--model");
  const modelRef = modelAt === -1 ? undefined : (rest[modelAt + 1] ?? "").trim();
  // "provider/model" — the model ids here can contain slashes, so the FIRST one splits.
  const slash = modelRef === undefined ? -1 : modelRef.indexOf("/");
  const model =
    modelRef === undefined || slash <= 0
      ? undefined
      : { provider: modelRef.slice(0, slash), modelId: modelRef.slice(slash + 1) };

  switch (command) {
    case "list":
      // `list` returns how many it printed; the exit code is whether it worked.
      await list(deps);
      return 0;
    case "tail": {
      if (conversationId === undefined || !Number.isFinite(conversationId)) {
        out("tail needs --conversation <id>");
        return 2;
      }
      await tail(deps, { conversationId, follow });
      return 0;
    }
    case "watch": {
      if (conversationId === undefined || !Number.isFinite(conversationId)) {
        out("watch needs --conversation <id>");
        return 2;
      }
      await watch(deps, { conversationId });
      return 0;
    }
    case "send-message": {
      if (conversationId === undefined || !Number.isFinite(conversationId)) {
        out("send-message needs --conversation <id>");
        return 2;
      }
      const text = positional.join(" ").trim();
      if (text === "") {
        out("send-message needs words");
        return 2;
      }
      const result = await sendMessage(deps, conversationId, text, {
        // `--now` is the interrupt, and it is opt-in: a notification that steals a turn from
        // the middle of a tool is the thing this command exists not to do.
        ...(rest.includes("--now") ? { whenBusy: "steer" as const } : {}),
      });
      if ("error" in result) {
        out(`send-message: ${result.error}`);
        return 1;
      }
      return 0;
    }
    case "ensure": {
      const addressAt = rest.indexOf("--address");
      const address = addressAt === -1 ? "" : (rest[addressAt + 1] ?? "").trim();
      if (address === "") {
        out("ensure needs --address <address>");
        return 2;
      }
      await ensureConversation(deps, {
        address,
        ...(model === undefined ? {} : { model }),
      });
      return 0;
    }
    case "review": {
      const addressAt = rest.indexOf("--address");
      const address = addressAt === -1 ? "" : (rest[addressAt + 1] ?? "").trim();
      const briefAt = rest.indexOf("--brief");
      const briefFile = briefAt === -1 ? "" : (rest[briefAt + 1] ?? "").trim();
      if (address === "" || briefFile === "") {
        out("review needs --address <address> and --brief <file>");
        return 2;
      }
      // `--wait` is the deadline in seconds, and it is what makes a fire-and-forget ask possible:
      // `--wait 0` submits and returns without watching the turn. Without this the flag was fed in
      // by `request-review.sh --no-wait` and silently ignored, so every "ask, don't follow" call
      // sat for the thirty-minute default instead — which is how a gate asking for seven reviews
      // ran for hours and looked like a broken counter.
      const waitAt = rest.indexOf("--wait");
      const waitSeconds = waitAt === -1 ? undefined : Number(rest[waitAt + 1] ?? "");
      if (waitSeconds !== undefined && !Number.isFinite(waitSeconds)) {
        out("--wait needs a number of seconds");
        return 2;
      }
      return await review(deps, {
        address,
        briefFile,
        ...(model === undefined ? {} : { model }),
        ...(waitSeconds === undefined ? {} : { deadlineMs: Math.max(0, waitSeconds) * 1000 }),
      });
    }
    case "say": {
      if (conversationId === undefined || !Number.isFinite(conversationId)) {
        out("say needs --conversation <id>");
        return 2;
      }
      const text = positional.join(" ").trim();
      if (text === "") {
        out("say needs words");
        return 2;
      }
      await say(deps, conversationId, text);
      return 0;
    }
    default:
      out(USAGE);
      return command === undefined || command === "--help" ? 0 : 2;
  }
}

// Entry point when run directly (`tsx src/scripts/bridge-cli.ts …`).
if (process.argv[1] && /bridge-cli\.(ts|js)$/.test(process.argv[1]) && fs.existsSync(process.argv[1])) {
  const baseUrl = process.env.BRIDGE_URL ?? "http://127.0.0.1:8081";
  const token = process.env.BRIDGE_WEB_TOKEN ?? "";
  void runCli(process.argv.slice(2), { baseUrl, ...(token ? { token } : {}) }).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(`bridge-cli: ${(error as Error).message}`);
      process.exit(1);
    },
  );
}
