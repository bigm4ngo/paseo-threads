import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { SideChat } from "../shared/contracts.ts";
import { ThreadsStore } from "../server/store.ts";

const chat = (id: string): SideChat => ({
  id,
  parentAgentId: "p",
  workspaceId: "w",
  title: id,
  mode: "advice",
  model: "claude/x",
  thinkingOptionId: null,
  tempAgentId: null,
  messages: [],
  pending: [],
  lastActivityAt: 0,
  promotedAgentId: null,
  mergedBackAt: null,
  createdAt: 0,
});

test("concurrent mutations all persist and survive a reload", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threads-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ThreadsStore(dir);
  await Promise.all(
    Array.from({ length: 20 }, (_, i) => store.mutate((s) => void s.sideChats.push(chat(`c${i}`)))),
  );
  await store.addEdge({
    kind: "fork",
    parentAgentId: "a",
    childAgentId: "b",
    historyTurns: 3,
    workspaceMode: "same",
    fromModel: null,
    toModel: null,
    sourceSideChatId: null,
  });
  const reloaded = new ThreadsStore(dir);
  assert.equal(await reloaded.read((s) => s.sideChats.length), 20);
  assert.equal(await reloaded.read((s) => s.edges[0]?.childAgentId), "b");
  // No temp files left behind by the atomic writes.
  assert.deepEqual(await readdir(dir), ["state.json"]);
});

test("reads return copies and updateChat rejects unknown chats", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threads-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ThreadsStore(dir);
  await store.mutate((s) => void s.sideChats.push(chat("x")));
  const copy = await store.getChat("x");
  copy!.title = "changed";
  assert.equal((await store.getChat("x"))?.title, "x");
  await assert.rejects(store.updateChat("missing", () => undefined), /not found/);
  const updated = await store.updateChat("x", (c) => void c.pending.push("hi"));
  assert.deepEqual(updated.pending, ["hi"]);
});

test("a corrupt state file is moved aside, not overwritten", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threads-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "state.json"), "{not json", "utf8");
  const store = new ThreadsStore(dir);
  const origError = console.error;
  console.error = () => undefined;
  try {
    assert.equal(await store.read((s) => s.sideChats.length), 0);
  } finally {
    console.error = origError;
  }
  const backup = (await readdir(dir)).find((name) => name.startsWith("state.corrupt."));
  assert.ok(backup);
  assert.equal(await readFile(path.join(dir, backup!), "utf8"), "{not json");
});
