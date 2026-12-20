import assert from "node:assert/strict";
import { test } from "node:test";
import { splitCards } from "../shared/cards.ts";

test("splitCards keeps Markdown and replaces ui/app fences, closed or still streaming", () => {
  assert.deepEqual(splitCards("Just text with `code`."), [{ kind: "text", text: "Just text with `code`." }]);
  assert.deepEqual(splitCards("Intro\n\n```ui\nCard(\"x\", [])\n```\n\nOutro"), [
    { kind: "text", text: "Intro" },
    { kind: "card", language: "ui" },
    { kind: "text", text: "Outro" },
  ]);
  assert.deepEqual(splitCards("Before\n```app\n<html>"), [{ kind: "text", text: "Before" }, { kind: "card", language: "app" }]);
  assert.deepEqual(splitCards("```ts\nconst a = 1;\n```"), [{ kind: "text", text: "```ts\nconst a = 1;\n```" }]);
});
