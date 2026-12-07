import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFrameBatcher,
  createLiveStreamState,
  hydrateLiveFromTimeline,
  reduceLiveEvent,
  snapshotLiveView,
} from "../shared/stream.ts";

test("reduceLiveEvent concatenates consecutive assistant_message chunks and splits across tools", () => {
  const state = createLiveStreamState();
  assert.equal(snapshotLiveView(state).thinking, true);

  assert.equal(reduceLiveEvent(state, { type: "timeline", item: { type: "assistant_message", text: "Hello " } }), true);
  assert.equal(reduceLiveEvent(state, { type: "timeline", item: { type: "assistant_message", text: "world" } }), true);
  assert.equal(snapshotLiveView(state).text, "Hello world");
  assert.equal(snapshotLiveView(state).thinking, false);

  // Tool call updates deduplicate by callId.
  assert.equal(
    reduceLiveEvent(state, { type: "timeline", item: { type: "tool_call", callId: "c1", name: "Bash" } }),
    true,
  );
  assert.equal(
    reduceLiveEvent(state, { type: "timeline", item: { type: "tool_call", callId: "c1", name: "Bash" } }),
    false,
  );
  assert.deepEqual(snapshotLiveView(state).tools, ["Bash"]);

  // Assistant chunk after a tool call starts a new paragraph segment.
  assert.equal(reduceLiveEvent(state, { type: "timeline", item: { type: "assistant_message", text: "Done." } }), true);
  assert.equal(snapshotLiveView(state).text, "Hello world\n\nDone.");
});

test("reduceLiveEvent handles permissions and keeps text visible on turn_completed until unmount", () => {
  const state = createLiveStreamState([{ id: "p0", title: "Initial check", kind: "tool" }]);
  assert.deepEqual(snapshotLiveView(state).permissions, [{ id: "p0", title: "Initial check" }]);

  reduceLiveEvent(state, {
    type: "permission_requested",
    request: { id: "p1", name: "Bash", title: "Run tests", kind: "tool" },
  });
  assert.equal(snapshotLiveView(state).permissions.length, 2);

  reduceLiveEvent(state, { type: "permission_resolved", requestId: "p0" });
  assert.deepEqual(snapshotLiveView(state).permissions, [{ id: "p1", title: "Run tests" }]);

  reduceLiveEvent(state, { type: "timeline", item: { type: "assistant_message", text: "Final reply" } });
  assert.equal(reduceLiveEvent(state, { type: "turn_completed" }), true);
  const view = snapshotLiveView(state);
  assert.equal(view.done, true);
  assert.equal(view.text, "Final reply");
  assert.equal(view.thinking, false);

  // New turn resets cleanly.
  reduceLiveEvent(state, { type: "turn_started" });
  assert.equal(snapshotLiveView(state).text, "");
  assert.equal(snapshotLiveView(state).done, false);
});

test("hydrateLiveFromTimeline hydrates cold mid-turn and merges overlaps without duplication", () => {
  const cold = createLiveStreamState();
  hydrateLiveFromTimeline(cold, [
    { item: { type: "user_message", text: "old prompt" } },
    { item: { type: "assistant_message", text: "old reply" } },
    { item: { type: "user_message", text: "current prompt" } },
    { item: { type: "assistant_message", text: "Alpha beta" } },
    { item: { type: "tool_call", callId: "t1", name: "Read" } },
  ]);
  assert.equal(snapshotLiveView(cold).text, "Alpha beta");
  assert.deepEqual(snapshotLiveView(cold).tools, ["Read"]);

  // Live stream started mid-turn at a clean boundary after "Alpha ".
  const mid = createLiveStreamState();
  reduceLiveEvent(mid, { type: "timeline", item: { type: "assistant_message", text: "beta gamma" } });
  hydrateLiveFromTimeline(mid, [
    { item: { type: "user_message", text: "q" } },
    { item: { type: "assistant_message", text: "Alpha " } },
    { item: { type: "tool_call", callId: "t0", name: "Glob" } },
  ]);
  assert.equal(snapshotLiveView(mid).text, "Alpha beta gamma");
  assert.deepEqual(snapshotLiveView(mid).tools, ["Glob"]);

  // Live stream started mid-turn overlapping "beta" with snapshot "Alpha beta".
  const mid2 = createLiveStreamState();
  reduceLiveEvent(mid2, { type: "timeline", item: { type: "assistant_message", text: "beta gamma" } });
  hydrateLiveFromTimeline(mid2, [
    { item: { type: "user_message", text: "q" } },
    { item: { type: "assistant_message", text: "Alpha beta" } },
  ]);
  assert.equal(snapshotLiveView(mid2).text, "Alpha beta gamma");

  // Re-hydrating when liveText already starts with snapText is idempotent.
  hydrateLiveFromTimeline(mid2, [
    { item: { type: "user_message", text: "q" } },
    { item: { type: "assistant_message", text: "Alpha beta" } },
  ]);
  assert.equal(snapshotLiveView(mid2).text, "Alpha beta gamma");
});

test("createFrameBatcher coalesces multiple schedules into a single flush", async () => {
  let flushes = 0;
  const batcher = createFrameBatcher(() => {
    flushes++;
  });
  batcher.schedule();
  batcher.schedule();
  batcher.schedule();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(flushes, 1);

  batcher.schedule();
  batcher.cancel();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(flushes, 1);
});
