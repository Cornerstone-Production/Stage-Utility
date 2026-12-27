// people-graph-recorded-reads.test.tsx — the people graph's Recorded mode on a
// display, when a History read fails.
//
// Its three reads used to `.catch(() => [] / null)`, so a server that did not
// answer drew "no recorded data", which says the service recorded nothing. A
// failed curve read now says it could not load. A failed MARKERS read is only
// logged, on purpose: the curve still draws without them and says nothing
// false. That decision is only visible on a service with no curve, so the test
// that guards it uses one.
//
// Driven through ObjectContent, the path a display takes, with a stubbed fetch.
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND — node:assert inspects
// `actual` to build its failure message, and inspecting a live jsdom element
// does not finish in any useful time.

import { strict as assert } from "node:assert";
import { after, test, type TestContext } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { attendanceRecord, timelineRecord, without } from "@main/services/fixtures/history-records";
import { installRenderDom, settle, unmountAndTeardown } from "../test-dom.js";
import { appProviders } from "../test-fixtures/app-providers.js";
import { alerts } from "../test-fixtures/alerts.js";

const teardown = installRenderDom({ clientHeight: 300 });

const { render, screen, cleanup } = await appProviders();
const React = await import("react");
const { ObjectContent } = await import("./layout-renderer.js");
const { makeRenderCtx } = await import("./test-render-ctx.js");

after(() => unmountAndTeardown(cleanup, teardown));

const KEY = "st-1:plan-1:t1";
const RECORD = attendanceRecord({
  serviceKey: KEY,
  startedAt: "2026-09-20T15:00:00.000Z",
  serviceStartedAt: "2026-09-20T15:20:00.000Z",
  endedAt: "2026-09-20T16:15:00.000Z",
  samples: [
    { t: "2026-09-20T15:05:00.000Z", attendance: 10, occupancy: 120 },
    { t: "2026-09-20T15:20:00.000Z", attendance: 90, occupancy: 400 },
    { t: "2026-09-20T15:40:00.000Z", attendance: 150, occupancy: 520 },
  ],
});

type Read = "list" | "curve" | "markers";

/** The three reads, one of which may fail as a dead network does. */
function stubFetch(t: TestContext, failing: Read | null, record: unknown = RECORD) {
  const read = (name: Read, json: unknown) => {
    if (failing === name) throw new TypeError("fetch failed");
    return json;
  };
  return fakeNetwork(
    {
      // A finished record without its samples, as ?summary=1 sends it.
      "GET /api/attendance/history?summary": () => read("list", [{ ...RECORD, samples: undefined }]),
      "GET /api/attendance/history/:key": () => read("curve", record),
      "GET /api/service-timeline/:key": () => read("markers", timelineRecord({ serviceKey: KEY, items: [] })),
    },
    t,
  );
}

/** A recorded-mode graph with the kiosk toggle, which is the configuration that
 *  printed "no recorded data" for a failed read. */
async function mount(recordedServiceKey: string | null): Promise<void> {
  render(
    React.createElement(ObjectContent, {
      o: {
        id: "g1",
        x: 0,
        y: 0,
        w: 0.5,
        h: 0.5,
        z: 1,
        config: { type: "people-graph", source: "recorded", kioskToggle: true, recordedServiceKey },
        style: {},
      },
      ctx: makeRenderCtx({ interactive: true }),
    } as never),
  );
  await settle();
  await settle();
  await settle();
}

const logged = (logs: { tag: string; message: string }[], re: RegExp) =>
  logs.some((l) => l.tag === "history" && re.test(l.message));

test("a failed curve read says so, not 'no recorded data'", async (t) => {
  const net = stubFetch(t, "curve");
  await mount(KEY);
  assert.match(alerts(), /couldn't load the recorded service/i);
  assert.equal(!!screen.queryByText(/no recorded data/i), false, "the service recorded plenty; the read failed");
  assert.ok(logged(net.logs, /people graph/i), `expected a [history] line — got ${JSON.stringify(net.logs)}`);
  assert.deepEqual(net.sent("GET /api/attendance/history/:key").map((r) => r.path), [`/api/attendance/history/${encodeURIComponent(KEY)}`]);
});

test("a failed list read under Most recent says so too", async (t) => {
  const net = stubFetch(t, "list");
  await mount(null);
  assert.match(alerts(), /couldn't load the recorded service/i);
  assert.equal(!!screen.queryByText(/no recorded data/i), false);
  assert.ok(logged(net.logs, /recorded services/i), `expected a [history] line — got ${JSON.stringify(net.logs)}`);
  assert.equal(net.sent("GET /api/attendance/history?summary")[0]?.query.get("summary"), "1");
});

test("a failed markers read still draws the curve, and is logged rather than shown", async (t) => {
  const net = stubFetch(t, "markers");
  await mount(KEY);
  assert.equal(alerts(), "", "without markers the curve is still true");
  assert.equal(!!screen.queryByText(/no recorded data/i), false, "the curve drew");
  assert.ok(logged(net.logs, /plan items/i), `expected a [history] line — got ${JSON.stringify(net.logs)}`);
  assert.deepEqual(net.sent("GET /api/service-timeline/:key").map((r) => r.path), [`/api/service-timeline/${encodeURIComponent(KEY)}`]);
});

test("a failed markers read never marks the curve failed: an empty service still says 'no recorded data'", async (t) => {
  const net = stubFetch(t, "markers", { ...RECORD, samples: [] });
  await mount(KEY);
  assert.equal(!!screen.queryByText(/no recorded data/i), true, "the curve read succeeded and was empty");
  assert.equal(alerts(), "", "the markers are not what the display is about");
  assert.ok(logged(net.logs, /plan items/i), `expected a [history] line — got ${JSON.stringify(net.logs)}`);
});

test("control: a service with no samples says 'no recorded data', with no alert", async (t) => {
  const net = stubFetch(t, null, { ...RECORD, samples: [] });
  await mount(KEY);
  assert.equal(!!screen.queryByText(/no recorded data/i), true);
  assert.equal(alerts(), "");
  assert.deepEqual(net.logs, []);
});

/** The shaded parts of the plot: what came before the service, and after it. */
const shaded = () => document.querySelectorAll("svg rect").length;

test("the recorded curve shades the arrivals before the service started", async (t) => {
  stubFetch(t, null);
  await mount(KEY);
  assert.equal(document.querySelectorAll("svg polyline").length, 1, "the curve drew");
  assert.equal(shaded(), 1);
});

test("a record an older install kept, with no start of service, draws its curve and shades nothing", async (t) => {
  stubFetch(t, null, without(RECORD, "serviceStartedAt"));
  await mount(KEY);
  assert.equal(document.querySelectorAll("svg polyline").length, 1, "the curve drew");
  assert.equal(shaded(), 0);
});
