// Pure model-list filtering for the picker. No imports, so tests run it directly.

export interface ModelEntry {
  value: string;
  label: string;
  provider: string;
  providerLabel: string;
}

/** The selected provider's models, narrowed by every search word (label or id). */
export function filterModels<T extends ModelEntry>(all: readonly T[], provider: string, query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return all.filter((m) => m.provider === provider && words.every((w) => `${m.label} ${m.value}`.toLowerCase().includes(w)));
}
