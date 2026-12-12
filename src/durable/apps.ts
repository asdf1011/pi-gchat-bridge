/**
 * Apps: a directory of files in a conversation that is served as a web page.
 *
 * The rule is deliberately the whole of it: **a directory containing `app.json` is an
 * app**, and this module knows nothing else about it. What the app is for, what it
 * loads, whether it has a backend — none of that is the bridge's business. This is the
 * same shape as the artifact kind rules in `artifacts.ts`: an extension (or here, a
 * marker file) decides what a thing *is*, and a decision beats a guess.
 *
 * Why a marker file rather than "any directory": serving a directory as runnable code
 * is a different promise from serving a file as text. An artifact directory is mostly
 * notes, scripts and generated output, and none of that should become a page because it
 * happens to sit next to an `index.html`. `app.json` is the author saying "run this".
 *
 * The app lives in the conversation that produced it — the same repository the artifacts
 * come from — so there is no separate registry to keep in step, no id to allocate, and
 * deleting the directory un-publishes the app. That is why the URL is
 * `/apps/<conversation>/<directory>/`: the address is where the code already is.
 *
 * ## What an app is trusted with
 *
 * Serving an app means serving it with scripts enabled, which the artifact origin
 * otherwise never does. An app therefore runs with the authority of the artifact origin:
 * it can read every artifact of every conversation on that hostname, because they are
 * same-origin. That is acceptable only because apps are self-authored (the marker file
 * has to be written deliberately) and the hostname is behind Access, and it is stated
 * here rather than buried: **do not publish an app you did not write.** A separate
 * hostname per app is the fix if that ever stops being true, and the docs note the
 * certificate cost of wildcard subdomains.
 */
import fs from "node:fs";
import path from "node:path";

/** The marker file whose presence makes a directory an app. */
export const APP_MANIFEST = "app.json";

/** Static markers are sufficient; backends additionally require an explicit path. */
export interface AppManifest {
  /** Shown in the index. Falls back to the directory name. */
  name?: string;
  /** One line, shown in the index. */
  description?: string;
  /**
   * Whether a report posted by this app should start a conversation turn by itself.
   *
   * Off unless it says otherwise, and off is the correct default: a page that runs on load,
   * reports, and is answered would otherwise loop on its own, spending turns nobody asked
   * for. Turning it on is a statement that this app is a development loop rather than
   * something a person uses.
   */
  /**
   * Whether this app can read text aloud, for the chat page's talking mode.
   *
   * A capability the app advertises, not something the bridge knows: the web UI carries no model
   * or vendor, and asks for "the app that speaks" rather than for any particular one. The app
   * implements the `{speak, stop}` / `{started, word, end}` postMessage protocol.
   */
  speech?: boolean;
  /** Whether a report posted by this app should start a conversation turn by itself. */
  reports?: {
    /** Start a turn when a report arrives. Default false. */
    autoSubmit?: boolean;
  };
  /**
   * A server the bridge starts, and proxies this app's requests to.
   *
   * Absent means the app is a directory of files, which is what an app was before this
   * existed. Present means `cmd` is run on the first request after the server has stopped,
   * and every request under `/apps/<conversation>/<path>/` is forwarded to it until it has
   * been idle long enough to stop again.
   */
  server?: AppServer;
  /**
   * The URL segment this app answers on: `/apps/<conversation>/<path>/`.
   *
   * Required for backends; static apps default to their directory name. Unrelated to `cmd`. It is a name a
   * person reads in a URL and types when debugging; deriving it from either would mean a
   * rename silently moving an address. It must not contain a `/`. It may repeat across
   * conversations — every conversation has its own namespace — and is refused within one.
   */
  path?: string;
}

/** An argv command, run without a shell. $PORT in argv is replaced by the allocated port. */
export interface AppServer {
  cmd: string[];
  /** Relative to, and contained within, the app directory. */
  cwd?: string;
  /** Explicit opt-ins, on top of APP_ENV_ALLOWED and an app-local HOME. PORT and APP_BASE_PATH are always managed. */
  env?: Record<string, string>;
  /** A substring on stdout/stderr, followed by a successful loopback TCP probe. */
  ready?: { line?: string; timeoutMs?: number };
  /** Idle starts at zero in-flight responses; default 5 minutes, zero disables. */
  idleStopMs?: number;
}

/** No bridge configuration, credentials, runtime injection options, or user config paths. */
export const APP_ENV_ALLOWED = ["PATH", "LANG", "LC_ALL", "TZ", "TMPDIR"] as const;

/** One app, as the index needs it. */
export interface AppEntry {
  /** The directory name. Still the id, because deleting the directory must unpublish it. */
  id: string;
  name: string;
  description: string;
  /** The URL segment; static apps may default to the directory name. */
  path: string;
  /** Whether this app has a backend the bridge starts and proxies to. */
  server: boolean;
}

/**
 * Whether a string may be used as an app's URL segment.
 *
 * One segment, and boring characters only. It reaches a URL path, a log line and a
 * directory of per-app state, so the rule is narrow on purpose — and `..`, `/` and a
 * leading dot are refused by name rather than by a clever regular expression.
 */
export function validAppPath(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  if (raw === "" || raw.length > 64) return false;
  if (raw.includes("/") || raw.includes("\\") || raw.includes("\0")) return false;
  if (raw === "." || raw === ".." || raw.startsWith(".")) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw);
}

/**
 * Whether an app's `server` block is usable, and why not when it is not.
 *
 * Checked when the manifest is read rather than when the server is about to start: a
 * manifest whose `cmd` is empty is an authoring mistake, and finding it at the first
 * request means finding it in a proxy timeout rather than in a message about the file.
 */
export function serverProblem(server: AppServer | undefined): string | undefined {
  if (server === undefined) return undefined;
  if (server === null || typeof server !== "object" || Array.isArray(server)) return "`server` must be an object";
  if (!Array.isArray(server.cmd) || server.cmd.length === 0 || server.cmd[0] === "") return "`server.cmd` must be a non-empty array";
  if (!server.cmd.every((part) => typeof part === "string" && !part.includes("\0"))) return "`server.cmd` must be strings without NUL";
  if (server.cwd !== undefined && (typeof server.cwd !== "string" || server.cwd.includes("\0"))) return "`server.cwd` must be a string without NUL";
  if (server.env !== undefined) {
    if (server.env === null || typeof server.env !== "object" || Array.isArray(server.env)) return "`server.env` must be an object";
    if (!Object.entries(server.env).every(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === "string" && !value.includes("\0"))) {
      return "`server.env` must have variable names and strings without NUL";
    }
  }
  const duration = (value: unknown, min: number): boolean => typeof value === "number" && Number.isInteger(value) && value >= min && value <= 2147483647;
  if (server.idleStopMs !== undefined && !duration(server.idleStopMs, 0)) return "`server.idleStopMs` must be an integer in 0..2147483647";
  if (server.ready !== undefined) {
    if (server.ready === null || typeof server.ready !== "object" || Array.isArray(server.ready)) return "`server.ready` must be an object";
    if (server.ready.line !== undefined && (typeof server.ready.line !== "string" || server.ready.line.length === 0 || server.ready.line.length > 4000)) return "`server.ready.line` must be a non-empty string up to 4000 characters";
    if (server.ready.timeoutMs !== undefined && !duration(server.ready.timeoutMs, 1)) return "`server.ready.timeoutMs` must be an integer in 1..2147483647";
  }
  return undefined;
}

/**
 * Whether a request path names a file the app may serve.
 *
 * Rejects anything that could leave the app's own directory. Two checks, because this is
 * the one function standing between a URL and the filesystem: the segments are inspected
 * before they are joined, and the joined result is compared against the directory after
 * `realpath`, which is what catches a symlink pointing outward.
 *
 * `undefined` for a path that is refused; the caller answers 404 rather than explaining,
 * because "that file exists but is not yours" is a fact an attacker would like to have.
 */
export function appRelativePath(raw: string): string | undefined {
  // A leading slash or an absolute path is not relative, and `..` in any position is an
  // attempt to leave. Backslashes are separators on Windows and ordinary characters
  // here, so a name containing one is simply refused rather than quietly normalised.
  if (raw.startsWith("/") || raw.includes("\\") || raw.includes("\0")) return undefined;
  const parts = raw.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.some((part) => part === "..")) return undefined;
  if (parts.length === 0) return undefined;
  // `.jj` is the repository the artifacts are committed to; serving it would leak the
  // history of everything in the conversation, not just the app.
  if (parts.some((part) => part === ".jj" || part === ".git")) return undefined;
  return parts.join("/");
}

/**
 * The absolute path of a file inside an app directory, or `undefined`.
 *
 * `realpath` on both sides is what makes this robust against symlinks: a link inside the
 * app that points at `/etc/passwd` resolves outside the directory and is refused, where a
 * plain `path.join` comparison would have allowed it.
 */
export function resolveAppFile(appDir: string, relative: string): string | undefined {
  const safe = appRelativePath(relative);
  if (safe === undefined) return undefined;
  const candidate = path.resolve(appDir, safe);
  let realFile: string;
  let realDir: string;
  try {
    realFile = fs.realpathSync(candidate);
    realDir = fs.realpathSync(appDir);
  } catch {
    return undefined;
  }
  if (realFile !== realDir && !realFile.startsWith(realDir + path.sep)) return undefined;
  return realFile;
}

/** The directory of one app inside a conversation, if it really is an app. */
export function appDirOf(conversationDir: string, appName: string): string | undefined {
  const safe = appRelativePath(appName);
  // One segment only: an app is a directory of a conversation, not a nested path.
  if (safe === undefined || safe.includes("/")) return undefined;
  const dir = path.join(conversationDir, safe);
  try {
    const real = fs.realpathSync(dir);
    if (!real.startsWith(fs.realpathSync(conversationDir) + path.sep)) return undefined;
    if (!fs.statSync(real).isDirectory()) return undefined;
    if (!fs.statSync(path.join(dir, APP_MANIFEST)).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return dir;
}

/** Primary-origin static apps must never expose backend files, even for an invalid server block. */
export function staticAppDirOf(conversationDir: string, appName: string): string | undefined {
  const dir = appDirOf(conversationDir, appName);
  return dir !== undefined && !Object.hasOwn(appManifest(dir), "server") ? dir : undefined;
}

/** Read an app's manifest, tolerating a file that is absent, empty or not JSON. */
function readManifest(appDir: string, id: string): AppEntry {
  let manifest: AppManifest = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(appDir, APP_MANIFEST), "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      manifest = parsed as AppManifest;
    }
  } catch {
    // A manifest that does not parse is still a marker: the directory is an app, it just
    // has nothing to say about itself. Refusing it would make a typo into an outage.
  }
  return {
    id,
    name: typeof manifest.name === "string" && manifest.name !== "" ? manifest.name : id,
    description: typeof manifest.description === "string" ? manifest.description : "",
    path: manifest.path === undefined && manifest.server === undefined ? id : validAppPath(manifest.path) ? manifest.path : "",
    server: manifest.server !== undefined && serverProblem(manifest.server) === undefined,
  };
}

/**
 * Why an app cannot be published, or `undefined` if it can.
 *
 * The index shows this instead of a bare "not an app": a directory with an `app.json` that is
 * missing `path` is somebody halfway through writing one, and "add a `path`" is a different
 * fact from "there is no app here".
 */
export function appProblem(conversationDir: string, id: string): string | undefined {
  const dir = appDirOf(conversationDir, id);
  if (dir === undefined) return undefined;
  const manifest = appManifest(dir);
  if ((manifest.path !== undefined || manifest.server !== undefined) && !validAppPath(manifest.path)) {
    return `\`${APP_MANIFEST}\` has no usable \`path\` (one segment, letters/digits/._-, not starting with a dot)`;
  }
  const address = manifest.path ?? id;
  if (appCandidates(conversationDir).filter((app) => app.path === address).length > 1) return `duplicate app path: ${address}`;
  const problem = serverProblem(manifest.server);
  if (problem !== undefined) return problem;
  return undefined;
}

/**
 * Every app in a conversation, sorted by id so the index does not reshuffle between loads.
 *
 * Unreadable entries are skipped rather than thrown: one app with a permissions problem
 * must not take the index down with it.
 */
function appCandidates(conversationDir: string): AppEntry[] {
  try {
    return fs.readdirSync(conversationDir).sort().flatMap((name) => {
      const dir = appDirOf(conversationDir, name);
      if (!dir) return [];
      const entry = readManifest(dir, name);
      return entry.path === "" ? [] : [entry];
    });
  } catch { return []; }
}

export function appsIn(conversationDir: string): AppEntry[] {
  const candidates = appCandidates(conversationDir);
  const counts = new Map<string, number>();
  for (const app of candidates) counts.set(app.path, (counts.get(app.path) ?? 0) + 1);
  return candidates.filter((app) => counts.get(app.path) === 1 &&
    serverProblem(appManifest(path.join(conversationDir, app.id)).server) === undefined);
}

/** The app a conversation publishes at a URL segment, if exactly one does. */
export function appByPath(conversationDir: string, segment: string): AppEntry | undefined {
  return appsIn(conversationDir).find((app) => app.path === segment);
}

/**
 * Read an app's `app.json`, or an empty manifest if it is absent or unreadable.
 *
 * Separate from `appsIn` because the *policy* questions ("may this app start a turn") are
 * asked on a path where the answer must never be "guess".
 */
export function appManifest(appDir: string): AppManifest {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(appDir, APP_MANIFEST), "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as AppManifest;
    }
  } catch {
    // A manifest that does not parse simply has nothing to say.
  }
  return {};
}

/**
 * The content type for a file an app serves.
 *
 * A table rather than `mime-types`, for the reason `artifacts.ts` gives about images: the
 * answer decides what a browser *does* with the bytes. Three of these are load-bearing and
 * are the reason this is not `application/octet-stream` for everything:
 *
 *   `.js`   — a module script is refused unless it is a JavaScript MIME type.
 *   `.wasm` — `WebAssembly.instantiateStreaming` is refused unless it is `application/wasm`;
 *             the fallback is a slow non-streaming compile.
 *   `.json` — apps read their own config with `fetch().json()`.
 *
 * Everything else falls back to `application/octet-stream`, which downloads rather than
 * renders — the safe default for a model file, and the reason a `.gguf` needs no entry.
 */
const APP_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".woff2": "font/woff2",
  ".data": "application/octet-stream",
  ".bin": "application/octet-stream",
};

/** The content type to serve one app file as. */
export function appFileType(file: string): string {
  return APP_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}
