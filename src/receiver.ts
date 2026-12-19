import type { IncomingMessage } from "./types.js";

/**
 * Result of handling one incoming message.
 *
 * `"ok"` means the message is accounted for (delivered or deliberately dropped) and can be acked.
 * `"deferred"` means it is still pending — usually because an earlier message for the same
 * conversation is unacknowledged — so the receiver leaves it unacked for Pub/Sub to redeliver,
 * without logging it as an error. Throwing has the same effect but signals a real failure.
 */
export type HandleResult = "ok" | "deferred";

/**
 * A source of incoming Chat messages. The bridge is agnostic to HOW messages
 * arrive: the Pub/Sub pull receiver is the only implementation.
 */
export interface MessageReceiver {
  readonly name: string;
  /** Start delivering messages to `handler`. Resolves once started. */
  start(handler: (message: IncomingMessage) => Promise<HandleResult>): Promise<void>;
  stop(): Promise<void>;
}

