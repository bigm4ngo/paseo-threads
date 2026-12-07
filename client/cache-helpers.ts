import type { QueryClient } from "@tanstack/react-query";
import type { SideChat } from "../shared/contracts";

export interface SideListData {
  chats: SideChat[];
  currentTurn: number | null;
}

const inFlightOptimistic = new Map<string, SideChat>();

export function newClientId(): string {
  const g = globalThis as unknown as { crypto?: { randomUUID?: () => string } };
  if (typeof g.crypto?.randomUUID === "function") return g.crypto.randomUUID();
  return `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function markOptimisticChat(chat: SideChat): void {
  inFlightOptimistic.set(chat.id, chat);
}

export function clearOptimisticChat(chatId: string): void {
  inFlightOptimistic.delete(chatId);
}

export function mergeOptimisticChats(parentAgentId: string, data: SideListData): SideListData {
  if (inFlightOptimistic.size === 0) return data;
  const present = new Set(data.chats.map((c) => c.id));
  const extras: SideChat[] = [];
  for (const chat of inFlightOptimistic.values()) {
    if (chat.parentAgentId === parentAgentId && !present.has(chat.id)) {
      extras.push(chat);
    }
  }
  if (extras.length === 0) return data;
  return {
    chats: [...extras, ...data.chats].sort((a, b) => b.lastActivityAt - a.lastActivityAt),
    currentTurn: data.currentTurn,
  };
}

export function upsertSideChatCache(
  queryClient: QueryClient,
  parentAgentId: string,
  chat: SideChat,
  currentTurn?: number | null,
  fromServer = false,
): void {
  if (fromServer) inFlightOptimistic.delete(chat.id);
  queryClient.setQueryData<SideListData>(["side", parentAgentId], (prev) => {
    const existing = prev?.chats ?? [];
    const idx = existing.findIndex((c) => c.id === chat.id);
    const nextChats = idx >= 0 ? existing.map((c, i) => (i === idx ? chat : c)) : [chat, ...existing];
    nextChats.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    return {
      chats: nextChats,
      currentTurn: currentTurn !== undefined ? currentTurn : (prev?.currentTurn ?? null),
    };
  });
}

export function removeSideChatCache(queryClient: QueryClient, parentAgentId: string, chatId: string): void {
  inFlightOptimistic.delete(chatId);
  queryClient.setQueryData<SideListData>(["side", parentAgentId], (prev) =>
    prev ? { ...prev, chats: prev.chats.filter((c) => c.id !== chatId) } : prev,
  );
}

export function updateCurrentTurnCache(queryClient: QueryClient, agentId: string, turnCount: number): void {
  queryClient.setQueryData<SideListData>(["side", agentId], (prev) =>
    prev ? { ...prev, currentTurn: turnCount } : prev,
  );
}
