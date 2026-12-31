// Energy averaging for sound levels.
//
// Decibels are logarithmic, so the arithmetic mean of a series of dB readings is
// not the average level — it understates it, badly, whenever the material is
// dynamic. A worship set that sits at 83 dB and peaks at 102 for one song reads
// ~87 dB by arithmetic mean and ~95 dB by energy, because those loud moments
// carry most of the actual acoustic energy while a linear mean flattens them.
//
// The correct combination is the equivalent continuous level:
//
//   Leq = 10 · log10( (1/N) · Σ 10^(Lᵢ/10) )
//
// which is also what a meter's own LAeq/LCeq means over its window — so folding
// those samples together this way yields the true Leq across a whole plan item,
// where averaging them arithmetically would be an average of averages.

import type { ServiceSplHistory, SplServiceSummary } from "../types/history.js";
import { isSafeFieldName } from "./safe-key.js";

/**
 * Fold one more `sample` (dB) into a running Leq.
 *
 * `leq` is the level so far across `count` samples, or null when this is the
 * first. `sample` must be finite: every caller drops a reading that is not
 * before it counts it. Accumulating in the level domain rather than keeping a running sum of
 * powers keeps the stored record readable and bounded — the intermediate
 * 10^(L/10) never exceeds ~1e13 for any real-world SPL.
 */
export function addLeqSample(leq: number | null, count: number, sample: number): number {
  if (leq == null || count <= 0) return sample;
  const total = count * 10 ** (leq / 10) + 10 ** (sample / 10);
  return 10 * Math.log10(total / (count + 1));
}

/** One finite reading into a metric's running max, Leq and count. */
export function foldReading(st: { max: number | null; leq?: number | null; count: number }, v: number): void {
  st.max = st.max == null ? v : Math.max(st.max, v);
  st.leq = addLeqSample(st.leq ?? null, st.count, v);
  st.count += 1;
}

/** The Leq of a complete series — the reference the incremental form must match. */
export function leqOf(samples: readonly number[]): number | null {
  return combineLeq(samples.map((leq) => ({ leq, count: 1 })));
}

/**
 * Leq = 10 · log10(Σ(nᵢ · 10^(Lᵢ/10)) / Σnᵢ).
 * Weight by sample count because parts cover different lengths.
 * Skip parts with no finite level or positive count so missing readings do not count as silence.
 */
export function combineLeq(
  parts: readonly { leq: number | null | undefined; count: number }[],
): number | null {
  let energy = 0;
  let n = 0;
  for (const p of parts) {
    if (p.leq == null || !Number.isFinite(p.leq) || p.count <= 0) continue;
    energy += p.count * 10 ** (p.leq / 10);
    n += p.count;
  }
  if (n === 0) return null;
  return 10 * Math.log10(energy / n);
}

/**
 * One service reduced to one Leq and one peak per metric. The server's summary is
 * this over every record; a page keeping that summary current runs it on a pushed one.
 *
 * ENERGY-WEIGHTED, via the same `combineLeq` the item stats were built with.
 * A plain mean of the items would let a 30-second welcome count as much as a
 * 25-minute sermon and report a level nobody in the room experienced.
 *
 * A metric no item reported is absent rather than present-and-null: the caller
 * builds its picker from the keys that are actually here, and an empty key
 * would offer a metric with nothing behind it.
 *
 * `endedAt` rides along unreduced — this is the one field the reduction does
 * NOT throw away — so the caller can tell a settled level from a still-live
 * one without a second lookup against a different recorder's records.
 */
export function splSummaryOf(r: ServiceSplHistory): SplServiceSummary {
  const keys = new Set<string>();
  for (const item of r.items) for (const k of Object.keys(item.metrics ?? {})) keys.add(k);
  // The LEGACY shape. A record made before per-metric stats existed carries
  // an empty `metrics` on every item and one metric name on the record, with
  // the numbers in the item's own maxSpl/leqSpl/sampleCount. Listing keys
  // from `metrics` alone gave those records `metrics: {}` — so a day-list
  // row showed the service's level (it reads the full record, which has the
  // fallback) while Trends → Sound, which reads this summary, left the same
  // service out. Mirrors metricStat() in spl-history-section.tsx.
  if (r.metricKey) keys.add(r.metricKey);
  // Keyed by metric names out of the stored records: no prototype to reach.
  const metrics: Record<string, { leq: number | null; max: number | null; count: number }> = Object.create(null);
  for (const key of keys) {
    if (!isSafeFieldName(key)) continue;
    const parts = r.items.map((it) => {
      // Own keys only: a stored record's metrics are a plain object, and
      // a metric named toString would otherwise read Object.prototype's.
      const stat = it.metrics && Object.hasOwn(it.metrics, key) ? it.metrics[key] : undefined;
      if (stat) return { leq: stat.leq ?? null, max: stat.max ?? null, count: stat.count ?? 0 };
      // Same fallback, same condition: only for the record's OWN legacy
      // metric name. An item that simply did not record THIS metric
      // contributes nothing, and must not be handed another metric's
      // numbers.
      if (r.metricKey === key) {
        return { leq: it.leqSpl ?? null, max: it.maxSpl ?? null, count: it.sampleCount ?? 0 };
      }
      return { leq: null, max: null, count: 0 };
    });
    const leq = combineLeq(parts);
    // The loudest single reading anywhere in the service — a MAX across
    // the items, not an energy combination, because a peak does not
    // average.
    const peaks = parts.map((part) => part.max).filter((v): v is number => v != null);
    const max = peaks.length ? Math.max(...peaks) : null;
    // Kept when EITHER exists. Dropping the metric on a missing Leq threw
    // away peaks that were really there — a legacy capture has maxima and
    // no Leq at all, and the Trends chart's sound measure reads the peak.
    if (leq == null && max == null) continue;
    const count = parts.reduce((n, p) => n + (p.leq == null ? 0 : p.count), 0);
    metrics[key] = { leq, max, count };
  }
  return {
    serviceKey: r.serviceKey,
    serviceTypeId: r.serviceTypeId,
    serviceTypeName: r.serviceTypeName ?? null,
    serviceDate: r.serviceDate,
    endedAt: r.endedAt,
    metrics,
  };
}
