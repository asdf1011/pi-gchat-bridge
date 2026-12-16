/**
 * The supervision wiring, with real children.
 *
 * The fork + `ipcLink` + chord-accept path used to be exercised only in production, which is the one
 * place a mistake costs a surface instead of a test run. Everything here is the code `main.ts` runs —
 * `forkAdapter`, the supervisor, `acceptAdapterLink` — against a real child process and a real link
 * pair, with a fake seam so no store or model is involved.
 *
 * What it proves, in the order the deployment would hit it:
 *
 *   1. a child that starts can reach the host through its link;
 *   2. killing it does not stop the supervisor, which starts a *second* generation;
 *   3. the second generation gets its own link — a dead child's channel is gone, and reusing it would
 *      leave the adapter serving a host it can no longer talk to;
 *   4. what the child reads lives in the host, so a restart of the adapter is invisible to it.
 */
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import test from "node:test";

import { memoryLinkPair } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";

import { ADAPTER_BOOT_GRACE_MS, acceptAdapterLink, adapterServed, forkAdapter } from "../src/session-host/fork-adapter.js";
import {
  connectSessionHostClient,
  serveSessionHost,
  sessionPrincipal,
  LINK_PING_TIMEOUT_MS,
} from "../src/session-host/link.js";
import type { SessionHost, SubmitRequest } from "../src/session-host/api.js";

/** A seam with no store behind it: two facts a child can read back. */
function fakeSeam(): SessionHost {
  return {
    info: async () => ({ dbPath: "/tmp/fixture.sqlite", cwd: process.cwd(), startedAt: 1 }),
    attach: async () => ({ snapshot: {}, detach() {} }),
    models: async () => [],
    list: async () => [],
  } as unknown as SessionHost;
}

/** A port nobody is using, so the child can bind it and the test can talk to it. */
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

async function get(port: number, path: string, timeout = 2000): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path, timeout }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timed out")));
  });
}

/** Poll until the child answers, or give up: a forked process is not ready when `fork` returns. */
async function eventually(port: number, path: string, ms = 30_000): Promise<string> {
  const deadline = Date.now() + ms;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const response = await get(port, path);
      if (response.status === 200) return response.body;
      last = response.status;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`adapter never answered ${path} (last: ${String(last)})`);
}

test("a forked adapter reaches the host, and its replacement gets a fresh link", { timeout: 120_000 }, async () => {
  const objectHost = serveSessionHost(fakeSeam());
  const port = await freePort();
  const ready = Promise.withResolvers<void>();

  const supervisor = forkAdapter(
    {
      entry: new URL("./fixtures/link-adapter.ts", import.meta.url),
      // The fixture is TypeScript, so the child runs under the same loader this test does.
      execArgv: ["--import", "tsx"],
      env: { FIXTURE_PORT: String(port) },
      marker: "FIXTURE_ADAPTER_LISTENING ",
      onReady: () => ready.resolve(),
      log: () => {},
    },
    (child, readiness) => acceptAdapterLink(objectHost, child, "fixture-adapter", readiness),
  );

  try {
    const first = JSON.parse(await eventually(port, "/state")) as { pid: number; cwd: string };
    assert.equal(first.cwd, process.cwd(), "the child read the host's info through its link");

    // Kill it the way a deploy does: no warning, no cleanup.
    const child = supervisor.current();
    assert.ok(child?.pid, "a child is running");
    child!.kill("SIGKILL");

    // The same port, answered by a *different* process: the supervisor restarted it, and the new
    // generation was given its own link (otherwise `/state` could not reach the host at all).
    const deadline = Date.now() + 30_000;
    let second: { pid: number; cwd: string } | undefined;
    while (Date.now() < deadline) {
      const body = await eventually(port, "/state").catch(() => undefined);
      if (body) {
        const parsed = JSON.parse(body) as { pid: number; cwd: string };
        if (parsed.pid !== first.pid) {
          second = parsed;
          break;
        }
      }
    }
    assert.ok(second, "a second generation answered");
    assert.notEqual(second!.pid, first.pid, "it is a new process, not the old one");
    assert.equal(second!.cwd, first.cwd, "and it reads the same host state");
  } finally {
    supervisor.stop();
  }
});

test("a link that dies is treated as a crash: the stranded adapter is replaced", { timeout: 120_000 }, async () => {
  const objectHost = serveSessionHost(fakeSeam());
  const port = await freePort();

  const supervisor = forkAdapter(
    {
      entry: new URL("./fixtures/link-adapter.ts", import.meta.url),
      execArgv: ["--import", "tsx"],
      env: { FIXTURE_PORT: String(port) },
      marker: "FIXTURE_ADAPTER_LISTENING ",
      log: () => {},
    },
    (child, readiness) => acceptAdapterLink(objectHost, child, "fixture-adapter", readiness),
  );

  try {
    const first = JSON.parse(await eventually(port, "/state")) as { pid: number };

    // Close the host's side of the link, which is what a keepalive timeout does. The child is still
    // running and still accepting HTTP, so nothing but this wiring can notice that it can no longer
    // reach the host — the exact state that left the web and Chat adapters serving 500s until the
    // bridge was restarted by hand.
    objectHost.revoke("fixture-adapter", BACKGROUND_CONTEXT);

    // Not just "answers again" — it answered before, by hanging. The proof is a new pid: the host
    // killed the stranded generation and the supervisor forked one with a fresh channel.
    const deadline = Date.now() + 30_000;
    let second: { pid: number } | undefined;
    while (Date.now() < deadline) {
      const body = await eventually(port, "/state").catch(() => undefined);
      if (body) {
        const parsed = JSON.parse(body) as { pid: number };
        if (parsed.pid !== first.pid) {
          second = parsed;
          break;
        }
      }
    }
    assert.ok(second, "a second generation answered — the stranded one was replaced");
  } finally {
    supervisor.stop();
  }
});

test("the adapter keepalive outlasts a stalled event loop", () => {
  // Not the wiring -- that needs a real child, and the test below has one -- but the *decision*,
  // pinned where a future edit has to argue with it. On 2026-12-08 a `bazel build` on this
  // two-core machine stalled the supervisor for 43-66 s; chord's 45 s default closed every
  // adapter's link, the supervisor killed all three, and 8083 was refused for ~20 s at a time.
  // Shortening this back under a stall re-creates that outage, so the floor is asserted rather
  // than left to a comment.
  assert.ok(
    LINK_PING_TIMEOUT_MS > 66_000,
    `the worst stall measured here was 66 s; ${LINK_PING_TIMEOUT_MS} ms would kill a healthy adapter`,
  );
  // And not so long that a wedged adapter is never noticed. The value that actually runs is
  // `ADAPTER_BOOT_GRACE_MS`, not `LINK_PING_TIMEOUT_MS`: `acceptAdapterLink` is only reached before
  // any stdout, so every generation is accepted with `max(pingTimeout, bootGraceMs)` -- see the
  // comment there. Asserting a constant alone would pass while the effective bound is something
  // else, so this asserts the value the code actually hands chord.
  const effective = Math.max(LINK_PING_TIMEOUT_MS, ADAPTER_BOOT_GRACE_MS);
  assert.ok(
    effective <= 600_000,
    `a wedged adapter must still be replaced in minutes; ${effective} ms is too long`,
  );
});

test("a boot that outlives the keepalive is not replaced while its budget runs", { timeout: 120_000 }, async () => {
  // The case the whole change is for, stated as exactly what the design delivers. The child says
  // nothing for longer than the keepalive -- what a real adapter's import graph looks like from the
  // parent, since `createHost` runs only after it -- and the keepalive fires first.
  //
  // What this pins is the *replacement decision*: the generation survives its budget even though its
  // link was closed, because a close before the marker is a boot that has not finished. It does not
  // come back to serve, and cannot: the keepalive is finite on purpose, for the web adapter that
  // never exits on a dead link (`web-host.ts`), so once that link is gone nothing here can repair it.
  //
  // That limit is the price of not leaving a wedged web adapter unbounded, and it is written down in
  // `acceptAdapterLink` rather than asserted away here.
  const objectHost = serveSessionHost(fakeSeam(), {
    heartbeat: { ping: 200, close: 1_000 },
  });
  const port = await freePort();
  const ready = Promise.withResolvers<void>();
  const lines: string[] = [];

  const supervisor = forkAdapter(
    {
      entry: new URL("./fixtures/boot-adapter.ts", import.meta.url),
      execArgv: ["--import", "tsx"],
      env: { FIXTURE_PORT: String(port), FIXTURE_BOOT_MS: "2000" },
      marker: "BOOT_ADAPTER_LISTENING ",
      onReady: () => ready.resolve(),
      log: (line) => lines.push(line),
    },
    (child, readiness) =>
      acceptAdapterLink(objectHost, child, "boot-adapter", readiness, {
        bootGraceMs: 60_000,
      }),
  );

  try {
    const first = supervisor.current();
    assert.ok(first?.pid, "a child is running");

    await ready.promise; // the marker, well after the keepalive fired
    assert.equal(
      supervisor.current()?.pid,
      first!.pid,
      `the booting child was replaced inside its budget; log: ${lines.join(" | ")}`,
    );
    assert.equal(
      lines.filter((line) => line.includes("never came up")).length,
      0,
      `the boot budget must not have expired; log: ${lines.join(" | ")}`,
    );
  } finally {
    supervisor.stop();
  }
});

test("backoff credits service before a link timeout but never time after it", () => {
  const serving = { startedAt: 0, ready: true, readyAt: 5_000 };
  const exit = 330_000;
  assert.equal(adapterServed({ ...serving, linkGoneAt: 329_975 }, exit), true);
  assert.equal(adapterServed({ ...serving, linkGoneAt: 6_000 }, exit), true);
  assert.equal(adapterServed({ ...serving, linkGoneAt: 5_999 }, exit), false);
  assert.equal(adapterServed({ ...serving, linkGoneAt: 4_000 }, exit), false);
  assert.equal(adapterServed(serving, exit), true);
  assert.equal(adapterServed({ startedAt: 0, ready: false }, exit), false);
});

test("a marker that arrives after the link has gone is not a serving adapter", { timeout: 120_000 }, async () => {
  // The residual case `ce5fcd57` names: the keepalive is finite, so it can close a booting child's
  // link; the child then finishes loading and announces itself on a link chord has abandoned. It is
  // up and it is unreachable, and reporting it as healthy would reset the backoff for a fleet of
  // generations nobody can call.
  const objectHost = serveSessionHost(fakeSeam());
  const port = await freePort();
  const delays: number[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => {
    const line = args.map(String).join(" ");
    const delay = /respawning in (\d+)s/.exec(line);
    if (delay) delays.push(Number(delay[1]));
    realError(...args);
  };

  const supervisor = forkAdapter(
    {
      entry: new URL("./fixtures/boot-adapter.ts", import.meta.url),
      execArgv: ["--import", "tsx"],
      // The child closes its own link first (which is what its 120 s upstream timeout does on a
      // long boot), and then announces itself anyway -- a marker for a generation nobody can call.
      env: { FIXTURE_PORT: String(port), FIXTURE_BOOT_MS: "1000", FIXTURE_CLOSE_LINK_MS: "500" },
      marker: "BOOT_ADAPTER_LISTENING ",
      log: () => {},
    },
    (child, readiness) =>
      acceptAdapterLink(objectHost, child, "boot-adapter", readiness, {
        // Above `resetAfterMs` (60 s) on purpose: below it the generation is a failure on duration
        // alone and this test could not tell whether the marker guard did anything. Here it lives
        // past 60 s, so only the guard keeps it from counting as a healthy run.
        bootGraceMs: 62_000,
      }),
  );

  try {
    // Two replacements, and it is the *second* delay that proves the point. The first is `baseMs`
    // whatever `served` said, so asserting it would pass with the guard deleted -- which is exactly
    // how an earlier version of this test reported success. The second only climbs if the first
    // generation counted as unhealthy; if the marker had made it "served", the count would reset and
    // it would be 1 s again.
    const deadline = Date.now() + 110_000;
    while (delays.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.ok(delays.length >= 2, `the generation must be replaced twice; got ${delays.join(", ")}s`);
    assert.deepEqual(
      delays.slice(0, 2),
      [1, 2],
      `a generation whose marker came after its link died did not serve; got ${delays.join(", ")}s`,
    );
  } finally {
    console.error = realError;
    supervisor.stop();
  }
});

test("a child that never announces itself is replaced when its boot budget expires", { timeout: 120_000 }, async () => {
  // The arm the 66 kills went through, and the one nothing else here covers: the child says nothing
  // for the whole budget, so the timer -- not the link -- is what replaces it. Without this, a child
  // that hangs in `createHost` and never closes its link would sit there for ever, serving nothing,
  // with the supervisor never hearing an exit to back off from.
  const objectHost = serveSessionHost(fakeSeam());
  const port = await freePort();
  const lines: string[] = [];

  const supervisor = forkAdapter(
    {
      entry: new URL("./fixtures/boot-adapter.ts", import.meta.url),
      execArgv: ["--import", "tsx"],
      // Silent for well past the 3 s budget below, and never prints its marker.
      env: { FIXTURE_PORT: String(port), FIXTURE_BOOT_MS: "60000" },
      marker: "BOOT_ADAPTER_LISTENING ",
      log: (line) => lines.push(line),
    },
    (child, readiness) =>
      acceptAdapterLink(objectHost, child, "boot-adapter", readiness, {
        bootGraceMs: 3_000,
      }),
  );

  try {
    const first = supervisor.current();
    assert.ok(first?.pid, "a child is running");

    const deadline = Date.now() + 30_000;
    let replaced = false;
    while (Date.now() < deadline) {
      if (supervisor.current()?.pid !== undefined && supervisor.current()?.pid !== first!.pid) {
        replaced = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.ok(replaced, `a generation that never announces itself must be replaced; log: ${lines.join(" | ")}`);
  } finally {
    supervisor.stop();
  }
});

test("a child that announces itself and dies at once is a failure, not a healthy run", { timeout: 90_000 }, async () => {
  // The other half of "served". The marker says "I can answer", not "I am staying", so a child that
  // prints it and exits a moment later has served nobody -- and if the backoff treats that as healthy
  // it resets to `baseMs` on every attempt, which is the spin this whole change is about, reached by
  // a route the boot-budget tests do not exercise (the marker *was* printed).
  const objectHost = serveSessionHost(fakeSeam());
  // The supervisor logs its backoff through `logger.warn`, which goes to stderr, so the delays are
  // captured there rather than from `options.log` (which is the child's own output).
  const delays: number[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => {
    const line = args.map(String).join(" ");
    const delay = /respawning in (\d+)s/.exec(line);
    if (delay) delays.push(Number(delay[1]));
    realError(...args);
  };

  const supervisor = forkAdapter(
    {
      entry: new URL("./fixtures/crash-adapter.ts", import.meta.url),
      execArgv: ["--import", "tsx"],
      // Dies 50 ms after announcing, well inside `ADAPTER_SERVED_SETTLE_MS`.
      env: { FIXTURE_CRASH_AFTER_MS: "50" },
      marker: "CRASH_ADAPTER_LISTENING ",
      log: () => {},
    },
    (child, readiness) => acceptAdapterLink(objectHost, child, "crash-adapter", readiness),
  );

  try {
    // Three deaths is enough to see whether the delay climbs or resets.
    const deadline = Date.now() + 60_000;
    while (delays.length < 3 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.ok(delays.length >= 3, `expected three respawns; log: ${delays.join(", ")}`);
    // 50 ms after the marker is inside `ADAPTER_SERVED_SETTLE_MS`, so this generation must be a
    // failure and the backoff must climb. That is the settle comparison asserted where it lives:
    // `supervisor.test.ts` pins the same contract with a `Set` the test controls, which cannot fail
    // if the comparison is inverted, and the complement (a generation that served well past the
    // window resetting to `baseMs`) is the `Set`-based test above.
    assert.deepEqual(
      delays.slice(0, 3),
      [1, 2, 4],
      "each early death backs off further; a reset to 1 s means it was counted as healthy",
    );
  } finally {
    console.error = realError;
    supervisor.stop();
  }
});

test("a chord host accepts more than one generation, one link each", async () => {
  // The narrower claim, without a process: two links from one host, both usable. If `accept` were
  // once-only, the second adapter generation would start and then fail every call.
  const objectHost = serveSessionHost(fakeSeam());
  const clients = await Promise.all(
    [0, 1].map(async () => {
      const [down, up] = memoryLinkPair();
      objectHost.accept(
        down,
        { principal: sessionPrincipal("fixture-adapter") },
        BACKGROUND_CONTEXT,
      );
      return connectSessionHostClient(up);
    }),
  );

  const { linkSessionHost } = await import("../src/session-host/link.js");
  for (const client of clients) {
    const seam = linkSessionHost({ host: client });
    const info = await seam.info();
    assert.equal(info.cwd, process.cwd());
  }
});

test("a child's stderr in the log, not lost to the terminal", { timeout: 60_000 }, async () => {
  // Inherited stderr goes to whatever terminal started the bridge and nowhere else. Sixty-three
  // deaths of the dev adapter produced "child exited (code 1)" and no cause, because the cause
  // was on a terminal nobody was reading. A dying adapter has to say why in the log.
  const lines: string[] = [];
  const supervisor = forkAdapter(
    {
      entry: new URL("./fixtures/stderr-adapter.ts", import.meta.url),
      // TypeScript, so the child runs under the same loader this test does.
      execArgv: ["--import", "tsx"],
      marker: "FIXTURE_ADAPTER_LISTENING ",
      name: "web-adapter-dev",
      onReady: () => {},
      log: (line) => lines.push(line),
    },
    () => {},
  );

  try {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !lines.some((line) => line.includes("a diagnostic from the child"))) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(
      lines.some((line) => line.includes("[web-adapter-dev] a diagnostic from the child")),
      `the child's stderr must reach the log, named: ${JSON.stringify(lines)}`,
    );
  } finally {
    supervisor.stop();
  }
});

test("a blanked variable really is blank in the child", { timeout: 60_000 }, async () => {
  // `forkAdapter` merges `{...process.env, ...options.env}`, so a child inherits everything the
  // parent has unless the caller blanks it. That caught the dev adapter out: it inherited
  // `BRIDGE_DEV_PROXY`, which points at the dev adapter, and forwarded `/apps/dev/` to itself --
  // 28,068 sockets, and from outside it looked exactly like a hang. So the fix relies on
  // `X: ""` overriding an inherited value, and that is what this asserts: the child prints what
  // it actually received.
  process.env.FIXTURE_INHERITED = "from-the-parent";
  const lines: string[] = [];
  const supervisor = forkAdapter(
    {
      entry: new URL("./fixtures/env-adapter.ts", import.meta.url),
      execArgv: ["--import", "tsx"],
      env: { FIXTURE_INHERITED: "" },
      marker: "FIXTURE_ADAPTER_LISTENING ",
      name: "fixture",
      onReady: () => {},
      log: (line) => lines.push(line),
    },
    () => {},
  );
  try {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !lines.some((l) => l.includes("FIXTURE_ENV"))) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const reported = lines.find((l) => l.includes("FIXTURE_ENV")) ?? "";
    assert.match(reported, /FIXTURE_ENV $/, `the child must see the blanked value, got ${JSON.stringify(reported)}`);
  } finally {
    supervisor.stop();
    delete process.env.FIXTURE_INHERITED;
  }
});


test("own-process IPC carries an accepted 20 MiB image in both directions", { timeout: 120_000 }, async () => {
  let received: string | undefined;
  const objectHost = serveSessionHost({
    ...fakeSeam(),
    exists: async () => true,
    submit: async (_id: number, request: SubmitRequest) => {
      const image = Array.isArray(request.content) ? request.content.find((part) => part.type === "image") : undefined;
      received = image?.type === "image" ? image.data : undefined;
      return { submissionId: 1 };
    },
    image: async () => received === undefined ? undefined : { mimeType: "image/png", data: received },
  });
  const port = await freePort();
  const supervisor = forkAdapter({
    entry: new URL("./fixtures/link-adapter.ts", import.meta.url),
    execArgv: ["--import", "tsx"],
    env: { FIXTURE_PORT: String(port) },
    marker: "FIXTURE_ADAPTER_LISTENING ",
    log: () => {},
  }, (child, readiness) => acceptAdapterLink(objectHost, child, "fixture-adapter", readiness));
  try {
    await eventually(port, "/state");
    // No retries: a rejected or truncated submission/reply must fail this check.
    const response = await get(port, "/large-image", 60_000);
    assert.equal(response.status, 200, response.body);
    assert.deepEqual(JSON.parse(response.body), { submissionId: 1, bytes: 20 * 1024 * 1024, same: true });
    assert.equal(received?.length, Math.ceil(20 * 1024 * 1024 / 3) * 4);
  } finally {
    supervisor.stop();
    await objectHost.close(BACKGROUND_CONTEXT);
  }
});
