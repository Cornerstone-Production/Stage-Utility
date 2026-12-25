// dashboard-view-slides.test.tsx — the ProPresenter tile's slide bar.
//
// ProPresenter reports slideCount 0 for an empty playlist item. The bar's width is
// slideIndex / slideCount, which is NaN there, so the bar was drawn as
// `width: NaN%` beside "Slide 0 of 0". An item with no slides has no progress to
// draw: the tile shows the item and nothing about slides.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { eventually, installRenderDom, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { ok } from "../test-fixtures/fetch-log.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { DashboardView } = await import("./dashboard-view.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const STATE = { hourCycle: "24h", timezone: null, barItems: [], barMobileItems: [], sidebar: { sections: [], hidden: [] }, views: [], outputs: [], devices: [], pcoConfigured: false };

function stub(pro: Record<string, unknown>) {
  return (async (input: string) => {
    const url = String(input).split("?")[0];
    if (url === "/api/state") return ok(STATE);
    if (url === "/api/propresenter/status") return ok({ rev: 1, ...pro });
    return ok(null);
  }) as unknown as typeof fetch;
}

async function mount(pro: Record<string, unknown>) {
  globalThis.fetch = stub(pro);
  return render(React.createElement(DashboardView, { interactive: true }));
}
const bars = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>("span.bg-fg")];

test("an item with no slides draws no slide bar and no NaN", async () => {
  const realFetch = globalThis.fetch;
  try {
    const view = await mount({ connected: true, currentItem: "Empty item", slideIndex: 0, slideCount: 0, slidesRemaining: 0 });
    await eventually(() => assert.match(view.container.textContent ?? "", /Empty item/));
    // jsdom drops an invalid `width: NaN%` from the style, so the bar's presence is
    // what shows it was drawn at all.
    assert.equal(bars(view.container).length, 0, "a slide bar was drawn for an item with no slides (width NaN%)");
    assert.doesNotMatch(view.container.textContent ?? "", /Slide 0 of 0/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("an item with slides draws its progress", async () => {
  const realFetch = globalThis.fetch;
  try {
    const view = await mount({ connected: true, currentItem: "Song", slideIndex: 2, slideCount: 8, slidesRemaining: 6 });
    await eventually(() => assert.equal(bars(view.container)[0]?.style.width, "25%"));
  } finally {
    globalThis.fetch = realFetch;
  }
});
