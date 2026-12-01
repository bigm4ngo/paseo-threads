import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildHandoffPacket,
  buildManifest,
  buildTurns,
  formatTranscript,
  lastMessages,
  selectTurns,
  type TimelineEntryLike,
} from "../shared/turns.ts";

const user = (text: string): TimelineEntryLike => ({ item: { type: "user_message", text }, timestamp: "t" });
const reply = (text: string): TimelineEntryLike => ({ item: { type: "assistant_message", text } });
const tool = (name: string, command?: string): TimelineEntryLike => ({
  item: { type: "tool_call", name, detail: command ? { type: "shell", command } : {} },
});

const timeline: TimelineEntryLike[] = [
  { item: { type: "notification", text: "before any prompt" } },
  user("first"),
  { item: { type: "reasoning", text: "hidden" } },
  reply("a"),
  tool("Bash", "ls -la"),
  reply("b"),
  user("second"),
  reply("c"),
  user("third"),
];

test("buildTurns groups items by user message and skips reasoning and preamble", () => {
  const turns = buildTurns(timeline);
  assert.equal(turns.length, 3);
  assert.deepEqual(
    turns.map((t) => [t.n, t.userText, t.assistantText, t.tools]),
    [
      [1, "first", "a\n\nb", ["Bash(ls -la)"]],
      [2, "second", "c", []],
      [3, "third", "", []],
    ],
  );
});

test("selectTurns handles all, last and custom ranges", () => {
  const turns = buildTurns(timeline);
  assert.deepEqual(selectTurns(turns, { kind: "all" }).map((t) => t.n), [1, 2, 3]);
  assert.deepEqual(selectTurns(turns, { kind: "last", count: 2 }).map((t) => t.n), [2, 3]);
  assert.deepEqual(selectTurns(turns, { kind: "last", count: 9 }).map((t) => t.n), [1, 2, 3]);
  assert.deepEqual(selectTurns(turns, { kind: "custom", turns: [3, 1, 7] }).map((t) => t.n), [1, 3]);
});

test("lastMessages flattens turns and keeps the newest", () => {
  const turns = buildTurns(timeline);
  assert.deepEqual(lastMessages(turns, 2), [
    { role: "assistant", text: "c" },
    { role: "user", text: "third" },
  ]);
  assert.deepEqual(lastMessages(turns, 0), []);
});

test("formatTranscript includes prompts, replies and tool digests", () => {
  const text = formatTranscript(buildTurns(timeline).slice(0, 1), "History");
  assert.match(text, /^# History/);
  assert.match(text, /\*\*User:\*\*\nfirst/);
  assert.match(text, /\*\*Assistant:\*\*\na\n\nb/);
  assert.match(text, /_Tools used: Bash\(ls -la\)_/);
});

test("buildManifest reports moves, leftovers and safety warnings", () => {
  const turns = buildTurns(timeline);
  const base = {
    turns,
    selected: turns.slice(1),
    fromModel: "claude/opus",
    toModel: "claude/sonnet",
    sourceRunning: false,
    dirty: false,
  };
  const same = buildManifest({ ...base, workspaceMode: "same" });
  assert.match(same.moves[0]!, /^2 of 3 turns/);
  assert.match(same.moves[1]!, /^0 tool-call digests/);
  assert.ok(same.staysBehind.includes("1 omitted turn"));
  assert.deepEqual(same.warnings, []);

  const risky = buildManifest({ ...base, workspaceMode: "same", sourceRunning: true, toModel: "codex/gpt" });
  assert.equal(risky.warnings.length, 2);

  const worktree = buildManifest({ ...base, workspaceMode: "worktree", dirty: true, selected: [] });
  assert.ok(worktree.staysBehind.includes("Uncommitted changes in the source checkout"));
  assert.equal(worktree.warnings.length, 2);
});

test("buildHandoffPacket carries the instruction and the selected turns", () => {
  const turns = buildTurns(timeline);
  const manifest = buildManifest({
    turns,
    selected: turns,
    workspaceMode: "same",
    fromModel: "a/x",
    toModel: "a/y",
    sourceRunning: false,
    dirty: null,
  });
  const packet = buildHandoffPacket({
    sourceTitle: "Fix login",
    cwd: "/repo",
    fromModel: "a/x",
    toModel: "a/y",
    selected: turns,
    nextInstruction: "Write the tests",
    manifest,
  });
  assert.match(packet, /Source: Fix login \(a\/x\)/);
  assert.match(packet, /## Next instruction\nWrite the tests/);
  assert.match(packet, /## Turn 3/);
});

test("withoutLaunchContext keeps the launch prompt and drops attached history, packets and transcripts", async () => {
  const { HISTORY_NOTE, withoutLaunchContext } = await import("../shared/turns.ts");
  assert.equal(withoutLaunchContext(`Reply with exactly: done\n\n${HISTORY_NOTE}\n\n# Conversation from "x"`), "Reply with exactly: done");
  assert.equal(withoutLaunchContext("Implement it.\n\n# Handoff packet\n\n- Source: x"), "Implement it.");
  assert.equal(withoutLaunchContext('Continue.\n\n# Side chat "Why?" (started beside "main")'), "Continue.");
  assert.equal(withoutLaunchContext("A plain prompt with # Handoff packet mid-line stays"), "A plain prompt with # Handoff packet mid-line stays");
});
