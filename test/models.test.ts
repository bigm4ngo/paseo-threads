import assert from "node:assert/strict";
import { test } from "node:test";
import { filterModels, snapshotEntries } from "../shared/models.ts";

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

test("a wire-form snapshot, as Paseo 0.22's app returns it, expands to its models and thinking options", () => {
  const thinkingOptions = [{ id: "high", label: "High" }];
  const compact = {
    entries: [
      { provider: "claude", status: "ready", enabled: true, models: [{ id: "a", label: "A", thinkingSet: 0 }, { id: "b", label: "B" }] },
      { provider: "pi", status: "loading", enabled: true },
    ],
    thinkingSets: [{ options: thinkingOptions, defaultOptionId: "high" }],
  };
  const [claude, pi] = snapshotEntries({ entries: [], compactSnapshot: compact } as never);
  assert.deepEqual(
    claude.models?.map((x) => [x.id, x.thinkingOptions, x.defaultThinkingOptionId]),
    [["a", thinkingOptions, "high"], ["b", undefined, undefined]],
  );
  assert.equal(pi.models, undefined);
});

test("an already expanded snapshot is used as is", () => {
  const entries = [{ provider: "claude", status: "ready", enabled: true, models: [] }];
  assert.equal(snapshotEntries({ entries } as never), entries);
});
