// A failed config restore must not leave the box with nothing polling PCO.
//
// apply() stops the live poller and the stage controller's timers before laying
// a snapshot down — necessary, because the poller's next tick would otherwise
// read a still-warm settings cache and write it straight back over the file
// just restored. Only the SUCCESS path then exits the process. A write failure
// returned the error to the caller and left the appliance serving with every
// background writer stopped: stage displays frozen on their last state,
// recorders never ticking again, and nothing short of a restart to fix it.
//
// livePoller.start() is called only at boot and when Planning Center accepts
// credentials, so "stopped and not restarted" can last for the life of the process.

import assert from "node:assert/strict";
import { describe, it, beforeEach, afterEach, type TestContext } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { jsonApi, setPcoAccount, stubPcoRequest } from "./fixtures/pco-request.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-restore-", { home: true });

const { configSnapshot, configFiles } = await import("./config-snapshot.js");
// A restore that lands holds its lock until the process exits; each test starts with none.
beforeEach(() => configSnapshot.resetRestoreLockForTests());

const { livePoller } = await import("./live-poller.js");
const { stageController } = await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
const { pcoLive } = await import("./pco-live.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { settingsStore } = await import("./settings-store.js");

type Controller = {
  autoRefreshTimer: ReturnType<typeof setInterval> | null;
  updateCheckTimer: ReturnType<typeof setInterval> | null;
};
const controller = stageController as unknown as Controller;

/** A config store, and a value its restore check accepts: a restore refuses a
 *  file its settings routes would refuse, before anything is written. */
const TARGET = "rosstalk-settings.json";
const VALID = { simulate: false };
assert.ok(configFiles().includes(TARGET));

function snapshotOf(files: Record<string, unknown>) {
  return { kind: "stage-utility-config", version: 1, createdAt: "2026-07-26T00:00:00.000Z", files };
}

/** Stand the background writers up the way boot does, without booting. */
function pretendRunning() {
  livePoller["running"] = true;
  controller.autoRefreshTimer = setInterval(() => {}, 60_000);
  controller.updateCheckTimer = setInterval(() => {}, 60_000);
}

function quiet() {
  livePoller.stop();
  for (const k of ["autoRefreshTimer", "updateCheckTimer"] as const) {
    if (controller[k]) clearInterval(controller[k]!);
    controller[k] = null;
  }
}

describe("configSnapshot.apply — failure path", () => {
  beforeEach(() => {
    quiet();
    pretendRunning();
  });
  afterEach(async () => {
    quiet();
    await fs.rm(path.join(TMP, TARGET), { recursive: true, force: true });
  });

  it("restarts the background writers when a write fails", async () => {
    // A directory where the file belongs: the rename onto it cannot succeed, so
    // apply() throws part-way through with the writers already stopped.
    await fs.mkdir(path.join(TMP, TARGET, "occupied"), { recursive: true });

    await assert.rejects(
      () => configSnapshot.apply(snapshotOf({ [TARGET]: VALID })),
      "a restore that cannot write must report the failure, not swallow it",
    );

    assert.equal(livePoller["running"], true, "the live poller was left stopped — PCO is no longer polled");
    assert.notEqual(controller.autoRefreshTimer, null, "auto-refresh was left stopped");
    assert.notEqual(controller.updateCheckTimer, null, "update checks were left stopped");
  });

  it("does not start writers that were not running", async () => {
    // The undo restores what was there, not a default set. A box with
    // auto-refresh deliberately off must not have it switched on by a failed
    // restore.
    quiet();
    livePoller["running"] = true; // poller only
    await fs.mkdir(path.join(TMP, TARGET, "occupied"), { recursive: true });

    await assert.rejects(() => configSnapshot.apply(snapshotOf({ [TARGET]: VALID })));

    assert.equal(livePoller["running"], true);
    assert.equal(controller.autoRefreshTimer, null, "a failed restore turned auto-refresh ON");
    assert.equal(controller.updateCheckTimer, null, "a failed restore turned update checks ON");
  });

  it("leaves the writers stopped on success, because the process is about to exit", async () => {
    const applied = await configSnapshot.apply(snapshotOf({ [TARGET]: VALID }));
    assert.deepEqual(applied, [TARGET]);
    assert.equal(livePoller["running"], false, "a successful restore must NOT resume the poller");
    assert.equal(controller.autoRefreshTimer, null);
  });
});

// A pause stops the timers, not a refresh one of them had already started: Planning
// Center answers it once the files are in place, and the plan it chose is saved.
describe("a restore with a refresh of Planning Center still reading", () => {
  const SAVED = { serviceTypeId: "1", serviceTypeName: "Sunday", planId: "100", planTitle: "Followed", planMode: "auto" as const };
  const RESTORED = { ...SAVED, planId: "200", planTitle: "In the backup" };
  const onDisk = async (): Promise<string> => JSON.parse(await fs.readFile(path.join(TMP, "settings.json"), "utf8")).planId;

  /** An auto-refresh out on its first read. Called, it has Planning Center answer with plan 300. */
  async function refreshOut(t: TestContext): Promise<() => Promise<unknown>> {
    setPcoAccount(pcoHttp, "app", "secret");
    t.mock.method(stageController, "refreshServiceWindows", async () => {});
    let answer!: (types: unknown[]) => void;
    t.mock.method(pcoServicesApi, "listServiceTypes", () => new Promise((r) => (answer = r)));
    t.mock.method(pcoServicesApi, "listUpcomingPlans", async () => [{ id: "300", title: "Chosen by the scan", seriesTitle: null, sortDate: null, dates: "" }]);
    // The roster and everything else a followed plan reads.
    t.after(stubPcoRequest(pcoHttp, () => jsonApi([])).restore);
    t.mock.method(pcoLive, "getServiceEnd", async () => null);
    await settingsStore.patch(SAVED);
    const c = stageController as unknown as { state: object };
    c.state = { ...c.state, ...SAVED, allowedServiceTypeIds: [], pcoConfigured: true };
    const refresh = stageController.refresh(false).then(
      () => null,
      (err: unknown) => err,
    );
    return () => {
      answer([{ id: "1", name: "Sunday" }]);
      return refresh;
    };
  }

  it("lands without waiting for it, and the plan it then chooses is not saved over the restored one", async (t) => {
    const answers = await refreshOut(t);
    await configSnapshot.apply(snapshotOf({ "settings.json": RESTORED }));
    assert.equal(await onDisk(), "200");
    const told = await answers();
    assert.equal(await onDisk(), "200", "the refresh wrote its plan over the restored settings.json");
    assert.match(String(told), /a config restore is landing/);
  });

  it("lets it choose once the restore has failed", async (t) => {
    const answers = await refreshOut(t);
    await fs.mkdir(path.join(TMP, TARGET, "occupied"), { recursive: true });
    t.after(() => fs.rm(path.join(TMP, TARGET), { recursive: true, force: true }));
    await assert.rejects(() => configSnapshot.apply(snapshotOf({ [TARGET]: VALID })));
    assert.equal(await answers(), null);
    assert.equal(await onDisk(), "300");
  });
});

// Id floors are the one thing in a config snapshot that must NOT go back to what
// the snapshot held.
//
// Everything else in a restore is the operator's setting, and putting it back is
// the point. A floor is not a setting — it is the record of which ids have been
// SPENT. A month-old snapshot carries a floor from before this month's views
// existed, so restoring it verbatim hands those deleted ids straight back out to
// the next thing created, and slots.json is keyed by output id with Pis,
// bookmarks and QR codes pointing at `/<id>`.
describe("a restore never lowers an id floor", () => {
  const SETTINGS = path.join(TMP, "settings.json");

  afterEach(async () => {
    quiet();
    await fs.rm(SETTINGS, { force: true });
    await fs.rm(path.join(TMP, "views.json"), { force: true });
  });

  async function applyFloors(live: unknown, snapshot: unknown): Promise<unknown> {
    await fs.writeFile(SETTINGS, JSON.stringify({ appName: "Live", idFloors: live }), "utf8");
    await configSnapshot.apply(snapshotOf({ "settings.json": { appName: "Restored", idFloors: snapshot } }));
    return (JSON.parse(await fs.readFile(SETTINGS, "utf8")) as { idFloors?: unknown }).idFloors;
  }

  it("KEEPS THE LIVE FLOOR when the snapshot's is lower", async () => {
    // The whole finding: an old snapshot's floor would otherwise win, and the
    // ids issued between then and now would be handed out a second time.
    assert.deepEqual(
      await applyFloors({ view: 40, output: 12 }, { view: 9, output: 3 }),
      { view: 40, output: 12 },
      "the restore moved a floor backwards — every id issued since the snapshot can now be reissued",
    );
  });

  it("takes the snapshot's floor when it is higher", async () => {
    // Monotonic in both directions: a snapshot from another install with higher
    // floors is also a record of ids that were spent.
    assert.deepEqual(await applyFloors({ view: 4 }, { view: 30, output: 8 }), { view: 30, output: 8 });
  });

  it("restores everything else verbatim", async () => {
    // The exception is floors and only floors. A restore that quietly kept other
    // live values would not be a restore.
    await fs.writeFile(SETTINGS, JSON.stringify({ appName: "Live", idFloors: { view: 40 } }), "utf8");
    await configSnapshot.apply(snapshotOf({ "settings.json": { appName: "Restored", idFloors: { view: 9 } } }));
    const written = JSON.parse(await fs.readFile(SETTINGS, "utf8")) as { appName: string };
    assert.equal(written.appName, "Restored");
  });

  it("works with no live settings.json at all", async () => {
    // A restore onto a fresh install. Nothing to protect, and a missing file must
    // not fail the restore. `output` appears at its reserved minimum because
    // display-1 is the primary output and is never allocated.
    await fs.rm(SETTINGS, { force: true });
    await configSnapshot.apply(snapshotOf({ "settings.json": { idFloors: { view: 9 } } }));
    const written = JSON.parse(await fs.readFile(SETTINGS, "utf8")) as { idFloors?: unknown };
    assert.deepEqual(written.idFloors, { view: 9, output: 2 });
  });

  // A pre-feature snapshot carries no floors at all, so the live floor — a number
  // belonging to the box being restored ONTO — would win by being the only
  // candidate, and land below every id in the bundle.
  //
  // Boot's seeding would repair that, but only at the NEXT boot, whenever that
  // happens. Kill the box in the seconds between apply() and the restart it
  // triggers and the low floor is what is on disk; a delete-then-create before
  // the box comes back would still reissue. A restore is exactly when someone is
  // most likely to be power-cycling a box, so the floor is made correct at the
  // instant it is written instead.
  it("RAISES THE FLOOR PAST THE IDS IT IS RESTORING, with no boot in between", async () => {
    await fs.writeFile(SETTINGS, JSON.stringify({ idFloors: { view: 1, output: 2 } }), "utf8");
    await configSnapshot.apply(
      snapshotOf({
        // No idFloors: this snapshot predates the feature. Its ids run to 3.
        "settings.json": {
          outputs: [1, 2, 3].map((n) => ({ id: `display-${n}`, name: `D${n}`, viewId: null })),
        },
        "views.json": [1, 2, 3].map((n) => ({ id: `view-${n}`, name: `V${n}`, kind: "slots" })),
      }),
    );
    assert.deepEqual(
      (JSON.parse(await fs.readFile(SETTINGS, "utf8")) as { idFloors?: unknown }).idFloors,
      { view: 4, output: 4 },
      "the floor landed below the ids the restore just wrote — until the next boot, deleting the highest and creating would reissue it",
    );
  });

  it("still lets a higher live floor win over the restored ids", async () => {
    // The three candidates are a max, not a precedence order. A live floor of 40
    // knows about ids this box spent and DELETED, which no file can show.
    await fs.writeFile(SETTINGS, JSON.stringify({ idFloors: { view: 40 } }), "utf8");
    await configSnapshot.apply(
      snapshotOf({
        "settings.json": {},
        "views.json": [{ id: "view-3", name: "V3", kind: "slots" }],
      }),
    );
    assert.deepEqual(
      (JSON.parse(await fs.readFile(SETTINGS, "utf8")) as { idFloors?: { view?: number } }).idFloors?.view,
      40,
    );
  });
});

// A snapshot's id floors are read with keys the snapshot itself chose, and a
// restore that dies half-way is worse than one that never started: writeSnapshot
// writes files one at a time, so views.json is already on disk when the loop
// aborts — views referencing output ids the un-restored settings.json does not
// have. validate() checks `kind` and `files` and nothing about idFloors.
describe("a hand-edited id floor cannot abort a restore half-written", () => {
  const SETTINGS = path.join(TMP, "settings.json");
  const VIEWS = path.join(TMP, "views.json");

  afterEach(async () => {
    quiet();
    await fs.rm(SETTINGS, { force: true });
    await fs.rm(VIEWS, { force: true });
  });

  it("finishes the restore when a floor key is a prototype name", async () => {
    await fs.writeFile(SETTINGS, JSON.stringify({ appName: "Live", idFloors: { view: 5 } }), "utf8");

    // `"constructor" in restoredIds` is TRUE on a plain object literal, so
    // initialFloor was handed Object.prototype.constructor and nextId's
    // `new Set(existingIds)` threw "function is not iterable". views.json is
    // listed first so it is already written when that happens.
    const applied = await configSnapshot.apply(
      snapshotOf({
        "views.json": [{ id: "view-2", name: "V2", kind: "slots" }],
        "settings.json": { appName: "Restored", idFloors: { view: 3, constructor: 1 } },
      }),
    );

    assert.deepEqual(
      applied,
      ["views.json", "settings.json"],
      "the restore died between two files — views.json is on disk and settings.json is not",
    );
    const written = JSON.parse(await fs.readFile(SETTINGS, "utf8")) as {
      appName: string;
      idFloors?: Record<string, unknown>;
    };
    assert.equal(written.appName, "Restored");
    // view: the live 5 beats the snapshot's 3. output: its reserved minimum,
    // because display-1 is the primary output and is never allocated. Nothing
    // named "constructor".
    assert.deepEqual(
      written.idFloors,
      { view: 5, output: 2 },
      "the live floor should still win, and nothing else be recorded",
    );
    assert.ok(
      !Object.hasOwn(written.idFloors ?? {}, "constructor"),
      "a prototype name was written into settings.json as an id kind",
    );
  });
});

// A backup left out what it could not read and reported success, and the
// scheduler then pruned the older copies that still held it.
describe("a backup of a config store that cannot be read", () => {
  const file = path.join(TMP, TARGET);

  afterEach(async () => {
    await fs.rm(file, { recursive: true, force: true });
  });

  it("fails, rather than leaving the store out", async () => {
    await fs.rm(file, { recursive: true, force: true });
    // A directory where the file should be fails the read for root as well.
    await fs.mkdir(file);
    await assert.rejects(configSnapshot.build(), { name: "StoreReadError", code: "EISDIR" });
  });

  it("still leaves out a store that has no file yet", async () => {
    await fs.rm(file, { recursive: true, force: true });
    const bundle = await configSnapshot.build();
    assert.equal(Object.hasOwn(bundle.files, TARGET), false);
  });
});

describe("a backup of an uploaded image that cannot be read", () => {
  const dir = path.join(TMP, "layout-images");

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("fails, rather than leaving the image out", async () => {
    // A directory where the image should be fails the read for root as well.
    await fs.mkdir(path.join(dir, "abc.png"), { recursive: true });
    await assert.rejects(configSnapshot.build(), { name: "StoreReadError", code: "EISDIR" });
  });

  it(
    "fails when the image directory cannot be listed",
    { skip: process.getuid?.() === 0 && "running as root, which can list a mode-000 directory" },
    async () => {
      await fs.mkdir(dir, { recursive: true });
      await fs.chmod(dir, 0o000);
      try {
        await assert.rejects(configSnapshot.build(), { name: "StoreReadError", code: "EACCES" });
      } finally {
        await fs.chmod(dir, 0o700);
      }
    },
  );

  it("still carries an image it can read", async () => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "abc.png"), "png");
    const bundle = await configSnapshot.build();
    assert.deepEqual(Object.keys(bundle.images ?? {}), ["layout-images/abc.png"]);
  });
});
