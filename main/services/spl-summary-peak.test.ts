// The SPL summary carries a PEAK as well as an energy average.
//
// It exists so a caller asking "how loud did this service get" does not pull
// the whole per-item record: the Trends chart's sound measure plots one point
// per recording across up to 52 weeks, which would otherwise be hundreds of
// files read to answer one number each. The summary was already loaded by every
// page that needs it.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import type { ServiceSplHistory } from "../types/history.js";

tempDataDir("stage-spl-summary-", { home: true });

const { splHistoryStore } = await import("./spl-history-store.js");

/** One recording of two items. Each item's metrics are given verbatim. */
function record(serviceKey: string, items: Record<string, unknown>[]): ServiceSplHistory {
  return {
    serviceKey,
    serviceTypeId: "weekend",
    serviceTypeName: "Weekend",
    planId: "p",
    planTitle: "Sunday",
    seriesTitle: null,
    serviceDate: "2026-09-06",
    serviceTimeId: serviceKey,
    serviceTimeStartsAt: "2026-09-06T14:00:00.000Z",
    meterId: "m",
    metricKey: null,
    startedAt: "2026-09-06T14:00:00.000Z",
    endedAt: "2026-09-06T15:20:00.000Z",
    items: items.map((metrics, i) => ({
      itemId: `i${i}`,
      title: `Item ${i}`,
      sequence: i,
      metrics,
      maxSpl: null,
      sampleCount: 100,
      startedAt: "2026-09-06T14:00:00.000Z",
      endedAt: "2026-09-06T14:20:00.000Z",
    })),
  } as unknown as ServiceSplHistory;
}

const summaryFor = async (key: string) =>
  (await splHistoryStore.summary()).find((s) => s.serviceKey === key)!;

describe("the peak in a summary", () => {
  it("is the loudest reading across the items, not an energy combination", async () => {
    // A peak does not average. The quiet welcome and the loud worship set
    // combine to an Leq between them, and to the LOUDER of the two peaks.
    await splHistoryStore.upsert(record("a", [
      { "LAeq 10": { max: 96.4, avg: 90, leq: 91.2, count: 400 } },
      { "LAeq 10": { max: 101.8, avg: 94, leq: 95.6, count: 900 } },
    ]));
    const m = (await summaryFor("a")).metrics["LAeq 10"];
    assert.equal(m.max, 101.8);
    assert.ok(m.leq != null && m.leq > 91.2 && m.leq < 101.8, `the Leq is still an energy average: ${m.leq}`);
  });

  it("keeps a metric that has a peak and no Leq", async () => {
    // A legacy capture has maxima and no Leq at all. Dropping the metric on a
    // missing Leq threw away peaks that were really there, and the Trends
    // chart's sound measure reads the peak.
    await splHistoryStore.upsert(record("b", [
      { "SPL A Fast": { max: 108.2, avg: null, leq: null, count: 300 } },
    ]));
    const metrics = (await summaryFor("b")).metrics;
    assert.ok("SPL A Fast" in metrics, `the metric was dropped: ${Object.keys(metrics).join(", ")}`);
    assert.equal(metrics["SPL A Fast"].max, 108.2);
    assert.equal(metrics["SPL A Fast"].leq, null);
  });

  it("leaves out a metric with neither", async () => {
    await splHistoryStore.upsert(record("c", [
      { "Ghost": { max: null, avg: 70, leq: null, count: 0 } },
    ]));
    assert.deepEqual(Object.keys((await summaryFor("c")).metrics), []);
  });

  it("is null for a metric whose items recorded no peak", async () => {
    await splHistoryStore.upsert(record("d", [
      { "LCeq 1": { max: null, avg: null, leq: 88.1, count: 200 } },
    ]));
    const m = (await summaryFor("d")).metrics["LCeq 1"];
    assert.equal(m.max, null, "a peak nobody measured must not read as a number");
    assert.equal(m.leq, 88.1);
  });
});

describe("a legacy record", () => {
  it("still reports a metric, from the record's own key and the item's own fields", async () => {
    // Made before per-metric stats existed: every item's `metrics` is empty and
    // the metric name is on the RECORD, with the numbers on the item. Listing
    // keys from `metrics` alone gave these `metrics: {}` — so a day-list row
    // showed the level (it reads the full record, which has this fallback)
    // while Trends to Sound left the same service out entirely.
    const legacy = {
      ...record("legacy", []),
      metricKey: "SPL A Fast",
      items: [
        { itemId: "a", title: "Welcome", sequence: 0, metrics: {}, maxSpl: 97.2, leqSpl: 90.5, sampleCount: 400, startedAt: "2026-09-06T14:00:00.000Z", endedAt: "2026-09-06T14:20:00.000Z" },
        { itemId: "b", title: "Worship", sequence: 1, metrics: {}, maxSpl: 103.6, leqSpl: 95.1, sampleCount: 900, startedAt: "2026-09-06T14:20:00.000Z", endedAt: "2026-09-06T14:50:00.000Z" },
      ],
    } as unknown as ServiceSplHistory;
    await splHistoryStore.upsert(legacy);
    const metrics = (await summaryFor("legacy")).metrics;
    const m = metrics["SPL A Fast"];
    assert.ok(m, `the legacy metric is missing: ${Object.keys(metrics).join(", ") || "(none)"}`);
    assert.equal(m.max, 103.6, "the loudest of the two items");
    assert.ok(m.leq != null && m.leq > 90.5 && m.leq < 95.1, `the Leq is not an energy average: ${m.leq}`);
    assert.equal(m.count, 1300);
  });

  it("does not hand another metric's numbers to a key the record does not own", async () => {
    // The fallback is for the record's OWN legacy metric name only. An item with
    // a real per-metric stat must keep it.
    const mixed = {
      ...record("mixed", []),
      metricKey: "SPL A Fast",
      items: [
        { itemId: "a", title: "A", sequence: 0, metrics: { "LAeq 10": { max: 88, avg: 80, leq: 81, count: 100 } }, maxSpl: 999, leqSpl: 999, sampleCount: 100, startedAt: "2026-09-06T14:00:00.000Z", endedAt: "2026-09-06T14:10:00.000Z" },
      ],
    } as unknown as ServiceSplHistory;
    await splHistoryStore.upsert(mixed);
    const metrics = (await summaryFor("mixed")).metrics;
    assert.equal(metrics["LAeq 10"].max, 88, "the real per-metric stat must win for its own key");
    // "SPL A Fast" is the record's own key, so it is offered from the item's
    // legacy fields — which is exactly what a legacy reader showed.
    assert.equal(metrics["SPL A Fast"].max, 999);
  });
});

describe("a summary keyed by stored metric names", () => {
  it("has no prototype, and a metric named __proto__ neither sets one nor lands in it", async () => {
    // As a stored record reads back: JSON.parse makes "__proto__" an own key.
    const metrics = JSON.parse('{"__proto__": {"max": 96, "avg": null, "leq": 90, "count": 5}, "toString": {"max": 94, "avg": null, "leq": 88, "count": 5}}');
    await splHistoryStore.upsert(record("proto-summary", [metrics]));
    const row = (await splHistoryStore.summary()).find((r) => r.serviceKey === "proto-summary")!;
    assert.equal(Object.getPrototypeOf(row.metrics), null);
    assert.equal(Object.hasOwn(row.metrics, "__proto__"), false);
    assert.equal(row.metrics["toString"]?.max, 94);
  });
});
