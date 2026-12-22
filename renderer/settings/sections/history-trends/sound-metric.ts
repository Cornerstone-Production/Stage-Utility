// sound-metric.ts — which Smaart metric the Trends card's Sound measure plots.
//
// ONE METRIC FOR THE WHOLE CARD, resolved once against every key the page's SPL
// summaries carry. Resolved per recording, one chart would mix metrics: a
// recording without LAeq 2 would plot LCeq under a heading that says LAeq.

import { METRIC_KEY } from "@main/types/trends-prefs";

/** The default when nobody has chosen, in order; neither present falls through to
 *  the first metric offered. */
export const DEFAULT_SOUND_METRICS = ["LAeq 2", "LAeq 1"] as const;

/**
 * Every metric key the given summaries carry that the server would accept as a
 * choice, once each, in one stable order.
 *
 * Held to METRIC_KEY, the rule POST /api/history/trends-prefs applies, so the
 * select never offers a choice the server answers with a 400.
 *
 * Numeric collation under a FIXED locale: "LAeq 2" before "LAeq 10" (a plain
 * `.sort()` puts "LAeq 10" first), and the same order in every browser whatever
 * its system locale.
 */
export function soundMetricOptions(keyLists: Iterable<readonly string[]>): string[] {
  const all = new Set<string>();
  for (const keys of keyLists) for (const k of keys) if (METRIC_KEY.test(k)) all.add(k);
  // The plain comparison breaks the ties collation leaves: "LAeq 2" and "LAeq 02"
  // collate EQUAL, and the sort would then keep arrival order.
  return [...all].sort((a, b) => a.localeCompare(b, "en", { numeric: true }) || (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The metric the card plots: the saved choice, else the first of LAeq 2 and
 * LAeq 1 that `available` carries, else `fallback(available)` (default: the first
 * listed). Null only when there is nothing to plot.
 *
 * A saved choice that nothing carries is KEPT: the chart then says there is no
 * reading for it, where a quiet switch would draw another measurement under the
 * name the operator picked.
 */
export function effectiveSoundMetric(
  saved: string | null,
  available: readonly string[],
  fallback: (available: readonly string[]) => string | null = (a) => a[0] ?? null,
): string | null {
  if (saved) return saved;
  for (const m of DEFAULT_SOUND_METRICS) if (available.includes(m)) return m;
  return fallback(available);
}

/** One recording's peak on `metric`, or null when it carries none. Own property
 *  only: the keys are meter-supplied, and `metrics["constructor"]` is not a reading. */
export function peakOn(
  metrics: Readonly<Record<string, { max?: number | null } | undefined>>,
  metric: string | null,
): number | null {
  if (!metric || !Object.hasOwn(metrics, metric)) return null;
  return metrics[metric]?.max ?? null;
}
