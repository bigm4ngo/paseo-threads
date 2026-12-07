import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { perf } from "../shared/perf.ts";
import { fastBaseCommit, readHeadFast, run } from "../server/git.ts";
import { WorktreePool } from "../server/worktree-pool.ts";

async function initRepo(dir: string) {
  await mkdir(dir, { recursive: true });
  await run("git", ["init", "-b", "main", dir]);
  await run("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  await run("git", ["-C", dir, "config", "user.name", "Test"]);
  await writeFile(path.join(dir, "file.txt"), "v1\n", "utf8");
  await run("git", ["-C", dir, "add", "."]);
  await run("git", ["-C", dir, "commit", "-m", "v1"]);
  return (await run("git", ["-C", dir, "rev-parse", "HEAD"])).stdout.trim();
}

test("WorktreePool warms, claims via move+checkout, handles HEAD drift, and cleans up on dispose", async (t) => {
  perf.reset();
  const root = await mkdtemp(path.join(tmpdir(), "threads-wtpool-"));
  const pool = new WorktreePool({ maxPerRepo: 1, maxTotal: 2, ttlMs: 60_000 });
  t.after(async () => {
    await pool.disposeAll();
    await rm(root, { recursive: true, force: true });
  });

  const parentCwd = path.join(root, "workspace");
  const repo = path.join(parentCwd, "my-repo");
  const c1 = await initRepo(repo);

  pool.warm(parentCwd, repo);
  const target1 = path.join(parentCwd, ".threads-worktrees", "my-repo-f1");
  const claimed1 = await pool.claim(parentCwd, repo, target1, "threads/fork-1");
  assert.ok(claimed1);
  assert.equal(claimed1.baseCommit, c1);
  assert.equal((await readHeadFast(target1)).branch, "threads/fork-1");

  // Warm again, then advance HEAD in repo before claiming -> should move to c2!
  pool.warm(parentCwd, repo);
  await new Promise((r) => setTimeout(r, 150));
  await writeFile(path.join(repo, "file.txt"), "v2\n", "utf8");
  await run("git", ["-C", repo, "add", "."]);
  await run("git", ["-C", repo, "commit", "-m", "v2"]);
  const c2 = await fastBaseCommit(repo);
  assert.notEqual(c2, c1);

  const target2 = path.join(parentCwd, ".threads-worktrees", "my-repo-f2");
  const claimed2 = await pool.claim(parentCwd, repo, target2, "threads/fork-2");
  assert.ok(claimed2);
  assert.equal(claimed2.baseCommit, c2);
  assert.equal(await fastBaseCommit(target2), c2);

  // Warm a third one and verify disposeAll leaves zero .warm-* directories.
  pool.warm(parentCwd, repo);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(pool.readyCount(), 1);
  await pool.disposeAll();
  assert.equal(pool.readyCount(), 0);
  const entries = await readdir(path.join(parentCwd, ".threads-worktrees"));
  assert.equal(entries.some((e) => e.startsWith(".warm-")), false);
});
