import assert from "node:assert/strict";
import { test } from "node:test";
import { perf } from "../shared/perf.ts";
import { poolKey, SideAgentPool, type PoolAgentHandleLike, type PoolPaseoLike, type WarmSpec } from "../server/pool.ts";

interface MockAgent extends PoolAgentHandleLike {
  archived: boolean;
}

function createMockApi(delayMs = 5) {
  let seq = 0;
  const created: MockAgent[] = [];
  const api: PoolPaseoLike<MockAgent> = {
    agents: {
      ref(id: string) {
        return { id, archived: false, async archive() {} };
      },
    },
    workspaces: {
      ref() {
        return {
          agents: {
            async create() {
              if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
              const handle: MockAgent = {
                id: `warm-${++seq}`,
                archived: false,
                async archive() {
                  handle.archived = true;
                },
              };
              created.push(handle);
              return handle;
            },
          },
        };
      },
    },
  };
  return { api, created };
}

const spec = (model: string): WarmSpec => ({
  workspaceId: "ws-1",
  parentAgentId: "parent-1",
  mode: "advice",
  model,
  thinkingOptionId: null,
  modeId: "plan",
  systemPrompt: "prompt",
});

test("SideAgentPool warms, acquires, joins in-flight warm, and enforces LRU maxWarm", async (t) => {
  perf.reset();
  const pool = new SideAgentPool<MockAgent>({ maxWarm: 2, ttlMs: 60_000 });
  t.after(() => pool.disposeAll());
  const { api, created } = createMockApi(10);

  // Join in-flight warm immediately via acquire.
  pool.warm(api, spec("m1"));
  const hit = await pool.acquire(poolKey(spec("m1")));
  assert.equal(hit?.agentId, "warm-1");
  assert.equal(created.length, 1);
  assert.equal(perf.sideHits, 1);
  assert.equal(pool.hasLiveAgent("warm-1"), false);

  // Fill pool to maxWarm=2, touch m2, then warm m4 -> m3 should be evicted & archived.
  pool.warm(api, spec("m2"));
  await new Promise((r) => setTimeout(r, 20));
  pool.warm(api, spec("m3"));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pool.readyCount(), 2);

  // Touch m2 so m3 becomes oldest.
  pool.warm(api, spec("m2"));
  pool.warm(api, spec("m4"));
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(pool.readyCount(), 2);
  const m3 = created.find((a) => a.id === "warm-3")!;
  assert.equal(m3.archived, true);
  assert.equal(pool.hasLiveAgent("warm-2"), true);
  assert.equal(pool.hasLiveAgent("warm-4"), true);

  // Acquire miss.
  const miss = await pool.acquire(poolKey(spec("unknown")));
  assert.equal(miss, null);
  assert.equal(perf.sideMisses, 1);
});

test("SideAgentPool expires stale entries and disposeAll archives in-flight agents", async () => {
  const pool = new SideAgentPool<MockAgent>({ maxWarm: 2, ttlMs: 15 });
  const { api, created } = createMockApi(15);

  pool.warm(api, spec("short-ttl"));
  await new Promise((r) => setTimeout(r, 40));
  pool.reapExpired();
  assert.equal(pool.readyCount(), 0);
  assert.equal(created[0]?.archived, true);

  // In-flight warm cancelled by disposeAll.
  pool.warm(api, spec("inflight"));
  await pool.disposeAll();
  assert.equal(created[1]?.archived, true);
});
