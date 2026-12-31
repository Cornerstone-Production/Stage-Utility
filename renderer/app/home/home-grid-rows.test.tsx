// Home's grid places cards on the rows it draws: the whole grid while editing,
// and with empty rows closed up otherwise.
//
// The arithmetic is in home-placement.test.ts; this is the other half, that
// HomeGridView actually USES it, and uses it the right way round. `gridRow` is an
// inline style on each cell, which jsdom reads (no stylesheet needed), so this
// can see a call site reverted to the raw boxes. What the page then LOOKS like
// (no blank band, rows at 120px) was driven in a browser.
//
// HomeGridView rather than HomeGrid, which needs the whole stage-state stream
// before it draws anything.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import type { LayoutObject } from "@main/types/views";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { installDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";

const teardown = installDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
// Needs attention's reads: an empty snooze list, so its problems show, and an
// empty answer for every other channel it hydrates.
fakeNetwork({
  "GET /api/displays/presence": {},
  "GET /api/home/snoozes": { rev: 0, snoozes: [] },
  "GET /api/integrations": {},
  "GET /api/integrations/wireless/statuses": {},
  "GET /api/obs/status": {},
  "GET /api/reaper/status": {},
  "GET /api/servicecue/config": {},
});

const { render, cleanup } = await import("@testing-library/react");
const React = (await import("react")).default;
const { HomeGridView } = await import("./home-grid.js");
const { makeRenderCtx } = await import("../../main/test-render-ctx.js");
const { RouterContextProvider, createRootRoute, createRouter, createMemoryHistory } = await import("@tanstack/react-router");
const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory({ initialEntries: ["/"] }) });
await router.load();

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const clock = (id: string, row: number): LayoutObject =>
  ({
    id, x: 0, y: 0, w: 0.5, h: 0.2, z: 1,
    home: { size: "s", col: 1, row },
    config: { type: "clock" },
    style: {},
  }) as unknown as LayoutObject;

// Rows 1, 4 and 7: two empty rows between each.
const CARDS = [clock("a", 1), clock("b", 4), clock("c", 7)];

function draw(chrome?: () => null) {
  const { container } = render(
    React.createElement(HomeGridView, {
      layout: { version: 1, canvas: { width: 1920, height: 1080, background: null, fit: "responsive" }, objects: CARDS },
      cards: CARDS,
      chrome,
      ctx: makeRenderCtx({ home: true, interactive: true }),
    } as never),
  );
  const rows = [...container.querySelectorAll<HTMLElement>(".home-card")].map((c) => c.style.gridRow);
  const template = container.querySelector<HTMLElement>(".home-grid")!.style.gridTemplateRows;
  return { rows, template };
}

test("reading: empty rows close up, and the grid has no spare rows below", () => {
  const { rows, template } = draw();
  assert.deepEqual(rows, ["1 / span 1", "2 / span 1", "3 / span 1"]);
  assert.match(template, /^repeat\(3, /, template);
});

test("editing: the whole grid, empty rows and the two spare rows included", () => {
  const { rows, template } = draw(() => null);
  assert.deepEqual(rows, ["1 / span 1", "4 / span 1", "7 / span 1"]);
  assert.match(template, /^repeat\(9, /, template);
});

// The grid draws its cards as not interactive while it is arranged, which is what
// keeps "+N more" a count, and a tile from expanding, under the editor. Five offline screens and a missing view:
// more problems than the three rows an unmeasured card draws.
const attention = {
  id: "att", x: 0, y: 0, w: 0.5, h: 0.2, z: 1,
  home: { size: "m", col: 1, row: 1 },
  config: { type: "home-attention" },
  style: {},
} as unknown as LayoutObject;

async function moreIsAButton(chrome?: () => null): Promise<boolean> {
  const outputs = Array.from({ length: 5 }, (_, i) => ({ id: `o${i}`, name: `Screen ${i}`, viewId: "v" }));
  const state = { ...makeRenderCtx().state, pcoConfigured: true, planId: "p", views: [{ id: "home" }, { id: "v" }], outputs };
  const { container, unmount } = render(
    React.createElement(
      RouterContextProvider as never,
      { router },
      React.createElement(HomeGridView, {
        layout: { version: 1, canvas: { width: 1920, height: 1080, background: null, fit: "responsive" }, objects: [attention] },
        cards: [attention],
        chrome,
        ctx: makeRenderCtx({ home: true, interactive: true, state: state as never }),
      } as never),
    ),
  );
  await settle();
  const text = container.textContent ?? "";
  assert.match(text, /\+\d+ more/, `the card drew no "+N more": ${text}`);
  const button = [...container.querySelectorAll("button")].some((b) => /^\+\d+ more$/.test(b.textContent ?? ""));
  unmount();
  return button;
}

test("Needs attention's '+N more' is a control when reading and a count while editing", async () => {
  assert.equal(await moreIsAButton(), true, "reading");
  assert.equal(await moreIsAButton(() => null), false, "editing");
});

test("a tile that expands has its control when reading and none while editing", () => {
  const wireless = { ...clock("w", 1), config: { type: "wireless-summary" } } as unknown as LayoutObject;
  const expands = (chrome?: () => null) => {
    const { container, unmount } = render(
      React.createElement(HomeGridView, {
        layout: { version: 1, canvas: { width: 1920, height: 1080, background: null, fit: "responsive" }, objects: [wireless] },
        cards: [wireless],
        chrome,
        ctx: makeRenderCtx({ home: true, interactive: true }),
      } as never),
    );
    const found = container.querySelector('button[aria-label^="Expand"]') !== null;
    unmount();
    return found;
  };
  assert.equal(expands(), true, "reading");
  assert.equal(expands(() => null), false, "editing");
});
