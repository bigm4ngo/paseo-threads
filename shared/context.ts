// Main-session context of side chats: what each side agent was given, and how chats group by it.
// Turn numbers are those of buildTurns, so they match the Turns tab.
import type { ChatMessageLike, Turn } from "./turns";

export const CONTEXT_REASONS = ["started", "refreshed", "edited", "settings changed", "resumed after idle"] as const;
export type ContextReason = (typeof CONTEXT_REASONS)[number];

/** One copy of main-session messages handed to a new side agent. */
export interface ContextCopy {
  /** First and last main-session turn included; 0 when none was. */
  fromTurn: number;
  toTurn: number;
  /** When turn `toTurn` was sent (ms), if known. */
  turnTime: number | null;
  takenAt: number;
  reason: ContextReason;
  /** Index into the chat's messages where this copy took effect, for the transcript marker. */
  atMessage: number;
}

/** The last `count` main-session messages, with the turns they come from. */
export function contextWindow(turns: readonly Turn[], count: number) {
  const flat: (ChatMessageLike & { n: number })[] = [];
  for (const turn of turns) {
    flat.push({ role: "user", text: turn.userText, n: turn.n });
    if (turn.assistantText) flat.push({ role: "assistant", text: turn.assistantText, n: turn.n });
  }
  const picked = count <= 0 ? [] : flat.slice(-count);
  const last = turns.find((t) => t.n === picked.at(-1)?.n);
  return {
    messages: picked.map(({ role, text }) => ({ role, text })),
    fromTurn: picked[0]?.n ?? 0,
    toTurn: picked.at(-1)?.n ?? 0,
    turnTime: last?.time ? Date.parse(last.time) || null : null,
  };
}

export interface ContextChat {
  messages: readonly unknown[];
  contextLog?: readonly ContextCopy[];
  contextReason?: ContextReason | null;
}

export type ContextGroup =
  | { key: "current"; label: string }
  | { key: `turn-${number}`; label: string; toTurn: number }
  | { key: "unknown"; label: string };

/**
 * Where a chat sits in the menu: Current when its context is the main session's latest turn (or will be,
 * on its next message), "Up to turn N" for older context, Unknown for chats from before context was recorded.
 */
export function contextGroup(chat: ContextChat, currentTurn: number | null): ContextGroup {
  const last = chat.contextLog?.at(-1);
  if (chat.contextReason === "refreshed" || (!last && chat.messages.length === 0)) return { key: "current", label: "Current" };
  if (!last) return { key: "unknown", label: "Unknown" };
  if (currentTurn !== null && last.toTurn >= currentTurn) return { key: "current", label: "Current" };
  return { key: `turn-${last.toTurn}`, label: last.toTurn ? `Up to turn ${last.toTurn}` : "No main-session context", toTurn: last.toTurn };
}

/** Chats grouped for the menu: Current first, then older turns newest first, Unknown last. Chat order is kept. */
export function groupChats<T extends ContextChat>(chats: readonly T[], currentTurn: number | null) {
  const groups = new Map<string, { group: ContextGroup; chats: T[] }>();
  for (const chat of chats) {
    const group = contextGroup(chat, currentTurn);
    const entry = groups.get(group.key) ?? { group, chats: [] };
    entry.chats.push(chat);
    groups.set(group.key, entry);
  }
  const rank = (g: ContextGroup) => (g.key === "current" ? Infinity : g.key === "unknown" ? -Infinity : g.toTurn);
  return [...groups.values()].sort((a, b) => rank(b.group) - rank(a.group));
}

/** Transcript marker text, e.g. "Context: main-session turns 11–14, taken 2 Dec 4:10 pm · refreshed". */
export function contextMarker(copy: ContextCopy, formatTime: (ms: number) => string): string {
  const turns = !copy.toTurn
    ? "no main-session messages"
    : copy.fromTurn === copy.toTurn
      ? `main-session turn ${copy.toTurn}`
      : `main-session turns ${copy.fromTurn}–${copy.toTurn}`;
  return `Context: ${turns}, taken ${formatTime(copy.takenAt)} · ${copy.reason}`;
}
