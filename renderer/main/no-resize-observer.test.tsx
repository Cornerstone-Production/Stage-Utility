// A stage display on a browser WITHOUT ResizeObserver still draws, and still
// follows its box.
//
// The Ross Ultritouch panels run DashBoard's fallback browser, an engine old
// enough that `new ResizeObserver` throws a ReferenceError. A layout effect that
// does it unguarded throws at mount, and the widget (or the layout around it)
// blanks. Every observer in the renderer goes through observeResize
// (lib/use-element-size.ts), which measures on mount and on window resize when
// there is no ResizeObserver; this renders three of the objects that used to
// construct one themselves, with the global deleted, and reads what they drew.
//
// jsdom does no layout, so the box sizes are stubbed on HTMLElement.prototype
// and each test restores them in t.after(). WHAT IS NOT HERE: that the fallback
// looks right on a real WebKit. That is driven in a browser with the global
// deleted, not in jsdom.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { installDom } from "../test-dom.js";

const teardown = installDom();

const { render, cleanup, act } = await import("@testing-library/react");
const { Readout } = await import("./readout.js");
const { PvpObject } = await import("./pvp-object.js");
const { ScoresObject } = await import("./scores-object.js");
import type { PvpLayerDTO, PvpStatusDTO } from "@main/types/pvp";
import type { LayoutObjectConfig } from "@main/types/stage";

const g = globalThis as unknown as { ResizeObserver?: unknown; HTMLElement: { prototype: object }; window: Window };
const RealRO = g.ResizeObserver;

after(() => {
  g.ResizeObserver = RealRO;
  cleanup();
  teardown();
});
afterEach(cleanup);

/** The box every element reports. `row` is how tall each child of a container is. */
const box = { w: 400, h: 120, row: 120, scrollW: 0 };

function stubLayout(t: { after: (fn: () => void) => void }): void {
  const proto = g.HTMLElement.prototype;
  const names = ["clientWidth", "clientHeight", "offsetWidth", "offsetHeight", "offsetTop", "scrollWidth"] as const;
  const saved = names.map((n) => [n, Object.getOwnPropertyDescriptor(proto, n)] as const);
  const get = (n: (typeof names)[number], fn: (el: HTMLElement) => number) =>
    Object.defineProperty(proto, n, { configurable: true, get() { return fn(this as HTMLElement); } });
  get("clientWidth", () => box.w);
  get("clientHeight", () => box.h);
  get("offsetWidth", () => box.w);
  // A container is the box; a child of one is a row.
  get("offsetHeight", (el) => (el.parentElement?.hasAttribute("data-box") ? box.row : box.h));
  get("offsetTop", (el) => Array.from(el.parentElement?.children ?? []).indexOf(el) * box.row);
  get("scrollWidth", (el) => box.scrollW || el.clientWidth);
  t.after(() => {
    for (const [n, d] of saved) {
      if (d) Object.defineProperty(proto, n, d);
      else delete (proto as Record<string, unknown>)[n];
    }
    box.w = 400;
    box.h = 120;
    box.row = 120;
    box.scrollW = 0;
  });
}

function withoutResizeObserver(t: { after: (fn: () => void) => void }): void {
  delete g.ResizeObserver;
  t.after(() => {
    g.ResizeObserver = RealRO;
  });
}

const valueFontPx = (c: HTMLElement): number => {
  const el = c.querySelector<HTMLElement>("[data-readout-value]");
  assert.ok(el, "the readout drew no value");
  return parseFloat(el.style.fontSize);
};

describe("with no ResizeObserver", () => {
  test("a readout renders with a size from its box, and follows the window", (t) => {
    stubLayout(t);
    withoutResizeObserver(t);
    const { container } = render(<Readout value="0:04:12" />);
    const small = valueFontPx(container);
    assert.ok(small > 0, `the readout drew its value at ${small}px: it never measured its box`);

    box.h = 480;
    act(() => {
      g.window.dispatchEvent(new Event("resize"));
    });
    const big = valueFontPx(container);
    assert.ok(big > small, `a taller box should draw a bigger value, got ${small}px then ${big}px`);
  });

  test("a PVP object measures its box: the rows that do not fit are counted", (t) => {
    stubLayout(t);
    withoutResizeObserver(t);
    const layer = (n: number): PvpLayerDTO => ({
      uuid: `l${n}`, name: `Layer ${n}`, index: n, state: "video",
      mediaName: `clip_${n}.mp4`, mediaUuid: `m${n}`, lastCueName: null, lastCueUuid: null, nextCueName: null,
      mediaSinceAt: null, hidden: false, muted: false, opacity: 1, playbackRate: 1,
      anchorElapsedSec: 1, durationSec: 20,
    });
    const status: PvpStatusDTO = {
      connected: true, layers: [layer(1), layer(2), layer(3)], sampledAt: "2026-08-30T12:00:00.000Z", imageDurationSec: 20,
    };
    const config = { type: "pvp-layers", show: "all" } as Extract<LayoutObjectConfig, { type: "pvp-layers" }>;
    // The stub reads a child as a row when its parent says so.
    const { container } = render(<PvpObject config={config} status={status} now={Date.parse(status.sampledAt!)} H={1080} />);
    const root = container.firstElementChild as HTMLElement;
    root.setAttribute("data-box", "");
    act(() => {
      g.window.dispatchEvent(new Event("resize"));
    });
    assert.match(root.textContent ?? "", /\+2 more/, "three rows of 120px in a 120px box clip two of them");
  });

  test("a scores object sizes its strip to its box", (t) => {
    stubLayout(t);
    withoutResizeObserver(t);
    const team = (id: string, score: number): ScoreTeamDTO => ({
      id, abbreviation: `T${id}`, name: `Team ${id}`, displayName: `Team ${id}`,
      color: null, logo: null, record: null, score,
    });
    const game: ScoreGameDTO = {
      eventId: "e1", league: "mlb", sport: "baseball", state: "in", delayed: false,
      detail: "Top 3rd", shortDetail: "Top 3rd", clock: "", startsAt: "2026-08-14T18:05:00.000Z", venue: null,
      away: team("1", 0), home: team("2", 1), situation: null,
    };
    const status: ScoresStatusDTO = { connected: true, games: [game], scoreRev: 0, lastEvents: [], fetchedAt: null, error: null };
    const config = { type: "scores", game: "auto", detail: true } as Extract<LayoutObjectConfig, { type: "scores" }>;
    const { container } = render(<ScoresObject config={config} scores={status} known />);
    const el = container.querySelector<HTMLElement>(".score-object");
    assert.ok(el, "the scores object drew no box");
    assert.ok(el.style.getPropertyValue("--score-fit-scale") !== "", "the strip was never fitted to its box");
  });
});
