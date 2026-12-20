import type { PaseoWorkspace } from "@getpaseo/client";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { SideMode } from "../shared/contracts.ts";
import { OWN_PROMPT_KEY } from "../shared/cards.ts";
import { perf } from "../shared/perf.ts";

export type DefaultPaseoApi = PluginHandlerContext["paseo"];
export type DefaultAgentHandle = ReturnType<DefaultPaseoApi["agents"]["ref"]>;

export const POOL_ROLE = "side-pool";

export interface PoolAgentHandleLike {
  readonly id: string;
  archive(): Promise<unknown>;
}

export interface PoolPaseoLike<Handle extends PoolAgentHandleLike = DefaultAgentHandle> {
  agents: {
    ref(agent: string): Handle;
  };
  workspaces: {
    ref(workspace: string | PaseoWorkspace): {
      agents: {
        create(options: {
          config: {
            provider: string;
            thinkingOptionId?: string;
            modeId?: string;
            systemPrompt?: string;
          };
          title?: string;
          background?: boolean;
          parent?: Handle;
          labels?: Record<string, string>;
          metadata?: Record<string, string>;
        }): Promise<Handle>;
      };
    };
  };
}

export interface WarmSpec {
  workspaceId: string;
  parentAgentId: string | null;
  mode: SideMode;
  model: string;
  thinkingOptionId: string | null;
  modeId?: string;
  systemPrompt: string;
}

export interface WarmEntry<Handle extends PoolAgentHandleLike = DefaultAgentHandle> {
  key: string;
  agentId: string;
  handle: Handle;
  createdAt: number;
}

export function poolKey(spec: Pick<WarmSpec, "workspaceId" | "parentAgentId" | "mode" | "model" | "thinkingOptionId">): string {
  return `${spec.workspaceId}|${spec.parentAgentId ?? ""}|${spec.mode}|${spec.model}|${spec.thinkingOptionId ?? ""}`;
}

interface WarmingSlot<Handle extends PoolAgentHandleLike> {
  claimed: boolean;
  promise: Promise<WarmEntry<Handle> | null>;
}

/**
 * Bounded LRU pool of standby background side-chat agents (`side-pool`) warmed on user intent
 * (panel mount, composer focus, mode/model switch, context refresh) to eliminate cold provider boot.
 */
export class SideAgentPool<Handle extends PoolAgentHandleLike = DefaultAgentHandle> {
  private readonly maxWarm: number;
  private readonly ttlMs: number;
  private readonly labelKey: string;
  private readonly ready = new Map<string, WarmEntry<Handle>>();
  private readonly warming = new Map<string, WarmingSlot<Handle>>();
  private readonly liveAgentIds = new Set<string>();
  private disposed = false;

  constructor(options?: { maxWarm?: number; ttlMs?: number; labelKey?: string }) {
    this.maxWarm = options?.maxWarm ?? 2;
    this.ttlMs = options?.ttlMs ?? 5 * 60_000;
    this.labelKey = options?.labelKey ?? "paseo-threads.role";
  }

  private archiveEntry(entry: WarmEntry<Handle>): void {
    this.liveAgentIds.delete(entry.agentId);
    void entry.handle.archive().catch(() => undefined);
  }

  private evictOldestReady(): void {
    const oldestKey = this.ready.keys().next().value;
    if (oldestKey === undefined) return;
    const oldest = this.ready.get(oldestKey)!;
    this.ready.delete(oldestKey);
    this.archiveEntry(oldest);
  }

  warm(
    paseo: PoolPaseoLike<Handle>,
    spec: WarmSpec,
    resolveWorkspace?: (workspaceId: string) => PaseoWorkspace | string,
  ): void {
    if (this.disposed) return;
    const key = poolKey(spec);
    const now = Date.now();
    const existing = this.ready.get(key);
    if (existing) {
      this.ready.delete(key);
      if (now - existing.createdAt <= this.ttlMs) {
        this.ready.set(key, existing);
        return;
      }
      this.archiveEntry(existing);
    }
    if (this.warming.has(key)) return;

    while (this.ready.size + this.warming.size >= this.maxWarm && this.ready.size > 0) {
      this.evictOldestReady();
    }

    const wsArg = resolveWorkspace ? resolveWorkspace(spec.workspaceId) : spec.workspaceId;
    const slot: WarmingSlot<Handle> = {
      claimed: false,
      promise: Promise.resolve(null),
    };

    const promise = paseo.workspaces
      .ref(wsArg)
      .agents.create({
        config: {
          provider: spec.model,
          thinkingOptionId: spec.thinkingOptionId ?? undefined,
          modeId: spec.modeId,
          systemPrompt: spec.systemPrompt,
        },
        title: "Side chat (standby)",
        background: true,
        parent: spec.parentAgentId ? paseo.agents.ref(spec.parentAgentId) : undefined,
        labels: { [this.labelKey]: POOL_ROLE },
        metadata: { [OWN_PROMPT_KEY]: spec.systemPrompt },
      })
      .then((handle) => {
        const entry: WarmEntry<Handle> = { key, agentId: handle.id, handle, createdAt: Date.now() };
        if (this.disposed) {
          void handle.archive().catch(() => undefined);
          return null;
        }
        this.liveAgentIds.add(handle.id); // acquire() removes it once the chat records the agent
        if (slot.claimed) {
          return entry;
        }
        while (this.ready.size >= this.maxWarm && this.ready.size > 0) {
          this.evictOldestReady();
        }
        this.ready.set(key, entry);
        return entry;
      })
      .catch(() => null)
      .finally(() => {
        if (this.warming.get(key) === slot) this.warming.delete(key);
      });

    slot.promise = promise;
    this.warming.set(key, slot);
  }

  async acquire(key: string): Promise<WarmEntry<Handle> | null> {
    if (this.disposed) return null;
    const ready = this.ready.get(key);
    if (ready) {
      this.ready.delete(key);
      this.liveAgentIds.delete(ready.agentId);
      if (Date.now() - ready.createdAt <= this.ttlMs) {
        perf.sideHits++;
        return ready;
      }
      void ready.handle.archive().catch(() => undefined);
    }

    const inflight = this.warming.get(key);
    if (inflight) {
      inflight.claimed = true;
      this.warming.delete(key);
      const entry = await inflight.promise;
      if (entry && !this.disposed && Date.now() - entry.createdAt <= this.ttlMs) {
        this.liveAgentIds.delete(entry.agentId);
        perf.sideHits++;
        return entry;
      }
      if (entry) void entry.handle.archive().catch(() => undefined);
    }

    perf.sideMisses++;
    return null;
  }

  reapExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.ready) {
      if (now - entry.createdAt > this.ttlMs) {
        this.ready.delete(key);
        this.archiveEntry(entry);
      }
    }
  }

  hasLiveAgent(agentId: string): boolean {
    return this.liveAgentIds.has(agentId);
  }

  readyCount(): number {
    return this.ready.size;
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    const tasks: Array<Promise<unknown>> = [];
    for (const entry of this.ready.values()) {
      this.liveAgentIds.delete(entry.agentId);
      tasks.push(entry.handle.archive().catch(() => undefined));
    }
    this.ready.clear();

    const inflight = [...this.warming.values()];
    this.warming.clear();
    for (const slot of inflight) {
      slot.claimed = true;
      tasks.push(
        slot.promise
          .then((entry) => (entry ? entry.handle.archive().catch(() => undefined) : undefined))
          .catch(() => undefined),
      );
    }
    this.liveAgentIds.clear();
    await Promise.allSettled(tasks);
  }
}
