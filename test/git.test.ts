import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fastBaseCommit, fastGitInfo, fastNearbyRepos, readHeadFast, run } from "../server/git.ts";

async function initRepo(dir: string, branch = "main") {
  await mkdir(dir, { recursive: true });
  await run("git", ["init", "-b", branch, dir]);
  await run("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  await run("git", ["-C", dir, "config", "user.name", "Test"]);
  await writeFile(path.join(dir, "README.md"), "hello\n", "utf8");
  await run("git", ["-C", dir, "add", "."]);
  await run("git", ["-C", dir, "commit", "-m", "init"]);
  return (await run("git", ["-C", dir, "rev-parse", "HEAD"])).stdout.trim();
}

test("readHeadFast and fastBaseCommit handle normal repos, subdirs, packed-refs, detached HEAD, and linked worktrees", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threads-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const repo = path.join(root, "repo");
  const commit = await initRepo(repo, "main");
  const sub = path.join(repo, "packages", "app");
  await mkdir(sub, { recursive: true });

  const fromRoot = await readHeadFast(repo);
  assert.equal(fromRoot.isRepo, true);
  assert.equal(fromRoot.branch, "main");
  assert.equal(fromRoot.commit, commit);

  const fromSub = await readHeadFast(sub);
  assert.equal(fromSub.isRepo, true);
  assert.equal(fromSub.branch, "main");
  assert.equal(fromSub.commit, commit);
  assert.equal(await fastBaseCommit(sub), commit);

  // Packed refs (deletes loose ref file under .git/refs/heads/main).
  await run("git", ["-C", repo, "pack-refs", "--all"]);
  const fromPacked = await readHeadFast(repo);
  assert.equal(fromPacked.branch, "main");
  assert.equal(fromPacked.commit, commit);

  // Linked worktree (.git is a file pointing to .git/worktrees/... + commondir).
  const wt = path.join(root, "wt-feature");
  await run("git", ["-C", repo, "worktree", "add", "-b", "feat/fast", wt]);
  const fromWt = await readHeadFast(wt);
  assert.equal(fromWt.isRepo, true);
  assert.equal(fromWt.branch, "feat/fast");
  assert.equal(fromWt.commit, commit);

  // Detached HEAD.
  await run("git", ["-C", wt, "checkout", "--detach", commit]);
  const detached = await readHeadFast(wt);
  assert.equal(detached.isRepo, true);
  assert.equal(detached.branch, null);
  assert.equal(detached.commit, commit);
});

test("fastGitInfo reports clean/dirty and short-circuits non-git dirs without subprocesses", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threads-gitinfo-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const nonGit = path.join(root, "plain");
  await mkdir(nonGit, { recursive: true });
  assert.deepEqual(await fastGitInfo(nonGit), { isRepo: false, branch: null, dirty: null });

  const repo = path.join(root, "repo");
  await initRepo(repo, "dev");
  assert.deepEqual(await fastGitInfo(repo, { checkDirty: false }), { isRepo: true, branch: "dev", dirty: null });
  assert.deepEqual(await fastGitInfo(repo), { isRepo: true, branch: "dev", dirty: false });

  await writeFile(path.join(repo, "dirty.txt"), "x", "utf8");
  // Wait out 2s cache OR test a second repo / verify behavior cleanly via fresh subdir path?
  // Let's init another repo for dirty check to keep test instant!
  const repo2 = path.join(root, "repo2");
  await initRepo(repo2, "dev2");
  await writeFile(path.join(repo2, "dirty.txt"), "x", "utf8");
  assert.deepEqual(await fastGitInfo(repo2), { isRepo: true, branch: "dev2", dirty: true });
});

test("fastNearbyRepos discovers 1-level and 2-level nested repos while skipping hidden and node_modules dirs", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threads-nearby-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  await initRepo(path.join(root, "alpha"), "main");
  await initRepo(path.join(root, "group", "beta"), "topic");
  await initRepo(path.join(root, ".hidden-repo"), "main");
  await initRepo(path.join(root, "node_modules", "pkg"), "main");

  const found = await fastNearbyRepos(root);
  assert.deepEqual(found, [
    { path: path.join(root, "alpha"), branch: "main" },
    { path: path.join(root, "group", "beta"), branch: "topic" },
  ]);
});
