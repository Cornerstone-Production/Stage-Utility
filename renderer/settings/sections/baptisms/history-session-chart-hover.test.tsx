// Hovering a past session's chart highlights the segment under the pointer, clears on
// leave, and stays within that session's own chart (each PastSessionChart owns its hover).

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, settle, unmountAndTeardown } from "../../../test-dom.js";
import { ok } from "../../../test-fixtures/fetch-log.js";

const teardown = installRenderDom();

// jsdom's getBoundingClientRect is all zeros and onMove bails on a zero-width box.
const SVG_W = 640;
Object.defineProperty(Element.prototype, "getBoundingClientRect", {
  configurable: true,
  value() {
    return { left: 0, top: 0, right: SVG_W, bottom: 217, width: SVG_W, height: 217, x: 0, y: 0, toJSON() {} };
  },
});

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { HistorySessionChart } = await import("./session-chart.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const KEY = "st1:plan1:hover";

function session(id: string, startedAt: string, finishedAt: string): BaptismSession {
  return {
    id,
    startedAt,
    finishedAt,
    title: "Sunday Gathering",
    serviceTypeId: "st1",
    planId: "plan1",
    serviceKey: KEY,
    people: [{ testimonyMs: 120_000, baptizeMs: 60_000 }],
  };
}

const SPANS = [
  { kind: "testimony", person: 1, startedAt: "2026-09-20T15:00:00.000Z", endedAt: "2026-09-20T15:04:00.000Z" },
  { kind: "baptism", person: 1, startedAt: "2026-09-20T15:04:00.000Z", endedAt: "2026-09-20T15:05:00.000Z" },
  { kind: "testimony", person: 1, startedAt: "2026-09-20T15:20:00.000Z", endedAt: "2026-09-20T15:24:00.000Z" },
  { kind: "baptism", person: 1, startedAt: "2026-09-20T15:24:00.000Z", endedAt: "2026-09-20T15:25:00.000Z" },
];

async function mount() {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string) =>
    String(input).includes("/api/baptism/lane") ? ok({ spans: SPANS }) : ok({})) as unknown as typeof fetch;
  try {
    render(
      React.createElement(HistorySessionChart, {
        serviceKey: KEY,
        sessions: [
          session("b1", "2026-09-20T15:00:00.000Z", "2026-09-20T15:05:00.000Z"),
          session("b2", "2026-09-20T15:20:00.000Z", "2026-09-20T15:25:00.000Z"),
        ],
        items: [],
      }),
    );
    await settle();
    await settle();
  } finally {
    globalThis.fetch = realFetch;
  }
}

/** Segment ids whose rect carries the hover stroke. */
const hoveredSegments = () =>
  [...document.querySelectorAll("[data-timer-segment]")]
    .filter((g) => g.querySelector("rect")?.getAttribute("stroke") === "var(--color-accent)")
    .map((g) => g.getAttribute("data-timer-segment"));

test("hover highlights the segment under the pointer in that session's chart only, and leave clears it", async () => {
  await mount();
  const svgs = screen.getAllByRole("img", { name: /Baptism session timeline/i });
  assert.equal(svgs.length, 2);
  assert.deepEqual(hoveredSegments(), [], "nothing is hovered at rest");

  await act(async () => {
    fireEvent.pointerMove(svgs[0]!, { clientX: 100, clientY: 20 });
    await settle();
  });
  const first = hoveredSegments();
  assert.equal(first.length, 1, `expected one hovered segment, saw ${JSON.stringify(first)}`);
  assert.match(first[0]!, /^testimony-1-2026-09-20T15:00/, "the first session's own testimony segment");

  await act(async () => {
    fireEvent.pointerLeave(svgs[0]!);
    await settle();
  });
  assert.deepEqual(hoveredSegments(), [], "leaving clears the hover");

  await act(async () => {
    fireEvent.pointerMove(svgs[1]!, { clientX: 100, clientY: 20 });
    await settle();
  });
  const second = hoveredSegments();
  assert.equal(second.length, 1, "hovering session 2 highlights one segment, not one per chart");
  assert.match(second[0]!, /^testimony-1-2026-09-20T15:20/, "the second session's own segment");
});
