// A save that fails leaves memory as it was.
//
// The controller's setters assign the new value into its state, then save it. When
// the save failed (a full disk, or a store refusing saves after an unreadable read)
// the route answered 500 but the state kept the new value: the next broadcast from
// any setter published it, and every hydrate served it as saved, until a restart
// reverted it. The store itself already drops its cache on a failed write
// (data-store.ts); this is the controller's half. The CLAUDE.md "a failed save read
// as saved until the next restart lost the work" case.
//
// Each row is one setter, driven through the real controller and the real stores.
// The failing write is a real one: the store's file is replaced by a non-empty
// directory, so the atomic rename onto it fails as a full disk would, after the
// temp file was written.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-failed-save-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { settingsStore } = await import("./settings-store.js");
const { viewsStore } = await import("./views-store.js");
const { appTimeZone } = await import("./app-timezone.js");
const { captureConsole } = await import("./fixtures/capture-console.js");
const { addBroadcastListener } = await import("./broadcaster.js");

type State = ReturnType<typeof stageController.getState>;
const ctl = stageController as unknown as { broadcast: () => void; updateOwed: string | null };
const realBroadcast = ctl.broadcast;

/** Make every write to `file` fail until the test ends, with the store's cache warm. */
async function failWrites(t: { after: (fn: () => Promise<void>) => void }, file: string): Promise<void> {
  const target = path.join(TMP, file);
  const aside = `${target}.aside`;
  await fs.rename(target, aside);
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, "keep"), "");
  t.after(async () => {
    await fs.rm(target, { recursive: true, force: true });
    await fs.rename(aside, target);
  });
}

let viewA = "";
let viewB = "";
let outputA = "";
let outputB = "";
let viewC = "";
let viewQ = "";

// A panel's settings a load kept aside, for dismissQsysInactive's row.
const KEPT = { kind: "staff", slug: "kept-aside", siblings: [], returnAfterMin: 5 };

before(async () => {
  ctl.broadcast = () => {};
  // Both stores read once, so the failing file is never READ (a failed read
  // refuses every later save for the life of the process: data-store.ts).
  await stageController.setPlanMode("manual");
  await viewsStore.load();
  const s1 = await stageController.createView("Screen A", "slots");
  viewA = s1.views.at(-1)!.id;
  const s2 = await stageController.createView("Screen B", "custom");
  viewB = s2.views.at(-1)!.id;
  outputA = (await stageController.addOutput({ name: "Out A", viewId: viewA })).output.id;
  outputB = (await stageController.addOutput({ name: "Out B" })).output.id;
  viewC = (await stageController.createView("Screen C", "slots")).views.at(-1)!.id;
  await stageController.addOutput({ name: "Out C", viewId: viewC });
  // A custom console with settings kept aside: the Q-SYS rows make it a panel and
  // dismiss what it keeps. Seeded through the store and read back, as a load would.
  viewQ = (await stageController.createView("Screen Q", "custom", "console")).views.at(-1)!.id;
  await viewsStore.save(stageController.getState().views.map((v) => (v.id === viewQ ? { ...v, qsysInactive: [KEPT] } : v)));
  await stageController.reloadViews();
  // Owed by the schedule setAutoUpdate's row changes: a failed save must leave it owed.
  ctl.updateOwed = "window";
});
after(() => {
  ctl.broadcast = realBroadcast;
  stageController.pauseBackgroundWork();
});

interface Row {
  name: string;
  file: "settings.json" | "views.json";
  field: keyof State;
  call: (s: State) => Promise<unknown>;
  /** Anything else the setter changes outside the state, read before and after. */
  extra?: () => unknown;
}

const flip = (v: unknown) => !v;

const rows: Row[] = [
  // settings.json, one field each
  { name: "setIconColor", file: "settings.json", field: "iconColors", call: () => stageController.setIconColor("display-1", "#ff0000") },
  { name: "setIconGlyph", file: "settings.json", field: "iconGlyphs", call: () => stageController.setIconGlyph("display-1", "Star") },
  { name: "setPublicUrl", file: "settings.json", field: "publicUrl", call: () => stageController.setPublicUrl("http://stage.example.org"), extra: () => (stageController as unknown as { publicUrl: string | null }).publicUrl },
  { name: "setPlanSwitcherMode", file: "settings.json", field: "planSwitcherMode", call: (s) => stageController.setPlanSwitcherMode(s.planSwitcherMode === "upcoming" ? "within-type" : "upcoming") },
  { name: "setAllowedServiceTypes", file: "settings.json", field: "allowedServiceTypeIds", call: () => stageController.setAllowedServiceTypes(["9"]) },
  { name: "setPlanMode", file: "settings.json", field: "planMode", call: () => stageController.setPlanMode("auto") },
  { name: "setShowQr", file: "settings.json", field: "showQr", call: (s) => stageController.setShowQr(flip(s.showQr)) },
  { name: "setKioskDiscovery", file: "settings.json", field: "kioskDiscovery", call: (s) => stageController.setKioskDiscovery(flip(s.kioskDiscovery)) },
  { name: "setAutoUpdateMachines", file: "settings.json", field: "autoUpdateMachines", call: (s) => stageController.setAutoUpdateMachines(flip(s.autoUpdateMachines)) },
  { name: "setOnboardingDismissed", file: "settings.json", field: "onboardingDismissed", call: (s) => stageController.setOnboardingDismissed(flip(s.onboardingDismissed)) },
  { name: "setNdiEnabled", file: "settings.json", field: "ndiEnabled", call: (s) => stageController.setNdiEnabled(flip(s.ndiEnabled)) },
  { name: "setAutoUpdate", file: "settings.json", field: "autoUpdate", call: (s) => stageController.setAutoUpdate({ mode: "auto-install", hour: (s.autoUpdate.hour + 1) % 24 }), extra: () => [stageController.getState().autoUpdateWindow, ctl.updateOwed] },
  { name: "setReconnectSchedule", file: "settings.json", field: "reconnectSchedule", call: (s) => stageController.setReconnectSchedule({ enabled: !s.reconnectSchedule.enabled }) },
  { name: "setBaptismAutoStart", file: "settings.json", field: "baptismAutoStart", call: (s) => stageController.setBaptismAutoStart({ enabled: !s.baptismAutoStart?.enabled }) },
  { name: "setTaperWindow", file: "settings.json", field: "taperWindow", call: (s) => stageController.setTaperWindow({ preMin: s.taperWindow.preMin === 30 ? 20 : 30 }) },
  { name: "setTimezone", file: "settings.json", field: "timezone", call: () => stageController.setTimezone("Asia/Tokyo"), extra: () => appTimeZone() },
  { name: "setHourCycle", file: "settings.json", field: "hourCycle", call: (s) => stageController.setHourCycle(s.hourCycle === "12h" ? "24h" : "12h") },
  { name: "setBranding", file: "settings.json", field: "appName", call: () => stageController.setBranding({ name: "Renamed app" }) },
  { name: "setCaptionChannelColor", file: "settings.json", field: "captionChannelColors", call: () => stageController.setCaptionChannelColor("A", "#00ff00") },
  { name: "setFollowProdcomColors", file: "settings.json", field: "followProdcomColors", call: (s) => stageController.setFollowProdcomColors(flip(s.followProdcomColors)) },
  // views.json
  { name: "createView", file: "views.json", field: "views", call: () => stageController.createView("Never saved") },
  { name: "renameView", file: "views.json", field: "views", call: () => stageController.renameView(viewA, "Renamed") },
  { name: "setViewNdiSource", file: "views.json", field: "views", call: () => stageController.setViewNdiSource(viewA, "SOURCE (1)") },
  { name: "setViewSurface", file: "views.json", field: "views", call: () => stageController.setViewSurface(viewB, "console", { screensConfirmed: true }) },
  { name: "setViewKind", file: "views.json", field: "views", call: () => stageController.setViewKind(viewB, "slots") },
  { name: "setViewBoard", file: "views.json", field: "views", call: () => stageController.setViewBoard(viewA, null) },
  { name: "setViewLayout", file: "views.json", field: "views", call: (s) => stageController.setViewLayout(viewB, { ...s.views.find((v) => v.id === viewB)!.layout!, objects: [] }) },
  { name: "duplicateView", file: "views.json", field: "views", call: () => stageController.duplicateView(viewA) },
  { name: "reorderViews", file: "views.json", field: "views", call: () => stageController.reorderViews([viewB, viewA]) },
  { name: "deleteBoard", file: "views.json", field: "views", call: (s) => stageController.deleteBoard(s.views.find((v) => v.id === viewA)!.boardId!, null) },
  { name: "deleteView", file: "views.json", field: "views", call: () => stageController.deleteView(viewB) },
  { name: "setViewQsys", file: "views.json", field: "views", call: () => stageController.setViewQsys(viewQ, { kind: "volunteer", slug: "lobby", siblings: [], returnAfterMin: 5 }) },
  { name: "dismissQsysInactive", file: "views.json", field: "views", call: () => stageController.dismissQsysInactive(viewQ, KEPT) },
  // outputs, in settings.json
  { name: "addOutput", file: "settings.json", field: "outputs", call: () => stageController.addOutput({ name: "Never saved" }) },
  { name: "renameOutput", file: "settings.json", field: "outputs", call: () => stageController.renameOutput(outputA, "Renamed") },
  { name: "reorderOutputs", file: "settings.json", field: "outputs", call: () => stageController.reorderOutputs([outputB, outputA]) },
  { name: "removeOutput", file: "settings.json", field: "outputs", call: () => stageController.removeOutput(outputB) },
  // views.json saves, then unrouting the screen that showed the view fails.
  { name: "deleteView's unroute", file: "settings.json", field: "outputs", call: () => stageController.deleteView(viewC) },
];

describe("a setter whose save fails", () => {
  for (const row of rows) {
    it(`${row.name} leaves ${String(row.field)} as it was, in memory and in the store`, async (t) => {
      captureConsole(t, "log", "warn", "error");
      const state = stageController.getState();
      const was = structuredClone(state[row.field]);
      const extraWas = row.extra ? structuredClone(row.extra()) : undefined;
      const storedNow = async () =>
        row.file === "views.json" ? await viewsStore.load() : (await settingsStore.load())[row.field as keyof Awaited<ReturnType<typeof settingsStore.load>>];
      // The store, not the state: a field never saved is absent from the file and
      // a default in memory.
      const storedWas = structuredClone(await storedNow());
      await failWrites(t, row.file);
      await assert.rejects(row.call(state), "the save did not fail, so the row proves nothing");
      assert.deepEqual(stageController.getState()[row.field], was, `${row.name}: a failed save left the new value in memory, to be broadcast and served as saved`);
      if (row.extra) assert.deepEqual(row.extra(), extraWas, `${row.name}: a failed save left a change outside the state`);
      assert.deepEqual(await storedNow(), storedWas, `${row.name}: the store moved on a save that failed`);
    });
  }
});

describe("a failed save with a later write asked for while it was in flight", () => {
  it("leaves what the later write saved, and not the failed one under it", async (t) => {
    captureConsole(t, "log", "warn", "error");
    const real = viewsStore.save.bind(viewsStore);
    let failFirst!: (err: Error) => void;
    let saving!: () => void;
    const firstSaving = new Promise<void>((r) => { saving = r; });
    let calls = 0;
    t.mock.method(viewsStore, "save", (views: Parameters<typeof real>[0]) => {
      calls++;
      if (calls === 1) return new Promise<void>((_resolve, reject) => { failFirst = reject; saving(); });
      return real(views);
    });
    const renaming = stageController.renameView(viewA, "First, never saved");
    await firstSaving;
    // Asked for while the rename's save is out: it waits for it, so it is not built on a name the disk never got.
    const later = stageController.setViewNdiSource(viewA, "LATER");
    failFirst(new Error("ENOSPC: no space left on device"));
    await assert.rejects(renaming, /ENOSPC/);
    await later;
    const view = stageController.getState().views.find((v) => v.id === viewA)!;
    const saved = (await viewsStore.load()).find((v) => v.id === viewA)!;
    assert.equal(view.ndiSource, "LATER", "the earlier write's rollback undid a later write that landed");
    assert.notEqual(saved.name, "First, never saved", "the later write saved the failed write's change");
    assert.deepEqual(view, saved, "memory and the file disagree after a failed write was followed by one that landed");
  });
});

describe("a failed save a page already has", () => {
  it("is sent again, so a page that loaded mid-save does not keep it", async (t) => {
    captureConsole(t, "log", "warn", "error");
    ctl.broadcast = realBroadcast;
    t.after(() => {
      ctl.broadcast = () => {};
    });
    const frames: string[] = [];
    addBroadcastListener((channel, payload) => {
      if (channel === "stage:state-changed") frames.push(JSON.stringify(payload));
    });
    // Everything already sent, so the state after the rollback matches the last frame.
    ctl.broadcast();
    let failSave!: (err: Error) => void;
    let saving!: () => void;
    const inSave = new Promise<void>((r) => { saving = r; });
    t.mock.method(viewsStore, "save", () => new Promise<void>((_resolve, reject) => { failSave = reject; saving(); }));
    const renaming = stageController.renameView(viewA, "Loaded mid-save");
    await inSave;
    // A page loading now is served this snapshot, with the new name, and no frame.
    assert.ok(JSON.stringify(stageController.getState()).includes("Loaded mid-save"), "the in-flight name is not in a snapshot, so the test proves nothing");
    frames.length = 0;
    failSave(new Error("ENOSPC: no space left on device"));
    await assert.rejects(renaming, /ENOSPC/);
    assert.equal(frames.length, 1, "no frame took back the name a page that loaded mid-save was served");
    assert.ok(!frames[0]!.includes("Loaded mid-save"));
  });
});

// Saves of one field overlap whenever an operator clicks twice, and on a full
// disk every one of them fails. Each rollback put back what ITS write found, so
// the second failure restored the first value, which never reached the disk; and
// with the same value written twice, the first failure undid the second, which
// landed. A field goes back only when its own write is the latest one on it, and
// to what last landed.
describe("overlapping saves of one field", () => {
  it("both failing leaves what is on disk, not the first value", async (t) => {
    captureConsole(t, "log", "warn", "error");
    await stageController.setShowQr(false);
    await failWrites(t, "settings.json");
    const first = stageController.setShowQr(true);
    const second = stageController.setShowQr(false);
    await assert.rejects(first);
    await assert.rejects(second);
    assert.equal(stageController.getState().showQr, (await settingsStore.load()).showQr, "two failed saves left memory on a value the disk never had");
  });

  it("both failing on a view leaves the name on disk", async (t) => {
    captureConsole(t, "log", "warn", "error");
    await stageController.renameView(viewA, "On disk");
    await failWrites(t, "views.json");
    const first = stageController.renameView(viewA, "First, never saved");
    const second = stageController.renameView(viewA, "Second, never saved");
    await assert.rejects(first);
    await assert.rejects(second);
    const name = stageController.getState().views.find((v) => v.id === viewA)!.name;
    assert.equal(name, "On disk", "two failed renames left memory on the first, which the disk never had");
  });

  it("the same value twice, the first failing and the second landing, keeps it", async (t) => {
    captureConsole(t, "log", "warn", "error");
    await stageController.setShowQr(false);
    const real = settingsStore.patch.bind(settingsStore);
    let calls = 0;
    t.mock.method(settingsStore, "patch", (p: Parameters<typeof real>[0]) => {
      calls++;
      return calls === 1 ? Promise.reject(new Error("ENOSPC: no space left on device")) : real(p);
    });
    const first = stageController.setShowQr(true);
    const second = stageController.setShowQr(true);
    await assert.rejects(first);
    await second;
    assert.equal(stageController.getState().showQr, true, "the first save's failure undid the second, which landed");
    assert.equal((await settingsStore.load()).showQr, true);
  });

  it("the first landing and the second failing leaves the first: it is what the disk holds", async (t) => {
    // On a setting: view writes take turns, so two of them never overlap like this.
    captureConsole(t, "log", "warn", "error");
    await stageController.setShowQr(false);
    const real = settingsStore.patch.bind(settingsStore);
    let landFirst!: () => void;
    let failSecond!: (err: Error) => void;
    let calls = 0;
    t.mock.method(settingsStore, "patch", (p: Parameters<typeof real>[0]) => {
      calls++;
      if (calls === 1) return new Promise<void>((resolve, reject) => { landFirst = () => { real(p).then(() => resolve(), reject); }; });
      return new Promise<void>((_resolve, reject) => { failSecond = reject; });
    });
    const first = stageController.setShowQr(true);
    const second = stageController.setShowQr(false);
    landFirst();
    await first;
    failSecond(new Error("ENOSPC: no space left on device"));
    await assert.rejects(second);
    assert.equal(stageController.getState().showQr, true, "the failed second save went back past the first, which landed");
    assert.equal((await settingsStore.load()).showQr, true);
  });
});

// A field set outside commitState while a save of it is in flight belongs to
// whatever set it: a failing save must not put its own idea of the field back
// over it. Views stand in for any field here: their writers and reloadViews all
// take viewWrites turns, so in the app nothing sets views this way.
describe("a failed save of a field set meanwhile from elsewhere", () => {
  it("leaves what was set", async (t) => {
    captureConsole(t, "log", "warn", "error");
    let failSave!: (err: Error) => void;
    let saving!: () => void;
    const inSave = new Promise<void>((r) => { saving = r; });
    t.mock.method(viewsStore, "save", () => new Promise<void>((_resolve, reject) => { failSave = reject; saving(); }));
    const renaming = stageController.renameView(viewA, "Never saved");
    await inSave;
    const st = stageController as unknown as { state: State };
    const reloaded = st.state.views.map((v) => (v.id === viewA ? { ...v, name: "Reloaded from disk" } : v));
    st.state = { ...st.state, views: reloaded };
    failSave(new Error("ENOSPC: no space left on device"));
    await assert.rejects(renaming);
    assert.equal(stageController.getState().views, reloaded, "a failed save put its idea of the views back over a reload");
  });
});

// The update window is derived from the schedule and a service window, and is
// also set on its own when the windows change, which can happen mid-save while
// the state holds the unsaved schedule.
describe("a failed schedule save", () => {
  it("leaves no warning about the schedule that was never saved", async (t) => {
    captureConsole(t, "log", "warn", "error");
    const { serviceWindow } = await import("./service-window.js");
    const now = Date.now();
    const day = 24 * 60 * 60_000;
    serviceWindow.setWindows([0, 3, 6].map((d) => ({ open: now - 60_000 + d * day, close: now + (d + 3) * day })));
    t.after(() => serviceWindow.setWindows([]));
    await stageController.setAutoUpdate({ mode: "manual" });
    assert.equal(stageController.getState().autoUpdateWindow ?? null, null);
    let failSave!: (err: Error) => void;
    t.mock.method(settingsStore, "patch", () => new Promise((_resolve, reject) => { failSave = reject; }));
    const scheduling = stageController.setAutoUpdate({ mode: "auto-install" });
    // The windows change while the save is in flight.
    (stageController as unknown as { noteAutoUpdateWindow: () => void }).noteAutoUpdateWindow();
    assert.ok(stageController.getState().autoUpdateWindow, "no window was computed for the unsaved schedule, so the test proves nothing");
    failSave(new Error("ENOSPC: no space left on device"));
    await assert.rejects(scheduling);
    assert.equal(stageController.getState().autoUpdate.mode, "manual");
    assert.equal(stageController.getState().autoUpdateWindow ?? null, null, "the Updates card warns about a schedule that was never saved");
  });
});

// The Updates card's warning looks a week ahead from the controller's own clock.
// Across a fall-back change the weekly hour is 169 hours away, and in the hour
// after this week's a 168-hour lookahead missed next week's (auto-apply-week.test.ts
// holds the rule; this holds the controller to it).
describe("the update-window warning across a clock change", () => {
  it("still names next week's hour in the hour after this week's", async (t) => {
    captureConsole(t, "log", "warn", "error");
    const { serviceWindow } = await import("./service-window.js");
    const NEXT_SUNDAY = Date.parse("2026-11-01T09:00:00Z"); // 03:00 CST, 169 h after 03:00 CDT on 25 Oct
    // Through the controller, as the setting is: a save re-applies the saved zone,
    // so a zone set beside it would fall back to the host's (UTC in CI).
    await stageController.setTimezone("America/Chicago");
    t.after(() => stageController.setTimezone(null));
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-25T08:30:00Z") }); // 03:30 CDT
    serviceWindow.setWindows([{ open: NEXT_SUNDAY - 60 * 60_000, close: NEXT_SUNDAY + 60 * 60_000 }]);
    t.after(() => serviceWindow.setWindows([]));
    await stageController.setAutoUpdate({ mode: "auto-full", dayOfWeek: 0, hour: 3 });
    t.after(() => stageController.setAutoUpdate({ mode: "manual" }));
    assert.equal(stageController.getState().autoUpdateWindow?.at, NEXT_SUNDAY, "the warning missed next week's hour");
  });
});
