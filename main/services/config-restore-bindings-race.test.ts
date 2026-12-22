// A restore's screen bindings are not written back over by a probe or heartbeat.
//
// A restore writes kiosk-devices.json to disk itself, while kioskDevicesStore's cache
// keeps the bindings from before it, and the process exits ~1.2 s after the restore
// answers. A bound screen heartbeats every twenty seconds and probes every two; one
// landing in that window read the store's cache and wrote the old bindings straight
// back over the restored file, with the restore reporting success. Restores now hold
// every write to the bindings (pauseBackgroundWriters) once any in flight is done.
//
// Its own file: a successful apply() leaves the hold on, because the real process exits.
// Driven through apply(), the heartbeat's own writer and the files on disk.

import assert from "node:assert/strict";
import { after, describe, it, beforeEach } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { captureConsole } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-restore-bindings-", { home: true });

const { configSnapshot } = await import("./config-snapshot.js");
// A restore that lands holds its lock until the process exits; each test starts with none.
beforeEach(() => configSnapshot.resetRestoreLockForTests());

const { kioskDevicesStore, recordDisplayScreen, updateDevices, touch, BindingsRestoring } = await import("./kiosk-devices-store.js");
const { livePoller } = await import("./live-poller.js");
const { stageController } = await import("./stage-controller.js");
const { oscManager } = await import("./osc-manager.js");
const { rosstalkSettings } = await import("./rosstalk-store.js");

const SETTINGS = path.join(TMP, "settings.json");
const DEVICES = path.join(TMP, "kiosk-devices.json");
const OWN = "3f2a9c1e-5b7d-4e21-9a0c-6d8e2f41b7a3";

const before = [{ id: "dev-before", token: "", outputId: "display-1", label: "Before", macs: [] }];
const restored = [{ id: "dev-restored", token: "", outputId: "display-2", label: "Restored", macs: [] }];

after(async () => {
  livePoller.stop();
  oscManager.stop();
  const c = stageController as unknown as Record<string, ReturnType<typeof setInterval> | null>;
  for (const k of ["autoRefreshTimer", "updateCheckTimer"]) if (c[k]) clearInterval(c[k]!);
});

const onDisk = async () => (JSON.parse(await fs.readFile(DEVICES, "utf8")) as { id: string }[]).map((d) => d.id);

describe("a restore landing while a bound screen checks in", () => {
  it("keeps the restored bindings on disk through a heartbeat and a probe's write", async () => {
    await fs.writeFile(SETTINGS, JSON.stringify({ appName: "Live", serverId: OWN }), "utf8");
    await fs.writeFile(DEVICES, JSON.stringify(before), "utf8");
    // Warm, as on a running server: every probe has read it since boot.
    assert.deepEqual((await kioskDevicesStore.load()).map((d) => d.id), ["dev-before"]);

    // The same server's own backup, so its bindings are restored rather than released.
    await configSnapshot.apply({
      kind: "stage-utility-config",
      version: 1,
      createdAt: "2026-11-24T00:00:00.000Z",
      files: { "settings.json": { appName: "Restored", serverId: OWN }, "kiosk-devices.json": restored },
    });
    assert.deepEqual(await onDisk(), ["dev-restored"]);

    // The heartbeat of the screen bound before, reporting a new size: a real change.
    const failed = await recordDisplayScreen("display-1", "dev-before", { w: 1920, h: 1080, dpr: 1 });
    assert.equal(failed, null);
    assert.deepEqual(await onDisk(), ["dev-restored"], "a heartbeat wrote the pre-restore bindings back over the restored file");

    // What a probe's touch (and every route) writes through.
    await assert.rejects(
      () => updateDevices((cur) => touch(cur, "dev-before", { hostname: "new-name", now: Date.now() })),
      BindingsRestoring,
    );
    assert.deepEqual(await onDisk(), ["dev-restored"], "a probe wrote the pre-restore bindings back over the restored file");
  });
});

// A target removed while the disk was full is saved by its list once any store's
// write lands (saved-list.ts saveOwed). A write landing in the window between a
// restore and the exit must not have that list write its pre-restore targets over
// the restored file.
describe("a restore landing while a removal's save is still owed", () => {
  it("keeps the restored targets on disk through a write that lands after it", async (t) => {
    captureConsole(t, "warn", "log");
    const TARGETS = path.join(TMP, "osc-targets.json");
    const id = (await oscManager.addTarget({ name: "Removed while full" })).at(-1)!.id;
    // The removal's save fails: a non-empty directory sits where the file was.
    await fs.rename(TARGETS, `${TARGETS}.aside`);
    await fs.mkdir(TARGETS);
    await fs.writeFile(path.join(TARGETS, "keep"), "");
    await assert.rejects(oscManager.removeTarget({ id }));
    await fs.rm(TARGETS, { recursive: true, force: true });
    await fs.rename(`${TARGETS}.aside`, TARGETS);

    const restoredTargets = [{ id: "osc-restored", name: "Restored", enabled: false, config: { port: 8000 } }];
    await configSnapshot.apply({
      kind: "stage-utility-config",
      version: 1,
      createdAt: "2026-11-24T00:00:00.000Z",
      files: { "osc-targets.json": restoredTargets },
    });
    // Any store's write: the disk takes writes again.
    await rosstalkSettings.update((c) => ({ ...c, simulate: true }));
    // Whatever that queued on the target list has run once a no-op queued after it has.
    await (oscManager as unknown as { saved: { queue: { enqueue: (fn: () => Promise<void>) => Promise<void> } } }).saved.queue.enqueue(async () => {});
    const ids = (JSON.parse(await fs.readFile(TARGETS, "utf8")) as { id: string }[]).map((x) => x.id);
    assert.deepEqual(ids, ["osc-restored"], "the target list wrote its pre-restore targets over the restored file");
  });
});
