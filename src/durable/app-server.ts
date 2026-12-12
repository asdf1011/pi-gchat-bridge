/** On-demand, same-user HTTP backends. This is process supervision, not a sandbox. */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";

import { logger } from "../logger.js";
import { APP_ENV_ALLOWED, type AppServer } from "./apps.js";

export const APP_LOG_NAME = "server.log";
const STOP_GRACE_MS = 1000;

export interface AppServerSpec {
  conversationId: number;
  appPath: string;
  dir: string;
  server: AppServer;
}

export class AppStartError extends Error {
  constructor(message: string, readonly detail: string) {
    super(message);
    this.name = "AppStartError";
  }
}

interface Running {
  ready: Promise<number>;
  child?: ChildProcess;
  port?: number;
  inFlight: number;
  idleTimer?: NodeJS.Timeout;
  stopped: boolean;
  stopping?: Promise<void>;
  cancel?: () => void;
}

/** Explicit manifest values opt in; ambient bridge credentials/configuration never do. */
function appEnvironment(spec: AppServerSpec, dir: string, port: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of APP_ENV_ALLOWED) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, HOME: dir, ...spec.server.env, PORT: String(port), APP_BASE_PATH: `/apps/${spec.conversationId}/${spec.appPath}` };
}

export class AppServerPool {
  private readonly running = new Map<string, Running>();
  private readonly ports = new Set<number>();
  private closed = false;

  constructor(
    private readonly basePort = 8090,
    private readonly log: (line: string) => void = (line) => logger.info(line),
  ) {
    if (!Number.isInteger(basePort) || basePort < 1 || basePort > 65336) {
      throw new Error("app server base port must be an integer in 1..65336");
    }
  }

  async ensure(spec: AppServerSpec): Promise<{ port: number; release(): void }> {
    if (this.closed) throw new AppStartError("app servers are shutting down", "");
    const key = `${spec.conversationId}:${spec.appPath}`;
    let entry = this.running.get(key);
    if (entry?.stopping) {
      await entry.stopping;
      return this.ensure(spec);
    }
    if (!entry) {
      entry = { ready: Promise.resolve(0), inFlight: 0, stopped: false };
      this.running.set(key, entry); // Publish before allocation's first await.
      entry.ready = this.start(spec, entry);
    }
    const held = entry;
    held.inFlight++;
    clearTimeout(held.idleTimer);
    try {
      const port = await held.ready;
      if (held.stopped) throw new AppStartError("app server stopped", "");
      let released = false;
      return { port, release: () => {
        if (released) return;
        released = true;
        held.inFlight--;
        const idleMs = spec.server.idleStopMs ?? 300_000;
        if (!held.stopped && held.inFlight === 0 && idleMs > 0) {
          held.idleTimer = setTimeout(() => void this.stop(key, held), idleMs);
          held.idleTimer.unref();
        }
      } };
    } catch (error) {
      held.inFlight--;
      await this.stop(key, held);
      throw error;
    }
  }

  /** Stops starts-in-progress too; resolves only after TERM/KILL cleanup. No new starts after this. */
  async stopAll(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.running].map(([key, entry]) => this.stop(key, entry)));
  }

  states(): { key: string; port: number | undefined; inFlight: number; pid: number | undefined }[] {
    return [...this.running].map(([key, entry]) => ({
      key, port: entry.port, inFlight: entry.inFlight, pid: entry.child?.pid,
    }));
  }

  private stop(key: string, entry: Running): Promise<void> {
    if (entry.stopping) return entry.stopping;
    entry.stopped = true;
    clearTimeout(entry.idleTimer);
    entry.cancel?.();
    entry.stopping = (async () => {
      await entry.ready.catch(() => {});
      const pid = entry.child?.pid;
      if (pid !== undefined) {
        // The leader may already have exited while its descendants still hold the port.
        signalGroup(pid, "SIGTERM");
        const deadline = Date.now() + STOP_GRACE_MS;
        while (groupExists(pid) && Date.now() < deadline) await delay(25);
        signalGroup(pid, "SIGKILL");
        const child = entry.child!;
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((resolve) => child.once("exit", () => resolve()));
        }
      }
      if (entry.port !== undefined) this.ports.delete(entry.port);
      if (this.running.get(key) === entry) this.running.delete(key);
    })();
    return entry.stopping;
  }

  private async allocatePort(): Promise<number> {
    for (let port = this.basePort; port < this.basePort + 200; port++) {
      if (this.ports.has(port)) continue;
      this.ports.add(port); // Reserve before probing, including against concurrent cold starts.
      if (await free(port)) return port;
      this.ports.delete(port);
    }
    throw new AppStartError("no free app port", `${this.basePort}..${this.basePort + 199}`);
  }

  private async start(spec: AppServerSpec, entry: Running): Promise<number> {
    const { server, appPath } = spec;
    let dir: string;
    let cwd: string;
    try {
      dir = fs.realpathSync(spec.dir);
      cwd = fs.realpathSync(path.resolve(dir, server.cwd ?? "."));
      if (cwd !== dir && !cwd.startsWith(dir + path.sep)) throw new Error("outside app");
      if (!fs.statSync(cwd).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new AppStartError(`${appPath}: server.cwd escapes the app directory or is missing`, "");
    }
    const port = await this.allocatePort();
    entry.port = port;
    if (entry.stopped) throw new AppStartError(`${appPath}: start cancelled`, "");

    // Open before spawning, refuse symlinks, and handle all I/O failures without an unhandled
    // WriteStream error. Output stays here, not in the bridge's own logs.
    let fd: number;
    try {
      fd = fs.openSync(path.join(dir, APP_LOG_NAME), fs.constants.O_WRONLY | fs.constants.O_CREAT |
        fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      throw new AppStartError(`${appPath}: cannot open server.log`, String(error));
    }
    let output = "";
    let child: ChildProcess;
    try {
      const [command, ...args] = server.cmd.map((part) => part.replaceAll("$PORT", String(port)));
      child = spawn(command!, args, {
        cwd, env: appEnvironment(spec, dir, port), stdio: ["ignore", "pipe", "pipe"], detached: true,
      });
      entry.child = child;
    } catch (error) {
      fs.closeSync(fd);
      throw new AppStartError(`${appPath}: could not spawn`, String(error));
    }
    this.log(`[apps] starting ${spec.conversationId}:${appPath} on :${port}`);
    const key = `${spec.conversationId}:${appPath}`;
    return new Promise<number>((resolve, reject) => {
      let settled = false;
      let lineSeen = !server.ready?.line;
      const scans = { stdout: "", stderr: "" };
      const finish = (error?: AppStartError): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        clearInterval(poll);
        entry.cancel = undefined;
        if (error) reject(error);
        else resolve(port);
      };
      const timeout = setTimeout(() => finish(new AppStartError(`${appPath}: readiness timed out`, output)),
        server.ready?.timeoutMs ?? 120_000);
      // Poll independent of output: silent servers and a readiness line printed before bind work.
      let probing = false;
      const poll = setInterval(() => {
        if (!lineSeen || probing) return;
        probing = true;
        void probe(port).then((ok) => {
          probing = false;
          if (ok) finish();
        });
      }, 25);
      entry.cancel = () => finish(new AppStartError(`${appPath}: start cancelled`, output));
      const write = (stream: "stdout" | "stderr", chunk: Buffer): void => {
        output = (output + chunk.toString("utf8")).slice(-4000);
        const needle = server.ready?.line;
        if (needle && !lineSeen) {
          const text = scans[stream] + chunk.toString("utf8");
          lineSeen = text.includes(needle);
          scans[stream] = text.slice(-needle.length);
        }
        try { fs.writeSync(fd, chunk); }
        catch (error) {
          finish(new AppStartError(`${appPath}: cannot write server.log`, String(error)));
          void this.stop(key, entry);
        }
      };
      child.stdout?.on("data", (chunk: Buffer) => write("stdout", chunk));
      child.stderr?.on("data", (chunk: Buffer) => write("stderr", chunk));
      child.once("error", (error) => finish(new AppStartError(`${appPath}: could not spawn`, error.message)));
      child.once("exit", (code, signal) => {
        finish(new AppStartError(`${appPath}: exited during startup (${signal ?? code})`, output));
        void this.stop(key, entry);
      });
      child.once("close", () => fs.closeSync(fd));
    });
  }
}

function delay(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}
function groupExists(pid: number): boolean {
  try { process.kill(-pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
}
function free(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}
function probe(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    const done = (ok: boolean): void => { socket.destroy(); resolve(ok); };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(300, () => done(false));
  });
}

/** Strip hop-by-hop headers, including extension names nominated by Connection. */
function endToEnd(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const result = { ...headers };
  const hop = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te",
    "trailer", "transfer-encoding", "upgrade", ...(headers.connection ?? "").toLowerCase().split(",")];
  for (const name of hop) delete result[name.trim()];
  return result;
}

/** HTTP (including streaming), not WebSocket. The backend must be prefix-aware. */
export function proxyTo(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  target: { port: number; prefix: string; origin: string },
): Promise<void> {
  return new Promise((resolve) => {
    const headers = endToEnd(req.headers);
    // Authentication belongs to the artifact edge, not to app code. Do not pass Access tokens.
    for (const name of Object.keys(headers)) {
      if (name.startsWith("cf-access-") || name.startsWith("x-forwarded-") ||
          name === "forwarded" || name === "authorization" || name === "cookie") delete headers[name];
    }
    const upstream = http.request({
      hostname: "127.0.0.1", port: target.port,
      path: req.url ?? "/",
      method: req.method,
      headers: { ...headers, host: `127.0.0.1:${target.port}`,
        "x-forwarded-host": req.headers.host ?? "",
        "x-forwarded-prefix": target.prefix,
        "x-forwarded-proto": target.origin.startsWith("https://") ? "https" : "http" },
    }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, endToEnd(reply.headers));
      reply.pipe(res);
      reply.once("error", () => res.destroy());
    });
    const done = (): void => {
      upstream.destroy();
      req.off("aborted", done);
      res.off("close", done);
      res.off("finish", done);
      resolve();
    };
    upstream.once("error", (error) => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`the app server is not reachable: ${error.message}\n`);
      } else res.destroy();
    });
    req.once("aborted", done);
    res.once("close", done);
    res.once("finish", done);
    req.pipe(upstream);
  });
}
