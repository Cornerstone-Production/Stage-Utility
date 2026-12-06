// A Q-SYS panel in a view bundle, through the real export and the real import route:
// the `qsys` block travels, a clashing address takes a numeric suffix and the
// report says so, a bad block is refused before anything is written, and a bundle
// lands on a server with no Core set up without anything throwing.

import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

import { outputRouteHarness } from "./fixtures/output-routes.js";

const { viewRoutes, callRoute, stageController } = await outputRouteHarness("stage-qsys-bundle-");
const { viewsStore } = await import("./views-store.js");
const { buildViewBundle } = await import("./view-export.js");
const { qsysRoutes } = await import("./routes/qsys-routes.js");
const { qsysSlugsOf } = await import("../types/qsys.js");
const { slotsStore } = await import("./slots-store.js");

const LAYOUT = { version: 1, canvas: { width: 1920, height: 1080, background: null }, objects: [] };
const panel = (id: string, slug: string, name: string, over: Record<string, unknown> = {}) =>
  ({ id, name, kind: "custom", surface: "console", createdAt: "", layout: LAYOUT, qsys: { kind: "volunteer", slug, siblings: [], returnAfterMin: 5 }, ...over }) as unknown as View;

const bundle = (views: unknown[]) => ({
  kind: "stage-utility-view", version: 1, appVersion: "1.0.0", createdAt: "2026-11-24T00:00:00.000Z",
  source: { server: "Elsewhere" }, views, sideData: { slots: {}, notes: {}, serviceCueLayouts: [] },
  targets: { osc: [], rosstalk: [] }, images: {},
});

type Report = { views: { id: string; name: string }[]; qsysPanels: { id: string; name: string; slug: string; renamedFrom?: string; droppedAliases?: string[]; missingSiblings: string[] }[] };
const importBundle = (b: unknown) => callRoute(viewRoutes, "/api/views/import", { method: "POST", body: b });
const have = async () => await viewsStore.load();
// The controller holds the views the import adds to, so a test that seeds the file loads them too.
const seedViews = async (views: View[]) => {
  await viewsStore.save(views);
  await stageController.reloadViews();
};

describe("Q-SYS panels in a view bundle", () => {
  it("the qsys block travels: exported with the view, and a panel on the far side with it", async () => {
    await seedViews([panel("p1", "zone-1", "Zone 1", { qsys: { kind: "staff", slug: "zone-1", siblings: ["booth"], returnAfterMin: 0 } })]);
    const out = await buildViewBundle("p1");
    assert.deepEqual(out.views[0]?.qsys, { kind: "staff", slug: "zone-1", siblings: ["booth"], returnAfterMin: 0 });
    await seedViews([]);
    const r = await importBundle(out);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const landed = (await have()).find((v) => v.name === "Zone 1");
    assert.deepEqual(landed?.qsys, { kind: "staff", slug: "zone-1", siblings: ["booth"], returnAfterMin: 0 });
    assert.equal(stageController.getState().views.find((v) => v.name === "Zone 1")?.qsys?.slug, "zone-1", "the running server has the panel");
  });

  it("a slug taken here gets a numeric suffix, the panel here is untouched, and the report says so", async () => {
    await seedViews([panel("p1", "zone-1", "Zone 1"), panel("p2", "zone-1-2", "Zone 1 again")]);
    const r = await importBundle(bundle([panel("x", "zone-1", "Zone 1 from file")]));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const report = r.json as Report;
    assert.deepEqual(report.qsysPanels.map((p) => [p.name, p.slug, p.renamedFrom]), [["Zone 1 from file", "zone-1-3", "zone-1"]]);
    const views = await have();
    assert.equal(views.find((v) => v.id === "p1")?.qsys?.slug, "zone-1");
    assert.equal(views.find((v) => v.name === "Zone 1 from file")?.qsys?.slug, "zone-1-3");
    assert.equal(qsysSlugsOf(views).size, views.filter((v) => v.qsys).length, "two panels share an address");
  });

  it("two panels in one file sharing a slug do not share it here, and a sibling follows the rename", async () => {
    await seedViews([panel("p1", "booth", "Local booth")]);
    const a = panel("a", "booth", "Booth from file", { qsys: { kind: "staff", slug: "booth", siblings: ["lobby"], returnAfterMin: 5 } });
    const b = panel("b", "lobby", "Lobby from file", { qsys: { kind: "volunteer", slug: "lobby", siblings: ["booth", "gone"], returnAfterMin: 5 } });
    const c = panel("c", "lobby", "Lobby twin", {});
    const r = await importBundle(bundle([a, b, c]));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const views = await have();
    const slug = (name: string) => views.find((v) => v.name === name)?.qsys;
    assert.equal(slug("Booth from file")?.slug, "booth-2");
    assert.equal(slug("Lobby from file")?.slug, "lobby");
    assert.equal(slug("Lobby twin")?.slug, "lobby-2");
    // "booth" in the file means the file's booth, now booth-2, not the local panel that kept the address.
    assert.deepEqual(slug("Lobby from file")?.siblings, ["booth-2", "gone"]);
    assert.deepEqual(slug("Booth from file")?.siblings, ["lobby"]);
    assert.equal(new Set(qsysSlugsOf(views)).size, 4, "an address is used twice");
  });

  it("a sibling that exists nowhere after the import is kept in the block and reported, not an error", async () => {
    await seedViews([]);
    const r = await importBundle(bundle([panel("a", "lobby", "Lobby", { qsys: { kind: "volunteer", slug: "lobby", siblings: ["booth", "gone"], returnAfterMin: 5 } }), panel("b", "booth", "Booth")]));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const report = (r.json as Report).qsysPanels;
    assert.deepEqual(report.find((p) => p.name === "Lobby")?.missingSiblings, ["gone"]);
    assert.deepEqual(report.find((p) => p.name === "Booth")?.missingSiblings, []);
    assert.deepEqual((await have()).find((v) => v.name === "Lobby")?.qsys?.siblings, ["booth", "gone"]);
  });

  it("a block the app would refuse is refused whole, and nothing is written", async () => {
    const before = [panel("p1", "zone-1", "Zone 1")];
    const bad: [string, unknown, RegExp][] = [
      ["a slug of the wrong shape", panel("x", "Zone 2", "Bad"), /Q-SYS panel settings that are refused/],
      ["the reserved manage", panel("x", "manage", "Bad"), /not "manage"/],
      ["an unknown field", panel("x", "ok", "Bad", { qsys: { kind: "staff", slug: "ok", power: 1 } }), /field this app does not have/],
      ["a bad kind", panel("x", "ok", "Bad", { qsys: { kind: "guest", slug: "ok" } }), /volunteer or staff/],
      ["a display", panel("x", "ok", "Bad", { surface: "display" }), /custom console/],
      ["a slots screen", panel("x", "ok", "Bad", { kind: "slots", layout: null }), /custom console/],
    ];
    for (const [what, view, message] of bad) {
      await seedViews(before);
      const r = await importBundle(bundle([panel("good", "fine", "Good"), view]));
      assert.equal(r.status, 400, `${what}: ${JSON.stringify(r.json)}`);
      assert.match((r.json as { error: string }).error, message, what);
      assert.deepEqual((await have()).map((v) => v.id), ["p1"], `${what}: something was written`);
    }
  });

  it("qsys: null in a file is no block, as PATCH and the load read it", async () => {
    await seedViews([]);
    const r = await importBundle(bundle([panel("x", "ok", "Plain", { qsys: null })]));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const landed = (await have()).find((v) => v.name === "Plain");
    assert.ok(landed && !("qsys" in landed), "a null block landed as a block");
  });

  it("settings a view keeps aside travel, bounded: not a list, more than 20, or an entry over 4 KB is refused whole", async () => {
    const kept = [{ kind: "guest", slug: "Foyer" }];
    await seedViews([]);
    const ok = await importBundle(bundle([panel("x", "ok", "Keeps", { qsysInactive: kept })]));
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.deepEqual((await have()).find((v) => v.name === "Keeps")?.qsysInactive, kept);
    const bad: [string, unknown, RegExp][] = [
      ["not a list", "x", /not a list/],
      ["21 entries", Array.from({ length: 21 }, () => ({})), /more than 20/],
      ["an entry over 4 KB", [{ note: "x".repeat(5000) }], /over 4096 characters/],
    ];
    for (const [what, qsysInactive, message] of bad) {
      await seedViews([panel("p1", "zone-1", "Zone 1")]);
      const r = await importBundle(bundle([panel("x", "ok", "Bad", { qsysInactive })]));
      assert.equal(r.status, 400, `${what}: ${JSON.stringify(r.json)}`);
      assert.match((r.json as { error: string }).error, message, what);
      assert.deepEqual((await have()).map((v) => v.id), ["p1"], `${what}: something was written`);
    }
  });

  it("a panel's old addresses travel, less any taken here, and the report names those", async () => {
    await seedViews([panel("p1", "front", "Here")]);
    const r = await importBundle(bundle([panel("x", "zone-9", "From file", { qsys: { kind: "staff", slug: "zone-9", siblings: [], returnAfterMin: 5, aliases: ["front", "old-9"] } })]));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const landed = (await have()).find((v) => v.name === "From file");
    assert.deepEqual(landed?.qsys?.aliases, ["old-9"], "an old address taken here was kept, or a free one dropped");
    assert.deepEqual((r.json as Report).qsysPanels[0], { id: landed!.id, name: "From file", slug: "zone-9", droppedAliases: ["front"], missingSiblings: [] });
    assert.equal(qsysSlugsOf(await have()).size, 3);
  });

  it("a bundle imports on a server with no Q-SYS integration: it lands, the check says there is no Core, nothing throws", async () => {
    await seedViews([]);
    const r = await importBundle(bundle([panel("a", "lobby", "Lobby", {})]));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(stageController.getState().views.filter((v) => v.qsys).length, 1);
    const bindings = await callRoute(qsysRoutes, "/api/qsys/bindings");
    assert.equal(bindings.status, 503, "the binding check threw instead of saying it is not connected");
    const status = await callRoute(qsysRoutes, "/api/qsys/status");
    assert.equal(status.status, 200);
    assert.equal((status.json as { configured?: boolean }).configured, false);
  });

  it("importing with onClash replace does not replace a panel here: its address stays taken and the file's copy is suffixed", async () => {
    // onClash decides a patch variant and a preset; a view is never overwritten, so the
    // panel already here keeps its address whichever way the choice is made.
    for (const onClash of ["keep", "replace"]) {
      await seedViews([panel("p1", "zone-1", "Zone 1 here")]);
      const r = await importBundle({ bundle: bundle([panel("x", "zone-1", "Zone 1 from file")]), onClash });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      const views = await have();
      assert.equal(views.find((v) => v.id === "p1")?.qsys?.slug, "zone-1", `${onClash}: the panel here lost its address`);
      assert.equal(views.find((v) => v.name === "Zone 1 from file")?.qsys?.slug, "zone-1-2", `${onClash}: the file's copy shares it`);
      assert.equal(views.length, 2, `${onClash}: a view was replaced`);
    }
  });

  it("a panel saved here while the import is between its reads and its save keeps its address; the file's copy is suffixed", async () => {
    await seedViews([]);
    // The import awaits the boards' write after it has read the views here: a panel
    // created in that gap is one the import's first look could not see.
    const createBoards = mock.method(slotsStore, "createBoards", async (...args: Parameters<typeof slotsStore.createBoards>) => {
      createBoards.mock.restore();
      await stageController.createView("Zone 1 here", "custom", "console", { kind: "volunteer", slug: "zone-1", siblings: [], returnAfterMin: 5 });
      return slotsStore.createBoards(...args);
    });
    try {
      const r = await importBundle(bundle([panel("x", "zone-1", "Zone 1 from file")]));
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.deepEqual((r.json as Report).qsysPanels.map((p) => [p.slug, p.renamedFrom]), [["zone-1-2", "zone-1"]]);
    } finally {
      createBoards.mock.restore();
    }
    const views = await have();
    assert.equal(views.find((v) => v.name === "Zone 1 here")?.qsys?.slug, "zone-1");
    assert.equal(views.find((v) => v.name === "Zone 1 from file")?.qsys?.slug, "zone-1-2");
    assert.equal(qsysSlugsOf(views).size, 2, "two panels share an address");
  });
});

// Export and import of panels from /qsys/manage: one file for several, a kind per panel, and a
// design component per component the file names that this design lacks, matched by Type.
describe("Q-SYS panel export and import", async () => {
  const { before: setup, after: teardown } = await import("node:test");
  const { FakeQrcServer } = await import("./qsys/fake-qrc-server.js");
  const { qsysService } = await import("./qsys/qsys-service.js");
  const { qsysWatch } = await import("./qsys/qsys-watch.js");
  const { setNamedSubscriberCheck } = await import("./broadcaster.js");

  const fake = new FakeQrcServer();
  const ctl = (Name: string, Type: string) => ({ Name, Type, Value: 0, String: "0", Position: 0, Direction: "Read/Write", ...(Type === "Float" ? { ValueMin: -100, ValueMax: 10 } : {}) });
  fake.components.set("Main_Mixer", [ctl("gain", "Float"), ctl("mute", "Boolean")]);
  fake.componentTypes.set("Main_Mixer", "mixer");
  fake.components.set("Stage_Mixer", [ctl("gain", "Float"), ctl("mute", "Boolean")]);
  fake.componentTypes.set("Stage_Mixer", "mixer");
  fake.components.set("Hall_Gain", [ctl("gain", "Float")]);
  fake.componentTypes.set("Hall_Gain", "gain");

  setup(async () => {
    const port = await fake.start();
    setNamedSubscriberCheck(() => false);
    qsysService.configure({ host: "127.0.0.1", port, user: "", enabled: true, volunteerMeterHz: 10, staffMeterHz: 20 }, null);
    for (let i = 0; i < 200000 && qsysService.transport === null; i++) await new Promise((r) => setImmediate(r));
    await qsysWatch.recompute();
  });
  teardown(async () => {
    qsysService.stop();
    await fake.stop();
  });

  const fader = (id: string, component: string, control: string, extra: Record<string, unknown> = {}) =>
    ({ id, x: 0, y: 0, w: 0.1, h: 0.1, z: 0, config: { type: "qsys-fader", binding: { component, control, ...extra }, orientation: "vertical", showDb: true, steps: false, stepDb: 1 } });
  const mute = (id: string, component: string, control: string) => ({ id, x: 0, y: 0, w: 0.1, h: 0.1, z: 0, config: { type: "qsys-mute", binding: { component, control } } });
  const withObjects = (id: string, slug: string, name: string, objects: unknown[], kind = "volunteer") =>
    panel(id, slug, name, { layout: { ...LAYOUT, objects }, qsys: { kind, slug, siblings: [], returnAfterMin: 5 } });
  const file = (views: unknown[], qsysComponents?: Record<string, string>) => ({ ...bundle(views), ...(qsysComponents ? { qsysComponents } : {}) });
  // Sanctuary_Mixer and Room_Presets are not in the design; Main_Mixer is.
  const sanctuary = () => withObjects("a", "sanctuary", "Sanctuary mixer", [
    fader("f1", "Sanctuary_Mixer", "gain"),
    mute("m1", "Sanctuary_Mixer", "mute"),
    { id: "c", x: 0, y: 0, w: 1, h: 1, z: 0, config: { type: "container" }, children: [fader("f2", "Sanctuary_Mixer", "gain")] },
    fader("f3", "Main_Mixer", "gain"),
    fader("f4", "Lobby_Gain", "gain"),
  ], "staff");
  const types = { Sanctuary_Mixer: "mixer", Lobby_Gain: "gain" };
  const post = (path: string, body: unknown) => callRoute(qsysRoutes, path, { method: "POST", body });
  const objectsOf = (v: View | undefined) => {
    const out: { id: string; component: string }[] = [];
    const walk = (list: { id: string; config: { binding?: { component: string } }; children?: unknown[] }[]) => {
      for (const o of list) {
        if (o.config.binding) out.push({ id: o.id, component: o.config.binding.component });
        if (o.children) walk(o.children as never);
      }
    };
    walk((v?.layout?.objects ?? []) as never);
    return out;
  };

  it("the preview reads a file and writes nothing: panels, addresses, counts, missing components with same-Type candidates", async () => {
    await seedViews([panel("p1", "sanctuary", "Local")]);
    const before = JSON.stringify(await have());
    const r = await post("/api/qsys/panels/import-preview", file([sanctuary()], types));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const p = r.json as { panels: { id: string; slug: string; landsAt: string; kind: string; objects: number }[]; objects: number; coreConnected: boolean; missing: { component: string; type: string | null; objects: number; controls: string[]; candidates: string[] }[] };
    assert.deepEqual(p.panels.map((x) => [x.id, x.slug, x.landsAt, x.kind, x.objects]), [["a", "sanctuary", "sanctuary-2", "staff", 6]]);
    assert.equal(p.coreConnected, true);
    // Candidates are the design's components of the file's recorded Type, and no others.
    // In the order the file's objects first use them.
    assert.deepEqual(p.missing.map((m) => [m.component, m.type, m.objects, m.controls, m.candidates]), [
      ["Sanctuary_Mixer", "mixer", 3, ["gain", "mute"], ["Main_Mixer", "Stage_Mixer"]],
      ["Lobby_Gain", "gain", 1, ["gain"], ["Hall_Gain"]],
    ]);
    assert.equal(JSON.stringify(await have()), before, "a preview wrote");
  });

  it("a component the file does not say the Type of is offered no candidates", async () => {
    await seedViews([]);
    const r = await post("/api/qsys/panels/import-preview", file([sanctuary()]));
    const m = (r.json as { missing: { component: string; type: string | null; candidates: string[] }[] }).missing;
    assert.deepEqual(m.map((x) => [x.component, x.type, x.candidates]), [["Sanctuary_Mixer", null, []], ["Lobby_Gain", null, []]]);
  });

  it("the preview refuses a file the import would refuse, with the importer's message, and a file with no panel", async () => {
    await seedViews([]);
    const bad = await post("/api/qsys/panels/import-preview", { ...file([sanctuary()]), version: 9 });
    assert.equal(bad.status, 400);
    assert.match((bad.json as { error: string }).error, /unsupported version 9/);
    const slug = await post("/api/qsys/panels/import-preview", file([panel("x", "Bad Slug", "Lobby volume")]));
    assert.equal(slug.status, 400);
    assert.match((slug.json as { error: string }).error, /Q-SYS panel settings that are refused/);
    const none = await post("/api/qsys/panels/import-preview", file([panel("x", "ok", "Plain", { qsys: null })]));
    assert.equal(none.status, 400);
    assert.match((none.json as { error: string }).error, /no Q-SYS panels/);
  });

  it("a remap rebinds every object of the matched component, in containers too, and leaves the others unbound and reported", async () => {
    await seedViews([]);
    const wrapped = await importBundle({ bundle: file([sanctuary()], types), qsysRemap: { Sanctuary_Mixer: "Main_Mixer" } });
    assert.equal(wrapped.status, 200, JSON.stringify(wrapped.json));
    const report = wrapped.json as Report & { qsysImport: { remaps: { from: string; to: string; objects: number }[]; unbound: number } };
    assert.deepEqual(report.qsysImport, { remaps: [{ from: "Sanctuary_Mixer", to: "Main_Mixer", objects: 3 }], unbound: 1 });
    const landed = (await have()).find((v) => v.name === "Sanctuary mixer");
    assert.deepEqual(objectsOf(landed).map((o) => o.component), ["Main_Mixer", "Main_Mixer", "Main_Mixer", "Main_Mixer", "Lobby_Gain"]);
  });

  it("a remap to a component of another Type, one not in the design, or of a component the file does not use is refused whole and writes nothing", async () => {
    await seedViews([]);
    const attempts: [string, Record<string, string>, RegExp][] = [
      ["another Type", { Sanctuary_Mixer: "Hall_Gain" }, /is a gain component and "Sanctuary_Mixer" is a mixer/],
      ["not in the design", { Sanctuary_Mixer: "Ghost" }, /not a component in the design/],
      ["a component the design has", { Main_Mixer: "Stage_Mixer" }, /not a component this file uses that the design lacks/],
      ["a component the file never names", { Nobody: "Main_Mixer" }, /not a component this file uses/],
    ];
    for (const [what, qsysRemap, message] of attempts) {
      const r = await importBundle({ bundle: file([sanctuary()], types), qsysRemap });
      assert.equal(r.status, 400, `${what}: ${JSON.stringify(r.json)}`);
      assert.match((r.json as { error: string }).error, message, what);
      assert.deepEqual(await have(), [], `${what}: something was written`);
    }
    // No Type recorded in the file: nothing can stand in for it.
    const untyped = await importBundle({ bundle: file([sanctuary()]), qsysRemap: { Sanctuary_Mixer: "Main_Mixer" } });
    assert.equal(untyped.status, 400);
    assert.match((untyped.json as { error: string }).error, /does not say what "Sanctuary_Mixer" is/);
    // Not text, or a kind that is neither: refused before the file is read.
    assert.equal((await importBundle({ bundle: file([sanctuary()], types), qsysRemap: { Sanctuary_Mixer: 7 } })).status, 400);
    assert.equal((await importBundle({ bundle: file([sanctuary()], types), qsysKinds: { a: "guest" } })).status, 400);
    assert.deepEqual(await have(), []);
  });

  it("a kind chosen per panel lands, the report names both kinds, and one [qsys] line names the panels and the remaps", async () => {
    await seedViews([]);
    const lines: string[] = [];
    const log = mock.method(console, "log", (...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    let r;
    try {
      r = await importBundle({ bundle: file([sanctuary(), withObjects("b", "lobby", "Lobby volume", [mute("m", "Main_Mixer", "mute")])], types), qsysKinds: { a: "volunteer" }, qsysRemap: { Sanctuary_Mixer: "Stage_Mixer" } });
    } finally {
      log.mock.restore();
    }
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const report = r.json as { qsysPanels: { name: string; kind: string; fileKind: string }[] };
    assert.deepEqual(report.qsysPanels.map((p) => [p.name, p.kind, p.fileKind]), [["Sanctuary mixer", "volunteer", "staff"], ["Lobby volume", "volunteer", "volunteer"]]);
    assert.equal((await have()).find((v) => v.name === "Sanctuary mixer")?.qsys?.kind, "volunteer");
    const mine = lines.filter((l) => l.startsWith("[qsys] imported"));
    assert.equal(mine.length, 1, "one line per import");
    assert.match(mine[0]!, /imported 2 panel\(s\): "Sanctuary mixer" \/qsys\/sanctuary \(volunteer, file said staff\), "Lobby volume" \/qsys\/lobby \(volunteer\); remapped Sanctuary_Mixer -> Stage_Mixer \(3 objects\); 1 object\(s\) left unbound/);
  });

  it("export holds the panels asked for in one file with each used component's Type; an unknown id is 404 and a view that is not a panel is refused", async () => {
    await seedViews([withObjects("a", "sanctuary", "Sanctuary mixer", [fader("f", "Main_Mixer", "gain"), fader("g", "Gone", "gain")]), withObjects("b", "lobby", "Lobby volume", [mute("m", "Hall_Gain", "gain")]), panel("plain", "x", "Plain", { qsys: null })]);
    const one = await post("/api/qsys/panels/export", { panelIds: ["a"] });
    assert.equal(one.status, 200);
    const single = one.json as { roots?: string[]; views: { id: string }[]; qsysComponents?: Record<string, string> };
    assert.equal(single.roots, undefined, "a single export is the view export it always was");
    assert.deepEqual(single.qsysComponents, { Main_Mixer: "mixer" }, "a component the Core lacks has no Type to record");
    const many = await post("/api/qsys/panels/export", { panelIds: ["a", "b", "a"] });
    const multi = many.json as { roots?: string[]; views: { id: string }[]; qsysComponents?: Record<string, string> };
    assert.deepEqual(multi.roots, ["a", "b"]);
    assert.deepEqual(multi.qsysComponents, { Hall_Gain: "gain", Main_Mixer: "mixer" });
    assert.equal((await post("/api/qsys/panels/export", { panelIds: ["nope"] })).status, 404);
    assert.equal((await post("/api/qsys/panels/export", { panelIds: ["plain"] })).status, 400);
    assert.equal((await post("/api/qsys/panels/export", { panelIds: [] })).status, 400);
    assert.equal((await post("/api/qsys/panels/export", { panelIds: [7] })).status, 400);
    // The exported file imports whole, both panels.
    await seedViews([]);
    const back = await importBundle(many.json);
    assert.equal(back.status, 200, JSON.stringify(back.json));
    assert.deepEqual((back.json as Report).qsysPanels.map((p) => p.name), ["Sanctuary mixer", "Lobby volume"]);
  });

  it("with no Core connected the preview matches nothing, and a remap is refused while an import without one still lands", async () => {
    await seedViews([]);
    const catalog = qsysService.getCatalog;
    qsysService.getCatalog = () => null;
    try {
      const pv = await post("/api/qsys/panels/import-preview", file([sanctuary()], types));
      assert.deepEqual(pv.json && { c: (pv.json as { coreConnected: boolean }).coreConnected, m: (pv.json as { missing: unknown[] }).missing }, { c: false, m: [] });
      const remap = await importBundle({ bundle: file([sanctuary()], types), qsysRemap: { Sanctuary_Mixer: "Main_Mixer" } });
      assert.equal(remap.status, 400);
      assert.match((remap.json as { error: string }).error, /no Q-SYS Core is connected/);
      assert.deepEqual(await have(), []);
      const plain = await importBundle({ bundle: file([sanctuary()], types), qsysKinds: { a: "volunteer" } });
      assert.equal(plain.status, 200, JSON.stringify(plain.json));
      assert.equal((plain.json as { qsysImport: { unbound: number | null } }).qsysImport.unbound, null, "bindings were said to be checked with no Core");
    } finally {
      qsysService.getCatalog = catalog;
    }
  });

  const embedOf = (id: string, viewId: string) => ({ id, x: 0, y: 0, w: 0.5, h: 0.5, z: 0, config: { type: "view-embed", viewId } });
  const ghost = (id: string, name: string, objects: unknown[]) => panel(id, "unused", name, { qsys: undefined, layout: { ...LAYOUT, objects } });

  it("a binding in a view the panel embeds is counted, typed and rebound like one in the panel itself", async () => {
    await seedViews([]);
    const embedded = ghost("e", "Strip", [fader("g1", "Ghost_Mixer", "gain"), mute("g2", "Ghost_Mixer", "mute")]);
    delete (embedded as { qsys?: unknown }).qsys;
    const host = withObjects("h", "host", "Host", [embedOf("emb", "e"), fader("f", "Main_Mixer", "gain")]);
    const fileTypes = { Ghost_Mixer: "mixer" };
    const pv = (await post("/api/qsys/panels/import-preview", file([host, embedded], fileTypes))).json as { objects: number; missing: { component: string; objects: number; perPanel: { id: string; objects: number }[] }[] };
    assert.deepEqual(pv.missing.map((m) => [m.component, m.objects, m.perPanel]), [["Ghost_Mixer", 2, [{ id: "h", objects: 2 }]]], "the embedded view's binding was not seen");
    assert.equal(pv.objects, 4, "the embedded view's objects were not counted");
    // Types recorded at export cover the embedded view too.
    await seedViews([embedded, withObjects("h", "host", "Host", [embedOf("emb", "e")])]);
    const out = (await post("/api/qsys/panels/export", { panelIds: ["h"] })).json as { qsysComponents?: Record<string, string> };
    assert.equal(out.qsysComponents, undefined, "Ghost_Mixer is not in the design, so there is no Type to record");
    await seedViews([withObjects("h2", "host2", "Host2", [embedOf("emb2", "m2")]), ghost("m2", "Embedded here", [fader("y", "Stage_Mixer", "gain")])]);
    const typed = (await post("/api/qsys/panels/export", { panelIds: ["h2"] })).json as { qsysComponents?: Record<string, string> };
    assert.deepEqual(typed.qsysComponents, { Stage_Mixer: "mixer" }, "a component bound only in an embedded view had no Type recorded");
    await seedViews([]);
    const r = await importBundle({ bundle: file([host, embedded], fileTypes), qsysRemap: { Ghost_Mixer: "Stage_Mixer" } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual((r.json as { qsysImport: unknown }).qsysImport, { remaps: [{ from: "Ghost_Mixer", to: "Stage_Mixer", objects: 2 }], unbound: 0 });
    const landed = (await have()).find((v) => v.name === "Strip");
    assert.deepEqual(objectsOf(landed).map((o) => o.component), ["Stage_Mixer", "Stage_Mixer"], "a binding in the embedded view was not rebound");
  });

  it("an indicator ('Lit by') binding is rebound with its object", async () => {
    await seedViews([]);
    const lit = { id: "b", x: 0, y: 0, w: 0.1, h: 0.1, z: 0, config: { type: "qsys-button", binding: { component: "Sanctuary_Mixer", control: "mute", indicator: { component: "Sanctuary_Mixer", control: "gain" } } } };
    const r = await importBundle({ bundle: file([withObjects("a", "lit", "Lit", [lit])], { Sanctuary_Mixer: "mixer" }), qsysRemap: { Sanctuary_Mixer: "Main_Mixer" } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const landed = (await have()).find((v) => v.name === "Lit");
    const b = (landed?.layout?.objects[0]?.config as unknown as { binding: { component: string; indicator: { component: string } } }).binding;
    assert.deepEqual([b.component, b.indicator.component], ["Main_Mixer", "Main_Mixer"]);
    assert.equal((r.json as { qsysImport: { unbound: number } }).qsysImport.unbound, 0, "an object whose indicator names a missing component counted as bound");
  });

  it("a five-panel import and export log every panel name whole, not cut at the 200 characters one value gets", async () => {
    const names = Array.from({ length: 6 }, (_, i) => `Panel number ${i + 1} with a rather long descriptive name`);
    const panels = names.map((n, i) => withObjects(`p${i}`, `panel-${i}`, n, [mute(`m${i}`, "Main_Mixer", "mute")]));
    await seedViews([]);
    const lines: string[] = [];
    const log = mock.method(console, "log", (...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    try {
      const r = await importBundle({ bundle: file(panels), qsysKinds: {} });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      await seedViews(panels);
      assert.equal((await post("/api/qsys/panels/export", { panelIds: panels.map((p) => p.id) })).status, 200);
    } finally {
      log.mock.restore();
    }
    for (const prefix of ["[qsys] imported", "[qsys] exported"]) {
      const line = lines.find((l) => l.startsWith(prefix));
      assert.ok(line, prefix);
      for (const n of names) assert.ok(line!.includes(n), `${prefix} line lost "${n}": ${line}`);
    }
  });

  it("a file's odd values are refused with a sentence, not a crash: a binding that is not an address, a non-text name, a kind for no panel, a huge Type", async () => {
    await seedViews([]);
    const odd = (config: unknown) => withObjects("a", "odd", "Odd", [{ id: "o", x: 0, y: 0, w: 0.1, h: 0.1, z: 0, config }]);
    const shapes: [string, unknown, RegExp][] = [
      ["a binding that is text", { type: "qsys-mute", binding: "Main_Mixer/mute" }, /binding that is not a component name and a control name/],
      ["a component that is a number", { type: "qsys-mute", binding: { component: 7, control: "mute" } }, /not a component name and a control name/],
      ["a control that is a list", { type: "qsys-mute", binding: { component: "A", control: [{}] } }, /not a component name and a control name/],
      ["presets that are not a list", { type: "qsys-presets", items: "x" }, /not a component name and a control name/],
    ];
    for (const [what, config, message] of shapes) {
      const pv = await post("/api/qsys/panels/import-preview", file([odd(config)]));
      assert.equal(pv.status, 400, `${what}: ${JSON.stringify(pv.json)}`);
      assert.match((pv.json as { error: string }).error, message, what);
      const lines: string[] = [];
      const warn = mock.method(console, "warn", (...a: unknown[]) => void lines.push(a.map(String).join(" ")));
      let r;
      try {
        r = await importBundle({ bundle: file([odd(config)]), qsysKinds: { a: "staff" } });
      } finally {
        warn.mock.restore();
      }
      assert.equal(r.status, 400, `${what}: ${JSON.stringify(r.json)}`);
      assert.match((r.json as { error: string }).error, message, what);
      assert.ok(lines.some((l) => l.startsWith("[qsys] panel import refused: ")), `${what}: a refused import left no [qsys] line`);
      assert.deepEqual(await have(), [], `${what}: something was written`);
    }
    const kind = await importBundle({ bundle: file([sanctuary()], types), qsysKinds: { nobody: "staff" } });
    assert.equal(kind.status, 400);
    assert.match((kind.json as { error: string }).error, /"nobody" is not a panel in this file/);
    const huge = "T".repeat(5_000_000);
    const big = await post("/api/qsys/panels/import-preview", file([sanctuary()], { Sanctuary_Mixer: huge }));
    assert.equal(big.status, 200);
    assert.ok(JSON.stringify(big.json).length < 5_000, "a 5 MB Type was echoed");
    const refused = await importBundle({ bundle: file([sanctuary()], { Sanctuary_Mixer: huge }), qsysRemap: { Sanctuary_Mixer: "Main_Mixer" } });
    assert.equal(refused.status, 400);
    assert.ok(JSON.stringify(refused.json).length < 1_000, "the refusal echoed the Type whole");
    assert.deepEqual(await have(), []);
  });
});
