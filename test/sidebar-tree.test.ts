import assert from "node:assert/strict";
import { test } from "node:test";
import { pathUp, sameForkOf, unmergedVisible } from "../shared/sidebarTree.ts";

test("unmergedVisible hides merged forks unless something unmerged sits under them", () => {
  // root → a (merged) → a1 (unmerged); root → b (merged) → b1 (merged); root → c (unmerged)
  const children = new Map([
    ["root", ["a", "b", "c"]],
    ["a", ["a1"]],
    ["b", ["b1"]],
  ]);
  const visible = unmergedVisible(children, new Set(["a", "b", "b1"]));
  assert.deepEqual([...visible].sort(), ["a", "a1", "c"]);
});

test("unmergedVisible and pathUp survive a cycle", () => {
  const children = new Map([
    ["x", ["y"]],
    ["y", ["x"]],
  ]);
  assert.doesNotThrow(() => unmergedVisible(children, new Set()));
  const parentOf = new Map([
    ["c", "b"],
    ["b", "a"],
    ["a", "c"],
  ]);
  assert.deepEqual(pathUp(parentOf, "c"), ["c", "b", "a"]);
  assert.deepEqual(pathUp(new Map([["f2", "f1"], ["f1", "root"]]), "f2"), ["f2", "f1", "root"]);
  assert.deepEqual(pathUp(parentOf, null), []);
});

test("sameForkOf matches identical metadata and detects changes or extra keys", () => {
  const base = { parent: "p1", kind: "fork", merged: false };
  assert.equal(sameForkOf({ parent: "p1", kind: "fork", merged: false }, base), true);
  assert.equal(sameForkOf({ ...base, merged: true }, base), false);
  assert.equal(sameForkOf({ ...base, kind: "branch" }, base), false);
  assert.equal(sameForkOf({ ...base, parent: "p2" }, base), false);
  assert.equal(sameForkOf({ ...base, extra: 1 }, base), false);
  assert.equal(sameForkOf(undefined, base), false);
  assert.equal(sameForkOf(null, null), true);
  assert.equal(sameForkOf(undefined, null), true);
  assert.equal(sameForkOf(base, null), false);
});
