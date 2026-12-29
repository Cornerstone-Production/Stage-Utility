import assert from "node:assert/strict";
import { after, describe, test, beforeEach } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { recordConsole } from "./fixtures/console-record.js";
import * as fs from "node:fs/promises";
import * as path from "node:path";

// A real data directory, never the operator's.
tempDataDir("su-import-");

const { viewsStore } = await import("./views-store.js");
const { oscStore } = await import("./osc-store.js");
const { applyViewBundle } = await import("./view-import.js");
const { buildViewBundle } = await import("./view-export.js");
const { addBroadcastListener } = await import("./broadcaster.js");
const { oscManager } = await import("./osc-manager.js");
const { rosstalkManager } = await import("./rosstalk-manager.js");
const { rosstalkTargets } = await import("./rosstalk-store.js");

const { stageController } = await import("./stage-controller.js");
// The controller holds the views the import adds to, so a test that seeds the file loads them too.
const seedViews = async (views: never) => {
  await viewsStore.save(views);
  await stageController.reloadViews();
};

const bundle = (over: Record<string, unknown> = {}) => ({
  kind: "stage-utility-view", version: 1, appVersion: "1.0.0",
  createdAt: "2026-08-17T00:00:00.000Z", source: { server: "Elsewhere" },
  views: [{
    id: "view-1", name: "Left Display", kind: "custom", createdAt: 0,
    layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects: [] },
  }],
  sideData: { slots: {}, notes: {}, serviceCueLayouts: [] },
  targets: { osc: [], rosstalk: [] },
  images: {},
  ...over,
});

beforeEach(async () => {
  await seedViews([] as never);
  for (const t of oscManager.listTargets()) await oscManager.removeTarget({ id: t.id });
});
// An imported target is live: a manager keeps its timers and sockets until stopped.
after(() => {
  oscManager.stop();
  rosstalkManager.stopAll();
});

describe("importing a bundle", () => {
  test("a foreign file is refused BY NAME", async () => {
    // Picking the config snapshot by mistake is the likely error, and "invalid
    // file" would teach nobody anything.
    await assert.rejects(
      () => applyViewBundle({ kind: "stage-utility-config", version: 1 }),
      /stage-utility-config/,
    );
  });

  test("junk is refused rather than throwing something unreadable", async () => {
    for (const junk of [null, "a string", 42, [], {}]) {
      await assert.rejects(() => applyViewBundle(junk), /import/i, `accepted ${JSON.stringify(junk)}`);
    }
  });

  // Everything below is refused BEFORE anything is written. A throw partway
  // leaves views on disk the controller does not know about, and the next thing
  // to save the view list erases them.
  test("a layout the renderer cannot draw is refused, and nothing is written", async () => {
    // canvas.width is read unguarded in the renderer, so this crashes the display
    // it is saved to. The app's own PATCH path has always refused it.
    await assert.rejects(
      () => applyViewBundle(bundle({
        views: [{ id: "v", name: "Bad", kind: "custom", createdAt: 0,
                  layout: { version: 1, canvas: {}, objects: [] } }],
      })),
      /cannot draw/,
    );
    assert.deepEqual(await viewsStore.load(), [], "a view was written despite the refusal");
  });

  test("two views sharing an id are refused, and nothing is written", async () => {
    // Both would collapse onto one minted id, so deleting either would remove
    // both and their slot rows would land on top of each other.
    await assert.rejects(
      () => applyViewBundle(bundle({
        views: [
          { id: "same", name: "A", kind: "custom", createdAt: 0, layout: null },
          { id: "same", name: "B", kind: "custom", createdAt: 0, layout: null },
        ],
      })),
      /two views with id same/,
    );
    assert.deepEqual(await viewsStore.load(), []);
  });

  test("a view with no name or kind is refused", async () => {
    await assert.rejects(
      () => applyViewBundle(bundle({ views: [{ id: "x" }] })),
      /has no name/,
    );
    assert.deepEqual(await viewsStore.load(), []);
  });

  test("a file with no sideData at all imports rather than throwing mid-write", async () => {
    // The review sheet previews such a file happily, so the server must not
    // crash on it after the views are already saved.
    const raw = bundle() as Record<string, unknown>;
    delete raw.sideData;
    const report = await applyViewBundle(raw);
    assert.equal(report.views.length, 1);
  });

  test("slot rows that are not a list are refused before any write", async () => {
    await assert.rejects(
      () => applyViewBundle(bundle({ sideData: { slots: { "view-1": { "st": "nope" } }, notes: {}, serviceCueLayouts: [] } })),
      /must be a list of slots/,
    );
    assert.deepEqual(await viewsStore.load(), []);
  });

  // The targets section is checked with the rules the OSC and RossTalk routes
  // apply to a PATCH, before anything is written. A string threw mid-import
  // (after the views landed); [null] saved an entry with no id.
  const OSC = { id: "osc-ok", name: "Lights", enabled: false, config: { host: "10.0.0.5", port: 8000 } };
  const RT = { id: "rt-ok", name: "Switcher", enabled: false, config: { host: "10.0.0.6", port: 7788, family: "carbonite" } };
  const badTargets: [string, Record<string, unknown>, RegExp][] = [
    ["targets that is not an object", { targets: "abc" }, /targets is not an object/],
    ["osc that is a string", { targets: { osc: "abc", rosstalk: [] } }, /osc is not a list/],
    ["rosstalk that is not a list", { targets: { osc: [], rosstalk: {} } }, /rosstalk is not a list/],
    ["an osc entry that is null", { targets: { osc: [null], rosstalk: [] } }, /OSC target 1 is not an object/],
    ["an osc entry with no id", { targets: { osc: [OSC, { ...OSC, id: undefined }], rosstalk: [] } }, /OSC target 2 has no id/],
    ["an osc entry with no name", { targets: { osc: [{ ...OSC, name: " " }], rosstalk: [] } }, /OSC target 1: .*name/],
    ["an osc entry with no config", { targets: { osc: [{ ...OSC, config: undefined }], rosstalk: [] } }, /OSC target 1 has no config/],
    ["an osc port out of range", { targets: { osc: [{ ...OSC, config: { port: 70000 } }], rosstalk: [] } }, /OSC target 1: .*config\.port/],
    ["a rosstalk entry with a bad config", { targets: { osc: [], rosstalk: [{ ...RT, config: { family: "nope" } }] } }, /RossTalk target 1: .*config\.family/],
    ["a rosstalk config that is a string", { targets: { osc: [], rosstalk: [{ ...RT, config: "x" }] } }, /RossTalk target 1: .*config must be an object/],
  ];
  // The image lists are read only after the targets and images are written.
  for (const field of ["missingImages", "omittedImages"]) {
    for (const value of [5, "layout-images/a.png", [1], { a: 1 }]) {
      badTargets.push([`${field} of ${JSON.stringify(value)}`, { targets: { osc: [OSC], rosstalk: [] }, [field]: value }, new RegExp(`${field} is not a list of image names`)]);
    }
  }
  for (const [what, over, message] of badTargets) {
    test(`${what} is refused by name, and nothing is written`, async () => {
      await assert.rejects(() => applyViewBundle(bundle(over)), message);
      assert.deepEqual(await viewsStore.load(), [], "a view landed from a file that was refused");
      assert.deepEqual(await oscStore.load(), [], "an OSC target was written");
      assert.deepEqual(await rosstalkTargets.load(), [], "a RossTalk target was written");
    });
  }

  // A subscribe interval is a timer's cadence. A file exported before it had a
  // range can hold anything, and refusing it refused the whole view.
  test("an OSC subscribe interval outside 1 to 60 s imports clamped, and one that is not a number imports unset", async (t) => {
    const said = recordConsole(t);
    await applyViewBundle(
      bundle({
        targets: {
          osc: [
            { ...OSC, id: "osc-slow", config: { ...OSC.config, subscribeIntervalSec: 3000 } },
            { ...OSC, id: "osc-junk", name: "Sound", config: { ...OSC.config, subscribeIntervalSec: "often" } },
            { ...OSC, id: "osc-fine", name: "Video", config: { ...OSC.config, subscribeIntervalSec: 9 } },
          ],
          rosstalk: [],
        },
      }),
    );
    const sub = (name: string) => (oscManager.listTargets().find((x) => x.name === name)?.config as Record<string, unknown> | undefined)?.subscribeIntervalSec;
    assert.equal(sub("Lights"), 60);
    assert.equal(sub("Sound"), undefined);
    assert.equal(sub("Video"), 9);
    assert.deepEqual(
      said.text("log").filter((l) => l.includes("subscribe interval")),
      [
        '[view-import] OSC target "Lights": subscribe interval 3000 s is not a whole number of seconds from 1 to 60; imported as 60',
        '[view-import] OSC target "Sound": subscribe interval "often" is not a number; imported unset, so it runs at 9 s',
      ],
    );
  });

  test("adds the view without touching what is already there", async () => {
    await seedViews([
      { id: "view-9", name: "Mine", kind: "custom", createdAt: 0, layout: null },
    ] as never);
    await applyViewBundle(bundle());
    const after = await viewsStore.load();
    assert.equal(after.length, 2);
    assert.ok(after.some((v) => v.id === "view-9"), "an existing view was lost");
  });

  test("the imported view never reuses an existing id", async () => {
    await seedViews([
      { id: "view-1", name: "Mine", kind: "custom", createdAt: 0, layout: null },
    ] as never);
    const report = await applyViewBundle(bundle());
    assert.notEqual(report.views[0].id, "view-1");
    const ids = (await viewsStore.load()).map((v) => v.id);
    assert.equal(new Set(ids).size, ids.length, "an id collided");
  });

  test("a name collision is suffixed, and the existing view is untouched", async () => {
    await seedViews([
      { id: "view-9", name: "Left Display", kind: "custom", createdAt: 0, layout: null },
    ] as never);
    const report = await applyViewBundle(bundle());
    const names = (await viewsStore.load()).map((v) => v.name).sort();
    assert.deepEqual(names, ["Left Display", "Left Display (imported)"]);
    assert.equal(report.views[0].renamedFrom, "Left Display");
  });

  test("importing the same file twice does not collide on the suffix either", async () => {
    await applyViewBundle(bundle());
    await applyViewBundle(bundle());
    const names = (await viewsStore.load()).map((v) => v.name).sort();
    assert.deepEqual(names, ["Left Display", "Left Display (imported)"]);
  });

  test("a local target of the same id is never overwritten", async () => {
    await oscManager.importTargets([{ id: "osc-a", name: "MINE", enabled: true, config: { host: "10.0.0.1", port: 8000 } }]);
    const report = await applyViewBundle(bundle({
      targets: { osc: [{ id: "osc-a", name: "THEIRS", enabled: true, config: { host: "192.168.1.1", port: 9000 } }], rosstalk: [] },
    }));
    const t = (await oscStore.load())[0] as unknown as { name: string };
    assert.equal(t.name, "MINE", "the imported target overwrote a local one");
    assert.equal(report.targetsKept.length, 1);
    assert.equal(report.targetsAdded.length, 0);
  });

  test("two incoming targets sharing an id do not both land", async () => {
    const t = { id: "osc-dup", name: "One", enabled: true, config: { host: "10.0.0.1", port: 8000 } };
    const report = await applyViewBundle(bundle({
      targets: { osc: [t, { ...t, name: "Two" }], rosstalk: [] },
    }));
    assert.equal((await oscStore.load()).length, 1, "a duplicate id landed in the store");
    assert.equal(report.targetsAdded.length, 1);
  });

  test("a RossTalk target that is not here is added, and one that is, kept", async () => {
    // Switched off, so the manager dials nothing.
    const t = { id: "rt-1", name: "Switcher", enabled: false, config: { host: "192.168.1.60", port: 7788, family: "carbonite" as const } };
    const first = await applyViewBundle(bundle({ targets: { osc: [], rosstalk: [t] } }));
    assert.deepEqual(first.targetsAdded, [{ kind: "rosstalk", id: "rt-1", name: "Switcher" }]);
    assert.ok((await rosstalkTargets.load()).some((x) => x.id === "rt-1"), "the imported target is not in the file");
    assert.ok(rosstalkManager.listTargets().some((x) => x.id === "rt-1"), "the imported target is not in the server");
    const again = await applyViewBundle(bundle({ targets: { osc: [], rosstalk: [{ ...t, name: "Theirs" }] } }));
    assert.deepEqual(again.targetsKept, [{ kind: "rosstalk", id: "rt-1", name: "Theirs" }]);
    assert.equal(rosstalkManager.listTargets().find((x) => x.id === "rt-1")?.name, "Switcher");
  });

  test("a target exported switched off by a release that still sent to it arrives on, and one exported since stays off", async (t) => {
    const said = recordConsole(t);
    const target = { name: "Earlier", enabled: false, config: { host: "192.168.1.50", port: 8000 } };
    // One already here is kept as it is, so the line must not name it.
    await oscManager.importTargets([{ ...target, id: "osc-here", name: "Here", offMeansOff: true }]);
    await applyViewBundle(bundle({
      targets: { osc: [
        { ...target, id: "osc-earlier" },
        { ...target, id: "osc-since", name: "Since", offMeansOff: true },
        { ...target, id: "osc-here", name: "Here" },
      ], rosstalk: [] },
    }));
    const enabled = (id: string) => oscManager.listTargets().find((x) => x.id === id)?.enabled;
    assert.equal(enabled("osc-earlier"), true, "a target exported before off meant off arrived switched off, and goes silent");
    assert.equal(enabled("osc-since"), false, "a target switched off since the upgrade arrived on");
    assert.equal(enabled("osc-here"), false, "an import switched on a target that was already here");
    const lines = said.text("log").filter((l) => l.startsWith("[osc]"));
    assert.ok(lines.length === 1 && lines[0].includes("Earlier") && !/Since|Here/.test(lines[0]), `no [osc] line names only it: ${lines.join("|")}`);
  });

  test("a target switched off here travels off: an export made since keeps its switch", async () => {
    const [made] = await oscManager.addTarget({ name: "Off here" });
    await oscManager.updateTarget({ id: made.id, patch: { enabled: false } });
    await viewsStore.save([{
      id: "view-osc", name: "Desk", kind: "custom", createdAt: 0,
      layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects: [{
        id: "b1", x: 0, y: 0, w: 1, h: 1, z: 0, style: {}, config: { type: "osc-button", targetId: made.id },
      }] },
    }] as never);
    const exported = await buildViewBundle("view-osc");
    await oscManager.removeTarget({ id: made.id });
    await applyViewBundle(exported);
    assert.equal(oscManager.listTargets().find((x) => x.id === made.id)?.enabled, false, "a target exported switched off arrived on");
  });

  test("an OSC and a RossTalk target past a route's bounds import fitted, not refused, each change said", async (t) => {
    // A file from a release before the bounds: fitted as a restore fits it, so the
    // view still lands. Refused, the whole import is lost for one long name.
    const said = recordConsole(t);
    const longName = `Front\n${"x".repeat(300)}`;
    await applyViewBundle(bundle({
      targets: {
        osc: [{ id: "osc-long", name: longName, enabled: false, config: { host: "192.168.1.50", port: 8000 } }],
        rosstalk: [{ id: "rt-long", name: "Switcher", enabled: false, config: { host: "a\nb", port: 7788, family: "carbonite" } }],
      },
    }));
    const osc = (await oscStore.load()).find((x) => x.id === "osc-long");
    assert.ok(osc && osc.name.length <= 80 && !osc.name.includes("\n"), `the OSC name was not fitted: ${JSON.stringify(osc?.name)?.slice(0, 40)}`);
    const rt = (await rosstalkTargets.load()).find((x) => x.id === "rt-long");
    assert.deepEqual(rt?.config, { port: 7788, family: "carbonite" }, "the RossTalk target kept a multi-line host");
    const lines = said.text("log").filter((l) => l.startsWith("[view-import]") && /OSC target osc-long's name|RossTalk target rt-long's host/.test(l));
    assert.equal(lines.length, 2, `one line per change: ${JSON.stringify(said.text("log"))}`);
  });

  test("a target that is not here is added", async () => {
    const report = await applyViewBundle(bundle({
      targets: { osc: [{ id: "osc-b", name: "Lighting", enabled: true, config: { host: "192.168.1.50", port: 8000 } }], rosstalk: [] },
    }));
    assert.equal(report.targetsAdded.length, 1);
    assert.equal((await oscStore.load()).length, 1);
  });

  test("hardware bindings come back as a named work list, not a count", async () => {
    const report = await applyViewBundle(bundle({
      views: [{
        id: "view-1", name: "L", kind: "custom", createdAt: 0,
        layout: {
          version: 1, canvas: { width: 1920, height: 1080 },
          objects: [{
            id: "o1", x: 0, y: 0, w: 1, h: 1, z: 0, style: {},
            config: { type: "wireless-channel", channelId: "conn-7::3", label: "Handheld 3" },
          }],
        },
      }],
    }));
    assert.equal(report.rebind.length, 1);
    assert.equal(report.rebind[0].label, "Handheld 3");
    // The NEW object id, or the UI cannot select it in the editor.
    assert.notEqual(report.rebind[0].objectId, "o1");
  });

  test("a prototype-reaching key in the file is dropped and named, not fatal", async () => {
    // The store refuses such a key by throwing. Mid-import that would abort
    // having ALREADY written the views, so the operator would be told it failed
    // when it half-succeeded. JSON.parse is used because an object LITERAL with
    // "__proto__" sets the prototype instead of making an own key — the bug
    // does not reproduce without it.
    const raw = JSON.parse(JSON.stringify(bundle()));
    raw.sideData.slots = JSON.parse('{"view-1": {"__proto__": [], "st-1": []}}');

    const report = await applyViewBundle(raw);
    assert.equal(report.views.length, 1, "the import did not complete");
    assert.equal(report.skipped.length, 1, "the bad key was not reported");
    assert.match(report.skipped[0], /__proto__/);
    assert.equal(({} as Record<string, unknown>).st1, undefined, "prototype was polluted");
  });

  test("an image whose bytes disagree with its name is reported, not written", async () => {
    // A bundle is a file off somebody's laptop. A name that does not match its
    // contents would plant bytes under a name a layout already points at.
    const report = await applyViewBundle(bundle({
      images: { "layout-images/0000000000000000.png": Buffer.from("not that image").toString("base64") },
    }));
    assert.equal(report.images.written, 0);
    assert.equal(report.images.failed.length, 1);
    // The view still landed: a layout missing one image beats no layout.
    assert.equal((await viewsStore.load()).length, 1);
  });
});

describe("a bundle carrying two ServiceCue presets with one id", () => {
  // The target import (SavedList.addMissing) grows its `have` set inside the
  // loop, because two incoming targets sharing an id would otherwise both be
  // appended, leaving a duplicate id in the store.
  //
  // The ServiceCue merge is the same shape re-implemented, and it computed the
  // add-list with a filter BEFORE the loop grew the seen-set — so it dropped the
  // guard the target import was written to keep. An export cannot
  // normally produce this, but an import is the one place a hand-edited or
  // concatenated file arrives, which is exactly when a store must not be
  // corrupted.

  test("appends the preset once, not twice", async () => {
    const { serviceCueLayoutsStore } = await import("./servicecue-layouts-store.js");
    await serviceCueLayoutsStore.save([] as never);

    await applyViewBundle(bundle({
      sideData: {
        slots: {}, notes: {},
        serviceCueLayouts: [
          { id: "dup", name: "First", columns: [] },
          { id: "dup", name: "Second", columns: [] },
        ],
      },
    }));

    const saved = await serviceCueLayoutsStore.load();
    const dupes = saved.filter((l: { id: string }) => l.id === "dup");
    assert.equal(dupes.length, 1, `"dup" landed ${dupes.length} times: ${JSON.stringify(saved)}`);
    assert.equal(dupes[0].name, "First", "the first one wins, like a target does");
  });

  test("tells the operator in the word they read, layout, never preset", async () => {
    // The import report reaches the operator as written (import-layout.tsx). "Preset" is
    // the code's old name for a ServiceCue layout.
    const { serviceCueLayoutsStore } = await import("./servicecue-layouts-store.js");
    await serviceCueLayoutsStore.save([{ id: "here", name: "Here", order: 0 }] as never);
    const report = await applyViewBundle(bundle({
      sideData: {
        slots: {}, notes: {},
        serviceCueLayouts: [
          { name: "no id" },
          { id: "here", name: "Here" },
          { id: "other", name: "here" },
        ],
      },
    }));
    const said = report.skipped.filter((k) => /ServiceCue/.test(k));
    assert.equal(said.length >= 3, true, JSON.stringify(report.skipped));
    for (const k of said) assert.equal(/preset/i.test(k), false, k);
    assert.equal(said.some((k) => k.startsWith("a ServiceCue layout with no id or name")), true);
    assert.equal(said.some((k) => k.includes('ServiceCue layout "Here" — kept the one already here')), true);
    assert.equal(said.some((k) => /imported as .*that name was taken here/.test(k)), true, JSON.stringify(said));
  });

  test("skips a layout whose fields are not their type, and drops a field a layout does not have", async () => {
    // Stored, a layout with columns that are not a list stopped every read and save of the
    // layouts; the import says so and leaves it out instead.
    const { serviceCueLayoutsStore } = await import("./servicecue-layouts-store.js");
    await serviceCueLayoutsStore.save([]);
    const report = await applyViewBundle(bundle({
      sideData: {
        slots: {}, notes: {},
        serviceCueLayouts: [
          { id: "jam", name: "Jam", order: 0, columns: "Audio" },
          { id: "extra", name: "Extra", order: 1, columnRoles: [], lanAddress: "192.0.2.10" },
        ],
      },
    }));
    assert.equal(report.skipped.some((k) => k === 'ServiceCue layout "Jam": a field is not valid'), true, JSON.stringify(report.skipped));
    const saved = await serviceCueLayoutsStore.load();
    assert.deepEqual(saved.map((l) => l.id), ["extra"]);
    assert.equal("lanAddress" in saved[0], false, "an imported field a layout does not have was stored");
  });
});

// ── Plan exports ────────────────────────────────────────────────────────────
//
// A plan file is the same bundle with a service type on it, so everything above
// still applies. What is new is the three things it can do that a view export
// cannot: land under a different service type, carry a patch variant, and carry
// presets. Only the last two can clash with anything already here.

const { slotsStore } = await import("./slots-store.js");
const { patchStore } = await import("./patch-store.js");
const { presetsStore } = await import("./presets-store.js");
const { readablePresets, resetSkippedSlotLog } = await import("./slot-shape.js");

const slotRow = (id: string) => ({ id, link: { kind: "static" as const, label: id, color: "#334455" } });
const slotsView = (id: string, name: string) => ({ id, name, kind: "slots", createdAt: 0, layout: null });

/** A plan bundle over one slots view, with the type's board on it. */
const planBundle = (over: Record<string, unknown> = {}, sideOver: Record<string, unknown> = {}) => bundle({
  plan: { serviceTypeId: "st-src", serviceTypeName: "Sunday AM", slotsScope: "type" },
  roots: ["view-1"],
  views: [slotsView("view-1", "Mic Board")],
  sideData: {
    slots: { "view-1": { "st-src": [slotRow("r1"), slotRow("r2")] } },
    notes: {}, serviceCueLayouts: [],
    ...sideOver,
  },
  ...over,
});

const sheet = (over: Record<string, unknown> = {}) => ({
  id: "analog", name: "Analog", kind: "analog", devices: [], endpoints: [],
  variants: [], assignments: { byServiceType: {}, byPlan: {} }, ...over,
});

async function blankPatch(over: Record<string, unknown> = {}): Promise<void> {
  await patchStore.save({ sheets: [sheet(over)], updatedAt: "" } as never);
}

/** The board an imported view shows: a fresh id, not the view's. */
async function boardOf(viewId: string): Promise<string | null | undefined> {
  return (await viewsStore.load()).find((v) => v.id === viewId)?.boardId;
}

describe("landing a plan under a different service type", () => {
  beforeEach(async () => {
    await seedViews([] as never);
    await presetsStore.save([] as never);
    await blankPatch();
  });

  test("the boards move to the chosen type, and the report says where from", async () => {
    const report = await applyViewBundle(planBundle(), { serviceTypeId: "st-dst" });
    const key = (await boardOf(report.views[0]!.id))!;
    const landed = (await slotsStore.allDefaults())[key]!;
    assert.deepEqual(Object.keys(landed), ["st-dst"], "the board stayed under the file's own type id");
    assert.equal(landed["st-dst"]!.length, 2);
    assert.equal(report.plan?.retypedFrom, "st-src");
    assert.equal(report.plan?.serviceTypeId, "st-dst");
    assert.equal(report.slotBoards, 1);
    assert.equal(report.slotRows, 2);
  });

  test("choosing the type the file already names is not a retype", async () => {
    const report = await applyViewBundle(planBundle(), { serviceTypeId: "st-src" });
    assert.equal(report.plan?.retypedFrom, undefined);
    assert.equal(report.plan?.serviceTypeId, "st-src");
  });

  test('at scope "all" the source type is re-keyed and other types land as they are', async () => {
    const b = planBundle(
      { plan: { serviceTypeId: "st-src", serviceTypeName: "Sunday AM", slotsScope: "all" } },
      { slots: { "view-1": { "st-src": [slotRow("a")], "st-other": [slotRow("b"), slotRow("c")] } } },
    );
    const report = await applyViewBundle(b, { serviceTypeId: "st-dst" });
    const landed = (await slotsStore.allDefaults())[(await boardOf(report.views[0]!.id))!]!;
    assert.deepEqual(Object.keys(landed).sort(), ["st-dst", "st-other"]);
    assert.equal(landed["st-dst"]!.length, 1, "st-dst got the wrong type's board");
    assert.equal(landed["st-other"]!.length, 2);
  });

  test("retyping onto a type the file ALSO carries a board for keeps the exported one", async () => {
    // Scope "all" over a file that already holds st-dst's board: two entries
    // land on one key, and the board the operator chose to export is the one
    // they meant.
    const b = planBundle(
      { plan: { serviceTypeId: "st-src", serviceTypeName: "Sunday AM", slotsScope: "all" } },
      { slots: { "view-1": { "st-src": [slotRow("a")], "st-dst": [slotRow("b"), slotRow("c")] } } },
    );
    const report = await applyViewBundle(b, { serviceTypeId: "st-dst" });
    const landed = (await slotsStore.allDefaults())[(await boardOf(report.views[0]!.id))!]!;
    assert.equal(landed["st-dst"]!.length, 1, "the file's own st-dst board overwrote the exported one");
    // And the report counts what is ON DISK, not what was written. Counting
    // writes reported two boards and three rows for one board of one row —
    // the second write landed on the first's key and replaced it.
    assert.equal(report.slotBoards, 1, "a board that was overwritten was still counted");
    assert.equal(report.slotRows, 1, "the overwritten board's rows were still counted");
  });

  test("a view export ignores the chosen type rather than re-keying a guess", async () => {
    // A view export carries every type's boards and names no plan. Re-keying one
    // of them would be picking which, and the file does not say.
    const report = await applyViewBundle(
      bundle({ views: [slotsView("view-1", "Mic Board")], sideData: { slots: { "view-1": { "st-src": [slotRow("r")] } }, notes: {}, serviceCueLayouts: [] } }),
      { serviceTypeId: "st-dst" },
    );
    const landed = (await slotsStore.allDefaults())[(await boardOf(report.views[0]!.id))!]!;
    assert.deepEqual(Object.keys(landed), ["st-src"]);
    assert.equal(report.plan, undefined);
  });
});

describe("a bundle's slot boards", () => {
  beforeEach(async () => {
    await seedViews([] as never);
  });

  test("views from before boards are migrated even when the file carries an empty boards record", async () => {
    // Decided by the views: an empty `boards` beside a slots view with no
    // pointer used to be read as "already migrated", and the screen came in
    // blank while the import reported success.
    const report = await applyViewBundle(
      bundle({ views: [slotsView("view-1", "Mic Board")], sideData: { slots: { "view-1": { "st-src": [slotRow("r1"), slotRow("r2")] } }, boards: {}, notes: {}, serviceCueLayouts: [] } }),
    );
    const board = await boardOf(report.views[0]!.id);
    assert.ok(board, "the imported screen points at no board");
    assert.equal((await slotsStore.allDefaults())[board]?.["st-src"]?.length, 2, "the imported screen's rows did not land on its board");
  });

  test("the report counts every board made, rows or none", async () => {
    const report = await applyViewBundle(
      bundle({
        views: [slotsView("view-1", "Mic Board"), slotsView("view-2", "Empty Board")],
        sideData: { slots: { "view-1": { "st-src": [slotRow("r1")] } }, notes: {}, serviceCueLayouts: [] },
      }),
    );
    assert.ok(await boardOf(report.views[1]!.id), "the empty screen got no board");
    assert.equal(report.slotBoards, 2, "a board with no rows was not counted");
    assert.equal(report.slotRows, 1);
  });
});

describe("the order an import writes in", () => {
  beforeEach(async () => {
    await seedViews([] as never);
  });
  const twoScreens = () => bundle({
    views: [slotsView("view-1", "Mic Board"), slotsView("view-2", "Second Board")],
    sideData: { slots: { "view-1": { "st-src": [slotRow("r1")] } }, notes: {}, serviceCueLayouts: [] },
  });

  test("boards that cannot be made refuse the import before any view lands", async () => {
    // The views used to be saved first and their boards made one write each
    // after: a failure left screens pointing at boards that did not exist, and
    // the retry the operator then made imported every view a second time.
    const store = slotsStore as unknown as { createBoards: unknown };
    const real = store.createBoards;
    store.createBoards = async () => { throw new Error("disk full"); };
    try {
      await assert.rejects(applyViewBundle(twoScreens()), /disk full/);
    } finally {
      store.createBoards = real;
    }
    assert.deepEqual(await viewsStore.load(), [], "views landed pointing at boards that were never made");
  });

  test("every board lands in one write", async () => {
    // One write is what makes the boards land whole or not at all.
    let writes = 0;
    const before = (await slotsStore.listBoards()).size;
    const { DataStore } = await import("./data-store.js");
    const proto = DataStore.prototype as unknown as { update: (...a: unknown[]) => Promise<unknown> };
    const realUpdate = proto.update;
    proto.update = function (this: { filename: string }, ...a: unknown[]) {
      if (this.filename === "slots.json") writes++;
      return realUpdate.apply(this, a);
    };
    try {
      await applyViewBundle(twoScreens());
    } finally {
      proto.update = realUpdate;
    }
    assert.equal((await slotsStore.listBoards()).size, before + 2);
    assert.equal(writes, 1, `the boards took ${writes} slots.json writes`);
  });

  test("a views save that fails after the boards were made says they are left unused", async (t) => {
    const realSave = viewsStore.save.bind(viewsStore);
    viewsStore.save = (async () => { throw new Error("disk full"); }) as typeof viewsStore.save;
    const said = recordConsole(t);
    try {
      await assert.rejects(applyViewBundle(twoScreens()), /disk full/);
    } finally {
      viewsStore.save = realSave;
    }
    assert.ok(
      said.text("log", "error").some((l) => l.startsWith("[view-import] import refused after its boards were made") && l.includes("2 board(s)")),
      JSON.stringify(said.text("log", "error")),
    );
  });
});

describe("a board pointer only a slots screen uses", () => {
  beforeEach(async () => {
    await seedViews([] as never);
  });

  test("a custom view's leftover pointer at a board not in the file is dropped without a warning", async () => {
    // Export ships only the boards a slots screen or a widget shows, so a
    // custom view's dormant pointer never has its board in the file. Warning
    // about it told the operator a screen lost its board when none was shown.
    const report = await applyViewBundle(
      bundle({
        views: [
          { id: "view-1", name: "Mic Board", kind: "slots", createdAt: 0, layout: null, boardId: "b-src" },
          { id: "view-2", name: "Stage Layout", kind: "custom", createdAt: 0, boardId: "b-elsewhere",
            layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects: [] } },
        ],
        sideData: { slots: {}, boards: { "b-src": { name: "Mic Board" } }, notes: {}, serviceCueLayouts: [] },
      }),
    );
    assert.deepEqual(report.skipped, [], "a dormant pointer was reported as a lost board");
    const stored = await viewsStore.load();
    assert.equal(stored.find((v) => v.id === report.views[1]!.id)!.boardId, undefined, "the leftover pointer kept the source's board id");
    assert.ok(stored.find((v) => v.id === report.views[0]!.id)!.boardId, "the slots screen lost its board");
  });

  test("a slots screen pointing at a board not in the file is still named", async () => {
    const report = await applyViewBundle(
      bundle({
        views: [{ id: "view-1", name: "Mic Board", kind: "slots", createdAt: 0, layout: null, boardId: "b-gone" }],
        sideData: { slots: {}, boards: {}, notes: {}, serviceCueLayouts: [] },
      }),
    );
    assert.deepEqual(report.skipped, ['"Mic Board" pointed at a slot board that is not in the file; it now shows none']);
  });
});

describe("the rebind list walks every root", () => {
  beforeEach(async () => { await seedViews([] as never); });

  test("a root naming a view the file does not contain refuses the whole file", async () => {
    // Filtered out instead, the walk started from nothing: the report promised
    // no hardware to re-point on a file whose roots the importer could not find.
    await assert.rejects(
      () => applyViewBundle(planBundle({ roots: ["view-1", "ghost"] })),
      /roots names a view that is not in the file: ghost/,
    );
    assert.deepEqual(await viewsStore.load(), [], "a view landed from a file that was refused");
  });

  test("not just the first one", async () => {
    // A plan export has as many roots as the service type has boards on. Walking
    // views[0] alone under-reported every other root's hardware, and the
    // operator would find it live instead of in the report.
    const wireless = (objId: string, channel: string) => ({
      id: objId, x: 0, y: 0, w: 1, h: 1, z: 0, style: {},
      config: { type: "wireless-channel", channelId: channel, label: channel },
    });
    const custom = (id: string, name: string, objects: unknown[]) => ({
      id, name, kind: "custom", createdAt: 0,
      layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects },
    });
    const report = await applyViewBundle(planBundle({
      roots: ["view-1", "view-2"],
      views: [custom("view-1", "One", [wireless("o1", "hh-1")]), custom("view-2", "Two", [wireless("o2", "hh-2")])],
    }, { slots: {} }));
    assert.deepEqual(report.rebind.map((r) => r.value).sort(), ["hh-1", "hh-2"]);
  });

  test("and never lists a shared embedded view's work twice", async () => {
    const embed = (objId: string, viewId: string) => ({
      id: objId, x: 0, y: 0, w: 1, h: 1, z: 0, style: {},
      config: { type: "view-embed", viewId },
    });
    const custom = (id: string, name: string, objects: unknown[]) => ({
      id, name, kind: "custom", createdAt: 0,
      layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects },
    });
    const report = await applyViewBundle(planBundle({
      roots: ["view-1", "view-2"],
      views: [
        custom("view-1", "One", [embed("e1", "view-3")]),
        custom("view-2", "Two", [embed("e2", "view-3")]),
        custom("view-3", "Shared", [{
          id: "o3", x: 0, y: 0, w: 1, h: 1, z: 0, style: {},
          config: { type: "spl-meter", meterId: "Smaart::Main" },
        }]),
      ],
    }, { slots: {} }));
    assert.equal(report.rebind.length, 1, `the shared view's meter was listed ${report.rebind.length} times`);
  });
});

describe("patch variants", () => {
  const withVariant = (over: Record<string, unknown> = {}) => planBundle(over, {
    slots: {},
    patchVariants: [{
      sheetId: "analog", sheetName: "Analog",
      variant: { id: "var-1", name: "Sunday rig", overrides: { "r:in:1": { label: "Kick" } } },
    }],
  });

  beforeEach(async () => { await seedViews([] as never); });

  // Guard: /patch, the patch editor and the stage plots publisher follow the patch on
  // patch:updated. An import that saved variants without it left all three on the old patch.
  test("a variant import broadcasts the saved patch on patch:updated", async () => {
    await blankPatch();
    const heard: unknown[] = [];
    addBroadcastListener((channel, payload) => {
      if (channel === "patch:updated") heard.push(payload);
    });
    await applyViewBundle(withVariant());
    const last = heard.at(-1) as { sheets: { variants: { id: string }[] }[] } | undefined;
    assert.deepEqual(last?.sheets[0]?.variants.map((v) => v.id), ["var-1"]);
  });

  test("a variant that is not here is added and the type assigned to it", async () => {
    await blankPatch();
    const report = await applyViewBundle(withVariant());
    assert.deepEqual(report.patchVariants, [{ sheetName: "Analog", variantName: "Sunday rig", outcome: "added" }]);
    const s = (await patchStore.load()).sheets[0]!;
    assert.deepEqual(s.variants.map((v) => v.id), ["var-1"]);
    assert.equal(s.assignments.byServiceType["st-src"], "var-1");
  });

  test("a variant already here is left alone, and the assignment points at it", async () => {
    await blankPatch({ variants: [{ id: "var-1", name: "Mine", overrides: {} }] });
    const report = await applyViewBundle(withVariant());
    assert.equal(report.patchVariants[0]!.outcome, "assigned");
    const s = (await patchStore.load()).sheets[0]!;
    assert.equal(s.variants[0]!.name, "Mine", "the local variant was overwritten under Keep");
    assert.equal(s.assignments.byServiceType["st-src"], "var-1");
  });

  test("Replace overwrites it", async () => {
    await blankPatch({ variants: [{ id: "var-1", name: "Mine", overrides: {} }] });
    const report = await applyViewBundle(withVariant(), { onClash: "replace" });
    assert.equal(report.patchVariants[0]!.outcome, "replaced");
    assert.equal((await patchStore.load()).sheets[0]!.variants[0]!.name, "Sunday rig");
  });

  test("a DIFFERENT variant already assigned to the type is kept, and nothing is written", async () => {
    await blankPatch({
      variants: [{ id: "var-mine", name: "Mine", overrides: {} }],
      assignments: { byServiceType: { "st-src": "var-mine" }, byPlan: {} },
    });
    const report = await applyViewBundle(withVariant());
    assert.equal(report.patchVariants[0]!.outcome, "kept");
    const s = (await patchStore.load()).sheets[0]!;
    assert.equal(s.assignments.byServiceType["st-src"], "var-mine");
    assert.deepEqual(s.variants.map((v) => v.id), ["var-mine"],
      "an unassigned import is clutter in the patch editor, not a spare");
  });

  test("Replace takes the assignment off the local variant, and says which", async () => {
    // Reported as "added" this said only that the file's variant arrived — the
    // operator was never told the variant their type used had been dropped.
    await blankPatch({
      variants: [{ id: "var-mine", name: "Mine", overrides: {} }],
      assignments: { byServiceType: { "st-src": "var-mine" }, byPlan: {} },
    });
    const report = await applyViewBundle(withVariant(), { onClash: "replace" });
    assert.deepEqual(report.patchVariants, [{
      sheetName: "Analog", variantName: "Sunday rig",
      outcome: "reassigned", previousVariantName: "Mine",
    }]);
    assert.equal((await patchStore.load()).sheets[0]!.assignments.byServiceType["st-src"], "var-1");
  });

  test("Replace onto a clash whose variant is also here overwrites AND reassigns", async () => {
    // Both halves at once: the file's variant is on the sheet already, and the
    // type points at a different one. "replaced" alone would be as silent about
    // the assignment as "added" was.
    await blankPatch({
      variants: [
        { id: "var-mine", name: "Mine", overrides: {} },
        { id: "var-1", name: "Stale copy", overrides: {} },
      ],
      assignments: { byServiceType: { "st-src": "var-mine" }, byPlan: {} },
    });
    const report = await applyViewBundle(withVariant(), { onClash: "replace" });
    assert.deepEqual(report.patchVariants, [{
      sheetName: "Analog", variantName: "Sunday rig",
      outcome: "reassigned", previousVariantName: "Mine",
    }]);
    const s = (await patchStore.load()).sheets[0]!;
    assert.equal(s.variants.find((v) => v.id === "var-1")!.name, "Sunday rig");
  });

  test("no clash at all is still a plain add", async () => {
    // The other side of the guard: "reassigned" must not swallow the case where
    // nothing of the operator's was pointed at in the first place.
    await blankPatch();
    const report = await applyViewBundle(withVariant(), { onClash: "replace" });
    assert.deepEqual(report.patchVariants, [{
      sheetName: "Analog", variantName: "Sunday rig", outcome: "added",
    }]);
  });

  test("the assignment follows a retype", async () => {
    await blankPatch();
    await applyViewBundle(withVariant(), { serviceTypeId: "st-dst" });
    const assigned = (await patchStore.load()).sheets[0]!.assignments.byServiceType;
    assert.equal(assigned["st-dst"], "var-1");
    assert.equal(assigned["st-src"], undefined, "the file's own type id was assigned on this machine");
  });

  test("a sheet this machine does not have is reported, not fatal", async () => {
    // The views and boards are already correct; refusing here would throw them
    // away over one sheet.
    await patchStore.save({ sheets: [sheet({ id: "dante", name: "Dante", kind: "dante" })], updatedAt: "" } as never);
    const report = await applyViewBundle(withVariant());
    assert.equal(report.patchVariants[0]!.outcome, "no-such-sheet");
    assert.equal(report.views.length, 1, "the views did not land");
  });

  test("a sheet with a different id but the same name is found by name", async () => {
    await patchStore.save({ sheets: [sheet({ id: "locally-made-id", name: "Analog" })], updatedAt: "" } as never);
    const report = await applyViewBundle(withVariant());
    assert.equal(report.patchVariants[0]!.outcome, "added");
  });

  test("a patch save that fails on a file names no file on the server in the report the browser reads", async () => {
    await blankPatch();
    const store = patchStore as unknown as { update: unknown };
    const real = store.update;
    store.update = async () => { throw new Error("EACCES: permission denied, open '/srv/stage-utility/patch.json'"); };
    try {
      const report = await applyViewBundle(withVariant());
      const line = report.skipped.find((k) => k.startsWith("patch variants — could not be saved"));
      assert.ok(line, `the failure was swallowed: ${JSON.stringify(report.skipped)}`);
      assert.ok(!line.includes("/srv/stage-utility"), `the report names a path: ${line}`);
      assert.match(line, /EACCES/, "the code is lost");
    } finally {
      store.update = real;
    }
  });

  test("a save that fails late is reported, and claims nothing landed", async (t) => {
    // patchStore.save runs after the views, boards, notes, images and targets
    // are already committed. A throw there used to fail the whole import, and
    // reporting "added" for a variant that never reached disk is the other half
    // of the same lie.
    await blankPatch();
    const store = patchStore as unknown as { update: unknown };
    const real = store.update;
    // Runs the merge, as the real update does, so the outcomes are claimed, and
    // then fails the write: the report must take them back.
    store.update = async (change: (f: unknown) => unknown) => {
      change(await patchStore.load());
      throw new Error("disk full");
    };
    const said = recordConsole(t);
    try {
      const report = await applyViewBundle(withVariant());
      // Not said at any level, not only at log.
      assert.ok(!said.text().some((l) => /patch variant .*: added/.test(l)), `/log says a variant was added that was never saved:\n${said.text().join("\n")}`);
      assert.equal(report.views.length, 1, "the views were rolled back over a patch save");
      assert.ok(
        report.skipped.some((k) => k === "patch variants — could not be saved: disk full"),
        `the failure was swallowed: ${JSON.stringify(report.skipped)}`,
      );
      assert.ok(
        !report.patchVariants.some((p) => p.outcome === "added"),
        "the report claims a variant was added that was never saved",
      );
    } finally {
      store.update = real;
    }
  });

  test("a patch saved while the stage plot points could not follow it keeps its outcomes, and says so", async (t) => {
    await blankPatch();
    const { PatchLinksNotUpdated } = await import("./patch-store.js");
    const store = patchStore as unknown as { update: unknown };
    const real = store.update;
    // Runs the merge, as the real update does, and then fails the way it can.
    store.update = async (change: (f: unknown) => unknown) => {
      change(await patchStore.load());
      throw new PatchLinksNotUpdated(new Error("stageplots.json is damaged"));
    };
    recordConsole(t);
    try {
      const report = await applyViewBundle(withVariant());
      assert.ok(report.skipped.some((k) => k.startsWith("patch variants — saved, but the stage plot connection points")), JSON.stringify(report.skipped));
      assert.ok(report.patchVariants.some((p) => p.outcome === "added"), "a saved variant was dropped from the report");
    } finally {
      store.update = real;
    }
  });

  test("a malformed variant refuses the whole file before anything is written", async () => {
    await blankPatch();
    await assert.rejects(
      () => applyViewBundle(planBundle({}, {
        slots: {},
        patchVariants: [{ sheetId: "analog", sheetName: "Analog", variant: { id: "v", name: "V", overrides: "nope" } }],
      })),
      /override map/,
    );
    assert.deepEqual(await viewsStore.load(), [], "a view landed from a file that was refused");
    assert.deepEqual((await patchStore.load()).sheets[0]!.variants, []);
  });
});

describe("presets", () => {
  const p = (id: string, name: string) => ({ id, name, slots: [slotRow("s")], createdAt: "" });
  const withPresets = () => planBundle({}, { slots: {}, presets: [p("p1", "From the file")] });

  beforeEach(async () => { await seedViews([] as never); });

  test("one that is not here is added", async () => {
    await presetsStore.save([] as never);
    const report = await applyViewBundle(withPresets());
    assert.deepEqual(report.presets, { added: 1, kept: 0, replaced: 0 });
    assert.equal((await presetsStore.load())[0]!.name, "From the file");
  });

  test("resolved names and readings in a bundled arrangement are not stored", async () => {
    await presetsStore.save([] as never);
    const resolved = { ...slotRow("s"), displayName: "Jordan Lee", photoUrl: "/api/photo/100000007", shownPositions: ["Vocals"], prep: { capsule: "KSM9", ownIems: true } };
    await applyViewBundle(planBundle({}, { slots: {}, presets: [{ id: "p9", name: "Old build", slots: [resolved], createdAt: "" }] }));
    const stored = (await presetsStore.load())[0]!.slots[0] as unknown as Record<string, unknown>;
    assert.equal(stored.displayName, null);
    assert.equal(stored.photoUrl, null);
    assert.equal("prep" in stored, false);
    assert.equal("shownPositions" in stored, false);
  });

  test("the board each one is recalled into is this install's copy of it, or none", async () => {
    // A board id from the source names nothing here, or somebody else's board:
    // "display-1" is the id a fresh install gives its first screen's board.
    await presetsStore.save([] as never);
    const report = await applyViewBundle(planBundle({}, {
      presets: [
        { ...p("p1", "Travelled"), boardId: "view-1" },
        { ...p("p2", "Stayed behind"), boardId: "display-1" },
      ],
    }));
    const stored = await presetsStore.load();
    const board = await boardOf(report.views[0]!.id);
    assert.ok(board);
    assert.equal(stored.find((x) => x.id === "p1")!.boardId, board, "the preset kept the source's board id");
    assert.equal("boardId" in stored.find((x) => x.id === "p2")!, false, "a board not in the file was kept as a pointer");
  });

  test("Keep leaves the local one of the same id alone", async () => {
    await presetsStore.save([p("p1", "Mine")] as never);
    const report = await applyViewBundle(withPresets());
    assert.deepEqual(report.presets, { added: 0, kept: 1, replaced: 0 });
    assert.equal((await presetsStore.load())[0]!.name, "Mine");
  });

  test("an entry here that is not a saved layout is kept in its place, said once, and does not fail the import", async (t) => {
    // A hand edit's null: the merge read `.id` off it and failed the presets.
    resetSkippedSlotLog();
    const said = recordConsole(t);
    await presetsStore.save([p("p0", "Mine"), null] as never);
    const report = await applyViewBundle(withPresets());
    assert.deepEqual(report.presets, { added: 1, kept: 0, replaced: 0 });
    const stored = await presetsStore.load();
    assert.deepEqual(stored.map((x) => (x === null ? null : x.id)), ["p0", null, "p1"]);
    // The list's read after the import does not say it again.
    readablePresets(stored);
    assert.equal(said.text("warn").filter((l) => l.includes("presets.json entry")).length, 1, JSON.stringify(said.text("warn")));
  });

  test("Replace overwrites it, and does not duplicate the id", async () => {
    await presetsStore.save([p("p1", "Mine")] as never);
    const report = await applyViewBundle(withPresets(), { onClash: "replace" });
    assert.deepEqual(report.presets, { added: 0, kept: 0, replaced: 1 });
    const saved = await presetsStore.load();
    assert.equal(saved.length, 1);
    assert.equal(saved[0]!.name, "From the file");
  });

  test("a preset save that fails on a file names no file on the server in the report the browser reads", async () => {
    await presetsStore.save([p("p1", "Mine")] as never);
    const store = presetsStore as unknown as { update: unknown };
    const real = store.update;
    store.update = async () => { throw new Error("EACCES: permission denied, open '/srv/stage-utility/presets.json'"); };
    try {
      const report = await applyViewBundle(planBundle({}, { slots: {}, presets: [p("p2", "New")] }));
      const line = report.skipped.find((k) => k.startsWith("presets — could not be saved"));
      assert.ok(line, `the failure was swallowed: ${JSON.stringify(report.skipped)}`);
      assert.ok(!line.includes("/srv/stage-utility"), `the report names a path: ${line}`);
      assert.match(line, /EACCES/, "the code is lost");
    } finally {
      store.update = real;
    }
  });

  test("a save that fails late is reported, and the tally claims no write", async () => {
    // p1 is already here, so it is KEPT — and a kept preset is untouched by a
    // save that never happened, so it must still be counted. p2 would have been
    // added, and was not.
    await presetsStore.save([p("p1", "Mine")] as never);
    const store = presetsStore as unknown as { update: unknown };
    const real = store.update;
    // Runs the merge, as the real update does, and then fails the write.
    store.update = async (merge: (list: unknown) => unknown) => {
      merge(await presetsStore.load());
      throw new Error("disk full");
    };
    try {
      const report = await applyViewBundle(
        planBundle({}, { slots: {}, presets: [p("p1", "From the file"), p("p2", "New")] }),
      );
      assert.equal(report.views.length, 1, "the views were rolled back over a preset save");
      assert.ok(
        report.skipped.some((k) => k === "presets — could not be saved: disk full"),
        `the failure was swallowed: ${JSON.stringify(report.skipped)}`,
      );
      assert.deepEqual(report.presets, { added: 0, kept: 1, replaced: 0 });
    } finally {
      store.update = real;
    }
  });

  test("a malformed preset refuses the whole file before anything is written", async () => {
    await presetsStore.save([] as never);
    await assert.rejects(
      () => applyViewBundle(planBundle({}, { slots: {}, presets: [{ id: "p", name: "P" }] })),
      /must be a list of slots/,
    );
    assert.deepEqual(await viewsStore.load(), []);
    assert.deepEqual(await presetsStore.load(), []);
  });
});

describe("a Run an action Button in an imported view", () => {
  const withActionButton = () =>
    bundle({
      views: [{
        id: "view-1", name: "Booth", kind: "custom", createdAt: 0,
        layout: {
          version: 1, canvas: { width: 1920, height: 1080 },
          objects: [{
            id: "o-rec", x: 0.1, y: 0.1, w: 0.2, h: 0.1, z: 1,
            config: { type: "action-button", actionId: "obs.record", params: { mode: "toggle" }, label: "Record" },
          }],
        },
      }],
    });

  test("becomes a cue Button bound to a rule of its own, under the ids the import gave, and says so", async (t) => {
    const { automationStore } = await import("./automation-store.js");
    await automationStore.saveRules([]);
    const said = recordConsole(t);
    const report = await applyViewBundle(withActionButton());
    const [stored] = await viewsStore.load();
    assert.equal(stored!.id, report.views[0]!.id);
    const button = stored!.layout!.objects[0]!;
    assert.equal(button.config.type, "cue-button", "the Button still runs its action directly, ignoring Simulate and Disarm");
    assert.equal((button.config as { cue: string }).cue, "btn_record");
    const rules = await automationStore.loadRules();
    assert.equal(rules.length, 1);
    assert.deepEqual(rules[0]!.ownedBy, { viewId: stored!.id, objectId: button.id });
    assert.equal(rules[0]!.trigger.params.name, "btn_record");
    assert.deepEqual(rules[0]!.action, { id: "obs.record", params: { mode: "toggle" } });
    assert.deepEqual(
      said.text("log").filter((l) => l.startsWith("[automation]")),
      ["[automation] converted 1 Run an action button to its own command on import (Booth 1)"],
    );
  });

  test("rules that cannot be saved import the Button as it was, and the report and the log say so", async (t) => {
    const { automationStore } = await import("./automation-store.js");
    await automationStore.saveRules([]);
    const real = automationStore.saveRules.bind(automationStore);
    automationStore.saveRules = async () => {
      throw new Error("read-only file system");
    };
    const said = recordConsole(t);
    let report;
    try {
      report = await applyViewBundle(withActionButton());
    } finally {
      automationStore.saveRules = real;
    }
    assert.equal((await viewsStore.load())[0]!.layout!.objects[0]!.config.type, "action-button");
    assert.ok(report.skipped.some((x) => x.includes("Run an action buttons were imported unconverted")), JSON.stringify(report.skipped));
    assert.ok(said.text("log", "error").some((l) => l.includes("[automation]") && l.includes("read-only file system")), JSON.stringify(said.text("log", "error")));
  });

  test("a views save that fails after the rules were written refuses the import with its reason and names the cues kept", async (t) => {
    const { automationStore } = await import("./automation-store.js");
    await automationStore.saveRules([]);
    const realSave = viewsStore.save.bind(viewsStore);
    viewsStore.save = (async () => {
      throw new Error("disk full");
    }) as typeof viewsStore.save;
    const said = recordConsole(t);
    try {
      await assert.rejects(applyViewBundle(withActionButton()), /disk full/);
    } finally {
      viewsStore.save = realSave;
    }
    assert.deepEqual((await automationStore.loadRules()).map((r) => r.trigger.params.name), ["btn_record"]);
    assert.deepEqual(
      said.text("log", "error").filter((l) => l.startsWith("[automation]")),
      ["[automation] import refused after its cues were written; kept btn_record with no Button, delete them from Automation"],
    );
  });

  test("a second import of the same file gets its own cue and its own rule", async () => {
    const { automationStore } = await import("./automation-store.js");
    await automationStore.saveRules([]);
    await applyViewBundle(withActionButton());
    await applyViewBundle(withActionButton());
    const cues = (await automationStore.loadRules()).map((r) => r.trigger.params.name).sort();
    assert.deepEqual(cues, ["btn_record", "btn_record_2"]);
  });
});

// NOT GUARDED HERE, deliberately: view-import clones the patch file before
// touching it, because patchStore.load() hands back the DataStore's own cached
// object. A test for that clone could not be made to fail — as the code stands
// every branch that mutates a sheet also saves, and every branch that does not
// save never mutates. The clone stays as insurance against the next branch;
// the test that could not go red does not.

describe("an import beside an edit to the same target list", () => {
  // The importer read the OSC targets file and wrote it back with the imported
  // targets added, outside the manager's save queue. An edit whose save was out
  // at that moment landed after it with the list it was built from, so the file
  // lost the imported target; a restart then lost it from the server too.
  test("neither the edit nor the imported target is lost", async (t) => {
    const real = oscStore.save.bind(oscStore);
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    t.mock.method(oscStore, "save", async (next: Parameters<typeof real>[0]) => {
      if (++calls === 1) await gate;
      return real(next);
    });
    const edit = oscManager.addTarget({ name: "Added here" });
    while (calls < 1) await new Promise((r) => setImmediate(r));
    const imported = applyViewBundle(bundle({
      targets: { osc: [{ id: "osc-in", name: "Imported", enabled: false, config: { host: "192.168.1.50", port: 8000 } }], rosstalk: [] },
    }));
    // Give an importer that writes behind the queue the time to do it. One that
    // waits in the queue is correct however long this is.
    const deadline = Date.now() + 2000;
    while (calls < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    release();
    await edit;
    await imported;
    const onDisk = (await oscStore.reload()).map((x) => x.name).sort();
    assert.deepEqual(onDisk, ["Added here", "Imported"], "an edit and an import in flight together lost one of them");
    assert.deepEqual(oscManager.listTargets().map((x) => x.name).sort(), onDisk, "memory is not what the file has");
  });
});

describe("an import beside an edit and a delete of other views", () => {
  // The importer read the stored views, awaited (ids, boards, the Button
  // conversion), then saved that list with the imported views added, outside the
  // view-write queue. A rename or a delete that landed in the wait was written
  // back over: the rename undone, the deleted view alive again.
  test("the rename and the delete both survive", async (t) => {
    const { slotsStore } = await import("./slots-store.js");
    const mine = (id: string, name: string) => ({ id, name, kind: "custom", createdAt: 0, layout: null });
    await seedViews([mine("view-a", "Alpha"), mine("view-b", "Bravo"), mine("view-c", "Charlie")] as never);

    // The boards are written between the importer's read and its save.
    const real = slotsStore.createBoards.bind(slotsStore);
    t.mock.method(slotsStore, "createBoards", async (...args: Parameters<typeof real>) => {
      await Promise.all([stageController.renameView("view-a", "Alpha renamed"), stageController.deleteView("view-c")]);
      return real(...args);
    });
    await applyViewBundle(bundle());

    const names = (await viewsStore.load()).map((v) => v.name).sort();
    assert.deepEqual(names, ["Alpha renamed", "Bravo", "Left Display"], "the import wrote back a list it read before the edit and the delete");
    assert.deepEqual(stageController.getState().views.map((v) => v.name).sort(), names, "memory is not what the file has");
  });
});

describe("a bundle's board name or width past what a save takes", () => {
  beforeEach(async () => {
    await seedViews([] as never);
  });

  test("is fitted, not refused, and the report says so", async () => {
    const long = `Mic\nBoard ${"x".repeat(120)}`;
    const report = await applyViewBundle(
      bundle({
        views: [{ id: "view-1", name: "Mic Board", kind: "slots", createdAt: 0, layout: null, boardId: "b-src" }],
        sideData: { slots: {}, boards: { "b-src": { name: long, columnWidthIn: 96 } }, notes: {}, serviceCueLayouts: [] },
      }),
    );
    const boardId = (await viewsStore.load()).find((v) => v.id === report.views[0]!.id)!.boardId!;
    const meta = (await slotsStore.listBoards()).get(boardId)!;
    assert.equal(meta.columnWidthIn, 48);
    assert.ok(meta.name.length <= 80 && !meta.name.includes("\n") && meta.name.startsWith("Mic Board x"), meta.name);
    assert.equal(report.skipped.length, 2, report.skipped.join("\n"));
  });
});

describe("a bundle's notes", () => {
  test("content the page could not draw is left out and named in skipped, and the rest lands", async () => {
    const { notesStore } = await import("./notes-store.js");
    const report = await applyViewBundle(bundle({
      views: [{
        id: "view-1", name: "Left Display", kind: "custom", createdAt: 0,
        layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects: [{ id: "n-1", x: 0, y: 0, w: 1, h: 1, z: 0, config: { type: "notes" } }] },
      }],
      sideData: { slots: {}, notes: { "n-1": { text: { a: 1 }, items: [{ id: "r1", text: "Mics", done: false }] } }, serviceCueLayouts: [] },
    }));
    const landed = Object.values(notesStore.all());
    assert.deepEqual(landed, [{ items: [{ id: "r1", text: "Mics", done: false }] }]);
    assert.ok(report.skipped.some((s) => /^the notes in "Left Display": text/.test(s)), JSON.stringify(report.skipped));
    assert.ok(report.skipped.every((s) => !s.includes("n-1")), "a skipped line names an object id");
  });

  test("the line names the view as it landed, not as the file called it", async () => {
    const report = await applyViewBundle(bundle({
      views: [{
        id: "view-1", name: "Left\nwall", kind: "custom", createdAt: 0,
        layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects: [{ id: "n-1", x: 0, y: 0, w: 1, h: 1, z: 0, config: { type: "notes" } }] },
      }],
      sideData: { slots: {}, notes: { "n-1": { text: { a: 1 } } }, serviceCueLayouts: [] },
    }));
    assert.deepEqual(report.skipped.map((s) => s.slice(0, 29)), ['the notes in "Left wall": tex']);
  });
});

describe("a bundle's view names", () => {
  test("a name a rename would refuse lands fitted to one line of 80 characters, reported as a rename", async () => {
    const long = `Left\n${"d".repeat(2000)}`;
    const report = await applyViewBundle(bundle({
      views: [{ id: "view-1", name: long, kind: "custom", createdAt: 0, layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects: [] } }],
    }));
    const landed = report.views[0];
    assert.equal(landed.name, `Left ${"d".repeat(59)}`);
    assert.equal(landed.renamedFrom?.length, 200);
    assert.equal(stageController.getViews().find((v) => v.name === landed.name)?.name.length, 64);
  });

  test("a short name over two lines lands on one, reported as a rename", async () => {
    // Under 80 characters, so only the one-line rule catches it.
    const report = await applyViewBundle(bundle({
      views: [{ id: "view-1", name: "Left\nwall", kind: "custom", createdAt: 0, layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects: [] } }],
    }));
    assert.deepEqual(report.views[0], { id: report.views[0]!.id, name: "Left wall", renamedFrom: "Left\nwall" });
    assert.ok(stageController.getViews().some((v) => v.name === "Left wall"));
  });
});

// A view stored with a field a save would refuse is one every later restore has
// to clean or leave out, so the file is refused, naming the view and the field,
// by the check the restore applies (checkViewFields), before anything is written.
const { notesStore } = await import("./notes-store.js");
const { restoreCheckFor } = await import("./stores.js");
describe("a bundle a restore could not take back whole", () => {
  const view = (over: Record<string, unknown>) => ({ id: "v", name: "Odd", kind: "custom", createdAt: 0, layout: null, ...over });

  test("is refused, naming the view and the field, with nothing written", async () => {
    const boards = (await slotsStore.listBoards()).size;
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ views: [view({ kind: "wall" })] }, /view "Odd": its kind is not a kind this app has/],
      [{ views: [view({ surface: 5 })] }, /view "Odd": its surface must be display or console/],
      [{ views: [view({ hideChrome: "yes" })] }, /view "Odd": its hideChrome must be true or false/],
      [{ views: [view({ slotsLayout: 3 })] }, /view "Odd": its slotsLayout must be an object or null/],
      [{ views: [view({ kind: "slots", boardId: 7 })] }, /view "Odd": its boardId must be text or null/],
      [{ views: [view({ calendarSources: "all" })] }, /view "Odd": its calendarSources must be a list/],
      [{ views: [view({ ndiSource: "CAM\nB" })] }, /view "Odd": its NDI source must be one line/],
      [{ views: [view({ layout: { version: 1, canvas: {}, objects: [] } })] }, /view "Odd": its layout is a layout the renderer cannot draw/],
      [{ sideData: { slots: {}, notes: "a note" } }, /notes is not an object/],
      [{ images: 5 }, /images is not an object/],
      [{ missingImages: 5 }, /missingImages is not a list/],
      [{ missingImages: [5] }, /missingImages is not a list/],
    ];
    for (const [over, refusal] of cases) {
      await assert.rejects(() => applyViewBundle(bundle(over)), refusal, JSON.stringify(over));
      assert.deepEqual(await viewsStore.load(), [], `a view was written despite refusing ${JSON.stringify(over)}`);
      assert.equal((await slotsStore.listBoards()).size, boards, `a board was written despite refusing ${JSON.stringify(over)}`);
    }
  });

  test("an accepted file leaves views and notes a restore takes back unchanged", async (t) => {
    const said = recordConsole(t);
    const objects = [{ id: "n1", x: 0, y: 0, w: 1, h: 1, z: 0, style: {}, config: { type: "notes" } }];
    await applyViewBundle(bundle({
      views: [view({ surface: "console", layout: { version: 1, canvas: { width: 10, height: 10 }, objects } })],
      // Content the notes reader cannot take whole is read as it reads a stored file.
      sideData: { slots: {}, notes: { n1: { text: "kept", items: "not a list" } } },
    }));
    for (const file of ["views.json", "notes.json"]) {
      const stored: unknown = JSON.parse(await fs.readFile(path.join(process.env.STAGE_UTILITY_DATA!, file), "utf8"));
      const restored = await restoreCheckFor(file)!(stored);
      assert.deepEqual(restored, { ok: true, value: stored }, `${file} would not restore as it was stored`);
    }
    // Nothing on [config-snapshot] at any level, not only at warn.
    assert.deepEqual(said.text().filter((l) => l.startsWith("[config-snapshot]")), []);
  });

  test("a write that fails after the views landed is reported, so a retry does not store them twice", async (t) => {
    // Once: the retry below is what an operator sends after a failure.
    t.mock.method(notesStore, "set").mock.mockImplementationOnce(async () => {
      throw new Error("disk full");
    });
    const said = recordConsole(t);
    const file = bundle({
      views: [view({ layout: { version: 1, canvas: { width: 10, height: 10 }, objects: [{ id: "n1", x: 0, y: 0, w: 1, h: 1, z: 0, style: {}, config: { type: "notes" } }] } })],
      sideData: { slots: {}, notes: { n1: { text: "lost" } } },
    });
    // What an operator does when an import says it failed: try again.
    let report;
    try {
      report = await applyViewBundle(structuredClone(file));
    } catch {
      report = await applyViewBundle(structuredClone(file));
    }
    assert.equal((await viewsStore.load()).length, 1, "the retry stored the views a second time");
    assert.match(report.skipped.join("\n"), /the notes in "Odd" — could not be saved: disk full/);
    assert.deepEqual(said.text("error").filter((l) => l.startsWith("[view-import]")), ["[view-import] could not save (disk full): the notes in \"Odd\""]);
  });

  test("a refused file imports once when it is fixed and sent again", async () => {
    await assert.rejects(() => applyViewBundle(bundle({ missingImages: 5 })), /missingImages/);
    await applyViewBundle(bundle({ missingImages: ["layout-images/gone.png"] }));
    assert.equal((await viewsStore.load()).length, 1);
  });
});

// ── Screens ─────────────────────────────────────────────────────────────────

const { settingsStore } = await import("./settings-store.js");
const { messagingStore } = await import("./messaging-store.js");
import type { Output } from "../types/views.js";

describe("a file's screens", () => {
  const LAYOUT = { version: 1, canvas: { width: 1920, height: 1080 } };
  const layoutView = (id: string, objects: unknown[] = []) => ({ id, name: `View ${id}`, kind: "custom", createdAt: 0, layout: { ...LAYOUT, objects } });
  const watch = (id: string, outputId: string) => ({ id, x: 0, y: 0, w: 1, h: 1, z: 0, style: {}, config: { type: "screen-embed", outputId } });
  const screensFile = (screens: unknown, views: unknown[], over: Record<string, unknown> = {}) =>
    bundle({ kind: "stage-utility-screens", screens, views, ...over });
  /** Put exactly these screens here, in memory and on disk. */
  const seedScreens = async (outputs: Output[]) => {
    await settingsStore.patch({ outputs });
    const ctl = stageController as unknown as { state: Record<string, unknown> };
    ctl.state = { ...ctl.state, outputs };
  };
  const stored = async () => (await settingsStore.load()).outputs ?? [];
  const embeds = (viewId: string) =>
    (stageController.getViews().find((v) => v.id === viewId)!.layout!.objects).map((o) => (o.config as { outputId?: string }).outputId);

  beforeEach(async () => {
    await seedScreens([]);
  });

  test("each shows its own view, two on one view share it, and one that showed nothing still does", async (t) => {
    const said = recordConsole(t);
    const report = await applyViewBundle(screensFile(
      [
        { id: "display-1", name: "Left", slug: "Left ", viewId: "a", locked: true, rotation: 90, textSize: 120.4, videoQuality: "720p", allowHls: false, blackout: true, videoMode: "1080p50" },
        { id: "display-2", name: "Right", viewId: "a" },
        { id: "display-3", name: "Lobby", viewId: "b" },
        { id: "display-4", name: "Spare", viewId: null },
      ],
      [layoutView("a"), layoutView("b")],
    ));
    const [a, b] = report.views.map((v) => v.id);
    const outputs = await stored();
    assert.deepEqual(outputs.map((o) => o.viewId), [a, a, b, null]);
    const { id, ...left } = outputs[0]!;
    assert.match(id, /^display-\d+$/);
    assert.deepEqual(left, { name: "Left", slug: "left", viewId: a, locked: true, rotation: 90, textSize: 120, videoQuality: "720p", allowHls: false });
    assert.deepEqual(stageController.getOutputs(), outputs);
    assert.deepEqual(report.screens[0], { id, name: "Left", slug: "left" });
    assert.deepEqual(said.matching("[view-import]"), ["[view-import] Elsewhere (stage-utility-screens): 4 screens, 2 views, 0 feeds added; skipped 0"]);
  });

  test("the same file twice makes a second set and leaves the first as it was", async () => {
    const file = screensFile([{ id: "display-1", name: "Left", slug: "left", viewId: "a" }], [layoutView("a", [watch("w", "display-1")])]);
    await applyViewBundle(structuredClone(file));
    const [screen, views] = [JSON.stringify(await stored()), JSON.stringify(await viewsStore.load())];
    const second = await applyViewBundle(structuredClone(file));
    assert.equal(JSON.stringify((await stored()).slice(0, 1)), screen);
    assert.equal(JSON.stringify((await viewsStore.load()).slice(0, 1)), views);
    assert.deepEqual(second.screens.map((s) => [s.name, s.renamedFrom, s.slug]), [["Left (imported)", "Left", undefined]]);
    assert.deepEqual(second.linksLeftOff, [{ id: second.screens[0]!.id, name: "Left (imported)", slug: "left" }]);
    assert.notEqual(second.screens[0]!.id, (await stored())[0]!.id);
    assert.deepEqual(embeds(second.views[0]!.id), [second.screens[0]!.id]);
  });

  test("an embedded screen from the file follows its copy; one that was not in it keeps its id, and is work only when no screen here has it", async () => {
    await seedScreens([{ id: "display-20", name: "Here", viewId: null }]);
    const report = await applyViewBundle(screensFile(
      [{ id: "display-20", name: "Lobby", viewId: "a" }],
      [layoutView("a", [watch("w1", "display-20"), watch("w2", "display-77")])],
    ));
    const copy = report.screens[0]!.id;
    assert.notEqual(copy, "display-20");
    assert.deepEqual(embeds(report.views[0]!.id), [copy, "display-77"]);
    assert.deepEqual(report.rebind.map((r) => r.value), ["display-77"]);
    // Left behind, the same embed is this server's display-20.
    const alone = await applyViewBundle(bundle({ views: [layoutView("a", [watch("w1", "display-20")])] }));
    assert.deepEqual(embeds(alone.views[0]!.id), ["display-20"]);
    assert.deepEqual(alone.rebind, []);
  });

  test("a friendly link in use here, one wanted twice, and one that is an app page are each left off, named and logged", async (t) => {
    const said = recordConsole(t);
    await seedScreens([{ id: "display-1", name: "Here", slug: "lobby", viewId: null }]);
    const report = await applyViewBundle(screensFile(
      [["One", "lobby"], ["Two", "wing"], ["Three", "wing"], ["Four", "settings"]].map(([name, slug], i) => ({ id: `s${i}`, name, slug, viewId: null })),
      [],
    ));
    assert.deepEqual(report.linksLeftOff.map((l) => [l.name, l.slug]), [["One", "lobby"], ["Three", "wing"], ["Four", "settings"]]);
    assert.deepEqual((await stored()).map((o) => o.slug), ["lobby", undefined, "wing", undefined, undefined]);
    assert.deepEqual(said.matching("; left off "), ["[view-import] Elsewhere (stage-utility-screens): 4 screens, 0 views, 0 feeds added; left off /lobby, /wing, /settings; skipped 0"]);
  });

  test("a friendly link equal to the id a screen of the file is given is left off", async () => {
    const first = await applyViewBundle(screensFile([{ id: "x", name: "First", viewId: null }], []));
    const next = `display-${Number(first.screens[0]!.id.slice("display-".length)) + 1}`;
    const report = await applyViewBundle(screensFile([{ id: "x", name: "Second", slug: next, viewId: null }], []));
    assert.equal(report.screens[0]!.id, next, "the test guessed the next id wrong");
    assert.deepEqual(report.linksLeftOff.map((l) => l.slug), [next]);
  });

  test("a message group is joined by its exact name, and one not here is reported, not made", async () => {
    const { config } = await messagingStore.replace({ version: messagingStore.get().version, groups: [{ name: "Front of house" }], quickMessages: [], quickReplies: [] });
    const report = await applyViewBundle(screensFile([{ id: "x", name: "Lobby", viewId: null, groups: ["Front of house", "front of house", "Band"] }], []));
    assert.deepEqual((await stored())[0]!.groups, [config.groups[0]!.id]);
    assert.deepEqual(report.groupsMissing, [{ screen: "Lobby", group: "front of house" }, { screen: "Lobby", group: "Band" }]);
    assert.deepEqual(messagingStore.get().groups, config.groups);
  });

  test("a save of the screens that fails leaves the views, names the screens and says its embeds need one", async (t) => {
    const said = recordConsole(t);
    t.mock.method(settingsStore, "patch").mock.mockImplementationOnce(async () => {
      throw new Error("disk full");
    });
    const report = await applyViewBundle(screensFile(
      [{ id: "x", name: "Lobby", viewId: "a" }, { id: "y", name: "Hall", viewId: "a" }],
      [layoutView("a", [watch("w", "x")])],
    ));
    assert.deepEqual(report.skipped, ['the screens "Lobby", "Hall" — could not be saved: disk full']);
    assert.deepEqual(report.screens, []);
    assert.equal(report.rebind.length, 1);
    assert.deepEqual([(await viewsStore.load()).length, (await stored()).length, stageController.getOutputs().length], [1, 0, 0]);
    assert.deepEqual(said.text("error"), ['[view-import] could not save (disk full): the screens "Lobby", "Hall"']);
  });

  test("a failed save of more screens than a log line holds still logs why", async (t) => {
    const said = recordConsole(t);
    t.mock.method(settingsStore, "patch").mock.mockImplementationOnce(async () => {
      throw new Error("disk full");
    });
    await applyViewBundle(screensFile(Array.from({ length: 400 }, (_, i) => ({ id: `s${i}`, name: `Screen number ${i}`, viewId: null })), []));
    assert.match(said.text("error").join("\n"), /^\[view-import\] could not save \(disk full\): the screens "Screen number 0"/);
  });

  test("two screens of one name in the file land under two", async () => {
    const report = await applyViewBundle(screensFile([{ id: "x", name: "Lobby", viewId: null }, { id: "y", name: "Lobby", viewId: null }], []));
    assert.deepEqual(report.screens.map((s) => [s.name, s.renamedFrom]), [["Lobby", undefined], ["Lobby (imported)", "Lobby"]]);
  });

  test("a file of screens that lists no roots reports what every view in it needs, not only the first's", async () => {
    const report = await applyViewBundle(screensFile(
      [{ id: "x", name: "One", viewId: "a" }, { id: "y", name: "Two", viewId: "b" }],
      [layoutView("a"), layoutView("b", [watch("w", "display-77")])],
      { roots: undefined },
    ));
    assert.deepEqual(report.rebind.map((r) => r.value), ["display-77"]);
  });

  const ok = { id: "x", name: "Lobby", viewId: "a" };
  const refusals: [string, Record<string, unknown>, RegExp][] = [
    ["screens in a view file", { kind: "stage-utility-view", screens: [ok] }, /holds no screens/],
    ["no list of screens", { screens: undefined }, /no screens in the file/],
    ["an empty list", { screens: [] }, /no screens in the file/],
    ["a screen that is null", { screens: [null] }, /screen 1 is not an object/],
    ["a screen with no id", { screens: [{ ...ok, id: "" }] }, /screen 1 has no id/],
    ["a name that is not text", { screens: [ok, { ...ok, id: "y", name: 7 }] }, /screen 2 has no name/],
    ["a view that is not in the file", { screens: [{ ...ok, viewId: "z" }] }, /screen "Lobby" shows a view that is not in the file/],
    ["no view named at all", { screens: [{ id: "x", name: "Lobby" }] }, /shows a view that is not in the file/],
    ["two screens with one id", { screens: [ok, ok] }, /two screens with id x/],
    ["a rotation a screen does not take", { screens: [{ ...ok, rotation: 45 }] }, /rotation is not one/],
    ["a text size out of range", { screens: [{ ...ok, textSize: 900 }] }, /text size is not one/],
    ["a video quality of the wrong type", { screens: [{ ...ok, videoQuality: 720 }] }, /video quality is not one/],
    ["a lock that is text", { screens: [{ ...ok, locked: "yes" }] }, /locked must be true or false/],
    ["groups that are not text", { screens: [{ ...ok, groups: [1] }] }, /message groups must be a list of text/],
    ["a group name longer than a group may have", { screens: [{ ...ok, groups: ["g".repeat(41)] }] }, /at most 20 message groups, each one line of at most 40 characters/],
    ["more groups than a server keeps", { screens: [{ ...ok, groups: Array.from({ length: 21 }, (_, i) => `G${i}`) }] }, /at most 20 message groups/],
    ["a friendly link with a slash", { screens: [{ ...ok, slug: "a/b" }] }, /friendly link must be/],
    ["10,000 screens", { screens: Array.from({ length: 10_000 }, (_, i) => ({ ...ok, id: `x${i}` })) }, /holds 10000 screens; one import takes at most 500/],
  ];
  for (const [what, over, why] of refusals) {
    test(`${what} refuses the file, and nothing is written`, async () => {
      const before = JSON.stringify(await settingsStore.load());
      const boards = (await slotsStore.listBoards()).size;
      const file = screensFile([ok], [{ id: "a", name: "Mics", kind: "slots", createdAt: 0, boardId: "b" }], { sideData: { slots: {}, boards: { b: { name: "B", columnWidthIn: null } }, notes: {}, serviceCueLayouts: [] }, ...over });
      await assert.rejects(() => applyViewBundle(file), why);
      assert.deepEqual(await viewsStore.load(), []);
      assert.equal((await slotsStore.listBoards()).size, boards);
      assert.equal(JSON.stringify(await settingsStore.load()), before);
    });
  }
});

// ── Video feeds ─────────────────────────────────────────────────────────────

const { videoFeedsStore, loadFeedsFile } = await import("./video/feed-store.js");
const { DEFAULT_VIDEO_PORTS } = await import("../types/video.js");
import type { VideoFeed } from "../types/video.js";

describe("a file's video feeds", () => {
  const cam = (id: string, name: string, host: number, over: Record<string, unknown> = {}) =>
    ({ id, name, source: { kind: "pull", url: `rtsp://192.0.2.${host}/s`, username: "viewer" }, ...over }) as VideoFeed;
  const plays = (id: string, feedId: string) => ({ id, x: 0, y: 0, w: 1, h: 1, z: 0, style: {}, config: { type: "video", feedId } });
  /** One view with a Video widget on each of `feedIds`. */
  const wall = (feedIds: string[], feeds?: unknown, over: Record<string, unknown> = {}) => bundle({
    views: [{ id: "view-1", name: "Wall", kind: "custom", createdAt: 0, layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects: feedIds.map((f, i) => plays(`w${i}`, f)) } }],
    ...(feeds === undefined ? {} : { feeds }),
    ...over,
  });
  const seedFeeds = (feeds: VideoFeed[]) => videoFeedsStore.save({ feeds, ports: DEFAULT_VIDEO_PORTS });
  const widgets = () => stageController.getViews()[0]!.layout!.objects.map((o) => (o.config as { feedId?: string }).feedId);
  const NOTHING = { added: [], used: [], needPassword: [], newPushPasswords: [] };

  beforeEach(() => seedFeeds([]));

  test("switched on: one here at the same address is used, a different one of the same id is left alone, and a new one is added", async (t) => {
    const said = recordConsole(t);
    const here = [cam("main", "Main", 1), cam("wide", "Wide", 9)];
    await seedFeeds(here);
    const report = await applyViewBundle(
      wall(["program", "wide", "keys", "encoder"], [
        cam("program", "Program", 1),
        cam("wide", "Wide", 2, { needsPassword: true, source: { kind: "pull", url: "rtsp://192.0.2.2/s", username: "viewer", substreamUrl: "rtsp://192.0.2.2/small" } }),
        cam("keys", "Keys", 3),
        { id: "encoder", name: "Encoder", source: { kind: "push", protocol: "srt" } },
      ]),
      { feeds: true },
    );
    const { feeds } = await loadFeedsFile();
    assert.deepEqual(feeds, [
      ...here,
      { id: "wide-2", name: "Wide (imported)", source: { kind: "pull", url: "rtsp://192.0.2.2/s", username: "viewer", substreamUrl: "rtsp://192.0.2.2/small" } },
      cam("keys", "Keys", 3),
      { id: "encoder", name: "Encoder", source: { kind: "push", protocol: "srt" } },
    ]);
    assert.deepEqual(widgets(), ["main", "wide-2", "keys", "encoder"]);
    assert.deepEqual(report.feeds, {
      added: [{ id: "wide-2", name: "Wide (imported)", renamedFrom: "Wide" }, { id: "keys", name: "Keys" }, { id: "encoder", name: "Encoder" }],
      used: [{ id: "main", name: "Main" }],
      needPassword: [{ id: "wide-2", name: "Wide (imported)" }],
      newPushPasswords: ["Encoder"],
    });
    assert.deepEqual([report.rebind, report.skipped], [[], []]);
    assert.deepEqual(said.matching("[view-import]"), ["[view-import] Elsewhere (stage-utility-view): 0 screens, 1 view, 3 feeds added; skipped 0"]);
  });

  test("switched off, or not asked: nothing is added, a widget plays the feed here of its id or address, and one with neither is work", async () => {
    const here = [cam("main", "Main", 1), cam("wide", "Wide", 9)];
    await seedFeeds(here);
    const file = wall(["program", "wide", "keys"], [cam("program", "Program", 1), cam("wide", "Wide", 2), cam("keys", "Keys", 3)]);
    for (const opts of [{}, { feeds: false }]) {
      await seedViews([] as never);
      const report = await applyViewBundle(structuredClone(file), opts);
      assert.deepEqual((await loadFeedsFile()).feeds, here);
      assert.deepEqual(widgets(), ["main", "wide", "keys"]);
      assert.deepEqual(report.feeds, { ...NOTHING, used: [{ id: "main", name: "Main" }, { id: "wide", name: "Wide" }] });
      assert.deepEqual(report.rebind.map((r) => [r.kind, r.value]), [["video-feed", "keys"]]);
    }
  });

  test("a file from before feeds travelled keeps its widgets' ids, and lists only those with no feed here", async () => {
    await seedFeeds([cam("wide", "Wide", 9)]);
    const report = await applyViewBundle(wall(["wide", "keys"]), { feeds: true });
    assert.deepEqual(widgets(), ["wide", "keys"]);
    assert.deepEqual(report.rebind.map((r) => r.value), ["keys"]);
    assert.deepEqual(report.feeds, NOTHING);
  });

  test("a feed with a login in an address, or of a kind this build lacks, is left out by name, logged, and the views land", async (t) => {
    const said = recordConsole(t);
    const report = await applyViewBundle(
      wall(["login", "small", "later", "keys"], [
        cam("login", "Login", 1, { source: { kind: "pull", url: "rtsp://viewer:sesame-1@192.0.2.1/s", username: "" } }),
        cam("small", "Small", 2, { source: { kind: "pull", url: "rtsp://192.0.2.2/s", username: "", substreamUrl: "rtsp://viewer:sesame-1@192.0.2.2/t" } }),
        cam("later", "Later", 3, { source: { kind: "ndi", name: "X" } }),
        cam("keys", "Keys", 4),
      ]),
      { feeds: true },
    );
    assert.deepEqual(report.feeds.added.map((f) => f.id), ["keys"]);
    assert.deepEqual(report.rebind.map((r) => r.value), ["login", "small", "later"]);
    assert.deepEqual(report.skipped.map((s) => s.split(":")[0]), ['video feed "Login" — left out', 'video feed "Small" — left out', 'video feed "Later" — left out']);
    assert.deepEqual(said.text("warn"), report.skipped.map((s) => `[view-import] ${s}`));
    assert.ok(!JSON.stringify([report, said.text()]).includes("sesame-1"), "the report or the log repeats the login");
  });

  test("with the switch off, a feed this server could not add is not reported: nobody asked for it", async () => {
    const report = await applyViewBundle(wall(["later"], [cam("later", "Later", 3, { source: { kind: "ndi", name: "X" } })]), { feeds: false });
    assert.deepEqual([report.skipped, report.rebind.map((r) => r.value)], [[], ["later"]]);
  });

  test("feeds the server refuses once the views are in are named with why, and none is counted as added", async (t) => {
    const said = recordConsole(t);
    const real = stageController.addViews.bind(stageController);
    t.mock.method(stageController, "addViews").mock.mockImplementationOnce(async (views) => {
      await real(views);
      await seedFeeds(Array.from({ length: 200 }, (_, i) => cam(`c${i}`, `C${i}`, 9)));
    });
    const report = await applyViewBundle(wall(["keys"], [cam("keys", "Keys", 3)]), { feeds: true });
    assert.match(report.skipped.join("\n"), /^the video feed "Keys" — could not be saved: .*200/);
    assert.deepEqual(report.feeds.added, []);
    assert.equal(said.matching("[view-import] could not save (").length, 1);
  });

  test("a save of the feeds that fails leaves the views, names the feeds and lists their widgets", async (t) => {
    const said = recordConsole(t);
    t.mock.method(videoFeedsStore, "update").mock.mockImplementationOnce(async () => {
      throw new Error("disk full");
    });
    const report = await applyViewBundle(wall(["keys"], [cam("keys", "Keys", 3)]), { feeds: true });
    assert.deepEqual(report.skipped, ['the video feed "Keys" — could not be saved: disk full']);
    assert.deepEqual([report.feeds, report.rebind.map((r) => r.value)], [NOTHING, ["keys"]]);
    assert.equal((await viewsStore.load()).length, 1);
    assert.equal(said.matching('[view-import] could not save (disk full): the video feed "Keys"').length, 1);
  });

  test("a feed made here under a new feed's id while the import ran is never replaced", async (t) => {
    recordConsole(t);
    const real = stageController.addViews.bind(stageController);
    t.mock.method(stageController, "addViews").mock.mockImplementationOnce(async (views) => {
      await real(views);
      await seedFeeds([cam("keys", "Mine", 8)]);
    });
    const report = await applyViewBundle(wall(["keys"], [cam("keys", "Keys", 3)]), { feeds: true });
    assert.deepEqual((await loadFeedsFile()).feeds, [cam("keys", "Mine", 8)]);
    assert.deepEqual(report.feeds.added, []);
    assert.match(report.skipped.join(), /video feed "Keys" — Changed on this server/);
  });

  const refusals: [string, unknown, RegExp][] = [
    ["feeds that are not a list", {}, /no list of feeds/],
    ["a feed that is not an object", [null], /Feed 1 .* not an object/],
    ["an id no feed can have", [cam("../x", "X", 1)], /an id this server cannot use/],
    ["one id twice", [cam("a", "A", 1), cam("a", "B", 2)], /more than once/],
    ["a name that is not text", [cam("a", 7 as never, 1)], /video feed a has no name or source/],
    ["a password", [cam("a", "A", 1, { password: "sesame-1" })], /video feed a has a password in it/],
    ["a password in the source", [cam("a", "A", 1, { source: { kind: "pull", url: "rtsp://192.0.2.1/s", password: "sesame-1" } })], /video feed a has a password in it/],
    ["a needsPassword of the wrong type", [cam("a", "A", 1, { needsPassword: "yes" })], /needsPassword must be true/],
  ];
  for (const [what, feeds, why] of refusals) {
    test(`${what} refuses the file, switch on or off, and nothing is written`, async () => {
      for (const on of [true, false]) {
        await assert.rejects(() => applyViewBundle(wall(["a"], structuredClone(feeds)), { feeds: on }), (err: Error) => {
          assert.match(err.message, why);
          assert.ok(!err.message.includes("sesame-1"), "the refusal repeats the password");
          return true;
        });
        assert.deepEqual(await viewsStore.load(), []);
        assert.deepEqual((await loadFeedsFile()).feeds, []);
      }
    });
  }

  test("an import past the most feeds a server keeps is refused before anything is written, and lands with the switch off", async () => {
    const full = Array.from({ length: 199 }, (_, i) => ({ id: `cam-${i}`, name: `Cam ${i}`, source: { kind: "push", protocol: "srt" } }) as VideoFeed);
    await seedFeeds(full);
    const file = wall(["x", "y"], [cam("x", "X", 1), cam("y", "Y", 2)]);
    const boards = (await slotsStore.listBoards()).size;
    const settings = JSON.stringify(await settingsStore.load());
    await assert.rejects(() => applyViewBundle(structuredClone(file), { feeds: true }), /at most 200 video feeds and has 199; the file would add 2\. Turn the video feeds switch off/);
    assert.deepEqual([(await viewsStore.load()).length, (await slotsStore.listBoards()).size, (await loadFeedsFile()).feeds.length], [0, boards, 199]);
    assert.equal(JSON.stringify(await settingsStore.load()), settings);
    assert.equal((await applyViewBundle(file)).views.length, 1);
  });
});
