// The live row stays centred while the rundown's layout is still settling, and a
// person who scrolled by hand is not pulled back by it.
//
// A wall opened during a service with the live item late in the plan showed the
// live row wholly off screen on about one load in three. The auto-scroll measured
// ONCE, and the layout kept moving after it had: the width started at a 1280
// placeholder, so the first scroll measured a wide table that then switched to the
// stacked shape; the department columns arrive in a read of their own after the
// rundown; the width fit shrinks the type a step per render; a web font loads.
// None of those re-ran the scroll. Under a scaled ancestor (a layout's canvas) the
// arithmetic also mixed scaled rects with an unscaled scrollTop.
//
// jsdom lays nothing out, so the geometry is stubbed: the live row's offset in
// the scroller is a function of what the DOM drew (stacked or a table, the fit's
// font size) and of what the test says changed (the columns, a font's extra
// height), and the scroller records every scroll it is given. Each test asserts a
// scroll HAPPENED after a change and that it went where the post-change geometry
// says, so a scroll left over from mount cannot pass it.
//
// WHAT IS NOT HERE: that the row is visibly centred on a wall, with real fonts and
// a real ResizeObserver's timing. jsdom paints nothing; that is driven in a
// browser. The first FRAME is here: its test commits with `flushSync` outside
// `act`, because `act` would run a passive effect before anything could look.
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { installRenderDom, unmountAndTeardown, mountInAct, settle } from "../test-dom.js";

const teardown = installRenderDom();
const g = globalThis as unknown as Record<string, unknown>;

/** What the "browser" reports, set by each test. */
const env = {
  /** The rundown's box width. */
  width: 1280,
  /** scrollWidth over clientWidth: above 1 the columns overflow and the fit shrinks. */
  overflow: 1,
  /** Height a late web font adds above the live row. */
  extra: 0,
  /** How many columns the rundown currently draws, which moves every row. */
  cols: 1,
  /** The scale an ancestor transform applies to every rect (a layout's canvas). */
  k: 1,
  /** The scroller's unscaled offsetHeight. Differs from SC_H only to make a bad scale. */
  offsetH: 500,
  /** An engine with no Element.scrollTo. */
  noScrollTo: false,
  /** Whether the rundown's own body overflows (a plan long enough to scroll). */
  scrolls: true,
  /** Whether the outer canvas (data-outer, when mounted) overflows. */
  outerScrolls: false,
};
const SC_TOP = 100;
const SC_H = 500;
const ROW_H = 40;

/** Every scroll the scroller was given, in order. `instant` is a scrollTop write. */
let calls: { top: number; behavior: string }[] = [];
let scrollTop = 0;

const isScroller = (el: Element) => (el as HTMLElement).dataset?.scroller === "1";
const isOuter = (el: Element) => (el as HTMLElement).dataset?.outer === "1";
const isWrap = (el: Element) => !!el.parentElement && isScroller(el.parentElement);

/** The live row's offset within the scroller's content, unscaled, from what was drawn. */
function liveOffset(): number {
  const table = document.querySelector("table");
  const font = table ? parseFloat(table.style.fontSize || "100") / 100 : 1;
  const base = table ? 1000 : 2000;
  return Math.round((base + env.cols * 100) * font) + env.extra;
}
/** Where the scroller must land to centre the live row. */
const expectedTop = () => liveOffset() - (SC_H - ROW_H) / 2;

const proto = (g.HTMLElement as { prototype: HTMLElement }).prototype;
const saved = new Map<string, PropertyDescriptor | undefined>();
function stub(name: string, desc: PropertyDescriptor) {
  if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(proto, name));
  Object.defineProperty(proto, name, { configurable: true, ...desc });
}
stub("clientWidth", { get(this: HTMLElement) { return isScroller(this) || isWrap(this) ? env.width : 0; } });
stub("scrollWidth", { get(this: HTMLElement) { return isWrap(this) ? Math.round(env.width * env.overflow) : 0; } });
stub("clientHeight", { get(this: HTMLElement) { return isScroller(this) || isOuter(this) ? SC_H : isWrap(this) ? liveOffset() + 400 : 0; } });
stub("offsetHeight", { get(this: HTMLElement) { return isScroller(this) ? env.offsetH : 0; } });
stub("scrollHeight", { get(this: HTMLElement) { return isScroller(this) ? (env.scrolls ? 5000 : 0) : isOuter(this) && env.outerScrolls ? 5000 : 0; } });
stub("scrollTop", {
  get(this: HTMLElement) { return isScroller(this) ? scrollTop : 0; },
  set(this: HTMLElement, v: number) {
    if (!isScroller(this)) return;
    calls.push({ top: v, behavior: "instant" });
    scrollTop = v;
  },
});
stub("scrollTo", {
  get(this: HTMLElement) {
    if (env.noScrollTo) return undefined;
    return (o: { top: number; behavior?: string }) => {
      if (!isScroller(this)) return;
      calls.push({ top: o.top, behavior: o.behavior ?? "auto" });
      scrollTop = o.top;
    };
  },
});
stub("getBoundingClientRect", {
  value(this: HTMLElement) {
    const k = env.k;
    const rect = (top: number, height: number) => ({ top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON() {} });
    if (isScroller(this)) return rect(SC_TOP * k, SC_H * k);
    if (/\bbg-live-9\/10\b/.test(this.className)) return rect(k * (SC_TOP + liveOffset() - scrollTop), k * ROW_H);
    return rect(0, 0);
  },
  writable: true,
});

/** A ResizeObserver that answers when the test says the box changed, as a browser does after layout. */
const observers = new Set<(e: unknown[]) => void>();
class FakeResizeObserver {
  constructor(private readonly cb: (e: unknown[]) => void) {}
  observe(): void { observers.add(this.cb); }
  unobserve(): void {}
  disconnect(): void { observers.delete(this.cb); }
}
const hadRO = Object.getOwnPropertyDescriptor(g, "ResizeObserver");

async function resized(): Promise<void> {
  const { act } = await import("react");
  await act(async () => {
    for (const cb of [...observers]) cb([{ contentRect: { width: env.width, height: liveOffset() + 400 } }]);
  });
  await settle();
}

const { render, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { RundownTable } = await import("./rundown-table.js");

after(() => {
  for (const [name, d] of saved) {
    if (d) Object.defineProperty(proto, name, d);
    else delete (proto as unknown as Record<string, unknown>)[name];
  }
  if (hadRO) Object.defineProperty(g, "ResizeObserver", hadRO);
  else delete g.ResizeObserver;
  return unmountAndTeardown(cleanup, teardown);
});
beforeEach(() => {
  Object.assign(env, { width: 1280, overflow: 1, extra: 0, cols: 1, k: 1, offsetH: SC_H, noScrollTo: false, scrolls: true, outerScrolls: false });
  calls = [];
  scrollTop = 0;
  observers.clear();
  g.ResizeObserver = FakeResizeObserver;
});
afterEach(cleanup);

const item = (n: number) => ({ id: `i${n}`, title: `Item ${n}`, itemType: "item", lengthSec: 60, sequence: n, notesByCategory: {}, description: null });
const ITEMS = Array.from({ length: 16 }, (_, i) => item(i + 1));
// One array per count, as the app memoises its columns: a new array is a new
// column set, which is a layout change.
const COLUMN_SETS = new Map<number, unknown[]>();
const columnsOf = (n: number) => {
  if (!COLUMN_SETS.has(n)) COLUMN_SETS.set(n, [
    { key: "title", header: "Item", render: (it: { title: string }) => it.title },
    ...Array.from({ length: n - 1 }, (_, i) => ({ key: `dept${i}`, header: `Dept ${i}`, render: () => "note" })),
  ]);
  return COLUMN_SETS.get(n)!;
};

type Props = { items?: unknown[]; currentItemId?: string; cols?: number; textSizeClass?: string; freshColumns?: boolean; textScale?: number; outer?: boolean };
const el = (p: Props = {}) => {
  const body = React.createElement("div", { "data-scroller": "1", style: { overflowY: "auto" } },
    React.createElement(RundownTable, {
      items: p.items ?? ITEMS,
      // freshColumns: the same columns in a new array, as a caller hands over when a
      // column's values change (an SPL push) and no column was added.
      columns: p.freshColumns ? [...columnsOf(p.cols ?? env.cols)] : columnsOf(p.cols ?? env.cols),
      currentItemId: p.currentItemId ?? "i13",
      ...(p.textSizeClass != null ? { textSizeClass: p.textSizeClass } : {}),
      ...(p.textScale != null ? { textScale: p.textScale } : {}),
    } as never));
  // An outer canvas that may scroll before the rundown's own body does, with a
  // neighbour in it: a responsive layout on a phone.
  return p.outer
    ? React.createElement("div", { "data-outer": "1", style: { overflowY: "auto" } }, body, React.createElement("div", { "data-neighbour": "1" }))
    : body;
};

/** The tree the current test mounted, for `rerender`. */
let mounted: { rerender: (ui: unknown) => void } | null = null;
async function mount(p: Props = {}): Promise<void> {
  mounted = await mountInAct(render, el(p)) as never;
  await settle();
}
/** The same tree with new props: a later read landing, as a browser sees it. */
async function rerender(p: Props): Promise<void> {
  assert.ok(mounted, "mount first");
  const { act } = await import("react");
  await act(async () => { mounted!.rerender(el(p)); });
  await settle();
}

const last = () => calls[calls.length - 1];
function assertCentredAfter(before: number, what: string) {
  assert.ok(calls.length > before, `${what}: nothing re-centred the live row (scrolls: ${JSON.stringify(calls)})`);
  assert.equal(last()!.top, expectedTop(), `${what}: the last scroll measured a layout that is no longer on screen`);
}
const stacked = () => document.querySelector("table") === null;

describe("the live row stays centred while the layout settles", () => {
  test("the first scroll measures the real width, not a 1280 placeholder: a narrow box is stacked from the first frame", async () => {
    env.width = 500;
    await mount();
    assert.equal(stacked(), true, "a 500px box drew the wide table first");
    assertCentredAfter(0, "mount");
  });

  test("the first committed frame is already the stacked shape, so the width is measured before paint", async () => {
    // Outside `act`: act flushes passive effects before an assertion could look, so
    // a measurement moved into useEffect would pass every test above. flushSync
    // commits and runs layout effects only, which is what a frame sees.
    env.width = 500;
    const prevAct = g.IS_REACT_ACT_ENVIRONMENT;
    g.IS_REACT_ACT_ENVIRONMENT = false;
    const { createRoot } = await import("react-dom/client");
    const { flushSync } = await import("react-dom");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    let wide: boolean;
    try {
      flushSync(() => root.render(el()));
      wide = document.querySelector("table") !== null;
    } finally {
      flushSync(() => root.unmount());
      host.remove();
      g.IS_REACT_ACT_ENVIRONMENT = prevAct;
    }
    assert.equal(wide, false, "the first frame after the commit drew the wide table");
  });

  test("a width change that switches the shape re-centres", async () => {
    await mount();
    const n = calls.length;
    env.width = 500;
    await resized();
    assert.equal(stacked(), true);
    assertCentredAfter(n, "shape switch");
  });

  test("department columns arriving after the rundown re-centre", async () => {
    await mount({ cols: 1 });
    const n = calls.length;
    env.cols = 5;
    await rerender({ cols: 5 });
    assertCentredAfter(n, "late columns");
  });

  test("a fit-scale step re-centres", async () => {
    // The box is the same; the type size class changes, so the fit runs again and
    // shrinks the overflowing columns. No resize an observer would see.
    await mount({ textSizeClass: "text-a" });
    const n = calls.length;
    env.overflow = 2;
    await rerender({ textSizeClass: "text-b" });
    const table = document.querySelector("table");
    assert.ok(table && parseFloat(table.style.fontSize) < 100, "the fit did not shrink the type, so this proves nothing");
    assertCentredAfter(n, "fit scale");
  });

  test("a height change with no React change (a web font loading) re-centres", async () => {
    await mount();
    const n = calls.length;
    env.extra = 300;
    await resized();
    assertCentredAfter(n, "font load");
  });

  test("under a scaled ancestor the scroll is in the scroller's own pixels", async () => {
    env.k = 0.5;
    await mount();
    assertCentredAfter(0, "scaled mount");
  });

  test("the first scroll after mount is instant, and a live item change is smooth", async () => {
    await mount();
    assert.equal(calls[0]?.behavior, "instant", "the first scroll animated from the top of the plan");
    const n = calls.length;
    await rerender({ currentItemId: "i14" });
    assert.ok(calls.length > n);
    assert.equal(last()!.behavior, "smooth");
    assert.equal(last()!.top, expectedTop());
  });

  test("an engine with no Element.scrollTo still follows an item change, by writing scrollTop", async () => {
    env.noScrollTo = true;
    await mount();
    await rerender({ currentItemId: "i14" });
    assert.equal(last()!.behavior, "instant", `a smooth scroll was asked of an engine without scrollTo: ${JSON.stringify(calls)}`);
    assert.equal(last()!.top, expectedTop());
  });

  test("a scale that cannot be a scale (infinite, zero, not a number) falls back to 1", async () => {
    // Infinity: a rect with height over an offsetHeight of 0.
    env.offsetH = 0;
    await mount();
    assertCentredAfter(0, "infinite scale");
    // Zero, then NaN: every rect collapsed to 0 (k = 0), the second over an offsetHeight of 0 too.
    for (const [what, offsetH] of [["zero", SC_H], ["not a number", 0]] as const) {
      cleanup();
      calls = [];
      env.k = 0;
      env.offsetH = offsetH;
      await mount();
      assert.ok(calls.length > 0, `${what} scale: nothing scrolled`);
      for (const c of calls) assert.ok(Number.isFinite(c.top), `${what} scale scrolled to ${c.top}`);
    }
  });

  test("an item change that lands with a layout change in one commit keeps its smooth scroll", async () => {
    // A refetch that changes the department columns can arrive with the item
    // that went live: both effects fire in one commit, and the instant layout
    // scroll must not overwrite the item change's animation.
    await mount({ cols: 1 });
    env.cols = 5;
    await rerender({ currentItemId: "i14", cols: 5 });
    assert.equal(last()!.behavior, "smooth", `the item change ended in a jump: ${JSON.stringify(calls)}`);
    assert.equal(last()!.top, expectedTop());
  });

  test("a column array rebuilt with the same columns (an SPL push as the item ends) does not cut the smooth scroll short", async () => {
    await mount();
    await rerender({ currentItemId: "i14", freshColumns: true });
    assert.equal(last()!.behavior, "smooth", `the item change ended in a jump: ${JSON.stringify(calls)}`);
  });
});

describe("a person who scrolled by hand is not pulled back", () => {
  /** A wheel over the rundown, then the scroll it made. */
  function wheel() {
    const row = document.querySelector(".bg-live-9\\/10")!;
    row.dispatchEvent(new window.WheelEvent("wheel", { bubbles: true, deltaY: -200 }));
    scrollTop = 40;
  }

  test("a later height change leaves them where they are", async () => {
    await mount();
    wheel();
    const n = calls.length;
    env.extra = 300;
    await resized();
    env.cols = 5;
    await rerender({ cols: 5 });
    assert.equal(calls.length, n, `re-centred over a hand scroll: ${JSON.stringify(calls.slice(n))}`);
  });

  test("as on beta, a live item change resumes following, and the layout is followed again after it", async () => {
    await mount();
    wheel();
    await rerender({ currentItemId: "i14" });
    assert.equal(last()!.top, expectedTop(), "the item change did not resume auto-scroll");
    const n = calls.length;
    env.extra = 300;
    await resized();
    assertCentredAfter(n, "height change after the resume");
  });

  test("as on beta, a rundown refresh (new items) resumes following", async () => {
    await mount();
    wheel();
    const n = calls.length;
    await rerender({ items: ITEMS.map((it) => ({ ...it })) });
    assertCentredAfter(n, "rundown refresh");
  });

  test("a touch drag over the rundown is a hand scroll", async () => {
    await mount();
    document.querySelector(".bg-live-9\\/10")!.dispatchEvent(new window.Event("touchmove", { bubbles: true }));
    const n = calls.length;
    env.extra = 300;
    await resized();
    assert.equal(calls.length, n, `re-centred over a touch drag: ${JSON.stringify(calls.slice(n))}`);
  });

  test("a press on the scroller itself (its scrollbar) is a hand scroll", async () => {
    await mount();
    document.querySelector("[data-scroller]")!.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true }));
    const n = calls.length;
    env.extra = 300;
    await resized();
    assert.equal(calls.length, n, `re-centred over a scrollbar drag: ${JSON.stringify(calls.slice(n))}`);
  });

  test("a scrolling key is a hand scroll, and another key is not", async () => {
    await mount();
    document.body.dispatchEvent(new window.KeyboardEvent("keydown", { bubbles: true, key: "a" }));
    let n = calls.length;
    env.extra = 300;
    await resized();
    assertCentredAfter(n, "height change after a key that does not scroll");
    document.body.dispatchEvent(new window.KeyboardEvent("keydown", { bubbles: true, key: "PageUp" }));
    n = calls.length;
    env.extra = 600;
    await resized();
    assert.equal(calls.length, n, `re-centred over a PageUp: ${JSON.stringify(calls.slice(n))}`);
  });

  /** An element on the page that is not in the rundown's scroller. */
  function elsewhere(tag: string): HTMLElement {
    const node = document.createElement(tag);
    document.body.appendChild(node);
    return node;
  }

  for (const type of ["wheel", "touchmove"]) {
    test(`a ${type} elsewhere on the page is not a hand scroll of the rundown`, async () => {
      await mount();
      const other = elsewhere("div");
      other.dispatchEvent(type === "wheel" ? new window.WheelEvent("wheel", { bubbles: true, deltaY: 200 }) : new window.Event("touchmove", { bubbles: true }));
      other.remove();
      const n = calls.length;
      env.extra = 300;
      await resized();
      assertCentredAfter(n, `height change after a ${type} outside the scroller`);
    });
  }

  test("a scrolling key typed in a field outside the scroller is not a hand scroll", async () => {
    await mount();
    const field = elsewhere("input");
    for (const key of ["PageUp", " ", "ArrowDown", "Home"]) field.dispatchEvent(new window.KeyboardEvent("keydown", { bubbles: true, key }));
    field.remove();
    const n = calls.length;
    env.extra = 300;
    await resized();
    assertCentredAfter(n, "height change after scrolling keys typed in another field");
  });

  /** Count getComputedStyle reads made while `fn` runs. */
  function computedStyleReads(fn: () => void): number {
    const orig = g.getComputedStyle as (el: Element) => unknown;
    let reads = 0;
    g.getComputedStyle = (el: Element) => { reads++; return orig(el); };
    try { fn(); } finally { g.getComputedStyle = orig; }
    return reads;
  }

  test("a wheel outside the rundown walks the ancestors' styles once an event until a hand scroll is noted, then not at all", async () => {
    // Every wheel and touchmove in the document reaches these listeners, most of
    // them nowhere near the rundown. The scroller is found per event (a kept one
    // goes wrong when the nearest scroller changes), so the early return once a
    // hand scroll is noted is what spares the reads. Here one ancestor scrolls, so
    // finding it is exactly one computed-style read.
    await mount();
    const other = elsewhere("div");
    const wheelOutside = () => other.dispatchEvent(new window.WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
    assert.equal(computedStyleReads(() => { for (let i = 0; i < 20; i++) wheelOutside(); }), 20, "before a hand scroll: one read per wheel");
    wheel();
    assert.equal(computedStyleReads(() => { for (let i = 0; i < 20; i++) wheelOutside(); }), 0, "after a hand scroll is noted: no reads");
    other.remove();
  });

  test("a text-size change resumes following after a hand scroll", async () => {
    await mount();
    wheel();
    const n = calls.length;
    env.extra = 300;
    await rerender({ textScale: 1.5 });
    assertCentredAfter(n, "text-size change after a hand scroll");
  });

  test("a plan that fits at first and then grows is noticed once it scrolls: a wheel inside the rundown, not one outside", async () => {
    env.scrolls = false;
    await mount();
    const other = elsewhere("div");
    other.dispatchEvent(new window.WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
    env.scrolls = true;
    other.dispatchEvent(new window.WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
    other.remove();
    let n = calls.length;
    env.extra = 300;
    await resized();
    assertCentredAfter(n, "height change after wheels outside, once the plan scrolls");
    wheel();
    n = calls.length;
    env.extra = 600;
    await resized();
    assert.equal(calls.length, n, `re-centred over a hand scroll in a plan that grew: ${JSON.stringify(calls.slice(n))}`);
  });

  describe("an outer canvas scrolls first, then the rundown's own body does", () => {
    async function outerThenInner() {
      env.scrolls = false;
      env.outerScrolls = true;
      await mount({ outer: true });
      // A first touch elsewhere on the page, while the outer canvas is the nearest scroller.
      const other = elsewhere("div");
      other.dispatchEvent(new window.WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
      other.remove();
      env.scrolls = true;
    }

    test("a drag on another object in the canvas is not a hand scroll of the rundown", async () => {
      await outerThenInner();
      document.querySelector("[data-neighbour]")!.dispatchEvent(new window.Event("touchmove", { bubbles: true }));
      const n = calls.length;
      env.extra = 300;
      await resized();
      assertCentredAfter(n, "height change after a drag on a neighbour in the canvas");
    });

    test("a press on the rundown's own scrollbar is a hand scroll", async () => {
      await outerThenInner();
      document.querySelector("[data-scroller]")!.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true }));
      const n = calls.length;
      env.extra = 300;
      await resized();
      assert.equal(calls.length, n, `re-centred over a scrollbar drag: ${JSON.stringify(calls.slice(n))}`);
    });
  });

  test("a click that scrolled nothing is not a hand scroll", async () => {
    await mount();
    document.querySelector(".bg-live-9\\/10")!.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true }));
    const n = calls.length;
    env.extra = 300;
    await resized();
    assertCentredAfter(n, "height change after a click");
  });
});

describe("without a ResizeObserver (an old panel browser)", () => {
  beforeEach(() => { delete g.ResizeObserver; });

  test("the first scroll measures the real shape, and late columns still re-centre", async () => {
    env.width = 500;
    await mount();
    assert.equal(stacked(), true, "a 500px box drew the wide table first");
    assertCentredAfter(0, "mount without ResizeObserver");
    const n = calls.length;
    env.cols = 5;
    await rerender({ cols: 5 });
    assertCentredAfter(n, "late columns without ResizeObserver");
  });
});
