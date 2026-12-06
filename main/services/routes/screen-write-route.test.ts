// POST /api/outputs, PATCH /api/outputs/:id, POST /api/views/:id/surface and
// POST /api/devices/claim, driven through the real route modules and controller.
// A screen is a control surface when the view it shows is a console, so a `mode`
// in a body is refused with that reason from every one of the routes that took it.
//
// The first block is the ORIGINAL call, { name, viewId }, and it is written to
// pass unchanged against the build before createScreen existed: it is the check
// that scripts and integrations posting that body still get what they always did.
//
// Every id and name is invented.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { beforeEach, describe, it } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-screen-write-route-", { home: true });

const { viewRoutes } = await import("./view-routes.js");
const { kioskDeviceRoutes } = await import("./kiosk-device-routes.js");
const { callRoute } = await import("./route-harness.js");
const { stageController, ViewSurfaceChangedError } = await import("../stage-controller.js");
const { screenIsControlSurface } = await import("../../types/views.js");
const { recordSeen, resetKioskPresence } = await import("../kiosk-presence.js");
const { kioskDevicesStore } = await import("../kiosk-devices-store.js");
const { viewsStore } = await import("../views-store.js");

type Mutable = { state: { views: View[]; outputs: Output[]; [k: string]: unknown }; broadcast: () => void; recomputeResolved: () => void };
const ctl = stageController as unknown as Mutable;
ctl.broadcast = () => {};

const layout = { version: 1, canvas: { width: 1920, height: 1080 }, objects: [] };
const NOW = "2026-01-01T00:00:00.000Z";

beforeEach(async () => {
  ctl.state = {
    ...ctl.state,
    views: [
      { id: "wall-a", name: "Lobby loop", kind: "custom", surface: "display", createdAt: NOW, layout },
      { id: "ctl-a", name: "Booth controls", kind: "custom", surface: "console", createdAt: NOW, layout },
    ] as unknown as View[],
    outputs: [
      { id: "display-1", name: "Lobby TV", viewId: "wall-a" },
      { id: "display-2", name: "Hallway TV", viewId: "wall-a" },
      { id: "display-3", name: "Booth panel", viewId: "ctl-a" },
      { id: "display-4", name: "Stage panel", viewId: "ctl-a" },
    ] as unknown as Output[],
  };
  ctl.recomputeResolved();
  resetKioskPresence();
  await kioskDevicesStore.save([]);
});

const post = (url: string, body: unknown) => callRoute(viewRoutes, url, { method: "POST", body });
const outputs = () => stageController.getState().outputs;
const views = () => stageController.getState().views;
const controlSurfaces = (viewId: string) =>
  outputs().filter((o) => o.viewId === viewId).map((o) => screenIsControlSurface(o, views()));

describe("POST /api/outputs — the original { name, viewId } call", () => {
  it("answers 201 with the state, and the new screen is exactly { id, name, viewId }", async () => {
    const r = await post("/api/outputs", { name: "Cafe TV", viewId: "wall-a" });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const created = outputs().find((o) => o.name === "Cafe TV");
    assert.ok(created, "no screen was made");
    assert.deepEqual(Object.keys(created!).sort(), ["id", "name", "viewId"], "the new screen carries a field the original call never wrote");
    assert.equal(created!.viewId, "wall-a");
    assert.equal(views().length, 2, "a view was made for a call that did not ask for one");
    const body = r.json as { outputs: Output[] };
    assert.ok(body.outputs.some((o) => o.name === "Cafe TV"), "the answer is not the state");
  });

  it("answers the id of the screen it made, so a client need not look for it in the state", async () => {
    const r = await post("/api/outputs", { name: "Cafe TV", viewId: "wall-a" });
    const made = outputs().find((o) => o.name === "Cafe TV")!;
    assert.equal((r.json as { outputId: string }).outputId, made.id);
  });

  it("with no body at all makes 'Display N' routed nowhere", async () => {
    const r = await post("/api/outputs", {});
    assert.equal(r.status, 201);
    const created = outputs()[outputs().length - 1];
    assert.match(created.name, /^Display \d+$/);
    assert.equal(created.viewId, null);
  });

  it("ignores a name or viewId of the wrong type, as it always did", async () => {
    const r = await post("/api/outputs", { name: 7, viewId: 7 });
    assert.equal(r.status, 201);
    assert.equal(outputs()[outputs().length - 1].viewId, null);
  });
});

describe("POST /api/outputs — the guided creation fields", () => {
  it("makes a control surface with a new view, a slug and the sidebar listing off", async () => {
    const r = await post("/api/outputs", { name: "Wing", newView: "control", slug: "wing", showInSidebar: false });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const made = outputs().find((o) => o.name === "Wing")!;
    assert.equal(screenIsControlSurface(made, views()), true);
    assert.equal("mode" in made, false, "a screen has no stored role");
    assert.equal(made.slug, "wing");
    const v = views().find((x) => x.id === made.viewId)!;
    assert.equal(v.name, "Wing");
    assert.equal(v.surface, "console");
    assert.equal(v.showInSidebar, false);
  });

  it("makes a read-only screen with a new wall view", async () => {
    const r = await post("/api/outputs", { name: "Atrium", newView: "wall" });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const made = outputs().find((o) => o.name === "Atrium")!;
    assert.equal(views().find((x) => x.id === made.viewId)!.surface, "display");
    assert.equal(screenIsControlSurface(made, views()), false);
  });

  it("makes a Mic Slots view when the wall view's kind is slots, and answers a control surface of that kind with a 400", async () => {
    const r = await post("/api/outputs", { name: "Lobby", newView: "wall", viewKind: "slots" });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const made = outputs().find((o) => o.name === "Lobby")!;
    assert.equal(views().find((x) => x.id === made.viewId)!.kind, "slots");
    const refused = await post("/api/outputs", { name: "Nope", newView: "control", viewKind: "slots" });
    assert.equal(refused.status, 400);
    assert.match((refused.json as { error: string }).error, /only as a custom layout/);
    assert.equal(outputs().some((o) => o.name === "Nope"), false);
  });

  it("starts the view from the layout in the body", async () => {
    const layoutBody = { version: 1, canvas: { width: 1280, height: 400 }, objects: [{ id: "a", x: 0, y: 0, w: 1, h: 1, z: 1, config: { type: "text", text: "Hi" } }] };
    const r = await post("/api/outputs", { name: "Strip", newView: "control", layout: layoutBody });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const made = outputs().find((o) => o.name === "Strip")!;
    assert.equal(views().find((x) => x.id === made.viewId)!.layout?.objects.length, 1);
  });

  it("refuses a viewKind or layout of the wrong shape", async () => {
    for (const body of [{ newView: "wall", viewKind: "kiosk" }, { newView: "wall", viewKind: 3 }, { newView: "wall", layout: "blank" }, { newView: "wall", layout: { objects: [] } }]) {
      const r = await post("/api/outputs", body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal(outputs().length, 4);
  });

  it("shows an existing console of either kind: the screen is a control surface", async () => {
    const r = await post("/api/outputs", { name: "Wing", viewId: "ctl-a", showInSidebar: false });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal(screenIsControlSurface(outputs().find((o) => o.name === "Wing")!, views()), true);
  });

  it("refuses a mode with a 400 that says the view decides, and creates nothing", async () => {
    for (const mode of ["panel", "display", "kiosk", null]) {
      const r = await post("/api/outputs", { name: "Nope", mode, viewId: "ctl-a" });
      assert.equal(r.status, 400, String(mode));
      assert.match((r.json as { error: string }).error, /takes its role from the view/);
    }
    assert.equal(outputs().length, 4);
  });

  it("refuses a showInSidebar with no control surface to put it on, rather than dropping it", async () => {
    const r = await post("/api/outputs", { name: "Nope", viewId: "wall-a", showInSidebar: false });
    assert.equal(r.status, 400);
    assert.match((r.json as { error: string }).error, /showInSidebar/);
    assert.equal(outputs().length, 4);
  });

  it("refuses a taken slug with a 400, and creates nothing", async () => {
    await post("/api/outputs", { name: "One", slug: "cafe" });
    const r = await post("/api/outputs", { name: "Two", slug: "cafe" });
    assert.equal(r.status, 400);
    assert.match((r.json as { error: string }).error, /already used/);
    assert.equal(outputs().filter((o) => o.name === "Two").length, 0);
  });

  it("refuses a field of the wrong type rather than dropping it", async () => {
    for (const body of [{ newView: true }, { newView: "yes" }, { slug: 5 }, { showInSidebar: "no" }]) {
      const r = await post("/api/outputs", body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal(outputs().length, 4);
  });

  it("names no file on the server when the failing step was a write", async () => {
    (stageController as unknown as Record<string, unknown>).commitViewPatch = async () => {
      throw new Error("EACCES: permission denied, open '/home/pi/.stage-utility/views.json.3.tmp'");
    };
    try {
      const r = await post("/api/outputs", { name: "Doomed", newView: "control", showInSidebar: false });
      assert.equal(r.status, 500);
      assert.ok(!r.body.includes("/home/pi"), `the rollback body names a path: ${r.body}`);
    } finally {
      delete (stageController as unknown as Record<string, unknown>).commitViewPatch;
    }
  });

  it("answers a failure part-way with a 500 that says what was undone", async () => {
    (stageController as unknown as Record<string, unknown>).commitViewPatch = async () => { throw new Error("disk full"); };
    try {
      const r = await post("/api/outputs", { name: "Doomed", newView: "control", showInSidebar: false });
      assert.equal(r.status, 500);
      const j = r.json as { error: string; failed: string; rolledBack: string[]; notRolledBack: string[] };
      assert.equal(j.failed, "set the sidebar listing");
      assert.deepEqual([...j.rolledBack].sort(), ["add the screen", "make the view"]);
      assert.deepEqual(j.notRolledBack, []);
    } finally {
      delete (stageController as unknown as Record<string, unknown>).commitViewPatch;
    }
    assert.equal(outputs().length, 4);
    assert.equal(views().length, 2);
  });
});

describe("PATCH /api/outputs/:id — the view decides", () => {
  const patch = (url: string, body: unknown) => callRoute(viewRoutes, url, { method: "PATCH", body });

  it("refuses a mode with a 400 that says the view decides, and changes nothing", async () => {
    const before = JSON.stringify(outputs());
    for (const mode of ["panel", "display", "kiosk"]) {
      const r = await patch("/api/outputs/display-1", { mode });
      assert.equal(r.status, 400, mode);
      assert.match((r.json as { error: string }).error, /takes its role from the view/);
    }
    // Even alongside a field that is fine: the whole request is refused, so a
    // script is not left believing the screen is a control surface.
    const mixed = await patch("/api/outputs/display-1", { name: "Renamed", mode: "panel" });
    assert.equal(mixed.status, 400);
    assert.equal(JSON.stringify(outputs()), before);
  });

  it("points a screen at a console and it is a control surface; back at a wall view and it is read-only", async () => {
    let r = await patch("/api/outputs/display-1", { viewId: "ctl-a" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(screenIsControlSurface(outputs().find((o) => o.id === "display-1")!, views()), true);
    r = await patch("/api/outputs/display-1", { viewId: "wall-a" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(screenIsControlSurface(outputs().find((o) => o.id === "display-1")!, views()), false);
  });
});

describe("PATCH /api/outputs/:id — expectSurface", () => {
  const patch = (url: string, body: unknown) => callRoute(viewRoutes, url, { method: "PATCH", body });
  const routed = (id: string) => outputs().find((o) => o.id === id)!.viewId;

  it("goes ahead when the view is the kind the caller expected", async () => {
    const r = await patch("/api/outputs/display-1", { viewId: "ctl-a", expectSurface: "console" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(routed("display-1"), "ctl-a");
  });

  it("is a 409 naming what the view is now, and writes nothing, when it is the other kind", async () => {
    // The operator was asked about a wall view and said yes; it is a console now.
    const r = await patch("/api/outputs/display-1", { viewId: "ctl-a", expectSurface: "display" });
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.deepEqual({ code: (r.json as { code: string }).code, surface: (r.json as { surface: string }).surface }, { code: "surface-changed", surface: "console" });
    assert.equal(routed("display-1"), "wall-a", "the screen went live on a view nobody confirmed");
    const live = await patch("/api/outputs/display-3", { viewId: "wall-a", expectSurface: "console" });
    assert.equal(live.status, 409);
    assert.equal(routed("display-3"), "ctl-a");
  });

  it("writes nothing else in the body when it refuses: a rename beside it does not land alone", async () => {
    const r = await patch("/api/outputs/display-1", { name: "Renamed", viewId: "ctl-a", expectSurface: "display" });
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.equal(outputs().find((o) => o.id === "display-1")!.name, "Lobby TV", "a field beside the refused viewId was applied");
    assert.equal(routed("display-1"), "wall-a");
  });

  it("without it the write is allowed whatever the kind: Companion and scripts", async () => {
    const r = await patch("/api/outputs/display-1", { viewId: "ctl-a" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  });

  it("is refused as a 400 when it is not a kind, or has no view to be checked against", async () => {
    for (const body of [
      { viewId: "ctl-a", expectSurface: "kiosk" },
      { viewId: "ctl-a", expectSurface: true },
      { viewId: null, expectSurface: "display" },
      { name: "Renamed", expectSurface: "display" },
    ]) {
      const r = await patch("/api/outputs/display-1", body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal(routed("display-1"), "wall-a");
    assert.equal(outputs().find((o) => o.id === "display-1")!.name, "Lobby TV", "a field beside a refused one was applied");
  });
});

describe("PATCH /api/views/:id refuses before it writes", () => {
  const patch = (url: string, body: unknown) => callRoute(viewRoutes, url, { method: "PATCH", body });
  const wallA = () => views().find((v) => v.id === "wall-a")!;
  const edited = { ...layout, canvas: { width: 1280, height: 720 } };

  it("a stale layoutRev is a 409 with nothing else in the body written", async () => {
    const r = await patch("/api/views/wall-a", { name: "Renamed", layout: edited, layoutRev: 5 });
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.deepEqual([(r.json as { code: string }).code, (r.json as { currentRev: number }).currentRev], ["layout-conflict", 0]);
    assert.equal(wallA().name, "Lobby loop", "a field beside the refused layout was applied");
    assert.deepEqual(wallA().layout, layout);
  });

  it("an unknown ServiceCue layout is a 400 naming it, with nothing else in the body written", async () => {
    const r = await patch("/api/views/wall-a", { name: "Renamed", serviceCueLayoutId: "ghost" });
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.match((r.json as { error: string }).error, /no ServiceCue layout ghost/);
    assert.equal(wallA().name, "Lobby loop", "a field beside the refused ServiceCue layout was applied");
  });

  it("a current layoutRev saves the layout and the rest of the body", async () => {
    const r = await patch("/api/views/wall-a", { name: "Renamed", layout: edited, layoutRev: 0 });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual([wallA().name, wallA().layoutRev], ["Renamed", 1]);
  });
});

describe("PATCH /api/views/:id changing a console's kind", () => {
  const patch = (url: string, body: unknown) => callRoute(viewRoutes, url, { method: "PATCH", body });

  it("refuses a kind with nothing to operate, with the reason, and writes nothing else in the body", async () => {
    const r = await patch("/api/views/ctl-a", { name: "Renamed", kind: "slots" });
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.match((r.json as { error: string }).error, /Booth controls.*cannot be a control surface/s);
    const view = views().find((v) => v.id === "ctl-a")!;
    assert.deepEqual([view.kind, view.name], ["custom", "Booth controls"], "a field beside the refused kind was applied");
    assert.deepEqual(controlSurfaces("ctl-a"), [true, true]);
  });

  it("takes a kind that still has controls, and any kind once the same body makes it a wall view", async () => {
    assert.equal((await patch("/api/views/ctl-a", { kind: "calendar" })).status, 200);
    assert.equal(views().find((v) => v.id === "ctl-a")!.kind, "calendar");
    const r = await post("/api/views/ctl-a/surface", { surface: "display" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    ctl.state = { ...ctl.state, outputs: outputs().filter((o) => o.viewId !== "ctl-a") };
    ctl.state.views = views().map((v) => (v.id === "ctl-a" ? { ...v, surface: "console" } : v));
    const both = await patch("/api/views/ctl-a", { surface: "display", kind: "slots" });
    assert.equal(both.status, 200, JSON.stringify(both.json));
    assert.deepEqual([views().find((v) => v.id === "ctl-a")!.kind, views().find((v) => v.id === "ctl-a")!.surface], ["slots", "display"]);
  });
});

describe("PATCH /api/views/:id with a kind and a surface in one body", () => {
  const patch = (url: string, body: unknown) => callRoute(viewRoutes, url, { method: "PATCH", body });
  const unrouted = () => {
    // A wall view nothing shows, of a kind with nothing to operate.
    ctl.state = { ...ctl.state, views: [...views(), { id: "mics", name: "Mic board", kind: "slots", surface: "display", createdAt: NOW }] as unknown as View[] };
  };
  const shape = (id: string) => {
    const v = views().find((x) => x.id === id)!;
    return { name: v.name, kind: v.kind, surface: v.surface };
  };

  it("makes a wall view a console of a kind that can be one: the kind lands first, and the rename with it", async () => {
    unrouted();
    const r = await patch("/api/views/mics", { name: "Renamed", kind: "custom", surface: "console" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(shape("mics"), { name: "Renamed", kind: "custom", surface: "console" });
  });

  it("makes a console a wall view of any kind: the surface lands first", async () => {
    ctl.state = { ...ctl.state, outputs: outputs().filter((o) => o.viewId !== "ctl-a") };
    const r = await patch("/api/views/ctl-a", { name: "Renamed", kind: "slots", surface: "display" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(shape("ctl-a"), { name: "Renamed", kind: "slots", surface: "display" });
  });

  it("refuses a console of a kind that cannot be one, and writes none of the body", async () => {
    unrouted();
    const r = await patch("/api/views/mics", { name: "Renamed", surface: "console" });
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.match((r.json as { error: string }).error, /cannot be a control surface/);
    assert.deepEqual(shape("mics"), { name: "Mic board", kind: "slots", surface: "display" }, "a field beside the refused surface was applied");
  });

  it("refuses a surface a screen is showing the view on, and writes none of the body", async () => {
    // wall-a is shown by two screens: making it a console would wake both.
    const r = await patch("/api/views/wall-a", { name: "Renamed", kind: "calendar", surface: "console" });
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.match((r.json as { error: string }).error, /"Lobby TV", "Hallway TV"/);
    assert.deepEqual(shape("wall-a"), { name: "Lobby loop", kind: "custom", surface: "display" }, "a field beside the refused surface was applied");
  });
});

describe("POST /api/views/:id/surface", () => {
  const patch = (url: string, body: unknown) => callRoute(viewRoutes, url, { method: "PATCH", body });

  it("refuses a body with no surface, or one that is neither", async () => {
    for (const body of [{}, { surface: "kiosk" }, { surface: 1 }, { surface: null }]) {
      const r = await post("/api/views/wall-a/surface", body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal(views().find((v) => v.id === "wall-a")!.surface, "display");
  });

  it("makes the view a console, and every screen showing it a control surface, and answers the state", async () => {
    const r = await post("/api/views/wall-a/surface", { surface: "console" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const answered = r.json as { views: View[]; outputs: Output[] };
    assert.equal(answered.views.find((v) => v.id === "wall-a")!.surface, "console");
    assert.deepEqual(controlSurfaces("wall-a"), [true, true]);
  });

  it("makes the screens read-only again", async () => {
    const r = await post("/api/views/ctl-a/surface", { surface: "display" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(views().find((v) => v.id === "ctl-a")!.surface, "display");
    assert.deepEqual(controlSurfaces("ctl-a"), [false, false]);
  });

  it("refuses a view that cannot be a control surface with the reason as a 400, and a missing one as a 404", async () => {
    ctl.state = { ...ctl.state, views: [...views(), { id: "mics", name: "Mic board", kind: "slots", createdAt: NOW }] as unknown as View[] };
    const refused = await post("/api/views/mics/surface", { surface: "console" });
    assert.equal(refused.status, 400);
    assert.match((refused.json as { error: string }).error, /Mic board.*Slots view/s);
    const patched = await patch("/api/views/mics", { surface: "console" });
    assert.equal(patched.status, 400, "PATCH took the view the POST refused");
    assert.equal(views().find((v) => v.id === "mics")!.surface, undefined);
    const missing = await post("/api/views/ghost/surface", { surface: "display" });
    assert.equal(missing.status, 404);
    assert.match((missing.json as { error: string }).error, /not found/);
  });

  it("answers a failed write with the 500 shape of POST /api/outputs, and puts the view back", async () => {
    // The write fails at the disk, after the view changed in memory: what a full
    // disk does. setViewSurface puts the view back itself.
    const store = viewsStore as unknown as Record<string, unknown>;
    store.save = async () => { throw new Error("disk full"); };
    try {
      const r = await post("/api/views/wall-a/surface", { surface: "console" });
      assert.equal(r.status, 500);
      const j = r.json as { error: string; failed: string; rolledBack: string[]; notRolledBack: string[] };
      assert.match(j.failed, /make the view a control surface/);
      assert.deepEqual(j.rolledBack, ["make the view a control surface"]);
      assert.deepEqual(j.notRolledBack, []);
    } finally {
      delete store.save;
    }
    assert.equal(views().find((v) => v.id === "wall-a")!.surface, "display");
    assert.deepEqual(controlSurfaces("wall-a"), [false, false]);
  });

  it("answers 409 with the screens as they are now when the list the operator was shown is stale, and writes nothing", async () => {
    const before = JSON.stringify({ views: views(), outputs: outputs() });
    const r = await post("/api/views/wall-a/surface", { surface: "console", screens: ["display-1"] });
    assert.equal(r.status, 409, JSON.stringify(r.json));
    const j = r.json as { error: string; code: string; screens: { id: string; name: string }[] };
    assert.equal(j.code, "screens-changed");
    assert.deepEqual(j.screens, [{ id: "display-1", name: "Lobby TV" }, { id: "display-2", name: "Hallway TV" }]);
    assert.match(j.error, /"Lobby TV", "Hallway TV"/);
    assert.equal(JSON.stringify({ views: views(), outputs: outputs() }), before);
  });

  it("goes ahead when the list matches", async () => {
    const r = await post("/api/views/wall-a/surface", { surface: "console", screens: ["display-2", "display-1"] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(controlSurfaces("wall-a"), [true, true]);
  });

  it("refuses a screens field that is not a list of ids", async () => {
    for (const screens of ["display-1", [1], null, { id: "display-1" }]) {
      const r = await post("/api/views/wall-a/surface", { surface: "console", screens });
      assert.equal(r.status, 400, JSON.stringify(screens));
    }
    assert.equal(views().find((v) => v.id === "wall-a")!.surface, "display");
  });

  it("leaves PATCH /api/views/:id { surface } as it was: it refuses a view that screens are showing", async () => {
    const r = await patch("/api/views/wall-a", { surface: "console" });
    assert.equal(r.status, 400);
    assert.match((r.json as { error: string }).error, /"Lobby TV", "Hallway TV"/);
    assert.equal(views().find((v) => v.id === "wall-a")!.surface, "display");
    assert.deepEqual(controlSurfaces("wall-a"), [false, false], "a read-only screen went live");
  });
});

describe("POST /api/devices/claim — a new screen", () => {
  const device = { id: "kiosk-aaaa", macs: ["aa:bb:cc:dd:ee:ff"], hostname: "lobby-pi", os: "linux", ip: "192.0.2.10" };
  const claim = (body: Record<string, unknown>) => callRoute(kioskDeviceRoutes, "/api/devices/claim", { method: "POST", body: { deviceId: device.id, ...body } });

  it("with no other fields makes a screen named after the device and binds it, as it always did", async () => {
    recordSeen(device);
    const r = await claim({});
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const made = outputs().find((o) => o.name === "lobby-pi");
    assert.ok(made, "no screen named after the device");
    assert.deepEqual(Object.keys(made!).sort(), ["id", "name", "viewId"]);
    assert.equal((await kioskDevicesStore.load()).find((d) => d.id === device.id)?.outputId, made!.id);
  });

  it("answers with the id of the screen it made", async () => {
    recordSeen(device);
    const r = await claim({});
    const made = outputs().find((o) => o.name === "lobby-pi");
    assert.equal((r.json as { outputId: string }).outputId, made!.id);
  });

  it("names the screen 'New screen' for a device that reports an empty hostname, as it always did", async () => {
    recordSeen({ ...device, hostname: "" });
    const r = await claim({});
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(outputs().find((o) => o.id === (r.json as { outputId: string }).outputId)?.name, "New screen");
  });

  it("still takes the name the Screens page used to send as newName", async () => {
    recordSeen(device);
    await claim({ newName: "Atrium" });
    assert.ok(outputs().some((o) => o.name === "Atrium"));
  });

  it("makes the screen from the guided fields and binds the device to it", async () => {
    recordSeen(device);
    const r = await claim({ name: "Wing", newView: "control", slug: "wing", showInSidebar: false });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const made = outputs().find((o) => o.name === "Wing")!;
    assert.equal(screenIsControlSurface(made, views()), true);
    assert.equal(made.slug, "wing");
    assert.equal(views().find((v) => v.id === made.viewId)?.showInSidebar, false);
    assert.equal((await kioskDevicesStore.load()).find((d) => d.id === device.id)?.outputId, made.id);
  });

  it("makes a Mic Slots view when a claim asks for a wall view of that kind", async () => {
    recordSeen(device);
    const r = await claim({ name: "Lobby", newView: "wall", viewKind: "slots" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const made = outputs().find((o) => o.name === "Lobby")!;
    assert.equal(views().find((v) => v.id === made.viewId)?.kind, "slots");
  });

  it("refuses viewKind and layout beside an outputId: they describe a new screen, and the claim names an existing one", async () => {
    recordSeen(device);
    const before = views().length;
    for (const extra of [{ viewKind: "slots" }, { layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects: [] } }]) {
      const r = await claim({ outputId: "display-1", ...extra });
      assert.equal(r.status, 400, JSON.stringify(extra));
      assert.match((r.json as { error: string }).error, /describe a new one/);
    }
    assert.equal(views().length, before);
    assert.equal((await kioskDevicesStore.load()).some((d) => d.id === device.id), false, "the device was bound by a refused claim");
  });

  it("refuses a view that is not there with nothing created and the device still unclaimed", async () => {
    recordSeen(device);
    const r = await claim({ name: "Nope", viewId: "ghost" });
    assert.equal(r.status, 404);
    assert.equal(outputs().length, 4);
    assert.equal(views().length, 2);
    assert.equal((await kioskDevicesStore.load()).length, 0);
  });

  it("refuses a device that is already bound, rather than moving it to a new screen", async () => {
    // Set up as a new screen is offered for a device that is waiting. If another
    // operator bound it meanwhile, a new screen must not silently take it away.
    recordSeen(device);
    assert.equal((await claim({ outputId: "display-1" })).status, 200);
    const count = outputs().length;
    const r = await claim({ name: "Wing" });
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match((r.json as { error: string }).error, /Lobby TV/, "must name the screen it is on");
    assert.equal(outputs().length, count, "a screen was made");
    assert.equal((await kioskDevicesStore.load()).find((d) => d.id === device.id)?.outputId, "display-1", "the device was moved");
  });

  it("two operators setting the same device up at once make one screen, not two", async () => {
    recordSeen(device);
    const count = outputs().length;
    const answers = await Promise.all([claim({ name: "Wing A" }), claim({ name: "Wing B" })]);
    assert.deepEqual(answers.map((r) => r.status).sort(), [200, 500], JSON.stringify(answers.map((r) => r.json)));
    assert.equal(outputs().length, count + 1, "the losing claim left an empty screen behind");
  });

  it("still moves a bound device when the operator names the screen", async () => {
    recordSeen(device);
    await claim({ outputId: "display-1" });
    assert.equal((await claim({ outputId: "display-2" })).status, 200);
    assert.equal((await kioskDevicesStore.load()).find((d) => d.id === device.id)?.outputId, "display-2");
  });

  it("refuses a mode, with nothing created and the device still unclaimed", async () => {
    recordSeen(device);
    for (const body of [{ name: "Nope", mode: "panel", newView: "control" }, { outputId: "display-1", mode: "display" }]) {
      const r = await claim(body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match((r.json as { error: string }).error, /takes its role from the view/);
    }
    assert.equal(outputs().length, 4);
    assert.equal((await kioskDevicesStore.load()).length, 0);
  });

  it("refuses creation fields alongside an existing screen to take over", async () => {
    recordSeen(device);
    const r = await claim({ outputId: "display-1", newView: "control" });
    assert.equal(r.status, 400);
    assert.match((r.json as { error: string }).error, /existing screen/);
    assert.equal((await kioskDevicesStore.load()).length, 0);
  });

  it("puts an existing console back in the sidebar when the binding fails", async () => {
    // The listing is written on a view that existed before the claim, so taking
    // back the screen and any view made for it is not enough.
    recordSeen(device);
    const file = path.join(TMP, "kiosk-devices.json");
    await fs.rm(file, { force: true });
    await fs.mkdir(file);
    try {
      const r = await claim({ name: "Wing", viewId: "ctl-a", showInSidebar: false });
      assert.equal(r.status, 500, JSON.stringify(r.json));
    } finally {
      await fs.rm(file, { recursive: true, force: true });
    }
    assert.equal(outputs().some((o) => o.name === "Wing"), false, "the empty screen was left behind");
    assert.notEqual(views().find((v) => v.id === "ctl-a")!.showInSidebar, false, "the failed claim left the console hidden from the sidebar");
  });

  it("takes the screen AND the view it made back when the binding then fails", async () => {
    recordSeen(device);
    // A directory where the devices file goes: the write onto it cannot succeed.
    const file = path.join(TMP, "kiosk-devices.json");
    await fs.rm(file, { force: true });
    await fs.mkdir(file);
    try {
      const r = await claim({ name: "Wing", newView: "control" });
      // A failure part-way, answered as POST /api/outputs answers one.
      assert.equal(r.status, 500, JSON.stringify(r.json));
      assert.equal((r.json as { failed: string }).failed, "bind the device");
    } finally {
      await fs.rm(file, { recursive: true, force: true });
    }
    assert.equal(outputs().some((o) => o.name === "Wing"), false, "the empty screen was left behind");
    assert.equal(views().some((v) => v.name === "Wing"), false, "the view made for it was left behind");
  });
});

describe("POST /api/outputs and a claim — expectSurface, the kind the operator was shown", () => {
  const device = { id: "kiosk-aaaa", macs: ["aa:bb:cc:dd:ee:ff"], hostname: "lobby-pi", os: "linux", ip: "192.0.2.10" };
  const claim = (body: Record<string, unknown>) => callRoute(kioskDeviceRoutes, "/api/devices/claim", { method: "POST", body: { deviceId: device.id, ...body } });
  const snapshot = () => JSON.stringify({ views: views(), outputs: outputs() });

  it("a create goes ahead when the view is the kind that was shown", async () => {
    const r = await post("/api/outputs", { name: "Wing", viewId: "ctl-a", expectSurface: "console" });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal(screenIsControlSurface(outputs().find((o) => o.name === "Wing")!, views()), true);
  });

  it("a create is a 409 naming what the view is now when it is the other kind, and makes nothing", async () => {
    const before = snapshot();
    const r = await post("/api/outputs", { name: "Wing", viewId: "wall-a", expectSurface: "console" });
    assert.equal(r.status, 409, JSON.stringify(r.json));
    const j = r.json as { code: string; surface: string; error: string };
    assert.equal(j.code, "surface-changed");
    assert.equal(j.surface, "display");
    assert.match(j.error, /Nothing was changed/);
    assert.equal(snapshot(), before, "a screen or a view was written");
  });

  it("is checked in the write turn of the add itself, not only before it", async () => {
    // What the route's own early check cannot see: the view changed kind after it.
    const before = snapshot();
    await assert.rejects(
      () => stageController.addOutput({ name: "Wing", viewId: "wall-a", expectSurface: "console" }),
      (err: unknown) => err instanceof ViewSurfaceChangedError && err.surface === "display",
    );
    assert.equal(snapshot(), before, "the screen was added before the check");
  });

  it("a view that changes kind AFTER the early check, before the add, still creates nothing and is a 409", async () => {
    const real = stageController.addOutput.bind(stageController);
    const flip = stageController as unknown as { addOutput: unknown };
    flip.addOutput = async (...args: Parameters<typeof real>) => {
      ctl.state = { ...ctl.state, views: views().map((v) => (v.id === "ctl-a" ? { ...v, surface: "display" as const } : v)) };
      return real(...args);
    };
    const before = JSON.stringify({ outputs: outputs() });
    try {
      const r = await post("/api/outputs", { name: "Wing", viewId: "ctl-a", expectSurface: "console" });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.equal((r.json as { surface: string }).surface, "display");
    } finally {
      delete (flip as { addOutput?: unknown }).addOutput;
    }
    assert.equal(JSON.stringify({ outputs: outputs() }), before, "the screen was added");
  });

  it("is a 400 without a viewId, with newView, or with a value that is not a kind", async () => {
    const before = snapshot();
    for (const body of [
      { expectSurface: "console" },
      { viewId: null, expectSurface: "console" },
      { newView: "control", expectSurface: "console" },
      { viewId: "ctl-a", newView: "control", expectSurface: "console" },
      { viewId: "ctl-a", expectSurface: "wall" },
      { viewId: "ctl-a", expectSurface: null },
    ]) {
      const r = await post("/api/outputs", body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match((r.json as { error: string }).error, /expectSurface/);
    }
    assert.equal(snapshot(), before);
  });

  it("a claim goes ahead when the view is the kind that was shown, and binds the device", async () => {
    recordSeen(device);
    const r = await claim({ name: "Wing", viewId: "ctl-a", expectSurface: "console" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const made = outputs().find((o) => o.name === "Wing")!;
    assert.equal((await kioskDevicesStore.load()).find((d) => d.id === device.id)?.outputId, made.id);
  });

  it("a claim for a view of the other kind is a 409, makes no screen and leaves the device unbound", async () => {
    recordSeen(device);
    const before = snapshot();
    const r = await claim({ name: "Wing", viewId: "wall-a", expectSurface: "console" });
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.equal((r.json as { code: string }).code, "surface-changed");
    assert.equal(snapshot(), before, "a screen was made for a refused claim");
    assert.equal((await kioskDevicesStore.load()).length, 0, "the device was bound");
  });

  it("a claim with a bad combination is a 400 and creates nothing", async () => {
    recordSeen(device);
    const before = snapshot();
    for (const body of [
      { expectSurface: "console" },
      { newView: "wall", expectSurface: "display" },
      { viewId: "ctl-a", expectSurface: "wall" },
      // Naming a screen to take over AND describing a new one.
      { outputId: "display-1", viewId: "ctl-a", expectSurface: "console" },
    ]) {
      const r = await claim(body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal(snapshot(), before);
    assert.equal((await kioskDevicesStore.load()).length, 0);
  });
});

describe("DELETE /api/views/:id?ifUnshown=1 — delete a view only if no screen shows it", () => {
  const del = (url: string) => callRoute(viewRoutes, url, { method: "DELETE" });
  beforeEach(() => {
    ctl.state = { ...ctl.state, views: [...views(), { id: "spare", name: "Spare loop", kind: "custom", surface: "display", createdAt: NOW, layout }] as unknown as View[] };
  });

  it("deletes a view no screen shows", async () => {
    const r = await del("/api/views/spare?ifUnshown=1");
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(views().some((v) => v.id === "spare"), false);
  });

  it("is a 409 naming the screens when one shows it, and deletes nothing", async () => {
    const before = JSON.stringify({ views: views(), outputs: outputs() });
    const r = await del("/api/views/wall-a?ifUnshown=1");
    assert.equal(r.status, 409, JSON.stringify(r.json));
    const j = r.json as { code: string; screens: { id: string; name: string }[]; error: string };
    assert.equal(j.code, "view-shown");
    assert.deepEqual(j.screens, [{ id: "display-1", name: "Lobby TV" }, { id: "display-2", name: "Hallway TV" }]);
    assert.match(j.error, /"Lobby TV", "Hallway TV" show it now/);
    assert.equal(JSON.stringify({ views: views(), outputs: outputs() }), before, "the view was deleted or a screen unrouted");
  });

  it("without the flag it deletes a shown view and unroutes its screens, as it always did", async () => {
    const r = await del("/api/views/wall-a");
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(outputs().filter((o) => o.id === "display-1" || o.id === "display-2").map((o) => o.viewId), [null, null]);
  });

  it("a delete that fails releases the view: it can be pointed at again afterwards", async () => {
    // The reservation must not outlive the delete. The notes its objects held fail
    // to be cleaned up, so the delete rejects before the view leaves the state.
    const inline = {
      id: "inline-f", name: "Mic wall", kind: "custom", surface: "display", createdAt: NOW,
      layout: { ...layout, objects: [{ id: "grid-f", x: 0, y: 0, w: 1, h: 1, z: 1, config: { type: "slots-grid", source: "inline" }, style: {} }] },
    };
    ctl.state = { ...ctl.state, views: [...views(), inline] as unknown as View[] };
    const { notesStore } = await import("../notes-store.js");
    const store = notesStore as unknown as { forget: (ids: string[]) => Promise<unknown> };
    const real = store.forget.bind(notesStore);
    store.forget = async () => { throw new Error("disk full"); };
    try {
      await assert.rejects(() => stageController.deleteView("inline-f", { ifUnshown: true }), /disk full/);
    } finally {
      store.forget = real;
    }
    assert.equal(views().some((v) => v.id === "inline-f"), true, "the view was removed by a delete that failed");
    const routed = await callRoute(viewRoutes, "/api/outputs/display-1", { method: "PATCH", body: { viewId: "inline-f" } });
    assert.equal(routed.status, 200, `the view is still reserved after its delete failed: ${JSON.stringify(routed.json)}`);
  });

  it("a view being deleted cannot be pointed at while its objects are cleaned up: not by routing, not by a new screen", async () => {
    // The window is the await in deleteView before the view leaves the state. A
    // view with layout objects has one (their notes are forgotten); hold it open
    // and try both writes.
    const inline = {
      id: "inline", name: "Mic wall", kind: "custom", surface: "display", createdAt: NOW,
      layout: { ...layout, objects: [{ id: "grid-1", x: 0, y: 0, w: 1, h: 1, z: 1, config: { type: "slots-grid", source: "inline" }, style: {} }] },
    };
    ctl.state = { ...ctl.state, views: [...views(), inline] as unknown as View[] };
    const { notesStore } = await import("../notes-store.js");
    const store = notesStore as unknown as { forget: (ids: string[]) => Promise<unknown> };
    const real = store.forget.bind(notesStore);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inForget = new Promise<void>((r) => { entered = r; });
    store.forget = async (ids: string[]) => { entered(); await held; return real(ids); };
    const deleting = del("/api/views/inline?ifUnshown=1");
    let making: ReturnType<typeof post> | undefined;
    try {
      await inForget;
      const routed = await callRoute(viewRoutes, "/api/outputs/display-1", { method: "PATCH", body: { viewId: "inline" } });
      assert.equal(routed.status, 400, JSON.stringify(routed.json));
      assert.match((routed.json as { error: string }).error, /being deleted/);
      // A new screen is a view write too: it waits for the delete, then finds the view gone.
      making = post("/api/outputs", { name: "Wing", viewId: "inline" });
    } finally {
      release();
      store.forget = real;
    }
    assert.equal((await deleting).status, 200);
    const made = await making!;
    assert.equal(made.status, 404, JSON.stringify(made.json));
    assert.equal(outputs().find((o) => o.id === "display-1")?.viewId, "wall-a", "a screen was pointed at a view that is gone");
    assert.equal(outputs().some((o) => o.name === "Wing"), false);
  });

  it("keeps every view write asked for while its objects are cleaned up: a layout save, a rename and a new view", async () => {
    // Hold the notes cleanup open and ask to write to OTHER views meanwhile.
    // The delete commits the views without this one after the cleanup, so a list
    // read before it would put back what these writes replaced, in memory and on disk.
    const inline = {
      id: "inline", name: "Mic wall", kind: "custom", surface: "display", createdAt: NOW,
      layout: { ...layout, objects: [
        { id: "grid-1", x: 0, y: 0, w: 1, h: 1, z: 1, config: { type: "slots-grid", source: "inline" }, style: {} },
        { id: "box-1", x: 0, y: 0, w: 1, h: 1, z: 2, config: { type: "container" }, style: {}, children: [
          { id: "note-1", x: 0, y: 0, w: 1, h: 1, z: 1, config: { type: "notes" }, style: {} },
        ] },
      ] },
    };
    ctl.state = { ...ctl.state, views: [...views(), inline] as unknown as View[] };
    const { notesStore } = await import("../notes-store.js");
    const store = notesStore as unknown as { forget: (ids: string[]) => Promise<unknown> };
    const real = store.forget.bind(notesStore);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let forgotten: string[] = [];
    let entered!: () => void;
    const inForget = new Promise<void>((r) => { entered = r; });
    store.forget = async (ids: string[]) => { forgotten = ids; entered(); await held; return real(ids); };
    const deleting = del("/api/views/inline");
    let saving: Promise<unknown> | undefined;
    try {
      await inForget;
      // Not awaited here: every views write waits for the delete, which waits for
      // the release below. Losing one is the bug.
      const text = { id: "text-1", x: 0, y: 0, w: 1, h: 1, z: 1, config: { type: "text", text: "Welcome" }, style: {} };
      saving = Promise.all([
        stageController.setViewLayout("ctl-a", { ...layout, objects: [text] } as unknown as LayoutDTO),
        stageController.renameView("wall-a", "Lobby loop, renamed"),
        stageController.createView("Overflow", "custom"),
      ]);
    } finally {
      release();
      store.forget = real;
    }
    assert.equal((await deleting).status, 200);
    await saving;
    assert.deepEqual([...forgotten].sort(), ["box-1", "grid-1", "note-1"], "the notes of a nested object were kept");
    for (const [where, list] of [["in memory", views()], ["on disk", await viewsStore.load()]] as const) {
      assert.equal(list.some((v) => v.id === "inline"), false, `the deleted view is back ${where}`);
      assert.equal(list.find((v) => v.id === "ctl-a")?.layout?.objects.length, 1, `the layout saved during the delete was lost ${where}`);
      assert.equal(list.find((v) => v.id === "wall-a")?.name, "Lobby loop, renamed", `the rename made during the delete was lost ${where}`);
      assert.equal(list.some((v) => v.name === "Overflow"), true, `the view made during the delete was lost ${where}`);
    }
  });

  it("a delete that lands while a layout save is in flight waits for it: the save keeps its layout, then the view goes", async () => {
    const { automationEngine } = await import("../automation-engine.js");
    const engine = automationEngine as unknown as { listRules: () => Promise<unknown> };
    const real = engine.listRules.bind(automationEngine);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inSave = new Promise<void>((r) => { entered = r; });
    // The save reads the rules for its Button conversion after it found the view: hold it there.
    engine.listRules = async () => { entered(); await held; return real(); };
    const text = { id: "text-1", x: 0, y: 0, w: 1, h: 1, z: 1, config: { type: "text", text: "Welcome" }, style: {} };
    const saving = callRoute(viewRoutes, "/api/views/ctl-a", { method: "PATCH", body: { layout: { ...layout, objects: [text] } } });
    // Cleaning up the notes of the objects the view held is what a delete does first: it
    // sees the saved layout's objects only if it ran after the save, not beside it.
    const { notesStore } = await import("../notes-store.js");
    const notes = notesStore as unknown as { forget: (ids: string[]) => Promise<unknown> };
    const realForget = notes.forget.bind(notesStore);
    let forgotten: string[] = [];
    notes.forget = async (ids: string[]) => { forgotten = ids; return realForget(ids); };
    let deleting: Promise<unknown> | undefined;
    try {
      await inSave;
      deleting = stageController.deleteView("ctl-a");
    } finally {
      release();
      engine.listRules = real;
    }
    assert.equal((await saving).status, 200);
    try {
      await deleting;
    } finally {
      notes.forget = realForget;
    }
    assert.deepEqual(forgotten, ["text-1"], "the delete ran beside the save, not after it");
    assert.equal(views().some((v) => v.id === "ctl-a"), false);
    assert.equal((await viewsStore.load()).some((v) => v.id === "ctl-a"), false, "the view is back on disk");
  });

  // The other writers that await between finding the view and committing it. Held at that await:
  // a delete that did not wait for them would commit first, and the write would then patch a list
  // that no longer has the view and answer 200 having kept nothing.
  const HELD: [string, string, (id: string) => Promise<unknown>, (v: View) => boolean][] = [
    ["setViewKind", "newBoard", (id) => stageController.setViewKind(id, "slots"), (v) => v.kind === "slots"],
    ["setViewServiceCueLayout", "serviceCueLayoutRefusal", (id) => stageController.setViewServiceCueLayout(id, "layout-1"), (v) => v.serviceCueLayoutId === "layout-1"],
    ["setViewSlotsLayout", "updateBoard", (id) => stageController.setViewSlotsLayout(id, { displayWidthIn: 20, columnWidthIn: 6 }), (v) => v.slotsLayout?.displayWidthIn === 20],
  ];
  for (const [setter, held, write, landed] of HELD) {
    it(`${setter}: a delete that lands while it awaits waits for it, so the write is kept before the view goes`, async () => {
      const target = setter === "setViewSlotsLayout" ? { id: "doomed", name: "Wall", kind: "slots", surface: "display", boardId: "b-doomed", createdAt: NOW } : { id: "doomed", name: "Wall", kind: "custom", surface: "display", createdAt: NOW, layout };
      ctl.state = { ...ctl.state, views: [...views(), target] as unknown as View[] };
      const internals = ctl as unknown as Record<string, unknown> & { boards: Map<string, unknown> };
      internals.boards.set("b-doomed", { id: "b-doomed", name: "Wall", columnWidthIn: 5 });
      const real = internals[held] as (...a: unknown[]) => Promise<unknown>;
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let entered!: () => void;
      const inWrite = new Promise<void>((r) => { entered = r; });
      internals[held] = async () => { entered(); await gate; return held === "updateBoard" ? ctl.state : held === "newBoard" ? "b-new" : null; };
      const saved: View[][] = [];
      const realSave = viewsStore.save.bind(viewsStore);
      viewsStore.save = async (list: View[]) => { saved.push(list); return realSave(list); };
      let writing: Promise<unknown>;
      let deleting: Promise<unknown>;
      try {
        writing = write("doomed");
        await inWrite;
        deleting = stageController.deleteView("doomed");
      } finally {
        release();
      }
      try {
        await writing;
        await deleting;
      } finally {
        internals[held] = real;
        viewsStore.save = realSave;
        internals.boards.delete("b-doomed");
      }
      const first = saved[0]?.find((v) => v.id === "doomed");
      assert.ok(first, "the delete committed first: the write was made to a view already gone");
      assert.equal(landed(first), true, "the delete committed first: the write was made to a view already gone");
      assert.equal(views().some((v) => v.id === "doomed"), false);
    });
  }

  it("createScreen on a view that a delete reaches while the screen is being added: the delete waits, and the screen is made", async () => {
    const internals = ctl as unknown as { outputWrites: { enqueue<R>(fn: () => Promise<R>): Promise<R> } };
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const holding = internals.outputWrites.enqueue(() => gate);
    // createScreen has judged "spare" and is waiting to add the screen when the delete is asked.
    const creating = stageController.createScreen({ viewId: "spare" });
    const deleting = stageController.deleteView("spare");
    release();
    await holding;
    const [made, deleted] = await Promise.allSettled([creating, deleting]);
    assert.equal(made.status, "fulfilled", `a delete landing mid-sequence failed the create: ${String((made as PromiseRejectedResult).reason)}`);
    assert.equal(deleted.status, "fulfilled");
    assert.equal(views().some((v) => v.id === "spare"), false);
    assert.equal(outputs().find((o) => o.id === (made as PromiseFulfilledResult<{ output: Output }>).value.output.id)?.viewId, null, "the screen kept a view that is gone");
  });

  it("deletes queued behind a write in flight are judged in their turn: the same view twice is not found, and the last two views are not both deleted", async () => {
    const { ViewNotFoundError } = await import("../stage-controller.js");
    const internals = ctl as unknown as Record<string, unknown>;
    ctl.state = { ...ctl.state, views: [
      { id: "one", name: "One", kind: "custom", surface: "display", createdAt: NOW, layout },
      { id: "two", name: "Two", kind: "custom", surface: "display", createdAt: NOW, layout },
    ] as unknown as View[], outputs: [] };
    const real = internals.serviceCueLayoutRefusal;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inWrite = new Promise<void>((r) => { entered = r; });
    internals.serviceCueLayoutRefusal = async () => { entered(); await gate; return null; };
    let outcomes: PromiseSettledResult<unknown>[];
    try {
      const writing = stageController.setViewServiceCueLayout("one", null);
      await inWrite;
      const asked = [stageController.deleteView("one"), stageController.deleteView("one"), stageController.deleteView("two")];
      release();
      await writing;
      outcomes = await Promise.allSettled(asked);
    } finally {
      release();
      internals.serviceCueLayoutRefusal = real;
    }
    assert.equal(outcomes[0]!.status, "fulfilled");
    assert.ok(outcomes[1]!.status === "rejected" && outcomes[1]!.reason instanceof ViewNotFoundError, "the second delete of one view answered 200 having deleted nothing");
    assert.ok(outcomes[2]!.status === "rejected" && /last view/.test(String(outcomes[2]!.reason)), "the last view was deleted");
    assert.deepEqual(views().map((v) => v.id), ["two"]);
  });

  it("every view write that finds no view answers 404 with the one sentence, not 500", async () => {
    // The route throws and the dispatcher answers, so the status, code and sentence are the dispatcher's rules.
    const { handlerErrorStatus, handlerErrorCode } = await import("../remote-server.js");
    const { replyMessage } = await import("../reply-error.js");
    const answered = async (opts: Parameters<typeof callRoute>[2]) => {
      const err = await callRoute(viewRoutes, "/api/views/ghost", opts).then(() => null, (e: unknown) => e);
      assert.ok(err, `${JSON.stringify(opts)}: the route answered itself instead of throwing`);
      const status = handlerErrorStatus(err);
      return { status, code: handlerErrorCode(err, status), message: replyMessage(err) };
    };
    const asked = [{ layout }, { name: "x" }, { hideChrome: true }, { showInSidebar: false }, { ndiSource: "a" }, { kind: "custom" }, { surface: "display" }, { slotsLayout: null }, { serviceCueLayoutId: null }, { qsys: null }];
    for (const patch of asked) {
      const r = await answered({ method: "PATCH", body: patch });
      assert.deepEqual([r.status, r.code], [404, "view-not-found"], Object.keys(patch)[0]);
      assert.match(r.message, /not found/);
    }
    const gone = await answered({ method: "DELETE" });
    assert.deepEqual([gone.status, gone.code], [404, "view-not-found"]);
  });
});

// reloadViews reads views.json back into the state after an import. A write whose save is still
// waiting in the store's queue has put its change in the state and not yet in the file, so a read
// then is older than the state, and assigning it puts the change back for good: the file goes on
// to hold it, and every page shows the old list until the next write. Each writer holds a viewWrites
// turn until its save lands, and the reload takes one too: one row per writer that used to hold
// none, plus addViews and setViewLayout. A writer taken off the queue fails its row. setViewKind,
// setViewSlotsLayout, setViewServiceCueLayout and deleteView are held by the delete-race rows
// above, createScreen by its own, and bindButtonCue in one-button-server.test.ts.
describe("reloadViews while a view write's save is still waiting", () => {
  // A panel's settings a load kept aside, for dismissQsysInactive's row.
  const KEPT = { kind: "staff", slug: "kept-aside", siblings: [], returnAfterMin: 5 };
  const find = (l: View[], id: string) => l.find((v) => v.id === id);
  const ROWS: [string, () => Promise<unknown>, (list: View[]) => boolean][] = [
    ["addViews", () => stageController.addViews(() => [{ id: "imported-a", name: "Imported", kind: "custom", surface: "display", createdAt: NOW, layout } as unknown as View]), (l) => !!find(l, "imported-a")],
    ["createView", () => stageController.createView("Made here", "custom"), (l) => l.some((v) => v.name === "Made here")],
    ["deleteBoard", () => stageController.deleteBoard("b-one", "b-two"), (l) => find(l, "slots-a")?.boardId === "b-two"],
    ["dismissQsysInactive", () => stageController.dismissQsysInactive("slots-a", KEPT), (l) => find(l, "slots-a")?.qsysInactive === undefined],
    ["duplicateView", () => stageController.duplicateView("wall-a", "Copied here", { copyBoards: false }), (l) => l.some((v) => v.name === "Copied here")],
    ["renameView", () => stageController.renameView("wall-a", "Renamed"), (l) => find(l, "wall-a")?.name === "Renamed"],
    ["reorderViews", () => stageController.reorderViews(["ctl-a", "wall-a"]), (l) => l[0]?.id === "ctl-a"],
    ["saveServiceCueLayouts (its orphan clear)", () => stageController.saveServiceCueLayouts([]), (l) => find(l, "slots-a")?.serviceCueLayoutId === null],
    ["setViewBoard", () => stageController.setViewBoard("slots-a", "b-two"), (l) => find(l, "slots-a")?.boardId === "b-two"],
    ["setViewCalendarFilters", () => stageController.setViewCalendarFilters("wall-a", [{ id: "cal-1", name: "Main" }], []), (l) => find(l, "wall-a")?.calendarSources?.[0]?.id === "cal-1"],
    ["setViewHideChrome", () => stageController.setViewHideChrome("wall-a", true), (l) => find(l, "wall-a")?.hideChrome === true],
    ["setViewLayout", () => stageController.setViewLayout("wall-a", { ...layout, objects: [] } as never), (l) => find(l, "wall-a")?.layoutRev === 1],
    ["setViewNdiSource", () => stageController.setViewNdiSource("wall-a", "Camera 2"), (l) => find(l, "wall-a")?.ndiSource === "Camera 2"],
    ["setViewQsys", () => stageController.setViewQsys("ctl-a", { kind: "volunteer", slug: "lobby", siblings: [], returnAfterMin: 5 }), (l) => find(l, "ctl-a")?.qsys?.slug === "lobby"],
    ["setViewRole", () => stageController.setViewRole("ctl-a", "display"), (l) => find(l, "ctl-a")?.surface === "display"],
    ["setViewShowInSidebar", () => stageController.setViewShowInSidebar("ctl-a", false), (l) => find(l, "ctl-a")?.showInSidebar === false],
    ["setViewSurface", () => stageController.setViewSurface("wall-a", "console", { screensConfirmed: true }), (l) => find(l, "wall-a")?.surface === "console"],
  ];
  for (const [name, write, landed] of ROWS) {
    it(`${name}: the change is still there once the reload has run`, async () => {
      const internals = ctl as unknown as { boards: Map<string, unknown> };
      internals.boards.set("b-one", { id: "b-one", name: "One", columnWidthIn: 5 });
      internals.boards.set("b-two", { id: "b-two", name: "Two", columnWidthIn: 5 });
      const slotsA = { id: "slots-a", name: "Mics", kind: "slots", surface: "display", boardId: "b-one", serviceCueLayoutId: "sc-gone", qsysInactive: [KEPT], createdAt: NOW };
      ctl.state = { ...ctl.state, views: [...views(), slotsA] as unknown as View[] };
      await viewsStore.save(views());
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let saving!: () => void;
      const saveStarted = new Promise<void>((r) => { saving = r; });
      // An earlier write to the file still going: the save below waits behind it in the store's queue.
      const queue = viewsStore as unknown as { enqueue(fn: () => Promise<void>): Promise<void> };
      const earlier = queue.enqueue(() => gate);
      const realSave = viewsStore.save.bind(viewsStore);
      viewsStore.save = (list: View[]) => { saving(); return realSave(list); };
      try {
        const writing = write();
        await saveStarted;
        const reloading = stageController.reloadViews();
        // Not released until the reload has had every turn it can take while the save waits.
        await new Promise((r) => setTimeout(r, 20));
        release();
        await Promise.all([earlier, writing, reloading]);
      } finally {
        release();
        viewsStore.save = realSave;
        internals.boards.delete("b-one");
        internals.boards.delete("b-two");
      }
      assert.equal(landed(views()), true, "the reload put the old list back over the write");
      assert.equal(landed((await viewsStore.load()) as View[]), true, "views.json lost the write");
    });
  }
});

describe("POST /api/views/:id/duplicate — answers the copy it made", () => {
  it("answers the id of the copy beside the state, so a client need not look for the newest view", async () => {
    const r = await post("/api/views/wall-a/duplicate", { name: "Lobby loop 2" });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const made = views().find((v) => v.name === "Lobby loop 2");
    assert.ok(made, "no copy was made");
    assert.equal((r.json as { viewId: string }).viewId, made!.id);
    assert.equal((r.json as { views: View[] }).views.some((v) => v.id === made!.id), true, "the answer is not the state");
  });
});
