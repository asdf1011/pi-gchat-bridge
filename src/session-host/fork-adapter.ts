/**
 * Forking an adapter: supervise it, follow its log, and accept its link.
 *
 * Both adapters need exactly this, and it was written twice — once for the web child and once for the
 * Chat child — with the same three parts in the same order:
 *
 *   1. `fork(entry, [], { stdio: ["ignore","pipe","inherit","ipc"] })`, because the IPC channel is
 *      the chord link and stdout is the only safe place to announce readiness;
 *   2. a `supervise()` loop, so a crashed adapter comes back with backoff instead of leaving its
 *      surface down until someone restarts the bridge;
 *   3. `objectHost.accept(ipcLink(child), …)` per generation, because a dead child's channel is gone
 *      and the next one needs its own;
 *   4. killing the child when its link closes without it exiting. Chord leaves an *upstream* binding
 *      detached after a closed link, waiting for a replacement the child can never open (it cannot
 *      re-fork itself), so the adapter would keep serving a host it cannot reach: calls made before
 *      the close hang, later ones fail `no route to session-host`, and nothing ever repairs it. A
 *      link death — a keepalive timeout on a starved machine, most often — is the same situation as
 *      a crash, and deserves the same answer.
 *
 * Two details are easy to get wrong and are handled here rather than in each caller:
 *
 *   - **stdout is parsed for one marker and then forwarded verbatim.** A piped stdout that is
 *     parsed and dropped is a process with no log: the Chat adapter ran for two hours like that, with
 *     every `[chat]` and `[paint]` line it wrote silently discarded.
 *   - **the link is accepted in `onStart`**, not after the readiness line, so a fast child cannot
 *     make a request before its link exists.
 */
import { fork, type ChildProcess } from "node:child_process";

import { ipcLink } from "@earendil-works/chord";

import { logger } from "../logger.js";
import { LINK_PING_TIMEOUT_MS } from "./link.js";
import { supervise, type Supervisor } from "./supervisor.js";
import type { Host } from "@earendil-works/chord";

export interface ForkAdapterOptions {
  /** The compiled entrypoint, e.g. `new URL("../chat-host.js", import.meta.url)`. */
  entry: URL;
  /** Extra environment for the child; the parent's is inherited first. */
  env?: Record<string, string>;
  /** The line the child prints once it can serve, e.g. `WEB_ADAPTER_LISTENING `. */
  marker: string;
  /** Called with the marker's payload (`bind:port`), and separately with each new child. */
  onReady?(where: string, child: ChildProcess): void;
  /** Called with every child generation, so the caller can accept its link. */
  onChild?(child: ChildProcess): void;
  /**
   * What to call this adapter in a line from its stderr.
   *
   * One adapter needed no name. Two do: without it a crash in the dev instance reads exactly
   * like a crash in the primary one, and the interesting question -- which of them died -- is
   * the first thing you ask.
   */
  name?: string;
  /** Where the child's log lines go. Defaults to `logger.info`. */
  log?(line: string): void;
  /**
   * Node flags for the child.
   *
   * Production forks compiled JavaScript and needs none. A test forks TypeScript, so it passes
   * `["--import", "tsx"]` — the same loader the test process itself runs under.
   */
  execArgv?: string[];
}

/**
 * Keep one adapter process alive.
 *
 * `acceptLink` is separate from `onChild` because accepting is the chord host's job and the caller
 * owns it: this module must not know whether the deployment links one adapter or two.
 */
export function forkAdapter(
  options: ForkAdapterOptions,
  acceptLink: (child: ChildProcess, readiness: AdapterReadiness) => void,
): Supervisor<ChildProcess> {
  const log = options.log ?? ((line: string) => logger.info(line));
  // Per-generation, and weak: an entry goes when the child does, which is the teardown `onStart` does
  // not have.
  const readinessOf = new WeakMap<ChildProcess, AdapterReadiness>();
  return supervise({
    start: () =>
      fork(options.entry.pathname, [], {
        // stderr piped, not inherited. Inherited meant a child's crash went to whatever terminal
        // started the bridge and nowhere else: sixty-three deaths of the dev adapter produced
        // no readable cause, only "child exited (code 1)". A dying adapter has to say why in the
        // log that is being watched.
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: { ...process.env, ...(options.env ?? {}) },
        ...(options.execArgv ? { execArgv: options.execArgv } : {}),
      }),
    onStart: (child) => {
      // Whether this generation ever said it could serve. Two decisions depend on it: whether a
      // close means "a serving adapter is gone" or "a boot that has not finished" (see
      // `acceptAdapterLink`), and whether the generation counted as healthy (see `served` below).
      const readiness: AdapterReadiness = { ready: false, startedAt: Date.now() };
      readinessOf.set(child, readiness);
      child.stdout?.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString().split("\n")) {
          if (line === "") continue;
          if (line.startsWith(options.marker)) {
            readiness.ready = true;
            readiness.readyAt = Date.now();
            const where = line.slice(options.marker.length);
            if (readiness.linkGone === true) {
              // The link closed while this was still loading. The child got up and says so, but
              // nothing can call it: chord gave up on the link and the child cannot open another.
              // Report it -- it is still the adapter's own readiness line and a person wants to see
              // it -- and let `served` treat the generation as unhealthy so the backoff is not reset
              // on a fleet of these.
              logger.warn(
                `[supervisor] ${options.name ?? "adapter"} announced itself after its link had already gone` +
                  ` — it cannot serve, and is being replaced`,
              );
            }
            (options.onReady ?? ((at: string) => logger.info(`[bridge] adapter ready on ${at}`)))(where, child);
            continue;
          }
          // Forwarded unchanged: the child's line already carries its own timestamp and level, so
          // re-logging it would double both — and dropping it was the bug this exists to prevent.
          process.stdout.write(`${line}\n`);
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        const who = options.name === undefined ? "adapter" : options.name;
        for (const line of chunk.toString().split("\n")) {
          if (line.trim() === "") continue;
          // Prefixed rather than re-logged: the child's own lines carry a timestamp and level
          // when they come from its logger, and an uncaught exception does not -- so the prefix
          // is what says which process this came from in both cases. Through `options.log`, so a
          // caller can capture it (a test does, and it is the reason this line is testable).
          log(`[${who}] ${line}`);
        }
      });
      acceptLink(child, readiness);
      options.onChild?.(child);
    },
    // A veto over the duration rule, checked only where the duration rule would otherwise say
    // "healthy": a generation that clears `resetAfterMs` (60 s) but never announced itself, or
    // announced itself and died inside the settle window, is a failure however long it lived. A
    // generation that died *sooner* than `resetAfterMs` never reaches this predicate -- the
    // supervisor's `&&` short-circuits it -- and is already counted as a failure on duration alone.
    served: (child) => {
      const readiness = readinessOf.get(child);
      if (readiness === undefined || !readiness.ready) return false;
      // Announced after its link had gone: it never served anybody.
      if (readiness.linkGone === true) return false;
      // `ready` is only set where `readyAt` is stamped one line later, so the fallback is unreachable
      // from this module -- kept because `AdapterReadiness` is a record a caller could construct.
      return Date.now() - (readiness.readyAt ?? readiness.startedAt) >= ADAPTER_SERVED_SETTLE_MS;
    },
    log: (message) => logger.warn(message),
  });
}

/**
 * How long this process has been unable to run its own timers.
 *
 * One timer for the whole process, not one per link: the question it answers is about the *parent*
 * (`setInterval` is what a starved event loop stops doing), and a link that is being replaced must
 * not leave a timer behind.
 *
 * Why it exists. A link that closes with `ping timeout` says some end missed three pings, and the
 * log line cannot say which. Kill-and-refork is the right answer either way, but the next question
 * a person asks is whether the adapter was wedged or the machine was, and only this process can
 * answer it about itself.
 */
const HEARTBEAT_MS = 1_000;
let lastHeartbeat = Date.now();
setInterval(() => {
  lastHeartbeat = Date.now();
}, HEARTBEAT_MS).unref();

/** Milliseconds this process has not run its own timer, less the one that was due. */
function stalledForMs(): number {
  return Math.max(0, Date.now() - lastHeartbeat - HEARTBEAT_MS);
}

/** The starvation half of a link death, said only when it is long enough to be the cause. */
function stallNote(): string {
  const stalled = stalledForMs();
  if (stalled < 5_000) return "";
  return ` (this process had not run for ${Math.round(stalled / 1_000)} s, so the link was lost to starvation, not to a dead adapter)`;
}

/**
 * How long a generation may take to announce itself before it is replaced.
 *
 * A *boot* budget, deliberately not the keepalive: "has a serving peer gone quiet" and "how long may
 * loading a module graph take" are different questions. Ten minutes, against a worst measured boot of
 * 220 s on this machine.
 *
 * It is armed once in `acceptAdapterLink` rather than inside `onClose`: a close before the marker
 * goes down the log-only branch below, so without a timer of its own a generation that never
 * announces itself would never be replaced.
 *
 * What it does *not* cover: a child that hangs inside `createHost` and loses its channel, which
 * `onClose` kills well before the budget. What it does cover is a child that keeps its link and
 * never announces itself.
 *
 * It is also this end's keepalive, for every generation rather than only while booting: chord cannot
 * change a keepalive after `accept`, so `acceptAdapterLink` hands it `max(pingTimeout, bootGraceMs)`.
 * The adapters pass their own `LINK_PING_TIMEOUT_MS` upstream and can still close from that side; a
 * close without a marker only logs, and this budget keeps running until it expires.
 */
export const ADAPTER_BOOT_GRACE_MS = 600_000;

/**
 * How long a generation must stay up after announcing itself to count as having served.
 *
 * The marker means "I can answer now", not "I am staying". A child that prints it and dies a moment
 * later — a crash inside the first request, a port lost to a race — has not served, and the backoff
 * should treat it as a failure rather than reset on it. One second is long enough to cover the gap
 * between the marker and a working link, and short enough that a real crash shortly after startup is
 * still counted honestly.
 */
const ADAPTER_SERVED_SETTLE_MS = 1_000;

/** What a generation has said about itself so far. See `served` in `supervisor.ts` for why it matters. */
export interface AdapterReadiness {
  /** True once the child's readiness marker has been seen on stdout. */
  ready: boolean;
  /** When this generation was spawned, for the boot budget. */
  startedAt: number;
  /** When the marker arrived. Absent until it does. */
  readyAt?: number;
  /** Set when the link closed. A marker after this cannot make the generation serve. */
  linkGone?: boolean;
}

/**
 * Accept one adapter generation's link on the host this process serves.
 *
 * ## Why the boot is not measured by the keepalive
 *
 * Chord closes a link at the first tick where nothing has arrived for `pingTimeout`, and ticks every
 * `pingInterval`. A child cannot send a frame until its module graph has loaded, so for the whole of
 * a boot a keepalive is not measuring a peer that stopped answering — it is measuring the boot. That
 * is what killed 66 healthy chat generations on 2026-12-09: 45 s of timeout against imports that
 * took longer, decided at the first 15 s tick.
 *
 * The replacement is a *boot budget* (`ADAPTER_BOOT_GRACE_MS`), not an infinite keepalive. Both
 * numbers stay finite: the keepalive because the parent is the only thing that can replace a web
 * adapter (`web-host.ts` has no exit on a dead link, unlike `chat/painter.ts`), and the budget
 * because an unannounced child must eventually be replaced rather than accumulated.
 *
 * ## One deadline for a boot
 *
 * `ADAPTER_BOOT_GRACE_MS` is armed once, at accept, and is what replaces a generation that never
 * announces itself — whether or not it also closed its link. A close before the marker therefore
 * only *logs*; it does not start a second clock, because two paths to the same SIGKILL on two clocks
 * is one deadline written twice.
 *
 * `served` is what the caller gives the supervisor so that a boot-time death is not counted as a
 * healthy run.
 */
export function acceptAdapterLink(
  objectHost: Host,
  child: ChildProcess,
  principal: string,
  readiness: AdapterReadiness,
  // Overridden only by tests, which cannot wait two minutes for a keepalive close or ten for a boot.
  // Production passes nothing, and the defaults are the real policy.
  limits: { pingTimeout?: number; pingInterval?: number; bootGraceMs?: number } = {},
): void {
  const pingTimeout = limits.pingTimeout ?? LINK_PING_TIMEOUT_MS;
  const pingInterval = limits.pingInterval;
  const bootGraceMs = limits.bootGraceMs ?? ADAPTER_BOOT_GRACE_MS;
  const link = ipcLink(child as unknown as Parameters<typeof ipcLink>[0]);
  // Not `Infinity`: the parent is the only thing that can replace some adapters. `chat/painter.ts`
  // exits when its link is unreachable, but `web-host.ts` has no such path, so a web adapter whose
  // link dies would keep serving errors until someone restarted the bridge.
  // `readyAt` is always undefined here -- `acceptAdapterLink` is only reached from `onStart`, before
  // anything has been read from stdout -- so this is not the conditional it looks like: every
  // generation gets `bootGraceMs` as its keepalive for its whole life.
  //
  // That is a deliberate trade, not an oversight. Chord gives no way to change a link's keepalive
  // after `accept` (a second `accept` builds a fresh `Connection` whose ack counters trip the
  // protocol check), so a boot allowance and a serving bound cannot be two numbers on one link. The
  // choice is between a wedged adapter noticed in two minutes and a slow boot killed at two minutes;
  // the incident says the second is worse. The cost is stated: a generation that serves and then
  // wedges is replaced in `bootGraceMs`, not in `pingTimeout`.
  objectHost.accept(link, {
    principal,
    kind: "client",
    pingTimeout: Math.max(pingTimeout, bootGraceMs),
    ...(pingInterval === undefined ? {} : { pingInterval }),
  });

  // One deadline, armed once. It bounds "how long a generation may take to announce itself" whether
  // or not the child also closed its link: two branches ending in the same SIGKILL on two different
  // clocks is one deadline expressed twice.
  const boot = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    // A generation that announced itself on a live link is serving; the budget has done its job.
    // One that announced itself *after* its link had gone is not: it is up and unreachable, and
    // nothing else will ever notice, so the budget is the only thing that can replace it.
    if (readiness.ready && readiness.linkGone !== true) return;
    logger.warn(
      readiness.ready === true
        ? `[supervisor] ${principal} announced itself after its link had gone and cannot serve — replacing the adapter`
        : `[supervisor] ${principal} never came up: ${Math.round(bootGraceMs / 1_000)} s without a ` +
            `readiness marker — replacing the adapter`,
    );
    child.kill("SIGKILL");
  }, bootGraceMs);
  boot.unref();

  link.onClose((reason) => {
    // Mark the record: a marker that arrives after this cannot make the generation serve, because
    // chord has abandoned the link and the child cannot open another. `forkAdapter`'s marker handler
    // reads this before it reports the adapter ready.
    readiness.linkGone = true;
    // A child that merely died closes its channel first and is reaped a few milliseconds later.
    // Waiting for that turn keeps the log honest — a crash says so once, from the supervisor — and
    // stops a second SIGKILL being sent to a process that is already gone.
    setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (readiness.ready) {
        // A serving generation whose link has gone: the child closed, the channel dropped, or this
        // end's keepalive expired. Chord leaves it bound to a dead link and it cannot reopen one, so
        // it is replaced -- which is also what `stallNote()` reports on.
        logger.warn(
          `[supervisor] ${principal} lost its link to the session host (${reason}) — restarting the adapter${stallNote()}`,
        );
        // SIGKILL, not SIGTERM: the link is usually closed *because* the peer could not answer for
        // long enough to run its own exit handlers, so asking it to exit politely may never be heard.
        child.kill("SIGKILL");
        return;
      }
      // Never announced itself: say what happened. The deadline is the boot timer's, not this one's.
      logger.warn(
        `[supervisor] ${principal} closed its link after ${Math.round((Date.now() - readiness.startedAt) / 1_000)} s ` +
          `without announcing itself (${reason}); the boot budget is still running`,
      );
    }, 25).unref();
  });

  child.once("exit", () => clearTimeout(boot));
}
