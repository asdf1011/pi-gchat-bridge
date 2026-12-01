import { ChatClient, MAX_MESSAGE_CHARS } from "./chat-client.js";
import type { ChatTarget } from "./session-key.js";
import { MARKER_DELAY_MS, PATCH_DEBOUNCE_MS, THINKING_TEXT, TOOL_STATUS_DELAY_MS } from "./constants.js";
import { openTable, toChatMarkdown } from "./chat-markdown.js";
import { toolSummary } from "./shared/tool-line.js";
import { logger } from "./logger.js";

/**
 * Live streaming markers per conversation: the running turn's ReplyStream
 * registers its placeholder here so a steering message (a separate handler
 * invocation) can relocate the placeholder BELOW the steering message. Google
 * Chat orders thread messages by creation time, so without relocation the
 * reply — which now covers the steer — would render above the steering text.
 * Entries are removed when the owning handler finishes.
 */
export const markers = new Map<string, { owner: object; relocate: () => Promise<void> }>();

/**
 * One-line status shown under the stream while a tool is running.
 *
 * The placeholder is PATCHed with `markupSyntax: MARKDOWN`, so this renders as Markdown: a backtick
 * code span for the command, italics for the label. What to *say* comes from `shared/tool-line.ts`,
 * which the web pane's plain-text status row also uses — the sentence is the shared part, the syntax
 * is not.
 */
export function toolStatusLine(toolName: string, args: unknown): string {
  const { label, detail } = toolSummary(toolName, args);
  // No label means the detail *is* a command, and a code span already reads as one: a message that
  // poked at the agent and showed `npm test` says what it is doing without the word in front of it.
  if (!detail) return `_${label}_…`;
  return label ? `_${label}:_ \`${detail}\`` : `\`${detail}\``;
}

/** Opening fence line (``` or ~~~), used to keep chunks inside valid code blocks. */
const FENCE_LINE_RE = /^\s{0,3}(`{3,}|~{3,})/;

/** The still-open fence run at the end of `text`, if any. */
function openFence(text: string): string | undefined {
  let open: string | undefined;
  for (const line of text.split("\n")) {
    const m = FENCE_LINE_RE.exec(line);
    if (!m) continue;
    if (!open) open = m[1];
    else if (m[1][0] === open[0] && m[1].length >= open.length) open = undefined;
  }
  return open;
}

/**
 * Split `text` into Chat's per-message character cap, without losing anything.
 *
 * Cuts at a line boundary where one is available (a hard slice mid-line is what
 * makes a split reply look like two unfinished sentences), and closes/reopens a
 * fenced code block across the cut so the second half isn't rendered as prose.
 *
 * A table gets the same treatment for a different reason: a block can be closed
 * by ending it, but it cannot be re-opened from nothing, so a table cut in half
 * would leave the second half as rows with no header above them — literal pipes,
 * not a table. The header and delimiter rows are therefore repeated at the top of
 * the next chunk (see `openTable`).
 */
export function splitMessage(text: string, max: number = MAX_MESSAGE_CHARS): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max - 1);
    if (cut <= 0) cut = max; // no usable newline — hard cut
    let chunk = rest.slice(0, cut);
    const fence = openFence(chunk);
    // Both are read before the chunk is closed, and a fence wins: a table inside
    // a code block is code, and the block is what has to be carried over.
    const table = fence ? undefined : openTable(chunk);
    if (fence) chunk += `\n${fence}`;
    chunks.push(chunk);
    rest = rest.slice(cut);
    if (rest.startsWith("\n")) rest = rest.slice(1);
    if (fence) rest = `${fence}\n${rest}`;
    // Only if the remainder really continues the table — a cut that lands on the
    // table's last row has already finished it, and repeating a header there
    // would conjure an empty table out of the next chunk's prose.
    if (table && (rest.split("\n", 1)[0] ?? "").includes("|")) {
      rest = `${table.header.join("\n")}\n${rest}`;
    }
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

/**
 * Per-message streaming state: posts a "Thinking…" placeholder, patches it in
 * place as the reply streams in, relocates it below a steering message, and
 * either keeps it as the final answer (default) or replaces it with a fresh
 * Markdown message when done (`replaceOnFinish`, the pre-Oct-2026 behaviour).
 *
 * Both modes send Markdown-syntax PATCHes now (`markupSyntax` in the body —
 * see ChatClient.updateMessage), so the streamed text renders properly.
 *
 * A new instance is created per incoming message. Register it with the
 * conversation key so the steering path can relocate the placeholder, and
 * unregister in a finally block.
 */
/**
 * Post one message to an address, turning a thread *key* into the thread it creates.
 *
 * A conversation is addressed by its chat key, and a key of the form `spaces/S/<threadKey>` names a
 * thread the app opens on its first message: there is no thread resource name to reply into until
 * that message exists. This is the one place that resolves the two, and it returns the address with
 * the name filled in so the caller can reuse it for the rest of the reply — a PATCH, an overflow
 * chunk, a second message. Without that, a keyed conversation's answer posted as a new top-level
 * message and the thread stayed empty (which is what happened to every cron-opened thread).
 */
export async function postMessage(
  client: ChatClient,
  address: ChatTarget,
  text: string,
  opts?: { silent?: boolean },
): Promise<{ messageName: string; address: ChatTarget }> {
  if (address.threadName) {
    return { messageName: await client.createMessage(address.space, text, address.threadName, opts), address };
  }
  if (address.threadKey) {
    const created = await client.createMessageWithThreadKey(address.space, text, address.threadKey);
    return { messageName: created.name, address: { ...address, threadName: created.threadName } };
  }
  return { messageName: await client.createMessage(address.space, text, undefined, opts), address };
}

export class ReplyStream {
  private markerName: string | undefined;
  private markerTimer: NodeJS.Timeout | undefined;
  private patchTimer: NodeJS.Timeout | undefined;
  private toolTimer: NodeJS.Timeout | undefined;
  private statusText: string | undefined;
  private patchChain: Promise<void> = Promise.resolve();
  private relocateChain: Promise<void> = Promise.resolve();
  private readonly owner: object = {};
  private streamed = "";
  /** Post a fresh message with the final answer instead of keeping the patched placeholder. */
  private readonly replaceOnFinish: boolean;
  /**
   * Where the reply goes: a space, plus *either* a thread name *or* a thread key.
   *
   * A thread key is how a thread the app opened is addressed before it has a name — a Chat thread's
   * resource name does not exist until the first message creates it, and an app-keyed thread
   * (`/notify`, every cron job) is created *by* that first message. So the first post carries the key
   * and the response returns the name, which is remembered here for everything after it: a PATCH, an
   * overflow chunk, a relocated placeholder. Without that, a keyed conversation's answer was posted
   * as a new top-level message in the space and the thread it belonged to stayed empty.
   */
  private address: ChatTarget;
  private display: string;

  constructor(
    private client: ChatClient,
    address: ChatTarget,
    display: string,
    opts: { replaceOnFinish?: boolean } = {},
  ) {
    this.address = { ...address };
    this.display = display;
    this.replaceOnFinish = opts.replaceOnFinish ?? true;
  }

  /** The thread a reply belongs to, once it is known. `undefined` means "top level". */
  private get threadName(): string | undefined {
    return this.address.threadName;
  }

  /**
   * Post one message at this address, creating the keyed thread if there is one to create.
   *
   * The single place a message leaves this class, so "which thread" is answered once. A key is
   * resolved to a name on the first post and never sent again.
   */
  private async post(text: string, opts?: { silent?: boolean }): Promise<string> {
    const sent = await postMessage(this.client, this.address, text, opts);
    this.address = sent.address;
    return sent.messageName;
  }

  /** Register in the shared markers map and start the placeholder delay timer. */
  register(sessionKey: string): void {
    markers.set(sessionKey, { owner: this.owner, relocate: () => this.relocate() });
    this.markerTimer = setTimeout(() => {
      void this.ensureMarker().catch((err) => logger.error("[chat] marker failed:", (err as Error).message));
    }, MARKER_DELAY_MS);
  }

  /** Remove this stream's marker registration (only if it still owns it). */
  unregister(sessionKey: string): void {
    if (markers.get(sessionKey)?.owner === this.owner) markers.delete(sessionKey);
  }

  /**
   * Set the streamed text to a whole snapshot and schedule a debounced patch.
   *
   * pi-durable commits the in-flight answer as a complete partial rather than as
   * deltas, so a durable-backed reply uses this instead of `onDelta`. It also
   * makes a retried or rewritten answer recover: the next snapshot replaces the
   * text instead of being appended to it.
   */
  onSnapshot(full: string): void {
    if (full === this.streamed) return;
    this.streamed = full;
    if (this.streamed.length > MAX_MESSAGE_CHARS) return; // stop patching past the cap
    if (!this.patchTimer) this.patchTimer = setTimeout(() => void this.patchNow(), PATCH_DEBOUNCE_MS);
  }

  /** Append a streamed text delta and schedule a debounced patch. */
  onDelta(delta: string): void {
    this.streamed += delta;
    if (this.streamed.length > MAX_MESSAGE_CHARS) return; // stop patching past the cap
    if (!this.patchTimer) this.patchTimer = setTimeout(() => void this.patchNow(), PATCH_DEBOUNCE_MS);
  }

  /** Show the tool status after a short delay (fast tools shouldn't flicker). */
  showTool(toolName: string, args: unknown): void {
    if (this.toolTimer) clearTimeout(this.toolTimer);
    const line = toolStatusLine(toolName, args);
    this.toolTimer = setTimeout(() => {
      this.toolTimer = undefined;
      this.statusText = line;
      void this.patchNow();
    }, TOOL_STATUS_DELAY_MS);
  }

  /** Clear the tool status line when the tool finishes. */
  clearTool(): void {
    if (this.toolTimer) clearTimeout(this.toolTimer);
    this.toolTimer = undefined;
    if (this.statusText) {
      this.statusText = undefined;
      void this.patchNow();
    }
  }

  /** Drop the placeholder (session became busy, or the reply was empty). */
  async abandon(): Promise<void> {
    this.clearTimers();
    // Anything already in flight has to land before the message it patches goes away: a patch that
    // arrives after the delete is a 403 ("permission denied, or the resource doesn't exist"), which
    // is neither, and it is what filled the log once per day. Markers are deleted, not patched.
    await this.patchChain.catch(() => {});
    if (this.markerName) await this.client.deleteMessage(this.markerName).catch(() => {});
  }

  /** Post the final answer: either keep the patched placeholder, or replace it. */
  async finish(final: string): Promise<void> {
    this.clearTimers();
    // The same ordering rule as `abandon`: a queued or in-flight PATCH must settle before this method
    // starts deleting or replacing the message it targets, or the patch arrives at a message that no
    // longer exists and reports it as a permission problem.
    await this.patchChain.catch(() => {});
    // Show the final text (in the placeholder if one exists), then post overflow.
    // Normalise for Chat's renderer *before* splitting, so the splitter sees the text that will
    // actually be posted (headings turned into bold, hard breaks added); `splitMessage` then keeps a
    // fenced block or a table whole across the cut. The client normalises again on the way out (it's
    // idempotent).
    this.streamed = final;
    const chunks = splitMessage(toChatMarkdown(final));

    if (chunks.length === 0) {
      if (this.markerName) await this.client.deleteMessage(this.markerName).catch(() => {});
      return;
    }

    if (this.replaceOnFinish) {
      // Notifications fire on create, not on PATCH, so an "answer is ready" ping
      // means the answer must be a new message — and the placeholder then has to
      // go, leaving a "Message deleted" stub. That stub is the price of the
      // completion ping (there is no other notify-on-update hook with app auth).
      //
      // Post first, delete second: if the create fails, the streamed text is
      // still on screen and we keep the placeholder as the answer instead of
      // losing the reply.
      let posted = false;
      try {
        await this.post(chunks[0] as string);
        posted = true;
      } catch (err) {
        logger.error("[chat] final post failed — keeping the streamed placeholder:", (err as Error).message);
      }
      if (posted) {
        await this.postChunks(chunks, 1, { firstNotifies: false });
        if (this.markerName) await this.client.deleteMessage(this.markerName).catch(() => {});
      } else if (this.markerName) {
        // Fallback: the placeholder becomes the answer (no ping, but no loss).
        await this.patchText(chunks[0]);
        await this.postChunks(chunks, 1, { firstNotifies: false }).catch((e) =>
          logger.error("[chat] overflow post failed:", (e as Error).message),
        );
      }
      this.markerName = undefined;
    } else {
      // In-place: the placeholder becomes the answer. Markdown survives the
      // PATCH now, so there's no delete+recreate and no "Message deleted" stub.
      let start = 0;
      if (this.markerName) {
        if (await this.patchText(chunks[0])) {
          start = 1;
        } else {
          // PATCH failed (or Markdown wasn't honoured) — fall back to replace
          // so the answer is still delivered.
          await this.client.deleteMessage(this.markerName).catch(() => {});
          this.markerName = undefined;
        }
      }
      await this.postChunks(chunks, start, { firstNotifies: start === 0 });
    }
    logger.info(`[chat] ${this.display}: replied (${final.length} chars)`);
  }

  /**
   * Post `chunks[start..]` as new messages. `firstNotifies` marks whether the
   * first posted chunk is the one that should notify (only true when nothing
   * was patched in place); later chunks are silent where the API allows it.
   */
  private async postChunks(chunks: string[], start: number, opts: { firstNotifies: boolean }): Promise<void> {
    for (let i = start; i < chunks.length; i++) {
      const silent = !this.threadName && !(opts.firstNotifies && i === start) ? { silent: true } : undefined;
      await this.post(chunks[i] as string, silent);
    }
  }

  /** Handle an interrupt/error; keep a partial reply visible for aborts. */
  async onError(aborted: boolean): Promise<void> {
    if (this.markerTimer) clearTimeout(this.markerTimer);
    if (this.toolTimer) clearTimeout(this.toolTimer);
    if (aborted && this.streamed.trim()) {
      if (this.markerName && !this.replaceOnFinish) {
        // The placeholder already holds the partial reply as Markdown — keep it.
        this.statusText = undefined;
        await this.patchNow();
        return;
      }
      // Implicit stop: keep the partial reply visible, but replace the
      // streamed placeholder with a fresh message so it renders as Markdown.
      const partial = this.streamed.trim().slice(0, MAX_MESSAGE_CHARS);
      if (this.markerName) {
        await this.client.deleteMessage(this.markerName).catch(() => {});
        this.markerName = undefined;
      }
      if (partial) {
        await this.post(partial).catch((e) =>
          logger.error("[chat] final partial post failed:", (e as Error).message),
        );
      }
    } else if (this.markerName) {
      await this.client.deleteMessage(this.markerName).catch(() => {});
    }
  }

  /** Text to show in the placeholder: the stream plus any transient status line. */
  private displayText(): string {
    if (!this.statusText) return this.streamed.slice(0, MAX_MESSAGE_CHARS);
    const status = this.statusText.slice(0, 200);
    const base = this.streamed.slice(0, Math.max(0, MAX_MESSAGE_CHARS - status.length - 2));
    return base ? `${base}\n\n${status}` : status;
  }

  /**
   * Move the streaming placeholder below a steering message. Google Chat
   * orders thread messages by creation time, so a placeholder created before
   * the steer would render ABOVE the steering text once the reply covers it.
   * The old placeholder is kept where it is when it already carries real
   * text (a frozen record), and a fresh one is created below the steer. Only a
   * bare "Thinking…" placeholder (nothing streamed yet) is deleted.
   */
  private relocate(): Promise<void> {
    this.relocateChain = this.relocateChain.then(async () => {
      await this.patchChain; // settle queued patches before freezing the old marker
      const old = this.markerName;
      if (!old) return; // no placeholder yet — the one created later lands after the steer anyway
      this.markerName = undefined; // meanwhile patchNow() becomes a no-op
      if (this.streamed.trim()) {
        logger.info(`[chat] steer: kept ${this.streamed.length} chars of partial reply above the steer`);
      } else {
        await this.client.deleteMessage(old).catch(() => {});
      }
      // Reset the accumulator so the fresh marker only ever shows text
      // streamed AFTER the steer — the frozen message above already holds
      // the rest. The final answer posted at the end is the complete text.
      this.streamed = "";
      const silent = !this.threadName && this.replaceOnFinish ? { silent: true } : undefined;
      this.markerName = await this.post(THINKING_TEXT, silent);
      const capped = this.displayText();
      if (capped) {
        try {
          await this.client.updateMessage(this.markerName, capped);
        } catch (err) {
          logger.error("[chat] relocate carry-over failed:", (err as Error).message);
        }
      }
    });
    return this.relocateChain;
  }

  /** Create the placeholder on demand (called by the delay timer). */
  private async ensureMarker(): Promise<void> {
    if (this.markerName) return;
    // In replace mode the placeholder is silent where allowed and the final
    // create notifies. In in-place mode the placeholder IS the answer, so it
    // must be the thing that notifies (otherwise a slow top-level reply would
    // arrive with no ping at all).
    const silent = !this.threadName && this.replaceOnFinish ? { silent: true } : undefined;
    this.markerName = await this.post(THINKING_TEXT, silent);
    // A tool is already running — show its status right away.
    if (this.statusText) await this.patchNow();
  }

  /** PATCH the placeholder's text (Markdown); returns false when the call fails. */
  private async patchText(text: string): Promise<boolean> {
    if (!text || !this.markerName) return false;
    try {
      await this.client.updateMessage(this.markerName, text);
      return true;
    } catch (err) {
      logger.error("[chat] patch failed:", (err as Error).message);
      return false;
    }
  }

  /** Serialized placeholder update: only one PATCH in flight at a time. */
  private patchNow(): Promise<void> {
    this.patchChain = this.patchChain.then(async () => {
      this.patchTimer = undefined;
      const capped = this.displayText();
      if (capped && this.markerName) await this.patchText(capped);
    });
    return this.patchChain;
  }

  private clearTimers(): void {
    if (this.patchTimer) clearTimeout(this.patchTimer);
    if (this.markerTimer) clearTimeout(this.markerTimer);
    if (this.toolTimer) clearTimeout(this.toolTimer);
    this.statusText = undefined;
  }
}
