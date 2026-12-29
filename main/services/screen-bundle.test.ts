import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { pruneBundle, toBundleScreen } from "./screen-bundle.js";
import type { ViewBundle } from "../types/view-bundle.js";
import type { Output } from "../types/views.js";

const obj = (id: string, config: Record<string, unknown>) => ({ id, x: 0, y: 0, w: 1, h: 1, z: 0, style: {}, config });
const custom = (id: string, objects: unknown[] = [], over: Record<string, unknown> = {}) => ({
  id, name: id, kind: "custom", createdAt: 0, layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects }, ...over,
});

describe("a screen as a file holds it", () => {
  const everything: Required<Output> = {
    id: "display-4", name: "Lobby", slug: "lobby", viewId: "view-1", blackout: true, locked: true, hideTopBar: true,
    allowHls: false, videoQuality: "720p", groups: ["g-0000000a", "g-gone"], textSize: 120, rotation: 90, videoMode: "1080p59.94",
  };

  test("carries how it is set, and its groups by name; not blackout, nor the video mode of a port on this machine", () => {
    assert.deepEqual(toBundleScreen(everything, new Map([["g-0000000a", "Front of house"]])), {
      id: "display-4", name: "Lobby", slug: "lobby", viewId: "view-1", locked: true, hideTopBar: true,
      allowHls: false, videoQuality: "720p", groups: ["Front of house"], textSize: 120, rotation: 90,
    });
  });
});

describe("cutting a file down to what was chosen", () => {
  const row = { "st-1": [] };
  // left: screens s1 and s2. right: s3, and it embeds strip. alone: no screen.
  const file = {
    kind: "stage-utility-screens", version: 1, appVersion: "1", createdAt: "", source: { server: "Elsewhere" },
    roots: ["left", "right", "alone"],
    screens: [
      { id: "s1", name: "One", viewId: "left" }, { id: "s2", name: "Two", viewId: "left" }, { id: "s3", name: "Three", viewId: "right" },
    ],
    views: [
      custom("left", [
        obj("n-left", { type: "notes" }), obj("g-left", { type: "slots-grid", boardId: "b-left" }), obj("i-left", { type: "image", src: "/layout-images/left.png" }),
        obj("i-gone", { type: "image", src: "/layout-images/left-gone.png" }), obj("o-left", { type: "osc-button", targetId: "osc-left" }),
        obj("v-left", { type: "video", feedId: "program" }), obj("v-both", { type: "video", feedId: "wide" }),
      ], { serviceCueLayoutId: "cue-left" }),
      custom("right", [obj("e", { type: "view-embed", viewId: "strip" }), obj("r-right", { type: "rosstalk-button", targetId: "rt-right" })]),
      custom("strip", [obj("n-strip", { type: "notes" }), obj("v-strip", { type: "video", feedId: "wide" }), obj("g-strip", { type: "slots-grid", boardId: "b-strip" })]),
      custom("alone"),
    ],
    sideData: {
      slots: { "b-left": row, "b-strip": row },
      boards: { "b-left": { name: "Left", columnWidthIn: null }, "b-strip": { name: "Strip", columnWidthIn: null } },
      notes: { "n-left": { text: "l" }, "n-strip": { text: "s" } },
      serviceCueLayouts: [{ id: "cue-left", name: "Left cue" }],
    },
    targets: { osc: [{ id: "osc-left" }], rosstalk: [{ id: "rt-right" }] },
    feeds: [{ id: "program" }, { id: "wide" }],
    images: { "layout-images/left.png": "AA==" },
    missingImages: ["layout-images/left-gone.png"],
  } as unknown as ViewBundle;
  const ids = (list: readonly { id: string }[] | undefined) => (list ?? []).map((x) => x.id);

  test("dropping one of two screens on a view keeps the view and all it uses", () => {
    const kept = pruneBundle(file, { screens: ["s2"], views: [] });
    assert.deepEqual(ids(kept.screens), ["s2"]);
    assert.deepEqual(ids(kept.views), ["left"]);
    assert.deepEqual(Object.keys(kept.sideData.boards!), ["b-left"]);
    assert.deepEqual(Object.keys(kept.sideData.slots), ["b-left"]);
    assert.deepEqual(Object.keys(kept.sideData.notes), ["n-left"]);
    assert.deepEqual(ids(kept.sideData.serviceCueLayouts), ["cue-left"]);
    assert.deepEqual(kept.targets, { osc: [{ id: "osc-left" }], rosstalk: [] });
    assert.deepEqual(ids(kept.feeds), ["program", "wide"]);
    assert.deepEqual(Object.keys(kept.images), ["layout-images/left.png"]);
    assert.deepEqual(kept.missingImages, ["layout-images/left-gone.png"]);
  });

  test("dropping both, with the view unticked, drops the view and everything only it used", () => {
    const kept = pruneBundle(file, { screens: ["s3"], views: ["alone"] });
    assert.deepEqual(kept.roots, ["right", "alone"]);
    assert.deepEqual(ids(kept.views), ["right", "strip", "alone"], "a view a kept one embeds must stay");
    assert.deepEqual(Object.keys(kept.sideData.boards!), ["b-strip"]);
    assert.deepEqual(Object.keys(kept.sideData.slots), ["b-strip"]);
    assert.deepEqual(Object.keys(kept.sideData.notes), ["n-strip"]);
    assert.deepEqual(kept.sideData.serviceCueLayouts, []);
    assert.deepEqual(kept.targets, { osc: [], rosstalk: [{ id: "rt-right" }] });
    assert.deepEqual(ids(kept.feeds), ["wide"]);
    assert.deepEqual(kept.images, {});
    assert.deepEqual(kept.missingImages, []);
  });

  test("a view still ticked stays when its last screen is not", () => {
    assert.deepEqual(ids(pruneBundle(file, { screens: [], views: ["left"] }).views), ["left"]);
  });

  test("a file from before boards keeps the rows its kept views show, by the view's or the widget's own id", () => {
    const old = {
      ...file, screens: undefined, kind: "stage-utility-view",
      views: [{ id: "mics", name: "Mics", kind: "slots", createdAt: 0 }, custom("wall", [obj("grid", { type: "slots-grid", source: "inline" })])],
      sideData: { slots: { mics: row, grid: row }, notes: {}, serviceCueLayouts: [] },
    } as unknown as ViewBundle;
    assert.deepEqual(Object.keys(pruneBundle(old, { screens: [], views: ["mics"] }).sideData.slots), ["mics"]);
    assert.deepEqual(Object.keys(pruneBundle(old, { screens: [], views: ["wall"] }).sideData.slots), ["grid"]);
  });
});
