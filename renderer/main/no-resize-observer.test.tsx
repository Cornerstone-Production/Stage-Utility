// A stage display on a browser WITHOUT ResizeObserver still draws, and still
// follows its box.
//
// The Ross Ultritouch panels run DashBoard's fallback browser, an old engine that
// may have no ResizeObserver; there `new ResizeObserver` throws a ReferenceError.
// A layout effect that does it unguarded throws at mount, and the widget, or the
// whole layout around it, blanks. So every observer in the renderer goes through
// observeResize (lib/use-element-size.ts), which measures on mount and on window
// resize when there is no ResizeObserver. That it is the ONLY place one is
// constructed is held by fit-one-measurement.test.ts, which reads the syntax tree
// for every `new ResizeObserver` and lists where each one is.
//
// This file mounts the real things with the global deleted and reads what they
// drew: a whole layout through LayoutRenderer (its canvas scale, and a service
// order, which measures its own rundown), and three objects that measure their box.
//
// jsdom does no layout, so the box sizes are stubbed on HTMLElement.prototype
// and each test restores them in t.after(). WHAT IS NOT HERE: that the fallback
// looks right on a real WebKit. jsdom loads no stylesheet and lays nothing out,
// so that is driven in a browser with the global deleted, not here.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { eventually, installDom, settle } from "../test-dom.js";

const teardown = installDom();

const ITEMS = {
  planId: "plan-1",
  items: [
    { id: "i1", title: "Welcome", itemType: "item", lengthSec: 120, sequence: 1, notesByCategory: {}, description: null },
    { id: "i2", title: "Opening song", itemType: "song", lengthSec: 240, sequence: 2, notesByCategory: {}, description: null },
  ],
  noteCategories: [],
};
const STATE = {
  hourCycle: "24h", timezone: null, barItems: [], barMobileItems: [],
  sidebar: { sections: [], hidden: [] }, outputs: [], views: [], devices: [], pcoConfigured: true,
};
// Installed before anything imports api.ts. Every read but the state and the
// rundown answers "nothing", which is all the other hooks a layout mounts need.
(globalThis as unknown as { fetch: unknown }).fetch = async (url: string) => {
  const p = String(url).split("?")[0];
  const body = p === "/api/state" ? STATE : p === "/api/pco/plan-items" ? ITEMS : null;
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
};
(globalThis as unknown as { EventSource: unknown }).EventSource = class {
  static readonly CONNECTING = 0;
  readyState = 0;
  addEventListener() {}
  removeEventListener() {}
  close() {}
};

const { render, cleanup, act } = await import("@testing-library/react");
const { Readout } = await import("./readout.js");
const { PvpObject } = await import("./pvp-object.js");
const { ScoresObject } = await import("./scores-object.js");
const { LayoutRenderer } = await import("./layout-renderer.js");
import type { PvpLayerDTO, PvpStatusDTO } from "@main/types/pvp";
import type { LayoutObjectConfig } from "@main/types/stage";

const g = globalThis as unknown as { ResizeObserver?: unknown; HTMLElement: { prototype: object }; window: Window };
const RealRO = g.ResizeObserver;

after(async () => {
  g.ResizeObserver = RealRO;
  cleanup();
  await settle();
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

/** The canvas's `scale(…)`, the one the layout measured from its box. */
function canvasScale(c: HTMLElement): number | null {
  for (const el of c.querySelectorAll<HTMLElement>("[style]")) {
    const m = /scale\(([\d.]+)\)/.exec(el.style.transform);
    if (m) return Number(m[1]);
  }
  return null;
}

describe("with no ResizeObserver", () => {
  test("a layout mounts, scales its canvas to its box, follows the window, and draws a service order", async (t) => {
    stubLayout(t);
    withoutResizeObserver(t);
    box.w = 960;
    box.h = 540;
    let container!: HTMLElement;
    await act(async () => {
      ({ container } = render(
        <LayoutRenderer
          {...({
            layout: {
              canvas: { width: 1920, height: 1080 },
              objects: [
                { id: "t1", x: 0, y: 0, w: 0.5, h: 0.2, z: 1, config: { type: "text", text: "STAGE BODY" }, style: { fontSize: 0.1 } },
                { id: "so", x: 0, y: 0.25, w: 0.5, h: 0.7, z: 1, config: { type: "service-order" } },
              ],
            },
            viewId: "view-1",
          } as unknown as Parameters<typeof LayoutRenderer>[0])}
        />,
      ));
      await settle();
    });
    await eventually(() => assert.match(container.textContent ?? "", /STAGE BODY/, "the layout drew nothing"));
    await eventually(() => assert.match(container.textContent ?? "", /Opening song/, "the service order drew no rundown"));
    assert.equal(canvasScale(container), 0.5, "a 960x540 box should draw the 1920x1080 canvas at 0.5");

    box.w = 1920;
    box.h = 1080;
    act(() => {
      g.window.dispatchEvent(new Event("resize"));
    });
    assert.equal(canvasScale(container), 1, "the canvas did not follow a window resize");
  });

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
      mediaSinceAt: null, hidden: false, muted: false, opacity: 1, playbackRate: 1, held: false,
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
