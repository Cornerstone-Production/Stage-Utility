// ProdCom's start at boot is awaited like every other integration's, and a
// failure in it lands on the ProdCom row instead of escaping init() as an
// unhandled rejection. Driven through the real integrationManager.init() on an
// empty data directory, with ProdCom set up and switched on.
//
// The secrets read is the one made AFTER init()'s descriptor loop: that loop
// reads every integration's secrets first, so a store that failed on every read
// would fail there and never reach the ProdCom start this pins. The real store
// caches its first load and cannot fail the second read, so the failure is
// injected; it stands for anything applyProdcom could throw.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-prodcom-boot-", { home: true });

const { settingsStore } = await import("./settings-store.js");
const { secretsStore } = await import("./secrets.js");
const { integrationManager } = await import("./integration-manager.js");
const { captureConsole } = await import("./fixtures/capture-console.js");
const { livePoller } = await import("./live-poller.js");
const { stageController } = await import("./stage-controller.js");
const { prodcomService } = await import("./prodcom-service.js");

// init() starts every service, and some of them (UDP listeners among them) have no
// stop a test can reach. Leave once the test has reported: process.exit() keeps
// the exit code node:test set, so a failure still fails the file.
after(() => {
  livePoller.stop();
  stageController.stopAutoRefresh();
  stageController.stopUpdateChecks();
  prodcomService.stop();
  setTimeout(() => process.exit(), 100).unref();
});

test("a failed ProdCom start at boot is the ProdCom row's, not an unhandled rejection", { timeout: 15_000 }, async (t) => {
  const logs = captureConsole(t, "log", "warn", "error");
  await settingsStore.patchIntegrationConfig("prodcom", { host: "127.0.0.1", port: 9 });
  await settingsStore.patchIntegrationEnabled("prodcom", true);
  const store = secretsStore as unknown as { getSecrets: (id: string) => Promise<Record<string, string>> };
  const real = store.getSecrets.bind(secretsStore);
  let prodcomReads = 0;
  store.getSecrets = async (id) => {
    if (id === "prodcom" && ++prodcomReads > 1) throw new Error("secrets could not be read");
    return real(id);
  };
  const escaped: unknown[] = [];
  const onRejection = (reason: unknown) => escaped.push(reason);
  process.on("unhandledRejection", onRejection);
  t.after(() => process.off("unhandledRejection", onRejection));

  await integrationManager.init();
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(escaped, [], "ProdCom's start failed as an unhandled rejection");
  const row = integrationManager.getStates().find((s) => s.id === "prodcom");
  assert.equal(row?.connection, "error", "the ProdCom row did not say its start failed");
  assert.ok(logs.some((l) => l.includes("[integration-manager] prodcom did not start")), "the failure was not logged");

  // Applied again once the cause is gone (a config save, a switch), it has
  // started: the row stops saying it did not.
  store.getSecrets = real;
  await integrationManager.setEnabled("prodcom", true);
  const again = integrationManager.getStates().find((s) => s.id === "prodcom");
  assert.doesNotMatch(again?.message ?? "", /did not start/, "the boot's failure outlived a start that went through");
  assert.notEqual(again?.connection, "error");
});
