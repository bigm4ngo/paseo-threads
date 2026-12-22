/**
 * The order Paseo's default sidebar keeps on this device, so the Threads view lists projects and
 * workspaces the same way. Paseo saves it in the app's localStorage, which a plugin view shares.
 */
export interface DefaultSidebarOrder {
  /** Project keys, top first. */
  projects: readonly string[];
  /** Pinned workspace keys (`<hostId>:<workspaceId>`), top first. */
  pinned: readonly string[];
  /** Workspace keys (`<hostId>:<workspaceId>`) per project key, used by the Manual sort. */
  workspaces: Readonly<Record<string, readonly string[]>>;
  sort: "manual" | "created" | "lastPrompt";
}

export const ORDER_STORAGE_KEY = "sidebar-project-workspace-order";
export const VIEW_STORAGE_KEY = "sidebar-view";

export type OrderStorage = { getItem(key: string): string | null; setItem?: (key: string, value: string) => void } | undefined;

function readEnvelope(storage: OrderStorage, key: string): { state: Record<string, unknown>; version?: number } {
  try {
    const parsed = JSON.parse(storage?.getItem(key) ?? "null");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { state: {} };
    const env = parsed as Record<string, unknown>;
    const state = env.state && typeof env.state === "object" && !Array.isArray(env.state) ? (env.state as Record<string, unknown>) : {};
    const version = typeof env.version === "number" && Number.isInteger(env.version) && env.version >= 0 ? env.version : undefined;
    return { state, ...(version !== undefined ? { version } : {}) };
  } catch {
    return { state: {} };
  }
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

/** Drops blank keys and duplicates while preserving each key verbatim (matching Paseo's store). */
function dedupeKeys(keys: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of keys) {
    if (!key.trim() || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function stringArrayRecord(value: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, list] of Object.entries(value)) {
      if (!key.trim()) continue;
      out[key] = dedupeKeys(strings(list));
    }
  }
  return out;
}

export function readDefaultSidebarOrder(storage: OrderStorage): DefaultSidebarOrder {
  const order = readEnvelope(storage, ORDER_STORAGE_KEY).state;
  const view = readEnvelope(storage, VIEW_STORAGE_KEY).state;
  const sort = view.workspaceSort === "manual" || view.workspaceSort === "lastPrompt" ? view.workspaceSort : "created";
  return {
    projects: strings(order.projectOrder),
    pinned: strings(order.pinnedWorkspaceOrder),
    workspaces: stringArrayRecord(order.workspaceOrderByProject),
    sort,
  };
}

/**
 * Reorders a visible subset within `currentOrder` while keeping unlisted keys in place.
 * Any visible keys missing from `currentOrder` are appended first in their current visible order,
 * then the slots occupied by `visibleKeys` receive `reorderedVisibleKeys`.
 */
export function reorderSubsetInOrder(
  currentOrder: readonly string[],
  visibleKeys: readonly string[],
  reorderedVisibleKeys: readonly string[],
): string[] {
  const base = dedupeKeys(currentOrder);
  const visible = dedupeKeys(visibleKeys);
  const reordered = dedupeKeys(reorderedVisibleKeys);
  const visibleSet = new Set(visible);
  const seen = new Set(base);
  const combined = [...base];
  for (const key of visible) {
    if (!seen.has(key)) {
      seen.add(key);
      combined.push(key);
    }
  }
  const slotIndices: number[] = [];
  for (let i = 0; i < combined.length; i++) {
    if (visibleSet.has(combined[i]!)) slotIndices.push(i);
  }
  // If reordered omits or introduces keys, fall back to placing reordered items first.
  if (slotIndices.length !== reordered.length) {
    const reorderedSet = new Set(reordered);
    return [...reordered, ...combined.filter((key) => !reorderedSet.has(key))];
  }
  const next = [...combined];
  for (let i = 0; i < slotIndices.length; i++) {
    next[slotIndices[i]!] = reordered[i]!;
  }
  return next;
}

/** Moves the item at `fromIndex` to `toIndex`, returning a new array. */
export function moveItem<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (fromIndex < 0 || fromIndex >= items.length) return [...items];
  const clamped = Math.max(0, Math.min(items.length - 1, toIndex));
  if (clamped === fromIndex) return [...items];
  const next = [...items];
  const [item] = next.splice(fromIndex, 1);
  next.splice(clamped, 0, item!);
  return next;
}

/**
 * Computes the destination index for a vertical drag within `orderedKeys`.
 * `layouts` maps each key to its `{ y, height }` in the group's container.
 */
export function computeDropIndex(
  orderedKeys: readonly string[],
  fromKey: string,
  layouts: Readonly<Record<string, { y: number; height: number } | undefined>>,
  probeY: number,
): number {
  const fromIndex = orderedKeys.indexOf(fromKey);
  if (fromIndex < 0) return -1;
  const others = orderedKeys.filter((key) => key !== fromKey);
  let insertAt = 0;
  for (const key of others) {
    const box = layouts[key];
    if (!box) continue;
    if (probeY > box.y + box.height / 2) insertAt++;
  }
  return insertAt;
}

function readStrictOrderEnvelope(storage: OrderStorage): {
  version: number;
  projectOrder: string[];
  pinnedWorkspaceOrder: string[];
  workspaceOrderByProject: Record<string, string[]>;
  projectOrderByServerId?: Record<string, string[]>;
  workspaceOrderByServerAndProject?: Record<string, string[]>;
} {
  const orderEnv = readEnvelope(storage, ORDER_STORAGE_KEY);
  const rawState = orderEnv.state;
  const result: ReturnType<typeof readStrictOrderEnvelope> = {
    version: orderEnv.version ?? 3,
    projectOrder: dedupeKeys(strings(rawState.projectOrder)),
    pinnedWorkspaceOrder: dedupeKeys(strings(rawState.pinnedWorkspaceOrder)),
    workspaceOrderByProject: stringArrayRecord(rawState.workspaceOrderByProject),
  };
  if (rawState.projectOrderByServerId && typeof rawState.projectOrderByServerId === "object" && !Array.isArray(rawState.projectOrderByServerId)) {
    result.projectOrderByServerId = stringArrayRecord(rawState.projectOrderByServerId);
  }
  if (
    rawState.workspaceOrderByServerAndProject &&
    typeof rawState.workspaceOrderByServerAndProject === "object" &&
    !Array.isArray(rawState.workspaceOrderByServerAndProject)
  ) {
    result.workspaceOrderByServerAndProject = stringArrayRecord(rawState.workspaceOrderByServerAndProject);
  }
  return result;
}

function serializeOrderEnvelope(env: ReturnType<typeof readStrictOrderEnvelope>): string {
  const state: Record<string, unknown> = {
    projectOrder: env.projectOrder,
    pinnedWorkspaceOrder: env.pinnedWorkspaceOrder,
    workspaceOrderByProject: env.workspaceOrderByProject,
  };
  if (env.projectOrderByServerId) state.projectOrderByServerId = env.projectOrderByServerId;
  if (env.workspaceOrderByServerAndProject) state.workspaceOrderByServerAndProject = env.workspaceOrderByServerAndProject;
  return JSON.stringify({ state, version: env.version });
}

function readSort(storage: OrderStorage): DefaultSidebarOrder["sort"] {
  const view = readEnvelope(storage, VIEW_STORAGE_KEY).state;
  return view.workspaceSort === "manual" || view.workspaceSort === "lastPrompt" ? view.workspaceSort : "created";
}

/**
 * Persists a project reorder into Paseo's localStorage store, preserving the strict v3 order schema
 * and leaving unlisted/empty/other-host projects in place. Does not modify `workspaceSort`.
 */
export function writeDefaultProjectOrder(
  storage: OrderStorage,
  update: {
    visibleKeys: readonly string[];
    reorderedVisibleKeys: readonly string[];
  },
): DefaultSidebarOrder | null {
  if (!storage?.setItem) return null;
  const env = readStrictOrderEnvelope(storage);
  env.projectOrder = reorderSubsetInOrder(env.projectOrder, update.visibleKeys, update.reorderedVisibleKeys);
  try {
    storage.setItem(ORDER_STORAGE_KEY, serializeOrderEnvelope(env));
  } catch {
    return null;
  }
  return {
    projects: env.projectOrder,
    pinned: env.pinnedWorkspaceOrder,
    workspaces: env.workspaceOrderByProject,
    sort: readSort(storage),
  };
}

/**
 * Persists a workspace reorder into Paseo's localStorage stores, preserving the strict v3 order
 * schema and promoting `workspaceSort` to `"manual"` when reordering unpinned workspaces.
 * Returns the updated `DefaultSidebarOrder` (or `null` when storage can't be written).
 */
export function writeDefaultWorkspaceOrder(
  storage: OrderStorage,
  update: {
    projectKey: string;
    pinned: boolean;
    visibleKeys: readonly string[];
    reorderedVisibleKeys: readonly string[];
  },
): DefaultSidebarOrder | null {
  if (!storage?.setItem) return null;
  const env = readStrictOrderEnvelope(storage);

  if (update.pinned) {
    env.pinnedWorkspaceOrder = reorderSubsetInOrder(env.pinnedWorkspaceOrder, update.visibleKeys, update.reorderedVisibleKeys);
  } else if (update.projectKey.trim()) {
    env.workspaceOrderByProject = {
      ...env.workspaceOrderByProject,
      [update.projectKey]: reorderSubsetInOrder(
        env.workspaceOrderByProject[update.projectKey] ?? [],
        update.visibleKeys,
        update.reorderedVisibleKeys,
      ),
    };
  } else {
    return null;
  }

  const viewEnv = readEnvelope(storage, VIEW_STORAGE_KEY);
  let nextSort: DefaultSidebarOrder["sort"] =
    viewEnv.state.workspaceSort === "manual" || viewEnv.state.workspaceSort === "lastPrompt" ? viewEnv.state.workspaceSort : "created";

  try {
    storage.setItem(ORDER_STORAGE_KEY, serializeOrderEnvelope(env));
    if (!update.pinned && nextSort !== "manual") {
      nextSort = "manual";
      const nextViewState = { ...viewEnv.state, workspaceSort: "manual" };
      storage.setItem(VIEW_STORAGE_KEY, JSON.stringify({ state: nextViewState, version: viewEnv.version ?? 8 }));
    }
  } catch {
    return null;
  }

  return {
    projects: env.projectOrder,
    pinned: env.pinnedWorkspaceOrder,
    workspaces: env.workspaceOrderByProject,
    sort: nextSort,
  };
}

function matchProjectKey(keys: readonly string[], project: { hostId: string; id: string; rootPath: string }): string | null {
  const own = [`host:${project.hostId}:${project.rootPath}`, JSON.stringify([project.hostId, project.id]), project.rootPath];
  const direct = own.find((key) => keys.includes(key));
  if (direct) return direct;
  // shortcut: a git project with a remote is keyed by the remote URL, which plugins can't read, so match the repo
  // name to the folder name; upgrade if the SDK ever exposes the project key.
  const folder = project.rootPath.split(/[\\/]/).filter(Boolean).pop()?.toLowerCase();
  return keys.find((key) => key.startsWith("remote:") && !key.includes("#") && key.split("/").pop()?.toLowerCase() === folder) ?? null;
}

/** The key Paseo's sidebar files this project under, or null when it has none saved. */
export function projectOrderKey(order: DefaultSidebarOrder, project: { hostId: string; id: string; rootPath: string }): string | null {
  return matchProjectKey(order.projects, project) ?? matchProjectKey(Object.keys(order.workspaces), project);
}

/** Sort rank from a saved key list: listed items first, in saved order; the rest after. */
export function rankIn(keys: readonly string[], key: string | null): number {
  const index = key === null ? -1 : keys.indexOf(key);
  return index < 0 ? Number.POSITIVE_INFINITY : index;
}

// The default sidebar's project icon tones, in its order: a project's key hashes to one of them.
const ICON_TONES = ["#7a6aa8", "#3d7ea6", "#388068", "#a4673a", "#b05c80", "#6a70b8", "#368080", "#b06260", "#8f7838", "#5179b0"];

/** The colour of the default sidebar's generated icon for a project key. */
export function iconTone(key: string): string {
  let hash = 0;
  for (const ch of key) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return ICON_TONES[hash % ICON_TONES.length]!;
}
