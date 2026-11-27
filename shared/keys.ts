// Pure key handling for chat inputs. No imports, so tests run it directly.

export interface ChatKey {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
}

export type ChatKeyAction =
  | { kind: "ignore" }
  | { kind: "send" }
  | { kind: "newline"; value: string; cursor: number };

/** Enter sends; Ctrl/Cmd+Enter inserts a line break at the cursor; Shift+Enter and IME input fall through. */
export function chatKeyAction(event: ChatKey, value: string, selection: { start: number; end: number }): ChatKeyAction {
  if (event.key !== "Enter" || event.isComposing || event.shiftKey) return { kind: "ignore" };
  if (event.ctrlKey || event.metaKey) {
    return { kind: "newline", value: `${value.slice(0, selection.start)}\n${value.slice(selection.end)}`, cursor: selection.start + 1 };
  }
  return { kind: "send" };
}
