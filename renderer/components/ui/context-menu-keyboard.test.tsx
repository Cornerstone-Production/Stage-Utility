// A context menu is role="menu", so it owes the keyboard what that role promises:
// focus inside on open, arrows between rows, a submenu reachable without a pointer,
// and focus handed back on close.
//
// Not unit-tested, because jsdom loads no stylesheet: that a focused row is VISIBLY
// lit (focus-visible:bg-fill-active). That was checked in a browser.

import assert from "node:assert/strict";
import { after, afterEach, describe, test } from "node:test";

import { installRenderDom } from "../../test-dom.js";

const teardown = installRenderDom();

const { render, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { ContextMenu } = await import("./context-menu.js");

afterEach(cleanup);
after(() => {
  cleanup();
  teardown();
});

const noop = () => {};
const items = [
  { label: "Cut", disabled: true, onSelect: noop },
  { label: "Copy", onSelect: noop },
  { label: "Paste", onSelect: noop },
  { label: "Metric", items: [{ label: "Peak", onSelect: noop }, { label: "RMS", onSelect: noop }] },
];

const active = () => (document.activeElement as HTMLElement | null)?.textContent ?? "";
const key = (k: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key: k });

function open(onClose: () => void = noop) {
  return render(React.createElement(ContextMenu, { x: 10, y: 10, items, onClose }));
}

describe("a context menu opened for the keyboard", () => {
  test("focus moves to the first ENABLED row on open", () => {
    open();
    assert.equal(active(), "Copy");
  });

  test("ArrowDown and ArrowUp move between rows and wrap", () => {
    open();
    key("ArrowDown");
    assert.equal(active(), "Paste");
    key("ArrowDown");
    assert.equal(active(), "Metric›");
    key("ArrowDown");
    assert.equal(active(), "Copy", "ArrowDown from the last row wraps to the first enabled one");
    key("ArrowUp");
    assert.equal(active(), "Metric›", "ArrowUp from the first wraps to the last");
  });

  test("Home and End jump to the ends", () => {
    open();
    key("End");
    assert.equal(active(), "Metric›");
    key("Home");
    assert.equal(active(), "Copy");
  });

  test("Escape closes, and focus returns to what had it before", () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    let closed = 0;
    const r = open(() => closed++);
    assert.equal(active(), "Copy");
    key("Escape");
    assert.equal(closed, 1);
    r.unmount();
    assert.equal(document.activeElement, opener);
    opener.remove();
  });

  test("Tab closes the menu instead of walking the page behind it", () => {
    let closed = 0;
    open(() => closed++);
    key("Tab");
    assert.equal(closed, 1);
  });
});

describe("a submenu is reachable by keyboard", () => {
  const metric = () => document.querySelector<HTMLElement>('[aria-haspopup="menu"]')!;

  test("the row says it opens a menu, and whether it is open", () => {
    open();
    assert.equal(metric().getAttribute("aria-expanded"), "false");
  });

  test("ArrowRight opens it and focuses its first row; ArrowLeft closes it and returns", async () => {
    open();
    key("End");
    assert.equal(active(), "Metric›");
    await act(async () => { key("ArrowRight"); });
    assert.equal(metric().getAttribute("aria-expanded"), "true");
    assert.equal(active(), "Peak");
    key("ArrowDown");
    assert.equal(active(), "RMS", "arrows move inside the submenu, not the parent");
    await act(async () => { key("ArrowLeft"); });
    assert.equal(metric().getAttribute("aria-expanded"), "false");
    assert.equal(document.activeElement, metric());
  });

  test("a click opens it, for touch, and a second click leaves it open", async () => {
    open();
    await act(async () => { fireEvent.click(metric()); });
    assert.equal(metric().getAttribute("aria-expanded"), "true");
    // Hover has already opened it for a mouse; the click must not shut it again.
    await act(async () => { fireEvent.click(metric()); });
    assert.equal(metric().getAttribute("aria-expanded"), "true");
  });
});

describe("closing leaves focus where the chosen item put it", () => {
  test("an item that focuses something is not pulled back to the opener", () => {
    const opener = document.createElement("button");
    const field = document.createElement("input");
    document.body.append(opener, field);
    opener.focus();
    const r = render(
      React.createElement(ContextMenu, {
        x: 0,
        y: 0,
        items: [{ label: "Rename", onSelect: () => field.focus() }],
        onClose: noop,
      }),
    );
    fireEvent.click(document.querySelector('[role="menuitem"]')!);
    r.unmount();
    assert.equal(document.activeElement, field, "focus was taken back from the field the item focused");
    opener.remove();
    field.remove();
  });
});
