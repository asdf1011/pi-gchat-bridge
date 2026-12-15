/**
 * Artifacts: the files a conversation wrote or edited.
 *
 * **Derived, not recorded.** Every `write` and `edit` tool call is already a
 * durable entry with the path in its arguments, so the transcript is the ledger:
 * nothing has to be written per tool call, there is no second list to keep in
 * sync, and conversations that predate this file already have their artifact
 * lists. On this store that is 19 artifacts for the largest conversation, found
 * in ~120 ms including opening the database read-only.
 *
 * What that costs, stated up front so it is not a surprise later: a change made
 * through `bash` (`sed -i`, a `>` redirect, a build writing into `dist/`) leaves
 * no artifact *here*, because the tool call does not say which files it touched.
 * Those come from the other half of the ledger — the filesystem walk around each
 * turn in `observed-files.ts`, merged in by `mergeArtifacts` below. The two are
 * combined rather than replaced: a tool call is exact and counted, a walk is
 * complete and uncounted.
 *
 * Paths are the other half of the problem. The same file shows up under two
 * spellings in this deployment (`/workspace/pi-chat-bridge/...` is a symlink to
 * `/workspace/pi-gchat-bridge/...`), so grouping is done on the resolved path
 * while the URL and the display use the path as written. Without that, one file
 * becomes two artifacts and the viewer opens whichever spelling it happened to
 * index last.
 */
import fs, { existsSync } from "node:fs";
import path from "node:path";

import type { ConversationOverrides } from "./artifact-overrides-doc.js";
import type { ObservedFile } from "./observed-files.js";

/** The slice of an entry this module reads. Structural, so tests need no harness. */
export interface ArtifactEntryLike {
  id?: number;
  model?: readonly ArtifactMessageLike[];
}

export interface ArtifactMessageLike {
  content?: string | readonly ArtifactBlockLike[];
}

export interface ArtifactBlockLike {
  type?: string;
  name?: string;
  arguments?: unknown;
}

/** One file a conversation touched, keyed for a URL. */
export interface ArtifactFile {
  /** URL key: the path relative to its root, POSIX separators. */
  key: string;
  /** Absolute, symlink-resolved root the file was found under. */
  root: string;
  /** Absolute path as the tool call wrote it (symlinks NOT resolved). */
  path: string;
  /** How many `write` calls produced it. */
  wrote: number;
  /** How many `edit` calls changed it. */
  edited: number;
  /** Newest entry that touched it, so a view can link back to the turn. */
  entryId?: number;
}

/** Tool names that name the file they change. Anything else is invisible here. */
const WRITING_TOOLS = new Set(["write", "edit"]);

/**
 * Cap on what one artifact request may read. Larger files are truncated rather
 * than refused: a 10 MB log is still worth seeing the beginning of.
 */
export const DEFAULT_MAX_ARTIFACT_BYTES = 1024 * 1024;

/**
 * Roots a request may serve from, in order of preference.
 *
 * `BRIDGE_ARTIFACT_ROOTS` (colon-separated) overrides; otherwise the agent's
 * working directory and the agent config dir. Both are needed: this deployment
 * edits files in `PI_CWD` *and* in the agent config directory (`AGENTS.md`), and
 * a root list of just `PI_CWD` would silently hide the latter.
 */
export function artifactRoots(
  cwd: string,
  agentDir: string,
  extra: readonly string[] = [],
  excluding: readonly string[] = [],
): string[] {
  const configured = (process.env.BRIDGE_ARTIFACT_ROOTS ?? "")
    .split(":")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  // Deployment-configured roots win, but `extra` is appended either way: the
  // artifact repository is created by this process, so it has to be servable
  // regardless of how the roots were configured.
  const roots = [...(configured.length > 0 ? configured : [cwd, agentDir]), ...extra];
  const seen = new Set<string>();
  const out: string[] = [];
  // `excluding` is for churn that is not the conversation's: the bridge's own state and the
  // deploy tree. Subtracting a directory rather than dropping the root it sits in, because the
  // root is where the conversation writes — `/workspace` holds both the deploy tree and every
  // file a turn might produce, so the fix is to subtract, not to give up on the root.
  const excluded = excluding
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => canonicalPath(path.resolve(entry)));
  const under = (root: string): boolean =>
    excluded.some((skip) => root === skip || root.startsWith(skip + path.sep));
  for (const root of roots) {
    const canonical = canonicalPath(path.resolve(root));
    if (under(canonical)) continue;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(canonical);
  }
  return out;
}

/**
 * Resolve symlinks where possible, and fall back to resolving the parent.
 *
 * A file that has since been deleted still needs a stable key — a conversation's
 * artifact list must not lose entries because the temporary file it wrote is
 * gone — so a failed `realpath()` on the leaf is not fatal.
 */
export function canonicalPath(target: string): string {
  const absolute = path.resolve(target);
  try {
    return fs.realpathSync(absolute);
  } catch {
    // Fall through: the leaf may be gone, or be a dangling symlink.
  }
  try {
    return path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute));
  } catch {
    return absolute;
  }
}

/** True when `candidate` is strictly inside `root` (not root itself). */
export function isInsideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * The URL key for one path, relative to the longest root that contains it.
 *
 * Longest wins so nested roots (`PI_CWD` and a repo inside it) produce the
 * shortest, most readable key rather than an ambiguous one. A path outside every
 * root returns `undefined`: it is not an artifact this deployment will serve.
 */
export function artifactKeyFor(
  filePath: string,
  roots: readonly string[],
): { root: string; key: string } | undefined {
  const canonical = canonicalPath(filePath);
  let best: { root: string; key: string } | undefined;
  for (const root of roots) {
    if (!isInsideRoot(root, canonical)) continue;
    if (best && best.root.length >= root.length) continue;
    const key = path.relative(root, canonical).split(path.sep).join("/");
    best = { root, key };
  }
  return best;
}

/** The file path a tool call named, if it named one. */
function toolPath(block: ArtifactBlockLike): string | undefined {
  if (block.type !== "toolCall") return undefined;
  if (typeof block.name !== "string" || !WRITING_TOOLS.has(block.name)) return undefined;
  const args = block.arguments;
  if (typeof args !== "object" || args === null) return undefined;
  const candidate = (args as { path?: unknown }).path;
  return typeof candidate === "string" && candidate !== "" ? candidate : undefined;
}

/**
 * Every file one conversation touched, in first-touch order.
 *
 * `entries` are expected in commit order, from a paged history walk (not the
 * bounded live-view window). Counting is per tool call, so "wrote once, edited
 * four times" is visible without reading the transcript.
 */
export function deriveArtifacts(
  entries: readonly ArtifactEntryLike[],
  roots: readonly string[],
): ArtifactFile[] {
  const byCanonical = new Map<string, ArtifactFile>();
  for (const entry of entries) {
    for (const message of entry.model ?? []) {
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content) {
        const named = toolPath(block);
        if (named === undefined) continue;
        const keyed = artifactKeyFor(named, roots);
        if (keyed === undefined) continue;
        const canonical = canonicalPath(named);
        const existing = byCanonical.get(canonical);
        const isWrite = block.name === "write";
        if (existing) {
          if (isWrite) existing.wrote += 1;
          else existing.edited += 1;
          if (entry.id !== undefined) existing.entryId = entry.id;
          continue;
        }
        byCanonical.set(canonical, {
          key: keyed.key,
          root: keyed.root,
          path: path.resolve(named),
          wrote: isWrite ? 1 : 0,
          edited: isWrite ? 0 : 1,
          ...(entry.id === undefined ? {} : { entryId: entry.id }),
        });
      }
    }
  }
  return [...byCanonical.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * The two ledgers, joined: tool calls first (they carry counts), then files the
 * filesystem saw changing that no tool call named.
 *
 * Anything the transcript already lists keeps its counts and its spelling; the
 * walk only fills the gaps, and only for paths that key inside a root — a file
 * outside them could not be served anyway. An observed file has no counts
 * because a modification time cannot tell a first write from the tenth edit.
 */
export function mergeArtifacts(
  derived: readonly ArtifactFile[],
  observed: readonly ObservedFile[] | undefined,
  roots: readonly string[],
): ArtifactFile[] {
  if (!observed || observed.length === 0) return [...derived];
  const merged = new Map<string, ArtifactFile>();
  for (const file of derived) merged.set(canonicalPath(file.path), file);
  for (const file of observed) {
    const canonical = canonicalPath(file.path);
    if (merged.has(canonical)) continue;
    const keyed = artifactKeyFor(file.path, roots);
    if (keyed === undefined) continue;
    merged.set(canonical, {
      key: keyed.key,
      root: keyed.root,
      path: file.path,
      wrote: 0,
      edited: 0,
    });
  }
  return [...merged.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Only the artifacts that are still on disk.
 *
 * The transcript records what *happened* to a file, so one that was written and then
 * renamed or deleted stays listed for ever. Everything upstream is a record and is
 * right to keep it; the *view* is not, because the list is the allow-list and an entry
 * in it has to be readable. Left in, a renamed screenshot was offered, opened, and
 * answered `unreadable: …` — a link to a 404.
 *
 * Kept apart from `mergeArtifacts` so that function stays pure: it is a join of two
 * ledgers, and a filesystem probe inside it made it untestable with fixtures and made
 * every caller pay for a `stat` it might not want.
 */
export function presentArtifacts(files: readonly ArtifactFile[]): ArtifactFile[] {
  return files.filter((file) => existsSync(file.path));
}

/**
 * The list after the conversation's own additions and removals.
 *
 * Applied last, because an override is the one entry nothing else can argue with: an
 * `add` is a path something inferred *should* have found and did not, so it matters
 * only if it survives the merge; a `remove` is a decision, so it wins over a tool call,
 * a walk, and a later `add` alike.
 *
 * An addition is filtered rather than trusted. It has to key inside a root — the list is
 * the allow-list the viewer reads from, so an entry in it has to be servable — and it has
 * to exist, for the same reason `presentArtifacts` drops a file that was renamed: an entry
 * that answers `unreadable` is a link to a 404.
 *
 * Counts are zero on an addition, like an observed file's: a path somebody named says
 * nothing about how many times it was written. `entryId` is absent for the same reason —
 * there is no turn to link back to.
 */
export function applyOverrides(
  files: readonly ArtifactFile[],
  overrides: ConversationOverrides | undefined,
  roots: readonly string[],
): ArtifactFile[] {
  if (!overrides || (overrides.add.length === 0 && overrides.remove.length === 0)) return [...files];
  const gone = new Set(overrides.remove.map((entry) => canonicalPath(entry.path)));
  const merged = new Map<string, ArtifactFile>();
  for (const file of files) {
    const canonical = canonicalPath(file.path);
    if (gone.has(canonical)) continue;
    merged.set(canonical, file);
  }
  // Oldest first, so a file added, removed, and added again ends up where the last
  // addition put it and is not skipped by the `has` check below.
  for (const entry of [...overrides.add].sort((a, b) => a.at - b.at)) {
    const keyed = artifactKeyFor(entry.path, roots);
    if (keyed === undefined) continue; // outside every root: not ours to serve
    const canonical = canonicalPath(entry.path);
    if (gone.has(canonical)) continue;
    if (merged.has(canonical)) continue; // derived already; keep its counts
    if (!existsSync(entry.path)) continue; // renamed or deleted since it was named
    merged.set(canonical, { key: keyed.key, root: keyed.root, path: entry.path, wrote: 0, edited: 0 });
  }
  return [...merged.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Why a path cannot be added, or `undefined` when it can.
 *
 * Checked on the way *in* — before anything is stored — rather than only on the way
 * out, so a refusal is a tool result the model can act on ("that is outside the
 * artifacts root") instead of a file that silently never appears.
 *
 * The conversation-directory rule is the one that matters: the per-conversation
 * directories live inside the artifacts root, so without it a conversation could add
 * another conversation's files to its own list and then comment on them.
 */
export function additionRefusal(
  candidate: string,
  conversationId: number,
  roots: readonly string[],
  artifactsDir: string | undefined,
): string | undefined {
  const named = candidate.trim();
  if (named === "") return "no path given";
  if (!path.isAbsolute(named)) return "the path has to be absolute";
  const canonical = canonicalPath(named);
  if (artifactKeyFor(canonical, roots) === undefined) {
    return `outside the directories a conversation may serve (${roots.join(", ")})`;
  }
  if (artifactsDir !== undefined && artifactsDir !== "") {
    const base = canonicalPath(path.join(artifactsDir, "conversation"));
    if (isInsideRoot(base, canonical)) {
      const [owner] = path.relative(base, canonical).split(path.sep);
      if (owner !== undefined && owner !== String(conversationId)) {
        return "that file belongs to another conversation";
      }
    }
  }
  if (!existsSync(canonical)) return "no such file";
  return undefined;
}

export interface ReadArtifactOptions {
  /** Bytes to read at most. Defaults to `DEFAULT_MAX_ARTIFACT_BYTES`. */
  maxBytes?: number;
  /** Applied to the text on the way out. The viewer bypasses the harness, so redaction is the caller's job. */
  redact?: (text: string) => string;
}

export interface ArtifactContent {
  /** UTF-8 text, truncated and/or redacted. Empty for a binary file. */
  content: string;
  /** Size on disk in bytes. */
  size: number;
  /** True when the file was longer than `maxBytes`. */
  truncated: boolean;
  /** True when the file looks binary; `content` is then empty. */
  binary: boolean;
  /** What the path resolved to, after symlinks. */
  resolved: string;
}

/**
 * Read one artifact, refusing anything that escaped its root.
 *
 * The containment check is repeated here rather than trusted from `deriveArtifacts`:
 * between listing and reading, a path component can be swapped for a symlink
 * pointing at `/etc/shadow`. `realpath()` then puts it outside the root and the
 * read fails, which is the whole reason this is not just `readFileSync`.
 */
export function readArtifact(file: ArtifactFile, options: ReadArtifactOptions = {}): ArtifactContent {
  const { bytes, size } = readBytes(file, options.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES);

  // A NUL in the first block is the classic cheap binary test and the one that
  // matters here: the viewer renders text, so anything else is reported rather
  // than served as mojibake.
  const binary = bytes.subarray(0, 8192).includes(0);
  if (binary) {
    return { content: "", size, truncated: false, binary: true, resolved: canonicalPath(file.path) };
  }

  const text = bytes.toString("utf8");
  return {
    content: options.redact ? options.redact(text) : text,
    size,
    truncated: size > bytes.length,
    binary: false,
    resolved: canonicalPath(file.path),
  };
}

/**
 * The raw bytes of one artifact, refusing anything that escaped its root.
 *
 * Split out of `readArtifact` because an image is not text: decoding a PNG as UTF-8
 * and re-encoding it gives mojibake, and the viewer's job with a picture is to hand
 * the browser the bytes unchanged. Both paths share this containment check, which is
 * the part that must not be duplicated and kept in step by hand.
 *
 * `size` is the file's size on disk, so a caller can say what it did not read when
 * the cap bit; `bytes.length` is what came back.
 */
export function readArtifactBytes(
  file: ArtifactFile,
  options: { maxBytes?: number } = {},
): { bytes: Buffer; size: number; resolved: string } {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  return { ...readBytes(file, maxBytes), resolved: canonicalPath(file.path) };
}

/** The read itself: containment, then a capped `read` loop. Shared by both readers. */
function readBytes(file: ArtifactFile, maxBytes: number): { bytes: Buffer; size: number } {
  const resolved = canonicalPath(file.path);
  if (!isInsideRoot(file.root, resolved)) {
    throw new Error(`${file.key} resolves outside its root (${file.root})`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) throw new Error(`${file.key} is not a file`);

  const toRead = Math.min(stat.size, maxBytes);
  const buffer = Buffer.alloc(toRead);
  const handle = fs.openSync(resolved, "r");
  let read = 0;
  try {
    while (read < toRead) {
      const chunk = fs.readSync(handle, buffer, read, toRead - read, read);
      if (chunk === 0) break;
      read += chunk;
    }
  } finally {
    fs.closeSync(handle);
  }
  return { bytes: buffer.subarray(0, read), size: stat.size };
}

/**
 * Whether a file should be offered as a rendered document by default.
 *
 * Deliberately a short allow-list rather than sniffing: serving the wrong thing
 * as HTML is the one mistake this viewer cannot afford, and an extension check
 * is a decision, not a guess.
 */
export function isMarkdown(key: string): boolean {
  const extension = path.extname(key).toLowerCase();
  return extension === ".md" || extension === ".markdown";
}

/**
 * The image types this viewer will draw, with the content type to serve them as.
 *
 * An allow-list of **extensions**, for the same reason as `isMarkdown`: the answer
 * decides a `Content-Type`, and a content type decides whether a browser parses the
 * bytes as a document. SVG is deliberately absent — an SVG is a document, it can
 * carry `<script>` and `<foreignObject>`, and serving one inline from this origin
 * would be the HTML problem wearing a picture's clothes. Downloading it still works;
 * drawing it does not.
 *
 * The type is derived from the name, not sniffed from the bytes, so a PNG called
 * `logo.svg` is served as `image/svg+xml` and refused — the extension is what a
 * person reads, and the viewer should not be more credulous than they are.
 */
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
};

/**
 * The content type to serve an image artifact as, or `undefined` for anything that
 * is not a drawable image.
 *
 * Extension-based on purpose. `undefined` means "not an image", which is not the
 * same as "not a file": the caller still serves it, just as text or a download.
 */
export function imageTypeOf(key: string): string | undefined {
  return IMAGE_TYPES[path.extname(key).toLowerCase()];
}

/**
 * Whether this artifact is a PDF, which the viewer renders a page at a time.
 *
 * A PDF is *not* an image: it has pages, and a page has to be rasterised before it can
 * be drawn or commented on. The renderer is in `web/pdf.ts`, and this predicate exists
 * here because the artifact *list* needs the answer too — a row says "pdf" so a reader
 * knows what opens, and the drawer decides from the same fact whether to ask for a
 * page rather than the file itself.
 *
 * Extension-based, like every other type decision in this file: the name is what a
 * person reads, and a `.pdf` that is not a PDF fails at the renderer with a reason.
 */
export function isPdf(key: string): boolean {
  return path.extname(key).toLowerCase() === ".pdf";
}

/**
 * The audio types this viewer will play, with the content type to serve them as.
 *
 * An allow-list of **extensions**, exactly like `IMAGE_TYPES` and for the same reason:
 * the answer decides a `Content-Type`, and a content type decides what a browser does
 * with the bytes. Every entry here is a format a browser can play natively, so the
 * player needs no decoder of its own — a `.flac` or `.ogg` is deliberately absent
 * because support for them is not uniform, and a file this viewer lists but cannot
 * play is worse than one it never claimed.
 *
 * `audio/wav` rather than `audio/wave` or `audio/x-wav`: `audio/wav` is the registered
 * type now, and the `x-` spelling pushes some browsers into a download.
 */
const AUDIO_TYPES: Readonly<Record<string, string>> = {
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".weba": "audio/webm",
};

/**
 * The content type to serve an audio artifact as, or `undefined` for anything that is
 * not playable audio.
 *
 * Extension-based on purpose, like every other type decision in this file: the name is
 * what a person reads, and an `.mp3` that is not one fails at the demuxer with a reason.
 * `undefined` means "not audio", which is not the same as "not a file": the caller
 * still serves it, as text or as a download.
 */
export function audioTypeOf(key: string): string | undefined {
  return AUDIO_TYPES[path.extname(key).toLowerCase()];
}
