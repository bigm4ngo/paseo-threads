import type { PaseoAgentTimelineRefetchOptions, PaseoWorkspace } from "@getpaseo/client";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { readOnlyModeId } from "../shared/modes.ts";
import { perf } from "../shared/perf.ts";
import { buildTurns, type TimelineEntryLike, type Turn } from "../shared/turns.ts";

export type PaseoClientLike = PluginHandlerContext["paseo"];
export type CachedAgent = NonNullable<ReturnType<ReturnType<PaseoClientLike["agents"]["ref"]>["current"]>>;

export interface TimelinePageLike {
  entries: readonly (TimelineEntryLike & { turnId?: string })[];
  hasOlder?: boolean;
  startCursor?: PaseoAgentTimelineRefetchOptions["cursor"] | null;
}

export interface TimelineSourceLike {
  agents: {
    ref(id: string): {
      timeline: {
        refetch(options?: {
          projection?: PaseoAgentTimelineRefetchOptions["projection"];
          direction?: PaseoAgentTimelineRefetchOptions["direction"];
          cursor?: PaseoAgentTimelineRefetchOptions["cursor"];
          limit?: number;
          wholeTurns?: boolean;
        }): Promise<TimelinePageLike>;
      };
    };
  };
}

interface TimelineCacheEntry {
  turns: Turn[];
  lastTurnId: string | null;
  updatedAt: number;
  full: boolean;
}

/**
 * Bounded LRU cache of parsed conversation turns per agent with in-flight request coalescing,
 * fast page-1 context lookups, and incremental 1-turn tail updates via `agent.turn.after`.
 */
export class TimelineCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, TimelineCacheEntry>();
  private readonly inflightFull = new Map<string, Promise<Turn[]>>();
  private readonly inflightTail = new Map<string, Promise<Turn[]>>();

  constructor(maxEntries = 50) {
    this.maxEntries = maxEntries;
  }

  private setEntry(agentId: string, entry: TimelineCacheEntry): void {
    this.entries.delete(agentId);
    this.entries.set(agentId, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  getCachedTurnCount(agentId: string): number | null {
    const entry = this.entries.get(agentId);
    return entry?.full ? entry.turns.length : null;
  }

  async getTurns(paseo: TimelineSourceLike, agentId: string): Promise<Turn[]> {
    const cached = this.entries.get(agentId);
    if (cached?.full) {
      this.setEntry(agentId, cached);
      perf.timelineHits++;
      return cached.turns;
    }

    const pending = this.inflightFull.get(agentId);
    if (pending) {
      perf.timelineHits++;
      return pending;
    }

    perf.timelineMisses++;
    const promise = (async () => {
      const handle = paseo.agents.ref(agentId);
      const pages: Array<Array<TimelineEntryLike & { turnId?: string }>> = [];
      let page = await handle.timeline.refetch({ projection: "canonical", direction: "tail", limit: 500 });
      pages.unshift([...page.entries]);
      for (let i = 0; page.hasOlder && page.startCursor && i < 20; i++) {
        page = await handle.timeline.refetch({
          projection: "canonical",
          direction: "before",
          cursor: page.startCursor,
          limit: 500,
        });
        pages.unshift([...page.entries]);
      }
      const flat = pages.flat();
      const turns = buildTurns(flat);
      const lastTurnId = flat.at(-1)?.turnId ?? null;
      this.setEntry(agentId, { turns, lastTurnId, updatedAt: Date.now(), full: true });
      return turns;
    })().finally(() => {
      this.inflightFull.delete(agentId);
    });

    this.inflightFull.set(agentId, promise);
    return promise;
  }

  /**
   * Reads only page 1 (up to 500 canonical entries from the tail) on cold cache so new side chats
   * never block on 20 older history pages just to extract the latest N context messages.
   */
  async getContextTurns(paseo: TimelineSourceLike, agentId: string, messageCount: number): Promise<Turn[]> {
    if (messageCount <= 0) return [];
    const cached = this.entries.get(agentId);
    if (cached?.full) {
      this.setEntry(agentId, cached);
      perf.timelineHits++;
      return cached.turns;
    }
    const pendingFull = this.inflightFull.get(agentId);
    if (pendingFull) {
      perf.timelineHits++;
      return pendingFull;
    }
    const pendingTail = this.inflightTail.get(agentId);
    if (pendingTail) {
      perf.timelineHits++;
      return pendingTail;
    }

    perf.timelineMisses++;
    const promise = (async () => {
      const page = await paseo.agents
        .ref(agentId)
        .timeline.refetch({ projection: "canonical", direction: "tail", limit: 500 });
      const turns = buildTurns(page.entries);
      if (!page.hasOlder) {
        const lastTurnId = page.entries.at(-1)?.turnId ?? null;
        this.setEntry(agentId, { turns, lastTurnId, updatedAt: Date.now(), full: true });
      } else {
        // Warm full turn counts asynchronously so subsequent chat-menu groupings hit RAM.
        this.warm(paseo, agentId);
      }
      return turns;
    })().finally(() => {
      this.inflightTail.delete(agentId);
    });

    this.inflightTail.set(agentId, promise);
    return promise;
  }

  /** Incrementally appends or updates the latest turn after `agent.turn.after` using a 1-turn tail refetch. */
  async onTurnAfter(
    paseo: TimelineSourceLike,
    agentId: string,
    turnId: string | null,
    trackIfMissing = false,
  ): Promise<number | null> {
    const existing = this.entries.get(agentId);
    if (!existing || !existing.full) {
      if (!trackIfMissing) return null;
      const turns = await this.getTurns(paseo, agentId);
      return turns.length;
    }

    const page = await paseo.agents
      .ref(agentId)
      .timeline.refetch({ projection: "canonical", direction: "tail", limit: 1, wholeTurns: true });
    const raw = page.entries;
    const matching = turnId ? raw.filter((e) => !e.turnId || e.turnId === turnId) : raw;
    const tailTurns = buildTurns(matching.length ? matching : raw);

    if (tailTurns.length === 1) {
      const tailTurn = tailTurns[0]!;
      if (turnId && existing.lastTurnId === turnId && existing.turns.length > 0) {
        const updated = [...existing.turns];
        updated[updated.length - 1] = { ...tailTurn, n: updated.length };
        this.setEntry(agentId, { turns: updated, lastTurnId: turnId, updatedAt: Date.now(), full: true });
        return updated.length;
      }
      const nextTurns = [...existing.turns, { ...tailTurn, n: existing.turns.length + 1 }];
      this.setEntry(agentId, { turns: nextTurns, lastTurnId: turnId, updatedAt: Date.now(), full: true });
      return nextTurns.length;
    }

    this.entries.delete(agentId);
    if (!trackIfMissing) return null;
    const turns = await this.getTurns(paseo, agentId);
    return turns.length;
  }

  warm(paseo: TimelineSourceLike, agentId: string): void {
    if (this.entries.get(agentId)?.full || this.inflightFull.has(agentId)) return;
    void this.getTurns(paseo, agentId).catch(() => undefined);
  }

  invalidate(agentId: string): void {
    this.entries.delete(agentId);
  }

  clear(): void {
    this.entries.clear();
    this.inflightFull.clear();
    this.inflightTail.clear();
  }
}

export interface ProviderModeSourceLike {
  providers: {
    listModes(provider: string): Promise<{ modes?: readonly { id: string }[] | null }>;
  };
}

/**
 * Live server-side caches for agents, workspaces, provider read-only modes, and parsed timelines.
 * Kept current by daemon subscriptions + lifecycle hooks, eliminating redundant RPC waterfalls.
 */
export class ServerCaches {
  readonly timeline = new TimelineCache(50);

  private readonly agents = new Map<string, CachedAgent>();
  private readonly workspaces = new Map<string, PaseoWorkspace>();
  private readonly readOnlyModes = new Map<string, string | undefined>();
  private readonly inflightAgents = new Map<string, Promise<CachedAgent>>();
  private readonly inflightModes = new Map<string, Promise<string | undefined>>();
  private readonly watchedParents = new Map<string, number>();

  private bound = false;
  private bindGen = 0;
  private cleanups: Array<() => void> = [];

  bind(paseo: PaseoClientLike): void {
    if (this.bound) return;
    this.bound = true;
    const gen = this.bindGen;

    const stopProviders = paseo.providers.subscribe((update) => {
      if (gen !== this.bindGen) return;
      for (const entry of update.entries) {
        if (entry.modes) this.readOnlyModes.set(entry.provider, readOnlyModeId(entry.modes));
        else this.readOnlyModes.delete(entry.provider);
      }
    });
    this.cleanups.push(stopProviders);

    void paseo.providers
      .snapshot()
      .then((snap) => {
        if (gen !== this.bindGen) return;
        for (const entry of snap.entries) {
          if (entry.modes) this.readOnlyModes.set(entry.provider, readOnlyModeId(entry.modes));
        }
      })
      .catch((error) => console.warn("[paseo-threads] live provider modes cache unavailable:", error));

    // shortcut: the daemon caps a page at 200; agents beyond that load on first use, page through them if hosts get bigger.
    void paseo.agents
      .list({ filter: { includeBackground: true }, page: { limit: 200 }, subscribe: {} })
      .then(({ entries, subscription }) => {
        if (gen !== this.bindGen) {
          void subscription.release().catch(() => undefined);
          return;
        }
        for (const { agent } of entries) {
          this.agents.set(agent.id, agent);
        }
        subscription.subscribe({
          snapshot: ({ entries: snap }) => {
            for (const { agent } of snap) this.agents.set(agent.id, agent);
          },
          update: (message) => {
            if (message.type !== "agent_update") return;
            const payload = message.payload;
            if (payload.kind === "upsert") this.agents.set(payload.agent.id, payload.agent);
            else this.agents.delete(payload.agentId);
          },
        });
        this.cleanups.push(() => void subscription.release().catch(() => undefined));
      })
      .catch((error) => console.warn("[paseo-threads] live agents cache unavailable:", error));

    void paseo.workspaces
      .list({ page: { limit: 200 }, subscribe: {} })
      .then(({ entries, subscription }) => {
        if (gen !== this.bindGen) {
          void subscription.release().catch(() => undefined);
          return;
        }
        for (const ws of entries) {
          this.workspaces.set(ws.id, ws);
        }
        subscription.subscribe({
          snapshot: ({ entries: snap }) => {
            for (const ws of snap) this.workspaces.set(ws.id, ws);
          },
          update: (message) => {
            if (message.type !== "workspace_update") return;
            const payload = message.payload;
            if (payload.kind === "upsert") this.workspaces.set(payload.workspace.id, payload.workspace);
            else this.workspaces.delete(payload.id);
          },
        });
        this.cleanups.push(() => void subscription.release().catch(() => undefined));
      })
      .catch((error) => console.warn("[paseo-threads] live workspaces cache unavailable:", error));
  }

  getAgentCached(agentId: string): CachedAgent | undefined {
    return this.agents.get(agentId);
  }

  putAgent(agent: CachedAgent): void {
    this.agents.set(agent.id, agent);
  }

  removeAgent(agentId: string): void {
    this.agents.delete(agentId);
  }

  async getAgent(paseo: PaseoClientLike, agentId: string, options?: { fresh?: boolean }): Promise<CachedAgent> {
    if (!options?.fresh) {
      const cached = this.agents.get(agentId);
      if (cached) return cached;
    }
    const pending = this.inflightAgents.get(agentId);
    if (pending) return pending;

    const promise = (async () => {
      const result = await paseo.agents.ref(agentId).refresh();
      if (!result) {
        this.agents.delete(agentId);
        throw new Error(`Agent ${agentId} was not found.`);
      }
      this.agents.set(agentId, result.agent);
      return result.agent;
    })().finally(() => {
      this.inflightAgents.delete(agentId);
    });

    this.inflightAgents.set(agentId, promise);
    return promise;
  }

  getWorkspace(workspaceId: string): PaseoWorkspace | undefined {
    return this.workspaces.get(workspaceId);
  }

  putWorkspace(ws: PaseoWorkspace): void {
    this.workspaces.set(ws.id, ws);
  }

  removeWorkspace(workspaceId: string): void {
    this.workspaces.delete(workspaceId);
  }

  /** Returns cached workspace snapshot when available, avoiding the hidden `findWorkspace` RPC inside `workspace.agents.create`. */
  workspaceArg(workspaceId: string): PaseoWorkspace | string {
    return this.workspaces.get(workspaceId) ?? workspaceId;
  }

  /** Returns cached read-only mode ID; never caches failures so advice mode always fails closed. */
  async getReadOnlyMode(paseo: ProviderModeSourceLike, provider: string): Promise<string | undefined> {
    if (this.readOnlyModes.has(provider)) return this.readOnlyModes.get(provider);
    const pending = this.inflightModes.get(provider);
    if (pending) return pending;

    const promise = (async () => {
      const { modes } = await paseo.providers.listModes(provider);
      const id = readOnlyModeId(modes);
      this.readOnlyModes.set(provider, id);
      return id;
    })().finally(() => {
      this.inflightModes.delete(provider);
    });

    this.inflightModes.set(provider, promise);
    return promise;
  }

  watchParent(agentId: string): () => void {
    this.watchedParents.set(agentId, (this.watchedParents.get(agentId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.watchedParents.get(agentId) ?? 1) - 1;
      if (count <= 0) this.watchedParents.delete(agentId);
      else this.watchedParents.set(agentId, count);
    };
  }

  isWatched(agentId: string): boolean {
    return (this.watchedParents.get(agentId) ?? 0) > 0;
  }

  dispose(): void {
    this.bindGen++;
    for (const stop of this.cleanups) {
      try {
        stop();
      } catch {
        // Ignore cleanup errors during shutdown.
      }
    }
    this.cleanups = [];
    this.bound = false;
    this.agents.clear();
    this.workspaces.clear();
    this.readOnlyModes.clear();
    this.inflightAgents.clear();
    this.inflightModes.clear();
    this.watchedParents.clear();
    this.timeline.clear();
  }
}
