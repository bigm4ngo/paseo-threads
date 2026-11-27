import assert from "node:assert/strict";
import { test } from "node:test";
import { chatKeyAction } from "../shared/keys.ts";

const at = (start: number, end = start) => ({ start, end });

test("Enter sends; other keys and IME composition are ignored", () => {
  assert.deepEqual(chatKeyAction({ key: "Enter" }, "hi", at(2)), { kind: "send" });
  assert.deepEqual(chatKeyAction({ key: "a" }, "hi", at(2)), { kind: "ignore" });
  assert.deepEqual(chatKeyAction({ key: "Enter", isComposing: true }, "hi", at(2)), { kind: "ignore" });
  assert.deepEqual(chatKeyAction({ key: "Enter", shiftKey: true }, "hi", at(2)), { kind: "ignore" });
});

test("Ctrl/Cmd+Enter inserts a line break at the cursor, replacing a selection", () => {
  assert.deepEqual(chatKeyAction({ key: "Enter", ctrlKey: true }, "hello world", at(5)), { kind: "newline", value: "hello\n world", cursor: 6 });
  assert.deepEqual(chatKeyAction({ key: "Enter", metaKey: true }, "abc", at(3)), { kind: "newline", value: "abc\n", cursor: 4 });
  assert.deepEqual(chatKeyAction({ key: "Enter", ctrlKey: true }, "abXYcd", at(2, 4)), { kind: "newline", value: "ab\ncd", cursor: 3 });
});
