import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { collectRefs } from "./view-refs.js";
import type { View, LayoutObject } from "../types/views.js";

// Export is only as good as this walk: a reference it misses is a hole in the
// imported layout, and one it invents is a file that will not build.

const obj = (id: string, config: Record<string, unknown>): LayoutObject =>
  ({ id, x: 0, y: 0, w: 10, h: 10, z: 0, style: {}, config }) as unknown as LayoutObject;

const view = (id: string, objects: LayoutObject[]): View =>
  ({
    id, name: id, kind: "custom", createdAt: 0,
    layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects },
  }) as unknown as View;

describe("what a view points at", () => {
  test("an embedded view is collected", () => {
    const a = view("view-1", [obj("o1", { type: "view-embed", viewId: "view-2" })]);
    const b = view("view-2", []);
    assert.deepEqual(collectRefs([a, b], "view-1").embeddedViewIds, ["view-2"]);
  });

  test("embedding is followed transitively, and never loops", () => {
    // A cycle is possible to author and must not hang the export.
    const a = view("view-1", [obj("o1", { type: "view-embed", viewId: "view-2" })]);
    const b = view("view-2", [obj("o2", { type: "view-embed", viewId: "view-1" })]);
    assert.deepEqual(collectRefs([a, b], "view-1").embeddedViewIds, ["view-2"]);
  });

  test("a slots widget embeds no view: the board it shows is what travels", () => {
    // A board can be shared by several screens; the widget points at the board,
    // and exporting the screen it once copied from would drag a view along that
    // the layout does not draw.
    const a = view("view-1", [obj("o1", { type: "slots-grid", boardId: "b-left" })]);
    const r = collectRefs([a, view("view-9", [])], "view-1");
    assert.deepEqual(r.embeddedViewIds, []);
    assert.deepEqual(r.boardIds, ["b-left"]);
  });

  test("a slots screen's board is collected, and one board shown twice is listed once", () => {
    const wall = { id: "wall", name: "wall", kind: "slots", createdAt: 0, boardId: "b-left" } as unknown as View;
    const pad = view("pad", [
      obj("o1", { type: "view-embed", viewId: "wall" }),
      obj("o2", { type: "slots-grid", boardId: "b-left" }),
      obj("o3", { type: "slots-grid", boardId: "b-right" }),
    ]);
    assert.deepEqual(collectRefs([pad, wall], "pad").boardIds.sort(), ["b-left", "b-right"]);
  });

  test("nested container children are walked", () => {
    const child = obj("deep", { type: "image", src: "/layout-images/abc.png" });
    const parent = { ...obj("box", { type: "container" }), children: [child] } as LayoutObject;
    const r = collectRefs([view("view-1", [parent])], "view-1");
    assert.deepEqual(r.imageFiles, ["layout-images/abc.png"]);
    assert.ok(r.objectIds.includes("deep"), "a child object was not collected");
  });

  test("an image src with a query is not taken as part of the filename", () => {
    // Taking it as one yields a ref the image reader then refuses, so the image
    // silently does not travel.
    const v = view("view-1", [obj("o1", { type: "image", src: "/layout-images/abc.png?v=2" })]);
    assert.deepEqual(collectRefs([v], "view-1").imageFiles, ["layout-images/abc.png"]);
  });

  test("targets are collected by id", () => {
    const v = view("view-1", [
      obj("o1", { type: "osc-button", targetId: "osc-a", address: "/x", args: [] }),
      obj("o2", { type: "rosstalk-button", targetId: "ross-a", commandId: "cut" }),
    ]);
    const r = collectRefs([v], "view-1");
    assert.deepEqual(r.oscTargetIds, ["osc-a"]);
    assert.deepEqual(r.rosstalkTargetIds, ["ross-a"]);
  });

  test("hardware bindings land in the rebind list, not silently dropped", () => {
    const v = view("view-1", [
      obj("o1", { type: "wireless-channel", channelId: "conn-7::3", label: "Handheld 3" }),
      obj("o2", { type: "spl-meter", meterId: "FOH::Main", metricKey: "spl" }),
    ]);
    const kinds = collectRefs([v], "view-1").unresolvable.map((u) => u.kind).sort();
    assert.deepEqual(kinds, ["spl", "wireless"]);
  });

  test("a rebind entry names the view its object lives in", () => {
    // Not the root: an embedded view's object needs ITS editor opened, and an
    // object id alone does not say which one that is.
    const a = view("view-1", [obj("o1", { type: "view-embed", viewId: "view-2" })]);
    const b = view("view-2", [
      obj("o2", { type: "wireless-channel", channelId: "conn-1::1", label: "Deep" }),
    ]);
    const u = collectRefs([a, b], "view-1").unresolvable;
    assert.equal(u.length, 1);
    assert.equal(u[0].viewId, "view-2", "the entry points at the wrong editor");
  });

  test("a screen tile is rebind work, and is NOT a view reference", () => {
    // Both halves matter and they pull opposite ways. An outputId is not a view
    // id, so putting it in embeddedViewIds would make export chase a view that
    // does not exist; but a bundle carries no outputs either, so leaving it out
    // of the work list entirely lands every screen tile pointing at nothing with
    // nobody told. It belongs in exactly one of the two lists.
    const v = view("view-1", [
      obj("o1", { type: "screen-embed", outputId: "out-1", showLabel: true }),
    ]);
    const r = collectRefs([v], "view-1");
    assert.deepEqual(r.embeddedViewIds, [], "an output id was chased as a view");
    assert.deepEqual(
      r.unresolvable.map((u) => ({ kind: u.kind, objectId: u.objectId, value: u.value })),
      [{ kind: "output", objectId: "o1", value: "out-1" }],
      "the screen tile is missing from the import work list",
    );
  });

  test("two screen tiles on the same wall are told apart by the id they point at", () => {
    // A bundle carries no outputs, so there is no screen name to read. The row
    // reads "Embedded screen, in <view>" for both, and the bound id under it
    // (`value`) is what tells them apart. The label is "", never an object id.
    const v = view("view-1", [
      obj("o1", { type: "screen-embed", outputId: "out-1" }),
      obj("o2", { type: "screen-embed", outputId: "out-2" }),
    ]);
    const u = collectRefs([v], "view-1").unresolvable;
    assert.deepEqual(u.map((x) => x.value), ["out-1", "out-2"]);
    assert.deepEqual(u.map((x) => x.label), ["", ""]);
  });

  test("a row never leads with an object id, and says its type and its view", () => {
    // Video, Embedded screen, SPL meter and people counter widgets have no name
    // of their own here: label is "" and the type and view name the row.
    const v = { ...view("view-1", [
      obj("o-video", { type: "video", feedId: "program" }),
      obj("o-screen", { type: "screen-embed", outputId: "out-1" }),
      obj("o-spl", { type: "spl-meter", meterId: "m-1" }),
      obj("o-zone", { type: "people-counter", zoneId: "z-1" }),
      obj("o-mic", { type: "wireless-channel", channelId: "c-1::1", label: "Handheld 3" }),
      obj("o-zone2", { type: "people-counter", zoneId: "z-2", label: "Lobby" }),
    ]), name: "Wall" } as View;
    const u = collectRefs([v], "view-1").unresolvable;
    assert.deepEqual(
      u.map((x) => [x.objectType, x.label, x.viewName]),
      [
        ["video", "", "Wall"],
        ["screen-embed", "", "Wall"],
        ["spl-meter", "", "Wall"],
        ["people-counter", "", "Wall"],
        ["wireless-channel", "Handheld 3", "Wall"],
        ["people-counter", "Lobby", "Wall"],
      ],
    );
    for (const x of u) assert.ok(!x.label.startsWith("o-"), `label "${x.label}" is an object id`);
  });

  test("an embedded view's object carries the embedded view's name", () => {
    const a = view("view-1", [obj("o1", { type: "view-embed", viewId: "view-2" })]);
    const b = { ...view("view-2", [obj("o2", { type: "video", feedId: "cam" })]), name: "Camera wall" } as View;
    assert.equal(collectRefs([a, b], "view-1").unresolvable[0].viewName, "Camera wall");
  });

  test("a screen tile with no screen chosen yet is not work", () => {
    // Nothing to repoint. Listing it would put "fix this" beside an object the
    // operator has not finished placing.
    const v = view("view-1", [obj("o1", { type: "screen-embed", outputId: null })]);
    assert.deepEqual(collectRefs([v], "view-1").unresolvable, []);
  });

  test("a video widget inside a container yields one video-feed ref", () => {
    // Same shape as the screen tile above, and the same reason: feedId is not a
    // view id (so it must not leak into embeddedViewIds), but a bundle carries
    // no feeds either (so it must not be silently dropped). Nested inside a
    // container, so the walk's recursion is what is actually under test — a
    // top-level object alone would not catch a push that only ran at depth 0.
    const child = obj("deep", { type: "video", feedId: "program", fit: "contain" });
    const parent = { ...obj("box", { type: "container" }), children: [child] } as LayoutObject;
    const r = collectRefs([view("view-1", [parent])], "view-1");
    assert.deepEqual(r.embeddedViewIds, [], "a feed id was chased as a view");
    assert.deepEqual(
      r.unresolvable.map((u) => ({ kind: u.kind, objectId: u.objectId, value: u.value })),
      [{ kind: "video-feed", objectId: "deep", value: "program" }],
      "the video widget is missing from the import work list",
    );
  });

  test("a video widget with no feed chosen yet is not work", () => {
    const v = view("view-1", [obj("o1", { type: "video", feedId: null })]);
    assert.deepEqual(collectRefs([v], "view-1").unresolvable, []);
  });

  test("integration status and the primary ProPresenter are NOT rebind work", () => {
    // Their ids are fixed constants and "default" — they resolve on any install
    // that has the integration configured, so listing them would be noise.
    const v = view("view-1", [
      obj("o1", { type: "integration-status", integrationId: "obs" }),
      obj("o2", { type: "propresenter-slide", propresenterInstanceId: "default" }),
    ]);
    assert.deepEqual(collectRefs([v], "view-1").unresolvable, []);
  });
});
