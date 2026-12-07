import assert from "node:assert/strict";
import { test } from "node:test";
import { perf } from "../shared/perf.ts";
import { ServerCaches, TimelineCache, type ProviderModeSourceLike, type TimelinePageLike, type TimelineSourceLike } from "../server/cache.ts";

function makeTimelineApi(pages: TimelinePageLike[]) {
  let calls = 0;
  const api: TimelineSourceLike = {
    agents: {
      ref() {
        return {
          timeline: {
            async refetch(options) {
              calls++;
              await new Promise((r) => setTimeout(r, 5));
              if (options?.direction === "before") {
                return pages[1] ?? { entries: [], hasOlder: false };
              }
              return pages[0] ?? { entries: [], hasOlder: false };
            },
          },
        };
      },
    },
  };
  return { api, getCalls: () => calls };
}

test("TimelineCache coalesces concurrent getTurns and serves subsequent calls from RAM", async () => {
  perf.reset();
  const cache = new TimelineCache(2);
  const { api, getCalls } = makeTimelineApi([
    {
      entries: [
        { item: { type: "user_message", text: "q2" }, turnId: "t2" },
        { item: { type: "assistant_message", text: "a2" }, turnId: "t2" },
      ],
      hasOlder: true,
      startCursor: { epoch: "e1", seq: 1 },
    },
    {
      entries: [
        { item: { type: "user_message", text: "q1" }, turnId: "t1" },
        { item: { type: "assistant_message", text: "a1" }, turnId: "t1" },
      ],
      hasOlder: false,
    },
  ]);

  const [a, b] = await Promise.all([cache.getTurns(api, "agent-1"), cache.getTurns(api, "agent-1")]);
  assert.equal(getCalls(), 2); // 1 tail + 1 before page shared by both callers
  assert.equal(a.length, 2);
  assert.equal(b.length, 2);
  assert.equal(cache.getCachedTurnCount("agent-1"), 2);

  const c = await cache.getTurns(api, "agent-1");
  assert.equal(getCalls(), 2);
  assert.equal(c.length, 2);
  assert.equal(perf.timelineHits, 2);
  assert.equal(perf.timelineMisses, 1);

  // Evict oldest when exceeding maxEntries=2.
  await cache.getTurns(api, "agent-2");
  await cache.getTurns(api, "agent-3");
  assert.equal(cache.getCachedTurnCount("agent-1"), null);
  assert.equal(cache.getCachedTurnCount("agent-2"), 2);
  assert.equal(cache.getCachedTurnCount("agent-3"), 2);
});

test("TimelineCache.getContextTurns skips older pages and onTurnAfter updates incrementally", async () => {
  const pageCalls: unknown[] = [];
  let tailEntries: TimelinePageLike["entries"] = [
    { item: { type: "user_message", text: "recent" }, turnId: "t10" },
    { item: { type: "assistant_message", text: "reply" }, turnId: "t10" },
  ];
  const api: TimelineSourceLike = {
    agents: {
      ref() {
        return {
          timeline: {
            async refetch(options) {
              pageCalls.push(options);
              if (options?.direction === "before") {
                return { entries: [{ item: { type: "user_message", text: "old" }, turnId: "t1" }], hasOlder: false };
              }
              if (options?.wholeTurns) {
                return { entries: tailEntries, hasOlder: false };
              }
              return { entries: tailEntries, hasOlder: true, startCursor: { epoch: "e", seq: 1 } };
            },
          },
        };
      },
    },
  };

  const cache = new TimelineCache(10);
  const ctxTurns = await cache.getContextTurns(api, "a1", 8);
  assert.equal(ctxTurns.length, 1);
  assert.equal(ctxTurns[0]?.userText, "recent");

  // Wait for background warm triggered because hasOlder was true.
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cache.getCachedTurnCount("a1"), 2);

  // Incremental new turn append via agent.turn.after.
  tailEntries = [
    { item: { type: "user_message", text: "next" }, turnId: "t11" },
    { item: { type: "assistant_message", text: "done" }, turnId: "t11" },
  ];
  const count = await cache.onTurnAfter(api, "a1", "t11");
  assert.equal(count, 3);
  const turns = await cache.getTurns(api, "a1");
  assert.equal(turns.length, 3);
  assert.equal(turns[2]?.n, 3);
  assert.equal(turns[2]?.userText, "next");
});

test("ServerCaches.getReadOnlyMode caches resolved modes and never caches errors", async () => {
  const caches = new ServerCaches();
  let calls = 0;
  let shouldFail = true;
  const api: ProviderModeSourceLike = {
    providers: {
      async listModes() {
        calls++;
        if (shouldFail) throw new Error("provider unavailable");
        return { modes: [{ id: "plan" }, { id: "edit" }] };
      },
    },
  };

  await assert.rejects(caches.getReadOnlyMode(api, "claude"), /provider unavailable/);
  shouldFail = false;
  assert.equal(await caches.getReadOnlyMode(api, "claude"), "plan");
  assert.equal(await caches.getReadOnlyMode(api, "claude"), "plan");
  assert.equal(calls, 2); // failed once + cached once
});
