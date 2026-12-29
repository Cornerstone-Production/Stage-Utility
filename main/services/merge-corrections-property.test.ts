// What a merge may write, over generated pairs of recordings, through both
// merges: an archive import's (mergeTimelineRecord) and History's
// (mergeServiceRecords, on real stores).
//
// The rule, judged on the merged record itself: every correction on it is one
// the edit route (setItemTimes) would take on it (its run is there, it leaves
// the run a span, inside the record's window), checked with the route's own
// functions; and every correction either record held that is not on it is in
// what the merge reported. A carried correction comes from a source run at
// the same moment (a run left open ends where its record ends).
//
// Everything else is held to a reference: the same merge with every correction
// the source made of a run both recorded taken out first, which must leave the
// runs and every other field as they are.
//
// The pairs include runs left open, records open (History merges one that is
// not live) and closed, and windows that differ.
//
// Seeded, so a failure names a pair that fails again.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";

import type { ServiceItemTimeEdit, ServiceTimeline, ServiceTimelineItem } from "../types/stage.js";
import { recordConsole } from "./fixtures/console-record.js";
import { timelineRecord, older } from "./fixtures/history-records.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-merge-corrections-property-", { home: true });

const { serviceTimelineStore } = await import("./service-timeline-store.js");
const { mergeServiceRecords, rebuildServiceRecords } = await import("./history-edit.js");
const { buildArchive, importArchive } = await import("./archive/archive-bundle.js");
const { serviceDirPath } = await import("./archive/archive-paths.js");
const fs = await import("node:fs/promises");
const path = await import("node:path");
const { correctionFits, correctionInWindow, mergeItemRuns, mergeTimelineRecord } = await import("./archive/merge-records.js");

const T = Date.parse("2026-10-04T14:00:00.000Z");
const iso = (sec: number) => new Date(T + sec * 1000).toISOString();

interface Shape {
  /** Records still open (no end): an import meets them, and History merges one that is not live. */
  openRecords: boolean;
  /** One in this many pairs is the same service seen by two machines; the rest
   *  are unrelated recordings or a tail that starts later. */
  sameServiceOneIn: number;
}

function generator(seed: number, shape: Shape) {
  const rnd = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return Math.floor((seed / 0x80000000) * n); // the high bits: an LCG's low bits cycle
  };
  const sec = (stamp: string) => Date.parse(stamp) / 1000 - T / 1000;
  const side = (key: string, from: number, like?: ServiceTimelineItem[]): ServiceTimeline => {
    let t = from;
    const items: ServiceTimelineItem[] = like
      // The same service seen by another machine: the same runs, a few seconds
      // apart, its own run now and then going on past the other's end.
      ? like.map((r) => ({ ...r, startedAt: iso(sec(r.startedAt) + rnd(5)), endedAt: r.endedAt == null ? null : iso(sec(r.endedAt) + rnd(2) * rnd(60)) }))
      : Array.from({ length: rnd(6) }, (_, i) => {
          const a = t + rnd(20);
          const b = a + 30 + rnd(300);
          t = b;
          return { itemId: "abc"[rnd(3)]!, title: "x", sequence: i, plannedLengthSec: 300, startedAt: iso(a), endedAt: iso(b), actualDurationSec: b - a };
        });
    // A run left open: the item was still live when this record stopped.
    const last = items[items.length - 1];
    if (last && !like && rnd(4) === 0) Object.assign(last, { endedAt: null, actualDurationSec: null });
    // Windows differ: a record that began a little earlier, and one that ends
    // at its last run, a while after it, or (rarely) still open.
    const lastEnd = Math.max(from + 60, ...items.map((i) => sec(i.endedAt ?? i.startedAt)));
    const startedAt = iso(from - (rnd(3) === 0 ? rnd(600) : 0));
    const endedAt = shape.openRecords && rnd(6) === 0 ? null : iso(lastEnd + (rnd(2) ? 0 : rnd(900)));
    const itemTimeEdits: ServiceItemTimeEdit[] = Array.from({ length: rnd(4) }, () => {
      // Mostly a run of its own; now and then one that names no run.
      const run = items.length && rnd(5) ? items[rnd(items.length)]! : null;
      const e: ServiceItemTimeEdit = { itemId: run?.itemId ?? "z", sequence: run?.sequence ?? 7, editedAt: iso(9000 + rnd(50)) };
      const s = sec(run?.startedAt ?? iso(from));
      const end = sec(run?.endedAt ?? endedAt ?? iso(s + 100));
      const which = rnd(3);
      // A start-only correction now and then close to its run's own end (on a
      // shorter run of the item elsewhere it leaves no span), or before its
      // record began; an end now and then past where its record ends.
      if (which !== 1) e.startedAt = iso(which === 0 && rnd(3) === 0 ? end - 1 - rnd(20) : rnd(4) === 0 ? sec(startedAt) + 1 + rnd(30) : s + rnd(3) * 10);
      if (which !== 0) e.endedAt = iso(rnd(4) === 0 ? end + 1 + rnd(120) : end - rnd(3) * 10);
      return e;
    });
    // As an older install kept it: no opening item or pacing reset yet.
    return older(timelineRecord({
      serviceKey: key, serviceTypeId: "st1", serviceTypeName: null, planId: "p1", planTitle: "S", seriesTitle: null,
      serviceDate: "2026-10-04", serviceTimeId: key, serviceTimeStartsAt: iso(0), startedAt, endedAt,
      items, ...(itemTimeEdits.length ? { itemTimeEdits } : {}),
    }));
  };
  return (): { target: ServiceTimeline; source: ServiceTimeline } => {
    const target = side("prop-tgt", 0);
    const same = rnd(shape.sameServiceOneIn) === 0;
    // Otherwise half the time from the start, half a tail that starts later.
    const source = side("prop-src", same || rnd(2) ? 0 : 400, same ? target.items : undefined);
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

/** Where a run ended: its own end, or for one left open, its record's end; never for a record still open. */
const endOf = (run: ServiceTimelineItem, rec: ServiceTimeline) =>
  Date.parse(run.endedAt ?? rec.endedAt ?? "") || Number.POSITIVE_INFINITY;
const overlaps = (a: ServiceTimelineItem, aRec: ServiceTimeline, b: ServiceTimelineItem, bRec: ServiceTimeline) =>
  Date.parse(a.startedAt) < endOf(b, bRec) && Date.parse(b.startedAt) < endOf(a, aRec);

/** Two stamps that are the same instant, or both absent. */
const sameInstant = (a: string | undefined, b: string | undefined) => a === b || (a != null && b != null && Date.parse(a) === Date.parse(b));

/** The checks above, for one pair's merged record against its reference. */
function judge(
  n: number,
  target: ServiceTimeline,
  source: ServiceTimeline,
  got: ServiceTimeline,
  ref: ServiceTimeline,
  reported: (side: "target" | "source", e: ServiceItemTimeEdit) => boolean,
): "same" | "carried" {
  const pair = `pair ${n}: ${JSON.stringify({ target, source })}`;
  const strip = (r: ServiceTimeline) => ({ ...r, itemTimeEdits: undefined });
  assert.deepEqual(strip(got), strip(ref), `${pair}: only corrections may differ`);
  const gotEdits = got.itemTimeEdits ?? [];

  // Every correction on the merged record is one the edit route takes on it.
  for (const e of gotEdits) {
    const run = got.items.find((i) => i.itemId === e.itemId && i.sequence === e.sequence);
    assert.ok(run, `${pair}: a correction names no run in the merged record`);
    assert.ok(correctionFits(run, e), `${pair}: a correction leaves no span`);
    assert.ok(correctionInWindow(got, run, e), `${pair}: a correction lies outside the merged record's window`);
  }

  // Every correction either side held is on it, or reported.
  for (const [side, rec] of [["target", target], ["source", source]] as const) {
    const last = new Set(lastByRun(rec).values());
    for (const e of rec.itemTimeEdits ?? []) {
      const hasRun = rec.items.some((i) => i.itemId === e.itemId && i.sequence === e.sequence);
      if (hasRun && !last.has(e)) continue; // superseded by a later one for its run
      const same = (g: ServiceItemTimeEdit) => g.itemId === e.itemId && sameInstant(g.startedAt, e.startedAt) && sameInstant(g.endedAt, e.endedAt);
      const on = gotEdits.some(same);
      // The source's copy of the target's own correction goes as one with it: reported once, as the target's.
      const asTargets = side === "source" && (target.itemTimeEdits ?? []).some((t) => same(t) && reported("target", t));
      assert.ok(on || reported(side, e) || asTargets, `${pair}: the ${side}'s ${e.itemId}#${e.sequence} is neither on the merged record nor reported`);
    }
  }

  // A correction the reference does not hold came across from a source run at the same moment.
  const refEdits = ref.itemTimeEdits ?? [];
  const extra = gotEdits.filter((g) => !refEdits.some((e) => isDeepStrictEqual(g, e)));
  for (const e of extra) {
    const onto = got.items[e.sequence]!;
    const raw = target.items.find((i) => i.startedAt === onto.startedAt && i.itemId === onto.itemId);
    assert.ok(raw, `${pair}: carried onto a run the target did not record`);
    assert.ok(!refEdits.some((r) => r.sequence === e.sequence), `${pair}: carried onto a run that has its own`);
    const from = source.items.find((i) => i.itemId === e.itemId && overlaps(i, source, raw, target) && (source.itemTimeEdits ?? []).some((s) => s.sequence === i.sequence && s.editedAt === e.editedAt));
    assert.ok(from, `${pair}: carried from no source run at the same moment`);
  }
  if (!oneSided(target, source)) assert.deepEqual(extra, [], `${pair}: nothing one-sided, yet the record differs`);
  return extra.length ? "carried" : "same";
}

describe("a merge writes only corrections the edit route would take, and reports the rest (generated pairs)", () => {
  it("through an archive import's merge", () => {
    const next = generator(20261223, { openRecords: true, sameServiceOneIn: 3 });
    const seen = { same: 0, carried: 0 };
    for (let n = 0; n < 3000; n++) {
      const { target, source } = next();
      const result = mergeTimelineRecord(target as never, source as never);
      const got = result.record as unknown as ServiceTimeline;
      const ref = mergeTimelineRecord(target as never, withoutCarry(target, source) as never).record as unknown as ServiceTimeline;
      const dropped = [...result.droppedItemTimeEdits, ...result.ownItemTimeEditsDropped];
      seen[judge(n, target, source, got, ref, (_, e) => dropped.some((d) => isDeepStrictEqual(d, e)))] += 1;
    }
    assert.ok(seen.same > 1000 && seen.carried > 100, JSON.stringify(seen));
  });

  it("through History's merge, on real stores", async (t) => {
    recordConsole(t);
    const next = generator(2026, { openRecords: true, sameServiceOneIn: 2 });
    const seen = { same: 0, carried: 0 };
    const merge = async (target: ServiceTimeline, source: ServiceTimeline) => {
      await serviceTimelineStore.upsert(target);
      await serviceTimelineStore.upsert(source);
      const outcome = await mergeServiceRecords(source.serviceKey, target.serviceKey);
      const out = (await serviceTimelineStore.get(target.serviceKey))!;
      await serviceTimelineStore.delete(target.serviceKey);
      return { out, outcome };
    };
    for (let n = 0; n < 40; n++) {
      const { target, source } = next();
      const { out: got, outcome } = await merge(structuredClone(target), structuredClone(source));
      const { out: ref } = await merge(structuredClone(target), withoutCarry(target, source));
      const labels = (list: { runs: string[] }[]) => new Set(list.flatMap((d) => d.runs));
      const fromSource = labels(outcome.itemTimeEditsDropped);
      const own = labels(outcome.ownItemTimeEditsDropped);
      const said = (side: "target" | "source", e: ServiceItemTimeEdit) => (side === "source" ? fromSource : own).has(`${e.itemId}#${e.sequence}`);
      seen[judge(n, target, source, got, ref, said)] += 1;
    }
    assert.ok(seen.same > 10 && seen.carried >= 3, JSON.stringify(seen));
  });
});

/** Every correction on the stored record is one the edit route takes on it. */
async function storedAllTaken(key: string, what: string): Promise<number> {
  const rec = await serviceTimelineStore.get(key);
  for (const e of rec?.itemTimeEdits ?? []) {
    assert.ok(e !== null && typeof e === "object", `${what}: a stored correction is not one: ${JSON.stringify({ rec })}`);
    const run = rec!.items.find((i) => i !== null && typeof i === "object" && i.itemId === e.itemId && i.sequence === e.sequence);
    assert.ok(run, `${what}: a stored correction names no run: ${JSON.stringify({ rec })}`);
    assert.ok(correctionFits(run, e), `${what}: a stored correction leaves no span: ${JSON.stringify({ rec })}`);
    assert.ok(correctionInWindow(rec!, run, e), `${what}: a stored correction lies outside the record's window: ${JSON.stringify({ rec })}`);
  }
  return rec?.itemTimeEdits?.length ?? 0;
}

/** Now and then, a value that is not an item or not a correction, where an
 *  import stores a record as it came (flagged): null, a string, a number. */
function salted<T extends ServiceTimeline>(rec: T, rnd: (k: number) => number): T {
  if (rnd(3) !== 0) return rec;
  const junk = () => [null, "x", 7][rnd(3)];
  const at = (list: unknown[]) => list.splice(rnd(list.length + 1), 0, junk());
  const out = structuredClone(rec) as unknown as { items: unknown[]; itemTimeEdits?: unknown[] };
  if (rnd(2)) at(out.items);
  out.itemTimeEdits = [...(out.itemTimeEdits ?? [])];
  at(out.itemTimeEdits);
  return out as unknown as T;
}

/** The record with a value that is not an item somewhere among its runs. */
function withJunkItem<T extends ServiceTimeline>(rec: T, rnd: (k: number) => number): T {
  const out = structuredClone(rec) as unknown as { items: unknown[] };
  out.items.splice(rnd(out.items.length + 1), 0, [null, "x", 7][rnd(3)]);
  return out as unknown as T;
}

/** Keep a record as the server holds one it loaded: its file has what is not an item, its readers do not. */
const keep = (rec: ServiceTimeline) => serviceTimelineStore.upsert(serviceTimelineStore.asRead(rec));

// The other two writers, on the record each actually stores: an import in every
// mode (a service this machine lacks, a merge, a replace; records open or
// closed; some holding a value that is not an item or a correction, as an
// import stores it), and Rebuild from raw over raw rows stamped a few seconds after the
// recorded starts, as the sound-level recorder stamps them.
describe("every writer stores only corrections the edit route would take (generated records)", () => {
  it("an archive import, in every mode", async (t) => {
    recordConsole(t);
    const next = generator(77, { openRecords: true, sameServiceOneIn: 2 });
    let salt = 13;
    const rnd = (k: number) => {
      salt = (salt * 1103515245 + 12345) & 0x7fffffff;
      return Math.floor((salt / 0x80000000) * k);
    };
    const modes = ["new", "merge", "replace"] as const;
    let stored = 0;
    for (let n = 0; n < 18; n++) {
      const pair = next();
      const mode = modes[n % 3]!;
      const target = salted(pair.target, rnd);
      // A merge over a service here pairs the archive's runs with this machine's:
      // every such pair's archive record holds a value that is not an item.
      const source = mode === "merge" ? withJunkItem(pair.source, rnd) : salted(pair.source, rnd);
      const key = target.serviceKey;
      for (const r of await serviceTimelineStore.list()) await serviceTimelineStore.delete(r.serviceKey);
      await keep({ ...source, serviceKey: key, serviceTimeId: key });
      const zip = await buildArchive();
      await serviceTimelineStore.delete(key);
      if (mode !== "new") await keep(target);
      await importArchive(zip, { mode: mode === "replace" ? "replace" : "merge" });
      stored += await storedAllTaken(key, `pair ${n} (${mode})`);
    }
    assert.ok(stored > 0, "some corrections were stored, so the check had something to judge");
  });

  it("Rebuild from raw", async (t) => {
    recordConsole(t);
    const next = generator(91, { openRecords: false, sameServiceOneIn: 2 });
    let seed = 5;
    const rnd = (k: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return Math.floor((seed / 0x80000000) * k);
    };
    let stored = 0;
    for (let n = 0; n < 12; n++) {
      const { target } = next();
      if (target.items.length === 0) continue;
      const key = `${target.serviceKey}-rb${n}`;
      const dir = serviceDirPath(key, target.serviceDate);
      await fs.mkdir(dir, { recursive: true });
      const rows = target.items.map((i) => `${new Date(Date.parse(i.startedAt) + rnd(8) * 1000).toISOString()},pco,item,${i.itemId},${i.itemId},300,false`);
      await fs.writeFile(path.join(dir, "events.csv"), ["at,source,kind,detail,itemId,plannedLengthSec,preService", ...rows, ""].join("\n"), "utf8");
      // Corrections an operator could type on the stored record: some ending a
      // few seconds after go-live (a false start), some later in the run.
      const itemTimeEdits = target.items
        .filter((i) => i.endedAt != null && rnd(2) === 0)
        .map((i) => ({ itemId: i.itemId, sequence: i.sequence, endedAt: new Date(Date.parse(i.startedAt) + (rnd(2) ? 1 + rnd(5) : 20) * 1000).toISOString(), editedAt: iso(9000) }));
      await keep(salted({ ...target, serviceKey: key, serviceTimeId: key, ...(itemTimeEdits.length ? { itemTimeEdits } : { itemTimeEdits: undefined }) }, rnd));
      await rebuildServiceRecords(key);
      stored += await storedAllTaken(key, `rebuild ${n}`);
    }
    assert.ok(stored > 0, "some corrections were stored, so the check had something to judge");
  });
});
