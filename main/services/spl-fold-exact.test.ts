// The SPL folds, pinned to the exact double each one produces today.
//
// A stored Leq is a float that a rebuild, a summary and the History tab all read
// back, and changing the order of the energy arithmetic changes its last bits.
// The other SPL tests compare within a tolerance, or recompute their expectation
// with the same addLeqSample, so they stay green through a reordered fold. These
// compare with strictEqual against the arithmetic as written before the folds
// were shared (copied here, not imported), over levels awkward enough that a
// reordering moves the result. Not literals: Math.log10 and ** may round
// differently on another Node, and CI is not this machine.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-spl-fold-exact-", { home: true });

const { addLeqSample, combineLeq, leqOf } = await import("./spl-leq.js");
const { splRecorder } = await import("./spl-recorder.js");
const { rebuildSplItems } = await import("./archive/rebuild.js");
const { serviceDirPath } = await import("./archive/archive-paths.js");
const { bucketSeries } = await import("./spl-series.js");

// Order-sensitive levels, found by search (on Node 26, arm64): the incremental
// fold over S ends one bit away from leqOf(S), and leqOf over R reversed one bit
// away from leqOf(R). Swapping two operands of one addition proves nothing:
// IEEE addition commutes.
const S = [76.07, 94.12, 107.16, 95.35, 97.02, 100.88];
const R = [78.61, 76.77, 101.86, 76.61, 67.63, 74.88];

const MAX_S = 107.16;

/** addLeqSample's fold, as written. */
function refInc(xs: readonly number[]): number {
  let leq: number | null = null;
  let count = 0;
  for (const v of xs) {
    leq = leq == null || count <= 0 ? v : 10 * Math.log10((count * 10 ** (leq / 10) + 10 ** (v / 10)) / (count + 1));
    count += 1;
  }
  return leq as number;
}

/** leqOf, as written before it went through combineLeq. */
function refLeqOf(xs: readonly number[]): number | null {
  const usable = xs.filter((s) => Number.isFinite(s));
  if (usable.length === 0) return null;
  return 10 * Math.log10(usable.reduce((sum, s) => sum + 10 ** (s / 10), 0) / usable.length);
}

const INC_S = refInc(S);
const INC_R = refInc(R);
const round2 = (v: number) => Math.round(v * 100) / 100;

describe("SPL folds, exactly", () => {
  it("addLeqSample over a series", () => {
    let leq: number | null = null;
    let count = 0;
    for (const v of S) {
      leq = addLeqSample(leq, count, v);
      count += 1;
    }
    assert.equal(leq, INC_S);
  });

  it("leqOf and combineLeq", () => {
    for (const xs of [S, R, [...R].reverse(), [Number.NaN, ...R], []]) assert.equal(leqOf(xs), refLeqOf(xs));
    assert.equal(
      combineLeq([{ leq: INC_S, count: 6 }, { leq: INC_R, count: 6 }, { leq: null, count: 3 }]),
      10 * Math.log10((6 * 10 ** (INC_S / 10) + 6 * 10 ** (INC_R / 10)) / 12),
    );
  });

  it("the live recorder's per-metric and legacy folds", () => {
    const rec = splRecorder as unknown as {
      current: { items: { metrics: Record<string, unknown>; maxSpl: number | null; leqSpl?: number | null; sampleCount: number }[] } & Record<string, unknown>;
      currentKey: string | null;
      nextSequence: number;
      lastItemId: string | null;
      recordSample(itemId: string, title: string, itemType: string, sample: { meterId: string; metrics: Record<string, number> }, at: number): void;
    };
    rec.current = {
      serviceKey: "st1:plan:exact",
      serviceDate: "2026-09-18",
      meterId: "m1",
      metricKey: "SPL A Slow",
      startedAt: new Date().toISOString(),
      endedAt: null,
      items: [],
    };
    rec.currentKey = null;
    rec.nextSequence = 0;
    rec.lastItemId = null;
    S.forEach((v, i) => rec.recordSample("song", "Song", "song", { meterId: "m1", metrics: { "SPL A Slow": v, "LCeq 1": R[i] } }, Date.now()));
    const item = rec.current.items[0];
    assert.deepEqual({ ...item.metrics }, {
      "SPL A Slow": { max: MAX_S, avg: null, leq: INC_S, count: 6 },
      "LCeq 1": { max: 101.86, avg: null, leq: INC_R, count: 6 },
    });
    assert.equal(item.maxSpl, MAX_S);
    assert.equal(item.leqSpl, INC_S);
    assert.equal(item.sampleCount, 6);
  });

  it("a rebuild from the raw rows", async () => {
    const ctx = { serviceKey: "st1:p1:exact", serviceDate: "2026-07-26" };
    const dir = serviceDirPath(ctx.serviceKey, ctx.serviceDate);
    await fs.mkdir(dir, { recursive: true });
    const rows = S.map((v, i) => `2026-07-26T15:00:${String(i).padStart(2, "0")}.000Z,i1,Song,${v}`);
    await fs.writeFile(path.join(dir, "spl.csv"), ["at,itemId,item,SPL A Slow", ...rows].join("\n") + "\n", "utf8");
    const items = await rebuildSplItems(ctx.serviceKey, ctx.serviceDate);
    assert.deepEqual({ ...items![0].metrics }, { "SPL A Slow": { max: MAX_S, avg: null, leq: INC_S, count: 6 } });
  });

  // Rounded to two places on the way out, so this pins the buckets, their max
  // and the fold, not the fold's last bits.
  it("a bucketed series", () => {
    const rows = [...S, ...R].map((v, i) => ({ at: new Date(Date.UTC(2026, 6, 26, 15, 0, i)).toISOString(), "SPL A Slow": String(v) }));
    assert.deepEqual(bucketSeries(rows, "SPL A Slow", 6), [
      { t: Date.UTC(2026, 6, 26, 15, 0, 0), max: MAX_S, avg: round2(INC_S) },
      { t: Date.UTC(2026, 6, 26, 15, 0, 6), max: 101.86, avg: round2(INC_R) },
    ]);
  });
});
