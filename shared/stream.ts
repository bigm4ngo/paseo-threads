// Pure in-memory agent_stream reducer & frame batcher for LiveReply.
// Erasable TS syntax + explicit .ts import so node --test executes it directly.
import type { TimelineEntryLike } from "./turns.ts";

export interface LivePermission {
  id: string;
  title: string;
}

export interface LiveView {
  text: string;
  tools: string[];
  thinking: boolean;
  done: boolean;
  permissions: LivePermission[];
}

export interface LiveStreamState {
  segments: Array<{ messageId?: string; text: string }>;
  lastItemType: string | null;
  tools: Map<string, string>;
  permissions: Map<string, LivePermission>;
  done: boolean;
  streamEvents: number;
}

export interface PermissionSourceLike {
  id: string;
  title?: string;
  name?: string;
  kind: string;
}

export type LiveStreamEventLike =
  | { type: "turn_started" }
  | { type: "turn_completed" | "turn_failed" | "turn_canceled" }
  | {
      type: "timeline";
      item: {
        type: string;
        text?: string;
        messageId?: string;
        callId?: string;
        name?: string;
      };
    }
  | { type: "permission_requested"; request: PermissionSourceLike }
  | { type: "permission_resolved"; requestId: string }
  | { type: string };

export function createLiveStreamState(initialPermissions?: readonly PermissionSourceLike[]): LiveStreamState {
  const permissions = new Map<string, LivePermission>();
  if (initialPermissions) {
    for (const p of initialPermissions) {
      permissions.set(p.id, { id: p.id, title: p.title ?? p.name ?? p.kind });
    }
  }
  return {
    segments: [],
    lastItemType: null,
    tools: new Map(),
    permissions,
    done: false,
    streamEvents: 0,
  };
}

/** Reduces a single Paseo agent_stream event in place. Returns true when rendered UI changes. */
export function reduceLiveEvent(state: LiveStreamState, event: LiveStreamEventLike): boolean {
  if (event.type === "turn_started") {
    state.segments = [];
    state.tools.clear();
    state.lastItemType = null;
    state.done = false;
    return true;
  }
  if (event.type === "turn_completed" || event.type === "turn_failed" || event.type === "turn_canceled") {
    if (state.done) return false;
    // Keep streamed text visible until the authoritative side.upsert removes LiveReply.
    state.done = true;
    return true;
  }
  if (event.type === "permission_requested") {
    const req = (event as { request?: PermissionSourceLike }).request;
    if (!req) return false;
    state.permissions.set(req.id, { id: req.id, title: req.title ?? req.name ?? req.kind });
    return true;
  }
  if (event.type === "permission_resolved") {
    const requestId = (event as { requestId?: string }).requestId;
    return requestId ? state.permissions.delete(requestId) : false;
  }
  if (event.type !== "timeline") return false;

  const item = (event as Extract<LiveStreamEventLike, { type: "timeline" }>).item;
  if (!item) return false;
  state.streamEvents++;

  if (item.type === "user_message") {
    const hadContent = state.done || state.segments.length > 0 || state.tools.size > 0;
    if (state.done) {
      state.segments = [];
      state.tools.clear();
      state.done = false;
    }
    state.lastItemType = "user_message";
    return hadContent;
  }

  if (item.type === "assistant_message") {
    if (!item.text) return false;
    const prev = state.segments[state.segments.length - 1];
    if (state.lastItemType === "assistant_message" && prev && (!item.messageId || prev.messageId === item.messageId)) {
      prev.text += item.text;
    } else {
      state.segments.push({ messageId: item.messageId, text: item.text });
    }
    state.lastItemType = "assistant_message";
    state.done = false;
    return true;
  }

  if (item.type === "tool_call") {
    const key = item.callId ?? `${item.name ?? "tool"}-${state.tools.size}`;
    const name = item.name ?? "tool";
    const changed = state.tools.get(key) !== name;
    state.tools.set(key, name);
    state.lastItemType = "tool_call";
    return changed;
  }

  state.lastItemType = item.type;
  return false;
}

/**
 * Hydrates or reconciles LiveStreamState from a tail timeline fetch (used on initial mid-turn mount
 * or after reconnect), preserving any chunks already streamed live without duplicating overlaps.
 */
export function hydrateLiveFromTimeline(
  state: LiveStreamState,
  entries: readonly (TimelineEntryLike & { item: { callId?: string; messageId?: string } })[],
  permissions?: readonly PermissionSourceLike[],
): boolean {
  let lastUser = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.item.type === "user_message") {
      lastUser = i;
      break;
    }
  }
  const turn = entries.slice(lastUser + 1);

  const snapSegments: Array<{ messageId?: string; text: string }> = [];
  const snapTools = new Map<string, string>();
  for (const entry of turn) {
    const item = entry.item;
    if (item.type === "assistant_message" && item.text) {
      snapSegments.push({ messageId: item.messageId, text: item.text });
    } else if (item.type === "tool_call") {
      const key = item.callId ?? `${item.name ?? "tool"}-${snapTools.size}`;
      snapTools.set(key, item.name ?? "tool");
    }
  }

  if (permissions) {
    state.permissions.clear();
    for (const p of permissions) {
      state.permissions.set(p.id, { id: p.id, title: p.title ?? p.name ?? p.kind });
    }
  }

  if (state.streamEvents === 0) {
    state.segments = snapSegments;
    state.tools = snapTools;
    state.lastItemType = turn.length ? turn[turn.length - 1]!.item.type : null;
    return true;
  }

  // Merge snapshot tools ahead of any newer live-only tools.
  const mergedTools = new Map<string, string>(snapTools);
  for (const [k, v] of state.tools) {
    if (!mergedTools.has(k)) mergedTools.set(k, v);
  }
  state.tools = mergedTools;

  const snapText = snapSegments.map((s) => s.text).join("\n\n");
  const liveText = state.segments.map((s) => s.text).join("\n\n");
  if (snapText) {
    if (!liveText || snapText.startsWith(liveText)) {
      state.segments = snapSegments;
    } else if (!liveText.startsWith(snapText)) {
      const maxOverlap = Math.min(snapText.length, liveText.length);
      let overlap = 0;
      for (let k = maxOverlap; k >= 1; k--) {
        if (snapText.endsWith(liveText.slice(0, k))) {
          overlap = k;
          break;
        }
      }
      state.segments = [{ text: snapText + liveText.slice(overlap) }];
    }
  }
  return true;
}

export function snapshotLiveView(state: LiveStreamState): LiveView {
  const text = state.segments.map((s) => s.text).join("\n\n");
  return {
    text,
    tools: [...state.tools.values()],
    thinking: !text && !state.done,
    done: state.done,
    permissions: [...state.permissions.values()],
  };
}

/** Coalesces rapid stream bursts to at most one React state flush per animation frame (~16 ms). */
export function createFrameBatcher(flush: () => void): { schedule: () => void; cancel: () => void } {
  const host = globalThis as unknown as {
    requestAnimationFrame?: (cb: () => void) => number;
    cancelAnimationFrame?: (id: number) => void;
  };
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const run = () => {
    rafId = null;
    timerId = null;
    flush();
  };

  return {
    schedule() {
      if (rafId !== null || timerId !== null) return;
      if (typeof host.requestAnimationFrame === "function") {
        rafId = host.requestAnimationFrame(run);
      } else {
        timerId = setTimeout(run, 16);
      }
    },
    cancel() {
      if (rafId !== null && typeof host.cancelAnimationFrame === "function") {
        host.cancelAnimationFrame(rafId);
      }
      if (timerId !== null) clearTimeout(timerId);
      rafId = null;
      timerId = null;
    },
  };
}
