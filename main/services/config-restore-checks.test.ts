// A config restore is checked like a save, and refused whole if any file fails.
//
// POST /api/config/import writes each store's file whole, and any device on the
// LAN can post one. Before every store declared a restore check, a crafted
// backup could put there what the settings routes refuse — a video feed whose
// address is `file:/etc/passwd`. These run the real apply() against a real data
// directory: a refused restore must leave every file as it was, and a backup
// this app made must come back unchanged.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { beforeEach, describe, test } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { bootServer } from "./fixtures/boot-server.js";

const TMP = tempDataDir("stage-restore-checks-", { home: true });

const { configSnapshot, configFiles, RestoreRefusedError } = await import("./config-snapshot.js");
// A restore that lands holds its lock until the process exits; each test starts with none.
beforeEach(() => configSnapshot.resetRestoreLockForTests());

const { DEFAULT_VIDEO_PORTS } = await import("../types/video.js");
const { secretsStore } = await import("./secrets.js");
const { wirelessSecretSlot } = await import("./wireless-credentials.js");
const { livePoller } = await import("./live-poller.js");

const LAYOUT = { objects: [], canvas: { width: 1920, height: 1080 } };

/** One value per config store that its settings routes would save, as the file holds it. */
const GOOD: Record<string, unknown> = {
  "automation-rules.json": [
    {
      id: "r1",
      name: "Lights off",
      enabled: false,
      trigger: { id: "call.by-name", params: { name: "lights_off" } },
      conditions: [],
      action: { id: "rosstalk.command", params: {} },
      cooldownSec: 0,
      oncePerService: false,
    },
  ],
  "automation-settings.json": { simulate: true, disarmed: false },
  "baptism-triggers.json": { "plan-1": { testimonyItemId: "item-1", baptismItemId: null } },
  "bar-config.json": { items: ["clock"], mobileItems: [], schema: 1 },
  "history-milestones.json": [{ id: "m1", date: "2026-01-04", label: "Launch", serviceTypeId: null }],
  "host-names.json": { accepted: [{ name: "stage.example.org", source: "added", at: "2026-10-01T00:00:00.000Z" }], dismissed: [] },
  "kiosk-devices.json": [{ id: "dev-1", token: "", outputId: "1", label: "Pi", macs: [] }],
  "layout-groups.json": [{ id: "g1", name: "Header", object: { id: "o1", type: "text" } }],
  "layout-templates.json": [{ id: "t1", name: "Blank", layout: LAYOUT }],
  "messaging.json": { version: 2, groups: [{ id: "g-0a1b2c3d", name: "Band" }], quickMessages: ["Go"], quickReplies: ["OK"] },
  "notes.json": { "obj-1": { text: "Bring the spare pack" } },
  "osc-targets.json": [{ id: "o1", name: "Board", enabled: false, config: { host: "192.0.2.5", port: 8000 } }],
  "patch.json": {
    sheets: [
      { id: "analog", name: "Analog", kind: "analog", devices: [], endpoints: [], variants: [], assignments: { byServiceType: {}, byPlan: {} } },
    ],
    updatedAt: "",
  },
  "presets.json": [{ id: "p1", name: "Sunday", slots: [] }],
  "rosstalk-settings.json": { simulate: true },
  "rosstalk-targets.json": [{ id: "rt1", name: "Carbonite", enabled: false, config: { port: 7788, family: "carbonite" } }],
  "saved-colors.json": ["#ff0000"],
  "scores-favourites.json": { favourites: [{ league: "nfl", teamId: "16" }] },
  "servicecue-config.json": { serviceTypeIds: ["123"] },
  "servicecue-layouts.json": [{ id: "l1", name: "Default", order: 0, columnRoles: ["role-audio"] }],
  "servicecue-publish.json": { enabled: false, url: "https://cue.example.org" },
  "servicecue-roles.json": [{ id: "role-audio", name: "Audio", members: ["Audio"] }],
  "settings.json": {
    // The id of the server the backup was made on: its screen bindings are to it.
    serverId: "5e0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
    appName: "Stage Utility",
    accentColor: "#2e6691",
    planMode: "auto",
    planSwitcherMode: "within-type",
    serviceTypeId: null,
    allowedServiceTypeIds: [],
    showQr: true,
    timezone: "America/Chicago",
    hourCycle: "12h",
    autoUpdate: { mode: "manual", dayOfWeek: null, hour: 3 },
    outputs: [{ id: "1", name: "Main", slug: "main", viewId: "v1", textSize: 100, rotation: 0 }],
    displays: [{ id: "display-1", name: "Display 1" }],
    integrationConfigs: { propresenter: { host: "192.0.2.30", port: 1025 } },
    integrationEnabled: { propresenter: false },
    iconColors: { "tools/clock": "#ff8800" },
    captionChannelColors: { Pastor: "#ffcc00" },
    wirelessMeterRateMs: 250,
  },
  "sidebar-config.json": {
    sections: [
      { id: "top", label: "", kind: "top", members: ["home", "patch"] },
      { id: "consoles", label: "Consoles", kind: "consoles", members: ["console:view-1"] },
      { id: "content", label: "Show", kind: "pages", members: ["servicecue"] },
    ],
    hidden: ["baptisms"],
  },
  "slots.json": { version: 3, defaults: { v1: { "123": [{ id: "s1" }] } }, overrides: {} },
  "stageplot-drafts.json": {
    drafts: [
      {
        plotId: "p-1",
        baseVersion: 0,
        items: [{ id: "i-1", type: "box", x: 10, y: 10, w: 100, h: 50, rotation: 0, label: "Riser", color: null, notes: "", inputs: [] }],
        savedAt: "2026-11-14T14:32:00.000Z",
      },
    ],
  },
  "stageplots.json": {
    venues: [{ id: "v-1", name: "Main room", slug: "main-room", oldSlugs: ["main-hall"], kind: "home", notes: "", plotIds: ["p-1", "p-2"], defaultPlotId: "p-1" }],
    backgrounds: [],
    plots: [
      { id: "p-1", venueId: "v-1", name: "Standard", backgroundId: null, bgFade: 0.4, items: [], version: 0 },
      { id: "p-2", venueId: "v-1", name: "Baptism", backgroundId: null, bgFade: 0.4, items: [], version: 0 },
    ],
    overrides: [{ planId: "101", venueId: "v-1", plotId: "p-2", planDate: "2026-11-16T15:00:00.000Z" }],
    pendingRemovals: [],
  },
  "trends-prefs.json": { soundMetric: "LAeq 2" },
  "video-feeds.json": {
    feeds: [{ id: "cam-1", name: "Camera 1", source: { kind: "pull", url: "rtsp://192.0.2.10/stream", username: "" } }],
    ports: DEFAULT_VIDEO_PORTS,
  },
  "views.json": [{ id: "v1", name: "Main", kind: "custom", createdAt: "", surface: "display", layout: LAYOUT }],
  "wireless-connections.json": [{ id: "w1", name: "Rack", providerId: "none", enabled: false, config: { host: "192.0.2.20" } }],
};

/** For each store, one value its settings routes refuse, and a word the refusal must name. */
const BAD: Record<string, { value: unknown; says: string }> = {
  "automation-rules.json": {
    value: [{ ...(GOOD["automation-rules.json"] as object[])[0], trigger: { id: "call.by-name", params: { name: "Lights Off!" } } }],
    says: "not a usable command name",
  },
  "automation-settings.json": { value: { simulate: "no" }, says: "simulate" },
  "baptism-triggers.json": { value: { "plan-1": "item-1" }, says: "plan-1" },
  // Only a file that is not an object: an item that is not text is dropped (config-restore-clean.test.ts).
  "bar-config.json": { value: ["clock"], says: "must be an object" },
  // Only a file that is not a list: a row that cannot be drawn is kept for the reader to skip (config-restore-clean.test.ts).
  "history-milestones.json": { value: { m1: { date: "2026-01-04", label: "Launch" } }, says: "must be a list" },
  "host-names.json": { value: { accepted: [{ name: "192.0.2.1", source: "added" }], dismissed: [] }, says: "192.0.2.1" },
  "kiosk-devices.json": { value: [{ id: "", token: "", outputId: "1", macs: [] }], says: "device id" },
  // Only a file that is not a list: a bad entry is left out (config-restore-clean.test.ts).
  "layout-groups.json": { value: { g1: { name: "Header" } }, says: "must be a list" },
  "layout-templates.json": { value: { t1: { name: "Blank" } }, says: "must be a list" },
  // Only a file that is not an object: an entry that breaks a rule is left out when read (config-restore-clean.test.ts).
  "messaging.json": { value: ["Go"], says: "must be an object" },
  // Only a file that is not an object: a bad entry or field is cleaned (config-restore-clean.test.ts).
  "notes.json": { value: [{ text: "x" }], says: "must be an object" },
  "osc-targets.json": { value: [{ id: "o1", name: "Board", enabled: "yes", config: {} }], says: "enabled" },
  "patch.json": { value: { sheets: [42] }, says: "sheet" },
  // Only a file that is not a list refuses: a bad entry or field is cleaned
  // (config-restore-clean.test.ts).
  "presets.json": { value: { p1: { name: "Sunday" } }, says: "must be a list" },
  "rosstalk-settings.json": { value: { simulate: 1 }, says: "simulate" },
  "rosstalk-targets.json": { value: [{ id: "rt1", name: 5, enabled: false, config: {} }], says: "name" },
  "saved-colors.json": { value: { colors: ["#ff0000"] }, says: "must be a list" },
  "scores-favourites.json": { value: { favourites: "nfl" }, says: "favourites" },
  "servicecue-config.json": { value: ["123"], says: "object" },
  // Only a file that is not a list: a bad field in one layout restores around it.
  "servicecue-layouts.json": { value: { layouts: [] }, says: "list" },
  // Only a file that is not an object: a bad field restores as publishing off (config-restore-clean.test.ts).
  "servicecue-publish.json": { value: ["https://cue.example.org"], says: "must be an object" },
  "servicecue-roles.json": { value: { roles: [] }, says: "list" },
  "settings.json": { value: { ...(GOOD["settings.json"] as object), accentColor: "red" }, says: "accentColor" },
  "sidebar-config.json": {
    value: { sections: [{ id: "consoles", label: "Consoles", kind: "consoles", members: ["patch"] }], hidden: [] },
    says: "consoles only",
  },
  // Only a key that reaches the prototype chain refuses it: every other shape a
  // reader skips is kept (slot-restore.test.ts).
  "slots.json": { value: { version: 3, defaults: { constructor: { "123": [] } }, overrides: {} }, says: "not allowed" },
  "stageplot-drafts.json": {
    value: { drafts: [{ plotId: "p-1", baseVersion: 0, items: [{ id: "i-1", type: "box" }], savedAt: "2026-11-14T14:32:00.000Z" }] },
    says: "item",
  },
  "stageplots.json": {
    value: { venues: [], backgrounds: [], plots: [{ id: "p-1", venueId: "v-gone", name: "Standard", backgroundId: null, bgFade: 0, items: [], version: 0 }] },
    says: "venue",
  },
  "trends-prefs.json": { value: { soundMetric: "LAeq 2\nforged" }, says: "soundMetric" },
  "video-feeds.json": {
    value: { feeds: [{ id: "cam-1", name: "Camera 1", source: { kind: "pull", url: "file:/etc/passwd", username: "" } }] },
    says: "protocol",
  },
  "views.json": { value: { v1: { name: "Main" } }, says: "must be a list" },
  "wireless-connections.json": { value: [{ id: "w1", name: "Rack", providerId: "none", enabled: "yes", config: {} }], says: "enabled" },
};

function bundleOf(files: Record<string, unknown>) {
  return { kind: "stage-utility-config", version: 1, appVersion: "test", createdAt: "2026-10-24T00:00:00.000Z", files };
}

async function writeAll(files: Record<string, unknown>): Promise<void> {
  for (const [name, value] of Object.entries(files)) {
    await fs.writeFile(path.join(TMP, name), JSON.stringify(value, null, 2), "utf8");
  }
}

async function readOnDisk(name: string): Promise<unknown> {
  return JSON.parse(await fs.readFile(path.join(TMP, name), "utf8"));
}

/** Every file in the data dir, as bytes: to show a refused restore changed nothing. */
async function snapshotDir(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const name of await fs.readdir(TMP)) {
    const full = path.join(TMP, name);
    if ((await fs.stat(full)).isFile()) out.set(name, await fs.readFile(full, "utf8"));
  }
  return out;
}

describe("config restore checks", () => {
  beforeEach(async () => {
    for (const name of await fs.readdir(TMP)) {
      if (name !== "home") await fs.rm(path.join(TMP, name), { recursive: true, force: true });
    }
    await writeAll(GOOD);
  });

  test("the fixtures cover every config store, good and bad", () => {
    // A new config store fails here until it has a value of each kind, which
    // is what makes the two tests below cover it.
    assert.deepEqual(Object.keys(GOOD).sort(), configFiles().slice().sort());
    assert.deepEqual(Object.keys(BAD).sort(), configFiles().slice().sort());
  });

  test("refuses a video feed whose address is file:/etc/passwd, and writes nothing", async () => {
    const before = await snapshotDir();
    const err = await configSnapshot
      .apply(bundleOf({ ...GOOD, "video-feeds.json": BAD["video-feeds.json"].value }))
      .then(() => null, (e: unknown) => e);
    assert.ok(err instanceof RestoreRefusedError, `expected a refusal, got ${String(err)}`);
    assert.match(err.message, /video-feeds\.json: video feed "cam-1": Pull source protocol must be/);
    assert.deepEqual(await snapshotDir(), before, "a refused restore changed a file");
  });

  test("a backup of a server holding entries its stores keep aside restores onto a fresh one, with them, and it starts", { timeout: 300_000 }, async (t) => {
    // Each store's kept entry, and the list it is kept in. Sorted by file, one per line.
    const KEPT: [string, string | null, unknown][] = [
      ["automation-rules.json", null, null],
      ["host-names.json", "accepted", { source: "added", at: "2026-10-01T00:00:00.000Z" }],
      ["osc-targets.json", null, { id: "o-kept", name: "No config", enabled: true }],
      ["rosstalk-targets.json", null, { id: "rt-kept", name: "No config", enabled: false }],
      ["saved-colors.json", null, 42],
      ["scores-favourites.json", "favourites", { teamId: "9", league: "a-newer-league" }],
      ["settings.json", "outputs", { name: "No id", viewId: null }],
      ["video-feeds.json", "feeds", { id: "no-source", name: "No source" }],
      ["wireless-connections.json", null, { id: "w-kept", name: "No config", providerId: "none", enabled: false }],
    ];
    const listOf = (contents: unknown, field: string | null) => (field ? (contents as Record<string, unknown[]>)[field] : contents) as unknown[];
    const box = structuredClone(GOOD);
    for (const [file, field, entry] of KEPT) listOf(box[file], field).push(entry);
    await writeAll(box);
    const lines = captureConsole(t, "warn");
    const bundle = await configSnapshot.build("box A");
    const said = lines.filter((l) => l.startsWith("[config-snapshot] this backup carries entries nothing reads"));
    assert.equal(said.length, 1, lines.join("\n"));
    for (const [file] of KEPT) assert.ok(said[0]!.includes(file), `the backup's line does not name ${file}: ${said[0]}`);

    // A fresh box: nothing on disk but what the restore writes.
    for (const name of await fs.readdir(TMP)) if (name !== "home") await fs.rm(path.join(TMP, name), { recursive: true, force: true });
    const report = { replacesOriginal: true, leftOut: [] as string[], kept: [] as string[] };
    await configSnapshot.apply(bundle, report);
    // The two that keep credentials out of their file leave it out (it may hold one).
    const leftOut = ["video-feeds.json", "wireless-connections.json"];
    for (const [file, field, entry] of KEPT) {
      const list = listOf(await readOnDisk(file), field);
      if (leftOut.includes(file)) {
        assert.ok(!list.some((e) => JSON.stringify(e) === JSON.stringify(entry)), `${file}: an entry it cannot read was restored`);
        assert.ok(list.length >= 1, `${file}: the good entry is gone`);
        assert.ok(report.leftOut.some((l) => l.startsWith(file) && l.includes("not restored")), `${file}: the reply did not say so: ${JSON.stringify(report.leftOut)}`);
        continue;
      }
      assert.deepEqual(list.at(-1), entry, `${file}: the kept entry is not on disk as it was`);
      assert.ok(list.length >= 2, `${file}: the good entry is gone`);
      assert.ok(report.kept.some((l) => l.startsWith(file) && l.includes("kept as it is")), `${file}: the reply did not say so: ${JSON.stringify(report.kept)}`);
    }
    assert.equal(report.leftOut.length, leftOut.length, JSON.stringify(report.leftOut));
    const booted = await bootServer(TMP, 120_000);
    assert.equal(booted.ended, "listening", `the restored server did not start:\n${booted.output.slice(-3000)}`);
  });

  test("a kept wireless connection or video feed in a backup is left out, whatever credential it holds, and the rest restores", async () => {
    // Fake credentials, in fields this build does not know to be secrets.
    const FAKE = "FAKE-CREDENTIAL-not-real-5d0c";
    const wireless = [
      (GOOD["wireless-connections.json"] as unknown[])[0],
      { name: "Token base", providerId: "sennheiser-spectera", enabled: false, token: FAKE, config: { host: "192.0.2.21", auth: { password: FAKE }, psk: FAKE } },
    ];
    const feeds = {
      ...(GOOD["video-feeds.json"] as Record<string, unknown>),
      feeds: [
        ...((GOOD["video-feeds.json"] as { feeds: unknown[] }).feeds),
        { name: "Address with a password", secret: FAKE, source: { kind: "pull", url: `rtsp://admin:${FAKE}@192.0.2.22/stream`, password: FAKE } },
      ],
    };
    const report = { replacesOriginal: false, leftOut: [] as string[], kept: [] as string[] };
    await configSnapshot.apply(bundleOf({ ...GOOD, "wireless-connections.json": wireless, "video-feeds.json": feeds }), report);
    for (const file of ["wireless-connections.json", "video-feeds.json"]) {
      assert.ok(!(await fs.readFile(path.join(TMP, file), "utf8")).includes(FAKE), `${file} holds a credential from the backup`);
    }
    assert.deepEqual(await readOnDisk("wireless-connections.json"), [wireless[0]], "the valid connection was not restored");
    assert.deepEqual(((await readOnDisk("video-feeds.json")) as { feeds: { id: string }[] }).feeds.map((f) => f.id), ["cam-1"]);
    assert.ok(report.leftOut.some((l) => l.startsWith("wireless-connections.json") && l.includes('"Token base"')), JSON.stringify(report.leftOut));
    assert.ok(report.leftOut.some((l) => l.startsWith("video-feeds.json's feeds") && l.includes('"Address with a password"')), JSON.stringify(report.leftOut));
    assert.ok(!JSON.stringify(report).includes(FAKE), "the reply shows a credential");
  });

  test("restores a wireless connection whose remembered certificate cannot be read, as it is", async () => {
    // Unreadable means nothing is sent until the operator trusts one, so it is
    // safe to restore, and a backup of a box holding one must not be refused.
    const pin = { certPem: "not a certificate", trustedAt: "2026-09-14T10:00:00.000Z" };
    const unreadable = [{ id: "w1", name: "Rack", providerId: "sennheiser-spectera", enabled: false, config: {}, tlsPin: pin }];
    await configSnapshot.apply(bundleOf({ "wireless-connections.json": unreadable }));
    assert.deepEqual(((await readOnDisk("wireless-connections.json")) as { tlsPin?: unknown }[])[0]?.tlsPin, pin);
  });

  test("restores a remembered certificate that has lost its shape, as it is: unreadable, so nothing is sent", async () => {
    // Load already treats any of these as unreadable and persist writes them back,
    // so every backup of that box carries one: refusing it refused the whole bundle.
    for (const pin of [{ certPem: 42 }, { certPem: "x" }, null, "garbage"]) {
      // Each stands for a restore after a restart: the landed one holds the lock until the process exits.
      configSnapshot.resetRestoreLockForTests();
      const wrong = [{ id: "w1", name: "Rack", providerId: "sennheiser-spectera", enabled: false, config: {}, tlsPin: pin }];
      const out = await configSnapshot.apply(bundleOf({ "wireless-connections.json": wrong })).then(() => "applied", (e: unknown) => `refused: ${String(e)}`);
      assert.equal(out, "applied", `a pin of ${JSON.stringify(pin)} made the backup unrestorable`);
      assert.deepEqual(((await readOnDisk("wireless-connections.json")) as { tlsPin?: unknown }[])[0]?.tlsPin, pin);
    }
  });

  test("restores a backup whose ServiceCue files each hold one bad field, around the field, and says so", async () => {
    // One bad field never refuses a whole backup: every other file, and every other part of
    // these three, restores, and each bad field is named on a [config-snapshot] line.
    const layouts = [
      { id: "l1", name: "Default", order: 0, columnRoles: ["role-audio"] },
      { id: "l2", name: "Odd", order: 1, slug: "Not A Slug", autoNamed: "yes", columnRoles: "oops" },
    ];
    const files = {
      ...GOOD,
      "servicecue-config.json": { serviceTypeIds: ["123", { a: 1 }] },
      "servicecue-layouts.json": layouts,
      "servicecue-roles.json": [{ id: "role-audio", name: "Audio", members: ["Audio", { x: 1 }] }, { name: "No id" }],
    };
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (line: unknown) => void warned.push(String(line));
    try {
      await configSnapshot.apply(bundleOf(files));
    } finally {
      console.warn = warn;
    }
    assert.deepEqual(await readOnDisk("servicecue-config.json"), { serviceTypeIds: ["123"] });
    assert.deepEqual(await readOnDisk("servicecue-layouts.json"), [layouts[0], { id: "l2", name: "Odd", order: 1, columnRoles: "oops" }]);
    assert.deepEqual(await readOnDisk("servicecue-roles.json"), [{ id: "role-audio", name: "Audio", members: ["Audio"] }]);
    assert.deepEqual(await readOnDisk("presets.json"), GOOD["presets.json"], "a file beside them did not restore");
    // A field's line shows what it held; an entry's names it, never shows it.
    const said = warned.filter((l) => l.startsWith("[config-snapshot] restore: servicecue-")).map((l) => l.replace(/ (was|\(content not shown\)).*/, ""));
    assert.deepEqual(said.sort(), [
      "[config-snapshot] restore: servicecue-config.json serviceTypeIds",
      '[config-snapshot] restore: servicecue-layouts.json entry 2 (id "l2", "Odd")',
      "[config-snapshot] restore: servicecue-layouts.json layout 2's autoNamed",
      "[config-snapshot] restore: servicecue-layouts.json layout 2's slug",
      '[config-snapshot] restore: servicecue-roles.json entry 2 ("No id")',
      "[config-snapshot] restore: servicecue-roles.json role 1's members",
    ]);
  });

  for (const [name, bad] of Object.entries(BAD)) {
    test(`refuses a bad ${name}`, async () => {
      const err = await configSnapshot.apply(bundleOf({ [name]: bad.value })).then(() => null, (e: unknown) => e);
      assert.ok(err instanceof RestoreRefusedError, `${name}: expected a refusal, got ${String(err)}`);
      assert.equal(err.failures.length, 1);
      assert.ok(err.failures[0].startsWith(`${name}: `), err.failures[0]);
      assert.ok(err.failures[0].includes(bad.says), `${name}: the reason should name "${bad.says}": ${err.failures[0]}`);
      assert.deepEqual(await readOnDisk(name), GOOD[name], `${name} was changed by a refused restore`);
    });
  }

  test("one bad file among good ones writes none of them", async () => {
    const changed = Object.fromEntries(
      Object.entries(GOOD).map(([name, v]) => [name, name === "presets.json" ? [{ id: "p2", name: "Changed", slots: [] }] : v]),
    );
    const before = await snapshotDir();
    await assert.rejects(() => configSnapshot.apply(bundleOf({ ...changed, "views.json": BAD["views.json"].value })), RestoreRefusedError);
    assert.deepEqual(await snapshotDir(), before);
  });

  test("a backup this app made restores unchanged", async () => {
    const bundle = await configSnapshot.build();
    assert.deepEqual(Object.keys(bundle.files).sort(), configFiles().slice().sort(), "build() should carry every fixture");
    // Restored onto an empty box, so what lands is the bundle's alone: the box
    // that replaces the one the backup came from, so its id and bindings come too.
    for (const name of configFiles()) await fs.rm(path.join(TMP, name), { force: true });
    const applied = await configSnapshot.apply(JSON.parse(JSON.stringify(bundle)), { replacesOriginal: true });
    assert.deepEqual(applied.slice().sort(), configFiles().slice().sort());
    for (const name of configFiles()) {
      const onDisk = (await readOnDisk(name)) as Record<string, unknown>;
      // The one deliberate difference: a restore records the id floors of what it brought.
      if (name === "settings.json") delete onDisk.idFloors;
      assert.deepEqual(onDisk, GOOD[name], `${name} did not come back as it was`);
    }
  });

  test("a restore cannot write the secrets file or the key, nor a credential into a config file", async () => {
    await fs.writeFile(path.join(TMP, "secrets.bin"), "sealed", "utf8");
    // No bindings on this box, so the restore has none to release (see
    // config-snapshot-server-id.test.ts) and writes only what this test is about.
    await fs.rm(path.join(TMP, "kiosk-devices.json"), { force: true });
    const applied = await configSnapshot.apply(
      bundleOf({
        "secrets.bin": { forged: true },
        "encryption.key": "0000",
        "wireless-connections.json": [
          { id: "w1", name: "Rack", providerId: "none", enabled: false, config: { host: "192.0.2.20", password: "planted" } },
        ],
        "settings.json": { integrationConfigs: { "planning-center": { appId: "x", secret: "planted" } } },
      }),
    );
    assert.deepEqual(applied.slice().sort(), ["settings.json", "wireless-connections.json"]);
    assert.equal(await fs.readFile(path.join(TMP, "secrets.bin"), "utf8"), "sealed");
    await assert.rejects(() => fs.stat(path.join(TMP, "encryption.key")), { code: "ENOENT" });
    const wireless = (await readOnDisk("wireless-connections.json")) as { config: Record<string, unknown> }[];
    assert.equal(wireless[0].config.password, undefined, "a credential reached wireless-connections.json");
    const settings = (await readOnDisk("settings.json")) as { integrationConfigs: Record<string, Record<string, unknown>> };
    assert.equal(settings.integrationConfigs["planning-center"].secret, undefined, "a credential reached settings.json");
    assert.equal(settings.integrationConfigs["planning-center"].appId, "x");
  });

  test("refuses a backup listing more files than a restore takes", async () => {
    const files = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`extra-${i}.json`, {}]));
    await assert.rejects(() => configSnapshot.apply(bundleOf(files)), /lists 501 files; a restore takes at most 500/);
  });

  test("restores a newer build's backup, ignoring the stores this build does not keep", async () => {
    // More unknown stores than this build has old names for: a cap tied to
    // this build's store count refused the whole restore.
    const newer = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`newer-store-${i}.json`, {}]));
    const presets = [{ id: "p2", name: "From the newer build", slots: [] }];
    const applied = await configSnapshot.apply(bundleOf({ ...GOOD, "presets.json": presets, ...newer }));
    assert.deepEqual(applied.slice().sort(), configFiles().slice().sort());
    assert.deepEqual(await readOnDisk("presets.json"), presets);
    await assert.rejects(() => fs.stat(path.join(TMP, "newer-store-0.json")), { code: "ENOENT" });
  });

  test("a backup from a build that kept photo themes restores, ignoring the file and the image folder, and leaves an operator's own copy on disk", async () => {
    // Photo themes were held out of a release after backups carried them. Neither the file nor the
    // folder is this build's to restore, and neither is this build's to delete.
    const mine = { version: 1, themes: [{ id: "th-0123456789ab", name: "Mine" }], plans: [] };
    await fs.writeFile(path.join(TMP, "photo-themes.json"), JSON.stringify(mine), "utf8");
    await fs.mkdir(path.join(TMP, "photo-theme-images"), { recursive: true });
    await fs.writeFile(path.join(TMP, "photo-theme-images", "0123456789abcdef.webp"), "kept", "utf8");
    const bundle = {
      ...bundleOf({ ...GOOD, "photo-themes.json": { version: 1, themes: [], plans: [] } }),
      images: { "photo-theme-images/fedcba9876543210.webp": Buffer.from("theirs").toString("base64") },
    };
    const applied = await configSnapshot.apply(bundle);
    assert.deepEqual(applied.slice().sort(), configFiles().slice().sort());
    assert.deepEqual(await readOnDisk("photo-themes.json"), mine, "the operator's theme file was rewritten");
    assert.equal(await fs.readFile(path.join(TMP, "photo-theme-images", "0123456789abcdef.webp"), "utf8"), "kept");
    await assert.rejects(() => fs.stat(path.join(TMP, "photo-theme-images", "fedcba9876543210.webp")), { code: "ENOENT" });
  });

  test("the start-up check names a file on disk a save would refuse, and leaves it", async () => {
    await writeAll({ "video-feeds.json": BAD["video-feeds.json"].value });
    const failures = await configSnapshot.checkOnDisk();
    assert.equal(failures.length, 1);
    assert.match(failures[0], /^video-feeds\.json: /);
    assert.deepEqual(await readOnDisk("video-feeds.json"), BAD["video-feeds.json"].value);
  });

  test("refuses a legacy displays list that is not one, which would stop the server starting", async () => {
    const before = await snapshotDir();
    await assert.rejects(
      () => configSnapshot.apply(bundleOf({ "settings.json": { outputs: [], displays: "junk" }, "views.json": [] })),
      /settings\.json: displays must be a list/,
    );
    assert.deepEqual(await snapshotDir(), before);
  });

  test("restores a public URL that is not a web address as none", async () => {
    const settings = { ...(GOOD["settings.json"] as object), publicUrl: "http://stage box" };
    await configSnapshot.apply(bundleOf({ "settings.json": settings }));
    assert.equal((await readOnDisk("settings.json") as { publicUrl: unknown }).publicUrl, null);
  });

  test("refuses duplicate rule ids", async () => {
    const rule = (GOOD["automation-rules.json"] as object[])[0];
    await assert.rejects(
      () => configSnapshot.apply(bundleOf({ "automation-rules.json": [rule, { ...rule, trigger: { id: "call.by-name", params: { name: "other" } } }] })),
      /lists the id "r1" more than once/,
    );
  });

  test("refuses a called cue with no params, naming it, and keeps a non-cue rule without them", async () => {
    const rule = (GOOD["automation-rules.json"] as Record<string, unknown>[])[0];
    // Two cues, so the other one's name check reads this one's aliases: that
    // read once threw "Cannot read properties of undefined (reading 'aliases')".
    const other = { ...rule, id: "r2", name: "Other", trigger: { id: "call.by-name", params: { name: "other" } } };
    const bare = { ...rule, name: "Bare cue", trigger: { id: "call.by-name" } };
    await assert.rejects(
      () => configSnapshot.apply(bundleOf({ "automation-rules.json": [other, bare] })),
      (err: Error) => {
        assert.ok(err instanceof RestoreRefusedError, String(err));
        assert.deepEqual(err.failures, ['automation-rules.json: rule "Bare cue" is a called command with no trigger params']);
        return true;
      },
    );
    await assert.rejects(
      () => configSnapshot.apply(bundleOf({ "automation-rules.json": [{ ...other, action: { id: "rosstalk.command", params: "x" } }] })),
      /rule "Other"'s action params must be an object/,
    );
    const noParams = { ...rule, id: "r3", trigger: { id: "osc.value" }, action: { id: "rosstalk.command" } };
    await configSnapshot.apply(bundleOf({ "automation-rules.json": [noParams] }));
    assert.deepEqual(await readOnDisk("automation-rules.json"), [noParams]);
  });

  test("refuses a condition that is not a step, naming it, and keeps one with no params", async () => {
    const rule = (GOOD["automation-rules.json"] as Record<string, unknown>[])[0];
    const refused = (conditions: unknown[]) => configSnapshot.apply(bundleOf({ "automation-rules.json": [{ ...rule, conditions }] }));
    await assert.rejects(() => refused([null]), /rule "Lights off"'s condition 1 must be an object/);
    await assert.rejects(() => refused([{ params: {} }]), /rule "Lights off"'s condition 1 id/);
    await assert.rejects(() => refused([{ id: "service.live", params: "x" }]), /rule "Lights off"'s condition 1 params must be an object/);
    const ok = { ...rule, conditions: [{ id: "service.live" }] };
    await configSnapshot.apply(bundleOf({ "automation-rules.json": [ok] }));
    assert.deepEqual(await readOnDisk("automation-rules.json"), [ok]);
  });

  test("refuses a cooldown, once-per-service or confirm that is not a number or a boolean, naming it", async () => {
    const rule = (GOOD["automation-rules.json"] as Record<string, unknown>[])[0];
    const refused = (over: Record<string, unknown>) => configSnapshot.apply(bundleOf({ "automation-rules.json": [{ ...rule, ...over }] }));
    await assert.rejects(() => refused({ cooldownSec: "600" }), /rule 1's cooldownSec must be a number/);
    await assert.rejects(() => refused({ cooldownSec: -1 }), /rule 1's cooldownSec must be a number of seconds, 0 or more/);
    await assert.rejects(() => refused({ oncePerService: "false" }), /rule 1's oncePerService must be true or false/);
    await assert.rejects(() => refused({ confirmRequired: "yes" }), /rule 1's confirmRequired must be true or false/);
  });

  test("refuses ids that would reach the prototype, and a binding to no screen", async () => {
    const rule = (GOOD["automation-rules.json"] as object[])[0];
    const cases: [string, unknown, RegExp][] = [
      ["automation-rules.json", [{ ...rule, id: "__proto__" }], /rule 1's id is not allowed/],
      ["kiosk-devices.json", [{ id: "prototype", token: "", outputId: "1", macs: [] }], /device id is not allowed/],
      ["kiosk-devices.json", [{ id: "dev-1", token: "", outputId: "", macs: [] }], /names no screen/],
    ];
    for (const [name, value, says] of cases) {
      await assert.rejects(() => configSnapshot.apply(bundleOf({ [name]: value })), says);
    }
  });

  test("a bound device restored without its MAC list gets an empty one", async () => {
    // With the id of the server the bindings are to, taken: bindings are written only then.
    await configSnapshot.apply(
      bundleOf({ "settings.json": { serverId: "5e0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b" }, "kiosk-devices.json": [{ id: "dev-1", token: "x", outputId: "1" }] }),
      { replacesOriginal: true },
    );
    assert.deepEqual(await readOnDisk("kiosk-devices.json"), [{ id: "dev-1", outputId: "1", macs: [], token: "" }]);
  });

  test("a bound device whose id is too long is dropped with a line, and the rest restores", async () => {
    const warned: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => void warned.push(a.join(" "));
    try {
      await configSnapshot.apply(
        bundleOf({
          "settings.json": { serverId: "5e0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b" },
          "kiosk-devices.json": [
            { id: "d".repeat(129), token: "", outputId: "1", macs: [] },
            { id: "dev-2", token: "", outputId: "2", macs: [] },
          ],
        }),
        { replacesOriginal: true },
      );
    } finally {
      console.warn = orig;
    }
    assert.deepEqual(await readOnDisk("kiosk-devices.json"), [{ id: "dev-2", outputId: "2", macs: [], token: "" }]);
    assert.equal(warned.filter((l) => l.includes("[config-snapshot]") && l.includes("longer than 128")).length, 1);
  });

  test("a bound device repeating an earlier one's device id or screen is dropped with a line, and the rest restores", async () => {
    const warned: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => void warned.push(a.join(" "));
    try {
      await configSnapshot.apply(
        bundleOf({
          "settings.json": { serverId: "5e0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b" },
          "kiosk-devices.json": [
            { id: "dev-1", token: "", outputId: "1", macs: [] },
            { id: "dev-2", token: "", outputId: "1", macs: [] },
            { id: "dev-1", token: "", outputId: "3", macs: [] },
            { id: "dev-4", token: "", outputId: "4", macs: [] },
          ],
        }),
        { replacesOriginal: true },
      );
    } finally {
      console.warn = orig;
    }
    assert.deepEqual(await readOnDisk("kiosk-devices.json"), [
      { id: "dev-1", outputId: "1", macs: [], token: "" },
      { id: "dev-4", outputId: "4", macs: [], token: "" },
    ]);
    assert.deepEqual(
      warned.filter((l) => l.startsWith("[config-snapshot]")),
      [
        "[config-snapshot] restore: bound device 2 shows a screen bound device 1 already shows, so that binding was not restored; set the device up again from Screens",
        "[config-snapshot] restore: bound device 3 has the same device id as bound device 1, so that binding was not restored; set the device up again from Screens",
      ],
    );
  });

  test("a bound device's label that is not one line is dropped, and the binding kept", async () => {
    await configSnapshot.apply(
      bundleOf({
        "settings.json": { serverId: "5e0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b" },
        "kiosk-devices.json": [
          { id: "dev-1", token: "", outputId: "1", label: "line1\nline2", macs: [] },
          { id: "dev-2", token: "", outputId: "2", label: "Left wall", macs: [] },
        ],
      }),
      { replacesOriginal: true },
    );
    assert.deepEqual(await readOnDisk("kiosk-devices.json"), [
      { id: "dev-1", outputId: "1", macs: [], token: "" },
      { id: "dev-2", outputId: "2", label: "Left wall", macs: [], token: "" },
    ]);
  });

  describe("images", () => {
    const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("not really pixels")]);
    const nameOf = (bytes: Buffer, ext: string) => `${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}.${ext}`;
    const LOGO = nameOf(PNG, "png");
    const logoPath = path.join(TMP, "branding-images", LOGO);

    beforeEach(async () => {
      await fs.mkdir(path.dirname(logoPath), { recursive: true });
      await fs.writeFile(logoPath, PNG);
    });

    test("restores an image saved under its content hash", async () => {
      await fs.rm(logoPath);
      const withImage = { ...bundleOf({}), images: { [`branding-images/${LOGO}`]: PNG.toString("base64") } };
      assert.deepEqual(await configSnapshot.apply(withImage), [`branding-images/${LOGO}`]);
      assert.deepEqual(await fs.readFile(logoPath), PNG);
    });

    test("refuses HTML under the live logo's name, and leaves the logo", async () => {
      const html = Buffer.from("<html><script>alert(1)</script></html>");
      const before = await snapshotDir();
      await assert.rejects(
        () => configSnapshot.apply({ ...bundleOf({}), images: { [`branding-images/${LOGO}`]: html.toString("base64") } }),
        /branding-images\/[0-9a-f]{16}\.png: is not a valid png image/,
      );
      assert.deepEqual(await fs.readFile(logoPath), PNG);
      assert.deepEqual(await snapshotDir(), before);
    });

    test("refuses an image whose name is not its content hash", async () => {
      await assert.rejects(
        () => configSnapshot.apply({ ...bundleOf({}), images: { ["layout-images/0000000000000000.png"]: PNG.toString("base64") } }),
        /does not match its contents/,
      );
    });

    test("an image that is not text refuses the whole restore before any file is written", async () => {
      const before = await snapshotDir();
      await assert.rejects(
        () =>
          configSnapshot.apply({
            ...bundleOf({ "presets.json": [{ id: "p2", name: "Changed", slots: [] }] }),
            images: { [`branding-images/${LOGO}`]: 42 },
          }),
        /is not base64 text/,
      );
      assert.deepEqual(await snapshotDir(), before);
    });

    test("refuses more images than a restore takes", async () => {
      const images = Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`layout-images/x${i}.png`, ""]));
      await assert.rejects(() => configSnapshot.apply({ ...bundleOf({}), images }), /a restore takes at most 2000/);
    });
  });

  describe("a refused restore touches nothing", () => {
    test("the background writers keep running", async () => {
      livePoller["running"] = true;
      try {
        await assert.rejects(() => configSnapshot.apply(bundleOf({ "views.json": BAD["views.json"].value })), RestoreRefusedError);
        assert.equal(livePoller["running"], true, "a refused restore stopped the live poller");
      } finally {
        livePoller.stop();
      }
    });

    test("a stored credential the restore would have cleared is still there", async () => {
      await secretsStore.setSecrets(wirelessSecretSlot("w1"), { password: "kept" });
      // Moving w1 to another host is what clears its password; the bad views
      // file is what refuses the restore.
      const moved = [{ id: "w1", name: "Rack", providerId: "none", enabled: false, config: { host: "192.0.2.99" } }];
      await assert.rejects(
        () => configSnapshot.apply(bundleOf({ "wireless-connections.json": moved, "views.json": BAD["views.json"].value })),
        RestoreRefusedError,
      );
      assert.deepEqual(await secretsStore.getSecrets(wirelessSecretSlot("w1")), { password: "kept" });
    });
  });
});
