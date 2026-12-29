// The whole History service page: header, then Rundown, Attendance and Sound
// as cards the header's nav anchors into.
//
// Driven through the REAL renderer/lib/api.ts — fetch routed by URL — like the
// other History tests, because what has to hold is what the page composes once
// three separate records have landed, not what a stub of `invoke` returns.
//
// NOT asserted here: jsdom loads no stylesheet, so the cards' surfaces, the
// sticky header and `scroll-mt` (which is the only thing stopping an anchor
// jump from parking a card's heading underneath the header) are invisible to
// it. Those were driven in a real browser.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import { fakeNetwork, reply, type FakeNetwork } from "@main/services/fixtures/fake-network";
import { attendanceRecord, baptismSession, splItem, splRecord, timelineItem, timelineRecord, without } from "@main/services/fixtures/history-records";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";

import { eventually, installDom, pinPageClock, settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { routerWithBaptismDestination } from "../../test-fixtures/router.js";
import { fmtTime } from "./overview-data.js";

const teardown = installDom(undefined, { intersectionObserver: true });

// api.ts opens an SSE stream on first use — most tests here never push on
// it, but a few drive a live channel through `FakeEventSource.last`.
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const DAY = "2026-09-17";
const KEY = "gathering:plan-1:evening";
const iso = (hhmmss: string) => new Date(`${DAY}T${hhmmss}`).toISOString();

function timeline(): ServiceTimeline {
  return timelineRecord({
    serviceKey: KEY,
    serviceTypeId: "gathering",
    serviceTypeName: "The Gathering",
    planId: "plan-1",
    planTitle: "Evening",
    seriesTitle: "Kickoff",
    serviceDate: DAY,
    serviceTimeId: "evening",
    serviceTimeStartsAt: iso("20:15:00"),
    startedAt: iso("20:15:00"),
    endedAt: iso("21:45:00"),
    items: [
      timelineItem({ itemId: "a", title: "Welcome", sequence: 0, plannedLengthSec: 300, startedAt: iso("20:17:14"), endedAt: iso("20:22:44"), actualDurationSec: 330, counted: true }),
      timelineItem({ itemId: "b", title: "Worship", sequence: 1, plannedLengthSec: 600, startedAt: iso("20:22:44"), endedAt: iso("20:33:44"), actualDurationSec: 660, counted: true }),
    ],
  });
}

/** Pre, in-service and post samples, so peak-in-room (1,196), entries during
 *  the service (1,727) and the door count taken across every sample (2,061)
 *  are three different numbers — see the cross-check below. Only the first two
 *  may reach the screen. */
function attendance(): ServiceAttendance {
  return attendanceRecord({
    serviceKey: KEY,
    serviceTypeId: "gathering",
    serviceDate: DAY,
    serviceTimeStartsAt: iso("20:15:00"),
    planTitle: "Evening",
    startedAt: iso("19:15:00"),
    serviceStartedAt: iso("20:15:00"),
    endedAt: iso("21:45:00"),
    peakAttendance: 1727,
    peakOccupancy: 1196,
    minOccupancy: 933,
    samples: [
      { t: iso("19:30:00"), attendance: 0, occupancy: 410, phase: "pre" },
      { t: iso("20:20:00"), attendance: 1187, occupancy: 1150 },
      { t: iso("20:40:00"), attendance: 1727, occupancy: 1196 },
      { t: iso("21:20:00"), attendance: 1727, occupancy: 933 },
      { t: iso("21:50:00"), attendance: 2061, occupancy: 210, phase: "post" },
    ],
  });
}

function spl(): ServiceSplHistory {
  return splRecord({
    serviceKey: KEY,
    serviceTypeId: "gathering",
    serviceTypeName: "The Gathering",
    planId: "plan-1",
    planTitle: "Evening",
    seriesTitle: "Kickoff",
    serviceDate: DAY,
    serviceTimeId: "evening",
    serviceTimeStartsAt: iso("20:15:00"),
    startedAt: iso("20:15:00"),
    endedAt: null,
    metricKey: null,
    meterId: "m1",
    items: [
      splItem({ itemId: "a", title: "Welcome", sequence: 0, metrics: { "SPL LAeq": { max: 94.2, avg: 88, leq: 89, count: 40 } }, maxSpl: 94.2, sampleCount: 40, startedAt: iso("20:17:14"), endedAt: iso("20:22:44") }),
      splItem({ itemId: "b", title: "Worship", sequence: 1, metrics: { "SPL LAeq": { max: 101.6, avg: 96, leq: 97, count: 80 } }, maxSpl: 101.6, sampleCount: 80, startedAt: iso("20:22:44"), endedAt: iso("20:33:44") }),
    ],
  });
}

/** One session inside the service window, so the Baptisms card renders. */
function baptisms() {
  return [
    baptismSession({
      id: "b1",
      startedAt: iso("20:45:00"),
      finishedAt: iso("20:52:00"),
      title: "Evening",
      serviceTypeId: "gathering",
      planId: "plan-1",
      serviceKey: KEY,
      people: [{ testimonyMs: 120_000, baptizeMs: 60_000 }],
    }),
  ];
}

/** GET /api/baptism/lane's own shape — the session's two spans, matching
 *  baptisms()'s own testimony/baptism split and finish time exactly, so the
 *  chart this fixture draws agrees with the figures the card's strip and
 *  table print for the same session. */
function baptismLane() {
  return {
    spans: [
      { kind: "testimony", person: 1, startedAt: iso("20:45:00"), endedAt: iso("20:47:00") },
      { kind: "baptism", person: 1, startedAt: iso("20:51:00"), endedAt: iso("20:52:00") },
    ],
  };
}

const SESSIONS = "GET /api/baptism/sessions";
const MERGE = "POST /api/history/merge";
const sessionReads = () => net.sent(SESSIONS).length;

const defaults = {
  timelines: () => [timeline()],
  record: (_key: string): ServiceTimeline | null => timeline(),
  attendanceList: () => [attendance()],
  attendance: (_key: string) => attendance(),
  spl: () => spl(),
  sessions: (): BaptismSession[] => [],
  lane: (): unknown => ({ spans: [] }),
};
let server = defaults;
let saveTimes: (body: unknown) => unknown;

const net: FakeNetwork = fakeNetwork({
  "GET /api/state": { ...DEFAULT_STAGE_STATE, hostTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
  "GET /api/history/trends-prefs": { rev: 0, soundMetric: null },
  "GET /api/history/milestones": [],
  "GET /api/service-timeline": () => server.timelines(),
  "GET /api/service-timeline/:key": (req) => server.record(decodeURIComponent(req.path.split("/").at(-1)!)),
  // A finished record comes without its samples; one still recording keeps them.
  "GET /api/attendance/history?summary": () => server.attendanceList().map((record) => (record.endedAt === null ? record : without(record, "samples"))),
  "GET /api/attendance/history/:key": (req) => server.attendance(decodeURIComponent(req.path.split("/").at(-1)!)),
  "GET /api/attendance/history/current": () => server.attendance(KEY),
  "GET /api/spl/history/current": () => spl(),
  "GET /api/spl/history/:key": (req) => req.path.endsWith(encodeURIComponent(KEY)) ? server.spl() : null,
  "GET /api/spl/summary": [],
  "GET /api/spl/history/:key/series?bucketSec&metric": () => reply(404, { error: "no raw SPL rows for this service" }),
  [SESSIONS]: () => server.sessions(),
  "GET /api/baptism/lane?serviceKey": () => server.lane(),
  "POST /api/history/item-times": (req) => saveTimes(req.body),
  [MERGE]: { ok: true, merged: ["timeline", "attendance"], moved: [], archivesMoved: true, itemTimeEditsDropped: [], ownItemTimeEditsDropped: [], readersNotTold: [] },
});

function setServer(overrides: Partial<typeof defaults> = {}) {
  server = { ...defaults, ...overrides };
  net.requests.length = 0;
}

// The route names `summary`, not its value; the server sends every sample of every record without "1".
afterEach(() => {
  for (const read of net.sent("GET /api/attendance/history?summary")) assert.equal(read.query.get("summary"), "1", "the list read must ask for the summaries");
});

const { render, fireEvent } = await appProviders();
const { RouterContextProvider } = await import("@tanstack/react-router");
const { ServiceHistorySection } = await import("./service-history-section.js");

after(teardown);

const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();

// A real (memory-history) router carrying /history/manage (where this page
// itself lives, so useSelectedServiceKey's own navigation has somewhere real
// to resolve) and /baptism (the Baptisms card's "Open in Baptisms" link) — the
// same mechanism past-sessions.test.tsx uses for its own cross-link, so the
// rendered href is AppLink/Link's real resolution, never a hand-built string
// compared against itself. Only the ONE test that needs a real destination
// for that link asks for this; every other test keeps rendering with no
// router at all, exactly as before.

async function openTheService(opts: { router?: ReturnType<typeof routerWithBaptismDestination> } = {}) {
  const view = render(
    opts.router ? (
      <RouterContextProvider router={opts.router}>
        <ServiceHistorySection />
      </RouterContextProvider>
    ) : (
      <ServiceHistorySection />
    ),
  );
  await settle();
  const row = await eventually(() => {
    const found = [...view.container.querySelectorAll("button")].find((b) => text(b).includes("Evening"));
    assert.ok(found, "the service row never rendered");
    return found;
  });
  fireEvent.click(row);
  await settle();
  // The service page is up once its header is; its own reads follow.
  await eventually(() => assert.ok(view.container.querySelector('[data-testid="history-service-header"]'), "the service never opened"));
  await settle();
  await settle();
  return view;
}

describe("the History service page", () => {
  // The page's clock is pinned to the fixture's day (pinPageClock): a live chart
  // runs its axis to the clock, and on the host's an axis back to this date grew
  // slower to draw every day the suite ran.
  beforeEach(() => pinPageClock(Date.parse(iso("21:00:00"))));

  test("composes a header and three cards, in the nav's order", async () => {
    setServer();
    const view = await openTheService();

    assert.equal(view.container.querySelector(String.raw`[data-testid="history-service-header"]`) != null, true, "no header");

    // The anchors and the cards are matched by walking the DOM in order, so a
    // card renamed on one side alone fails here rather than 404-ing silently on
    // a click nobody tests.
    const navTargets = [...view.container.querySelectorAll('[data-testid="history-service-header"] nav a')]
      .map((a) => (a as HTMLAnchorElement).getAttribute("href")!.slice(1));
    const cardIds = [...view.container.querySelectorAll("section[id]")].map((s) => s.id);
    assert.deepEqual(navTargets, ["history-rundown", "history-attendance", "history-sound"]);
    assert.deepEqual(cardIds, navTargets, "every nav link must land on a card that exists, in page order");

    for (const id of navTargets) {
      const card = view.container.querySelector<HTMLElement>(`#${id}`)!;
      assert.match(card.className, /su-card/, `${id} must be a card`);
      // NO scroll margin of its own. What clears the sticky header is the
      // scrolling pane's scroll PADDING (shell.tsx, guarded in
      // page-scroll-reset.test.tsx), which also covers the things nobody would
      // put a margin on. Both at once add up and land a jump a header's height
      // too low — which is what a margin reappearing here would mean.
      assert.equal(
        card.style.scrollMarginTop,
        "",
        `${id} must not add a scroll margin on top of the pane's scroll padding`,
      );
    }
  });

  test("no figure the header shows is repeated anywhere else on the page", async () => {
    setServer();
    const view = await openTheService();

    // The four the tile grid above the rundown used to carry. They are the
    // whole reason this guard exists: the tiles and the header KPIs were the
    // same four numbers, and leaving both in place put each on screen twice.
    //
    // Peak attendance and Peak <metric> are NOT in this list on purpose — the
    // attendance and sound strips show their own, by design, and the header
    // summarises them.
    const kpiRow = view.container.querySelector('[data-testid="service-kpis"]')!;
    const rundownHeader = view.container.querySelector('[data-testid="rundown-header"]')!;
    for (const label of ["Started", "Planned", "Actual", "Avg overrun"]) {
      // Every element on the page whose OWN text is exactly the label, minus
      // the rundown table's column heading of the same word. A re-added tile
      // grid, or a second strip figure, lands here as a second hit.
      const hits = [...view.container.querySelectorAll("*")].filter(
        (el) => text(el) === label && el.children.length === 0 && !rundownHeader.contains(el),
      );
      assert.equal(hits.length, 1, `"${label}" appears ${hits.length} times outside the rundown header; it belongs in the KPI row alone`);
      assert.ok(kpiRow.contains(hits[0]), `"${label}" must be in the header's KPI row`);
    }
  });

  test("a record holding items that could not be read says how many, on its own card, beside the ones that could", async () => {
    setServer({
      record: () => ({ ...timeline(), unreadableItems: [{ at: 0, entry: null }] }),
      spl: () => ({ ...spl(), endedAt: iso("21:45:00"), unreadableItems: [{ at: 0, entry: null }, { at: 3, entry: "x" }] }),
    });
    const view = await openTheService();
    const said = (id: string) => [...view.container.querySelectorAll(`#${id} [role="alert"]`)].map(text);
    assert.deepEqual(said("history-rundown"), ["1 item could not be read. It is kept in the file."]);
    assert.deepEqual(said("history-sound"), ["2 items could not be read. They are kept in the file."]);
    assert.match(text(view.container.querySelector("#history-rundown")), /Welcome.*Worship/);
  });

  test("a record whose items all read says nothing about it", async () => {
    setServer();
    const view = await openTheService();
    assert.deepEqual([...view.container.querySelectorAll('[role="alert"]')].map(text), []);
  });

  test("Baptisms is a card between Rundown and Attendance, in the nav in the same order, with the chart and splits inline", async () => {
    setServer({ sessions: baptisms, lane: baptismLane });
    const view = await openTheService({ router: routerWithBaptismDestination() });

    const cards = [...view.container.querySelectorAll("section")].map((s) => s.getAttribute("aria-label"));
    assert.deepEqual(
      cards,
      ["Rundown", "Baptisms", "Attendance", "Sound"],
      "baptism timings explain the overrun in the table right above them",
    );
    // A service that HAS baptisms gains a nav entry, in the same order the
    // card actually sits in — a live one no longer means a stale entry
    // pointing nowhere, which is what the OLD "never in the nav" rule was
    // guarding against before per-person splits moved onto this page.
    const nav = [...view.container.querySelectorAll('[data-testid="history-service-header"] nav a')].map((a) => text(a));
    assert.deepEqual(nav, ["Rundown", "Baptisms", "Attendance", "Sound"]);

    const bap = [...view.container.querySelectorAll("section")].find((s) => s.getAttribute("aria-label") === "Baptisms")!;
    assert.match(bap.className, /su-card/);
    assert.match(text(bap), /Baptized/, "the stat strip");
    // The dead-end sentence this card replaced must never come back now that
    // it has something real to show instead.
    assert.doesNotMatch(text(bap), /Per-person splits are in the Baptisms tab/);
    // The per-person splits are INLINE now, not a link elsewhere.
    assert.match(text(bap), /Person 1/, "the per-person split table");
    assert.match(text(bap), /Testimony/);
    // The chart itself: an SVG carrying the same "Baptism session timeline"
    // label the live Session card's own SVG uses (SessionSvg is shared, not
    // copied — see session-chart.tsx).
    const svg = bap.querySelector('svg[aria-label="Baptism session timeline"]');
    assert.ok(svg, "expected the two-lane chart, read-only, inside the card");
    // "Open in Baptisms" replaces the dead end with a real link to the tab.
    const openLink = [...bap.querySelectorAll("a")].find((a) => text(a).includes("Open in Baptisms"));
    assert.ok(openLink, "expected an Open in Baptisms link");
    assert.equal(openLink!.getAttribute("href"), "/baptism");
  });

  test("the Baptisms card's six figures are the approved mockup's, computed for real", async () => {
    // A tailored fixture, not the shared timeline()/baptisms() pair: those
    // two do not overlap in time at all, which would leave Vs plan with
    // nothing to compare against and prove nothing about the happy path.
    //
    //   Session: 20:41:00–20:49:00 (8:00 wall clock)
    //   Person 1: testimony 2:00 (120s), baptism 1:00 (60s) — the longest
    //             person, 3:00 in all
    //   Person 2: testimony 1:00 (60s), baptism 1:30 (90s) — the longest
    //             baptism, which Longest must NOT pick
    //   Plan items the session's own window overlaps (clipToSession keeps
    //   anything with ANY overlap, at its own full planned length):
    //     Baptism Stories   20:40–20:44   planned 5:00 (300s)
    //     Great Are You Lord 20:44–20:50  planned 4:00 (240s)
    //   Planned total 9:00 (540s); segment 8:00 (480s) → Vs plan −1:00.
    const tlItems = [
      timelineItem({ itemId: "a", title: "Baptism Stories", sequence: 0, plannedLengthSec: 300, startedAt: iso("20:40:00"), endedAt: iso("20:44:00"), actualDurationSec: 240, counted: true }),
      timelineItem({ itemId: "b", title: "Great Are You Lord", sequence: 1, plannedLengthSec: 240, startedAt: iso("20:44:00"), endedAt: iso("20:50:00"), actualDurationSec: 360, counted: true }),
    ];
    const tl = { ...timeline(), items: tlItems };
    const session = baptismSession({
      id: "figs-1",
      startedAt: iso("20:41:00"),
      finishedAt: iso("20:49:00"),
      title: "Evening",
      serviceTypeId: "gathering",
      planId: "plan-1",
      serviceKey: KEY,
      people: [
        { testimonyMs: 120_000, baptizeMs: 60_000 },
        { testimonyMs: 60_000, baptizeMs: 90_000 },
      ],
    });
    setServer({ timelines: () => [tl], record: () => tl, sessions: () => [session] });
    const view = await openTheService({ router: routerWithBaptismDestination() });

    const bap = [...view.container.querySelectorAll("section")].find((s) => s.getAttribute("aria-label") === "Baptisms")!;
    assert.ok(bap, "expected the Baptisms card to render");
    function figure(label: string): { value: string; sub: string | null } {
      const labelSpan = [...bap.querySelectorAll("span")].find((s) => (s.textContent ?? "").trim() === label);
      assert.ok(labelSpan, `expected a "${label}" figure`);
      const valueSpan = labelSpan!.nextElementSibling;
      const subSpan = valueSpan?.nextElementSibling;
      const sub = subSpan && subSpan.tagName === "SPAN" ? (subSpan.textContent ?? "").trim() : null;
      return { value: (valueSpan?.textContent ?? "").trim(), sub };
    }

    assert.equal(figure("Baptized").value, "2");
    assert.equal(figure("Segment").value, "8:00");
    assert.equal(figure("Segment").sub, `${fmtTime(session.startedAt)}–${fmtTime(session.finishedAt)}`);
    assert.equal(figure("Testimony").value, "3:00", "120s + 60s");
    assert.equal(figure("Testimony").sub, "avg 1:30", "180s over 2 people");
    assert.equal(figure("Baptism total").value, "2:30", "60s + 90s");
    assert.equal(figure("Baptism total").sub, "avg 1:15", "150s over 2 baptized");
    assert.equal(figure("Longest").value, "3:00", "testimony plus baptism, not the longest baptism alone");
    assert.equal(figure("Longest").sub, "person 1");
    assert.equal(figure("Vs plan").value, "−1:00", "480s segment vs 540s planned");
    assert.equal(figure("Vs plan").sub, "9:00 planned");
  });

  // The page passes its OWN det.items into HistorySessionChart — session-chart.tsx
  // takes them as a prop rather than fetching its own copy (see that file's own
  // "used to fetch its own plan items once per serviceKey" test), so nothing here
  // proves the wiring unless it goes through THIS page's state, edited through
  // the page's own Edit times flow, not a component rerender the page never
  // triggers on its own.
  test("the Baptisms card's chart plan lane draws this page's own items, and follows an item-time edit", async () => {
    // A tailored fixture: the shared timeline()/baptisms() pair's session and
    // item windows never overlap at all (see the six-figures test's own
    // comment above), so neither would put anything in the plan lane.
    let tl: ServiceTimeline = {
      ...timeline(),
      items: [
        timelineItem({ itemId: "song", title: "Baptism Song", sequence: 0, plannedLengthSec: 300, startedAt: iso("20:41:00"), endedAt: iso("20:46:00"), actualDurationSec: 300, counted: true }),
      ],
    };
    const laneSession = baptismSession({
      id: "b-plan-lane",
      startedAt: iso("20:41:00"),
      finishedAt: iso("20:49:00"),
      title: "Evening",
      serviceTypeId: "gathering",
      planId: "plan-1",
      serviceKey: KEY,
      people: [{ testimonyMs: 120_000, baptizeMs: 60_000 }],
    });
    setServer({
      timelines: () => [tl],
      record: () => tl,
      sessions: () => [laneSession],
      // One span inside the session's window makes the chart visible.
      lane: () => ({ spans: [{ kind: "testimony", person: 1, startedAt: iso("20:41:30"), endedAt: iso("20:43:00") }] }),
    });
    saveTimes = (request) => {
      const body = request as { itemId: string; sequence: number; startedAt?: string | null; endedAt?: string | null };
      tl = {
        ...tl,
        itemTimeEdits: [{ itemId: body.itemId, sequence: body.sequence, startedAt: body.startedAt ?? undefined, endedAt: body.endedAt ?? undefined, editedAt: iso("21:00:00") }],
        items: tl.items.map((item) => {
          if (item.itemId !== body.itemId || item.sequence !== body.sequence) return item;
          const startedAt = body.startedAt ?? item.startedAt;
          const endedAt = body.endedAt ?? item.endedAt;
          return {
            ...item,
            startedAt,
            endedAt,
            actualDurationSec: endedAt == null ? null : (Date.parse(endedAt) - Date.parse(startedAt)) / 1_000,
            editedFrom: { startedAt: item.startedAt, endedAt: item.endedAt, actualDurationSec: item.actualDurationSec },
          };
        }),
      };
      return tl;
    };
    const view = await openTheService({ router: routerWithBaptismDestination() });

    const bap = [...view.container.querySelectorAll("section")].find((s) => s.getAttribute("aria-label") === "Baptisms")!;
    assert.ok(bap, "expected the Baptisms card to render");
    const rectX = () => bap.querySelector("[data-plan-segment] rect")?.getAttribute("x");
    const before = rectX();
    assert.ok(before, "expected the page's own item to draw a plan segment in the chart, not an empty items=[] wiring");

    const editBtn = [...view.container.querySelectorAll('[data-testid="history-actions"] button')].find((b) => text(b) === "Edit times")!;
    assert.ok(editBtn, "expected the Edit times action");
    fireEvent.click(editBtn);
    await settle();

    const started = view.container.querySelector('input[aria-label="Started — Baptism Song"]') as HTMLInputElement | null;
    assert.ok(started, "expected the item's own Started field once Edit times is on");
    fireEvent.change(started!, { target: { value: "20:44:00" } });
    await settle();

    const saveItemBtn = [...view.container.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Save times — Baptism Song");
    assert.ok(saveItemBtn, "expected the item's own Save button once its field is dirty");
    fireEvent.click(saveItemBtn!);
    await settle();
    await settle();

    // The route names `serviceKey`, not its value; the server answers 400 to a lane read for no service.
    assert.deepEqual(
      [...new Set(net.sent("GET /api/baptism/lane?serviceKey").map((read) => read.query.get("serviceKey")))],
      [KEY],
      "the lane read must name this page's own service",
    );
    assert.notEqual(
      rectX(),
      before,
      "the Baptisms card's chart must move its plan lane to the edited item time immediately, without a reload",
    );
  });

  test("Vs plan says the plan has no lengths rather than pretending they are zero", async () => {
    const tlItems = [
      timelineItem({ itemId: "a", title: "Baptism Stories", sequence: 0, plannedLengthSec: null, startedAt: iso("20:40:00"), endedAt: iso("20:50:00"), actualDurationSec: 600, counted: true }),
    ];
    const tl = { ...timeline(), items: tlItems };
    const session = baptismSession({
      id: "figs-2",
      startedAt: iso("20:41:00"),
      finishedAt: iso("20:49:00"),
      title: "Evening",
      serviceTypeId: "gathering",
      planId: "plan-1",
      serviceKey: KEY,
      people: [{ testimonyMs: 60_000, baptizeMs: 30_000 }],
    });
    setServer({ timelines: () => [tl], record: () => tl, sessions: () => [session] });
    const view = await openTheService({ router: routerWithBaptismDestination() });

    const bap = [...view.container.querySelectorAll("section")].find((s) => s.getAttribute("aria-label") === "Baptisms")!;
    const labelSpan = [...bap.querySelectorAll("span")].find((s) => (s.textContent ?? "").trim() === "Vs plan")!;
    const valueSpan = labelSpan.nextElementSibling;
    const subSpan = valueSpan?.nextElementSibling;
    assert.equal((valueSpan?.textContent ?? "").trim(), "—", "no planned length anywhere the session spans");
    assert.equal((subSpan?.textContent ?? "").trim(), "the plan has no lengths to compare against");
  });

  test("a baptism-free service has no Baptisms card at all, and no nav entry for it", async () => {
    setServer();
    const view = await openTheService();
    assert.deepEqual(
      [...view.container.querySelectorAll("section")].map((s) => s.getAttribute("aria-label")),
      ["Rundown", "Attendance", "Sound"],
    );
    const nav = [...view.container.querySelectorAll('[data-testid="history-service-header"] nav a')].map((a) => text(a));
    assert.deepEqual(nav, ["Rundown", "Attendance", "Sound"], "no Baptisms entry when the service has none");
  });

  test("a session finished after the page mounted still shows once its own service is opened", async () => {
    // The page's baptisms list is fetched once, for the whole page, on mount —
    // stale the moment a session finishes anywhere on this page's own life:
    // answering [] on mount and only a real session afterward, the same shape
    // a page left open through a live baptism session actually sees.
    setServer({ sessions: () => sessionReads() === 1 ? [] : baptisms(), lane: baptismLane });
    const view = await openTheService({ router: routerWithBaptismDestination() });

    assert.ok(sessionReads() >= 2, `expected selecting the service to refetch baptisms (only [] on mount otherwise); saw ${sessionReads()} call(s)`);
    assert.deepEqual(
      [...view.container.querySelectorAll("section")].map((s) => s.getAttribute("aria-label")),
      ["Rundown", "Baptisms", "Attendance", "Sound"],
      "the just-finished session's own card must show without a page reload",
    );
  });

  test("a live baptism:state push for the OPEN service refetches its sessions", async () => {
    setServer({ sessions: baptisms, lane: baptismLane });
    await openTheService({ router: routerWithBaptismDestination() });
    const before = sessionReads();

    FakeEventSource.last!.push("baptism:state", { finishedAt: iso("20:52:00"), saveErrors: null });
    await settle();
    await settle();

    assert.ok(sessionReads() > before, `expected a live baptism:state push to refetch this page's own sessions; calls stayed at ${sessionReads()}`);
  });

  test("a live baptism:rebuilt push for the OPEN service refetches its sessions", async () => {
    setServer({ sessions: baptisms, lane: baptismLane });
    await openTheService({ router: routerWithBaptismDestination() });
    const before = sessionReads();

    FakeEventSource.last!.push("baptism:rebuilt", { serviceKey: KEY, ids: ["b1"] });
    await settle();
    await settle();

    assert.ok(sessionReads() > before, `expected a live baptism:rebuilt push to refetch this page's own sessions; calls stayed at ${sessionReads()}`);
  });

  test("the arriving page speaks the same vocabulary as a service's page", async () => {
    // Attendance is recording, the first plan item has not gone live, so there
    // is no timeline record — no rundown, no KPIs, no report. This page kept a
    // red LIVE badge, an "Audio (SPL)" heading and border-t dividers long after
    // the service page moved to a green `recording` pill, "Sound" and cards.
    setServer({ timelines: () => [], record: () => null });
    const view = render(<ServiceHistorySection />);
    await settle();
    await settle();
    const row = [...view.container.querySelectorAll("button")].find((b) => text(b).includes("Evening"));
    assert.ok(row, "the arriving row never rendered");
    fireEvent.click(row!);
    await settle();
    await settle();
    await settle();

    // `!= null`, not the node: node:test renders the actual value into its
    // diff, and a jsdom element walks the whole DOM graph until the runner is
    // SIGKILLed — a red guard that reports nothing at all.
    assert.equal(
      view.container.querySelector('[data-testid="history-service-header"]') != null,
      false,
      "no rundown and no KPIs, so this is not the service header",
    );
    assert.deepEqual(
      [...view.container.querySelectorAll("section")].map((s) => s.getAttribute("aria-label")),
      ["Attendance", "Sound"],
      "the two cards it shares with a service's page — and 'Sound', not 'Audio (SPL)'",
    );
    for (const s of view.container.querySelectorAll("section")) assert.match(s.className, /su-card/);
  });

  test("the arriving page says recording with the same pill", async () => {
    const open: ServiceAttendance = { ...attendance(), serviceStartedAt: null, endedAt: null };
    setServer({ timelines: () => [], record: () => null, attendanceList: () => [open], attendance: () => open });
    const view = render(<ServiceHistorySection />);
    await settle();
    await settle();
    fireEvent.click([...view.container.querySelectorAll("button")].find((b) => text(b).includes("Evening"))!);
    await settle();
    await settle();
    await settle();

    const pill = view.container.querySelector('[data-testid="recording-pill"]');
    assert.equal(pill != null, true, "an open arrival ramp must say it is recording");
    assert.match(text(pill), /recording/);
    // The red LIVE badge is gone, not merely joined.
    assert.equal(/\bLIVE\b/.test(text(view.container.querySelector("section")?.parentElement ?? null)), false);
  });

  test("the header and the Attendance card agree about which number is which", async (t) => {
    setServer();
    // Entries is off by default in the Attendance card — the one figure this
    // test has to read off BOTH surfaces, so it is turned on the way an
    // operator turns it on, through the card's own preference entry.
    localStorage.setItem(
      "attendance:visibleMetrics",
      JSON.stringify(["occupancy", "avg", "markers", "peak", "lowest", "average", "samples", "entries"]),
    );
    t.after(() => localStorage.removeItem("attendance:visibleMetrics"));
    const view = await openTheService();

    // THE cross-check. Both surfaces quote peak-in-room and the cumulative door
    // count, and they had them swapped: the header said "Peak attendance 2,061 /
    // 1,196 in room" above a card saying "PEAK 1,196 / ENTRIES 2,061". Asserting
    // a literal on one side alone would not have caught it — the literal was
    // right for whichever side the author was looking at. This reads both.
    //
    // The header's label is "Peak in room" now, the All services row's own words
    // for the same figure, so one number has one name wherever it appears.
    const figures = (root: Element) =>
      new Map(
        [...root.querySelectorAll("[data-history-strip] > div")].map((d) => [
          (d.children[0]?.textContent ?? "").trim().toLowerCase(),
          (d.children[1]?.textContent ?? "").trim(),
        ]),
      );
    const header = figures(view.container.querySelector('[data-testid="service-kpis"]')!);
    const card = figures(view.container.querySelector("#history-attendance")!);

    assert.equal(card.get("peak"), "1,196", "the Attendance card's own peak (fixture check)");
    // 1,727, not the 2,061 the door count reaches once the taper is counted in.
    // Entries means people who came in DURING the service; the fixture's last
    // sample is `phase: "post"` and carries 2,061 precisely so a derivation
    // that runs on past the end shows up here.
    assert.equal(card.get("entries"), "1,727", "the Attendance card's own entries (fixture check)");
    assert.equal(
      header.get("peak in room"),
      card.get("peak"),
      "the header's Peak in room must be the same number the card calls Peak",
    );
    const headerSub = new Map(
      [...view.container.querySelectorAll('[data-testid="service-kpis"] [data-history-strip] > div')].map((d) => [
        (d.children[0]?.textContent ?? "").trim().toLowerCase(),
        (d.children[2]?.textContent ?? "").trim(),
      ]),
    );
    assert.equal(
      headerSub.get("peak in room"),
      `${card.get("entries")} entries`,
      `the header's entries line must be the card's Entries figure; header subs were ${JSON.stringify([...headerSub])}`,
    );
  });

  test("the pasted report quotes the same three numbers the Attendance card does", async () => {
    // The report is the one surface an operator sends to somebody who cannot
    // see the screen, so a figure it disagrees with the app about is the worst
    // place for one. All three on its attendance line had drifted from the
    // card: peak and entries were swapped, and the average was taken over EVERY
    // sample — which is the bug `averageOccupancy` was written to fix, left
    // behind in this copy. On one recorded service it printed "Avg in-room 781"
    // for a service whose Lowest was 933.
    const { buildReport } = await import("./service-history-section.js");
    const { averageOccupancy } = await import("./attendance-history-section.js");
    const rec = attendance();
    const line = buildReport(timeline(), rec, null)
      .split("\n")
      .find((l) => l.startsWith("Peak attendance"));
    assert.ok(line, "the report has no attendance line");

    assert.equal(
      line,
      `Peak attendance ${rec.peakOccupancy.toLocaleString()} · Entries ${rec.peakAttendance.toLocaleString()} · Avg in-room ${averageOccupancy(rec)!.toLocaleString()}`,
      "every figure on the report's attendance line must be the one the app shows",
    );
    // And the thing that makes a wrong average obvious at a glance: a mean of
    // the in-room count cannot be under the lowest in-room count recorded.
    assert.ok(
      averageOccupancy(rec)! >= rec.minOccupancy!,
      `an average below the recorded low is not an average of the service: ${averageOccupancy(rec)} < ${rec.minOccupancy}`,
    );
  });

  // fmtDur(0) prints "0:00" for a real instant, false for a testimony or
  // baptism average that never happened at all. A grouped Finish during the
  // testimonies is a real, common session: real testimony time, nobody
  // baptized.
  test("the pasted report dashes an average whose baptism (or testimony) never happened, never '0:00'", async () => {
    const { buildReport } = await import("./service-history-section.js");
    const nobodyBaptized = [
      baptismSession({
        id: "b-nobody",
        startedAt: iso("20:45:00"),
        finishedAt: iso("20:47:00"),
        title: "Evening",
        serviceTypeId: "gathering",
        planId: "plan-1",
        serviceKey: KEY,
        people: [{ testimonyMs: 60_000, baptizeMs: 0 }, { testimonyMs: 50_000, baptizeMs: 0 }],
      }),
    ];
    const lines = buildReport(timeline(), null, null, nobodyBaptized).split("\n");
    assert.equal(
      lines.find((l) => l.startsWith("baptism ")),
      "baptism 0:00 (avg —)",
      "the total is a real 0:00 (nobody baptized); the AVERAGE must not also claim a baptism took no time",
    );
    assert.equal(
      lines.find((l) => l.startsWith("testimony ")),
      "testimony 1:50 (avg 0:55)",
      "testimony DID happen — this real average must not dash just because nobody was baptized",
    );
  });

  test("historyBaptismFigures dashes Testimony/Baptism total's own average the same way, for the same reason", async () => {
    const { historyBaptismFigures } = await import("./service-history-section.js");
    const nobodyBaptized = [
      baptismSession({
        id: "b-nobody",
        startedAt: iso("20:45:00"),
        finishedAt: iso("20:47:00"),
        title: "Evening",
        serviceTypeId: "gathering",
        planId: "plan-1",
        serviceKey: KEY,
        people: [{ testimonyMs: 60_000, baptizeMs: 0 }],
      }),
    ];
    const figs = historyBaptismFigures(nobodyBaptized, []);
    assert.equal(figs.find((f) => f.key === "baptism")?.sub, "avg —");
    assert.equal(figs.find((f) => f.key === "testimony")?.sub, "avg 1:00");
  });

  // Same code on main. mergeServiceRecords deletes the source's attendance record and
  // announces it on attendance:removed (history-edit.ts, deleteAnnounced), but doMerge
  // called only reload() (the timeline list), so the source's stale entry sat in attList
  // until that push arrived. It then resurrected itself as an attendance-only "no items
  // recorded" row (and an extra Trends point) the instant `rows` recomputed. This test
  // sends no push, as a page that missed it would: the row must go on the merge alone.
  test("merging a mis-split service clears the source's row everywhere, not just from the timeline list", async () => {
    const SOURCE_KEY = "gathering:plan-2:early";
    const sourceTimeline = () =>
      timelineRecord({
        serviceKey: SOURCE_KEY,
        serviceTypeId: "gathering",
        serviceTypeName: "Weekend",
        planId: "plan-2",
        planTitle: "Early Service",
        seriesTitle: "Kickoff",
        serviceDate: DAY,
        serviceTimeId: "early",
        serviceTimeStartsAt: iso("18:00:00"),
        startedAt: iso("18:00:00"),
        endedAt: iso("18:30:00"),
        items: [
          timelineItem({ itemId: "x", title: "Welcome", sequence: 0, plannedLengthSec: 300, startedAt: iso("18:00:00"), endedAt: iso("18:05:00"), actualDurationSec: 300 }),
        ],
      });
    const sourceAttendance = () =>
      attendanceRecord({
        serviceKey: SOURCE_KEY, serviceTypeId: "gathering", serviceDate: DAY, planTitle: "Early Service",
        serviceTimeStartsAt: iso("18:00:00"), startedAt: iso("18:00:00"), serviceStartedAt: iso("18:00:00"), endedAt: iso("18:30:00"),
        peakAttendance: 50, peakOccupancy: 40, minOccupancy: 10, totalAttendance: 50,
        lastAttendance: 50, lastOccupancy: 10, attendanceBaseline: 0,
        samples: [{ t: iso("18:05:00"), attendance: 50, occupancy: 40 }],
      });

    setServer({
      timelines: () => net.sent(MERGE).length ? [timeline()] : [timeline(), sourceTimeline()],
      record: (key) => key === SOURCE_KEY ? sourceTimeline() : timeline(),
      attendanceList: () => net.sent(MERGE).length ? [attendance()] : [attendance(), sourceAttendance()],
      attendance: (key) => key === SOURCE_KEY ? sourceAttendance() : attendance(),
    });

    const view = render(<ServiceHistorySection />);
    await settle();
    await settle();
    await settle();

    const sourceRow = [...view.container.querySelectorAll("button")].find((b) => text(b).includes("Early Service"));
    assert.ok(sourceRow, "sanity: the source service's own row must render before the merge");
    fireEvent.click(sourceRow!);
    await settle();
    await settle();

    const mergeBtn = [...document.body.querySelectorAll("button")].find((b) => text(b).includes("Merge…"));
    assert.ok(mergeBtn, "expected the Merge action — two same-day recordings must offer it");
    fireEvent.click(mergeBtn!);
    await settle();

    const select = document.querySelector("select") as HTMLSelectElement;
    assert.ok(select, "expected the merge-target picker");
    fireEvent.change(select, { target: { value: KEY } });
    await settle();

    const startMerge = [...document.body.querySelectorAll("button")].find((b) => text(b) === "Merge + delete this");
    assert.ok(startMerge, "expected the panel's own Merge + delete this action");
    fireEvent.click(startMerge!);
    await settle();

    const dialog = document.querySelector('[role="alertdialog"]');
    assert.ok(dialog, "expected the shared confirm dialog to open");
    const confirmBtn = [...dialog!.querySelectorAll("button")].find((b) => text(b) === "Merge + delete this");
    assert.ok(confirmBtn, "expected the dialog's own confirm action");
    fireEvent.click(confirmBtn!);
    await settle();
    await settle();
    await settle();

    // doMerge jumps straight to the TARGET's own detail view (setSelectedKey),
    // which replaces the all-services list entirely — the ghost row lives in
    // THAT list, not the detail page, so it can only be seen by going back to it.
    const back = [...document.body.querySelectorAll("button")].find((b) => text(b).includes("All services"));
    assert.ok(back, "expected the '← All services' back action after the merge lands on the target's page");
    fireEvent.click(back!);
    await settle();
    await settle();

    assert.equal(
      [...document.body.querySelectorAll("button")].some((b) => text(b).includes("Early Service")),
      false,
      "the merged-away source must not resurrect itself as an attendance-only ghost row",
    );
  });

  test("the header's KPI row is not a live region; a chart strip is", async () => {
    setServer();
    const view = await openTheService();

    // `announce={false}` on the header, default on the charts. The header's
    // figures tick every second while a service records, and a polite live
    // region there reads all six out on every tick; a chart strip's whole job
    // is to answer "what is under the cursor" and must be announced. Dropping
    // the flag is silent — the page looks identical.
    const header = view.container.querySelector('[data-testid="service-kpis"] [data-history-strip]')!;
    assert.equal(header.getAttribute("role"), null, "the KPI row must not announce on every tick");
    assert.equal(header.getAttribute("aria-live"), null);

    const chart = view.container.querySelector('#history-attendance [data-history-strip]')!;
    assert.equal(chart.getAttribute("role"), "status", "a chart strip is the section's live readout");
    assert.equal(chart.getAttribute("aria-live"), "polite");
  });

  test("the header's actions are reachable in order, and the nav links are real anchors", async () => {
    setServer();
    const view = await openTheService();

    // Nothing here is taken out of the tab order or given a positive tabIndex —
    // an action group reached by keyboard in a different order than it reads is
    // worse than one that is not reachable at all.
    const actions = [...view.container.querySelectorAll('[data-testid="history-actions"] button')];
    assert.deepEqual(actions.map((b) => text(b)), ["Edit times", "Copy report", "Rebuild from raw", "Delete"]);
    for (const b of actions) {
      assert.equal(b.getAttribute("tabindex"), null, `${text(b)} must keep the document's own tab order`);
      assert.equal((b as HTMLButtonElement).disabled, false);
    }

    // Anchors, not buttons with a scroll handler: they work with the keyboard,
    // with middle-click, and with JavaScript still parsing.
    const links = [...view.container.querySelectorAll('[data-testid="history-service-header"] nav a')];
    assert.equal(links.length, 3);
    for (const a of links) assert.match((a as HTMLAnchorElement).getAttribute("href") ?? "", /^#history-/);
  });
});
