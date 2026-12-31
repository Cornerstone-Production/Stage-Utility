// history-detail-reads.test.tsx — one service's History page, when one of its
// own reads fails, or has not answered yet.
//
// The list's three loads already say when they fail (see "Which of the three
// history loads FAILED" in service-history-section.tsx). The four reads behind
// a service's own page were the copy that fix did not reach, and each drew a
// failure as a fact about the service:
//
//   the record       the click fell through to the list; nothing opened
//   attendance       "No attendance recorded for this service."
//   sound            "No sound recorded for this service." — and the header's
//                    level said "no sound recorded" too
//   baptisms         the Baptisms card vanished, as on a weekend without any
//
// A read still in flight is the same mistake from the other side: nothing has
// been read, so nothing may be claimed. On a slow connection a click left the
// list on screen until the record landed, then jumped to the service; the
// cards then said "No attendance recorded" until their charts arrived.
//
// Each log assertion names ITS read ("… for <key>"): the list's own rows read
// every service's sound record from the same URL, and log a line a bare
// /sound/ would accept in place of the page's.
//
// Driven through the real section with a stubbed fetch and a stream that can
// push. NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND — node:assert
// inspects `actual` to build its failure message, and inspecting a live jsdom
// element does not finish in any useful time.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { appProviders } from "../../test-fixtures/app-providers.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { eventually, installRenderDom, settle } from "../../test-dom.js";
import { alerts } from "../../test-fixtures/alerts.js";
import { fakeNetwork, type FakeRequest, reply } from "@main/services/fixtures/fake-network";
import { attendanceRecord, splItem, splRecord, timelineItem, timelineRecord, without } from "@main/services/fixtures/history-records";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";

const teardown = installRenderDom({ intersectionObserver: true });

(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, screen, fireEvent, act } = await appProviders();
const { ServiceHistorySection } = await import("./service-history-section.js");
const { __resetReplayCacheForTests } = await import("../../lib/api.js");

after(teardown);

const DAY = "2026-09-17";
const iso = (hhmmss: string) => new Date(`${DAY}T${hhmmss}`).toISOString();

/** Two services on one day, so a test can open one and then the other. */
function service(key: string, planTitle: string, start: string, end: string) {
  const timeline = timelineRecord({
    serviceKey: key,
    serviceTypeId: "gathering",
    serviceTypeName: "The Gathering",
    planId: key.split(":")[1],
    planTitle,
    seriesTitle: "Kickoff",
    serviceDate: DAY,
    serviceTimeId: key.split(":")[2],
    serviceTimeStartsAt: iso(start),
    startedAt: iso(start),
    endedAt: iso(end),
    items: [
      timelineItem({ itemId: "a", title: "Welcome", sequence: 0, plannedLengthSec: 300, startedAt: iso(start), endedAt: iso(end), actualDurationSec: 330, counted: true }),
    ],
  });
  // As an older install kept it: no day total, which the page shows as absent (attendance-history-section.tsx).
  const attendance = without(
    attendanceRecord({
      serviceKey: key,
      serviceTypeId: "gathering",
      serviceDate: DAY,
      serviceTimeStartsAt: iso(start),
      planTitle,
      startedAt: iso(start),
      serviceStartedAt: iso(start),
      endedAt: iso(end),
      peakAttendance: 1727,
      peakOccupancy: 1196,
      minOccupancy: 933,
      samples: [
        { t: iso(start), attendance: 1187, occupancy: 1150 },
        { t: iso(end), attendance: 1727, occupancy: 1196 },
      ],
    }),
    "totalAttendance",
  );
  const spl = splRecord({
    serviceKey: key,
    serviceTypeId: "gathering",
    serviceTypeName: "The Gathering",
    planId: key.split(":")[1],
    planTitle,
    seriesTitle: "Kickoff",
    serviceDate: DAY,
    serviceTimeId: key.split(":")[2],
    serviceTimeStartsAt: iso(start),
    startedAt: iso(start),
    endedAt: null,
    metricKey: null,
    meterId: "m1",
    items: [
      splItem({ itemId: "a", title: "Welcome", sequence: 0, metrics: { "SPL LAeq": { max: 94.2, avg: 88, leq: 89, count: 40 } }, maxSpl: 94.2, sampleCount: 40, startedAt: iso(start), endedAt: iso(end) }),
    ],
  });
  return { key, timeline, attendance, spl };
}
const A = service("gathering:plan-1:evening", "Evening", "20:15:00", "21:45:00");
const B = service("gathering:plan-2:late", "Late", "22:00:00", "23:00:00");
const BY_KEY = new Map([A, B].map((s) => [s.key, s]));

type DetailRead = "record" | "attendance" | "spl" | "baptisms";

interface Setup {
  failing?: DetailRead;
  /** Answer a service's own record read, for the in-flight cases below. */
  recordFor?: (key: string) => unknown;
  /** Answer a service's own attendance read, for the race below. */
  attendanceFor?: (key: string) => unknown;
  /** Answer a service's sound record by key. */
  splFor?: (key: string) => unknown;
}

let setup: Setup = {};

function read(name: DetailRead, body: unknown) {
  if (setup.failing === name) throw new TypeError("fetch failed");
  return body;
}

function requestedService(req: FakeRequest) {
  const key = decodeURIComponent(req.path.split("/").at(-1)!);
  const found = BY_KEY.get(key);
  assert.ok(found, `unexpected service ${key}`);
  return found;
}

const SPL = "GET /api/spl/history/:key";
const ATTENDANCE = "GET /api/attendance/history/:key";
const net = fakeNetwork({
  "GET /api/state": DEFAULT_STAGE_STATE,
  "GET /api/history/trends-prefs": { rev: 0, soundMetric: null },
  "GET /api/history/milestones": [],
  "GET /api/baptism/sessions": () => read("baptisms", []),
  "GET /api/service-timeline": [A.timeline, B.timeline],
  // Both are finished, so the summaries come without their samples.
  "GET /api/attendance/history?summary": [A.attendance, B.attendance].map((record) => without(record, "samples")),
  "GET /api/spl/summary": [],
  // Which record the sound recorder holds open: none, so the open sound record here is not live.
  "GET /api/spl/history/current": null,
  "GET /api/spl/history/:key/series?bucketSec&metric": () => reply(404, { error: "no raw SPL rows for this service" }),
  "GET /api/service-timeline/:key": (req) => {
    const { key, timeline } = requestedService(req);
    return setup.recordFor ? setup.recordFor(key) : read("record", timeline);
  },
  [ATTENDANCE]: (req) => {
    const { key, attendance } = requestedService(req);
    return setup.attendanceFor ? setup.attendanceFor(key) : read("attendance", attendance);
  },
  [SPL]: (req) => {
    const { key, spl } = requestedService(req);
    return setup.splFor ? setup.splFor(key) : read("spl", spl);
  },
});

afterEach(() => {
  const listReads = net.sent("GET /api/attendance/history?summary");
  setup = {};
  __resetReplayCacheForTests(); // a pushed sound record is replayed to the next page's rows
  net.requests.length = 0;
  // The route names `summary`, not its value; the server sends every sample of every record without "1".
  for (const read of listReads) assert.equal(read.query.get("summary"), "1", "the list read must ask for the summaries");
});

const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();

/** Click the row whose text includes `title`, and let its reads land. */
async function open(container: HTMLElement, title: string): Promise<void> {
  const row = await eventually(() => {
    const found = [...container.querySelectorAll("button")].find((b) => text(b).includes(title));
    assert.ok(!!found, `the ${title} row never rendered`);
    return found;
  });
  fireEvent.click(row);
  await settle();
  // The service page is up once its header is; its own reads follow.
  await eventually(() => assert.ok(document.querySelector('[data-testid="history-service-header"]'), `the ${title} service never opened`));
  await settle();
  await settle();
}

async function openA(): Promise<HTMLElement> {
  const view = render(<ServiceHistorySection />);
  await settle();
  await settle();
  await open(view.container, "Evening");
  return view.container;
}

const historyLines = (logs: { tag: string; message: string }[]) => logs.filter((l) => l.tag === "history");
const loggedFor = (logs: { tag: string; message: string }[], what: string) =>
  historyLines(logs).some((l) => l.message.startsWith(`could not read ${what} for ${A.key}:`));

test("a failed record read still opens the service from the list's own copy, and logs it", async () => {
  // The list read that drew the row returned the same record, so the page has
  // what it needs; the failure is a [history] line, not a page that says the
  // service could not be loaded. A service the list does NOT hold says so —
  // see history-service-url.test.tsx.
  setup = { failing: "record" };
  await openA();
  assert.equal(!!document.querySelector('[data-testid="history-service-header"]'), true, "the service opened");
  assert.equal(/Couldn't load this service's record/i.test(alerts()), false);
  assert.ok(loggedFor(net.logs, "the service record"), `got ${JSON.stringify(net.logs)}`);
});

/** A read that answers only when the test says so. */
function held<T>(): { promise: Promise<T>; answer: (v: T) => void } {
  let answer: (v: T) => void = () => {};
  const promise = new Promise<T>((resolve) => {
    answer = resolve;
  });
  return { promise, answer };
}

const readsOf = (route: string, key: string) => net.sent(route).filter((req) => requestedService(req).key === key).length;

const sectionLabels = () => [...document.querySelectorAll("section")].map((s) => s.getAttribute("aria-label"));
const loadingCards = () =>
  [...document.querySelectorAll("[data-history-loading]")].map((n) => n.getAttribute("data-history-loading"));

test("a click opens the service at once while its own reads are in flight, and claims nothing", async () => {
  // Every read of Evening held — its record, attendance and sound, and so the
  // row's own sound read too, which is the same route.
  const record = held<unknown>();
  const attendance = held<unknown>();
  const sound = held<unknown>();
  setup = {
    recordFor: (key) => (key === A.key ? record.promise : B.timeline),
    attendanceFor: (key) => (key === A.key ? attendance.promise : B.attendance),
    splFor: (key) => (key === A.key ? sound.promise : B.spl),
  };
  await openA();
  assert.equal(
    !!document.querySelector('[data-testid="history-service-header"]'),
    true,
    "the list stayed on screen until the record landed",
  );
  await eventually(() => assert.deepEqual(sectionLabels(), ["Rundown", "Attendance", "Sound"]));
  await eventually(() => assert.deepEqual(loadingCards(), ["attendance", "sound"], "both charts say they are loading"));
  // Nothing yet claims the service recorded nothing — neither card, nor the
  // header's level figure.
  assert.equal(!!screen.queryByText(/No attendance recorded/i), false);
  assert.equal(!!screen.queryByText(/No sound recorded/i), false);
  await eventually(() => assert.equal(!!screen.queryByText("loading"), true, "the header's level figure says it is loading"));
  assert.equal(alerts(), "");

  await act(async () => {
    record.answer(A.timeline);
    attendance.answer(A.attendance);
    sound.answer(A.spl);
  });
  await settle();
  await settle();
  await eventually(() => assert.deepEqual(loadingCards(), [], "the charts replace the placeholders"));
  assert.equal(!!screen.queryByText("loading"), false);
});

test("a service the row already read the sound of does not wait on the page's own read", async () => {
  // The row's read of Evening's sound answered; the page's own read of the
  // same route is held. The Sound card draws from the row's answer.
  const sound = held<unknown>();
  setup = {
    splFor: (key) => {
      if (key !== A.key) return B.spl;
      return readsOf(SPL, A.key) === 1 ? A.spl : sound.promise;
    },
  };
  await openA();
  assert.ok(readsOf(SPL, A.key) >= 2, "the page made its own read");
  await eventually(() => assert.deepEqual(loadingCards(), []));
  assert.equal(!!screen.queryByText(/No sound recorded/i), false);
});

test("Copy report waits for the attendance rather than copying a report without it", async () => {
  // The page opens before its attendance is read, and the report's attendance
  // line needs the full record. Copied in that window, it left the line out
  // and said "Report copied".
  const writes: string[] = [];
  const nav = navigator as unknown as { clipboard?: unknown };
  const win = window as unknown as { isSecureContext: boolean };
  const hadClipboard = Object.getOwnPropertyDescriptor(nav, "clipboard");
  const wasSecure = win.isSecureContext;
  Object.defineProperty(nav, "clipboard", {
    configurable: true,
    value: { writeText: async (t: string) => void writes.push(t) },
  });
  win.isSecureContext = true;
  const attendance = held<unknown>();
  setup = {
    attendanceFor: (key) => (key === A.key ? attendance.promise : B.attendance),
  };
  try {
    const view = render(<ServiceHistorySection />);
    await settle();
    await settle();
    await open(view.container, "Evening");
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: /Copy report/ })));
    await settle();
    assert.deepEqual(writes, [], "nothing is copied while the attendance is in flight");
    await eventually(() => assert.equal(!!screen.queryByText(/still loading/i), true, "and it says why"));

    await act(async () => attendance.answer(A.attendance));
    await settle();
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: /Copy report/ })));
    await settle();
    await eventually(() => assert.ok(writes.length > 0, "nothing was copied"));
    assert.equal(writes.length, 1);
    assert.match(writes[0]!, /Peak attendance 1,196/);
  } finally {
    if (hadClipboard) Object.defineProperty(nav, "clipboard", hadClipboard);
    else delete nav.clipboard;
    win.isSecureContext = wasSecure;
  }
});

test("a service whose attendance is still in flight says so, not 'No attendance recorded'", async () => {
  const attendance = held<unknown>();
  setup = {
    attendanceFor: (key) => (key === A.key ? attendance.promise : B.attendance),
  };
  await openA();
  await eventually(() => assert.deepEqual(loadingCards(), ["attendance"]));
  assert.equal(!!screen.queryByText(/No attendance recorded/i), false);
  // A read that answers "none" is the only thing that may say so.
  await act(async () => attendance.answer(null));
  await settle();
  await eventually(() => assert.deepEqual(loadingCards(), []));
  await eventually(() => assert.equal(!!screen.queryByText(/No attendance recorded for this service/i), true));
});

test("a service opened a second time is loading again, not 'No attendance recorded'", async () => {
  // The first open's reads answered, so the page knows Evening was read once.
  // Going back clears its records; the second open must wait on its own reads
  // rather than take the first open's answers as its own.
  const attendance = held<unknown>();
  const sound = held<unknown>();
  setup = {
    attendanceFor: (key) => {
      if (key !== A.key) return B.attendance;
      return readsOf(ATTENDANCE, A.key) === 1 ? A.attendance : attendance.promise;
    },
    splFor: (key) => {
      if (key !== A.key) return B.spl;
      // The row's read and the first open's read; the second open's is held.
      return readsOf(SPL, A.key) <= 2 ? A.spl : sound.promise;
    },
  };
  const container = await openA();
  await eventually(() => assert.deepEqual(loadingCards(), []));
  fireEvent.click(screen.getByRole("button", { name: /All services/ }));
  await settle();
  await open(container, "Evening");
  assert.ok(readsOf(ATTENDANCE, A.key) >= 2, "the second open made its own attendance read");
  assert.equal(!!screen.queryByText(/No attendance recorded/i), false, "the first open's answer is not the second's");
  assert.ok(loadingCards().includes("attendance"), `got ${JSON.stringify(loadingCards())}`);
  await act(async () => {
    attendance.answer(A.attendance);
    sound.answer(A.spl);
  });
  await settle();
  await eventually(() => assert.deepEqual(loadingCards(), []));
});

test("a failed attendance read says so on the Attendance card, not 'No attendance recorded'", async () => {
  setup = { failing: "attendance" };
  await openA();
  assert.match(alerts(), /Couldn't load the attendance for this service/i);
  assert.equal(!!screen.queryByText(/No attendance recorded/i), false);
  assert.ok(loggedFor(net.logs, "the attendance"), `got ${JSON.stringify(net.logs)}`);
});

test("a failed sound read says so on the Sound card and in the header, not 'No sound recorded'", async () => {
  setup = { failing: "spl" };
  await openA();
  assert.match(alerts(), /Couldn't load the sound for this service/i);
  // Nor the header's level figure, which said "no sound recorded" too.
  assert.equal(!!screen.queryByText(/No sound recorded/i), false);
  await eventually(() => assert.equal(!!screen.queryByText("sound unavailable"), true, "the header's level figure says why it has no level"));
  assert.ok(loggedFor(net.logs, "the sound"), `the page's own line, not a row's — got ${JSON.stringify(net.logs)}`);
});

test("a failed baptism read keeps a Baptisms card that says so, rather than dropping it", async () => {
  setup = { failing: "baptisms" };
  await openA();
  assert.match(alerts(), /Couldn't load the baptism sessions/i);
  assert.equal(
    [...document.querySelectorAll("section")].some((s) => s.getAttribute("aria-label") === "Baptisms"),
    true,
    "the card stays, so the failure is on the page where the timings would be",
  );
  // The sessions read is page-wide rather than per service, so its line names
  // no service.
  assert.ok(
    historyLines(net.logs).some((l) => l.message.startsWith("could not read the baptism sessions:")),
    `got ${JSON.stringify(net.logs)}`,
  );
});

// Both live channels a service's page listens on, each after its own failed read.
for (const [read, channel, note, record] of [
  ["attendance", "attendance:history", /Couldn't load the attendance for this service/i, A.attendance],
  ["spl", "spl:history", /Couldn't load the sound for this service/i, A.spl],
] as const) {
  test(`a live ${channel} push for the open service fills a card whose read failed`, async () => {
    setup = { failing: read };
    await openA();
    assert.match(alerts(), note);
    await act(async () => FakeEventSource.last?.push(channel, record));
    await settle();
    assert.equal(note.test(alerts()), false, "the data streaming in replaces the note");
  });
}

test("a failure on the service the operator left goes with it: the next one's own state shows", async () => {
  // Evening's sound record fails to read; Late genuinely recorded none. Late's
  // page must say THAT, not carry Evening's failure over.
  setup = { splFor: (key) => (key === A.key ? Promise.reject(new TypeError("fetch failed")) : null) };
  const container = await openA();
  assert.match(alerts(), /Couldn't load the sound for this service/i);
  fireEvent.click(screen.getByRole("button", { name: /All services/ }));
  await settle();
  await open(container, "Late");
  assert.equal(/Couldn't load the sound/i.test(alerts()), false, "Evening's failure is not Late's");
  await eventually(() => assert.equal(!!screen.queryByText(/No sound recorded for this service/i), true, "Late's own empty state"));
});

// The same two channels, each carrying the OTHER service's record.
for (const [read, channel, note, record] of [
  ["attendance", "attendance:history", /Couldn't load the attendance for this service/i, B.attendance],
  ["spl", "spl:history", /Couldn't load the sound for this service/i, B.spl],
] as const) {
  test(`a live ${channel} push for ANOTHER service does not fill the open one's failed card`, async () => {
    setup = { failing: read };
    await openA();
    assert.match(alerts(), note);
    await act(async () => FakeEventSource.last?.push(channel, record));
    await settle();
    assert.match(alerts(), note, "Late's figures are not Evening's");
  });
}

test("a slow failure for the service the operator left does not land on the one they opened", async () => {
  // Evening's attendance is still being read when the operator goes back and
  // opens Late; Late's answer lands, and only then Evening's failure.
  let failEvening: (e: Error) => void = () => {};
  setup = {
    attendanceFor: (key) => (key === A.key ? new Promise((_, reject) => { failEvening = reject; }) : B.attendance),
  };
  const container = await openA();
  fireEvent.click(screen.getByRole("button", { name: /All services/ }));
  await settle();
  await open(container, "Late");
  await act(async () => failEvening(new TypeError("fetch failed")));
  await settle();
  assert.equal(alerts(), "", "Evening's read no longer applies; its failure is not Late's");
});

test("control: every read loads, the service's page has no alert and no [history] line", async () => {
  await openA();
  assert.deepEqual(
    [...document.querySelectorAll("section")].map((s) => s.getAttribute("aria-label")),
    ["Rundown", "Attendance", "Sound"],
  );
  assert.equal(alerts(), "");
  assert.deepEqual(historyLines(net.logs), []);
  // One list read, and it asked for the summaries (the afterEach holds every other test to the same).
  assert.deepEqual(net.sent("GET /api/attendance/history?summary").map((read) => read.query.get("summary")), ["1"]);
});
