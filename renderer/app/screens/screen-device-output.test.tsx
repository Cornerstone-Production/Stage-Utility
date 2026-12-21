// The strip under a screen's card, for a screen shown by one output of a Mac
// output helper: the Mac, the port and what it is sending, where a plain device
// says the box and its size.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { ok, stubFetchWithLog } from "../../test-fixtures/fetch-log.js";

const teardown = installRenderDom();

const { render, cleanup, screen, act, fireEvent, within } = await import("@testing-library/react");
const React = await import("react");
const { ScreenDevice } = await import("./screen-device.js");
const { TooltipProvider } = await import("../../components/ui/tooltip-provider.js");
const { ConfirmHost } = await import("../../components/ui/confirm-dialog.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const SDI = { kind: "decklink", name: "SDI 1 · Card A", port: "SDI 1" };
const HDMI = { kind: "display", name: "HDMI 1 · Monitor", port: "HDMI 1" };
const dev = (over: Record<string, unknown>) => ({
  id: "mac1.out-1", outputId: "display-1", macs: ["02:aa:00:bb:11:cc"], hostname: "booth-mini", ...over,
});

async function strip(bound: unknown[], videoMode?: string, health: unknown[] = []) {
  const calls: string[] = [];
  // By call, not by order: the page's live-event subscribe also POSTs, and under
  // load it can land before the request a test is about.
  const bodies = new Map<string, string>();
  const f = stubFetchWithLog((url, init) => {
    const call = `${init?.method ?? "GET"} ${url}`;
    calls.push(call);
    if (init?.body) bodies.set(call, String(init.body));
    return ok({ scanning: false, seen: [], matches: {}, bound, health });
  });
  render(
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(ScreenDevice, { outputId: "display-1", name: "Main stage left", videoMode }),
      React.createElement(ConfirmHost),
    ),
  );
  await act(async () => { await settle(); await settle(); });
  return { f, calls, bodies };
}

test("a DeckLink output reads Mac, port, and the mode it is set to", async () => {
  const { f } = await strip([dev({ output: SDI })], "1080p50");
  try {
    assert.ok(screen.getByText("booth-mini · SDI 1 · 1080p50"));
  } finally {
    f.restore();
  }
});

test("a DeckLink output with no mode chosen reads the house default", async () => {
  const { f } = await strip([dev({ output: SDI })]);
  try {
    assert.ok(screen.getByText("booth-mini · SDI 1 · 1080p59.94"));
  } finally {
    f.restore();
  }
});

test("a display reads Mac, port and the size it is driven at, and ignores a video mode", async () => {
  const { f } = await strip([dev({ output: HDMI, screen: { w: 1920, h: 1080 } })], "1080p50");
  try {
    assert.ok(screen.getByText("booth-mini · HDMI 1 · 1920 × 1080"));
  } finally {
    f.restore();
  }
});

test("a device that is not an output reads as it always did", async () => {
  const { f } = await strip([dev({ output: undefined, label: "Lobby box", screen: { w: 1280, h: 720 } })]);
  try {
    assert.ok(screen.getByText(/Lobby box/));
    assert.equal(screen.queryByText(/SDI/) !== null, false, "it is on screen");
    assert.ok(screen.getByText(/1280 × 720/));
  } finally {
    f.restore();
  }
});

test("Release from the strip asks, naming the device, and only then unbinds it", async () => {
  const { f, calls } = await strip([dev({ output: SDI })]);
  try {
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Release" })); await settle(); });
    const dialog = screen.getByRole("alertdialog");
    assert.match(dialog.textContent ?? "", /Release booth-mini\?/);
    assert.equal(calls.includes("POST /api/devices/release"), false, "released before the answer");
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "Release" })); await settle(); });
    assert.ok(calls.includes("POST /api/devices/release"), `no release was sent: ${calls.join(", ")}`);
  } finally {
    f.restore();
  }
});

test("Cancel on the strip's release keeps the binding", async () => {
  const { f, calls } = await strip([dev({ output: SDI })]);
  try {
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Release" })); await settle(); });
    await act(async () => { fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" })); await settle(); });
    assert.equal(calls.includes("POST /api/devices/release"), false, "Cancel released the device");
    assert.ok(screen.getByRole("button", { name: "Release" }), "the strip went");
  } finally {
    f.restore();
  }
});

test("an output's switch is named for its port, and flipping it asks the server", async () => {
  const { f, calls, bodies } = await strip([dev({ output: SDI })]);
  try {
    const sw = screen.getByRole("switch", { name: "Output on SDI 1" });
    assert.equal(sw.getAttribute("aria-checked"), "true");
    await act(async () => { fireEvent.click(sw); await settle(); });
    assert.ok(calls.includes("POST /api/devices/enabled"), `no switch was sent: ${calls.join(", ")}`);
    assert.deepEqual(JSON.parse(bodies.get("POST /api/devices/enabled")!), { deviceId: "mac1.out-1", enabled: false });
  } finally {
    f.restore();
  }
});

test("an output that is off reads off, and turning off until the Mac says so", async () => {
  const off = await strip([dev({ output: SDI, enabled: false })], undefined, [{ deviceId: "mac1.out-1", enabled: false }]);
  try {
    assert.equal(screen.getByRole("switch", { name: "Output on SDI 1" }).getAttribute("aria-checked"), "false");
    assert.ok(screen.getByText("Off on this Mac"));
  } finally {
    off.f.restore();
  }
  cleanup();
  const pending = await strip([dev({ output: SDI, enabled: false })], undefined, [{ deviceId: "mac1.out-1", enabled: true }]);
  try {
    assert.ok(screen.getByText("Turning off…"));
  } finally {
    pending.f.restore();
  }
});

test("a device that is not an output has no switch", async () => {
  const { f } = await strip([dev({ output: undefined, label: "Lobby box" })]);
  try {
    assert.equal(screen.queryByRole("switch"), null, "a Pi kiosk was given a switch that does nothing");
  } finally {
    f.restore();
  }
});
