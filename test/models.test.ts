import assert from "node:assert/strict";
import { test } from "node:test";
import { filterModels } from "../shared/models.ts";

const m = (provider: string, providerLabel: string, id: string, label: string) => ({ value: `${provider}/${id}`, provider, providerLabel, label });
// 40 opencode models listed ahead of pi used to push every pi model past the picker's cap.
const all = [
  ...Array.from({ length: 40 }, (_, i) => m("opencode", "OpenCode", `openrouter/x/model-${i}`, `Model ${i}`)),
  m("pi", "Pi", "openrouter/~anthropic/claude-fable-latest", "Claude Fable Latest"),
  m("claude", "Claude", "claude-fable-5-2", "Fable 5.2"),
];

test("without a search, only the selected provider's models show", () => {
  assert.deepEqual(filterModels(all, "pi", "").map((x) => x.value), ["pi/openrouter/~anthropic/claude-fable-latest"]);
  assert.equal(filterModels(all, "opencode", "  ").length, 40);
});

test("a search stays inside the selected provider", () => {
  assert.deepEqual(filterModels(all, "claude", "fable").map((x) => x.value), ["claude/claude-fable-5-2"]);
  assert.deepEqual(filterModels(all, "pi", "fable").map((x) => x.value), ["pi/openrouter/~anthropic/claude-fable-latest"]);
  assert.equal(filterModels(all, "opencode", "fable").length, 0);
  assert.deepEqual(filterModels(all, "opencode", "model 37").map((x) => x.label), ["Model 37"]);
});
