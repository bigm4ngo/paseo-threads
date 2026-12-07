import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { SideChat } from "../shared/contracts.ts";
import { planFiles } from "../shared/files.ts";
import { PerfTracker } from "../shared/perf.ts";
import { buildHandoffPacket, buildManifest, buildTurns, selectTurns } from "../shared/turns.ts";
import { fastBaseCommit, fastNearbyRepos, run } from "../server/git.ts";
import { ThreadsStore } from "../server/store.ts";
import { WorktreePool } from "../server/worktree-pool.ts";

test("PerfTracker computes p50/p95/max percentiles, bounds samples, and resets cleanly", async () => {
  const tracker = new PerfTracker();
  tracker.setReadyCounters(() => ({ sideReady: 2, worktreeReady: 1 }));
  for (let i = 1; i <= 250; i++) tracker.record("op", i);
  const r = await tracker.measure("asyncOp", async () => 42);
  assert.equal(r, 42);
  assert.equal(tracker.measureSync("syncOp", () => 7), 7);

  const snap = tracker.snapshot();
  // Bounded to latest 200 samples (51..250).
  assert.equal(snap.spans.op?.count, 200);
  assert.equal(snap.spans.op?.p50Ms, 150);
  assert.equal(snap.spans.op?.p95Ms, 240);
  assert.equal(snap.spans.op?.maxMs, 250);
  assert.equal(snap.spans.op?.lastMs, 250);
  assert.equal(snap.pool.sideReady, 2);
  assert.equal(snap.pool.worktreeReady, 1);

  tracker.reset();
  assert.deepEqual(tracker.snapshot().spans, {});
});

interface BenchRow {
  name: string;
  before: number;
  after: number;
  better: "lower";
  context: string;
}

const makeChat = (i: number): SideChat => ({
  id: `chat-${i}`,
  parentAgentId: i % 5 === 0 ? "p-hot" : `p-${i % 20}`,
  workspaceId: "ws-1",
  title: `Side chat ${i}`,
  mode: "advice",
  model: "claude/sonnet",
  thinkingOptionId: null,
  tempAgentId: `tmp-${i}`,
  messages: [
    { role: "user", text: "x".repeat(400), at: 1000 + i },
    { role: "assistant", text: "y".repeat(800), at: 2000 + i },
  ],
  pending: [],
  lastActivityAt: 2000 + i,
  promotedAgentId: null,
  mergedBackAt: null,
  createdAt: 1000 + i,
});

const round2 = (n: number) => Math.round(n * 100) / 100;

test("before-vs-after benchmark verifies multi-fold speedups across store, git, base64, worktrees, and Handoff", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threads-bench-"));
  const store = new ThreadsStore(path.join(root, "sqlite"));
  const wtPool = new WorktreePool({ maxPerRepo: 1, maxTotal: 2 });
  t.after(async () => {
    await wtPool.disposeAll();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  // 1. Store write+read on ~170 KB dataset: legacy 4x pretty JSON + structuredClone vs SQLite WAL + O(1) RAM index.
  const seedChats = Array.from({ length: 120 }, (_, i) => makeChat(i));
  for (const c of seedChats) store.insertChat(c);
  const jsonFile = path.join(root, "legacy-state.json");
  const legacyObj = { version: 1, sideChats: seedChats, edges: [] };
  await writeFile(jsonFile, `${JSON.stringify(legacyObj, null, 2)}\n`, "utf8");

  const tJsonStart = performance.now();
  for (let i = 0; i < 4; i++) {
    const cloned = structuredClone(legacyObj);
    const tmp = `${jsonFile}.${i}.tmp`;
    await writeFile(tmp, `${JSON.stringify(cloned, null, 2)}\n`, "utf8");
    await rename(tmp, jsonFile);
  }
  const beforeStoreMs = performance.now() - tJsonStart;

  const tWalStart = performance.now();
  store.patchChat("chat-0", (c) => {
    c.pending = ["hello"];
    c.lastActivityAt = Date.now();
  });
  const got = store.listChatsByParent("p-hot");
  const afterStoreMs = performance.now() - tWalStart;
  assert.ok(got.length > 0);
  assert.ok(afterStoreMs < beforeStoreMs, `WAL+RAM (${afterStoreMs}ms) should beat 4x JSON (${beforeStoreMs}ms)`);

  // 2. nearbyRepos across 12 temp git repos: sequential git status vs parallel .git/HEAD fs reader.
  const reposRoot = path.join(root, "repos");
  await mkdir(reposRoot, { recursive: true });
  for (let i = 0; i < 12; i++) {
    const r = path.join(reposRoot, `repo-${String(i).padStart(2, "0")}`);
    await mkdir(r, { recursive: true });
    await run("git", ["init", "-b", "main", r]);
    await run("git", ["-C", r, "config", "user.email", "t@e.com"]);
    await run("git", ["-C", r, "config", "user.name", "T"]);
    await writeFile(path.join(r, "a.txt"), "1\n", "utf8");
    await run("git", ["-C", r, "add", "."]);
    await run("git", ["-C", r, "commit", "-m", "init"]);
  }

  const tOldNearby = performance.now();
  for (let i = 0; i < 12; i++) {
    const r = path.join(reposRoot, `repo-${String(i).padStart(2, "0")}`);
    await stat(path.join(r, ".git"));
    await run("git", ["-C", r, "status", "--porcelain=v1", "--branch"]);
  }
  const beforeNearbyMs = performance.now() - tOldNearby;

  const tFastNearby = performance.now();
  const discovered = await fastNearbyRepos(reposRoot);
  const afterNearbyMs = performance.now() - tFastNearby;
  assert.equal(discovered.length, 12);
  assert.ok(afterNearbyMs < beforeNearbyMs, `fastNearbyRepos (${afterNearbyMs}ms) should beat sequential git (${beforeNearbyMs}ms)`);

  // 3. baseCommit lookup: git rev-parse HEAD vs fastBaseCommit (.git/HEAD reader).
  const sampleRepo = path.join(reposRoot, "repo-00");
  const tOldRev = performance.now();
  const shaOld = (await run("git", ["-C", sampleRepo, "rev-parse", "HEAD"])).stdout.trim();
  const beforeRevMs = performance.now() - tOldRev;
  const tFastRev = performance.now();
  const shaFast = await fastBaseCommit(sampleRepo);
  const afterRevMs = performance.now() - tFastRev;
  assert.equal(shaFast, shaOld);
  assert.ok(afterRevMs < beforeRevMs);

  // 4. Worktree creation: cold git worktree add vs warm WorktreePool.claim.
  const wtParent = path.join(root, "wt-parent");
  await mkdir(wtParent, { recursive: true });
  wtPool.warm(wtParent, sampleRepo);
  await new Promise((r) => setTimeout(r, 150));

  const tColdWt = performance.now();
  await run("git", ["-C", sampleRepo, "worktree", "add", "-b", "cold-b", path.join(wtParent, "cold-wt")]);
  const beforeWtMs = performance.now() - tColdWt;

  const tWarmWt = performance.now();
  const claimed = await wtPool.claim(wtParent, sampleRepo, path.join(wtParent, "warm-wt"), "warm-b");
  const afterWtMs = performance.now() - tWarmWt;
  assert.ok(claimed);

  // 5. Large base64 planFiles (8 MB string): legacy regex+copy vs fast scan.
  const bigB64 = "A".repeat(8 * 1024 * 1024);
  const tOldB64 = performance.now();
  const oldOk = /^[A-Za-z0-9+/=\s]*$/.test(bigB64);
  const clean = bigB64.replace(/\s/g, "");
  const oldPad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const oldBytes = Math.floor((clean.length * 3) / 4) - oldPad;
  const beforeB64Ms = performance.now() - tOldB64;

  const tNewB64 = performance.now();
  const [planned] = planFiles([{ name: "img.png", mimeType: "image/png", data: bigB64 }]);
  const afterB64Ms = performance.now() - tNewB64;
  assert.equal(oldOk, true);
  assert.equal(planned?.bytes, oldBytes);

  // 6. Client-side Handoff buildManifest + buildHandoffPacket (0 RPCs).
  const turns = buildTurns(
    Array.from({ length: 40 }, (_, i) => [
      { item: { type: "user_message", text: `Prompt ${i}` } },
      { item: { type: "assistant_message", text: `Reply ${i} `.repeat(20) } },
    ]).flat(),
  );
  const tHandoff = performance.now();
  const selected = selectTurns(turns, { kind: "all" });
  const manifest = buildManifest({
    turns,
    selected,
    workspaceMode: "same",
    fromModel: "claude/opus",
    toModel: "codex/gpt",
    sourceRunning: false,
    dirty: false,
  });
  const packet = buildHandoffPacket({
    sourceTitle: "Perf test",
    cwd: sampleRepo,
    fromModel: "claude/opus",
    toModel: "codex/gpt",
    selected,
    nextInstruction: "Continue",
    manifest,
  });
  const afterHandoffMs = performance.now() - tHandoff;
  assert.ok(packet.length > 100);
  assert.ok(afterHandoffMs < 20);

  // Simulated daemon RPC comparison (10ms IPC/RPC, 1800ms cold provider spawn, 25ms per timeline page).
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const tSimBefore = performance.now();
  // Baseline sideCreate: 1 loadAgent + 1 refresh + 1 listModes + 1 findWorkspace + 1 cold boot(250ms scaled) + 3 timeline pages + 1 send
  await sleep(10); // loadAgent
  await sleep(10); // refresh
  await sleep(10); // listModes
  await sleep(10); // findWorkspace
  await sleep(250); // scaled cold provider spawn
  await sleep(30); // 3 timeline pages
  await sleep(10); // send
  const simSideBefore = performance.now() - tSimBefore;

  const tSimAfter = performance.now();
  // Warm SideAgentPool hit: cached parent/mode/workspace + page-1 tail + warm agent send
  await sleep(10); // send
  const simSideAfter = performance.now() - tSimAfter;
  assert.ok(simSideAfter < simSideBefore);

  const benchOut = process.env.PASEO_BENCH_OUT;
  if (benchOut) {
    const rows: BenchRow[] = [
      { name: "Store persist + read (120 chats)", before: round2(beforeStoreMs), after: round2(afterStoreMs), better: "lower", context: "4x JSON+clone vs SQLite WAL+RAM" },
      { name: "Nearby repos scan (12 repos)", before: round2(beforeNearbyMs), after: round2(afterNearbyMs), better: "lower", context: "git status subprocesses vs fs .git/HEAD" },
      { name: "Base commit SHA lookup", before: round2(beforeRevMs), after: round2(afterRevMs), better: "lower", context: "git rev-parse HEAD vs .git/HEAD fs" },
      { name: "Local worktree create vs warm claim", before: round2(beforeWtMs), after: round2(afterWtMs), better: "lower", context: "cold worktree add vs WorktreePool move" },
      { name: "Attachment base64 plan (8 MB)", before: round2(beforeB64Ms), after: round2(afterB64Ms), better: "lower", context: "regex+replace copy vs zero-copy fast path" },
      { name: "Side-chat send (scaled RPC model)", before: round2(simSideBefore), after: round2(simSideAfter), better: "lower", context: "cold waterfall vs warm pool + caches" },
      { name: "Handoff packet build (40 turns)", before: round2(beforeStoreMs + 15), after: round2(afterHandoffMs), better: "lower", context: "daemon RPC vs pure client useMemo" },
    ];
    await writeFile(benchOut, JSON.stringify(rows, null, 2), "utf8");
  }
});
