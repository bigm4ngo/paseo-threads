// Lightweight bounded-ring latency and pool hit/miss telemetry. Zero imports.

export interface SpanStats {
  count: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  lastMs: number;
}

export interface PoolStats {
  sideHits: number;
  sideMisses: number;
  sideReady: number;
  worktreeHits: number;
  worktreeMisses: number;
  worktreeReady: number;
  timelineHits: number;
  timelineMisses: number;
}

export interface PerfSnapshot {
  spans: Record<string, SpanStats>;
  pool: PoolStats;
}

const MAX_SAMPLES = 200;

const round2 = (n: number) => Math.round(n * 100) / 100;

function summarize(samples: readonly number[], lastMs: number): SpanStats {
  const sorted = [...samples].sort((a, b) => a - b);
  const count = sorted.length;
  const p50Idx = Math.max(0, Math.ceil(count * 0.5) - 1);
  const p95Idx = Math.max(0, Math.ceil(count * 0.95) - 1);
  return {
    count,
    p50Ms: round2(sorted[p50Idx] ?? 0),
    p95Ms: round2(sorted[p95Idx] ?? 0),
    maxMs: round2(sorted[count - 1] ?? 0),
    lastMs: round2(lastMs),
  };
}

/** Records RPC/phase latency spans and pool hit/miss statistics in fixed memory. */
export class PerfTracker {
  private readonly spans = new Map<string, { samples: number[]; lastMs: number }>();
  private readyCounterProvider: (() => { sideReady: number; worktreeReady: number }) | null = null;
  sideHits = 0;
  sideMisses = 0;
  worktreeHits = 0;
  worktreeMisses = 0;
  timelineHits = 0;
  timelineMisses = 0;

  setReadyCounters(fn: () => { sideReady: number; worktreeReady: number }): void {
    this.readyCounterProvider = fn;
  }

  record(name: string, ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    let entry = this.spans.get(name);
    if (!entry) {
      entry = { samples: [], lastMs: ms };
      this.spans.set(name, entry);
    }
    entry.lastMs = ms;
    entry.samples.push(ms);
    if (entry.samples.length > MAX_SAMPLES) entry.samples.shift();
  }

  async measure<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      this.record(name, performance.now() - t0);
    }
  }

  measureSync<T>(name: string, fn: () => T): T {
    const t0 = performance.now();
    try {
      return fn();
    } finally {
      this.record(name, performance.now() - t0);
    }
  }

  snapshot(): PerfSnapshot {
    const spans: Record<string, SpanStats> = {};
    for (const [name, entry] of this.spans) {
      spans[name] = summarize(entry.samples, entry.lastMs);
    }
    const ready = this.readyCounterProvider?.() ?? { sideReady: 0, worktreeReady: 0 };
    return {
      spans,
      pool: {
        sideHits: this.sideHits,
        sideMisses: this.sideMisses,
        sideReady: ready.sideReady,
        worktreeHits: this.worktreeHits,
        worktreeMisses: this.worktreeMisses,
        worktreeReady: ready.worktreeReady,
        timelineHits: this.timelineHits,
        timelineMisses: this.timelineMisses,
      },
    };
  }

  reset(): void {
    this.spans.clear();
    this.sideHits = 0;
    this.sideMisses = 0;
    this.worktreeHits = 0;
    this.worktreeMisses = 0;
    this.timelineHits = 0;
    this.timelineMisses = 0;
  }
}

export const perf = new PerfTracker();
