// recent-services-reads.test.tsx — Home's Recent services card, when History's
// reads fail.
//
// The card renders nothing until something has been recorded, and all three of
// its reads used to `.catch(() => set…([]))` — so a server that did not answer
// hid the card exactly as a church that had recorded nothing would. History's
// own copy of these reads was fixed for the same lie (see "Which of the three
// history loads FAILED" in service-history-section.tsx); this is the copy that
// fix did not reach.
//
// Driven through the real card with a stubbed fetch. NOTHING BELOW PASSES A DOM
// NODE AS AN ASSERT OPERAND — node:assert inspects `actual` to build its failure
// message, and inspecting a live jsdom element does not finish in any useful
// time. Every query is coerced to a boolean or a string first.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { alerts } from "../../test-fixtures/alerts.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { WEEKEND_ATTENDANCE } from "../../test-fixtures/weekend-attendance.js";

const teardown = installRenderDom();

const { render, screen, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { RecentServicesCard } = await import("./cards.js");
const { RouterContextProvider, createRootRoute, createRouter, createMemoryHistory } = await import("@tanstack/react-router");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

// The card's "Open History" is a router Link, which needs a router in context.
const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory({ initialEntries: ["/"] }) });
await router.load();

type Read = "timeline" | "attendance" | "spl";

let failing: Read[] = [];
const attendanceSummaries = WEEKEND_ATTENDANCE.map(({ samples: _samples, ...summary }) => summary);
let attendance: ServiceAttendanceSummary[] = [];
let held: Promise<void> | undefined;

function read(name: Read, body: unknown) {
  if (failing.includes(name)) throw new TypeError("fetch failed");
  return body;
}

const net = fakeNetwork({
  "GET /api/service-timeline": () => held ? held.then(() => []) : read("timeline", []),
  "GET /api/attendance/history?summary": () => read("attendance", attendance),
  "GET /api/spl/summary": () => read("spl", []),
});

afterEach(() => {
  failing = [];
  attendance = [];
  held = undefined;
  net.requests.length = 0;
});

const card = (showSpl: boolean, inPanel = false) =>
  React.createElement(
    RouterContextProvider as never,
    { router },
    React.createElement(RecentServicesCard, {
      state: { serviceTypeId: "st-1", serviceTypeName: "Weekend" } as StageState,
      showSpl,
      inPanel,
    }),
  );

async function mount(showSpl = true) {
  const view = render(card(showSpl));
  await settle();
  await settle();
  return view;
}

const loggedHistory = (logs: { tag: string; message: string }[], re: RegExp) =>
  logs.some((l) => l.tag === "history" && re.test(l.message));

test("history that could not be read shows the card saying so, rather than hiding it", async () => {
  failing = ["timeline", "attendance"];
  await mount();
  await eventually(() => assert.equal(!!screen.queryByText("Open History"), true, "the card must not vanish as if nothing were recorded"));
  await eventually(() => assert.match(alerts(), /Couldn't load the service timings and the attendance history/i));
  await eventually(() => assert.ok(loggedHistory(net.logs, /service timings/i), `expected a [history] line — got ${JSON.stringify(net.logs)}`));
  await eventually(() => assert.ok(loggedHistory(net.logs, /attendance history/i), `expected a [history] line — got ${JSON.stringify(net.logs)}`));
});

// Each of the two reads the card hides on, failing ALONE: either one is enough
// to keep the card, so the hide condition needs both terms.
for (const [read, words] of [["timeline", "the service timings"], ["attendance", "the attendance history"]] as const) {
  test(`only ${words} failing still shows the card, and names it`, async () => {
    failing = [read];
    await mount();
    await eventually(() => assert.equal(!!screen.queryByText("Open History"), true, "one failed read is enough to keep the card"));
    await eventually(() => assert.equal(alerts(), `Couldn't load ${words}.`));
  });
}

test("a sound summary that loads on a second try takes its note away", async () => {
  failing = ["spl"];
  attendance = attendanceSummaries;
  const view = await mount(true);
  await eventually(() => assert.match(alerts(), /Couldn't load the sound summary/i));
  // The operator turns the SPL trend line off and on again; this time it reads.
  failing.length = 0;
  view.rerender(card(false));
  await settle();
  view.rerender(card(true));
  await settle();
  await eventually(() => assert.equal(alerts(), "", "the read that failed has since succeeded"));
});

test("a sound summary that could not be read is named on a card that has figures", async () => {
  failing = ["spl"];
  attendance = attendanceSummaries;
  await mount();
  await eventually(() => assert.equal(!!screen.queryByText("Peak"), true, "the attendance figures still draw"));
  await eventually(() => assert.match(alerts(), /Couldn't load the sound summary/i));
  await eventually(() => assert.ok(loggedHistory(net.logs, /sound summary/i), `expected a [history] line — got ${JSON.stringify(net.logs)}`));
});

test("control: nothing recorded, and nothing failed, still renders no card at all", async () => {
  failing = [];
  const { container } = await mount();
  assert.equal(container.textContent, "", "an empty history keeps the card out of the way");
  assert.deepEqual(net.logs, []);
});

test("control: every read loads, the card draws its figures with no alert", async () => {
  failing = [];
  attendance = attendanceSummaries;
  await mount();
  await eventually(() => assert.equal(!!screen.queryByText("Peak"), true));
  assert.equal(alerts(), "");
  assert.deepEqual(net.logs, []);
});

test("an opened panel says it is loading, not that nothing is recorded, until History answers", async () => {
  let answer!: () => void;
  held = new Promise<void>((r) => (answer = r));
  try {
    render(card(false, true));
    await settle();
    assert.equal(!!screen.queryByText("No services recorded yet."), false, "said nothing is recorded before the read answered");
    assert.equal(!!screen.queryByText("Loading recent services."), true);
    answer();
    await eventually(() => assert.equal(!!screen.queryByText("No services recorded yet."), true));
  } finally {
    answer();
  }
});

test("the card asks the server for sound records only while it draws the sound line", async () => {
  attendance = attendanceSummaries;
  // The page reports the channels it wants 200 ms after they change.
  const wanted = async () => {
    await settle();
    await new Promise((r) => setTimeout(r, 400));
    const report = net.sent("POST /api/events/subscribe").at(-1)?.body as { channels: string[] } | undefined;
    return ["attendance:history", "spl:history"].filter((c) => report?.channels.includes(c));
  };
  const view = await mount(false);
  assert.deepEqual(await wanted(), ["attendance:history"]);
  view.rerender(card(true));
  assert.deepEqual(await wanted(), ["attendance:history", "spl:history"]);
});
