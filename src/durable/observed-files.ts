/**
 * Files the filesystem saw change, so `bash` edits count as artifacts.
 *
 * The transcript can only name a file when a tool call names it, and the tools
 * that do (`write`, `edit`) are one way to change a file among many: `sed -i`, a
 * `cat > file <<EOF`, a formatter, a build. Those leave no path in the entry to
 * derive from — see the note at the top of `artifacts.ts`.
 *
 * So this asks the only witness that cannot be bypassed: the filesystem. Around
 * each turn, note the wall clock before submitting, walk the artifact roots after
 * the turn settles, and keep the files whose mtime is newer than that. No command
 * parsing, no per-tool special cases, and a new way of writing a file is covered
 * the day it is used.
 *
 * What it cannot do is tell a write from an edit: mtime says "changed", nothing
 * more. That is why observed files carry no write/edit counts, and why paths a
 * tool call already named keep the counts the transcript gave them.
 */
import fs from "node:fs/promises";
import path from "node:path";

import { logger } from "../logger.js";

/**
 * One file seen changing, and when.
 *
 * A type alias, not an interface: it is stored inside a pi-durable document, and
 * those accept literals with an implicit index signature — interfaces do not get
 * one.
 */
export type ObservedFile = {
  /** Absolute path, as the walk found it (symlinks not resolved). */
  path: string;
  /** Epoch ms of the modification that made it count. */
  at: number;
};

/** Stop descending after a level finds this many changes. */
export const OBSERVED_MAX_PER_SCAN = 400;

/** Most files one conversation keeps. Older observations fall off the end. */
export const OBSERVED_MAX_PER_CONVERSATION = 200;

/**
 * Directories never worth walking: dependency trees and version-control internals
 * are neither written by hand nor interesting as artifacts, and together they are
 * most of the file count under a working directory.
 */
const SKIP_DIRS = new Set(["node_modules", ".git", ".jj"]);

/**
 * Files this bridge writes itself, so they would otherwise appear as artifacts of
 * every conversation: the database (one WAL write per message), our logs, our pid
 * file. Matched on the base name at any depth, because the roots are not fixed.
 */
const SKIP_NAMES = new Set([
  "bridge.sqlite",
  "bridge.sqlite-wal",
  "bridge.sqlite-shm",
  "bridge-durable.log",
  "bridge-restart.log",
  ".start-bridge.pid",
]);

/** Both arguments are absolute and normalized once, not per comparison. */
function under(file: string, root: string): boolean {
  return file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** Read one directory incrementally. It may disappear or become unreadable mid-walk. */
async function* entries(dir: string) {
  try {
    yield* await fs.opendir(dir);
  } catch {
    // As for a missing file, keep walking the rest of the tree.
  }
}

/** Directories the walk refuses to descend into, by base name. */
function skipped(name: string): boolean {
  return SKIP_DIRS.has(name) || SKIP_NAMES.has(name);
}

/** Stats in flight at once. Enough to hide latency, few enough not to swamp IO. */
const STAT_CONCURRENCY = 64;

/**
 * Files under `roots` with an mtime at or after `since`.
 *
 * Symlinks are not followed: a link to a directory inside the same root would
 * report every file twice under two spellings, and a link out of the roots is
 * not ours to serve anyway.
 *
 * Stream directory entries and batch stats across directory boundaries. A single
 * breadth-first level can have 100,000 files, even when none of them changed.
 */
export async function filesChangedSince(
  roots: readonly string[],
  since: number,
  options: { max?: number; skip?: readonly string[]; allow?: readonly string[] } = {},
): Promise<ObservedFile[]> {
  const max = options.max ?? OBSERVED_MAX_PER_SCAN;
  const skips = (options.skip ?? []).map((dir) => path.resolve(dir));
  const allow = (options.allow ?? []).map((dir) => path.resolve(dir));
  const found: ObservedFile[] = [];
  const candidates: string[] = [];

  async function flush(): Promise<void> {
    const times = await Promise.all(candidates.map(async (file) => {
      try {
        return (await fs.stat(file)).mtimeMs;
      } catch {
        return undefined; // disappeared between listing and stat
      }
    }));
    for (const [index, time] of times.entries()) {
      if (time !== undefined && time >= since) found.push({ path: candidates[index]!, at: Math.round(time) });
    }
    candidates.length = 0;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  // Overlapping roots (e.g. the workspace and its artifacts directory) are
  // already on the first frontier. Don't walk the nested one a second time.
  const initial = new Set(roots.map((root) => path.resolve(root)));
  let frontier = [...initial];
  while (frontier.length > 0 && found.length < max) {
    const next: string[] = [];
    for (const dir of frontier) {
      for await (const entry of entries(dir)) {
        if (skipped(entry.name)) continue;
        const full = path.join(dir, entry.name);
        // Under a skipped root, traverse only the ancestors of the allowed
        // conversation directory and its contents, never its siblings.
        if (skips.some((root) => under(full, root)) &&
            !allow.some((own) => under(full, own) || (entry.isDirectory() && under(own, full)))) continue;
        if (entry.isDirectory()) {
          if (!initial.has(full)) next.push(full);
        } else if (entry.isFile()) {
          candidates.push(full);
          if (candidates.length === STAT_CONCURRENCY) await flush();
        }
      }
    }
    if (candidates.length) await flush();
    // Finish the entire level before stopping: a newer screenshot may be in
    // the final batch, and traversal order says nothing about modification time.
    if (found.length >= max) {
      logger.warn(`[observed] ${found.length} files changed since the turn started; not walking further`);
      break;
    }
    frontier = next;
  }

  found.sort((a, b) => b.at - a.at);
  return found;
}

/**
 * Add observations to what a conversation already knows.
 *
 * Newest first, deduplicated on the path, capped. Called with one turn's finds,
 * so a file changed five times in five turns stays one entry with the latest
 * time rather than five rows in the drawer.
 */
export function mergeObserved(
  existing: readonly ObservedFile[] | undefined,
  fresh: readonly ObservedFile[],
  max = OBSERVED_MAX_PER_CONVERSATION,
): ObservedFile[] {
  const byPath = new Map<string, ObservedFile>();
  for (const file of existing ?? []) byPath.set(file.path, file);
  for (const file of fresh) {
    const previous = byPath.get(file.path);
    byPath.set(file.path, previous && previous.at > file.at ? previous : file);
  }
  return [...byPath.values()].sort((a, b) => b.at - a.at).slice(0, max);
}
