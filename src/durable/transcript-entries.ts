import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Cursor, EntryRecord } from "@earendil-works/pi-durable";

/** Walk fork-aware history, not the bounded live-view window, oldest first. */
export async function* transcriptEntries(
  conversation: Conversation,
  context: Context,
): AsyncGenerator<EntryRecord> {
  let cursor: Cursor | undefined;
  do {
    const page = await conversation.entries({ order: "ascending" }, 100, cursor, context);
    yield* page.items;
    cursor = page.next;
  } while (cursor !== undefined);
}
