/**
 * `conversation_info` — which conversation am I?
 *
 * Every conversation already knows this: the tool execution context carries the
 * conversation id, and adapters use it for scoping. What an *agent* could not do is see it,
 * which matters the moment one agent wants to tell another where it is. A sub-agent is asked
 * to review this change and report into that conversation; without its own id it has to be
 * told, and "told" means passing an id through a brief, a CLI argument and a state file — three
 * places for it to be wrong.
 *
 * So it is a tool, installed in every conversation, alongside `bash` and `read`. It is
 * deliberately tiny: an id and the address it is bound to, which is the name a person gave the
 * conversation (`web:…`, `review/…`, `cron-email-summary`).
 *
 * Not an extension an adapter installs, because that is exactly the mistake the review flow
 * made: a tool a conversation only has when something remembered to install it is a tool some
 * conversations silently do not have.
 */
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";

/** What the tool needs: two facts, both of which the host already holds. */
export interface ConversationInfoTarget {
  /** The address a conversation id is bound to, if it is bound at all. */
  addressOf(conversationId: number): Promise<string | undefined>;
  /** The conversation's display name, when it has one (`/name`). */
  nameOf?(conversationId: number): Promise<string | undefined>;
}

export function createConversationInfo(target: ConversationInfoTarget) {
  return defineExtension({
    name: "conversation-info",
    tools: [
      defineTool({
        name: "conversation_info",
        description:
          "Which conversation you are in: its id, its address and its name. Use it when you need to " +
          "name yourself to another conversation — starting a sub-agent, asking for a review, leaving " +
          "a note someone else will read. Takes no arguments.",
        parameters: Type.Object({}),
        // Reading two fields cannot have an effect, so a replay after a restart is free.
        replay: "safe",
        async execute(_args, api) {
          const conversationId = api.conversationId as unknown as number;
          const address = await target.addressOf(conversationId).catch(() => undefined);
          const name = await target.nameOf?.(conversationId).catch(() => undefined);
          const lines = [
            `conversationId: ${conversationId}`,
            `address: ${address ?? "(unbound)"}`,
            ...(name === undefined ? [] : [`name: ${name}`]),
          ];
          return { output: [{ type: "text" as const, text: lines.join("\n") }] };
        },
      }),
    ],
  });
}
