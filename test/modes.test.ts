import assert from "node:assert/strict";
import { test } from "node:test";
import { readOnlyModeId } from "../shared/modes.ts";

test("finds exact read-only mode ids from real providers", () => {
  assert.equal(readOnlyModeId([{ id: "plan" }, { id: "default" }, { id: "bypassPermissions" }]), "plan"); // claude
  assert.equal(readOnlyModeId([{ id: "build" }, { id: "plan" }]), "plan"); // opencode
  assert.equal(readOnlyModeId([{ id: "Read-Only" }]), "Read-Only");
});

test("fails closed: no loose matches and nothing for providers without modes", () => {
  assert.equal(readOnlyModeId([{ id: "task" }, { id: "readwrite" }, { id: "planner-full-access" }]), undefined);
  assert.equal(readOnlyModeId([]), undefined); // pi
  assert.equal(readOnlyModeId(undefined), undefined);
});
