// resi-object.test.tsx: a streaming object set to one Resi device or to Compact metrics,
// in the approved mockup's words, on a screen and on Home; and that one set to neither
// still draws the live state and never has the server read the devices.
//
// jsdom has no layout, so the size the tile is drawn at is not here.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import type { ResiDevicesDTO } from "@main/types/resi";
import type { LayoutObject, LayoutObjectConfig } from "@main/types/views";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { installRenderDom, resetClientCaches, settle } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { decoder, encoder } from "../test-fixtures/resi-devices.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, act } = await import("@testing-library/react");
const React = await import("react");
const { ObjectContent } = await import("./layout-renderer.js");
const { linesThatFit } = await import("./resi-object.js");
const { makeRenderCtx } = await import("./test-render-ctx.js");
after(teardown);

const NOW = Date.parse("2026-12-28T15:18:42.000Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const basalt = encoder({ id: "enc-basalt", name: "Basalt Encoder", site: "", state: "off-air", startedAt: null, mbps: 0, stream: null });

let account: ResiDevicesDTO;
let resi: { enabled: boolean; connection: string };
let answers = true;
const net = fakeNetwork({
  "GET /api/resi/devices": () => (answers ? account : reply(500, { error: "no" })),
  "GET /api/integrations": () => ({ descriptors: [], states: [{ id: "resi", message: null, config: {}, ...resi }] }),
});
beforeEach(() => {
  net.requests.length = 0;
  account = { rev: 1, connected: true, updatedAt: ago(0), devices: [encoder(), basalt, decoder()] };
  resi = { enabled: true, connection: "connected" };
  answers = true;
});
afterEach(async () => {
  cleanup();
  await resetClientCaches();
});

/** What the server answers before it has asked Resi anything, and with Resi switched off. */
const OFF: ResiDevicesDTO = { rev: 0, connected: false, updatedAt: null, devices: null };
const LIVE = { connected: true, live: true, startedAt: ago(5), detail: null };

async function draw(config: Record<string, unknown>, home = false): Promise<HTMLElement> {
  const o = { id: "o1", x: 0, y: 0, w: 0.2, h: 0.2, z: 1, style: {}, config: { type: "stream-status", platform: "resi", ...config } as LayoutObjectConfig } as LayoutObject;
  const { container } = render(React.createElement(ObjectContent, { o, ctx: makeRenderCtx({ home, interactive: home, now: NOW, resi: LIVE }) } as never));
  await act(settle);
  await act(settle);
  return container;
}
/** Every line the object draws, in order. */
const lines = (el: HTMLElement): string[] => [...el.querySelectorAll("p, span")].filter((n) => !n.querySelector("p, span:not(.font-mono)")).filter((n) => !n.parentElement?.closest("p:not(.flex), span:not(.flex)")).map((n) => (n.textContent ?? "").trim()).filter(Boolean);

const SLATE = { deviceId: "encoder:enc-slate" };
const BASALT = { deviceId: "encoder:enc-basalt" };
const QUILL = { deviceId: "decoder:ven-juniper" };
const compact = { appearance: "compact" };

describe("Compact metrics", () => {
  test("an encoder: its site, name, state, clock and two readings", async () => {
    assert.deepEqual(lines(await draw({ ...compact, ...SLATE })), ["Larkspur Hall", "Slate Encoder", "Live", "00:18:42", "Input format \u00b7 1080p59.94", "Bandwidth \u00b7 19.0 Mbps"]);
  });

  test("a decoder: no clock, and what it holds", async () => {
    assert.deepEqual(lines(await draw({ ...compact, ...QUILL })), ["Juniper Room", "Quill Decoder", "Playing", "Buffer \u00b7 25 s", "Bandwidth \u00b7 7.9 Mbps"]);
  });

  test("off air, with no site given: its kind, and no readings", async () => {
    assert.deepEqual(lines(await draw({ ...compact, ...BASALT })), ["Encoder", "Basalt Encoder", "Off air"]);
  });

  test("every problem it has, with its age where that says something", async () => {
    account.devices = [encoder({ inputPresent: false, problems: [{ kind: "no-input", since: ago(2) }, { kind: "missing-audio", since: ago(1), channels: 2, expected: 8 }] }, 2)];
    assert.deepEqual(lines(await draw({ ...compact, ...SLATE })).slice(4), ["Input format \u00b7 No signal", "Bandwidth \u00b7 19.0 Mbps", "No input signal", "Audio channels missing: 2 of 8"]);
    cleanup();
    await resetClientCaches();
    account.devices = [encoder({ state: "stopped-reporting", problems: [{ kind: "stopped-reporting", since: ago(12) }] })];
    assert.deepEqual(lines(await draw({ ...compact, ...SLATE })), ["Larkspur Hall", "Slate Encoder", "Stopped reporting", "Stopped reporting 12 min ago"]);
  });

  test("Any counts what is live, playing and in trouble", async () => {
    account.devices!.push(encoder({ id: "enc-flint", problems: [{ kind: "no-input", since: ago(1) }, { kind: "missing-audio", since: ago(1), channels: 2, expected: 8 }] }));
    assert.deepEqual(lines(await draw(compact)), ["Watched devices", "Resi", "Watching devices", "2 live", "1 playing", "1 problem"]);
  });

  test("Elapsed time off drops the clock", async () => {
    assert.equal(lines(await draw({ ...compact, ...SLATE, showElapsed: false })).includes("00:18:42"), false);
  });
});

describe("Status, for one device", () => {
  test("on a screen it is the streaming widget with the device's name", async () => {
    const live = await draw(SLATE);
    assert.equal(live.textContent, "Slate Encoder18:42Live");
    assert.match(live.innerHTML, /--green-9/);
    cleanup();
    const plain = await draw({ ...SLATE, fillWhenLive: false });
    assert.doesNotMatch(plain.innerHTML, /--green-9/);
    cleanup();
    assert.equal((await draw(BASALT)).textContent, "Basalt EncoderOff air");
    cleanup();
    assert.equal((await draw(QUILL)).textContent, "Quill DecoderPlaying");
  });

  test("on Home it is the three-line card", async () => {
    assert.equal((await draw({ type: "home-streaming", ...SLATE }, true)).textContent, "Slate EncoderLive18:42");
    cleanup();
    assert.equal((await draw({ type: "home-streaming", ...QUILL }, true)).textContent, "Quill DecoderPlayingJuniper Room");
  });

  test("one that has stopped reporting is amber, and never filled", async () => {
    account.devices = [encoder({ state: "stopped-reporting" })];
    const el = await draw(SLATE);
    assert.equal(el.textContent, "Slate EncoderStopped reporting");
    assert.match(el.innerHTML, /--color-warn-11/);
    assert.doesNotMatch(el.innerHTML, /--color-warn-9/);
  });
});

describe("with nothing to read", () => {
  test("not answered, unreachable and no longer watched are told apart", async () => {
    const at = async (appearance: string, change: Partial<ResiDevicesDTO>, deviceId = SLATE.deviceId) => {
      cleanup();
      await resetClientCaches();
      Object.assign(account, change);
      return (await draw({ appearance, deviceId })).textContent;
    };
    assert.equal(await at("status", { devices: null }), "Resi\u2014");
    assert.equal(await at("compact", {}), "Resi\u2014");
    const down = { connected: false, devices: [encoder({ state: "unknown", problems: [{ kind: "no-input", since: ago(9) }] })] };
    assert.equal(await at("status", down), "Slate EncoderOffline");
    assert.equal(await at("compact", {}), "Larkspur HallSlate EncoderResi unreachable", "an old problem or reading is still claimed");
    assert.equal(await at("status", { connected: true }, "encoder:gone"), "ResiDevice no longer watched");
    assert.equal(await at("compact", {}, "encoder:gone"), "ResiDevice no longer watched");
    // An encoder and a decoder are told apart by more than the id.
    assert.equal(await at("status", {}, "decoder:enc-slate"), "ResiDevice no longer watched");
  });
});

test("nothing is called an outage before Resi was asked, with it switched off, or when this page's own read failed", async () => {
  const both = async () => {
    const seen: (string | null)[] = [];
    for (const config of [{}, { hideWhenIdle: true }]) {
      cleanup();
      await resetClientCaches();
      seen.push((await draw({ ...compact, ...SLATE, ...config })).textContent);
    }
    return seen;
  };
  account = OFF;
  resi.connection = "connecting";
  assert.deepEqual(await both(), ["Resi\u2014", ""]);
  resi = { enabled: false, connection: "disconnected" };
  assert.deepEqual(await both(), ["ResiResi is not set up", ""]);
  resi.connection = "error"; // From before it was switched off.
  assert.deepEqual(await both(), ["ResiResi is not set up", ""]);
  cleanup();
  assert.equal((await draw(SLATE)).textContent, "ResiOffline");
  answers = false;
  resi = { enabled: true, connection: "connected" };
  assert.deepEqual(await both(), ["Resi\u2014", ""]);
});

test("the tile draws in the surface's ink, or the colour the operator gave it", async () => {
  // Inherited, it is the page's: near-black on a black editor canvas in the light theme.
  const name = [...(await draw({ ...compact, ...SLATE })).querySelectorAll("p")].find((p) => p.textContent === "Slate Encoder")!;
  assert.equal((name.parentElement as HTMLElement).style.color, "var(--readout-value-color, var(--color-fg))");
});

test("a short box drops the site, then the readings, and never a problem", () => {
  const at = (w: number, h: number, problems = 0) => linesThatFit({ w, h }, { site: true, metrics: true, problems });
  assert.deepEqual(at(340, 260), { site: true, metrics: true });
  assert.deepEqual(at(405, 119), { site: false, metrics: true });
  assert.deepEqual(at(405, 119, 1), { site: false, metrics: false });
  // No room for the readings, and enough for the site.
  assert.deepEqual(at(348, 108), { site: true, metrics: false });
  // Narrow enough to be small already.
  assert.deepEqual(at(150, 100), { site: true, metrics: true });
  assert.deepEqual(at(0, 0), { site: true, metrics: true });
});

describe("Hide when idle", () => {
  const hidden = async (config: Record<string, unknown>, home = false) => {
    cleanup();
    await resetClientCaches();
    return (await draw({ ...config, hideWhenIdle: true }, home)).textContent === "";
  };

  test("hides an idle widget and not a running one", async () => {
    assert.deepEqual([await hidden(BASALT), await hidden({ ...BASALT, ...compact }), await hidden(SLATE), await hidden({ ...QUILL, ...compact }), await hidden(compact)], [true, true, false, false, false]);
    account.devices = [basalt];
    assert.equal(await hidden(compact), true);
  });

  test("Compact metrics stays for a problem and for an outage; Status does not", async () => {
    account.devices = [encoder({ state: "stopped-reporting", problems: [{ kind: "stopped-reporting", since: ago(12) }] })];
    assert.deepEqual([await hidden({ ...SLATE, ...compact }), await hidden(compact), await hidden(SLATE)], [false, false, true]);
    account = OFF;
    resi.connection = "error";
    assert.deepEqual([await hidden({ ...SLATE, ...compact }), await hidden(compact), await hidden(SLATE)], [false, false, true]);
  });

  test("a device no longer watched is said, and Home hides nothing", async () => {
    assert.equal(await hidden({ deviceId: "encoder:gone" }), false);
    assert.equal(await hidden({ type: "home-streaming", ...BASALT, ...compact }, true), false);
  });
});

test("an object set to neither draws the live state as before, and has no device read", async () => {
  const plain = async (config: Record<string, unknown>, home = false) => {
    cleanup();
    return (await draw(config, home)).innerHTML;
  };
  const before = await plain({});
  assert.match(before, /Live/);
  assert.equal(await plain({ deviceId: "any", appearance: "status" }), before);
  // Left behind by a change of platform.
  const obs = await plain({ platform: "obs" });
  assert.equal(await plain({ platform: "obs", ...SLATE, ...compact }), obs);
  await plain({ type: "home-streaming" });
  assert.deepEqual(net.sent("GET /api/resi/devices"), []);

  await plain(SLATE);
  assert.equal(net.sent("GET /api/resi/devices").length, 1);
});
