// verifyPcoCredentials lands its answer on the Planning Center queue, which reads the saved
// switch first. When that read rejects, both callers `void` the check, so the rejection was
// unhandled and the tile stayed at "connecting". It is now an error on the tile and a
// [integration-manager] line, and the check resolves false.
//
// Seeded directly, never through integrationManager.init() (its reconnect timers keep the
// process alive). Nothing here dials out: Planning Center's answer is stubbed.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

process.env.STAGE_UTILITY_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "pco-verify-queue-"));

const { integrationManager } = await import("./integration-manager.js");
const { stageController } = await import("./stage-controller.js");
const { settingsStore } = await import("./settings-store.js");
const { secretsStore } = await import("./secrets.js");
const { pcoService } = await import("./pco-service.js");
const { livePoller } = await import("./live-poller.js");

after(() => {
  livePoller.stop();
  stageController.stopAutoRefresh();
});

test("a switch that will not load while the check lands is an error on the tile, not an unhandled rejection", { timeout: 10_000 }, async () => {
  await settingsStore.patchIntegrationConfig("planning-center", { appId: "app-id-for-test" });
  await secretsStore.setSecrets("planning-center", { secret: "secret-for-test" });
  const states = (integrationManager as unknown as { states: Map<string, { connection: string; message: string | null }> }).states;
  states.set("planning-center", { id: "planning-center", enabled: true, connection: "connecting", message: null, config: {} } as never);

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const warned: string[] = [];
  const realWarn = console.warn;
  console.warn = (...a: unknown[]) => void warned.push(a.map(String).join(" "));
  const realTypes = pcoService.listServiceTypes.bind(pcoService);
  const realLoad = settingsStore.load.bind(settingsStore);
  pcoService.listServiceTypes = async () => {
    // The check was answered; from here the queue's read of the saved switch fails.
    settingsStore.load = async () => {
      throw new Error("settings.json is unreadable");
    };
    return [];
  };
  try {
    const verify = (integrationManager as unknown as { verifyPcoCredentials: () => Promise<boolean> }).verifyPcoCredentials.bind(integrationManager);
    assert.equal(await verify(), false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    const tile = states.get("planning-center")!;
    assert.equal(tile.connection, "error");
    assert.match(tile.message ?? "", /settings\.json is unreadable/);
    assert.ok(warned.some((l) => l.startsWith("[integration-manager]") && l.includes("settings.json is unreadable")), warned.join(" / "));
  } finally {
    process.off("unhandledRejection", onUnhandled);
    console.warn = realWarn;
    pcoService.listServiceTypes = realTypes;
    settingsStore.load = realLoad;
  }
});

test("credentials that work but a live poller that will not start is an error on the tile, and false", { timeout: 10_000 }, async () => {
  await settingsStore.patchIntegrationEnabled("planning-center", true);
  const states = (integrationManager as unknown as { states: Map<string, { connection: string; message: string | null }> }).states;
  states.set("planning-center", { id: "planning-center", enabled: true, connection: "connecting", message: null, config: {} } as never);
  const realTypes = pcoService.listServiceTypes.bind(pcoService);
  const realStart = livePoller.start.bind(livePoller);
  const realError = console.error;
  const errors: string[] = [];
  console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));
  pcoService.listServiceTypes = async () => [];
  livePoller.start = () => {
    throw new Error("poller exploded");
  };
  try {
    const verify = (integrationManager as unknown as { verifyPcoCredentials: () => Promise<boolean> }).verifyPcoCredentials.bind(integrationManager);
    assert.equal(await verify(), false);
    const tile = states.get("planning-center")!;
    assert.equal(tile.connection, "error");
    assert.match(tile.message ?? "", /credentials work.*live poller could not start.*poller exploded/i);
    assert.ok(errors.some((l) => l.startsWith("[integration-manager] could not restart the live poller")), errors.join(" / "));
  } finally {
    console.error = realError;
    pcoService.listServiceTypes = realTypes;
    livePoller.start = realStart;
  }
});
