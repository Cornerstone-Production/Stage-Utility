// A slot photo follows the scale() it is drawn under, not just its own box.
//
// A custom layout's canvas is fitted with `transform: scale()`, and so is the
// layout editor's canvas and the editor's shape preview. A transform changes what
// is drawn and never a box's layout size, so the slot's ResizeObserver does not
// fire when it changes: a screen that first drew small (a windowed launch, then
// fullscreen; an HDMI mode change) asked for a small photo and kept it until a
// refresh. The scaled containers now provide their scale through VisualScale and
// usePhotoSize re-measures when it changes.
//
// The observers here are recorded, so a test fires exactly the ones a browser
// would: the canvas host's, never the slot's. jsdom has no layout, so the photo
// box's drawn size reads the transforms off its ancestors, the way
// getBoundingClientRect folds them in. Whether the new photo is in the paint
// after the grow, and the iframe preview's FRAME_SCALE_EVENT path (Screens
// cards), need real layout and were driven in a browser, not unit-tested.

import { strict as assert } from "node:assert";
import { after, describe, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { eventually, installDom } from "../test-dom.js";
import { idleReads } from "../test-fixtures/idle-reads.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installDom();

const { DEFAULT_STAGE_STATE } = await import("./test-render-ctx.js");

// Recording ResizeObserver: lets the test fire exactly the observers a browser
// would fire, and no others.
type Rec = { cb: () => void; els: Element[] };
const observers: Rec[] = [];
class RecordingRO {
  rec: Rec;
  constructor(cb: () => void) {
    this.rec = { cb, els: [] };
    observers.push(this.rec);
  }
  observe(el: Element) { this.rec.els.push(el); }
  unobserve() {}
  disconnect() { const i = observers.indexOf(this.rec); if (i >= 0) observers.splice(i, 1); }
}
(globalThis as Record<string, unknown>).ResizeObserver = RecordingRO;
(window as unknown as Record<string, unknown>).ResizeObserver = RecordingRO;

const PHOTO = "https://avatars.planningcenteronline.com/uploads/person/100000001-1600000000/avatar.2.png?g=1000x1000";
const STATE = {
  ...DEFAULT_STAGE_STATE,
  pcoConfigured: true, slotsByView: {},
  slotsByLayoutObject: {
    grid: [{
      id: "s1", channel: "1", order: 0,
      link: { kind: "pco", matchBy: "person", personId: "p1" },
      displayName: "Jordan Example", photoUrl: PHOTO,
      device: { status: "none", rf: null, battery: null, freq: null, audioLevel: null, charge: null, iemCharge: null, label: null, iemLabel: null },
    }],
  },
};
// The grid reads the live item beside its slots; this file is about neither.
fakeNetwork({ ...idleReads("GET /api/pco/live"), "GET /api/state": () => STATE });
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { LayoutRenderer } = await import("./layout-renderer.js");
const settle = () => new Promise((r) => setTimeout(r, 0));
after(async () => { cleanup(); await settle(); teardown(); });

const PHOTO_BOX = { width: 200, height: 360 }; // design px, before transform
const viewport = { w: 640, h: 360 };

function drawnScale(el: Element): number {
  let s = 1;
  for (let p = el.parentElement; p; p = p.parentElement) {
    const m = /scale\(([\d.]+)\)/.exec(p.style.transform);
    if (m) s *= Number(m[1]);
  }
  return s;
}
const sOf = (c: HTMLElement) => new URLSearchParams((c.querySelector("img")?.getAttribute("src") ?? "").split("?")[1]).get("s");

function install(t: { after: (fn: () => void) => void }) {
  const proto = window.HTMLElement.prototype;
  const realRect = proto.getBoundingClientRect;
  Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => viewport.w });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => viewport.h });
  proto.getBoundingClientRect = function (this: HTMLElement) {
    const s = this.classList.contains("slot-photo") ? drawnScale(this) : 0;
    const width = PHOTO_BOX.width * s, height = PHOTO_BOX.height * s;
    return { width, height, x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, toJSON() {} } as DOMRect;
  };
  // A loaded fit-inside PCO image of a square original is s x s.
  const ip = window.HTMLImageElement.prototype;
  const nat = function (this: HTMLImageElement) { return Number(new URLSearchParams((this.getAttribute("src") ?? "").split("?")[1]).get("s")) || 1000; };
  Object.defineProperty(ip, "naturalWidth", { configurable: true, get: nat });
  Object.defineProperty(ip, "naturalHeight", { configurable: true, get: nat });
  t.after(() => { proto.getBoundingClientRect = realRect; cleanup(); });
}

const LAYOUT = {
  canvas: { width: 1920, height: 1080, fit: "contain" },
  objects: [{ id: "grid", x: 0, y: 0, w: 0.5, h: 0.5, z: 1, config: { type: "slots-grid", source: "inline", sourceViewId: null } }],
};

async function mount(): Promise<HTMLElement> {
  let container!: HTMLElement;
  await act(async () => {
    ({ container } = render(React.createElement(LayoutRenderer, { layout: LAYOUT, viewId: "view-2", surface: "display" } as never)));
    await settle();
  });
  await eventually(() => assert.ok(container.querySelector("img")?.getAttribute("src"), "no photo yet"));
  return container;
}

/** Fire the observers a browser would fire for a window resize: the ones on
 *  elements whose LAYOUT size changed. Under scale() that is the canvas host only. */
async function fire(pred: (el: Element) => boolean) {
  await act(async () => {
    for (const r of [...observers]) if (r.els.some(pred)) r.cb();
    await settle();
  });
}

const grown = async () => {
  viewport.w = 1920; viewport.h = 1080;
  await fire((el) => !(el as HTMLElement).classList.contains("slot-photo")); // canvas host only
};

describe("a photo on a letterboxed layout after the window grows", () => {
  test("asks for the size it is now drawn at, without its own observer firing", async (t) => {
    install(t);
    viewport.w = 640; viewport.h = 360; // first paint at 1/3 scale
    const c = await mount();
    assert.equal(sOf(c), "128");
    await act(async () => { c.querySelector("img")!.dispatchEvent(new window.Event("load")); await settle(); });

    await grown();
    assert.equal(sOf(c), "384", "drawn 360px tall, still asking for the photo it asked for at 120px");
  });

  test("a fresh mount at full size asks for the same rung", async (t) => {
    install(t);
    viewport.w = 1920; viewport.h = 1080;
    assert.equal(sOf(await mount()), "384");
  });
});

describe("a photo in the editor's shape preview after the editor grows", () => {
  test("follows the preview's scale", async (t) => {
    install(t);
    viewport.w = 1024; viewport.h = 768; // the renderer's own viewport: never changes
    const { ShapePreview } = await import("../editor/preview-shape.js");
    const shape = { id: "panel", label: "Panel", vp: { w: 1024, h: 768 } };
    const draw = (avail: { w: number; h: number }) =>
      React.createElement(ShapePreview, { shape, layout: LAYOUT, viewId: "view-2", ndiSource: null, surface: "display", avail } as never);
    let container!: HTMLElement;
    let rerender!: (ui: React.ReactElement) => void;
    await act(async () => {
      ({ container, rerender } = render(draw({ w: 256, h: 192 }))); // preview at 0.25
      await settle();
    });
    await eventually(() => assert.ok(container.querySelector("img")?.getAttribute("src"), "no photo yet"));
    await act(async () => { container.querySelector("img")!.dispatchEvent(new window.Event("load")); await settle(); });
    const small = Number(sOf(container));

    // The editor gets room: only the preview's own transform changes. No observer fires.
    await act(async () => { rerender(draw({ w: 1024, h: 768 })); await settle(); });
    assert.ok(Number(sOf(container)) > small, `still asking for ${small} after the preview scaled 4x`);
  });
});
