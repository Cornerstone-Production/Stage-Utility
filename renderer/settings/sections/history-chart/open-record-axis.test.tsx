// open-record-axis.test.tsx — a record left open does not draw months of axis.
//
// A record with no `endedAt` that no recorder is writing (one a crash left open
// before the next boot closed it, or one an archive import brought in open) was
// drawn as live, so its time axis ran from the service to now. 109 days of it was
// about five thousand ticks and seconds to open on a Mac. Two fixes, tested apart
// because either alone hides the other:
//
//   - the time axis carries at most MAX_TIME_TICKS whatever its span, so a chart
//     that really is live across months still draws a bounded axis;
//   - a record is live only while its recorder's channel names it as the record it
//     is writing, so a stale one ends at its last sample.
//
// Driven through the real renderer/lib/api.ts with a fake EventSource, as
// history-chart-live.test.tsx is: the recorder's broadcast and its read are the
// evidence of what is live, and a props-only test would skip them.
//
// NOT TESTED HERE, because jsdom measures no text and loads no stylesheet: whether
// the date labels of a day-stepped axis fit and read well. That needs a browser.

import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { attendanceRecord, older, splItem, splRecord } from "@main/services/fixtures/history-records";
import { installDom } from "../../../test-dom.js";
import { FakeEventSource } from "../../../test-fixtures/fake-event-source.js";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";

const teardown = installDom();

(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

Object.defineProperty(Element.prototype, "getBoundingClientRect", {
  configurable: true,
  value: () => ({ left: 0, top: 0, right: 640, bottom: 217, width: 640, height: 217, x: 0, y: 0, toJSON() {} }),
});

const { act, render, cleanup } = await import("@testing-library/react");
const { settle } = await import("../../../test-dom.js");
const { __resetReplayCacheForTests } = await import("../../../lib/api.js");
const { __resetForTests: resetStageState } = await import("../../../main/use-stage-state.js");
const { isRecordLive, nextOpenKey } = await import("../../../main/use-record-live.js");
const { AttendanceDetail } = await import("../attendance-history-section.js");
const { SplDetailOnPage } = await import("../../../test-fixtures/spl-detail.js");
const { HistoryChart } = await import("./history-chart.js");
const { MAX_TIME_TICKS } = await import("./geometry.js");

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
// Whole minutes, so a sample sits on a tick and the edges below are exact.
const T0 = Math.floor((Date.now() - 109 * DAY) / MIN) * MIN;
const KEY = "gathering:plan-9:time-1";
const SAMPLES = 60;
const LAST_SAMPLE = T0 + (SAMPLES - 1) * MIN;

/** An attendance record opened 109 days ago, sampled for an hour, never closed. As an older
 *  install kept it, without openingItemId: the chart does not read it. */
function staleRecord(serviceKey = KEY) {
  return older(
    attendanceRecord({
      serviceKey,
      serviceTypeId: "gathering",
      serviceTypeName: "The Gathering",
      planId: "plan-9",
      planTitle: "Night of Worship",
      seriesTitle: null,
      serviceDate: new Date(T0).toISOString().slice(0, 10),
      serviceTimeId: "time-1",
      serviceTimeStartsAt: new Date(T0).toISOString(),
      startedAt: new Date(T0).toISOString(),
      serviceStartedAt: new Date(T0).toISOString(),
      endedAt: null,
      samples: Array.from({ length: SAMPLES }, (_, i) => ({
        t: new Date(T0 + i * MIN).toISOString(),
        attendance: 10 + i,
        occupancy: 100 + i,
      })),
      attendanceBaseline: 10,
      totalAttendance: 10 + SAMPLES - 1,
      peakAttendance: 10 + SAMPLES - 1,
      peakOccupancy: 100 + SAMPLES - 1,
      minOccupancy: 100,
      lastAttendance: 10 + SAMPLES - 1,
      lastOccupancy: 100 + SAMPLES - 1,
    }),
  );
}

function reducedMotion(on: boolean) {
  (window as unknown as { matchMedia: unknown }).matchMedia = (query: string) => ({
    matches: on && query.includes("prefers-reduced-motion"),
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    onchange: null,
    dispatchEvent: () => false,
  });
}

let container: HTMLElement;
const ticks = (): number[] => [...container.querySelectorAll("[data-axis-tick]")].map((g) => Number(g.getAttribute("data-axis-tick")));
const liveEdge = (): number => container.querySelectorAll("[data-live-edge]").length;

/** The recorder's channel, as the server's hello burst and each tick send it. */
async function recorderSays(payload: unknown) {
  await act(async () => {
    FakeEventSource.last?.push("attendance:history", payload);
    await Promise.resolve();
  });
}

beforeEach(() => {
  localStorage.clear();
  __resetReplayCacheForTests();
  resetStageState();
  // Geometry, not motion: the x-domain tween would leave a frame chain running.
  reducedMotion(true);
});
afterEach(cleanup);
after(() => {
  cleanup();
  teardown();
});

describe("a chart that really is live across 109 days", () => {
  test(`carries at most ${MAX_TIME_TICKS} ticks, and still runs to now`, async () => {
    const points = Array.from({ length: SAMPLES }, (_, i) => ({ t: T0 + i * MIN, v: 100 + i }));
    const now = T0 + 109 * DAY;
    await act(async () => {
      container = render(
        <HistoryChart
          series={[{ id: "occupancy", label: "Attendance", color: "var(--green-9)", role: "primary" as const, fill: true, points }]}
          items={[]}
          window={{ startedAt: new Date(T0).toISOString(), endedAt: null }}
          yScale={{ kind: "count" as const }}
          figures={[]}
          live
          ariaLabel="live"
          nowMs={now}
        />,
      ).container;
    });
    const t = ticks();
    assert.ok(t.length > 0 && t.length <= MAX_TIME_TICKS, `${t.length} ticks`);
    assert.ok(Math.max(...t) > now - 7 * DAY, `the axis stops at ${new Date(Math.max(...t)).toISOString()}, not near now`);
  });
});

/** The recorder's read of its current record, answered when the test says. The hook keeps
 *  the channel's word over the read's, so a read that lands after the push is the case
 *  that fails when the channel is ignored; answered at once, it would carry the test alone. */
function heldRead() {
  let answer: (body: unknown) => void = () => {};
  const promise = new Promise<unknown>((resolve) => (answer = resolve));
  return { promise, answer };
}

describe("a record left open that no recorder is writing", () => {
  test("ends its axis at its last sample when the recorder is writing another record", async (context) => {
    // The recorder's own read and its channel say the same: another record is open.
    const other = { ...staleRecord("gathering:plan-10:time-1"), startedAt: new Date().toISOString() };
    const read = heldRead();
    fakeNetwork({ "GET /api/attendance/history/current": () => read.promise }, context);
    await act(async () => {
      container = render(<AttendanceDetail detail={staleRecord()} timeline={null} />).container;
    });
    await recorderSays(other);
    const t = ticks();
    assert.ok(t.length > 0, "no axis");
    assert.ok(Math.max(...t) <= LAST_SAMPLE, `a tick at ${new Date(Math.max(...t)).toISOString()}, after the last sample`);
    assert.equal(liveEdge(), 0, "drawn as live");
    read.answer(other);
    await settle();
  });

  // The case of every weekday: the recorder holds the record it last closed, and
  // the hello burst sends that. A closed record on the channel is also what a
  // History edit sends, so only the recorder's own read can say nothing is open.
  test("ends its axis at its last sample when the recorder last closed another record", async (context) => {
    const lastClosed = { ...staleRecord("gathering:plan-10:time-1"), endedAt: new Date().toISOString() };
    fakeNetwork({ "GET /api/attendance/history/current": lastClosed }, context);
    await act(async () => {
      container = render(<AttendanceDetail detail={staleRecord()} timeline={null} />).container;
    });
    await recorderSays(lastClosed);
    await settle();
    assert.ok(Math.max(...ticks()) <= LAST_SAMPLE, `a tick at ${new Date(Math.max(...ticks())).toISOString()}, after the last sample`);
    assert.equal(liveEdge(), 0, "drawn as live");
  });

  test("ends its axis at its last sample when the recorder is writing nothing", async (context) => {
    const read = heldRead();
    fakeNetwork({ "GET /api/attendance/history/current": () => read.promise }, context);
    await act(async () => {
      container = render(<AttendanceDetail detail={staleRecord()} timeline={null} />).container;
    });
    await recorderSays(null);
    assert.ok(Math.max(...ticks()) <= LAST_SAMPLE);
    assert.equal(liveEdge(), 0);
    read.answer(null);
    await settle();
  });

  test("still runs to now while the recorder names it as the record it is writing", async (context) => {
    const read = heldRead();
    fakeNetwork({ "GET /api/attendance/history/current": () => read.promise }, context);
    await act(async () => {
      container = render(<AttendanceDetail detail={staleRecord()} timeline={null} />).container;
    });
    await recorderSays(staleRecord());
    const t = ticks();
    assert.ok(t.length <= MAX_TIME_TICKS, `${t.length} ticks`);
    assert.ok(Math.max(...t) > Date.now() - 7 * DAY, "a live record's axis stopped short of now");
    assert.equal(liveEdge(), 1);
    read.answer(staleRecord());
    await settle();
  });
});

/** A sound record opened 109 days ago with one item, an hour long, never closed. The builder's
 *  serviceTypeName, openingItemId and itemType are left in: no History detail page reads one. */
function staleSpl(serviceKey = KEY) {
  return splRecord({
    serviceKey,
    serviceTypeId: "gathering",
    planId: "plan-9",
    planTitle: "Night of Worship",
    seriesTitle: null,
    serviceDate: new Date(T0).toISOString().slice(0, 10),
    serviceTimeId: "time-1",
    serviceTimeStartsAt: new Date(T0).toISOString(),
    meterId: "m1",
    metricKey: "LAeq",
    startedAt: new Date(T0).toISOString(),
    endedAt: null,
    items: [
      splItem({
        itemId: "b",
        title: "Message",
        sequence: 0,
        metrics: { LAeq: { max: 94, avg: null, leq: 88, count: 500 } },
        maxSpl: 94,
        leqSpl: 88,
        sampleCount: 500,
        startedAt: new Date(T0).toISOString(),
        endedAt: new Date(LAST_SAMPLE).toISOString(),
      }),
    ],
  });
}

describe("a sound record left open that no recorder is writing", () => {
  test("ends its axis at its last item when the recorder last closed another record", async (context) => {
    // No raw samples for this service, so the chart uses the per-item step.
    const lastClosedSpl = { ...staleSpl("gathering:plan-10:time-1"), endedAt: new Date().toISOString() };
    fakeNetwork({
      "GET /api/spl/history/current": lastClosedSpl,
      "GET /api/spl/history/:key/series?bucketSec&metric": () => reply(404, { error: "no raw SPL rows for this service" }),
    }, context);
    await act(async () => {
      container = render(<SplDetailOnPage detail={staleSpl()} timeline={null} />).container;
    });
    // The recorder's last record, closed: the hello burst all week.
    await act(async () => {
      FakeEventSource.last?.push("spl:history", lastClosedSpl);
      await Promise.resolve();
    });
    await settle();
    const t = ticks();
    assert.ok(t.length > 0, "no axis");
    assert.ok(Math.max(...t) <= LAST_SAMPLE, `a tick at ${new Date(Math.max(...t)).toISOString()}, after the last item`);
    assert.equal(liveEdge(), 0, "drawn as live");
  });
});

describe("nextOpenKey and isRecordLive", () => {
  const open = (serviceKey: string) => ({ serviceKey, endedAt: null });
  const closed = (serviceKey: string) => ({ serviceKey, endedAt: "2026-09-01T16:00:00.000Z" });

  test("an open record pushed is the one being written", () => {
    assert.equal(nextOpenKey(undefined, open("a")), "a");
    assert.equal(nextOpenKey("b", open("a")), "a");
  });

  test("that record closing ends it; an edited past record closing does not", () => {
    assert.equal(nextOpenKey("a", closed("a")), null);
    assert.equal(nextOpenKey("a", closed("b")), "a");
    assert.equal(nextOpenKey(undefined, closed("b")), undefined);
  });

  test("a push of nothing means nothing is being written", () => {
    assert.equal(nextOpenKey("a", null), null);
  });

  test("an open record is live until the channel has said, then only when named", () => {
    assert.equal(isRecordLive(open("a"), undefined), true);
    assert.equal(isRecordLive(open("a"), "a"), true);
    assert.equal(isRecordLive(open("a"), "b"), false);
    assert.equal(isRecordLive(open("a"), null), false);
    assert.equal(isRecordLive(closed("a"), "a"), false);
  });
});
