import assert from "node:assert/strict";
import { test } from "node:test";
import { iconTone, projectOrderKey, rankIn, readDefaultSidebarOrder } from "../shared/sidebarOrder.ts";

const storage = (items: Record<string, string>) => ({ getItem: (key: string) => items[key] ?? null });

test("readDefaultSidebarOrder reads Paseo's saved order and sort, and survives bad data", () => {
  const order = readDefaultSidebarOrder(
    storage({
      "sidebar-project-workspace-order": JSON.stringify({
        state: { projectOrder: ["host:h:/b", 4, "host:h:/a"], workspaceOrderByProject: { "host:h:/a": ["h:w2", "h:w1"] } },
        version: 3,
      }),
      "sidebar-view": JSON.stringify({ state: { workspaceSort: "manual" }, version: 8 }),
    }),
  );
  assert.deepEqual(order, { projects: ["host:h:/b", "host:h:/a"], workspaces: { "host:h:/a": ["h:w2", "h:w1"] }, sort: "manual" });
  assert.deepEqual(readDefaultSidebarOrder(storage({ "sidebar-view": "{not json" })), { projects: [], workspaces: {}, sort: "created" });
  assert.deepEqual(readDefaultSidebarOrder(undefined), { projects: [], workspaces: {}, sort: "created" });
});

test("projectOrderKey matches host keys, then a remote by repo name", () => {
  const order = readDefaultSidebarOrder(
    storage({
      "sidebar-project-workspace-order": JSON.stringify({
        state: { projectOrder: ["host:h:/home/u/Plugins", "remote:github.com/me/Repo", "remote:github.com/me/mono#subdir:x"] },
      }),
    }),
  );
  assert.equal(projectOrderKey(order, { hostId: "h", id: "p1", rootPath: "/home/u/Plugins" }), "host:h:/home/u/Plugins");
  assert.equal(projectOrderKey(order, { hostId: "h", id: "p2", rootPath: "/src/repo" }), "remote:github.com/me/Repo");
  assert.equal(projectOrderKey(order, { hostId: "h", id: "p3", rootPath: "/src/mono" }), null);
  assert.equal(projectOrderKey(order, { hostId: "other", id: "p1", rootPath: "/home/u/Plugins" }), null);
  assert.equal(rankIn(order.projects, "remote:github.com/me/Repo"), 1);
  assert.equal(rankIn(order.projects, null), Number.POSITIVE_INFINITY);
});

test("iconTone matches the default sidebar's project icon colours", () => {
  // Seen in Paseo's default view: notarepo is green, project is pink.
  assert.equal(iconTone("host:srv_XtWVxlhiybEX:/tmp/pt-demo/notarepo"), "#388068");
  assert.equal(iconTone("host:srv_XtWVxlhiybEX:/tmp/pt-demo/notarepo/project"), "#b05c80");
});
