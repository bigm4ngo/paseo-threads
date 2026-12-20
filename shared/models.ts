// Pure model-list helpers for the picker. Type-only imports, so tests run it directly.
import type { PaseoApi } from "@getpaseo/client";

type ProvidersSnapshot = Awaited<ReturnType<PaseoApi["providers"]["snapshot"]>>;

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

/** Every provider entry. Paseo 0.22's app returns `entries` empty, with the data in `compactSnapshot` and thinking options shared by index. */
export function snapshotEntries({ entries, compactSnapshot }: ProvidersSnapshot): ProvidersSnapshot["entries"] {
  if (entries.length || !compactSnapshot) return entries;
  return compactSnapshot.entries.map((entry) => ({
    ...entry,
    models: entry.models?.map(({ thinkingSet, ...model }) => {
      const set = thinkingSet === undefined ? undefined : compactSnapshot.thinkingSets[thinkingSet];
      return {
        ...model,
        provider: entry.provider,
        thinkingOptions: set?.options,
        defaultThinkingOptionId: set?.defaultOptionId ?? model.defaultThinkingOptionId,
      };
    }),
  }));
}
