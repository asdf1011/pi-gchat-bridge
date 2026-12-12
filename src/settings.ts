/**
 * Settings, and the results of changing them.
 *
 * These lived in `agent-sessions.ts`, the SDK host's session registry, which meant the *adapter*
 * imported a 1,123-line class module to name four result shapes. They are the durable command
 * layer's vocabulary — a model pick, a thinking level, a label — so they live on their own, and the
 * registry can be deleted without taking them with it.
 */

import { DEFAULT_THINKING_LEVEL, THINKING_LEVELS, type ThinkingLevelName } from "./constants.js";

/** A session offered in the resume picker. */
export interface SessionInfo {
  /** Display label (derived from the file name). */
  label: string;
  /** Absolute path to the session JSONL. */
  file: string;
  /** For sorting (most recently modified first). */
  mtimeMs: number;
}

/** Result of applying a conversation's model + thinking level. */
export interface ConversationSettingsResult {
  ok: boolean;
  /** Display label of the model now in use (or the one that failed). */
  modelLabel: string;
  /** Effective thinking level after pi clamped it to the model's capabilities. */
  thinkingLevel?: string;
  /** The level that was asked for, when pi had to clamp it to something else. */
  clampedFrom?: string;
  error?: string;
  /** True when the pick created a brand-new conversation session. */
  created?: boolean;
}

/** The bridge's global defaults for NEW conversations (settings.json). */
export interface DefaultSettings {
  provider?: string;
  modelId?: string;
  /** Display label of the default model. */
  modelLabel?: string;
  /** settings.json's `defaultThinkingLevel`, when the file says one — not the level it resolves to. */
  thinkingLevel?: ThinkingLevelName;
}

/** Result of changing the global defaults. */
export interface DefaultSettingsResult {
  ok: boolean;
  modelLabel: string;
  thinkingLevel?: string;
  error?: string;
}

/** Aggregate token usage for a conversation, summed from its session file. */
export interface SessionUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

/** Current context-window occupancy for a conversation (estimate). */
export interface SessionContext {
  /** Tokens in the window now; null when unknown (e.g. after compaction, before the next response). */
  tokens: number | null;
  /** The model's context window size. */
  window: number;
  /** Percent of the window used; null when tokens are unknown. */
  percent: number | null;
}

/** Default before model-specific clamping; the settings card separately shows the raw choice. */
export function effectiveThinkingLevel(configured: ThinkingLevelName | undefined): ThinkingLevelName {
  return configured ?? DEFAULT_THINKING_LEVEL;
}

/** Recognize level names at the string-valued adapter boundary. */
export function asThinkingLevel(value: string | undefined): ThinkingLevelName | undefined {
  return THINKING_LEVELS.includes(value as ThinkingLevelName) ? (value as ThinkingLevelName) : undefined;
}
