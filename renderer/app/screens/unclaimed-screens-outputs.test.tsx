// The Screens page's "Not set up yet" list when a Mac running the output helper
// has been heard: one machine, one row per output, and what each row offers.
//
// Driven through the real component with a stand-in for the network, and clicked the way an
// operator clicks. Layout (the dashed card, the dimmed rows) is not asserted: jsdom
// loads no stylesheet, so that is checked in a browser.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";

const teardown = installRenderDom();

const { render, cleanup, screen, within, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { UnclaimedScreens } = await import("./unclaimed-screens.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const MAC = "02:aa:00:bb:11:cc";
const mac = (id: string, output: unknown, over: Record<string, unknown> = {}) => ({
  id, macs: [MAC], hostname: "booth-mini", os: "macOS 26", ip: "192.0.2.40", firstSeen: 1, lastSeen: 1, output, ...over,
});
const SDI = (n: number) => ({ kind: "decklink", name: `SDI ${n} · Card A`, port: `SDI ${n}` });
const HDMI = { kind: "display", name: "HDMI 1 · Monitor", port: "HDMI 1" };

const OUTPUTS = [
  { id: "display-1", name: "Main stage left", viewId: null, videoMode: "1080p50" },
  { id: "display-2", name: "Lobby", viewId: null },
];

const PAYLOAD = {
  scanning: true,
  seen: [
    mac("m.sdi-3", SDI(3)),
    mac("m.sdi-2", SDI(2)),
    mac("m.hdmi-1", HDMI, { screen: { w: 1920, h: 1080, mode: "1920x1080" } }),
    // A plain device on its own MAC, which keeps the list it has always had.
    { id: "pi-wall", macs: ["02:00:00:00:00:77"], hostname: "wall-pi", os: "Linux", ip: "192.0.2.60", firstSeen: 1, lastSeen: 1 },
  ],
  bound: [
    { id: "m.sdi-1", outputId: "display-1", macs: [MAC], hostname: "booth-mini", output: SDI(1) },
  ],
  matches: {},
  health: [],
};

async function mount(t: TestContext, payload: unknown, onSetUpNew: (d: unknown) => void = () => {}, connected: string[] = []) {
  const net = fakeNetwork(
    {
      // The listing as the server sends it, with what a payload here leaves out.
      "GET /api/devices": { updates: [], updatesListeningFor: null, ...(payload as object) },
      "GET /api/displays/presence": { connected, rev: 1, lastSeen: [] },
      // The page holds a scan open while it is on screen, and claims on the operator's word.
      "POST /api/devices/scan": { scanning: true },
      "POST /api/devices/claim": { ok: true, displaced: null, outputId: "display-2" },
    },
    t,
  );
  render(React.createElement(UnclaimedScreens, { outputs: OUTPUTS as never, onSetUpNew }));
  await act(async () => { await settle(); await settle(); });
  return net;
}

test("a Mac's outputs are one machine, said once, not one look-alike row each", async (t) => {
  await mount(t, PAYLOAD);
  assert.equal(screen.getAllByText("booth-mini").length, 1, "the Mac's name was repeated per output");
  assert.ok(screen.getByText("macOS 26 · 192.0.2.40"));
  // Every output, by its own name, displays before SDI ports.
  const names = ["HDMI 1 · Monitor", "SDI 1 · Card A", "SDI 2 · Card A", "SDI 3 · Card A"];
  const shown = [...document.querySelectorAll("b")].map((b) => b.textContent).filter((t) => names.includes(t ?? ""));
  assert.deepEqual(shown, names);
});

test("each output that is not set up offers both ways of setting it up, and a set-up one does not", async (t) => {
  await mount(t, PAYLOAD);
  // Three outputs waiting, plus the plain device: four of each.
  assert.equal(screen.getAllByRole("button", { name: "Set up as a new screen" }).length, 4);
  assert.equal(screen.getAllByText("Use for an existing screen…").length, 4);
  const sdi1 = screen.getByText("SDI 1 · Card A").parentElement!.parentElement!;
  assert.equal(within(sdi1).queryByRole("button", { name: "Set up as a new screen" }) !== null, false, "it is on screen");
});

test("an output already set up says which screen, and the mode it sends", async (t) => {
  await mount(t, PAYLOAD);
  assert.ok(screen.getByText(/Set up as .Main stage left. · 1080p50/), "the dimmed row did not name its screen and mode");
  assert.ok(screen.getByText("Offline"), "no page is showing it");
});

test("an output whose screen has a page open reads Showing, with nothing pushed", async (t) => {
  await mount(t, PAYLOAD, undefined, ["display-1"]);
  assert.ok(screen.getByText("Showing"));
});

test("says what each waiting output is", async (t) => {
  await mount(t, PAYLOAD);
  assert.equal(screen.getAllByText("Video output · 1080p59.94 until set").length, 2);
  assert.ok(screen.getByText("Built-in display · 1920 × 1080"));
});

test("a display's row has the refresh rate when the probe carries one, and none when it does not", async (t) => {
  const withRate = {
    ...PAYLOAD,
    seen: PAYLOAD.seen.map((d) => (d.id === "m.hdmi-1" ? { ...d, screen: { w: 0, h: 0, mode: "1920x1080@60" } } : d)),
  };
  await mount(t, withRate);
  assert.ok(screen.getByText("Built-in display · 1920 × 1080 · 60 Hz"));
});

test("the machine's header names the card its SDI ports are on, once", async (t) => {
  await mount(t, PAYLOAD);
  // Three SDI ports and one set up, all on one card; the header says so once.
  assert.equal(screen.getAllByText("Card A").length, 1, "the card was not named once in the header");
});

test("a device that is not an output keeps the hint, and a waiting output may carry it too", async (t) => {
  await mount(t, {
    ...PAYLOAD,
    bound: [...PAYLOAD.bound, { id: "mac-kiosk", outputId: "display-2", macs: [MAC], label: "Lobby box" }],
    matches: { "pi-wall": ["mac-kiosk"], "m.sdi-2": ["mac-kiosk"] },
  });
  assert.equal(screen.getAllByText("Looks like Lobby box — same MAC address.").length, 2);
});

test("setting an output up as a new screen hands over the device and the output's own name", async (t) => {
  const got: unknown[] = [];
  await mount(t, PAYLOAD, (d) => got.push(d));
  const row = screen.getByText("SDI 2 · Card A").parentElement!.parentElement!;
  await act(async () => { fireEvent.click(within(row).getByRole("button", { name: "Set up as a new screen" })); await settle(); });
  assert.deepEqual(got, [{ id: "m.sdi-2", hostname: "booth-mini", ip: "192.0.2.40", name: "SDI 2 · Card A" }]);
});

test("a plain device is named for its host, as ever", async (t) => {
  const got: unknown[] = [];
  await mount(t, PAYLOAD, (d) => got.push(d));
  const row = screen.getByText("wall-pi").parentElement!.parentElement!;
  await act(async () => { fireEvent.click(within(row).getByRole("button", { name: "Set up as a new screen" })); await settle(); });
  assert.deepEqual(got, [{ id: "pi-wall", hostname: "wall-pi", ip: "192.0.2.60", name: undefined }]);
});

test("using an output for an existing screen claims that output's device for that screen", async (t) => {
  const net = await mount(t, PAYLOAD);
  const row = screen.getByText("SDI 3 · Card A").parentElement!.parentElement!;
  const select = within(row).getByRole("combobox") as HTMLSelectElement;
  await act(async () => { fireEvent.change(select, { target: { value: "display-2" } }); await settle(); });
  const [claim] = net.sent("POST /api/devices/claim");
  assert.ok(claim, "choosing a screen never reached the server");
  assert.deepEqual(claim.body, { deviceId: "m.sdi-3", outputId: "display-2" });
});

test("each pair of actions is tied to the output it is for, so a screen reader can tell them apart", async (t) => {
  await mount(t, PAYLOAD);
  const row = screen.getByText("SDI 2 · Card A").parentElement!.parentElement!;
  const button = within(row).getByRole("button", { name: "Set up as a new screen" });
  const titleId = button.getAttribute("aria-describedby");
  assert.ok(titleId, "the button is described by nothing");
  assert.equal(document.getElementById(titleId)?.textContent, "SDI 2 · Card A");
});
