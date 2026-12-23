// What carrying a one-sided correction may change in a merge, and what it may
// not, over generated pairs of recordings, through both merges: an archive
// import's (mergeTimelineRecord) and History's (mergeServiceRecords, on real
// stores).
//
// The reference is the same merge with every correction the source made of a
// run both recorded taken out first. Then there is nothing to carry across, and
// the merge does what it always did: keep the target's runs and corrections,
// and take a source run the target never had with its correction. Against it:
//
//   - with no one-sided correction (each source correction of a run both
//     recorded meets a target correction of that run), the merged records are
//     deep-equal;
//   - otherwise the only difference is corrections carried onto a target run
//     that had none, from a source run that overlaps it in time, and that leave
//     the run a span.
//
// Seeded, so a failure names a pair that fails again.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";

import type { ServiceItemTimeEdit, ServiceTimeline, ServiceTimelineItem } from "../types/stage.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-merge-corrections-property-", { home: true });

const { serviceTimelineStore } = await import("./service-timeline-store.js");
const { mergeServiceRecords } = await import("./history-edit.js");
const { correctionFits, mergeItemRuns, mergeTimelineRecord } = await import("./archive/merge-records.js");

const T = Date.parse("2026-10-04T14:00:00.000Z");
const iso = (sec: number) => new Date(T + sec * 1000).toISOString();

function generator(seed: number) {
  const rnd = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return Math.floor((seed / 0x80000000) * n); // the high bits: an LCG's low bits cycle
  };
  const side = (key: string, from: number, like?: ServiceTimelineItem[]): ServiceTimeline => {
    let t = from;
    const items: ServiceTimelineItem[] = like
      // The same service seen by another machine: the same runs, a few seconds apart.
      // Its own record may have run on past the other's end.
      ? like.map((r) => ({ ...r, startedAt: iso(Date.parse(r.startedAt) / 1000 - T / 1000 + rnd(5)), endedAt: iso(Date.parse(r.endedAt!) / 1000 - T / 1000 + rnd(2) * rnd(60)) }))
      : Array.from({ length: rnd(6) }, (_, i) => {
          const a = t + rnd(20);
          const b = a + 30 + rnd(300);
          t = b;
          return { itemId: "abc"[rnd(3)]!, title: "x", sequence: i, plannedLengthSec: 300, startedAt: iso(a), endedAt: iso(b), actualDurationSec: b - a };
        });
    const itemTimeEdits: ServiceItemTimeEdit[] = Array.from({ length: rnd(4) }, () => {
      // Mostly a run of its own; now and then one that names no run.
      const run = items.length && rnd(5) ? items[rnd(items.length)]! : null;
      const e: ServiceItemTimeEdit = { itemId: run?.itemId ?? "z", sequence: run?.sequence ?? 7, editedAt: iso(9000 + rnd(50)) };
      const s = Date.parse(run?.startedAt ?? iso(from)) / 1000 - T / 1000;
      const end = Date.parse(run?.endedAt ?? iso(from + 100)) / 1000 - T / 1000;
      const which = rnd(3);
      // A start-only correction now and then close to its run's own end: on a
      // shorter run of the same item elsewhere it would leave no span.
      if (which !== 1) e.startedAt = iso(which === 0 && rnd(3) === 0 ? end - 1 - rnd(20) : s + rnd(3) * 10);
      if (which !== 0) e.endedAt = iso(end - rnd(3) * 10);
      return e;
    });
    return {
      serviceKey: key, serviceTypeId: "st1", serviceTypeName: null, planId: "p1", planTitle: "S", seriesTitle: null,
      serviceDate: "2026-10-04", serviceTimeId: key, serviceTimeStartsAt: iso(0), startedAt: iso(from), endedAt: iso(from + 3000),
      items, ...(itemTimeEdits.length ? { itemTimeEdits } : {}),
    };
  };
  return (): { target: ServiceTimeline; source: ServiceTimeline } => {
    const target = side("prop-tgt", 0);
    // Half the time the same service from the start; half, a tail that starts later.
    const kind = rnd(3);
    const source = side("prop-src", kind === 2 ? 400 : 0, kind === 0 ? target.items : undefined);
    // Now and then the source corrects a run both recorded as the target did,
    // or differently: the cases that are not one-sided.
    const te = target.itemTimeEdits ?? [];
    if (te.length && rnd(2)) {
      const e = te[rnd(te.length)]!;
      const nth = target.items.filter((i) => i.itemId === e.itemId).findIndex((i) => i.sequence === e.sequence);
      const theirs = source.items.filter((i) => i.itemId === e.itemId)[nth];
      if (nth >= 0 && theirs) {
        const copy = { ...e, sequence: theirs.sequence, editedAt: iso(9900) };
        if (rnd(2)) copy.endedAt = iso(5000);
        source.itemTimeEdits = [...(source.itemTimeEdits ?? []), copy];
      }
    }
    return { target, source };
  };
}

/** The source's corrections of runs the union drops, taken out: the reference merge's input. */
function withoutCarry(target: ServiceTimeline, source: ServiceTimeline): ServiceTimeline {
  const t = structuredClone(target.items);
  const s = structuredClone(source.items);
  const kept = new Set(mergeItemRuns(t, s));
  const dropped = s.filter((i) => !kept.has(i)).map((i) => `${i.itemId}#${i.sequence}`);
  const edits = (source.itemTimeEdits ?? []).filter((e) => !dropped.includes(`${e.itemId}#${e.sequence}`));
  const out = structuredClone(source);
  if (edits.length) out.itemTimeEdits = edits;
  else delete out.itemTimeEdits;
  return out;
}

/** The last correction of each run a record has, keyed by the run. */
function lastByRun(rec: ServiceTimeline): Map<ServiceTimelineItem, ServiceItemTimeEdit> {
  const m = new Map<ServiceTimelineItem, ServiceItemTimeEdit>();
  for (const e of rec.itemTimeEdits ?? []) {
    const run = rec.items.find((i) => i.itemId === e.itemId && i.sequence === e.sequence);
    if (run) m.set(run, e);
  }
  return m;
}

/** Is any source correction of a run both recorded met by no target correction of that run? */
function oneSided(target: ServiceTimeline, source: ServiceTimeline): boolean {
  const tEdits = lastByRun(target);
  for (const run of lastByRun(source).keys()) {
    const nth = source.items.filter((i) => i.itemId === run.itemId).indexOf(run);
    const local = target.items.filter((i) => i.itemId === run.itemId)[nth];
    if (local && !tEdits.has(local)) return true;
  }
  return false;
}

const overlaps = (a: ServiceTimelineItem, b: ServiceTimelineItem) =>
  Date.parse(a.startedAt) < Date.parse(b.endedAt!) && Date.parse(b.startedAt) < Date.parse(a.endedAt!);

/** The checks above, for one pair's merged record against its reference. */
function judge(n: number, target: ServiceTimeline, source: ServiceTimeline, got: ServiceTimeline, ref: ServiceTimeline): "same" | "carried" {
  const pair = `pair ${n}: ${JSON.stringify({ target, source })}`;
  const strip = (r: ServiceTimeline) => ({ ...r, itemTimeEdits: undefined });
  assert.deepEqual(strip(got), strip(ref), `${pair}: only corrections may differ`);
  const gotEdits = got.itemTimeEdits ?? [];
  const refEdits = ref.itemTimeEdits ?? [];
  for (const e of refEdits) assert.ok(gotEdits.some((g) => isDeepStrictEqual(g, e)), `${pair}: a correction the reference keeps is gone`);
  const extra = gotEdits.filter((g) => !refEdits.some((e) => isDeepStrictEqual(g, e)));
  if (!oneSided(target, source)) {
    assert.deepEqual(extra, [], `${pair}: nothing one-sided, yet the record differs`);
    return "same";
  }
  for (const e of extra) {
    const onto = got.items[e.sequence]!;
    const raw = target.items.find((i) => i.startedAt === onto.startedAt && i.itemId === onto.itemId);
    assert.ok(raw, `${pair}: carried onto a run the target did not record`);
    assert.ok(!refEdits.some((r) => r.sequence === e.sequence), `${pair}: carried onto a run that has its own`);
    const from = source.items.find((i) => i.itemId === e.itemId && overlaps(i, raw) && (source.itemTimeEdits ?? []).some((s) => s.sequence === i.sequence && s.editedAt === e.editedAt));
    assert.ok(from, `${pair}: carried from no source run at the same moment`);
    assert.ok(correctionFits(raw, e), `${pair}: carried a correction that leaves no span`);
  }
  return extra.length ? "carried" : "same";
}

describe("carrying a one-sided correction changes nothing else (generated pairs)", () => {
  it("through an archive import's merge", () => {
    const next = generator(20261223);
    const seen = { same: 0, carried: 0 };
    for (let n = 0; n < 3000; n++) {
      const { target, source } = next();
      const got = mergeTimelineRecord(target as never, source as never).record as unknown as ServiceTimeline;
      const ref = mergeTimelineRecord(target as never, withoutCarry(target, source) as never).record as unknown as ServiceTimeline;
      seen[judge(n, target, source, got, ref)] += 1;
    }
    assert.ok(seen.same > 1000 && seen.carried > 100, JSON.stringify(seen));
  });

  it("through History's merge, on real stores", async (t) => {
    captureConsole(t, "log", "warn");
    const next = generator(2026);
    const seen = { same: 0, carried: 0 };
    const merge = async (target: ServiceTimeline, source: ServiceTimeline) => {
      await serviceTimelineStore.upsert(target);
      await serviceTimelineStore.upsert(source);
      await mergeServiceRecords(source.serviceKey, target.serviceKey);
      const out = (await serviceTimelineStore.get(target.serviceKey))!;
      await serviceTimelineStore.delete(target.serviceKey);
      return out;
    };
    for (let n = 0; n < 20; n++) {
      const { target, source } = next();
      const got = await merge(structuredClone(target), structuredClone(source));
      const ref = await merge(structuredClone(target), withoutCarry(target, source));
      seen[judge(n, target, source, got, ref)] += 1;
    }
    assert.ok(seen.same > 10 && seen.carried >= 3, JSON.stringify(seen));
  });
});
