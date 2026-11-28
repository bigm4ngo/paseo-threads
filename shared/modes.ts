// Read-only mode detection shared by both runtimes. No imports, so tests run it directly.

/** Exact mode ids that block writes. Matching is exact so names like "task" never count as read-only. */
const READ_ONLY_MODE_IDS = new Set(["plan", "read-only", "readonly", "read_only", "ask"]);

/** The provider's read-only mode id, or undefined when it has none (then "advice" is instructions only). */
export function readOnlyModeId(modes: readonly { id: string }[] | null | undefined): string | undefined {
  return (modes ?? []).find((mode) => READ_ONLY_MODE_IDS.has(mode.id.toLowerCase()))?.id;
}
