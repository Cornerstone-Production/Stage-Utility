// A slot photo in the editor canvas asks for the size it is drawn at, and the canvas draws
// its content at design size under a CSS scale() that no ResizeObserver reports on the photo.
// <VisualScale scale={scale}> around the canvas content is what tells usePhotoSize to measure
// again when the pane (and so the scale) changes. Pin that provider's value to 1 and the photo
// keeps the size it asked for at the first scale: a sharp-enough photo blurs when the pane
// grows, which no type check and no other test sees.
//
// jsdom lays nothing out, so the photo box's drawn size is stubbed as a base size times the
// scale() of the layer it sits in, the pane is resized with a window resize event, and the
// photo's own ResizeObserver is inert: only the scale can make it measure again. NOT unit-tested:
// that the transform and the photo agree in a real browser (jsdom loads no stylesheet and reports
// every size as 0); the sizes here are stubs of what a browser would report.

import { strict as assert } from "node:assert";
import { after, test } from "node:test";

import { installDom } from "../test-dom.js";

const teardown = installDom();

const { render, cleanup, act } = await import("@testing-library/react");
const React = await import("react");
const { EditorCanvas } = await import("./layout-editor.js");

const CANVAS = { width: 1920, height: 1080, background: null };
let pane = { width: 960, height: 540 };
/** Drawn size of the photo box at scale 1, in CSS px. */
const BASE = 400;

const realRect = Element.prototype.getBoundingClientRect;
const RealRO = globalThis.ResizeObserver;
/** The product of every scale() on `start` and the layers above it. */
function scaleOf(start: Element | null): number {
  let k = 1;
  for (let el = start; el; el = el.parentElement) {
    const m = /scale\(([\d.]+)\)/.exec((el as HTMLElement).style?.transform ?? "");
    if (m) k *= Number(m[1]);
  }
  return k;
}
Element.prototype.getBoundingClientRect = function (this: Element) {
  let size = pane;
  if (this.classList.contains("slot-photo")) {
    const k = scaleOf(this);
    size = { width: BASE * k, height: BASE * k };
  }
  return { ...size, top: 0, left: 0, right: size.width, bottom: size.height, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
};
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

after(() => {
  cleanup();
  Element.prototype.getBoundingClientRect = realRect;
  globalThis.ResizeObserver = RealRO;
  teardown();
});

const PHOTO = "https://avatars.planningcenteronline.com/uploads/person/100000001-1600000000/avatar.2.png?g=1000x1000";
const SLOT = {
  id: "s1",
  channel: "1",
  order: 0,
  link: { kind: "pco", matchBy: "person", personId: "p1" },
  displayName: "Jordan Example",
  photoUrl: PHOTO,
  device: { status: "none", rf: null, battery: null, freq: null, audioLevel: null, charge: null, iemCharge: null, label: null, iemLabel: null },
};
const OBJECTS = [{ id: "o1", x: 0, y: 0, w: 1, h: 1, z: 1, config: { type: "slots-grid", source: "inline" }, style: {} }];

test("the photo in the editor canvas asks for more when the pane, and so the scale, grows", () => {
  const { container } = render(
    React.createElement(EditorCanvas as never, {
      canvas: CANVAS,
      objects: OBJECTS,
      selectedId: null,
      selectedIds: new Set<string>(),
      gridOn: false,
      alignOn: false,
      locked: false,
      ctx: { now: Date.now(), H: 0, interactive: false, state: { slotsByLayoutObject: { o1: [SLOT] } } },
      ndiSource: null,
      interactive: false,
      onSelect: () => {},
      onMarqueeSelect: () => {},
      onGeom: () => {},
      onGeomMany: () => {},
      onCommitStart: () => {},
      onReparent: () => {},
    } as never),
  );
  const asked = () => {
    const src = container.querySelector("img")?.getAttribute("src");
    return src ? new URLSearchParams(src.split("?")[1]).get("s") : null;
  };
  // 960 wide is a 0.5 scale: the photo box is drawn 200px.
  assert.equal(asked(), "256");
  // 1920 wide is scale 1: drawn 400px, which the 256 rung no longer covers.
  pane = { width: 1920, height: 1080 };
  act(() => {
    window.dispatchEvent(new Event("resize"));
  });
  assert.equal(asked(), "512", "the canvas scaled and the photo kept the size it asked for at the old scale");
});
