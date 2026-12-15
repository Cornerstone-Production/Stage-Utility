// POST /api/devices/claim for an output of a Mac output helper, driven through the
// real route against the real stores: the binding it writes must keep the output
// (the port and card the screen is shown by), and the device it displaces must not
// keep showing a health reading that was about the screen it no longer has.
//
// The store's own claim() is tested beside it; these exist because the route is
// what calls it, and a route that forgot to pass `output` or to forget the health
// left every store test green.

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-output-claim-", { home: true });

const { kioskDeviceRoutes } = await import("./kiosk-device-routes.js");
const { callRoute } = await import("./route-harness.js");
const { kioskDevicesStore } = await import("../kiosk-devices-store.js");
const { recordSeen, recordHealth, healthList, resetKioskPresence } = await import("../kiosk-presence.js");
const { stageController } = await import("../stage-controller.js");

const MAC = "02:aa:00:bb:11:cc";
const output = { kind: "decklink" as const, name: "SDI 1 · Card A", port: "SDI 1", modes: ["1080p59.94", "720p60"] };
const REPORT = { fps: 59.94, repeated: 0.2, dropped: 0, at: 1 };

beforeEach(async () => {
  resetKioskPresence();
  await kioskDevicesStore.save([]);
});

const claim = (body: Record<string, unknown>) => callRoute(kioskDeviceRoutes, "/api/devices/claim", { method: "POST", body });

describe("claiming an output", () => {
  it("writes the output onto the stored binding", async () => {
    recordSeen({ id: "mac.sdi-1", macs: [MAC], hostname: "booth-mini", ip: "192.0.2.40", output });
    const r = await claim({ deviceId: "mac.sdi-1", outputId: "display-1" });
    assert.equal(r.status, 200, r.body);
    const stored = (await kioskDevicesStore.load()).find((d) => d.id === "mac.sdi-1");
    assert.deepEqual(stored?.output, output, "the binding lost which port it is");
    // And it is what GET /api/devices hands the page.
    const listed = (await callRoute(kioskDeviceRoutes, "/api/devices")).json as { bound: { id: string; output?: unknown }[] };
    assert.deepEqual(listed.bound.map((b) => [b.id, b.output]), [["mac.sdi-1", output]]);
  });

  it("forgets what the device it displaces reported", async () => {
    await kioskDevicesStore.save([
      { id: "old.sdi-1", token: "t", outputId: "display-1", macs: [MAC], output },
    ]);
    recordHealth("old.sdi-1", REPORT, "decklink");
    assert.deepEqual(healthList().map((h) => h.deviceId), ["old.sdi-1"]);

    recordSeen({ id: "new.sdi-1", macs: ["02:aa:00:bb:11:dd"], hostname: "spare-mini", ip: "192.0.2.41", output });
    const r = await claim({ deviceId: "new.sdi-1", outputId: "display-1" });
    assert.equal(r.status, 200, r.body);
    assert.equal((r.json as { displaced: string | null }).displaced, "old.sdi-1");
    assert.deepEqual(healthList(), [], "a displaced output still showed its old health");
  });
});

// The redirect /enroll answers is built from the claim, so a claim names a screen
// that exists and the redirect never leaves this server. A real http.ServerResponse
// also throws on a line break in a header, so a stored id holding one answered 500
// on every enrolment; the harness copies headers and cannot throw, so these assert
// what is sent instead, and the 500 itself was driven against a running server.
describe("where a claim can send a screen", () => {
  const enroll = (id: string, token: string) =>
    callRoute(kioskDeviceRoutes, `/enroll?device=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}`);

  for (const outputId of ["/evil.example", "//evil.example", "nowhere"]) {
    it(`refuses outputId ${JSON.stringify(outputId)}, which names no screen, and stores nothing`, async () => {
      const r = await claim({ deviceId: "pi-a", outputId });
      assert.equal(r.status, 400, r.body);
      assert.deepEqual(await kioskDevicesStore.load(), [], "a refused claim was stored");
    });
  }

  it("sends a claimed screen to its display on this server", async () => {
    await enroll("pi-a", "fake-token-a");
    assert.equal((await claim({ deviceId: "pi-a", outputId: "display-1" })).status, 200);
    const r = await enroll("pi-a", "fake-token-a");
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, "/display-1?device=pi-a");
  });

  for (const [n, outputId] of ["/evil.example", "x\r\nSet-Cookie: a=b"].entries()) {
    const id = `pi-old-${n}`;
    it(`a binding already stored with outputId ${JSON.stringify(outputId)} gets the holding screen, is kept, and is logged once`, async (t) => {
      // A helper output, so the token-mismatch line has the chance to be wrong.
      await kioskDevicesStore.save([{ id, token: "fake-token-old", outputId, macs: [], output }]);
      const warn = t.mock.method(console, "warn", () => {});
      const log = t.mock.method(console, "log", () => {});
      for (let i = 0; i < 2; i++) {
        const r = await enroll(id, "fake-token-old");
        assert.equal(r.status, 200, `answered ${r.status} location ${JSON.stringify(r.headers.location)}`);
        assert.equal(r.headers.location, undefined);
      }
      assert.equal(warn.mock.calls.filter((c) => String(c.arguments[0]).includes(id)).length, 1);
      assert.deepEqual(log.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.includes("[output-helper]")), [], "the right token was logged as the wrong one");
      assert.equal((await kioskDevicesStore.load()).length, 1, "the binding was dropped");
    });
  }
});

// A release reloads every screen in the building, so one that released nothing
// must say so and reload nothing.
describe("releasing", () => {
  const releaseDevice = (deviceId: string) => callRoute(kioskDeviceRoutes, "/api/devices/release", { method: "POST", body: { deviceId } });

  it("an unknown device is 404, and no screen reloads", async (t) => {
    const refresh = t.mock.method(stageController, "refreshDisplays", () => {});
    const r = await releaseDevice("nobody-at-all");
    assert.equal(r.status, 404, r.body);
    assert.equal(refresh.mock.callCount(), 0, "every screen was told to reload for a release of nothing");
  });

  it("a bound device is released, and the screens reload", async (t) => {
    await kioskDevicesStore.save([{ id: "pi-r", token: "fake-token-r", outputId: "display-1", macs: [] }]);
    const refresh = t.mock.method(stageController, "refreshDisplays", () => {});
    const r = await releaseDevice("pi-r");
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(await kioskDevicesStore.load(), []);
    assert.equal(refresh.mock.callCount(), 1);
  });
});

// The id is held to what /enroll takes, so a binding it accepts can enrol; the
// label is shown on the screen's card, so it is one line.
describe("what a claim's id and label may be", () => {
  for (const [what, body] of [
    ["a device id longer than /enroll takes", { deviceId: "d".repeat(129), outputId: "display-1" }],
    ["a reserved device id", { deviceId: "__proto__", outputId: "display-1" }],
    ["a label longer than 128 characters", { deviceId: "pi-l", outputId: "display-1", label: "x".repeat(129) }],
    ["a label of two lines", { deviceId: "pi-l", outputId: "display-1", label: "line1\nline2" }],
    ["a label that is not text", { deviceId: "pi-l", outputId: "display-1", label: 5 }],
  ] as const) {
    it(`refuses ${what}, and stores nothing`, async () => {
      const r = await claim(body);
      assert.equal(r.status, 400, r.body);
      assert.deepEqual(await kioskDevicesStore.load(), []);
    });
  }

  it("keeps a one-line label", async () => {
    const r = await claim({ deviceId: "pi-l", outputId: "display-1", label: "Left wall" });
    assert.equal(r.status, 200, r.body);
    assert.equal((await kioskDevicesStore.load())[0]?.label, "Left wall");
  });
});
