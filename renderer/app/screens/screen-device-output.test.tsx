// The strip under a screen's card, for a screen shown by one output of a Mac
// output helper: the Mac, the port and what it is sending, where a plain device
// says the box and its size.

import { strict as assert } from "node:assert";
import { after, beforeEach, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { installRenderDom, settle } from "../../test-dom.js";

const teardown = installRenderDom();

const { appProviders } = await import("../../test-fixtures/app-providers.js");
const { render, cleanup, screen, act, fireEvent, within } = await appProviders();
const React = await import("react");
const { ScreenDevice } = await import("./screen-device.js");

after(teardown);

/** What the listing answers: set by `strip`, for the test that is running. */
let listing: { bound: unknown[]; health: unknown[] };
const net = fakeNetwork({
  "GET /api/devices": () => ({ scanning: false, seen: [], matches: {}, bound: listing.bound, health: listing.health }),
  "POST /api/devices/release": { ok: true },
  "POST /api/devices/enabled": (req) => ({ ok: true, enabled: (req.body as { enabled: boolean }).enabled }),
});
beforeEach(() => {
  net.requests.length = 0;
});

const SDI = { kind: "decklink", name: "SDI 1 · Card A", port: "SDI 1" };
const HDMI = { kind: "display", name: "HDMI 1 · Monitor", port: "HDMI 1" };
const dev = (over: Record<string, unknown>) => ({
  id: "mac1.out-1", outputId: "display-1", macs: ["02:aa:00:bb:11:cc"], hostname: "booth-mini", ...over,
});

async function strip(bound: unknown[], videoMode?: string, health: unknown[] = []) {
  listing = { bound, health };
  render(React.createElement(ScreenDevice, { outputId: "display-1", name: "Main stage left", videoMode }));
  await act(async () => { await settle(); await settle(); });
}

/** Was `route` asked for? By call, not by order: the page's live-event subscribe also POSTs,
 *  and under load it can land before the request a test is about. */
const sent = (route: string) => net.sent(route).length > 0;
/** Every request, as "METHOD /path", for a failure message. */
const calls = () => net.requests.map((r) => `${r.method} ${r.path}`).join(", ");

test("a DeckLink output reads Mac, port, and the mode it is set to", async () => {
  await strip([dev({ output: SDI })], "1080p50");
  assert.ok(screen.getByText("booth-mini · SDI 1 · 1080p50"));
});

test("a DeckLink output with no mode chosen reads the house default", async () => {
  await strip([dev({ output: SDI })]);
  assert.ok(screen.getByText("booth-mini · SDI 1 · 1080p59.94"));
});

test("a display reads Mac, port and the size it is driven at, and ignores a video mode", async () => {
  await strip([dev({ output: HDMI, screen: { w: 1920, h: 1080 } })], "1080p50");
  assert.ok(screen.getByText("booth-mini · HDMI 1 · 1920 × 1080"));
});

test("a device that is not an output reads as it always did", async () => {
  await strip([dev({ output: undefined, label: "Lobby box", screen: { w: 1280, h: 720 } })]);
  assert.ok(screen.getByText(/Lobby box/));
  assert.equal(screen.queryByText(/SDI/) !== null, false, "it is on screen");
  assert.ok(screen.getByText(/1280 × 720/));
});

test("Release from the strip asks, naming the device, and only then unbinds it", async () => {
  await strip([dev({ output: SDI })]);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Release" })); await settle(); });
  const dialog = screen.getByRole("alertdialog");
  assert.match(dialog.textContent ?? "", /Release booth-mini\?/);
  assert.equal(sent("POST /api/devices/release"), false, "released before the answer");
  await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "Release" })); await settle(); });
  assert.ok(sent("POST /api/devices/release"), `no release was sent: ${calls()}`);
});

test("Cancel on the strip's release keeps the binding", async () => {
  await strip([dev({ output: SDI })]);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Release" })); await settle(); });
  await act(async () => { fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" })); await settle(); });
  assert.equal(sent("POST /api/devices/release"), false, "Cancel released the device");
  assert.ok(screen.getByRole("button", { name: "Release" }), "the strip went");
});

test("an output's switch is named for its port, and flipping it asks the server", async () => {
  await strip([dev({ output: SDI })]);
  const sw = screen.getByRole("switch", { name: "Output on SDI 1" });
  assert.equal(sw.getAttribute("aria-checked"), "true");
  await act(async () => { fireEvent.click(sw); await settle(); });
  assert.ok(sent("POST /api/devices/enabled"), `no switch was sent: ${calls()}`);
  assert.deepEqual(net.sent("POST /api/devices/enabled")[0]!.body, { deviceId: "mac1.out-1", enabled: false });
});

test("an output that is off reads off, and turning off until the Mac says so", async () => {
  await strip([dev({ output: SDI, enabled: false })], undefined, [{ deviceId: "mac1.out-1", enabled: false }]);
  assert.equal(screen.getByRole("switch", { name: "Output on SDI 1" }).getAttribute("aria-checked"), "false");
  assert.ok(screen.getByText("Off on this Mac"));
  cleanup();
  await strip([dev({ output: SDI, enabled: false })], undefined, [{ deviceId: "mac1.out-1", enabled: true }]);
  assert.ok(screen.getByText("Turning off…"));
});

test("a device that is not an output has no switch", async () => {
  await strip([dev({ output: undefined, label: "Lobby box" })]);
  assert.equal(screen.queryByRole("switch"), null, "a Pi kiosk was given a switch that does nothing");
});
