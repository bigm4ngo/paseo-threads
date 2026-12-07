import { useEffect, useRef } from "react";
import type { SideChat } from "../shared/contracts";

export type ThreadsTab = "side" | "tree" | "turns" | "handoff";

/** What a slash command or Command Center item asks the panel to show. */
export interface Intent {
  agentId: string;
  tab: ThreadsTab;
  sideChatId?: string;
  optimisticChat?: SideChat;
  handoffInstruction?: string;
}

// Commands and panels run in the same client bundle, so a module-level mailbox is enough.
const pending = new Map<string, Intent>();
const listeners = new Set<() => void>();

export function requestIntent(intent: Intent) {
  pending.set(intent.agentId, intent);
  for (const listener of listeners) listener();
}

/** Delivers intents for `agentId`, including one left before the panel mounted. */
export function useIntent(agentId: string, onIntent: (intent: Intent) => void) {
  // Always call the latest handler, so it sees current state instead of the first render's.
  const handler = useRef(onIntent);
  handler.current = onIntent;
  useEffect(() => {
    const deliver = () => {
      const intent = pending.get(agentId);
      if (!intent) return;
      pending.delete(agentId);
      handler.current(intent);
    };
    listeners.add(deliver);
    deliver();
    return () => void listeners.delete(deliver);
  }, [agentId]);
}
