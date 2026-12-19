import fs from "node:fs";

import { logger } from "./logger.js";

/**
 * Persists the Chat adapter's small local state: per-space dedupe state,
 * persistent /resume overrides, topic cards, and the per-conversation order of
 * unacknowledged messages (plus anything that has moved to purgatory).
 */
interface SpaceState {
  processed: string[];
}

export const PURGATORY_AFTER_MS = 3 * 24 * 60 * 60_000;

export interface PendingEntry {
  messageName: string;
  enqueuedAt: number;
  display?: string;
}

export interface PurgatoryEntry {
  chatKey: string;
  messageName: string;
  enqueuedAt: number;
  purgatoryAt: number;
  display?: string;
}

export type PendingAdmission =
  | { status: "head" }
  | { status: "waiting"; ahead: string }
  | { status: "purgatory" };

interface StateFile {
  spaces: Record<string, SpaceState>;
  /** Persistent /resume overrides: conversation sessionKey -> session file path. */
  resumeMap: Record<string, string>;
  /** /model confirm cards still waiting for a conversation-topic title. */
  topicCards?: Record<string, TopicCard>;
  /** Oldest-first unacknowledged message names per conversation. */
  pendingOrder?: Record<string, PendingEntry[]>;
  purgatory?: PurgatoryEntry[];
}

export interface StateStoreOptions {
  /** Injected for tests. */
  now?: () => number;
  /** How long a head may stay undelivered before moving to purgatory. */
  maxAgeMs?: number;
}

/**
 * The gchat-only card that started a conversation, so it can be re-titled once
 * we know what the conversation is about. Deliberately NOT stored in the
 * session file: this is display polish for the Chat thread list, not part of
 * the conversation pi sees.
 */
export interface TopicCard {
  /** Chat resource name of the message to patch (`spaces/…/messages/…`). */
  messageName: string;
  /** Model label to keep in the card's body, e.g. "LFM3-VL-2B Q8 (local CPU, free)". */
  modelLabel: string;
}

const MAX_TOPIC_CARDS = 200;

const MAX_PROCESSED_PER_SPACE = 1000;

/** Purgatory keeps ids, not bodies; bounded so it cannot grow without limit. */
const MAX_PURGATORY = 200;

export class StateStore {
  private state: StateFile;
  private readonly now: () => number;
  private readonly purgatoryAfterMs: number;

  constructor(private file: string, options: StateStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.purgatoryAfterMs = options.maxAgeMs ?? PURGATORY_AFTER_MS;
    this.state = this.load();
    this.prunePending();
  }

  private load(): StateFile {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as StateFile;
      return {
        spaces: parsed.spaces ?? {},
        resumeMap: parsed.resumeMap ?? {},
        topicCards: parsed.topicCards ?? {},
        pendingOrder: parsed.pendingOrder ?? {},
        purgatory: parsed.purgatory ?? [],
      };
    } catch {
      return { spaces: {}, resumeMap: {}, topicCards: {}, pendingOrder: {}, purgatory: [] };
    }
  }

  getSpaceState(spaceName: string): SpaceState {
    const existing = this.state.spaces[spaceName];
    if (existing) return existing;
    const fresh: SpaceState = { processed: [] };
    this.state.spaces[spaceName] = fresh;
    return fresh;
  }

  markProcessed(spaceName: string, messageName: string): void {
    const st = this.getSpaceState(spaceName);
    st.processed.push(messageName);
    if (st.processed.length > MAX_PROCESSED_PER_SPACE) {
      st.processed.splice(0, st.processed.length - MAX_PROCESSED_PER_SPACE);
    }
  }

  /** Durable /resume override for a conversation (undefined = use derived path). */
  getResumeTarget(sessionKey: string): string | undefined {
    return this.state.resumeMap[sessionKey];
  }

  setResumeTarget(sessionKey: string, file: string): void {
    this.state.resumeMap[sessionKey] = file;
  }

  clearResumeTarget(sessionKey: string): void {
    delete this.state.resumeMap[sessionKey];
  }

  /**
   * Remember a card that should be re-titled once the conversation has a topic.
   * Survives a bridge restart (the title job may run several minutes later on
   * slow local hardware, or not at all if the bridge exits first).
   */
  setTopicCard(sessionKey: string, card: TopicCard): void {
    const cards = (this.state.topicCards ??= {});
    cards[sessionKey] = card;
    const keys = Object.keys(cards);
    if (keys.length > MAX_TOPIC_CARDS) {
      for (const key of keys.slice(0, keys.length - MAX_TOPIC_CARDS)) delete cards[key];
    }
    this.save();
  }

  /**
   * Claim a pending card for `sessionKey` (removing it, so a second turn can't
   * re-title it). Removing BEFORE the summarize attempt is intentional: on
   * failure the card simply keeps today's wording instead of being retried
   * forever on every later turn.
   */
  takeTopicCard(sessionKey: string): TopicCard | undefined {
    const card = this.state.topicCards?.[sessionKey];
    if (!card) return undefined;
    delete this.state.topicCards![sessionKey];
    this.save();
    return card;
  }

  // --- Per-conversation delivery order ---------------------------------------
  //
  // Retry and redelivery belong to Pub/Sub; what it cannot give us is ordering,
  // because Chat events have no ordering key. Only the oldest unacknowledged
  // message per conversation may be submitted; later ones are left unacked and
  // deferred until it succeeds. A head undelivered for days moves to purgatory
  // so it cannot block the conversation forever.

  admitPending(
    chatKey: string,
    messageName: string,
    meta: { display?: string } = {},
  ): PendingAdmission {
    const now = this.now();

    const parked = this.findPurgatory(chatKey, messageName);
    if (parked) return { status: "purgatory" };

    const pruned = this.pruneConversation(chatKey, now);

    const afterPrune = this.findPurgatory(chatKey, messageName);
    if (afterPrune) {
      let changed = pruned;
      if (afterPrune.display === undefined && meta.display !== undefined) {
        afterPrune.display = meta.display;
        changed = true;
      }
      if (changed) this.save();
      return { status: "purgatory" };
    }

    const conversations = (this.state.pendingOrder ??= {});
    const queue = conversations[chatKey] ?? [];
    let entry = queue.find((candidate) => candidate.messageName === messageName);
    if (!entry) {
      entry = {
        messageName,
        enqueuedAt: now,
        ...(meta.display === undefined ? {} : { display: meta.display }),
      };
      queue.push(entry);
      conversations[chatKey] = queue;
      this.save();
    } else if (pruned) {
      this.save();
    }
    const head = queue[0]!;
    if (head.messageName === messageName) return { status: "head" };
    return { status: "waiting", ahead: head.messageName };
  }

  /** The conversation host accepted the message: release the next one in line. */
  completePending(chatKey: string, messageName: string): void {
    const conversations = this.state.pendingOrder;
    const queue = conversations?.[chatKey];
    if (!conversations || !queue) return;
    const remaining = queue.filter((entry) => entry.messageName !== messageName);
    if (remaining.length === queue.length) return;
    if (remaining.length === 0) delete conversations[chatKey];
    else conversations[chatKey] = remaining;
    this.save();
  }

  /** Move any expired heads to purgatory (also runs on load). */
  prunePending(): void {
    const now = this.now();
    let changed = false;
    for (const chatKey of Object.keys(this.state.pendingOrder ?? {})) {
      if (this.pruneConversation(chatKey, now)) changed = true;
    }
    const purgatory = this.state.purgatory ?? [];
    if (purgatory.length > MAX_PURGATORY) {
      this.state.purgatory = purgatory.slice(purgatory.length - MAX_PURGATORY);
      changed = true;
    }
    if (changed) this.save();
  }

  /** A copy of the order and purgatory, for tests and diagnostics. */
  pendingSnapshot(): { conversations: Record<string, PendingEntry[]>; purgatory: PurgatoryEntry[] } {
    return JSON.parse(
      JSON.stringify({
        conversations: this.state.pendingOrder ?? {},
        purgatory: this.state.purgatory ?? [],
      }),
    ) as { conversations: Record<string, PendingEntry[]>; purgatory: PurgatoryEntry[] };
  }

  private findPurgatory(chatKey: string, messageName: string): PurgatoryEntry | undefined {
    return (this.state.purgatory ?? []).find(
      (entry) => entry.chatKey === chatKey && entry.messageName === messageName,
    );
  }

  private pruneConversation(chatKey: string, now: number): boolean {
    const conversations = this.state.pendingOrder;
    const queue = conversations?.[chatKey];
    if (!conversations || !queue || queue.length === 0) return false;
    let changed = false;
    const purgatory = (this.state.purgatory ??= []);
    while (queue.length > 0 && now - queue[0]!.enqueuedAt >= this.purgatoryAfterMs) {
      const expired = queue.shift()!;
      purgatory.push({
        chatKey,
        messageName: expired.messageName,
        enqueuedAt: expired.enqueuedAt,
        purgatoryAt: now,
        ...(expired.display === undefined ? {} : { display: expired.display }),
      });
      logger.info(
        `[pending] ${chatKey}: ${expired.messageName} moved to purgatory after ${Math.round((now - expired.enqueuedAt) / 3600_000)}h without delivery`,
      );
      changed = true;
    }
    if (purgatory.length > MAX_PURGATORY) {
      this.state.purgatory = purgatory.slice(purgatory.length - MAX_PURGATORY);
    }
    if (queue.length === 0) delete conversations[chatKey];
    return changed;
  }

  save(): void {
    // Write-then-rename: a crash mid-write can't leave a truncated state.json
    // (whose load() failure would silently reset dedupe + /resume state).
    // Trade-offs (both negligible at this call rate): if renameSync itself
    // fails the .tmp file is left behind, and each save does two syscalls
    // instead of one.
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.file);
  }
}
