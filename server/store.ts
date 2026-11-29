import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Edge, SideChat } from "../shared/contracts";

interface State {
  version: 1;
  sideChats: SideChat[];
  edges: Edge[];
}

export function defaultStateDir(): string {
  const home = process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  return path.join(home, "plugin-data", "paseo-threads");
}

const empty = (): State => ({ version: 1, sideChats: [], edges: [] });

/**
 * One JSON file, loaded once and written atomically (temp file + rename) after each change.
 * Mutations run one at a time, so concurrent RPCs cannot lose each other's writes.
 */
export class ThreadsStore {
  readonly dir: string;
  readonly file: string;
  private state: State | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dir: string = defaultStateDir()) {
    this.dir = dir;
    this.file = path.join(dir, "state.json");
  }

  private async load(): Promise<State> {
    if (this.state) return this.state;
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return (this.state = empty());
    }
    try {
      const parsed = JSON.parse(raw) as Partial<State>;
      if (!Array.isArray(parsed.sideChats) || !Array.isArray(parsed.edges)) throw new Error("missing arrays");
      this.state = { version: 1, sideChats: parsed.sideChats, edges: parsed.edges };
    } catch (error) {
      // Keep the unreadable file for the user instead of overwriting it.
      const backup = path.join(this.dir, `state.corrupt.${Date.now()}.json`);
      await copyFile(this.file, backup).catch(() => undefined);
      console.error(`[paseo-threads] unreadable state.json moved aside to ${backup}:`, error);
      this.state = empty();
    }
    return this.state;
  }

  private async save(state: State): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(this.dir, `.state.${process.pid}.${randomUUID()}.tmp`);
    try {
      await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(tmp, this.file);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Reads a snapshot. Callers get copies, so they cannot change the store by accident. */
  read<T>(select: (state: State) => T): Promise<T> {
    return this.run(async () => structuredClone(select(await this.load())));
  }

  /** Changes the state in place and persists it. */
  mutate<T>(change: (state: State) => T): Promise<T> {
    return this.run(async () => {
      const state = await this.load();
      const result = change(state);
      await this.save(state);
      return structuredClone(result);
    });
  }

  getChat(id: string): Promise<SideChat | undefined> {
    return this.read((s) => s.sideChats.find((chat) => chat.id === id));
  }

  /** Applies `change` to one chat; throws when it no longer exists. */
  updateChat(id: string, change: (chat: SideChat) => void): Promise<SideChat> {
    return this.mutate((s) => {
      const chat = s.sideChats.find((c) => c.id === id);
      if (!chat) throw new Error("Side chat not found.");
      change(chat);
      return chat;
    });
  }

  addEdge(edge: Omit<Edge, "id" | "createdAt" | "mergedBackAt">): Promise<Edge> {
    return this.mutate((s) => {
      const full: Edge = { ...edge, id: randomUUID(), createdAt: Date.now(), mergedBackAt: null };
      s.edges.push(full);
      return full;
    });
  }
}
