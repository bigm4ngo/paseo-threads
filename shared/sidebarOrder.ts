/**
 * The order Paseo's default sidebar keeps on this device, so the Threads view lists projects and
 * workspaces the same way. Paseo saves it in the app's localStorage, which a plugin view shares.
 */
export interface DefaultSidebarOrder {
  /** Project keys, top first. */
  projects: readonly string[];
  /** Workspace keys (`<hostId>:<workspaceId>`) per project key, used by the Manual sort. */
  workspaces: Readonly<Record<string, readonly string[]>>;
  sort: "manual" | "created" | "lastPrompt";
}

type Storage = { getItem(key: string): string | null } | undefined;

function readState(storage: Storage, key: string): Record<string, unknown> {
  try {
    const state = JSON.parse(storage?.getItem(key) ?? "null")?.state;
    return state && typeof state === "object" ? state : {};
  } catch {
    return {};
  }
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v) => typeof v === "string") : []);

export function readDefaultSidebarOrder(storage: Storage): DefaultSidebarOrder {
  const order = readState(storage, "sidebar-project-workspace-order");
  const view = readState(storage, "sidebar-view");
  const byProject = order.workspaceOrderByProject;
  const workspaces: Record<string, string[]> = {};
  if (byProject && typeof byProject === "object") {
    for (const [key, keys] of Object.entries(byProject)) workspaces[key] = strings(keys);
  }
  const sort = view.workspaceSort === "manual" || view.workspaceSort === "lastPrompt" ? view.workspaceSort : "created";
  return { projects: strings(order.projectOrder), workspaces, sort };
}

/** The key Paseo's sidebar files this project under, or null when it has none saved. */
export function projectOrderKey(order: DefaultSidebarOrder, project: { hostId: string; id: string; rootPath: string }): string | null {
  const own = [`host:${project.hostId}:${project.rootPath}`, JSON.stringify([project.hostId, project.id]), project.rootPath];
  const direct = own.find((key) => order.projects.includes(key));
  if (direct) return direct;
  // shortcut: a git project with a remote is keyed by the remote URL, which plugins can't read, so match the repo
  // name to the folder name; upgrade if the SDK ever exposes the project key.
  const folder = project.rootPath.split(/[\\/]/).filter(Boolean).pop()?.toLowerCase();
  return order.projects.find((key) => key.startsWith("remote:") && !key.includes("#") && key.split("/").pop()?.toLowerCase() === folder) ?? null;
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
