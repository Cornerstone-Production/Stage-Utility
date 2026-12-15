// The update lock through the real boot order, with Planning Center set up.
//
// server.ts runs stageController.init(), which arms the first update check three
// seconds out, before integrationManager.init() loads Planning Center's credentials.
// Until they load, a box that has them used to read as one that has none: the lock
// open and the scheduled hour applying, before anything had asked Planning Center
// whether a service was live. Nothing here sets the controller's fields by hand: the
// credentials are stored, as on a real box, and loaded by the integrations' own boot
// step. The Planning Center reads are stubbed, so nothing dials out.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-pco-boot-order-", { home: true });

const { settingsStore } = await import("./settings-store.js");
const { secretsStore } = await import("./secrets.js");
const { stageController, STATE_UNKNOWN } = await import("./stage-controller.js");
const { integrationManager } = await import("./integration-manager.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { livePoller } = await import("./live-poller.js");
const { restartLock } = await import("./service-activity.js");
const { zonedParts } = await import("./app-timezone.js");
const { captureConsole } = await import("./fixtures/capture-console.js");

after(() => {
  livePoller.stop();
  stageController.stopAutoRefresh();
  stageController.stopUpdateChecks();
});

test("a box with stored Planning Center credentials is not applied before they load", { timeout: 15_000 }, async (t) => {
  captureConsole(t, "log", "warn", "error");
  const now = new Date();
  // Stored as an operator's box holds them, with the update scheduled for this hour.
  await settingsStore.patchIntegrationConfig("planning-center", { appId: "app-id-for-test" });
  await secretsStore.setSecrets("planning-center", { secret: "secret-for-test" });
  await settingsStore.patch({ autoUpdate: { mode: "auto-full", dayOfWeek: null, hour: zonedParts(now.getTime()).hour } } as never);
  const pco = pcoServicesApi as unknown as Record<string, unknown>;
  pco.listServiceTypes = async () => [];
  const im = integrationManager as unknown as { verifyPcoCredentials: () => Promise<boolean>; startPco: () => Promise<void> };
  im.verifyPcoCredentials = async () => true;

  await stageController.init();
  // Where the first update check lands: after init, before the credentials load.
  assert.deepEqual(restartLock(), { active: true, reasons: [STATE_UNKNOWN] }, "the lock was open before the credentials loaded");
  assert.equal(stageController.shouldAutoApply(1, now).apply, false, "the scheduled hour applied before the credentials loaded");

  await im.startPco();
  // Loaded, and Planning Center read: no service type followed, no plans, nothing live.
  await stageController.refreshServiceWindows();
  assert.equal(stageController.serviceTimesKnown(), true);
  assert.equal(restartLock().active, false);
  assert.equal(stageController.shouldAutoApply(1, now).apply, true);
});
