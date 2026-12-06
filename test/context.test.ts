import assert from "node:assert/strict";
import { test } from "node:test";
import { contextGroup, contextMarker, contextWindow, groupChats, type ContextCopy } from "../shared/context.ts";
import type { Turn } from "../shared/turns.ts";

const turn = (n: number, reply = true): Turn => ({
  n,
  userText: `q${n}`,
  assistantText: reply ? `a${n}` : "",
  tools: [],
  time: `2026-12-0${n}T10:00:00.000Z`,
});
const copy = (toTurn: number, extra: Partial<ContextCopy> = {}): ContextCopy => ({
  fromTurn: toTurn,
  toTurn,
  turnTime: null,
  takenAt: 0,
  reason: "started",
  atMessage: 0,
  ...extra,
});

test("contextWindow reports the turns the last N messages actually come from", () => {
  const turns = [turn(1), turn(2), turn(3), turn(4, false)];
  const w = contextWindow(turns, 4);
  assert.deepEqual(w.messages.map((m) => m.text), ["a2", "q3", "a3", "q4"]);
  assert.equal(w.fromTurn, 2);
  assert.equal(w.toTurn, 4);
  assert.equal(w.turnTime, Date.parse("2026-12-04T10:00:00.000Z"));
  assert.deepEqual(contextWindow(turns, 0), { messages: [], fromTurn: 0, toTurn: 0, turnTime: null });
  assert.deepEqual(contextWindow([], 8), { messages: [], fromTurn: 0, toTurn: 0, turnTime: null });
});

test("contextGroup: current, older turns, refresh pending, new and unrecorded chats", () => {
  const sent = [{}];
  assert.equal(contextGroup({ messages: sent, contextLog: [copy(5)] }, 5).key, "current");
  assert.equal(contextGroup({ messages: sent, contextLog: [copy(3)] }, 5).label, "Up to turn 3");
  assert.equal(contextGroup({ messages: sent, contextLog: [copy(3)], contextReason: "refreshed" }, 5).key, "current");
  assert.equal(contextGroup({ messages: sent, contextLog: [copy(3)], contextReason: "edited" }, 5).key, "turn-3");
  assert.equal(contextGroup({ messages: [] }, 5).key, "current");
  assert.equal(contextGroup({ messages: sent }, 5).key, "unknown");
  assert.equal(contextGroup({ messages: sent, contextLog: [copy(0)] }, 5).label, "No main-session context");
});

test("groupChats orders Current, then newest turn first, then Unknown", () => {
  const chats = [
    { id: "old", messages: [{}], contextLog: [copy(2)] },
    { id: "legacy", messages: [{}] },
    { id: "now", messages: [{}], contextLog: [copy(7)] },
    { id: "mid", messages: [{}], contextLog: [copy(5)] },
    { id: "mid2", messages: [{}], contextLog: [copy(5)] },
  ];
  const groups = groupChats(chats, 7);
  assert.deepEqual(groups.map((g) => g.group.label), ["Current", "Up to turn 5", "Up to turn 2", "Unknown"]);
  assert.deepEqual(groups[1]!.chats.map((c) => c.id), ["mid", "mid2"]);
});

test("contextMarker names the turns received and the reason", () => {
  const t = () => "2 Dec 4:10 pm";
  assert.equal(contextMarker(copy(14, { fromTurn: 11, reason: "refreshed" }), t), "Context: main-session turns 11–14, taken 2 Dec 4:10 pm · refreshed");
  assert.equal(contextMarker(copy(3), t), "Context: main-session turn 3, taken 2 Dec 4:10 pm · started");
  assert.equal(contextMarker(copy(0), t), "Context: no main-session messages, taken 2 Dec 4:10 pm · started");
});
