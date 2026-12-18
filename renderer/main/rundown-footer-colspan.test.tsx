// The rundown's footer spans the columns that are on screen.
//
// In the compact shape the clock column is dropped, and a footer spanning
// `columns.length` claimed one cell more than the table has.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, unmountAndTeardown, mountInAct } from "../test-dom.js";

const teardown = installRenderDom();

const WRAP_WIDTH = 800; // 640..1024 is the compact shape
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  private readonly cb: (e: { contentRect: { width: number } }[]) => void;
  constructor(cb: (e: { contentRect: { width: number } }[]) => void) {
    this.cb = cb;
  }
  observe(): void {
    this.cb([{ contentRect: { width: WRAP_WIDTH } }]);
  }
  unobserve(): void {}
  disconnect(): void {}
};

const { render, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { RundownTable } = await import("./rundown-table.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(cleanup);

const ITEMS = [{ id: "i1", title: "Welcome", itemType: "item", lengthSec: 60, sequence: 0, notesByCategory: {}, description: null }];
const COLUMNS = [
  { key: "clock", header: "Clock", render: () => "9:00" },
  { key: "title", header: "Item", render: (it: { title: string }) => it.title },
  { key: "length", header: "Length", render: () => "1:00" },
];

test("the compact footer spans the visible columns, not the clock it dropped", async () => {
  await mountInAct(render, React.createElement(RundownTable, { items: ITEMS, columns: COLUMNS, footer: "Total 1:00" } as never));
  const heads = document.querySelectorAll("thead th").length;
  const footer = document.querySelector<HTMLTableCellElement>("tfoot td");
  assert.ok(footer, "no footer drew");
  assert.equal(heads, 2, "the compact shape should drop the clock column");
  assert.equal(footer.colSpan, heads);
});
