// All services: each row's sound record is read once, and a live push is never
// overwritten by the older answer of a read it raced.
//
// The month's key list grows as the page's reads land: the timeline list's
// rows first, then the attendance list adds a service with no timeline of its
// own. The per-row fetch used to ask for the whole month each time the list
// changed, so every service on it was read twice on every visit — 41 requests
// for a 21-service month. It now asks only for keys it has not asked for, and
// asks again for one whose read failed.
//
// A service that has just started recording is the other case. Its key enters
// the month, its read goes out, and the recorder's push can arrive over the
// open stream before that read answers. The answer is the older record, and
// writing it over the push put the row back to "no sound recorded" until the
// next push.
//
// Driven through the real section with a stubbed fetch that can hold a read
// back, so the reads land in separate renders as they do over a real network,
// and a stream a test can push on.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { installDom, settle as sharedSettle } from "../../test-dom.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";

const teardown = installDom();

(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const DAY = "2026-09-13";
const iso = (hhmmss: string) => new Date(`${DAY}T${hhmmss}`).toISOString();

const base = (key: string, start: string) => ({
  serviceKey: key,
  serviceTypeId: "weekend",
  serviceTypeName: "Weekend",
  planId: "plan-1",
  planTitle: "Sunday",
  seriesTitle: null,
  serviceDate: DAY,
  serviceTimeId: key,
  serviceTimeStartsAt: iso(start),
  startedAt: iso(start),
});

const timeline = (key: string, start: string, end: string) =>
  ({ ...base(key, start), endedAt: iso(end), items: [] }) as unknown as ServiceTimeline;

const attendance = (key: string, start: string, end: string) =>
  ({
    ...base(key, start),
    serviceStartedAt: iso(start),
    endedAt: iso(end),
    attendanceBaseline: 0,
    totalAttendance: 300,
    peakAttendance: 300,
    peakOccupancy: 250,
    minOccupancy: 10,
    lastAttendance: 300,
    lastOccupancy: 250,
  }) as unknown as ServiceAttendanceSummary;

/** A sound record with a level, as the recorder pushes it. */
const soundRecord = (key: string, start: string) =>
  ({
    ...base(key, start),
    meterId: "meter-1",
    metricKey: "LAeq 10",
    endedAt: null,
    items: [
      {
        itemId: "a",
        title: "Worship",
        sequence: 0,
        metrics: { "LAeq 10": { max: 101.8, avg: 94, leq: 95.6, count: 900 } },
        maxSpl: 101.8,
        sampleCount: 900,
        startedAt: iso(start),
        endedAt: null,
      },
    ],
  }) as unknown as ServiceSplHistory;

const NINE = "weekend:plan-1:0900";
const ELEVEN = "weekend:plan-1:1100";
/** Counted, with no timeline: its row arrives with the attendance list. */
const FIVE = "weekend:plan-1:1700";

/** What the stubbed server answers, and which reads it is holding back. */
const server = {
  timeline: [] as ServiceTimeline[],
  attendance: [] as ServiceAttendanceSummary[],
  /** A key whose first sound read fails, as a server restarting would. */
  splFailsOnce: null as string | null,
  holdAttendance: null as Promise<void> | null,
  holdSpl: null as Promise<void> | null,
};
const gate = () => {
  let open = () => {};
  const held = new Promise<void>((r) => (open = r));
  return { held, open };
};

const net = fakeNetwork({
  "GET /api/service-timeline": () => server.timeline,
  "GET /api/attendance/history?summary": async () => {
    if (server.holdAttendance) await server.holdAttendance;
    return server.attendance;
  },
  "GET /api/spl/summary": [],
  "GET /api/baptism/sessions": [],
  "GET /api/spl/history/:key": async (req) => {
    const key = decodeURIComponent(req.path.split("/").pop()!);
    if (server.holdSpl) await server.holdSpl;
    if (key === server.splFailsOnce && splReadsOf(key) === 1) throw new TypeError("fetch failed");
    return null;
  },
  // What the page reads besides the lists: the stage state, the Trends settings and the
  // operator's milestones.
  "GET /api/state": DEFAULT_STAGE_STATE,
  "GET /api/history/trends-prefs": { rev: 0, soundMetric: null },
  "GET /api/history/milestones": [],
});

const splReadsOf = (key: string) => net.sent("GET /api/spl/history/:key").filter((r) => decodeURIComponent(r.path.split("/").pop()!) === key).length;
/** How many times each service's sound record was asked for. */
const splReads = (): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const r of net.sent("GET /api/spl/history/:key")) {
    const key = decodeURIComponent(r.path.split("/").pop()!);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
};

const { render, cleanup, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { TooltipProvider } = await import("../../components/ui/index.js");
const { ServiceHistorySection } = await import("./service-history-section.js");
const { __resetReplayCacheForTests } = await import("../../lib/api.js");

afterEach(() => {
  cleanup();
  // spl:history is replayed to a late subscriber; a pushed record must not
  // reach the next case.
  __resetReplayCacheForTests();
  Object.assign(server, { splFailsOnce: null, holdAttendance: null, holdSpl: null });
  // The attendance list is read as a summary; the route names its parameter and not its value.
  for (const read of net.sent("GET /api/attendance/history?summary")) assert.equal(read.query.get("summary"), "1");
  net.requests.length = 0;
});
after(() => {
  cleanup();
  teardown();
});

const settle = () => sharedSettle({ turns: 4 });

async function renderHistory(): Promise<ReturnType<typeof render>> {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    const section = React.createElement(ServiceHistorySection as React.ComponentType<{ readOnly: boolean }>, { readOnly: true });
    view = render(React.createElement(TooltipProvider, null, section));
  });
  await settle();
  return view;
}

const rowText = (view: ReturnType<typeof render>, key: string) =>
  view.container.querySelector(`[data-history-row="${key}"]`)?.textContent ?? "";

describe("the All services rows' sound records", () => {
  test("are each read once as the list's reads land, and a failed one is read again", async () => {
    server.timeline = [timeline(NINE, "09:00:00", "10:20:00"), timeline(ELEVEN, "11:00:00", "12:20:00")];
    server.attendance = [
      attendance(NINE, "09:00:00", "10:20:00"),
      attendance(ELEVEN, "11:00:00", "12:20:00"),
      attendance(FIVE, "17:00:00", "18:20:00"),
    ];
    server.splFailsOnce = ELEVEN;
    const attendanceGate = gate();
    server.holdAttendance = attendanceGate.held;

    await renderHistory();
    assert.deepEqual(splReads(), { [NINE]: 1, [ELEVEN]: 1 }, "sanity: the timeline list's rows were read first");

    attendanceGate.open();
    await settle();
    assert.deepEqual(
      splReads(),
      { [NINE]: 1, [ELEVEN]: 2, [FIVE]: 1 },
      "the 9 read once, the 11 again after its read failed, the 5 once it had a row",
    );
  });

  test("keep a live push that arrived while the row's own read was out", async () => {
    server.timeline = [timeline(NINE, "09:00:00", "10:20:00")];
    server.attendance = [attendance(NINE, "09:00:00", "10:20:00")];
    const splGate = gate();
    server.holdSpl = splGate.held;

    const view = await renderHistory();
    assert.equal(splReadsOf(NINE), 1, "sanity: the row's read is out");

    await act(async () => FakeEventSource.last!.push("spl:history", soundRecord(NINE, "09:00:00")));
    assert.match(rowText(view, NINE), /dB/, "sanity: the push gave the row its level");

    // The read answers with what the server had when it was asked: nothing yet.
    splGate.open();
    await settle();
    assert.match(rowText(view, NINE), /dB/, "the read's older answer replaced the pushed record");
    assert.doesNotMatch(rowText(view, NINE), /no sound recorded/);
  });
});
