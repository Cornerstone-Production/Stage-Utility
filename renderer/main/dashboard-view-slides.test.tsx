// dashboard-view-slides.test.tsx — the ProPresenter tile's slide bar.
//
// ProPresenter reports slideCount 0 for an empty playlist item. The bar's width is
// slideIndex / slideCount, which is NaN there, so the bar was drawn as
// `width: NaN%` beside "Slide 0 of 0". An item with no slides has no progress to
// draw: the tile shows the item and nothing about slides.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { eventually, installRenderDom, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { idleReads } from "../test-fixtures/idle-reads.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { DashboardView } = await import("./dashboard-view.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const { DEFAULT_STAGE_STATE } = await import("./test-render-ctx.js");

function mount(t: TestContext, pro: Record<string, unknown>) {
  // The tile reads the live item, the transcript and the sound meters beside it; it is about none of them.
  const idle = idleReads("GET /api/pco/live", "GET /api/prodcom/transcript", "GET /api/propresenter/status", "GET /api/spl/metrics");
  fakeNetwork({ ...idle, "GET /api/state": () => DEFAULT_STAGE_STATE, "GET /api/propresenter/status": () => ({ ...idle["GET /api/propresenter/status"], rev: 1, ...pro }) }, t);
  return render(React.createElement(DashboardView, { interactive: true }));
}
const bars = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>("span.bg-fg")];

test("an item with no slides draws no slide bar and no NaN", async (t) => {
  const view = mount(t, { connected: true, currentItem: "Empty item", slideIndex: 0, slideCount: 0, slidesRemaining: 0 });
  await eventually(() => assert.match(view.container.textContent ?? "", /Empty item/));
  // jsdom drops an invalid `width: NaN%` from the style, so the bar's presence is
  // what shows it was drawn at all.
  assert.equal(bars(view.container).length, 0, "a slide bar was drawn for an item with no slides (width NaN%)");
  assert.doesNotMatch(view.container.textContent ?? "", /Slide 0 of 0/);
});

test("an item with slides draws its progress", async (t) => {
  const view = mount(t, { connected: true, currentItem: "Song", slideIndex: 2, slideCount: 8, slidesRemaining: 6 });
  await eventually(() => assert.equal(bars(view.container)[0]?.style.width, "25%"));
});
