/**
 * Entries: what a conversation has said, read forward from a cursor.
 *
 * The primitive every surface reads through — the painter most of all — and it lives on its own
 * now that the shadow pass it was written for is gone. Two rules are load-bearing, both about the
 * unit:
 *
 *   - a surface shows **entries**, not transcript messages. One entry can hold several messages (a
 *     turn's text and its image, an answer split across blocks) and must still become one message
 *     out, so messages are grouped by entry id and the last of each group is kept.
 *   - reading stops as soon as the cursor is passed, working back from the newest. A bridge that is
 *     nearly caught up therefore reads one short page, and one that is far behind finds out
 *     quickly — which is what lets a caller decide "adopt instead of replay" (a cursor beyond the
 *     page budget means the gap is bigger than anything worth painting).
 */
import { logger } from "../logger.js";

/** One transcript message, as the seam reports it. Structural, so this needs no host. */
export interface MessageLike {
  role: "user" | "assistant";
  text: string;
  at?: number;
  entryId?: number;
  /** The surface that produced it, when stamped at submit time. Absent means unknown. */
  origin?: string;
  /**
   * Images attached to this message, in order. Bytes are never here — the pair `(entryId, index)`
   * is what the image route takes — so a reader only learns that pictures exist and what type they
   * are.
   *
   * Declared because without it this field was silently shed on the way through: the host attaches
   * it, `EntryRef` did not carry it, and the web UI drew an empty bubble for a message that was
   * only a picture. A field nobody names is a field a structural copy drops.
   */
  images?: readonly { mimeType: string }[];
}

/** One entry, ready to hand to a surface. */
export interface EntryRef {
  conversationId: number;
  entryId: number;
  /** The entry's last message is the one a surface renders. */
  role: "user" | "assistant";
  text: string;
  at?: number;
  /** Who produced it; absent when nothing stamped it (a turn's intermediate messages). */
  origin?: string;
  /**
   * Images attached to the rendered message, in order — enough to draw placeholders and fetch each
   * one by `(entryId, index)`. Carried through from the transcript rather than looked up later,
   * because "this message has a picture" is a fact only the entry knows.
   */
  images?: readonly { mimeType: string }[];
}

/** One page-walk's worth of entries after a cursor. */
export interface EntryWindow {
  /** Entries in ascending order, grouped by entry id. */
  entries: EntryRef[];
  /** Highest entry id seen, or `0` for a conversation with nothing in it. */
  newest: number;
  /** False when the cursor was never reached — the pages ran out first. */
  reachedCursor: boolean;
}

export interface EntriesDeps {
  /** A page of messages, newest last; `offset` counts back from the newest. */
  history(conversationId: number, limit: number, offset: number): Promise<readonly MessageLike[] | undefined>;
}

/** Read entries after `cursor`, newest page first. */
export async function entriesAfter(
  deps: EntriesDeps,
  conversationId: number,
  cursor: number,
  options: { pageSize?: number; maxPages?: number } = {},
): Promise<EntryWindow> {
  const pageSize = options.pageSize ?? 50;
  const maxPages = options.maxPages ?? 10;
  const byEntry = new Map<number, EntryRef>();
  let newest = 0;
  let reachedCursor = false;

  for (let page = 0; page < maxPages; page += 1) {
    const messages = await deps.history(conversationId, pageSize, page * pageSize);
    if (!messages || messages.length === 0) {
      reachedCursor = true; // ran out of transcript: everything there is, is in hand
      break;
    }
    // A *short* page is also the end of the transcript: pages are counted back from the newest, so
    // fewer messages than asked for means the beginning was reached. Without this, a conversation
    // with three entries and a page size of 200 looks like it might have more, and callers report a
    // gap that does not exist.
    const exhausted = messages.length < pageSize;
    for (const message of messages) {
      if (message.entryId === undefined) continue;
      if (message.entryId > newest) newest = message.entryId;
      if (message.entryId <= cursor) reachedCursor = true;
      // The *last* message of an entry wins: that is the answer for an assistant entry, and it
      // carries the origin the prompt or answer was stamped with.
      byEntry.set(message.entryId, {
        conversationId,
        entryId: message.entryId,
        role: message.role,
        text: message.text,
        ...(message.at === undefined ? {} : { at: message.at }),
        ...(message.origin === undefined ? {} : { origin: message.origin }),
        ...(message.images === undefined ? {} : { images: message.images }),
      });
    }
    if (exhausted) {
      reachedCursor = true;
      break;
    }
    if (reachedCursor) break;
  }

  // Filtered here rather than by every caller: the function is called "after a cursor" and both
  // callers want exactly that. The ones at or below it are still *read* (that is how the cursor is
  // recognised), but they are not entries this window is reporting.
  const entries = [...byEntry.values()]
    .filter((entry) => entry.entryId > cursor)
    .sort((a, b) => a.entryId - b.entryId);
  return { entries, newest, reachedCursor };
}


/** One page-walk backwards from an entry: what came before it. */
export interface EntryPrefix {
  /** Entries in ascending order, grouped by entry id — the newest `limit` before `before`. */
  entries: EntryRef[];
  /**
   * True when the walk reached the beginning of the transcript **and this window holds all of it**.
   *
   * This is the flag a reader paging backwards actually needs: "there is nothing older" is a
   * different statement from "this page was short", and a surface offering "show earlier" has to
   * know which one it is looking at.
   *
   * It is a conjunction, not the walk's own "I saw the oldest page" fact. A conversation can be
   * read to its beginning and still not be all here: the messages *are* entries, and one entry's
   * later messages can be beyond the walk budget while the entry's own id counts as held — see the
   * note in `entriesBefore`. Answering `true` in that case tells a paging surface there is nothing
   * above a window that is missing its oldest row, and it puts "Start of conversation" under a
   * conversation that is not at its start.
   */
  atStart: boolean;
  /**
   * True when the backwards walk stopped before the beginning of the transcript.
   *
   * The same question as `atStart` asked of the log rather than of the window, and reported
   * separately because the two disagree in exactly the case that matters: a window can be missing
   * the oldest entry it *should* hold (its later messages fell outside the page budget) while the
   * walk itself did reach the beginning. A reader that wants the row above the oldest one it holds
   * must page again on this flag, not on `atStart`.
   */
  reachedStart: boolean;
}

/**
 * Read entries *before* a given one, newest last.
 *
 * The forward read is a prefix of an append-only log, which is why a cursor works. This is the same
 * log read the other way, and it needs one thing the forward read does not: a place to stop, because
 * "everything before X" grows without bound as X moves back.
 *
 * Walks from the newest page, dropping anything at or after `before`, until it has `limit` entries
 * or runs out — so the cost is bounded by the pages it visits, not by the age of the conversation.
 */
export async function entriesBefore(
  deps: EntriesDeps,
  conversationId: number,
  /**
   * The anchor. `0` means "no anchor" — the newest page, which is what a surface paints first and
   * cannot express with a cursor: the forward read starts at the oldest and works up.
   */
  before: number,
  options: { pageSize?: number; maxPages?: number } = {},
): Promise<EntryPrefix> {
  const limit = options.pageSize ?? 50;
  const maxPages = options.maxPages ?? 10;
  const anchor = before === 0 ? Number.POSITIVE_INFINITY : before;
  const byEntry = new Map<number, EntryRef>();
  let reachedStart = false;
  // Entries the walk found and then left out of what it returns, because the budget ran out first.
  let heldBack = false;

  // Read past the point where there are enough entries, deliberately.
  //
  // The budget counts entries and the pages count messages, so "I have `limit` entries" does not
  // mean the window can start there: one more page may hold more messages of the *oldest* entry in
  // hand, and stopping early is what made the window begin after a row the reader can see the
  // existence of but not the content of. So the walk continues until either the transcript ends or
  // one full page adds no entry it did not already have — which is the only proof that nothing more
  // precedes it.
  for (let page = 0; page < maxPages; page += 1) {
    const messages = await deps.history(conversationId, limit, page * limit);
    if (!messages || messages.length === 0) {
      reachedStart = true;
      break;
    }
    const before = byEntry.size;
    for (const message of messages) {
      if (message.entryId === undefined) continue;
      if (message.entryId >= anchor) continue;
      // The last message of an entry wins, as in the forward read: that is the answer, and the origin
      // it carries is the surface that asked.
      byEntry.set(message.entryId, {
        conversationId,
        entryId: message.entryId,
        role: message.role,
        text: message.text,
        ...(message.at === undefined ? {} : { at: message.at }),
        ...(message.origin === undefined ? {} : { origin: message.origin }),
        ...(message.images === undefined ? {} : { images: message.images }),
      });
    }
    // A page shorter than asked for is the beginning of the transcript, in the same terms the
    // forward read uses. An *empty* page is the case above, and is what guarantees this terminates.
    if (messages.length < limit) {
      reachedStart = true;
      break;
    }
    // A full page that added nothing new normally means its messages all belong to an entry already
    // in hand, so nothing earlier can add an entry either — except when the page added nothing
    // because it is entirely at or after the anchor. That page is *above* the window, not the same
    // as it, and the walk has to step over it to the rows the anchor is actually asking about.
    if (byEntry.size === before && before > 0) {
      heldBack = true;
      break;
    }
  }

  const entries = [...byEntry.values()].sort((a, b) => a.entryId - b.entryId);
  // The newest `limit` of what was found: a walk that ran past its budget must still answer with
  // the entries nearest the anchor, or "show earlier" would jump.
  const trimmed = entries.slice(Math.max(0, entries.length - limit));
  // `atStart` says this window is the whole of what precedes the anchor, and it is a conjunction of
  // two independent things:
  //
  //   - the walk got to the beginning of the transcript (`reachedStart`); and
  //   - the beginning is actually *in* the window, rather than trimmed off its front.
  //
  // The second is why this is not just `reachedStart`. One entry can hold several messages — a
  // turn'"'"'s text and its picture, an answer split across blocks — so the budget that fills first can
  // be the message one, leaving more entries in hand than the window has room for. When that
  // happens the trim drops the oldest, and a surface told "atStart" would print "Start of
  // conversation" above a row it had skipped. Every message being its own entry makes this the
  // ordinary case in a busy conversation, not a corner: it is how an image pasted into the web UI
  // went missing from its history.
  const oldestFound = entries[0];
  const oldestHeld = trimmed[0];
  const windowIsWhole = oldestFound !== undefined && oldestHeld?.entryId === oldestFound.entryId;
  const atStart = reachedStart && windowIsWhole;
  // `reachedStart` is the walk'"'"'s own answer and is reported unchanged: a caller that wants "there is
  // more above what I hold" reads it, and one that wants "stop offering earlier messages" reads
  // `atStart`. They differ exactly in the case above, where paging again would skip a row.
  return { entries: trimmed, atStart, reachedStart };
}
