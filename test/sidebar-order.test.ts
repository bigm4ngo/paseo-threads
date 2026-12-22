import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeDropIndex,
  iconTone,
  moveItem,
  ORDER_STORAGE_KEY,
  projectOrderKey,
  rankIn,
  readDefaultSidebarOrder,
  reorderSubsetInOrder,
  VIEW_STORAGE_KEY,
  writeDefaultProjectOrder,
  writeDefaultWorkspaceOrder,
} from "../shared/sidebarOrder.ts";

const storage = (items: Record<string, string>) => ({
  getItem: (key: string) => items[key] ?? null,
  setItem: (key: string, value: string) => {
    items[key] = value;
  },
});

test("readDefaultSidebarOrder reads Paseo's saved order and sort, and survives bad data", () => {
  const order = readDefaultSidebarOrder(
    storage({
      [ORDER_STORAGE_KEY]: JSON.stringify({
        state: {
          projectOrder: ["host:h:/b", 4, "host:h:/a"],
          pinnedWorkspaceOrder: ["h:p2", "h:p1"],
          workspaceOrderByProject: { "host:h:/a": ["h:w2", "h:w1"] },
        },
        version: 3,
      }),
      [VIEW_STORAGE_KEY]: JSON.stringify({ state: { workspaceSort: "manual" }, version: 8 }),
    }),
  );
  assert.deepEqual(order, {
    projects: ["host:h:/b", "host:h:/a"],
    pinned: ["h:p2", "h:p1"],
    workspaces: { "host:h:/a": ["h:w2", "h:w1"] },
    sort: "manual",
  });
  assert.deepEqual(readDefaultSidebarOrder(storage({ [VIEW_STORAGE_KEY]: "{not json" })), {
    projects: [],
    pinned: [],
    workspaces: {},
    sort: "created",
  });
  assert.deepEqual(readDefaultSidebarOrder(undefined), { projects: [], pinned: [], workspaces: {}, sort: "created" });
});

test("projectOrderKey matches host keys, workspace keys, then a remote by repo name", () => {
  const order = readDefaultSidebarOrder(
    storage({
      [ORDER_STORAGE_KEY]: JSON.stringify({
        state: {
          projectOrder: ["host:h:/home/u/Plugins", "remote:github.com/me/Repo", "remote:github.com/me/mono#subdir:x"],
          workspaceOrderByProject: { "remote:github.com/me/Other": ["h:w1"] },
        },
      }),
    }),
  );
  assert.equal(projectOrderKey(order, { hostId: "h", id: "p1", rootPath: "/home/u/Plugins" }), "host:h:/home/u/Plugins");
  assert.equal(projectOrderKey(order, { hostId: "h", id: "p2", rootPath: "/src/repo" }), "remote:github.com/me/Repo");
  assert.equal(projectOrderKey(order, { hostId: "h", id: "p3", rootPath: "/src/mono" }), null);
  assert.equal(projectOrderKey(order, { hostId: "h", id: "p4", rootPath: "/src/other" }), "remote:github.com/me/Other");
  assert.equal(projectOrderKey(order, { hostId: "other", id: "p1", rootPath: "/home/u/Plugins" }), null);
  assert.equal(rankIn(order.projects, "remote:github.com/me/Repo"), 1);
  assert.equal(rankIn(order.projects, null), Number.POSITIVE_INFINITY);
});

test("reorderSubsetInOrder preserves hidden items and other projects' pinned slots", () => {
  // Pinned subset from project A interleaved with project B pins.
  assert.deepEqual(
    reorderSubsetInOrder(["h:b1", "h:a1", "h:b2", "h:a2"], ["h:a1", "h:a2"], ["h:a2", "h:a1"]),
    ["h:b1", "h:a2", "h:b2", "h:a1"],
  );
  // Hidden workspace stays in place when reordering visible workspaces.
  assert.deepEqual(
    reorderSubsetInOrder(["h:hidden", "h:w1", "h:w2"], ["h:w1", "h:w2"], ["h:w2", "h:w1"]),
    ["h:hidden", "h:w2", "h:w1"],
  );
  // First manual move from an empty saved order records the full visible order.
  assert.deepEqual(reorderSubsetInOrder([], ["h:w3", "h:w1", "h:w2"], ["h:w3", "h:w2", "h:w1"]), ["h:w3", "h:w2", "h:w1"]);
});

test("writeDefaultWorkspaceOrder persists v3 strict schema and promotes sort to manual for unpinned moves", () => {
  const items: Record<string, string> = {
    [ORDER_STORAGE_KEY]: JSON.stringify({
      state: {
        projectOrder: ["host:h:/a", "host:h:/b"],
        pinnedWorkspaceOrder: ["h:p_other", "h:p1", "h:p2"],
        workspaceOrderByProject: { "host:h:/a": ["h:hidden", "h:w1", "h:w2"], "host:h:/b": ["h:x1"] },
        bogusKey: "should-be-dropped",
      },
      version: 3,
    }),
    [VIEW_STORAGE_KEY]: JSON.stringify({
      state: { showBackground: true, groupMode: "project", workspaceSort: "created", hostFilters: [], projectFilters: [], labelFilter: { labels: [] } },
      version: 8,
    }),
  };
  const s = storage(items);

  // Moving a pinned workspace keeps workspaceSort untouched.
  const afterPin = writeDefaultWorkspaceOrder(s, {
    projectKey: "host:h:/a",
    pinned: true,
    visibleKeys: ["h:p1", "h:p2"],
    reorderedVisibleKeys: ["h:p2", "h:p1"],
  });
  assert.deepEqual(afterPin?.pinned, ["h:p_other", "h:p2", "h:p1"]);
  assert.equal(afterPin?.sort, "created");

  // Moving an unpinned workspace writes workspaceOrderByProject and switches sort to manual.
  const afterMove = writeDefaultWorkspaceOrder(s, {
    projectKey: "host:h:/a",
    pinned: false,
    visibleKeys: ["h:w1", "h:w2"],
    reorderedVisibleKeys: ["h:w2", "h:w1"],
  });
  assert.deepEqual(afterMove?.workspaces["host:h:/a"], ["h:hidden", "h:w2", "h:w1"]);
  assert.deepEqual(afterMove?.workspaces["host:h:/b"], ["h:x1"]);
  assert.equal(afterMove?.sort, "manual");

  const savedOrder = JSON.parse(items[ORDER_STORAGE_KEY]!);
  assert.equal(savedOrder.version, 3);
  assert.equal("bogusKey" in savedOrder.state, false);
  assert.deepEqual(savedOrder.state.projectOrder, ["host:h:/a", "host:h:/b"]);
  assert.deepEqual(savedOrder.state.pinnedWorkspaceOrder, ["h:p_other", "h:p2", "h:p1"]);

  const savedView = JSON.parse(items[VIEW_STORAGE_KEY]!);
  assert.equal(savedView.version, 8);
  assert.equal(savedView.state.workspaceSort, "manual");
  assert.equal(savedView.state.showBackground, true);
  assert.equal(writeDefaultWorkspaceOrder(undefined, { projectKey: "host:h:/a", pinned: false, visibleKeys: [], reorderedVisibleKeys: [] }), null);
});

test("writeDefaultProjectOrder preserves hidden projects, strict v3 keys, and sidebar-view sort", () => {
  const items: Record<string, string> = {
    [ORDER_STORAGE_KEY]: JSON.stringify({
      state: {
        projectOrder: ["host:h:/empty", "host:h:/a", "host:h:/b", "host:h:/c"],
        pinnedWorkspaceOrder: ["h:p1"],
        workspaceOrderByProject: { "host:h:/a": ["h:w1"] },
        extraUnknown: true,
      },
      version: 3,
    }),
    [VIEW_STORAGE_KEY]: JSON.stringify({
      state: { workspaceSort: "lastPrompt" },
      version: 8,
    }),
  };
  const next = writeDefaultProjectOrder(storage(items), {
    visibleKeys: ["host:h:/a", "host:h:/b", "host:h:/c"],
    reorderedVisibleKeys: ["host:h:/c", "host:h:/a", "host:h:/b"],
  });
  assert.deepEqual(next?.projects, ["host:h:/empty", "host:h:/c", "host:h:/a", "host:h:/b"]);
  assert.deepEqual(next?.pinned, ["h:p1"]);
  assert.deepEqual(next?.workspaces, { "host:h:/a": ["h:w1"] });
  assert.equal(next?.sort, "lastPrompt");

  const savedOrder = JSON.parse(items[ORDER_STORAGE_KEY]!);
  assert.equal(savedOrder.version, 3);
  assert.equal("extraUnknown" in savedOrder.state, false);
  assert.equal(JSON.parse(items[VIEW_STORAGE_KEY]!).state.workspaceSort, "lastPrompt");
  assert.equal(writeDefaultProjectOrder(undefined, { visibleKeys: [], reorderedVisibleKeys: [] }), null);
});

test("moveItem and computeDropIndex handle normal and edge moves", () => {
  assert.deepEqual(moveItem(["a", "b", "c"], 0, 2), ["b", "c", "a"]);
  assert.deepEqual(moveItem(["a", "b", "c"], 2, 0), ["c", "a", "b"]);
  assert.deepEqual(moveItem(["a", "b", "c"], 0, -1), ["a", "b", "c"]);
  assert.deepEqual(moveItem(["a", "b", "c"], 2, 5), ["a", "b", "c"]);

  const layouts = {
    a: { y: 0, height: 36 },
    b: { y: 36, height: 36 },
    c: { y: 72, height: 108 }, // expanded fork tree
  };
  assert.equal(computeDropIndex(["a", "b", "c"], "a", layouts, 10), 0);
  assert.equal(computeDropIndex(["a", "b", "c"], "a", layouts, 60), 1);
  assert.equal(computeDropIndex(["a", "b", "c"], "a", layouts, 140), 2);
  assert.equal(computeDropIndex(["a", "b", "c"], "c", layouts, 10), 0);
  assert.equal(computeDropIndex(["a", "b", "c"], "c", layouts, 30), 1);
});

test("iconTone matches the default sidebar's project icon colours", () => {
  // Seen in Paseo's default view: notarepo is green, project is pink.
  assert.equal(iconTone("host:srv_XtWVxlhiybEX:/tmp/pt-demo/notarepo"), "#388068");
  assert.equal(iconTone("host:srv_XtWVxlhiybEX:/tmp/pt-demo/notarepo/project"), "#b05c80");
});
