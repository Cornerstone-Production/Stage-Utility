// What the History page shows once its live connection is back from a drop.
//
// The connect-time snapshot carries the newest recording only. A service that
// finished, or was edited or deleted on another desk, while the page was cut off
// is announced to nobody, so the page reads its rows' sound and the open service
// again when the stream returns. The lists have their own cases, on the hook:
// renderer/lib/use-stream-return.test.tsx.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, mock, test } from "node:test";

import { fakeNetwork, type FakeRequest } from "@main/services/fixtures/fake-network";
import { attendanceRecord, baptismSession, splItem, splRecord, timelineItem, timelineRecord, without } from "@main/services/fixtures/history-records";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";
import { installRenderDom, resetClientCaches, settle as turns } from "../../test-dom.js";
import { alerts } from "../../test-fixtures/alerts.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";

const teardown = installRenderDom({ intersectionObserver: true });
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, fireEvent, act } = await appProviders();
const { ServiceHistorySection } = await import("./service-history-section.js");
after(teardown);

const DAY = "2026-09-13";
const iso = (hhmmss: string) => new Date(`${DAY}T${hhmmss}`).toISOString();
const NINE = "weekend:plan-1:0900";
const ELEVEN = "weekend:plan-1:1100";

interface Service {
  /** Null while people are only arriving: no item has gone live. */
  timeline: ServiceTimeline | null;
  attendance: ServiceAttendance;
  spl: ServiceSplHistory;
}
function service(key: string, planTitle: string, start: string, end: string, peakDb: number, inRoom: number) {
  const when = { serviceKey: key, planTitle, serviceDate: DAY, serviceTimeId: key, serviceTimeStartsAt: iso(start), startedAt: iso(start), endedAt: iso(end) };
  return {
    timeline: timelineRecord({ ...when, items: [timelineItem({ itemId: "a", title: "Welcome", startedAt: iso(start), endedAt: iso(end) })] }),
    attendance: attendanceRecord({ ...when, serviceStartedAt: iso(start), peakOccupancy: inRoom, samples: [{ t: iso(start), attendance: 1, occupancy: inRoom }, { t: iso(end), attendance: 2, occupancy: inRoom }] }),
    spl: splRecord({
      ...when,
      metricKey: "LAeq 10",
      items: [splItem({ itemId: "a", metrics: { "LAeq 10": { max: peakDb, avg: 80, leq: 80, count: 9 } }, maxSpl: peakDb, startedAt: iso(start), endedAt: iso(end) })],
    }),
  };
}

/** What the server holds now, by service. */
let held: Map<string, Service>;
let sessions: BaptismSession[];
let down: Set<"record" | "attendance" | "spl" | "baptisms">;
/** Holds back every read of one service's own records until it settles. */
let gate: { key: string; until: Promise<void> } | null;

const one = (kind: "record" | "attendance" | "spl", pick: (s: Service) => unknown) => async (req: FakeRequest) => {
  const key = decodeURIComponent(req.path.split("/").at(-1)!);
  // As the server had it when it was asked, however late the answer lands.
  const service = held.get(key);
  if (gate?.key === key) await gate.until;
  if (down.has(kind)) throw new TypeError("fetch failed");
  return service ? pick(service) : null;
};
const net = fakeNetwork({
  "GET /api/state": { ...DEFAULT_STAGE_STATE, hostTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
  "GET /api/history/trends-prefs": { rev: 0, soundMetric: null },
  "GET /api/history/milestones": [],
  "GET /api/spl/summary": [],
  "GET /api/spl/history/current": null,
  "GET /api/attendance/history/current": null,
  "GET /api/spl/history/:key/series?bucketSec&metric": null,
  "GET /api/baptism/sessions": () => {
    if (down.has("baptisms")) throw new TypeError("fetch failed");
    return sessions;
  },
  "GET /api/baptism/lane?serviceKey": { spans: [] },
  "GET /api/service-timeline": () => [...held.values()].flatMap((s) => s.timeline ?? []),
  "GET /api/attendance/history?summary": () => [...held.values()].map((s) => without(s.attendance, "samples")),
  "GET /api/service-timeline/:key": one("record", (s) => s.timeline),
  "GET /api/attendance/history/:key": one("attendance", (s) => s.attendance),
  "GET /api/spl/history/:key": one("spl", (s) => s.spl),
  "POST /api/history/window": {},
  "POST /api/history/item-times": () => held.get(NINE)!.timeline,
  "POST /api/log/client": {},
});

beforeEach(async () => {
  await resetClientCaches();
  held = new Map([
    [NINE, service(NINE, "Morning", "09:00:00", "10:20:00", 91, 410)],
    [ELEVEN, service(ELEVEN, "Midday", "11:00:00", "12:20:00", 92, 520)],
  ]);
  sessions = [];
  down = new Set();
  gate = null;
  net.requests.length = 0;
  mock.timers.enable({ apis: ["setTimeout"] });
});
afterEach(() => {
  FakeEventSource.last?.drop(); // stops the stream's silence clock, a mocked timer
  mock.timers.reset();
});

const settle = () => turns({ turns: 6 });
const text = () => (document.body.textContent ?? "").replace(/\s+/g, " ");
const rowText = (key: string) => document.querySelector(`[data-history-row="${key}"]`)?.textContent ?? "no row";
const onServicePage = () => document.querySelectorAll('[data-testid="history-service-header"]').length === 1;
const historyLog = () => net.logs.filter((l) => l.tag === "history").map((l) => l.message);

async function openPage(readOnly = false) {
  render(<ServiceHistorySection readOnly={readOnly} />);
  await settle();
  await act(async () => FakeEventSource.last!.open());
  await settle();
}
async function click(find: () => Element | null | undefined, what: string) {
  const el = find();
  assert.ok(!!el, `${what} is not on the page`);
  fireEvent.click(el);
  await settle();
}
const button = (label: string) => () => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
const openService = (key: string) => click(() => document.querySelector(`[data-history-row="${key}"]`), key);

const lose = async () => {
  await act(async () => FakeEventSource.last!.drop());
  await settle();
};
const comeBack = async () => {
  await act(async () => FakeEventSource.last!.open());
  await act(async () => mock.timers.tick(2000));
  await settle();
};
const push = async (channel: string, payload: unknown) => {
  await act(async () => FakeEventSource.last!.push(channel, payload));
  await settle();
};

test("the rows' sound is corrected, an earlier service's too", async () => {
  await openPage();
  assert.match(rowText(NINE), /91 dB/);
  await lose();
  held.set(NINE, service(NINE, "Morning", "09:00:00", "10:20:00", 97, 410));
  held.set(ELEVEN, service(ELEVEN, "Midday", "11:00:00", "12:20:00", 98, 520));
  await comeBack();
  assert.match(rowText(NINE), /97 dB/);
  assert.match(rowText(ELEVEN), /98 dB/);
});

test("the open service's figures are corrected", async () => {
  await openPage();
  await openService(NINE);
  assert.match(text(), /91 dB/);
  await lose();
  held.set(NINE, service(NINE, "Morning, renamed", "09:00:00", "10:20:00", 97, 433));
  await comeBack();
  assert.equal(onServicePage(), true);
  assert.match(text(), /Morning, renamed/);
  assert.match(text(), /433/);
  assert.match(text(), /97 dB/);
  assert.doesNotMatch(text(), /91 dB|410/);
});

test("reads that fail on the way leave the rows and the open service as they were, and /log says so", async () => {
  sessions = [baptismSession({ serviceKey: NINE, startedAt: iso("09:10:00"), finishedAt: iso("09:20:00") })];
  await openPage(true);
  down = new Set(["record", "attendance", "spl", "baptisms"]);
  await lose();
  await comeBack();
  assert.match(rowText(NINE), /91 dB/, "the row lost its level");
  assert.equal(document.querySelectorAll("[data-row-baptized]").length, 1, "the row lost its baptisms");

  down = new Set();
  await openService(NINE);
  const before = text();
  assert.match(before, /Baptisms/);
  net.requests.length = 0;
  down = new Set(["record", "attendance", "spl", "baptisms"]);
  await lose();
  await comeBack();
  assert.equal(text(), before, "the page changed");
  assert.equal(alerts(), "");
  for (const what of ["the service record", "the attendance", "the sound"]) {
    assert.equal(historyLog().filter((m) => m.startsWith(`could not read ${what} for ${NINE}:`)).length, 1, `${what}: ${historyLog().join("; ")}`);
  }
  assert.equal(historyLog().filter((m) => m.startsWith("could not read the baptism sessions:")).length, 1);
});

test("a service deleted elsewhere goes back to the list", async () => {
  await openPage();
  await openService(NINE);
  await lose();
  held.delete(NINE);
  await comeBack();
  assert.equal(onServicePage(), false, "the deleted service is still open");
  assert.equal(rowText(NINE), "no row");
  assert.match(rowText(ELEVEN), /92 dB/);
  // Left, not only undrawn: the service starting again must not open it unasked.
  await push("service-timeline:history", service(NINE, "Morning", "09:00:00", "10:20:00", 91, 410).timeline);
  assert.equal(onServicePage(), false, "the next push opened the service again");
});

test("a service still arriving, removed elsewhere, goes back to the list", async () => {
  const arriving = service(NINE, "Morning", "09:00:00", "10:20:00", 91, 410);
  arriving.attendance.endedAt = null;
  held.set(NINE, { ...arriving, timeline: null });
  await openPage();
  await click(() => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Morning")), "the arriving row");
  assert.match(text(), /Item timings appear here when the first item goes live/, "sanity: it is open");
  await lose();
  held.delete(NINE);
  await comeBack();
  assert.match(text(), /Recorded services/);
  await push("service-timeline:history", arriving.timeline);
  assert.equal(onServicePage(), false, "the next push opened the service again");
});

for (const [typedField, otherDesk, sends] of [
  ["end", { startedAt: iso("09:05:00") }, { endedAt: iso("10:30:00") }],
  ["start", { endedAt: iso("10:25:00") }, { startedAt: iso("09:02:00") }],
] as const) {
  test(`times being typed survive, and Save sends the typed ${typedField} and nothing else`, async () => {
    await openPage();
    await openService(NINE);
    await click(button("Edit times"), "Edit times");
    const fields = () => [...document.querySelectorAll<HTMLInputElement>('input[type="time"]')];
    const type = async (field: number, value: string) => {
      fireEvent.change(fields()[field]!, { target: { value } });
      await settle();
    };
    if (typedField === "end") await type(1, "10:30");
    else await type(0, "09:02");
    await type(2, "09:01:00");
    assert.deepEqual(fields().slice(0, 3).map((f) => f.value), typedField === "end" ? ["09:00", "10:30", "09:01:00"] : ["09:02", "10:20", "09:01:00"]);

    await lose();
    // Another desk moved the other end of this service's window meanwhile.
    const moved = service(NINE, "Morning", "09:00:00", "10:20:00", 97, 410);
    Object.assign(moved.timeline, otherDesk);
    held.set(NINE, moved);
    await comeBack();
    assert.match(text(), /97 dB/, "sanity: the page read again");
    // The untouched one follows the record.
    const now = typedField === "end" ? ["09:05", "10:30", "09:01:00"] : ["09:02", "10:25", "09:01:00"];
    assert.deepEqual(fields().slice(0, 3).map((f) => f.value), now, "what was typed was reset");

    await type(2, "09:00:00"); // so Save has only the window to ask about
    await click(button("Save"), "Save");
    assert.deepEqual(net.sent("POST /api/history/window").map((r) => r.body), [{ serviceKey: NINE, ...sends }], "the untouched field undid the other desk's");
  });
}

for (const [typed, sends] of [
  ["09:00", [{ serviceKey: NINE, startedAt: iso("09:00:00") }]], // what the form opened with
  ["09:05", []],
] as const) {
  test(`a typed start is judged against the record at Save: ${typed}, moved to 09:05 by another desk, sends ${JSON.stringify(sends)}`, async () => {
    await openPage();
    await openService(NINE);
    await click(button("Edit times"), "Edit times");
    const moved = service(NINE, "Morning", "09:00:00", "10:20:00", 91, 410);
    moved.timeline.startedAt = iso("09:05:00");
    await push("service-timeline:history", moved.timeline);
    for (const value of ["09:01", typed]) {
      fireEvent.change(document.querySelector('input[type="time"]')!, { target: { value } });
      await settle();
    }
    await click(button("Save"), "Save");
    assert.deepEqual(net.sent("POST /api/history/window").map((r) => r.body), sends);
  });
}

test("an item's untouched end follows the record under a typed start, and Save does not send it", async () => {
  await openPage();
  await openService(NINE);
  await click(button("Edit times"), "Edit times");
  const items = () => [...document.querySelectorAll<HTMLInputElement>('input[type="time"]')].slice(2);
  fireEvent.change(items()[0]!, { target: { value: "09:01:00" } });
  await settle();
  await lose();
  const trimmed = service(NINE, "Morning", "09:00:00", "10:20:00", 97, 410);
  trimmed.timeline.items[0]!.endedAt = iso("10:15:00");
  held.set(NINE, trimmed);
  await comeBack();
  assert.deepEqual(items().map((f) => f.value), ["09:01:00", "10:15:00"]);
  await click(() => document.querySelector('button[aria-label^="Save"]'), "the row's Save");
  assert.deepEqual(
    net.sent("POST /api/history/item-times").map((r) => r.body),
    [{ serviceKey: NINE, itemId: "a", sequence: 0, startedAt: iso("09:01:00"), endedAt: null }],
  );
});

test("a push that lands while the read is out wins, over the row and the open service", async () => {
  await openPage();
  await openService(NINE);
  await lose();
  let release!: () => void;
  gate = { key: NINE, until: new Promise<void>((r) => { release = r; }) };
  await comeBack();
  const newer = service(NINE, "Morning, newest", "09:00:00", "10:20:00", 99, 444);
  await push("service-timeline:history", newer.timeline);
  await push("attendance:history", newer.attendance);
  await push("spl:history", newer.spl);
  release();
  await settle();
  assert.match(text(), /Morning, newest/);
  assert.match(text(), /444/);
  assert.match(text(), /99 dB/);
  await click(button("← All services"), "All services");
  assert.match(rowText(NINE), /99 dB/);
});

test("a service opened after an older push shows what the server holds now, and a push while that read is out", async () => {
  await openPage();
  const pushAll = async (r: Service) => {
    await push("service-timeline:history", r.timeline);
    await push("attendance:history", r.attendance);
    await push("spl:history", r.spl);
  };
  await pushAll(service(NINE, "Morning, pushed", "09:00:00", "10:20:00", 91, 422));
  // An archive import saves without a broadcast.
  held.set(NINE, service(NINE, "Morning, imported", "09:00:00", "10:20:00", 97, 433));
  await openService(NINE);
  assert.match(text(), /Morning, imported/);
  assert.match(text(), /433/);
  assert.match(text(), /97 dB/);
  assert.doesNotMatch(text(), /422|91 dB/);

  await click(button("← All services"), "All services");
  let release!: () => void;
  gate = { key: NINE, until: new Promise<void>((r) => { release = r; }) };
  await openService(NINE);
  await pushAll(service(NINE, "Morning, newest", "09:00:00", "10:20:00", 99, 444));
  release();
  await settle();
  assert.match(text(), /Morning, newest/);
  assert.match(text(), /444/);
  assert.match(text(), /99 dB/);
});

test("a push from before the drop, kept for a read still out, does not undo what changed during it", async () => {
  await openPage();
  gate = { key: NINE, until: new Promise<never>(() => {}) };
  await openService(NINE);
  await push("attendance:history", service(NINE, "Morning", "09:00:00", "10:20:00", 91, 422).attendance);
  await lose();
  gate = null;
  held.set(NINE, service(NINE, "Morning", "09:00:00", "10:20:00", 97, 433));
  await comeBack();
  assert.match(text(), /433/);
  assert.doesNotMatch(text(), /422/);
});

test("another service opened while the read is out shows its own figures, not the first one's", async () => {
  await openPage();
  await openService(NINE);
  await lose();
  let release!: () => void;
  gate = { key: NINE, until: new Promise<void>((r) => { release = r; }) };
  held.set(NINE, service(NINE, "Morning", "09:00:00", "10:20:00", 97, 433));
  await comeBack();
  await click(button("← All services"), "All services");
  await openService(ELEVEN);
  release();
  await settle();
  assert.equal(onServicePage(), true);
  assert.match(text(), /Midday/);
  assert.match(text(), /92 dB/);
  assert.doesNotMatch(text(), /97 dB|433/);
});
