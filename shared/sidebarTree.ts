/** Fork-tree helpers for the Threads sidebar view, kept free of React so they can be tested. */

/**
 * Ids to show when merged forks are hidden: every unmerged fork, plus a merged one that still has an
 * unmerged fork somewhere under it, so nothing unmerged loses its place in the tree.
 */
export function unmergedVisible(children: ReadonlyMap<string, readonly string[]>, merged: ReadonlySet<string>): Set<string> {
  const seen = new Map<string, boolean>();
  const visit = (id: string): boolean => {
    const known = seen.get(id);
    if (known !== undefined) return known;
    seen.set(id, false); // a cycle counts as hidden instead of looping
    let show = !merged.has(id);
    for (const child of children.get(id) ?? []) if (visit(child)) show = true;
    seen.set(id, show);
    return show;
  };
  const visible = new Set<string>();
  for (const kids of children.values()) for (const id of kids) if (visit(id)) visible.add(id);
  return visible;
}

/** The agent and every agent above it, nearest first; stops at a cycle. */
export function pathUp(parentOf: ReadonlyMap<string, string>, id: string | null | undefined): string[] {
  const path: string[] = [];
  for (let at = id; at && !path.includes(at); at = parentOf.get(at)) path.push(at);
  return path;
}

export type ForkOfMeta = { parent: string; kind: string; merged: boolean } | null;

/** True when an agent's stored `paseo-threads.forkOf` metadata already matches what we would write. */
export function sameForkOf(current: unknown, next: ForkOfMeta): boolean {
  if (next === null) return current == null;
  if (typeof current !== "object" || current === null) return false;
  const c = current as Record<string, unknown>;
  return (
    c.parent === next.parent &&
    c.kind === next.kind &&
    c.merged === next.merged &&
    Object.keys(c).length === 3
  );
}
