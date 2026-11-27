import { useEffect } from "react";

export type ThreadsTab = "side" | "tree" | "turns" | "handoff";

/** What a slash command or Command Center item asks the panel to show. */
export interface Intent {
  agentId: string;
  tab: ThreadsTab;
  sideChatId?: string;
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
  useEffect(() => {
    const deliver = () => {
      const intent = pending.get(agentId);
      if (!intent) return;
      pending.delete(agentId);
      onIntent(intent);
    };
    listeners.add(deliver);
    deliver();
    return () => void listeners.delete(deliver);
    // onIntent is read fresh through the closure on each delivery
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId]);
}
