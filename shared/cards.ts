// Interactive-card blocks that some plugins teach agents to write. Only Paseo's main chat view can draw
// them, so the side-chat panel shows a placeholder instead. No imports, so tests run it directly.

/** Metadata key on Threads' hidden agents holding the only system prompt they should run with. */
export const OWN_PROMPT_KEY = "paseo-threads.ownSystemPrompt";

export type ReplyPart = { kind: "text"; text: string } | { kind: "card"; language: string };

const CARD_FENCE = /```(ui|app)[^\n]*\n[\s\S]*?(?:\n```|$)/g;

/** Splits a reply into Markdown text and interactive-card blocks (```ui or ```app fences, closed or still streaming). */
export function splitCards(text: string): ReplyPart[] {
  const parts: ReplyPart[] = [];
  let last = 0;
  for (const match of text.matchAll(CARD_FENCE)) {
    const before = text.slice(last, match.index).trim();
    if (before) parts.push({ kind: "text", text: before });
    parts.push({ kind: "card", language: match[1]! });
    last = match.index! + match[0].length;
  }
  const rest = text.slice(last).trim();
  if (rest) parts.push({ kind: "text", text: rest });
  return parts;
}

/** Agent metadata key holding the fork it came from, `{ parent, kind }`, which the sidebar view nests by. */
export const FORK_OF_KEY = "paseo-threads.forkOf";
