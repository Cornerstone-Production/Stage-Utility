// The device routes while kiosk-devices.json cannot be read. The store serves its
// defaults so the server keeps running, and an empty list is the one answer these
// routes must not give: /enroll would hand a bound screen the unclaimed holding
// screen, and the Screens page would show nothing bound.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { before, describe, it } from "node:test";
import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const dataDir = tempDataDir("su-devices-unreadable-", { home: true });

const { kioskDeviceRoutes } = await import("./kiosk-device-routes.js");
const { callRoute } = await import("./route-harness.js");
const { kioskDevicesStore } = await import("../kiosk-devices-store.js");

before(async () => {
  // A directory where the file should be fails the read for root as well.
  await fs.mkdir(path.join(dataDir, "kiosk-devices.json"));
  await kioskDevicesStore.reload();
  assert.equal(kioskDevicesStore.unreadable()?.code, "EISDIR");
});

describe("device routes with unreadable bindings", () => {
  // The first /enroll in this file, so it is the one that logs.
  it("/enroll answers a page that reloads itself, so a kiosk recovers once the file reads", async (t) => {
    const said = recordConsole(t);
    let r;
    r = await callRoute(kioskDeviceRoutes, "/enroll?device=pi-1&token=secret");
    for (let i = 0; i < 2; i++) await callRoute(kioskDeviceRoutes, "/enroll?device=pi-2");
    assert.equal(r.status, 503);
    assert.match(r.headers["content-type"] ?? "", /text\/html/);
    assert.match(r.body, /Cannot read the screen list/);
    assert.match(r.body, /location\.reload\(\)/);
    assert.ok(!r.body.includes("secret"), "the page carried the device's token");
    const lines = said.text("warn");
    assert.equal(lines.length, 1, `three reloads logged ${lines.length} lines: ${lines.join(" | ")}`);
    assert.match(lines[0], /^\[kiosk\] /);
  });

  for (const route of ["/api/devices", "/api/devices/for-output/wall"]) {
    it(`${route.split("?")[0]} fails rather than answering from an empty list`, async () => {
      await assert.rejects(callRoute(kioskDeviceRoutes, route), { name: "StoreReadError" });
    });
  }

  // A refusal the operator can act on is a 400; a store the server cannot read is
  // a 503, not a 400 that reads as a mistake in the request.
  for (const [route, body] of [
    ["/api/devices/release", { deviceId: "pi-1" }],
    ["/api/devices/claim", { deviceId: "pi-1", outputId: "display-1" }],
  ] as const) {
    it(`POST ${route} answers 503, not 400`, async () => {
      const r = await callRoute(kioskDeviceRoutes, route, { method: "POST", body });
      assert.equal(r.status, 503, r.body);
    });
  }
});
