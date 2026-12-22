import type { PluginSidebarViewProps, AgentRef, ProjectRef, WorkspaceRef } from "@getpaseo/plugin/client";
import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import { useAgent, useAgents, useProject, useProjects, useRpc, useSettings, useWorkspace, useWorkspaces } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, ProjectIcon as HostProjectIcon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, View, type LayoutChangeEvent } from "react-native";
import { FORK_OF_KEY } from "../shared/cards";
import { sidebarArchive, sidebarPrefs, sidebarWorkspacePin, sidebarWorkspaceRename } from "../shared/contracts";
import {
  computeDropIndex,
  iconTone,
  moveItem,
  ORDER_STORAGE_KEY,
  projectOrderKey,
  rankIn,
  readDefaultSidebarOrder,
  reorderSubsetInOrder,
  VIEW_STORAGE_KEY,
  writeDefaultProjectOrder,
  writeDefaultWorkspaceOrder,
  type DefaultSidebarOrder,
} from "../shared/sidebarOrder";
import { pathUp, unmergedVisible } from "../shared/sidebarTree";
import { getAppStorage, onStorageKeysChange, trackPointerDrag } from "./web";

// Sized like the default sidebar's rows: 36 high, inset 8 with rounded corners, 14-point titles.
const ROW = 36;
const MID = ROW / 2;
const INDENT = 16;
const DOT_X = 23; // centre of a workspace row's dot: 8 inset + 12 padding + 3
const MAX_DEPTH = 12;

const KIND_LABEL: Record<string, string> = {
  fork: "fork",
  branch: "branch",
  "edit-retry": "retry",
  handoff: "handoff",
  "promoted-side": "side chat",
  link: "linked",
  compare: "compare",
};

// The Compare plugin's lanes carry their source agent in a label rather than Threads metadata.
const COMPARE_SOURCE = "paseo-compare.sourceAgentId";
type ForkOf = { parent?: string; kind?: string; merged?: boolean } | null | undefined;
const forkOf = (a: PluginAgentSnapshot) => a.metadata[FORK_OF_KEY] as ForkOf;
const parentOf = (a: PluginAgentSnapshot) => forkOf(a)?.parent ?? a.labels[COMPARE_SOURCE] ?? "";
const kindOf = (a: PluginAgentSnapshot) => forkOf(a)?.kind ?? (a.labels[COMPARE_SOURCE] ? "compare" : "fork");

type WorkspaceMoveInfo = {
  canMoveUp: boolean;
  canMoveDown: boolean;
  onMoveUp: () => void;
  onMoveDown: () => void;
};

type MenuTarget =
  | {
      kind: "workspace";
      key: string;
      id: string;
      displayName: string;
      defaultName: string;
      customTitle: string | null;
      pinned: boolean;
      directory: string;
      branch: string | null;
      move: WorkspaceMoveInfo | null;
    }
  | {
      kind: "agent";
      key: string;
      id: string;
      displayName: string;
      cwd: string;
    };

interface Tree {
  view: PluginSidebarViewProps;
  order: DefaultSidebarOrder;
  reorderProjects: (visibleKeys: readonly string[], reorderedVisibleKeys: readonly string[]) => void;
  reorderWorkspaces: (projectKey: string, pinned: boolean, visibleKeys: readonly string[], reorderedVisibleKeys: readonly string[]) => void;
  /** Workspaces whose non-background agents are all nested forks, so they don't render a project row. */
  hiddenWorkspaces: ReadonlySet<string>;
  /** Shown children of each agent, oldest first; filtered by the merged setting. */
  kids: (agentId: string) => readonly AgentRef[];
  /** Agents drawn under another agent, so they are not a workspace's own. */
  nested: ReadonlySet<string>;
  /** The open agent and the agents above it, whose trees open by themselves. */
  activePath: ReadonlySet<string>;
  collapsed: ReadonlySet<string>;
  toggleProject: (key: string) => void;
  /** Opened fork trees, by workspace or agent key; all start closed. */
  expanded: ReadonlySet<string>;
  toggleTree: (key: string) => void;
  archive: (kind: "workspace" | "agent", id: string, name: string) => void;
  menuOpenKey: string | null;
  openMenu: (target: MenuTarget) => void;
}
const TreeContext = createContext<Tree | null>(null);
const useTree = () => useContext(TreeContext)!;

/** "15m", "6h", "3d", or a date, like the default sidebar. */
function age(iso: string | null): string {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  if (m < 24 * 60) return `${Math.floor(m / 60)}h`;
  if (m < 7 * 24 * 60) return `${Math.floor(m / 1440)}d`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/**
 * The session list with forks nested under the agent they came from, joined by tree lines.
 * Projects → workspaces → forks (any depth). Forks come from each agent's `paseo-threads.forkOf` metadata.
 */
export function ThreadsSidebar(view: PluginSidebarViewProps) {
  const settings = useSettings(sidebarPrefs);
  const prefs = settings.status === "ready" ? settings.values : null;
  const showMerged = prefs?.showMerged ?? false;
  // Sync with Paseo's saved sidebar order on mount, across windows, and whenever this view moves a row.
  const [order, setOrder] = useState<DefaultSidebarOrder>(() => readDefaultSidebarOrder(getAppStorage()));
  useEffect(
    () => onStorageKeysChange([ORDER_STORAGE_KEY, VIEW_STORAGE_KEY], () => setOrder(readDefaultSidebarOrder(getAppStorage()))),
    [],
  );
  const reorderProjects = (visibleKeys: readonly string[], reorderedVisibleKeys: readonly string[]) => {
    const saved = writeDefaultProjectOrder(getAppStorage(), { visibleKeys, reorderedVisibleKeys });
    if (saved) {
      setOrder(saved);
      return;
    }
    setOrder((prev) => ({
      ...prev,
      projects: reorderSubsetInOrder(prev.projects, visibleKeys, reorderedVisibleKeys),
    }));
  };
  const reorderWorkspaces = (
    projectKey: string,
    pinned: boolean,
    visibleKeys: readonly string[],
    reorderedVisibleKeys: readonly string[],
  ) => {
    const saved = writeDefaultWorkspaceOrder(getAppStorage(), { projectKey, pinned, visibleKeys, reorderedVisibleKeys });
    if (saved) {
      setOrder(saved);
      return;
    }
    // Fallback for native mobile without shared localStorage: update this session's order in memory.
    setOrder((prev) =>
      pinned
        ? { ...prev, pinned: reorderSubsetInOrder(prev.pinned, visibleKeys, reorderedVisibleKeys) }
        : {
            ...prev,
            sort: "manual",
            workspaces: {
              ...prev.workspaces,
              [projectKey]: reorderSubsetInOrder(prev.workspaces[projectKey] ?? [], visibleKeys, reorderedVisibleKeys),
            },
          },
    );
  };
  const projects = useProjects({
    orderBy: (a, b) =>
      byRank(
        rankIn(order.projects, projectOrderKey(order, { hostId: a.hostId, id: a.ref.id, rootPath: a.rootPath })),
        rankIn(order.projects, projectOrderKey(order, { hostId: b.hostId, id: b.ref.id, rootPath: b.rootPath })),
      ) || byName(a.displayName, b.displayName),
  });
  const workspacesByProject = useWorkspaces({
    where: (w) => !w.background && w.project !== null,
    groupBy: (w) => w.project!.key,
  });
  const visibleProjectRefs = useMemo(() => {
    const nonEmpty = new Set(workspacesByProject.map((g) => g.key));
    return projects.filter((r) => nonEmpty.has(r.key));
  }, [projects, workspacesByProject]);
  const projectOrderKeysRef = useRef<Record<string, string>>({});
  const projectLayoutsRef = useRef<Record<string, { y: number; height: number }>>({});
  const projectDragCleanupRef = useRef<(() => void) | null>(null);
  const projectJustDraggedUntilRef = useRef(0);
  const [projectDrag, setProjectDrag] = useState<{ fromRefKey: string; targetIndex: number } | null>(null);
  useEffect(() => () => projectDragCleanupRef.current?.(), []);

  const moveProjectInList = (fromIndex: number, toIndex: number) => {
    if (fromIndex < 0 || toIndex < 0 || toIndex >= visibleProjectRefs.length || fromIndex === toIndex) return;
    const keys = visibleProjectRefs.map((r) => projectOrderKeysRef.current[r.key] ?? "");
    if (keys.some((k) => !k)) return;
    reorderProjects(keys, moveItem(keys, fromIndex, toIndex));
  };

  const startProjectDrag = (refKey: string, clientY: number) => {
    const refKeys = visibleProjectRefs.map((r) => r.key);
    const fromIndex = refKeys.indexOf(refKey);
    const startBox = projectLayoutsRef.current[refKey];
    if (refKeys.length < 2 || fromIndex < 0 || !startBox) return;
    projectDragCleanupRef.current?.();
    let latestTarget = fromIndex;
    projectDragCleanupRef.current = trackPointerDrag({
      startY: clientY,
      onStart: () => setProjectDrag({ fromRefKey: refKey, targetIndex: fromIndex }),
      onMove: (deltaY) => {
        const nextTarget = computeDropIndex(refKeys, refKey, projectLayoutsRef.current, startBox.y + MID + deltaY);
        if (nextTarget >= 0 && nextTarget !== latestTarget) {
          latestTarget = nextTarget;
          setProjectDrag({ fromRefKey: refKey, targetIndex: nextTarget });
        }
      },
      onEnd: (committed) => {
        projectDragCleanupRef.current = null;
        setProjectDrag(null);
        if (!committed) return;
        projectJustDraggedUntilRef.current = Date.now() + 120;
        if (latestTarget !== fromIndex) moveProjectInList(fromIndex, latestTarget);
      },
    });
  };

  const projectIndicatorFor = (refKey: string): "before" | "after" | null => {
    if (!projectDrag) return null;
    const refKeys = visibleProjectRefs.map((r) => r.key);
    const fromIndex = refKeys.indexOf(projectDrag.fromRefKey);
    if (fromIndex < 0 || projectDrag.targetIndex === fromIndex) return null;
    const others = refKeys.filter((k) => k !== projectDrag.fromRefKey);
    if (projectDrag.targetIndex < others.length) return others[projectDrag.targetIndex] === refKey ? "before" : null;
    return others[others.length - 1] === refKey ? "after" : null;
  };
  const all = useAgents({ where: (a) => !a.background });
  const allByWorkspace = useAgents({ where: (a) => !a.background, groupBy: (a) => a.workspace.key });
  const ids = useMemo(() => new Set(all.map((r) => r.id)), [all]);
  // A fork whose parent is gone (archived) is listed in its own workspace again rather than hidden.
  const groups = useAgents({
    where: (a) => !a.background && ids.has(parentOf(a)),
    groupBy: parentOf,
    orderBy: "createdAt",
  });
  const archiveRpc = useRpc(sidebarArchive);
  const renameRpc = useRpc(sidebarWorkspaceRename);
  const pinRpc = useRpc(sidebarWorkspacePin);
  const toast = useToast();
  const [menuTarget, setMenuTarget] = useState<MenuTarget | null>(null);
  const mergedRefs = useAgents({ where: (a) => !a.background && forkOf(a)?.merged === true });
  const activeId = view.active.agent?.id;

  const tree = useMemo(() => {
    const children = new Map(groups.map((g) => [g.key, g.items]));
    const up = new Map<string, string>();
    for (const g of groups) for (const ref of g.items) up.set(ref.id, g.key);
    const nested = new Set(up.keys());
    const hiddenWorkspaces = new Set<string>();
    for (const g of allByWorkspace) {
      if (g.items.length > 0 && g.items.every((r) => nested.has(r.id))) hiddenWorkspaces.add(g.key);
    }
    const activePath = new Set(pathUp(up, activeId));
    let shown: ReadonlySet<string> | null = null;
    if (!showMerged) {
      const visible = unmergedVisible(
        new Map(groups.map((g) => [g.key, g.items.map((r) => r.id)])),
        new Set(mergedRefs.map((r) => r.id)),
      );
      for (const id of activePath) visible.add(id); // never hide where you are
      shown = visible;
    }
    return {
      nested,
      hiddenWorkspaces,
      activePath,
      kids: (id: string) => {
        const list = children.get(id) ?? [];
        return shown ? list.filter((r) => shown.has(r.id)) : list;
      },
    };
  }, [allByWorkspace, groups, mergedRefs, showMerged, activeId]);

  const collapsed = useMemo(() => new Set(prefs?.collapsed ?? []), [prefs?.collapsed]);
  const expanded = useMemo(() => new Set(prefs?.expanded ?? []), [prefs?.expanded]);
  const flip = (field: "collapsed" | "expanded", key: string) => {
    if (settings.status !== "ready") return;
    const list = settings.values[field];
    const next = list.includes(key) ? list.filter((k) => k !== key) : [...list, key];
    void settings.save({ ...settings.values, [field]: next }, settings.revision);
  };
  const setShowMerged = (value: boolean) => {
    if (settings.status !== "ready" || settings.values.showMerged === value) return;
    void settings.save({ ...settings.values, showMerged: value }, settings.revision);
  };
  const value: Tree = {
    view,
    order,
    reorderProjects,
    reorderWorkspaces,
    ...tree,
    collapsed,
    toggleProject: (key) => flip("collapsed", key),
    expanded,
    toggleTree: (key) => flip("expanded", key),
    archive: (kind, id, name) => {
      archiveRpc({ kind, id }).then(
        () => toast.show(`Archived ${name}`),
        (error: unknown) => toast.error(`Couldn't archive ${name}: ${error instanceof Error ? error.message : String(error)}`),
      );
    },
    menuOpenKey: menuTarget?.key ?? null,
    openMenu: setMenuTarget,
  };
  const copy = (label: string, text: string) => {
    copyText(text).then(
      () => toast.show(`Copied ${label}`),
      () => toast.error(`Couldn't copy ${label}`),
    );
  };
  return (
    <TreeContext.Provider value={value}>
      <View style={{ flex: 1 }}>
        <FilterBar showMerged={showMerged} onChange={setShowMerged} />
        <ScrollView style={{ flex: 1 }}>
          <View>
            {projects.map((ref) => {
              const index = visibleProjectRefs.findIndex((r) => r.key === ref.key);
              const move: WorkspaceMoveInfo | null =
                index >= 0 && visibleProjectRefs.length > 1
                  ? {
                      canMoveUp: index > 0,
                      canMoveDown: index < visibleProjectRefs.length - 1,
                      onMoveUp: () => moveProjectInList(index, index - 1),
                      onMoveDown: () => moveProjectInList(index, index + 1),
                    }
                  : null;
              return (
                <Project
                  key={ref.key}
                  reference={ref}
                  move={move}
                  isDragging={projectDrag?.fromRefKey === ref.key}
                  dropIndicator={projectIndicatorFor(ref.key)}
                  shouldIgnorePress={() => Date.now() < projectJustDraggedUntilRef.current}
                  onOrderKey={(key) => {
                    projectOrderKeysRef.current[ref.key] = key;
                  }}
                  onSectionLayout={(event) => {
                    const { y, height } = event.nativeEvent.layout;
                    projectLayoutsRef.current[ref.key] = { y, height };
                  }}
                  onStartDrag={(clientY) => startProjectDrag(ref.key, clientY)}
                />
              );
            })}
          </View>
        </ScrollView>
        <RowMenuModal
          target={menuTarget}
          onClose={() => setMenuTarget(null)}
          onRename={async (id, title) => {
            await renameRpc({ id, title });
            toast.show(title ? `Renamed to ${title}` : "Reset workspace name");
          }}
          onTogglePin={(id, pinned, name) => {
            pinRpc({ id, pinned }).then(
              () => toast.show(pinned ? `Pinned ${name}` : `Unpinned ${name}`),
              (error: unknown) => toast.error(`Couldn't update ${name}: ${error instanceof Error ? error.message : String(error)}`),
            );
          }}
          onCopy={copy}
          onArchive={value.archive}
        />
      </View>
    </TreeContext.Provider>
  );
}

/** Unmerged / All: which forks the tree lists. Stays put above the scrolling list. */
function FilterBar({ showMerged, onChange }: { showMerged: boolean; onChange: (showMerged: boolean) => void }) {
  const c = useTree().view.theme.colors;
  const option = (label: string, value: boolean, hint: string) => {
    const selected = showMerged === value;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected }}
        accessibilityLabel={hint}
        onPress={() => onChange(value)}
        style={({ pressed }) => ({
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          minHeight: 28,
          borderRadius: 6,
          backgroundColor: selected || pressed ? c.border : undefined,
        })}
      >
        <Text style={{ color: selected ? c.foreground : c.foregroundMuted, fontSize: 12, fontWeight: selected ? "500" : "400" }}>{label}</Text>
      </Pressable>
    );
  };
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 16, paddingVertical: 6 }}>
      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>Threads</Text>
      <View style={{ flex: 1, flexDirection: "row", padding: 2, gap: 2, borderRadius: 8, borderWidth: 1, borderColor: c.border }}>
        {option("Unmerged", false, "Show only forks not merged back")}
        {option("All", true, "Show all forks, merged ones too")}
      </View>
    </View>
  );
}

function Project({
  reference,
  move,
  isDragging,
  dropIndicator,
  shouldIgnorePress,
  onOrderKey,
  onSectionLayout,
  onStartDrag,
}: {
  reference: ProjectRef;
  move: WorkspaceMoveInfo | null;
  isDragging: boolean;
  dropIndicator: "before" | "after" | null;
  shouldIgnorePress: () => boolean;
  onOrderKey: (orderKey: string) => void;
  onSectionLayout: (event: LayoutChangeEvent) => void;
  onStartDrag: (clientY: number) => void;
}) {
  const { view, order, reorderWorkspaces, hiddenWorkspaces, collapsed, toggleProject } = useTree();
  const [headerHovered, setHeaderHovered] = useState(false);
  const project = useProject(reference);
  const orderKey = project
    ? (projectOrderKey(order, { hostId: reference.hostId, id: reference.id, rootPath: project.rootPath }) ?? `host:${reference.hostId}:${project.rootPath}`)
    : "";
  useEffect(() => {
    if (orderKey) onOrderKey(orderKey);
  }, [orderKey, onOrderKey]);
  const manual = order.workspaces[orderKey] ?? [];
  // Pinned workspaces first (in Paseo's pinnedWorkspaceOrder), then the default sidebar's Sort setting:
  // Manual (dragged order, then name), Created or Last prompt.
  const workspaces = useWorkspaces({
    where: (w) => w.project?.key === reference.key && !w.background,
    orderBy: (a, b) => {
      const pa = a.pinnedAt ? 0 : 1;
      const pb = b.pinnedAt ? 0 : 1;
      if (pa !== pb) return pa - pb;
      if (pa === 0) {
        return (
          byRank(rankIn(order.pinned, wsOrderKey(a)), rankIn(order.pinned, wsOrderKey(b))) ||
          time(b.pinnedAt) - time(a.pinnedAt) ||
          a.id.localeCompare(b.id)
        );
      }
      return (
        (order.sort === "manual"
          ? byRank(rankIn(manual, wsOrderKey(a)), rankIn(manual, wsOrderKey(b))) || byName(a.name, b.name)
          : order.sort === "lastPrompt"
            ? time(b.lastPromptAt ?? b.createdAt) - time(a.lastPromptAt ?? a.createdAt)
            : time(b.createdAt) - time(a.createdAt)) || a.id.localeCompare(b.id)
      );
    },
  });
  const pinnedWorkspaces = useWorkspaces({
    where: (w) => w.project?.key === reference.key && !w.background && w.pinnedAt != null,
  });
  const pinnedRefKeys = useMemo(() => new Set(pinnedWorkspaces.map((r) => r.key)), [pinnedWorkspaces]);
  const { visiblePinned, visibleUnpinned } = useMemo(() => {
    const p: string[] = [];
    const u: string[] = [];
    for (const ref of workspaces) {
      if (hiddenWorkspaces.has(ref.key)) continue;
      (pinnedRefKeys.has(ref.key) ? p : u).push(wsOrderKey(ref));
    }
    return { visiblePinned: p, visibleUnpinned: u };
  }, [workspaces, hiddenWorkspaces, pinnedRefKeys]);

  const layoutsRef = useRef<Record<string, { y: number; height: number }>>({});
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const justDraggedUntilRef = useRef(0);
  const [drag, setDrag] = useState<{ fromKey: string; pinned: boolean; targetIndex: number } | null>(null);

  useEffect(() => () => dragCleanupRef.current?.(), []);

  const c = view.theme.colors;
  if (!project || workspaces.length === 0) return null; // the default sidebar hides projects with no workspaces
  const closed = collapsed.has(reference.key);

  const moveInGroup = (groupKeys: readonly string[], pinned: boolean, fromIndex: number, toIndex: number) => {
    if (fromIndex < 0 || toIndex < 0 || toIndex >= groupKeys.length || fromIndex === toIndex) return;
    reorderWorkspaces(orderKey, pinned, groupKeys, moveItem(groupKeys, fromIndex, toIndex));
  };

  const startDrag = (key: string, pinned: boolean, clientY: number) => {
    const groupKeys = pinned ? visiblePinned : visibleUnpinned;
    const fromIndex = groupKeys.indexOf(key);
    const startBox = layoutsRef.current[key];
    if (groupKeys.length < 2 || fromIndex < 0 || !startBox) return;
    dragCleanupRef.current?.();
    let latestTarget = fromIndex;
    dragCleanupRef.current = trackPointerDrag({
      startY: clientY,
      onStart: () => setDrag({ fromKey: key, pinned, targetIndex: fromIndex }),
      onMove: (deltaY) => {
        const nextTarget = computeDropIndex(groupKeys, key, layoutsRef.current, startBox.y + MID + deltaY);
        if (nextTarget >= 0 && nextTarget !== latestTarget) {
          latestTarget = nextTarget;
          setDrag({ fromKey: key, pinned, targetIndex: nextTarget });
        }
      },
      onEnd: (committed) => {
        dragCleanupRef.current = null;
        setDrag(null);
        if (!committed) return;
        justDraggedUntilRef.current = Date.now() + 120;
        if (latestTarget !== fromIndex) moveInGroup(groupKeys, pinned, fromIndex, latestTarget);
      },
    });
  };

  const indicatorFor = (key: string, pinned: boolean): "before" | "after" | null => {
    if (!drag || drag.pinned !== pinned) return null;
    const groupKeys = pinned ? visiblePinned : visibleUnpinned;
    const fromIndex = groupKeys.indexOf(drag.fromKey);
    if (fromIndex < 0 || drag.targetIndex === fromIndex) return null;
    const others = groupKeys.filter((k) => k !== drag.fromKey);
    if (drag.targetIndex < others.length) return others[drag.targetIndex] === key ? "before" : null;
    return others[others.length - 1] === key ? "after" : null;
  };

  const showMoveControls = move !== null && (headerHovered || view.layout.compact);
  const handleHeaderPointerDown = (event: { nativeEvent: { button?: number; pointerType?: string; clientY?: number } }) => {
    const { button, pointerType, clientY } = event.nativeEvent;
    if (pointerType && pointerType !== "mouse") return;
    if (button !== undefined && button !== 0) return;
    if (typeof clientY !== "number") return;
    onStartDrag(clientY);
  };

  return (
    <View onLayout={onSectionLayout} style={{ paddingTop: 8, opacity: isDragging ? 0.55 : 1 }}>
      {dropIndicator === "before" ? (
        <View pointerEvents="none" style={{ position: "absolute", top: 3, left: 12, right: 12, height: 2, borderRadius: 1, backgroundColor: c.accent, zIndex: 10 }} />
      ) : null}
      <View
        style={{ flexDirection: "row", alignItems: "center", minHeight: 32, paddingHorizontal: 16, gap: 6 }}
        onPointerEnter={() => setHeaderHovered(true)}
        onPointerLeave={() => setHeaderHovered(false)}
      >
        <View style={{ flex: 1, minHeight: 32 }} onPointerDown={handleHeaderPointerDown}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: !closed }}
            accessibilityLabel={`${project.displayName}, ${closed ? "expand" : "collapse"}`}
            onPress={() => {
              if (shouldIgnorePress()) return;
              toggleProject(reference.key);
            }}
            style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minHeight: 32 }}
          >
            <ProjectIcon reference={reference} name={project.displayName} colorKey={orderKey} />
            <Text numberOfLines={1} style={{ flex: 1, color: c.foreground, fontSize: 13, fontWeight: "500" }}>
              {project.displayName}
            </Text>
            <Icon name={closed ? "ChevronRight" : "ChevronDown"} size={14} color={c.foregroundMuted} />
          </Pressable>
        </View>
        {showMoveControls ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Move ${project.displayName} up`}
              accessibilityState={{ disabled: !move.canMoveUp }}
              disabled={!move.canMoveUp}
              onPress={move.onMoveUp}
              hitSlop={4}
              style={({ pressed }) => ({ padding: 2, opacity: !move.canMoveUp ? 0.3 : pressed ? 0.6 : 1 })}
            >
              <Icon name="ArrowUp" size={13} color={c.foregroundMuted} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Move ${project.displayName} down`}
              accessibilityState={{ disabled: !move.canMoveDown }}
              disabled={!move.canMoveDown}
              onPress={move.onMoveDown}
              hitSlop={4}
              style={({ pressed }) => ({ padding: 2, opacity: !move.canMoveDown ? 0.3 : pressed ? 0.6 : 1 })}
            >
              <Icon name="ArrowDown" size={13} color={c.foregroundMuted} />
            </Pressable>
          </View>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`New workspace in ${project.displayName}`}
          onPress={() => view.navigation.openProject(reference)}
          hitSlop={8}
        >
          <Icon name="Plus" size={14} color={c.foregroundMuted} />
        </Pressable>
      </View>
      {closed ? null : (
        <View>
          {workspaces.map((ref) => {
            const key = wsOrderKey(ref);
            const pinned = pinnedRefKeys.has(ref.key);
            const groupKeys = pinned ? visiblePinned : visibleUnpinned;
            const index = groupKeys.indexOf(key);
            const move: WorkspaceMoveInfo | null =
              index >= 0 && groupKeys.length > 1
                ? {
                    canMoveUp: index > 0,
                    canMoveDown: index < groupKeys.length - 1,
                    onMoveUp: () => moveInGroup(groupKeys, pinned, index, index - 1),
                    onMoveDown: () => moveInGroup(groupKeys, pinned, index, index + 1),
                  }
                : null;
            return (
              <Workspace
                key={ref.key}
                reference={ref}
                move={move}
                isDragging={drag?.fromKey === key}
                dropIndicator={indicatorFor(key, pinned)}
                shouldIgnorePress={() => Date.now() < justDraggedUntilRef.current}
                onRowLayout={(event) => {
                  const { y, height } = event.nativeEvent.layout;
                  layoutsRef.current[key] = { y, height };
                }}
                onStartDrag={(clientY) => startDrag(key, pinned, clientY)}
              />
            );
          })}
        </View>
      )}
      {dropIndicator === "after" ? (
        <View pointerEvents="none" style={{ position: "absolute", bottom: -1, left: 12, right: 12, height: 2, borderRadius: 1, backgroundColor: c.accent, zIndex: 10 }} />
      ) : null}
    </View>
  );
}

function Workspace({
  reference,
  move,
  isDragging,
  dropIndicator,
  shouldIgnorePress,
  onRowLayout,
  onStartDrag,
}: {
  reference: WorkspaceRef;
  move: WorkspaceMoveInfo | null;
  isDragging: boolean;
  dropIndicator: "before" | "after" | null;
  shouldIgnorePress: () => boolean;
  onRowLayout: (event: LayoutChangeEvent) => void;
  onStartDrag: (clientY: number) => void;
}) {
  const { view, nested, kids, activePath, expanded, toggleTree, archive, menuOpenKey, openMenu } = useTree();
  const [hovered, setHovered] = useState(false);
  const workspace = useWorkspace(reference);
  const agents = useAgents({ where: (a) => a.workspace.key === reference.key && !a.background, orderBy: "createdAt" });
  // The agents this workspace stands for; the rest are forks drawn under their parent.
  const roots = agents.filter((r) => !nested.has(r.id));
  if (!workspace || (agents.length > 0 && roots.length === 0)) return null; // a fork's own workspace, shown under its parent
  const children = roots.flatMap((r) => kids(r.id));
  const c = view.theme.colors;
  const dot =
    workspace.indicator === "failed"
      ? c.statusDanger
      : workspace.indicator === "needs_input" || workspace.indicator === "attention"
        ? c.statusWarning
        : workspace.indicator === "running"
          ? c.accent
          : c.foregroundMuted;
  const title = workspace.title ?? workspace.name;
  const here = view.active.workspace?.key === reference.key;
  const activeAgent = view.active.agent;
  const open = expanded.has(reference.key) || roots.some((r) => activePath.has(r.id) && activeAgent?.id !== r.id);
  // The row stands for the parent session: highlighted unless a fork below is the open one.
  const active = here && !(activeAgent && nested.has(activeAgent.id));
  // Opening a workspace you're already in keeps its current tab, so go to the parent session instead.
  const press = () => {
    if (shouldIgnorePress()) return;
    if (here && roots[0]) view.navigation.openAgent(roots[0]);
    else view.navigation.openWorkspace(reference);
  };
  const menuOpen = menuOpenKey === reference.key;
  const handlePointerDown = (event: { nativeEvent: { button?: number; pointerType?: string; clientY?: number } }) => {
    const { button, pointerType, clientY } = event.nativeEvent;
    if (pointerType && pointerType !== "mouse") return;
    if (button !== undefined && button !== 0) return;
    if (typeof clientY !== "number") return;
    onStartDrag(clientY);
  };
  return (
    <View onLayout={onRowLayout} style={isDragging ? { opacity: 0.55 } : undefined}>
      {dropIndicator === "before" ? (
        <View pointerEvents="none" style={{ position: "absolute", top: -1, left: 12, right: 12, height: 2, borderRadius: 1, backgroundColor: c.accent, zIndex: 10 }} />
      ) : null}
      <View
        style={[rowStyle, { backgroundColor: active || hovered || menuOpen ? c.border : undefined }]}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
      >
        <View style={{ flex: 1, minHeight: ROW }} onPointerDown={handlePointerDown}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Open ${title}${workspace.indicatorLabel ? `, ${workspace.indicatorLabel}` : ""}`}
            onPress={press}
            style={({ pressed }) => ({ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minHeight: ROW, opacity: pressed ? 0.7 : 1 })}
          >
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dot }} />
            <Text numberOfLines={1} style={titleStyle(c.foreground)}>
              {title}
            </Text>
            {workspace.pinnedAt ? <Icon name="Pin" size={11} color={c.foregroundMuted} /> : null}
          </Pressable>
        </View>
        <TreeToggle count={children.length} open={open} name={title} onPress={() => toggleTree(reference.key)} />
        <Trailing
          showActions={hovered || menuOpen}
          age={age(workspace.lastPromptAt ?? workspace.createdAt)}
          name={title}
          onPress={press}
          onArchive={() => archive("workspace", reference.id, title)}
          onMenu={() =>
            openMenu({
              kind: "workspace",
              key: reference.key,
              id: reference.id,
              displayName: title,
              defaultName: workspace.name,
              customTitle: workspace.title,
              pinned: workspace.pinnedAt != null,
              directory: workspace.directory,
              branch: workspace.branch,
              move,
            })
          }
        />
      </View>
      {open ? <Branches refs={children} depth={1} /> : null}
      {dropIndicator === "after" ? (
        <View pointerEvents="none" style={{ position: "absolute", bottom: -1, left: 12, right: 12, height: 2, borderRadius: 1, backgroundColor: c.accent, zIndex: 10 }} />
      ) : null}
    </View>
  );
}

/** Children joined by tree lines: a trunk down the left, and an elbow into each child row. */
function Branches({ refs, depth }: { refs: readonly AgentRef[]; depth: number }) {
  const { view } = useTree();
  if (!refs.length || depth > MAX_DEPTH) return null;
  const line = view.theme.colors.border;
  const x = DOT_X + (depth - 1) * INDENT; // under the parent's dot
  return (
    <View>
      {refs.map((ref, i) => (
        <Line key={ref.key} x={x} last={i === refs.length - 1} color={line}>
          <ForkNode reference={ref} depth={depth} />
        </Line>
      ))}
    </View>
  );
}

function Line({ x, last, color, children }: { x: number; last: boolean; color: string; children: ReactNode }) {
  return (
    <View>
      <View
        pointerEvents="none"
        style={{ position: "absolute", left: x, top: 0, width: 1, height: last ? MID : undefined, bottom: last ? undefined : 0, backgroundColor: color }}
      />
      <View pointerEvents="none" style={{ position: "absolute", left: x, top: MID, width: INDENT - 4, height: 1, backgroundColor: color }} />
      {children}
    </View>
  );
}

function ForkNode({ reference, depth }: { reference: AgentRef; depth: number }) {
  const { view, kids, activePath, expanded, toggleTree, archive, menuOpenKey, openMenu } = useTree();
  const [hovered, setHovered] = useState(false);
  const agent = useAgent(reference);
  if (!agent) return null;
  const children = kids(reference.id);
  const c = view.theme.colors;
  const active = view.active.agent?.key === reference.key;
  const open = expanded.has(reference.key) || (activePath.has(reference.id) && !active);
  const dot =
    agent.status === "error"
      ? c.statusDanger
      : agent.requiresAttention && agent.attentionReason === "permission"
        ? c.statusWarning
        : agent.status === "running"
          ? c.accent
          : c.foregroundMuted;
  const merged = forkOf(agent)?.merged === true;
  const kind = KIND_LABEL[kindOf(agent)] ?? "fork";
  const title = (agent.title ?? agent.provider).replace(/^((Fork|Branch|Retry|Handoff)( at turn \d+)?: )+/, "");
  const press = () => view.navigation.openAgent(reference);
  const menuOpen = menuOpenKey === reference.key;
  return (
    <View>
      <View
        style={[rowStyle, { paddingLeft: 12 + depth * INDENT, backgroundColor: active || hovered || menuOpen ? c.border : undefined }]}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Open ${kind} ${title}${merged ? ", merged" : ""}`}
          onPress={press}
          style={({ pressed }) => ({ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minHeight: ROW, opacity: pressed ? 0.7 : 1 })}
        >
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dot }} />
          <Text numberOfLines={1} style={[titleStyle(c.foreground), merged ? { color: c.foregroundMuted } : null]}>
            {title}
          </Text>
          <Text style={metaStyle(c.foregroundMuted)}>{merged ? `${kind} · merged` : kind}</Text>
        </Pressable>
        <TreeToggle count={children.length} open={open} name={title} onPress={() => toggleTree(reference.key)} />
        <Trailing
          showActions={hovered || menuOpen}
          age={age(agent.lastActivityAt)}
          name={title}
          onPress={press}
          onArchive={() => archive("agent", reference.id, title)}
          onMenu={() => openMenu({ kind: "agent", key: reference.key, id: reference.id, displayName: title, cwd: agent.cwd })}
        />
      </View>
      {open ? <Branches refs={children} depth={depth + 1} /> : null}
    </View>
  );
}

/** A chevron button that opens or closes the forks under a row; its tap area spans the row's height. Nothing when there are none. */
function TreeToggle({ count, open, name, onPress }: { count: number; open: boolean; name: string; onPress: () => void }) {
  const c = useTree().view.theme.colors;
  if (!count) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={`${open ? "Hide" : "Show"} ${count} fork${count === 1 ? "" : "s"} of ${name}`}
      onPress={onPress}
      hitSlop={{ top: 6, bottom: 6, left: 6, right: 4 }}
      style={({ pressed }) => ({
        alignItems: "center",
        justifyContent: "center",
        width: 28,
        height: 24,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: pressed ? c.border : undefined,
      })}
    >
      <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={c.foreground} />
    </Pressable>
  );
}

/** The row's end, like the default sidebar: the age at rest, swapped for archive and more buttons on hover or while its menu is open. */
function Trailing({
  showActions,
  age: text,
  name,
  onPress,
  onArchive,
  onMenu,
}: {
  showActions: boolean;
  age: string;
  name: string;
  onPress: () => void;
  onArchive: () => void;
  onMenu: () => void;
}) {
  const c = useTree().view.theme.colors;
  return (
    <View style={{ width: 48, height: ROW, flexDirection: "row", alignItems: "center", justifyContent: "flex-end" }}>
      {showActions ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Archive ${name}`}
            onPress={onArchive}
            style={({ pressed }) => ({ width: 24, height: ROW, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.6 : 1 })}
          >
            <Icon name="Archive" size={14} color={c.foregroundMuted} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`More actions for ${name}`}
            onPress={onMenu}
            style={({ pressed }) => ({ width: 24, height: ROW, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.6 : 1 })}
          >
            <Icon name="MoreVertical" size={14} color={c.foregroundMuted} />
          </Pressable>
        </>
      ) : (
        <Pressable onPress={onPress} style={{ height: ROW, justifyContent: "center" }}>
          <Text numberOfLines={1} style={metaStyle(c.foregroundMuted)}>
            {text}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

/** Actions modal for a workspace or fork row's 3-dots menu, including workspace rename and pin/unpin. */
function RowMenuModal({
  target,
  onClose,
  onRename,
  onTogglePin,
  onCopy,
  onArchive,
}: {
  target: MenuTarget | null;
  onClose: () => void;
  onRename: (id: string, title: string | null) => Promise<void>;
  onTogglePin: (id: string, pinned: boolean, name: string) => void;
  onCopy: (label: string, text: string) => void;
  onArchive: (kind: "workspace" | "agent", id: string, name: string) => void;
}) {
  const c = useTree().view.theme.colors;
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setRenaming(false);
    setDraft(target?.kind === "workspace" ? (target.customTitle ?? "") : "");
    setSaving(false);
    setError(null);
  }, [target]);

  if (!target) return null;

  const submitRename = async () => {
    if (target.kind !== "workspace" || saving) return;
    setSaving(true);
    setError(null);
    const trimmed = draft.trim();
    try {
      await onRename(target.id, trimmed || null);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  };

  const actionRow = (
    label: string,
    icon: "Pencil" | "Pin" | "PinOff" | "ArrowUp" | "ArrowDown" | "Copy" | "Archive",
    onPress: () => void,
    options?: { danger?: boolean; disabled?: boolean },
  ) => {
    const danger = options?.danger ?? false;
    const disabled = options?.disabled ?? false;
    return (
      <Pressable
        key={label}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={onPress}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          minHeight: 40,
          paddingHorizontal: 12,
          borderRadius: 8,
          opacity: disabled ? 0.45 : 1,
          backgroundColor: pressed && !disabled ? c.border : undefined,
        })}
      >
        <Icon name={icon} size={15} color={danger ? c.statusDanger : c.foregroundMuted} />
        <Text style={{ color: danger ? c.statusDanger : c.foreground, fontSize: 14 }}>{label}</Text>
      </Pressable>
    );
  };

  return (
    <Modal title={renaming ? "Rename workspace" : target.displayName} open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <Modal.Content contentContainerStyle={{ padding: 16, gap: 6 }}>
        {renaming && target.kind === "workspace" ? (
          <View style={{ gap: 12 }}>
            <TextInput
              autoFocus
              value={draft}
              onChangeText={setDraft}
              placeholder={target.defaultName}
              placeholderTextColor={c.foregroundMuted}
              returnKeyType="done"
              onSubmitEditing={() => void submitRename()}
              style={{
                borderWidth: 1,
                borderColor: c.border,
                borderRadius: 8,
                paddingHorizontal: 12,
                paddingVertical: 8,
                color: c.foreground,
                fontSize: 14,
              }}
            />
            {error ? <Text style={{ color: c.statusDanger, fontSize: 12 }}>{error}</Text> : null}
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              {target.customTitle ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={saving}
                  onPress={() => {
                    if (saving) return;
                    setSaving(true);
                    setError(null);
                    setDraft("");
                    void onRename(target.id, null).then(onClose, (e: unknown) => {
                      setError(e instanceof Error ? e.message : String(e));
                      setSaving(false);
                    });
                  }}
                  style={({ pressed }) => ({ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, opacity: saving || pressed ? 0.6 : 1 })}
                >
                  <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>Reset</Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                onPress={() => setRenaming(false)}
                style={({ pressed }) => ({ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, opacity: pressed ? 0.6 : 1 })}
              >
                <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>Cancel</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={saving}
                onPress={() => void submitRename()}
                style={({ pressed }) => ({
                  paddingHorizontal: 14,
                  paddingVertical: 8,
                  borderRadius: 8,
                  backgroundColor: c.accent,
                  opacity: saving || pressed ? 0.7 : 1,
                })}
              >
                <Text style={{ color: c.accentForeground, fontSize: 13, fontWeight: "500" }}>{saving ? "Saving…" : "Save"}</Text>
              </Pressable>
            </View>
          </View>
        ) : target.kind === "workspace" ? (
          <View style={{ gap: 2 }}>
            {actionRow("Rename", "Pencil", () => setRenaming(true))}
            {actionRow(target.pinned ? "Unpin" : "Pin", target.pinned ? "PinOff" : "Pin", () => {
              onTogglePin(target.id, !target.pinned, target.displayName);
              onClose();
            })}
            {target.move
              ? [
                  actionRow(
                    "Move up",
                    "ArrowUp",
                    () => {
                      target.move!.onMoveUp();
                      onClose();
                    },
                    { disabled: !target.move.canMoveUp },
                  ),
                  actionRow(
                    "Move down",
                    "ArrowDown",
                    () => {
                      target.move!.onMoveDown();
                      onClose();
                    },
                    { disabled: !target.move.canMoveDown },
                  ),
                ]
              : null}
            {actionRow("Copy path", "Copy", () => {
              onCopy("path", target.directory);
              onClose();
            })}
            {target.branch
              ? actionRow("Copy branch", "Copy", () => {
                  onCopy("branch", target.branch!);
                  onClose();
                })
              : null}
            <View style={{ height: 1, backgroundColor: c.border, marginVertical: 4 }} />
            {actionRow(
              "Archive",
              "Archive",
              () => {
                onArchive("workspace", target.id, target.displayName);
                onClose();
              },
              { danger: true },
            )}
          </View>
        ) : (
          <View style={{ gap: 2 }}>
            {actionRow("Copy working directory", "Copy", () => {
              onCopy("path", target.cwd);
              onClose();
            })}
            {actionRow("Copy agent ID", "Copy", () => {
              onCopy("agent ID", target.id);
              onClose();
            })}
            <View style={{ height: 1, backgroundColor: c.border, marginVertical: 4 }} />
            {actionRow(
              "Archive",
              "Archive",
              () => {
                onArchive("agent", target.id, target.displayName);
                onClose();
              },
              { danger: true },
            )}
          </View>
        )}
      </Modal.Content>
    </Modal>
  );
}

// Paseo 0.22+ exposes a host-rendered ProjectIcon reusing its own icon cache (uploaded, automatic,
// and generated icons). Older hosts (0.17.4–0.21.x) omit it, so fall back to the generated tile.
const hostProjectIcon: typeof HostProjectIcon | undefined =
  typeof HostProjectIcon === "function" ? HostProjectIcon : undefined;

function ProjectIcon({
  reference,
  name,
  colorKey,
}: {
  reference: ProjectRef;
  name: string;
  colorKey: string;
}) {
  if (hostProjectIcon) {
    const NativeIcon = hostProjectIcon;
    return <NativeIcon project={reference} size={16} displayName={name} />;
  }
  const label = name.trim().split("/").filter(Boolean).pop() ?? name;
  const initial = Array.from(label.trim())[0]?.toUpperCase() ?? "";
  return (
    <View style={{ width: 16, height: 16, borderRadius: 4, alignItems: "center", justifyContent: "center", backgroundColor: iconTone(colorKey) }}>
      <Text style={{ color: "#ffffff", fontSize: 10, fontWeight: "600" }}>{initial}</Text>
    </View>
  );
}

const wsOrderKey = (w: { hostId: string; id: string }) => `${w.hostId}:${w.id}`;
const time = (iso: string | null) => (iso ? Date.parse(iso) || 0 : 0);
const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
const byRank = (a: number, b: number) => (a === b ? 0 : a - b);
const titleStyle = (color: string) => ({ flex: 1, color, fontSize: 14, lineHeight: 20 });
const metaStyle = (color: string) => ({ color, fontSize: 12 });

const rowStyle = {
  minHeight: ROW,
  marginHorizontal: 8,
  borderRadius: 8,
  paddingHorizontal: 12,
  flexDirection: "row",
  alignItems: "center",
  gap: 8,
} as const;
