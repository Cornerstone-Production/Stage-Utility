// Home answers "is a service on?" once, for the grid and for the cards inside it.
//
// The grid (home-route.tsx) and the cards drawn through the layout renderer each
// computed the seconds to the start their own way: the grid kept a start that had
// passed, the renderer dropped it. Ten minutes past an undriven start one page drew
// the live-mood cards around a Needs attention card in the idle mood, and a Next
// service card on a live item read the ITEM's remaining time as "in 3:12".
//
// Driven through the real ObjectContent, as Home draws a card. The attention card's
// mood is observed by what it reads: in the live mood it fetches the plan, to project
// the service's end (use-attention.ts), and in the idle mood it does not.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { idleReads } from "../../test-fixtures/idle-reads.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup } = await import("@testing-library/react");
const React = (await import("react")).default;
const { ObjectContent } = await import("../../main/layout-renderer.js");
const { makeRenderCtx } = await import("../../main/test-render-ctx.js");
const { addCard } = await import("./home-cards.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const NOW = Date.parse("2026-08-16T15:10:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

/** Planning Center counting down to a start `minutes` from now (negative: passed, with nothing live). */
function countdown(minutes: number): PcoLiveDTO {
  const at = iso(NOW + minutes * 60_000);
  return {
    mode: "preservice",
    currentItemId: null,
    label: "Service starts",
    lengthSec: null,
    liveStartAt: null,
    targetAt: at,
    serverNow: iso(NOW),
    currentItemTitle: null,
    nextItemTitle: null,
    serviceTimeId: "st1",
    serviceTimeStartsAt: at,
  };
}

/** A running item with 192 seconds of its length left. */
const RUNNING: PcoLiveDTO = {
  ...countdown(-20),
  mode: "item",
  currentItemId: "song",
  label: "Hold Fast",
  lengthSec: 300,
  liveStartAt: iso(NOW - 108_000),
  targetAt: null,
};

function draw(type: string, pcoLive: PcoLiveDTO) {
  const o = addCard([], type, "c")[0];
  return render(React.createElement(ObjectContent as never, { o, ctx: makeRenderCtx({ home: true, pcoLive, pcoLiveKnown: true, now: NOW }) }));
}

test("ten minutes past an undriven start, Needs attention is in the live mood, as the grid is", async (t) => {
  // The card reads what it judges as it mounts; none of it is what this test is about.
  const net = fakeNetwork(
    {
      ...idleReads("GET /api/displays/presence", "GET /api/integrations", "GET /api/integrations/wireless/statuses", "GET /api/obs/status", "GET /api/pco/plan-items", "GET /api/reaper/status"),
      "GET /api/home/snoozes": { rev: 0, snoozes: [] },
    },
    t,
  );
  draw("home-attention", countdown(-10));
  await eventually(() => assert.ok(net.sent("GET /api/pco/plan-items").length > 0, "the card read no plan, so it took the idle mood"));
});

test("a Next service card on a running item says nothing about when it starts", async (t) => {
  fakeNetwork({}, t);
  const { container } = draw("home-next-service", RUNNING);
  await settle();
  assert.doesNotMatch(container.textContent ?? "", /in \d+:\d\d/, "the live item's remaining time was drawn as the next service's start");
});

test("a Next service card counting down says when", async (t) => {
  fakeNetwork({}, t);
  const { container } = draw("home-next-service", countdown(90));
  await settle();
  assert.match(container.textContent ?? "", /in 1:30:00/);
});
