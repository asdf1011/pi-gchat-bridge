/**
 * What a running tool is doing, in one sentence, for every surface that shows it.
 *
 * Two surfaces render it — Chat's placeholder (Markdown) and the web pane's status row (plain text) —
 * and they had it written twice: 140 characters and backtick-stripping in one, 90 characters and none
 * in the other. The wording had already drifted in the part that matters least and would eventually
 * drift in the part that matters most (which argument is worth showing).
 *
 * So: one function for the *choice* — the command, else the path, else nothing — and the two renderers
 * keep only their own syntax. The cap is shared because "how much of a command is worth showing" is one
 * question; a narrow bubble and a patched message are not that different a width.
 */

/** Longest detail worth showing. Past this the reader learns nothing and the row wraps. */
const MAX_DETAIL = 120;

/**
 * A shell detail with its directory move separated from the command.
 *
 * A shell tool starts in its default directory, so the first thing most commands say is where they
 * are going: `cd /workspace/deploy/pi-gchat-bridge && timeout 300 npm run deploy`. That move is the
 * least interesting part of the line and, being an absolute path, most of its width — in the web pane
 * it wrapped over two rows and left `2>&1 | tail -12` on a third.
 *
 * Split out rather than rewritten, because the two surfaces use it differently: Chat's placeholder
 * shows what ran (`cd /x && y`, which is the record), the pane shows it as a prompt
 * (`/x $ y`, which is what a person would have typed from there). Both ask this one question rather
 * than each deciding what a "leading `cd`" looks like.
 */
export function shellDetail(detail: string): { cd?: string; rest: string } {
  // Only a *leading* move. `a && cd x && b` really does start at `a`, and a prompt that claimed
  // otherwise would be lying about where the command runs.
  const m = /^cd\s+(\S+)\s*&&\s*(.+)$/.exec(detail);
  return m ? { cd: m[1], rest: m[2] } : { rest: detail };
}

export interface ToolSummary {
  /**
   * The word that says a tool is *live*: `Running`, or `Running <tool>` when there is no command to
   * name. Empty for a call that did name a command.
   *
   * Empty rather than absent because the two surfaces want different halves of it. The pane draws
   * the command under a dot that means "running" (see the status row in `web/page.html`), so a
   * leading `Running:` there is a word doing the dot's job on every turn. Chat has no dot — its
   * placeholder is a message that must say what it is — so it renders the label, and gets nothing
   * to render for a command, which is the same decision made once.
   */
  label: string;
  /** The command or path, whitespace-collapsed and capped. Empty when the tool gave neither. */
  detail: string;
}

/** The command a tool call ran, or the path it touched, as one short line. */
export function toolSummary(toolName: string, args: unknown): ToolSummary {
  const a = (args ?? {}) as Record<string, unknown>;
  const command = typeof a.command === "string" ? a.command.trim().replace(/\s+/g, " ") : "";
  const path = typeof a.path === "string" ? a.path.trim() : "";
  // Backticks are stripped here rather than by each renderer: Chat wraps the detail in a code span, and
  // a stray backtick closes it early and turns the rest of the message into garbage.
  const detail = (command || path).replace(/`/g, "").slice(0, MAX_DETAIL);
  return { label: command ? "" : `Running ${toolName}`, detail };
}
