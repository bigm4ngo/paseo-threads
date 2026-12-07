import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { perf } from "../shared/perf.ts";
import { fastBaseCommit, run } from "./git.ts";

export interface WarmWorktreeEntry {
  key: string;
  parentCwd: string;
  repo: string;
  dir: string;
  baseCommit: string;
  createdAt: number;
}

export interface ClaimedWorktree {
  path: string;
  repo: string;
  branch: string;
  baseCommit: string;
}

interface WarmingSlot {
  claimed: boolean;
  promise: Promise<WarmWorktreeEntry | null>;
}

const worktreeKey = (parentCwd: string, repo: string) => `${parentCwd}|${repo}`;

async function removeWorktreeDir(repo: string, dir: string): Promise<void> {
  await run("git", ["-C", repo, "worktree", "remove", "--force", dir], { timeout: 30_000 }).catch(() => undefined);
  await run("git", ["-C", repo, "worktree", "prune"], { timeout: 15_000 }).catch(() => undefined);
}

/**
 * Bounded LRU pool of detached local git worktrees prepared speculatively when the user picks
 * an isolated local repository in LaunchOptionsEditor, claimed in ~20 ms via `git worktree move`.
 */
export class WorktreePool {
  private readonly maxPerRepo: number;
  private readonly maxTotal: number;
  private readonly ttlMs: number;
  private readonly ready = new Map<string, WarmWorktreeEntry>();
  private readonly warming = new Map<string, WarmingSlot>();
  private disposed = false;

  constructor(options?: { maxPerRepo?: number; maxTotal?: number; ttlMs?: number }) {
    this.maxPerRepo = options?.maxPerRepo ?? 1;
    this.maxTotal = options?.maxTotal ?? 2;
    this.ttlMs = options?.ttlMs ?? 10 * 60_000;
  }

  private evictOldest(): void {
    const oldestKey = this.ready.keys().next().value;
    if (oldestKey === undefined) return;
    const entry = this.ready.get(oldestKey)!;
    this.ready.delete(oldestKey);
    void removeWorktreeDir(entry.repo, entry.dir);
  }

  private enforcePerRepoCap(repo: string): void {
    const matchingKeys: string[] = [];
    for (const [k, entry] of this.ready) {
      if (entry.repo === repo) matchingKeys.push(k);
    }
    while (matchingKeys.length >= this.maxPerRepo) {
      const k = matchingKeys.shift()!;
      const entry = this.ready.get(k);
      this.ready.delete(k);
      if (entry) void removeWorktreeDir(entry.repo, entry.dir);
    }
  }

  warm(parentCwd: string, repo: string): void {
    if (this.disposed) return;
    const key = worktreeKey(parentCwd, repo);
    const now = Date.now();
    const existing = this.ready.get(key);
    if (existing) {
      this.ready.delete(key);
      if (now - existing.createdAt <= this.ttlMs) {
        this.ready.set(key, existing);
        return;
      }
      void removeWorktreeDir(existing.repo, existing.dir);
    }
    if (this.warming.has(key)) return;

    this.enforcePerRepoCap(repo);
    while (this.ready.size + this.warming.size >= this.maxTotal && this.ready.size > 0) {
      this.evictOldest();
    }

    const slot: WarmingSlot = { claimed: false, promise: Promise.resolve(null) };
    const warmDir = path.join(parentCwd, ".threads-worktrees", `.warm-${path.basename(repo)}-${randomUUID().slice(0, 8)}`);

    const promise = (async (): Promise<WarmWorktreeEntry | null> => {
      await mkdir(path.dirname(warmDir), { recursive: true });
      const baseCommit = await fastBaseCommit(repo);
      await run("git", ["-C", repo, "worktree", "add", "--detach", warmDir, baseCommit], { timeout: 60_000 });
      const entry: WarmWorktreeEntry = { key, parentCwd, repo, dir: warmDir, baseCommit, createdAt: Date.now() };
      if (this.disposed) {
        await removeWorktreeDir(repo, warmDir);
        return null;
      }
      if (slot.claimed) {
        return entry;
      }
      this.enforcePerRepoCap(repo);
      while (this.ready.size >= this.maxTotal && this.ready.size > 0) {
        this.evictOldest();
      }
      this.ready.set(key, entry);
      return entry;
    })()
      .catch(async () => {
        await removeWorktreeDir(repo, warmDir);
        return null;
      })
      .finally(() => {
        if (this.warming.get(key) === slot) this.warming.delete(key);
      });

    slot.promise = promise;
    this.warming.set(key, slot);
  }

  async claim(parentCwd: string, repo: string, targetDir: string, branch: string): Promise<ClaimedWorktree | null> {
    if (this.disposed) return null;
    const key = worktreeKey(parentCwd, repo);
    let entry: WarmWorktreeEntry | null = null;

    const ready = this.ready.get(key);
    if (ready) {
      this.ready.delete(key);
      if (Date.now() - ready.createdAt <= this.ttlMs) {
        entry = ready;
      } else {
        void removeWorktreeDir(ready.repo, ready.dir);
      }
    } else {
      const inflight = this.warming.get(key);
      if (inflight) {
        inflight.claimed = true;
        this.warming.delete(key);
        const awaited = await inflight.promise;
        if (awaited && !this.disposed && Date.now() - awaited.createdAt <= this.ttlMs) {
          entry = awaited;
        } else if (awaited) {
          void removeWorktreeDir(awaited.repo, awaited.dir);
        }
      }
    }

    if (!entry) {
      perf.worktreeMisses++;
      return null;
    }

    try {
      await mkdir(path.dirname(targetDir), { recursive: true });
      await run("git", ["-C", repo, "worktree", "move", entry.dir, targetDir], { timeout: 30_000 });
      const headCommit = await fastBaseCommit(repo);
      if (headCommit === entry.baseCommit) {
        await run("git", ["-C", targetDir, "checkout", "-b", branch], { timeout: 30_000 });
      } else {
        await run("git", ["-C", targetDir, "checkout", "-B", branch, headCommit], { timeout: 30_000 });
      }
      perf.worktreeHits++;
      return { path: targetDir, repo, branch, baseCommit: headCommit };
    } catch {
      await removeWorktreeDir(repo, entry.dir);
      await removeWorktreeDir(repo, targetDir);
      perf.worktreeMisses++;
      return null;
    }
  }

  reapExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.ready) {
      if (now - entry.createdAt > this.ttlMs) {
        this.ready.delete(key);
        void removeWorktreeDir(entry.repo, entry.dir);
      }
    }
  }

  readyCount(): number {
    return this.ready.size;
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    const tasks: Array<Promise<void>> = [];
    for (const entry of this.ready.values()) {
      tasks.push(removeWorktreeDir(entry.repo, entry.dir));
    }
    this.ready.clear();

    const inflight = [...this.warming.values()];
    this.warming.clear();
    for (const slot of inflight) {
      slot.claimed = true;
      tasks.push(
        slot.promise
          .then((entry) => (entry ? removeWorktreeDir(entry.repo, entry.dir) : undefined))
          .catch(() => undefined),
      );
    }
    await Promise.allSettled(tasks);
  }
}
