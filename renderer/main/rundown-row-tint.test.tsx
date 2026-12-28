// rundown-row-tint.test.tsx — a row carries the stripe and wash of its colour, in both
// shapes the rundown draws (stacked on a narrow pane, a table on a wide one), and a row
// that is live or has no colour carries neither.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, unmountAndTeardown, mountInAct } from "../test-dom.js";

const teardown = installRenderDom();

let paneWidth = 1400;
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  private readonly cb: (e: { contentRect: { width: number } }[]) => void;
  constructor(cb: (e: { contentRect: { width: number } }[]) => void) {
    this.cb = cb;
  }
  observe(): void {
    this.cb([{ contentRect: { width: paneWidth } }]);
  }
  unobserve(): void {}
  disconnect(): void {}
};

const { render, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { RundownTable } = await import("./rundown-table.js");
const { mapPcoColor, stripeFor, washFor } = await import("./item-color.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(cleanup);

const item = (id: string, title: string, itemType: string) => ({ id, title, itemType, lengthSec: 60, sequence: 0, notesByCategory: {}, description: null });
const ITEMS = [item("song", "Opener", "song"), item("media", "Video", "media"), item("live", "Now", "song")];
const COLUMNS = [{ key: "title", header: "Item", render: (it: { title: string }) => it.title }];
const COLORS = [{ name: "song", color: "#3b82f6", custom: false }];

const expected = (() => {
  const c = mapPcoColor("#3b82f6")!;
  const probe = document.createElement("div");
  probe.style.background = washFor(c);
  probe.style.boxShadow = `inset 3px 0 0 0 ${stripeFor(c)}`;
  return probe.getAttribute("style");
})();

async function styleOf(width: number, title: string): Promise<string | null> {
  paneWidth = width;
  await mountInAct(render, React.createElement(RundownTable, { items: ITEMS, columns: COLUMNS, itemTypeColors: COLORS, currentItemId: "live" } as never));
  const row = [...document.querySelectorAll("tr, div")].find((e) => e.children.length > 0 && e.textContent === title && e.hasAttribute("style") !== undefined && /^(TR|DIV)$/.test(e.tagName) && e.className.includes("border-b"));
  assert.ok(row, `no row drew for ${title}`);
  return row.getAttribute("style");
}

for (const [name, width] of [["table", 1400], ["stacked", 400]] as const) {
  test(`${name}: a coloured row carries the stripe and the wash`, async () => {
    assert.equal(await styleOf(width, "Opener"), expected);
    assert.ok(expected && expected.includes("3px") && expected.includes("inset"), "the expected style lost its stripe");
  });

  test(`${name}: an uncoloured row and the live row carry neither`, async () => {
    assert.equal(await styleOf(width, "Video"), null);
    cleanup();
    assert.equal(await styleOf(width, "Now"), null);
  });
}
