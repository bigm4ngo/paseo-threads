import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Edge, SideChat } from "../shared/contracts.ts";
import { ThreadsStore } from "../server/store.ts";

const chat = (id: string, overrides: Partial<SideChat> = {}): SideChat => ({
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
  ...overrides,
});

test("concurrent mutations all persist in SQLite WAL and survive a reload", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threads-"));
  const store = new ThreadsStore(dir);
  let reloaded: ThreadsStore | null = null;
  t.after(async () => {
    reloaded?.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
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
  reloaded = new ThreadsStore(dir);
  assert.equal(await reloaded.read((s) => s.sideChats.length), 20);
  assert.equal(await reloaded.read((s) => s.edges[0]?.childAgentId), "b");
  const files = await readdir(dir);
  assert.ok(files.includes("state.db"));
  assert.equal(files.some((f) => f.endsWith(".tmp")), false);
});

test("reads return copies and updateChat rejects unknown chats", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threads-"));
  const store = new ThreadsStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  await store.mutate((s) => void s.sideChats.push(chat("x")));
  const copy = await store.getChat("x");
  copy!.title = "changed";
  assert.equal((await store.getChat("x"))?.title, "x");
  await assert.rejects(store.updateChat("missing", () => undefined), /not found/);
  const updated = await store.updateChat("x", (c) => void c.pending.push("hi"));
  assert.deepEqual(updated.pending, ["hi"]);
});

test("O(1) RAM indexes and single-row sync operations stay consistent across mutations", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threads-"));
  const store = new ThreadsStore(dir);
  let reloaded: ThreadsStore | null = null;
  t.after(async () => {
    reloaded?.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  store.insertChat(chat("c1", { parentAgentId: "root", tempAgentId: "tmp-1", lastActivityAt: 100 }));
  store.insertChat(chat("c2", { parentAgentId: "root", tempAgentId: "tmp-2", lastActivityAt: 300, pending: ["q"] }));
  store.insertChat(chat("c3", { parentAgentId: "child", tempAgentId: "tmp-3", lastActivityAt: 200 }));

  assert.deepEqual(store.listChatsByParent("root").map((c) => c.id), ["c2", "c1"]);
  assert.equal(store.findChatByTempAgent("tmp-1")?.id, "c1");
  assert.deepEqual(store.listBusyChatIds(), ["c2"]);
  assert.deepEqual(store.listIdleChatsWithTempAgent(150).map((c) => c.id), ["c1"]);

  store.patchChat("c1", (c) => {
    c.tempAgentId = "tmp-1b";
    c.lastActivityAt = 500;
  });
  assert.equal(store.findChatByTempAgent("tmp-1"), undefined);
  assert.equal(store.findChatByTempAgent("tmp-1b")?.id, "c1");
  assert.deepEqual(store.listChatsByParent("root").map((c) => c.id), ["c1", "c2"]);

  const e1 = store.insertEdge({
    kind: "fork",
    parentAgentId: "root",
    childAgentId: "child",
    historyTurns: 2,
    workspaceMode: "same",
    fromModel: "a/1",
    toModel: "a/1",
    sourceSideChatId: null,
  });
  store.insertEdge({
    kind: "branch",
    parentAgentId: "child",
    childAgentId: "grandchild",
    historyTurns: 1,
    workspaceMode: "worktree",
    fromModel: "a/1",
    toModel: "b/2",
    sourceSideChatId: null,
  });

  const topo = store.treeTopology("grandchild");
  assert.equal(topo.rootAgentId, "root");
  assert.deepEqual(topo.agentIds, ["root", "child", "grandchild"]);
  assert.equal(topo.edges.length, 2);
  assert.equal(topo.sideChatCounts.get("root"), 2);
  assert.equal(topo.sideChatCounts.get("child"), 1);
  assert.equal(topo.sideChatCounts.get("grandchild"), 0);

  store.patchEdge(e1.id, (e) => {
    e.mergedBackAt = 999;
  });
  assert.equal(store.getEdgeByChildSync("child")?.mergedBackAt, 999);

  store.removeChat("c3");
  assert.equal(store.findChatByTempAgent("tmp-3"), undefined);
  store.removeEdge(e1.id);
  assert.equal(store.getEdgeSync(e1.id), undefined);

  reloaded = new ThreadsStore(dir);
  assert.equal(reloaded.getChatSync("c1")?.tempAgentId, "tmp-1b");
  assert.equal(reloaded.getChatSync("c3"), undefined);
  assert.equal(reloaded.getEdgeSync(e1.id), undefined);
  assert.equal(reloaded.getEdgeByChildSync("grandchild")?.parentAgentId, "child");
});

test("migrates legacy state.json into SQLite WAL on first load and leaves a backup", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threads-"));
  let store: ThreadsStore | null = null;
  let reloaded: ThreadsStore | null = null;
  t.after(async () => {
    reloaded?.close();
    store?.close();
    await rm(dir, { recursive: true, force: true });
  });

  const legacyEdge: Edge = {
    id: "e-legacy",
    kind: "fork",
    parentAgentId: "p",
    childAgentId: "c",
    historyTurns: 4,
    workspaceMode: "same",
    fromModel: "m1",
    toModel: "m2",
    sourceSideChatId: null,
    mergedBackAt: null,
    createdAt: 10,
  };
  await writeFile(
    path.join(dir, "state.json"),
    JSON.stringify({ version: 1, sideChats: [chat("legacy-chat", { tempAgentId: "t-leg" })], edges: [legacyEdge] }),
    "utf8",
  );

  store = new ThreadsStore(dir);
  assert.equal(store.getChatSync("legacy-chat")?.id, "legacy-chat");
  assert.equal(store.findChatByTempAgent("t-leg")?.id, "legacy-chat");
  assert.equal(store.getEdgeSync("e-legacy")?.childAgentId, "c");

  const files = await readdir(dir);
  assert.ok(files.includes("state.json.migrated"));
  assert.equal(files.includes("state.json"), false);

  reloaded = new ThreadsStore(dir);
  assert.equal(reloaded.getChatSync("legacy-chat")?.id, "legacy-chat");
  assert.equal(reloaded.getEdgeSync("e-legacy")?.childAgentId, "c");
});

test("a corrupt legacy state file is moved aside, not overwritten", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threads-"));
  const store = new ThreadsStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(path.join(dir, "state.json"), "{not json", "utf8");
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

test("JSON fallback saves each single-row change, not the state before it", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threads-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.join(dir, "state.db")); // a folder where the database should be forces the JSON fallback
  const store = new ThreadsStore(dir);
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    store.insertChat(chat("a"));
    store.patchChat("a", (c) => void (c.title = "renamed"));
    store.insertEdge({ kind: "fork", parentAgentId: "p", childAgentId: "c", historyTurns: 0, workspaceMode: "same", fromModel: null, toModel: null, sourceSideChatId: null });
  } finally {
    console.warn = warn;
  }
  const saved = JSON.parse(await readFile(path.join(dir, "state.json"), "utf8"));
  assert.deepEqual(saved.sideChats.map((c: SideChat) => c.title), ["renamed"]);
  assert.equal(saved.edges.length, 1);
});
