import { execFile } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { perf } from "../shared/perf.ts";

export const run = promisify(execFile);

export interface GitHeadInfo {
  isRepo: boolean;
  branch: string | null;
  commit: string | null;
  gitDir: string | null;
}

export interface GitStatusInfo {
  isRepo: boolean;
  branch: string | null;
  dirty: boolean | null;
}

const DIRTY_TTL_MS = 2000;
const MAX_DIRTY_CACHE = 100;
const dirtyCache = new Map<string, { dirty: boolean; at: number }>();

async function resolveDotGit(dotGitPath: string): Promise<{ gitDir: string; commonDir: string } | null> {
  const info = await stat(dotGitPath).catch(() => null);
  if (!info) return null;
  if (info.isDirectory()) return { gitDir: dotGitPath, commonDir: dotGitPath };
  if (!info.isFile()) return null;

  const raw = await readFile(dotGitPath, "utf8").catch(() => null);
  if (!raw) return null;
  const match = /^gitdir:\s*(.+)$/m.exec(raw);
  if (!match?.[1]) return null;

  const gitDir = path.resolve(path.dirname(dotGitPath), match[1].trim());
  const commonRaw = await readFile(path.join(gitDir, "commondir"), "utf8").catch(() => null);
  const commonDir = commonRaw?.trim() ? path.resolve(gitDir, commonRaw.trim()) : gitDir;
  return { gitDir, commonDir };
}

async function findGitDir(cwd: string): Promise<{ gitDir: string; commonDir: string } | null> {
  let dir = path.resolve(cwd);
  for (;;) {
    const resolved = await resolveDotGit(path.join(dir, ".git"));
    if (resolved) return resolved;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function resolveRefCommit(gitDir: string, commonDir: string, ref: string): Promise<string | null> {
  const parts = ref.split("/").filter(Boolean);
  for (const base of gitDir === commonDir ? [gitDir] : [gitDir, commonDir]) {
    const raw = await readFile(path.join(base, ...parts), "utf8").catch(() => null);
    if (raw) {
      const sha = raw.trim();
      if (sha) return sha;
    }
  }
  const packed = await readFile(path.join(commonDir, "packed-refs"), "utf8").catch(() => null);
  if (!packed) return null;
  for (const line of packed.split("\n")) {
    if (!line || line[0] === "#" || line[0] === "^") continue;
    const space = line.indexOf(" ");
    if (space > 0 && line.slice(space + 1).trim() === ref) {
      return line.slice(0, space).trim();
    }
  }
  return null;
}

async function readHeadInGitDir(gitDir: string, commonDir: string): Promise<{ branch: string | null; commit: string | null }> {
  const raw = await readFile(path.join(gitDir, "HEAD"), "utf8").catch(() => null);
  if (!raw) return { branch: null, commit: null };
  const head = raw.trim();
  if (head.startsWith("ref: ")) {
    const ref = head.slice(5).trim();
    const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    const commit = await resolveRefCommit(gitDir, commonDir, ref);
    return { branch, commit };
  }
  const commit = /^[0-9a-f]{40,64}$/i.test(head) ? head : null;
  return { branch: null, commit };
}

/** Zero-subprocess `.git/HEAD` reader supporting normal repos, subdirectories, linked worktrees, and packed-refs. */
export async function readHeadFast(cwd: string | null): Promise<GitHeadInfo> {
  if (!cwd) return { isRepo: false, branch: null, commit: null, gitDir: null };
  const resolved = await findGitDir(cwd);
  if (!resolved) return { isRepo: false, branch: null, commit: null, gitDir: null };
  const { branch, commit } = await readHeadInGitDir(resolved.gitDir, resolved.commonDir);
  return { isRepo: true, branch, commit, gitDir: resolved.gitDir };
}

/** Checks only `dir/.git` (no parent walk) for fast parallel repository discovery. */
export async function readHeadFastDirect(dir: string): Promise<{ isRepo: boolean; branch: string | null; commit: string | null }> {
  const resolved = await resolveDotGit(path.join(dir, ".git"));
  if (!resolved) return { isRepo: false, branch: null, commit: null };
  const { branch, commit } = await readHeadInGitDir(resolved.gitDir, resolved.commonDir);
  return { isRepo: true, branch, commit };
}

/** Resolves HEAD commit SHA in ~0.1 ms from `.git`, falling back to `git rev-parse HEAD` if needed. */
export async function fastBaseCommit(repoOrWorktree: string): Promise<string> {
  return perf.measure("git.baseCommit", async () => {
    const head = await readHeadFast(repoOrWorktree);
    if (head.commit) return head.commit;
    return (await run("git", ["-C", repoOrWorktree, "rev-parse", "HEAD"], { timeout: 5000 })).stdout.trim();
  });
}

/** Reads repo/branch without subprocesses; checks dirty status only when requested (2s cached). */
export async function fastGitInfo(cwd: string | null, options?: { checkDirty?: boolean }): Promise<GitStatusInfo> {
  return perf.measure("git.info", async () => {
    if (!cwd) return { isRepo: false, branch: null, dirty: null };
    const head = await readHeadFast(cwd);
    if (!head.isRepo) return { isRepo: false, branch: null, dirty: null };
    if (options?.checkDirty === false) return { isRepo: true, branch: head.branch, dirty: null };

    const now = Date.now();
    const cached = dirtyCache.get(cwd);
    if (cached && now - cached.at < DIRTY_TTL_MS) {
      return { isRepo: true, branch: head.branch, dirty: cached.dirty };
    }
    try {
      const { stdout } = await run("git", ["-C", cwd, "status", "--porcelain=v1"], { timeout: 5000 });
      const dirty = stdout.trim().length > 0;
      if (dirtyCache.size >= MAX_DIRTY_CACHE) {
        const oldest = dirtyCache.keys().next().value;
        if (oldest !== undefined) dirtyCache.delete(oldest);
      }
      dirtyCache.set(cwd, { dirty, at: now });
      return { isRepo: true, branch: head.branch, dirty };
    } catch {
      return { isRepo: true, branch: head.branch, dirty: null };
    }
  });
}

async function childDirs(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const dirs: string[] = [];
  for (const e of entries) {
    if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") {
      dirs.push(path.join(dir, e.name));
    }
  }
  return dirs;
}

/** Discovers git repositories up to 2 levels under `cwd` using parallel fs `.git/HEAD` reads (0 subprocesses). */
export async function fastNearbyRepos(cwd: string): Promise<Array<{ path: string; branch: string | null }>> {
  return perf.measure("git.nearbyRepos", async () => {
    const level1 = await childDirs(cwd);
    const l1Checks = await Promise.all(level1.map(async (dir) => ({ dir, head: await readHeadFastDirect(dir) })));
    const found: Array<{ path: string; branch: string | null }> = [];
    const nonRepos: string[] = [];
    for (const item of l1Checks) {
      if (item.head.isRepo) {
        if (found.length < 50) found.push({ path: item.dir, branch: item.head.branch });
      } else {
        nonRepos.push(item.dir);
      }
    }
    if (found.length < 50 && nonRepos.length > 0) {
      const level2Groups = await Promise.all(nonRepos.map(childDirs));
      const level2 = level2Groups.flat();
      const l2Checks = await Promise.all(level2.map(async (dir) => ({ dir, head: await readHeadFastDirect(dir) })));
      for (const item of l2Checks) {
        if (item.head.isRepo && found.length < 50) {
          found.push({ path: item.dir, branch: item.head.branch });
        }
      }
    }
    return found.sort((a, b) => a.path.localeCompare(b.path));
  });
}
