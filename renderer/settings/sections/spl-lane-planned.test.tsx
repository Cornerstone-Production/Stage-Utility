// The SOUND chart's lane says what an item was PLANNED to run.
//
// The sound record does not carry a planned length — `SplItemHistory` is a
// title, a sequence and per-metric stats — so the section has to take it from
// the TIMELINE record beside it. It did not: it passed `plannedSec: null` for
// every segment, and the strip's PLANNED figure read "—" on the sound chart
// while the identical lane on the attendance chart filled it in.
//
// Driven through the real component and the real chart, not over a helper: the
// bug was a literal `null` at the call site, and a test over a lookup map would
// have stayed green with that literal still in place.
//
// NOT tested here, because jsdom lays nothing out: that the segment is where
// the pointer thinks it is at a real width, or that the strip's 20px value is
// 20px. Both were driven in a browser.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { eventually, installRenderDom, mountInAct, settle as sharedSettle } from "../../test-dom.js";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { older, olderItem, splItem, splRecord, timelineRecord } from "@main/services/fixtures/history-records";

const teardown = installRenderDom();

// jsdom measures every box as 0 and the chart refuses to map a pointer against
// a zero-width box, so a hover would never register. Give it one.
const SVG_W = 640;
const SVG_H = 217;
Object.defineProperty(Element.prototype, "getBoundingClientRect", {
  configurable: true,
  value() {
    return { left: 0, top: 0, right: SVG_W, bottom: SVG_H, width: SVG_W, height: SVG_H, x: 0, y: 0, toJSON() {} };
  },
});

const { render, cleanup, fireEvent } = await import("@testing-library/react");
const React = await import("react");
const { SplDetailOnPage } = await import("../../test-fixtures/spl-detail.js");

const T0 = Date.parse("2026-09-17T20:15:00.000Z");
const MIN = 60_000;

/** The plan. `plannedLengthSec` lives HERE and nowhere else. Its item is not marked
 *  pre-service, as an older install's: this card's fallback for that is
 *  spl-history-section.tsx:316. The record fields left to the builder (serviceTypeName,
 *  openingItemId, pacingResetAt, and endedAt, read only for a running item) are read by
 *  nothing this card draws: service-window.ts:39. */
const TIMELINE = older(
  timelineRecord({
    serviceKey: "1:2:3",
    items: [
      olderItem({
        itemId: "b",
        title: "Message",
        sequence: 0,
        plannedLengthSec: 1800,
        startedAt: new Date(T0).toISOString(),
        endedAt: new Date(T0 + 40 * MIN).toISOString(),
        actualDurationSec: 2400,
      }),
    ],
  }),
);

// serviceTypeName and openingItemId are left to the builder, and so are the item's itemType
// and the metric's own fields: nothing this card draws reads them.
const SPL = splRecord({
  serviceKey: "1:2:3",
  serviceTypeId: "1",
  planId: "2",
  planTitle: "Night of Worship",
  seriesTitle: null,
  serviceDate: "2026-09-17",
  serviceTimeId: "3",
  serviceTimeStartsAt: new Date(T0).toISOString(),
  meterId: "m1",
  metricKey: "LAeq",
  startedAt: new Date(T0).toISOString(),
  endedAt: new Date(T0 + 60 * MIN).toISOString(),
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
      endedAt: new Date(T0 + 40 * MIN).toISOString(),
    }),
  ],
});

/** The 404 an old record gets, which is the per-item fallback path — the lane
 *  draws either way, and the fallback needs no series fixture. */
fakeNetwork({
  "GET /api/spl/history/1%3A2%3A3/series?bucketSec&metric": () => reply(404, {}),
});

const flushReact = () => sharedSettle({ turns: 10 });

afterEach(cleanup);
after(async () => {
  cleanup();
  await flushReact();
  teardown();
});

test("hovering a sound lane segment reads the item's PLANNED length off the timeline", async () => {
  await mountInAct(
    render,
    React.createElement(SplDetailOnPage, { detail: SPL, timeline: TIMELINE }),
  );
  // By its label, NOT `querySelector("svg")` — the strip's Customize trigger
  // is a lucide icon, so the first svg on the page is a glyph. The chart draws
  // once the series read has answered (here, with a 404).
  const svg = await eventually(() => {
    const found = document.querySelector("svg[role='img']") as SVGSVGElement;
    assert.ok(found, "the sound chart did not render");
    return found;
  });
  await eventually(() => assert.equal(document.querySelectorAll("[data-lane-segment]").length, 1, "the lane drew no segment"));

  // A third across is inside the Message item (it runs the first two thirds of
  // the domain); y in the lane's service row, under the plot.
  fireEvent.pointerMove(svg, { clientX: SVG_W / 3, clientY: 205 });
  const strip = document.querySelector("[data-history-strip]") as HTMLElement;
  assert.equal(strip.dataset.historyStrip, "hover", `the lane hover did not register: ${strip.textContent}`);
  assert.ok(strip.textContent?.includes("Message"), strip.textContent ?? "");
  assert.ok(strip.textContent?.includes("Planned"), strip.textContent ?? "");
  // 1800s. "—" here is the bug: a null planned length on every sound segment.
  assert.ok(strip.textContent?.includes("30:00"), `PLANNED did not fill in: ${strip.textContent}`);
});
