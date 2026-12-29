// The per-device readings, driven through the real poll against a fake Resi: what is
// asked for and when, and what a failed answer leaves on the page.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, type TestContext } from "node:test";
import { fakeNetwork, reply, type FakeNetwork } from "./fixtures/fake-network.js";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import type { ResiDevicesDTO, ResiFeedDevice, ResiFeedsDTO, ResiEncoderDevice, ResiWatch } from "../types/resi.js";

tempDataDir("stage-utility-resi-devices-");

const broadcaster = await import("./broadcaster.js");
const { resiService } = await import("./resi-service.js");
const { resiDevices } = await import("./resi-devices.js");
const { resiFeeds } = await import("./resi-feeds.js");
const { serviceWindow } = await import("./service-window.js");
const { resiHistory } = await import("./resi-history-store.js");

const inner = resiService as unknown as { connect(): Promise<void>; clearReconnect(): void };
const scheduler = resiService as unknown as { scheduleIn(ms: number, run?: unknown): void };

const V3 = "https://central.resi.io/api/v3";
const CUSTOMER = `${V3}/customers/c1`;
const STATUS = `GET ${CUSTOMER}/encoders/status?wide`;
const EVENTS = `GET ${CUSTOMER}/events`;
const DECODERS = `GET ${CUSTOMER}/venuedecoders`;
const TELEMETRY = "GET https://status.resi.io/api/v1/customers/c1/encoders/:id";
const INPUTS = "GET https://status.resi.io/api/v1/customers/c1/encoders/:id/minimum/option";
const MANIFEST = "GET https://resi.media/bucket/:stream/Manifest.mpd";

const WATCH: ResiWatch = {
  encoderMode: "selected",
  devices: [
    { kind: "encoder", id: "slate", name: "Slate Encoder", site: "Larkspur Hall" },
    { kind: "encoder", id: "basalt", name: "", site: "" },
    { kind: "decoder", id: "juniper", name: "Quill Decoder", site: "Juniper Room" },
    { kind: "decoder", id: "alder", name: "", site: "" },
  ],
};

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const MIN = 60_000;

/** What the fake Resi says. Each test changes what it is about. */
let resi: ReturnType<typeof calm>;
function calm() {
  return {
    status: (): unknown => [
      { uuid: "slate", status: "started", operationalState: "start", lastUpdate: iso(5_000) },
      { uuid: "basalt", status: "stopped", operationalState: "stop", lastUpdate: iso(5_000) },
      { uuid: "unwatched", status: "started", operationalState: "start", lastUpdate: iso(5_000) },
    ],
    events: (): unknown => [
      { uuid: "event-1", name: "Morning service", encoderId: "slate", encoderName: "slate", startTime: iso(20 * MIN), stopAfter: iso(-60 * MIN), cloudUrl: "//resi.media/bucket/wide/Manifest.mpd" },
      { uuid: "event-0", name: "Last week", encoderId: "basalt", encoderName: "Basalt Encoder", startTime: iso(7 * 24 * 60 * MIN), stopAfter: iso(7 * 23 * 60 * MIN), cloudUrl: "//resi.media/bucket/old/Manifest.mpd" },
    ],
    telemetry: (_id?: string): unknown => ({ currentEventId: "event-1", averageBandwidth: 19, videoInputSource: "SDI", encoderVersion: "6.14.2", nics: [{ up: true, mac: "02:00:00:00:00:01" }] }),
    inputs: (): unknown => ({ lastUpdate: iso(5_000), captureCardList: [{ formats: [{ available: true, description: "1920x1080 at 60000/1001 fps (progressive)" }] }] }),
    decoders: (): unknown => [
      { venue: { uuid: "juniper", userName: "Juniper" }, decoderStatus: { status: "playing", eventName: "Morning service", position: "00:10:00", buffer: "00:10:25", averageBandwidth: 7.9 } },
      { venue: { uuid: "alder", userName: "Alder Room" }, decoderStatus: { status: "playing", eventName: "Something else" } },
    ],
    manifest: (): unknown => new Response(manifest(8)),
  };
}

function manifest(channels: number): string {
  return `<MPD><Period><AdaptationSet mimeType="video/mp4" codecs="hev1.1" width="1920" height="1080" frameRate="60000/1001"><Representation bandwidth="6000000"/></AdaptationSet>${
    channels ? `<AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2"><AudioChannelConfiguration value="${channels}"/><Representation bandwidth="1024000"/></AdaptationSet>` : ""
  }</Period></MPD>`;
}

function fakeResi(t: TestContext, more: Record<string, unknown> = {}): FakeNetwork {
  return fakeNetwork(
    {
      [`POST ${V3}/auth/token`]: { access_token: "t", expires_in: 86_400 },
      "GET https://central.resi.io/api_v2.svc/users/me": { customerId: "c1" },
      [STATUS]: () => resi.status(),
      [EVENTS]: () => resi.events(),
      [DECODERS]: () => resi.decoders(),
      [TELEMETRY]: (req: { path: string }) => resi.telemetry(req.path.split("/").at(-1)),
      [INPUTS]: () => resi.inputs(),
      [MANIFEST]: () => resi.manifest(),
      ...more,
    },
    t,
  );
}

/** No watched encoder is streaming. */
function offAir(): void {
  resi.status = () => ["slate", "basalt"].map((uuid) => ({ uuid, status: "stopped", operationalState: "stop", lastUpdate: iso(5_000) }));
}

let named = true;
/** A screen is showing a video feed of a device. */
let showing = false;
let account = 0;

beforeEach(() => {
  resi = calm();
  named = true;
  showing = false;
  // Between services: the next window is known, and far off.
  serviceWindow.setWindows([{ open: Date.now() + 1_000 * MIN, close: Date.now() + 1_100 * MIN }]);
  broadcaster.setSubscriberCheck(() => false);
  broadcaster.setNamedSubscriberCheck((channel) => (named && channel === "resi:devices") || (showing && channel === "resi:feeds"));
});
afterEach(() => resiService.stop());

async function settle(): Promise<void> {
  for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
}
async function start(watch: ResiWatch = WATCH): Promise<ResiDevicesDTO> {
  resiService.configure(`user${++account}@example.invalid`, "pw", watch);
  await settle();
  return resiDevices.getLatest();
}
async function again(): Promise<ResiDevicesDTO> {
  inner.clearReconnect();
  await inner.connect();
  await settle();
  return resiDevices.getLatest();
}
const encoder = (dto: ResiDevicesDTO, id = "slate") => dto.devices!.find((d): d is ResiEncoderDevice => d.kind === "encoder" && d.id === id)!;
const device = (dto: ResiDevicesDTO, id: string) => dto.devices!.find((d) => d.id === id)!;

describe("what is asked for", () => {
  test("nobody reading details, off air: exactly the requests the live readout makes", async (t) => {
    const net = fakeResi(t);
    named = false;
    offAir();
    await start();
    await again();
    const dto = await again();
    assert.deepEqual(net.requests.map((r) => r.route), [`POST ${V3}/auth/token`, "GET https://central.resi.io/api_v2.svc/users/me", STATUS, EVENTS, STATUS, STATUS]);
    assert.equal(dto.devices, null);
  });

  test("a client with no filter, which counts as wanting every channel, starts no detail reads", async (t) => {
    const net = fakeResi(t);
    named = false;
    broadcaster.setSubscriberCheck(() => true);
    offAir();
    await start();
    assert.equal(net.sent(TELEMETRY).length + net.sent(DECODERS).length + net.sent(MANIFEST).length, 0);
  });

  test("each watched encoder once, the decoder list once, a shared stream once, and nothing unwatched", async (t) => {
    const net = fakeResi(t);
    await start();
    assert.deepEqual(net.sent(TELEMETRY).map((r) => r.path.split("/").at(-1)), ["slate", "basalt"]);
    assert.equal(net.sent(INPUTS).length, 2);
    assert.equal(net.sent(DECODERS).length, 1);
    assert.equal(net.sent(MANIFEST).length, 1, "the encoder's stream and the decoder playing it are one manifest");
    assert.equal(net.sent(MANIFEST)[0]!.headers.get("Authorization"), null, "Resi's token went to its media host");
  });

  test("an encoder that is off air is read once a minute, a live one on every poll", async (t) => {
    const net = fakeResi(t);
    await start();
    await again();
    assert.deepEqual(net.sent(TELEMETRY).map((r) => r.path.split("/").at(-1)), ["slate", "basalt", "slate"]);
  });

  test("no watched decoder: the decoder list is not read", async (t) => {
    const net = fakeResi(t);
    await start({ encoderMode: "all", devices: [] });
    assert.equal(net.sent(DECODERS).length, 0);
  });

  test("a manifest is read only from Resi's own media host, and no redirect is followed", async (t) => {
    const net = fakeResi(t);
    await start();
    assert.equal(net.sent(MANIFEST)[0]!.init?.redirect, "error");
    net.requests.length = 0;
    resi.events = () => [{ uuid: "event-1", encoderId: "slate", startTime: iso(MIN), stopAfter: iso(-MIN), cloudUrl: "//elsewhere.example/Manifest.mpd" }];
    (resiService as unknown as { client: { eventsFetchedAt: number } }).client.eventsFetchedAt = 0;
    const dto = await again();
    assert.deepEqual(net.requests.filter((r) => !r.url.includes("resi.io")), []);
    assert.equal(encoder(dto).stream, null);
  });
});

describe("history, with nobody looking", () => {
  let days = 0;
  /** A clock the test moves, on a day of its own, and the wait each poll chose. */
  function clocked(t: TestContext) {
    named = false;
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-03-08T15:00:00.000Z") + ++days * 24 * 60 * MIN });
    const waits: number[] = [];
    const real = scheduler.scheduleIn.bind(resiService);
    t.mock.method(scheduler, "scheduleIn", (ms: number, run?: unknown) => {
      waits.push(ms);
      real(ms, run);
    });
    return { waits, after: (ms: number) => (t.mock.timers.tick(ms), again()) };
  }
  const recorded = async (id: string) => (await resiHistory.read(60)).devices.find((d) => d.id === id)?.samples.length ?? 0;

  test("while an encoder is live: a poll a minute, each one read and kept", async (t) => {
    const net = fakeResi(t);
    const { waits, after } = clocked(t);
    await start();
    await after(MIN);
    assert.deepEqual(waits, [MIN, MIN]);
    assert.equal(net.sent(DECODERS).length, 2);
    assert.equal(await recorded("slate"), 2);
    assert.equal(await recorded("juniper"), 2);
  });

  test("while a screen shows only the live readout: its polls stay at 15 seconds, the readings at a minute", async (t) => {
    const net = fakeResi(t);
    const { waits, after } = clocked(t);
    broadcaster.setSubscriberCheck((channel) => channel === "resi:status");
    await start();
    assert.ok((await after(15_000)).devices, "the readings were let go between two samples");
    for (let i = 0; i < 3; i++) await after(15_000);
    assert.deepEqual([...new Set(waits)], [15_000]);
    assert.equal(net.sent(DECODERS).length, 2);
    assert.equal(await recorded("slate"), 2);
  });

  test("while a page shows the devices: read every 15 seconds, kept once a minute", async (t) => {
    const net = fakeResi(t);
    const { after } = clocked(t);
    named = true;
    await start();
    for (let i = 0; i < 4; i++) await after(15_000);
    assert.equal(net.sent(DECODERS).length, 5);
    assert.equal(await recorded("slate"), 2);
  });

  test("a decoder still playing after the encoders stop is followed to its end, through a list that fails", async (t) => {
    const net = fakeResi(t);
    recordConsole(t);
    const { waits, after } = clocked(t);
    await start();
    offAir();
    const playing = resi.decoders;
    resi.decoders = () => reply(500, {});
    await after(MIN);
    resi.decoders = playing;
    await after(MIN);
    assert.equal(await recorded("juniper"), 2);
    resi.decoders = () => [];
    await after(MIN);
    net.requests.length = 0;
    await after(MIN);
    await after(2 * MIN);
    assert.deepEqual(waits, [MIN, MIN, MIN, MIN, 2 * MIN, 2 * MIN]);
    assert.equal(net.sent(DECODERS).length, 0);
    assert.equal(resiDevices.getLatest().devices, null);
  });

  test("a page that closes part way through a minute costs the history nothing", async (t) => {
    fakeResi(t);
    const { waits, after } = clocked(t);
    named = true;
    await start();
    await after(15_000);
    named = false;
    await after(15_000);
    assert.deepEqual(waits, [15_000, 15_000, 30_000]);
    await after(30_000);
    assert.equal(await recorded("slate"), 2);
  });

  test("an encoder nobody watches being live starts nothing", async (t) => {
    const net = fakeResi(t);
    const { waits } = clocked(t);
    const rows = resi.status() as { uuid: string }[];
    resi.status = () => rows.filter((r) => r.uuid !== "slate");
    await start();
    assert.deepEqual(waits, [2 * MIN]);
    assert.equal(net.sent(DECODERS).length, 0);
  });

  describe("a decoder that starts with no encoder live", () => {
    const inWindow = () => serviceWindow.setWindows([{ open: Date.now() - MIN, close: Date.now() + 100 * MIN }]);
    const idle = () => [{ venue: { uuid: "juniper" }, decoderStatus: { status: "stopped" } }, { venue: { uuid: "unwatched" }, decoderStatus: { status: "playing" } }];

    test("around a service: the list alone is read once a minute, and it is recorded from the next", async (t) => {
      const net = fakeResi(t);
      const { waits, after } = clocked(t);
      inWindow();
      offAir();
      const playing = resi.decoders;
      resi.decoders = idle;
      await start();
      await after(MIN);
      assert.deepEqual([net.sent(DECODERS).length, net.sent(TELEMETRY).length, await recorded("juniper")], [2, 0, 0]);
      resi.decoders = playing;
      await after(MIN);
      await after(MIN);
      assert.deepEqual(waits, [MIN, MIN, MIN, MIN]);
      assert.equal(await recorded("juniper"), 1);
    });

    test("while a screen polls every 15 seconds, the list is still read once a minute", async (t) => {
      const net = fakeResi(t);
      const { after } = clocked(t);
      inWindow();
      offAir();
      resi.decoders = idle;
      broadcaster.setSubscriberCheck((channel) => channel === "resi:status");
      await start();
      for (let i = 0; i < 4; i++) await after(15_000);
      assert.equal(net.sent(DECODERS).length, 2);
    });

    test("with no schedule known, as around a service", async (t) => {
      const net = fakeResi(t);
      clocked(t);
      serviceWindow.setWindows([]);
      offAir();
      resi.decoders = idle;
      await start();
      assert.equal(net.sent(DECODERS).length, 1);
    });

    test("no decoder watched: nothing is read for it", async (t) => {
      const net = fakeResi(t);
      const { waits } = clocked(t);
      inWindow();
      offAir();
      await start({ ...WATCH, devices: WATCH.devices.slice(0, 2) });
      assert.deepEqual([waits, net.sent(DECODERS).length], [[2 * MIN], 0]);
    });
  });

  test("a decoder list that never reads again ends it after ten minutes", async (t) => {
    fakeResi(t);
    recordConsole(t);
    const { waits, after } = clocked(t);
    await start();
    offAir();
    resi.decoders = () => reply(403, {});
    for (let i = 0; i < 10; i++) await after(MIN);
    assert.deepEqual(waits.slice(-2), [MIN, 2 * MIN]);
  });

  test("a decoder playing on one account is nothing to the next", async (t) => {
    const net = fakeResi(t);
    clocked(t);
    await start();
    offAir();
    t.mock.timers.tick(MIN);
    net.requests.length = 0;
    await start();
    assert.equal(net.sent(DECODERS).length, 0);
  });

  test("an encoder that stops takes its problem with it", async (t) => {
    fakeResi(t);
    const { after } = clocked(t);
    const said = recordConsole(t);
    const watch: ResiWatch = { ...WATCH, devices: WATCH.devices.slice(0, 1) };
    resi.inputs = () => ({ lastUpdate: iso(5_000), captureCardList: [{ formats: [{ available: false, description: "" }] }] });
    const live = resi.status;
    await start(watch);
    offAir();
    await after(MIN);
    resi.status = live;
    await after(MIN);
    assert.deepEqual(said.text("log", "warn").filter((l) => l.includes("input signal")), [
      "[resi] Slate Encoder: no input signal",
      "[resi] Slate Encoder: no longer waiting for an input signal, the encoder stopped",
      "[resi] Slate Encoder: no input signal",
    ]);
  });

  test("a page opened between two readings does not wait for the next", async (t) => {
    const net = fakeResi(t);
    named = false;
    await start();
    named = true;
    broadcaster.subscriptionsChanged();
    await new Promise((r) => setTimeout(r, 5));
    await settle();
    assert.equal(net.sent(DECODERS).length, 2);
  });

  test("saving the settings does not end it, switching Resi off does", async (t) => {
    fakeResi(t);
    named = false;
    await start();
    const said = recordConsole(t);
    const history = () => said.text("log").filter((l) => l.startsWith("[resi] history"));
    resiService.configure(`user${account}@example.invalid`, "pw", { ...WATCH, devices: WATCH.devices.slice(0, 1) });
    await settle();
    assert.deepEqual(history(), []);
    resiService.stop();
    assert.deepEqual(history(), ["[resi] history: recording stopped"]);
  });
});

describe("opening the page", () => {
  test("a poll waiting out its slow interval reads at once", async (t) => {
    const net = fakeResi(t);
    named = false;
    offAir();
    await start();
    named = true;
    broadcaster.subscriptionsChanged();
    await new Promise((r) => setTimeout(r, 5));
    await settle();
    assert.equal(net.sent(TELEMETRY).length, 2);
    broadcaster.subscriptionsChanged();
    await new Promise((r) => setTimeout(r, 5));
    await settle();
    assert.equal(net.sent(STATUS).length, 2, "a second page opening read again");
  });

  test("a rule that uses the readings, once it is turned on, does the same", async (t) => {
    const { automationEngine } = await import("./automation-engine.js");
    const net = fakeResi(t);
    named = false;
    offAir();
    await start();
    const rule = await automationEngine.addRule({ name: "Input lost", enabled: true, trigger: { id: "resi.input-lost", params: {} }, conditions: [], action: { id: "log.message", params: { message: "x" } }, cooldownSec: 0, oncePerService: false });
    await new Promise((r) => setTimeout(r, 5));
    await settle();
    assert.equal(net.sent(TELEMETRY).length, 2);
    await automationEngine.removeRule(rule.id);
  });

  test("a poll backing off from an outage keeps its interval", async (t) => {
    const net = fakeResi(t);
    recordConsole(t);
    named = false;
    resi.status = () => reply(500, {});
    await start();
    named = true;
    broadcaster.subscriptionsChanged();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(net.sent(STATUS).length, 1);
  });
});

describe("what the page is given", () => {
  test("every device in the order it was chosen, with its readings", async (t) => {
    fakeResi(t);
    const dto = await start();
    assert.equal(dto.connected, true);
    assert.deepEqual(dto.devices!.map((d) => [d.kind, d.name, d.site, d.state]), [
      ["encoder", "Slate Encoder", "Larkspur Hall", "live"],
      ["encoder", "Basalt Encoder", "", "off-air"],
      ["decoder", "Quill Decoder", "Juniper Room", "playing"],
      ["decoder", "Alder Room", "", "playing"],
    ]);
    const slate = encoder(dto);
    assert.equal(slate.mbps, 19);
    assert.equal(slate.inputFormat, "1080p59.94");
    assert.equal(slate.stream?.audio?.channels, 8);
    assert.ok(slate.startedAt);
    assert.equal(encoder(dto, "basalt").startedAt, null);
    assert.equal(encoder(dto, "basalt").stream, null);
    assert.equal(device(dto, "juniper").stream?.audio?.channels, 8, "a decoder's stream is the event it names");
    assert.equal(device(dto, "alder").stream, null, "no running event has that name");
  });

  test("nothing in it is an address, a MAC or a manifest", async (t) => {
    fakeResi(t);
    assert.doesNotMatch(JSON.stringify(await start()), /02:00|resi\.media|https?:/);
  });

  test("an event name two streams share matches neither", async (t) => {
    fakeResi(t);
    const rows = resi.events() as object[];
    resi.events = () => [...rows, { ...rows[0], uuid: "event-2", encoderId: "unwatched" }];
    assert.equal(device(await start(), "juniper").stream, null);
  });

  test("an encoder that stopped reporting keeps its name, and none of its readings", async (t) => {
    fakeResi(t);
    recordConsole(t);
    resi.events = () => [];
    resi.telemetry = () => ({ encoderName: "Basalt Encoder", averageBandwidth: 19 });
    resi.status = () => [{ uuid: "basalt", status: "started", operationalState: "start", lastUpdate: iso(11 * MIN) }];
    const basalt = encoder(await start(), "basalt");
    assert.deepEqual([basalt.name, basalt.state, basalt.mbps], ["Basalt Encoder", "stopped-reporting", null]);
  });

  test("a watched device Resi does not list, or that has no name, is still there", async (t) => {
    fakeResi(t);
    resi.events = () => [];
    resi.decoders = () => [];
    resi.status = () => [{ uuid: "slate" }];
    const dto = await start();
    assert.deepEqual(dto.devices!.map((d) => [d.name, d.state]), [["Slate Encoder", "off-air"], ["Encoder 2", "unknown"], ["Quill Decoder", "unknown"], ["Decoder 2", "unknown"]]);
  });
});

describe("when a read fails", () => {
  test("telemetry: the encoder is still live, its readings are dashes, and it is said once", async (t) => {
    fakeResi(t);
    const said = recordConsole(t);
    resi.telemetry = () => reply(500, {});
    const slate = encoder(await start());
    await again();
    assert.equal(slate.state, "live");
    assert.equal(slate.mbps, null);
    assert.equal(slate.inputPresent, true, "the read that worked is kept");
    assert.deepEqual(said.text("warn"), ["[resi] encoder readings unavailable (Resi returned HTTP 500)"]);
  });

  test("the decoder list: decoders are unknown, encoders and the live readout are not", async (t) => {
    fakeResi(t);
    recordConsole(t);
    resi.decoders = () => ({ message: "moved" });
    const dto = await start();
    assert.equal(device(dto, "juniper").state, "unknown");
    assert.equal(encoder(dto).state, "live");
    assert.equal(resiService.getLatest().live, true);
  });

  test("a manifest too large to be one is not read to the end", async (t) => {
    fakeResi(t);
    const said = recordConsole(t);
    resi.manifest = () => new Response("x".repeat(3 * 1024 * 1024));
    assert.equal(encoder(await start()).stream, null);
    assert.deepEqual(said.text("warn"), ["[resi] stream details unavailable (Resi's stream manifest was too large to read)"]);
  });

  test("Resi out of reach: the devices stay, every reading goes", async (t) => {
    fakeResi(t);
    recordConsole(t);
    await start();
    resi.status = () => reply(503, {});
    const dto = await again();
    assert.equal(dto.connected, false);
    assert.deepEqual(dto.devices!.map((d) => [d.name, d.state, d.mbps, d.stream]), [
      ["Slate Encoder", "unknown", null, null],
      ["Basalt Encoder", "unknown", null, null],
      ["Quill Decoder", "unknown", null, null],
      ["Alder Room", "unknown", null, null],
    ]);
    assert.equal(encoder(dto).startedAt, null);
  });

  test("a detail read that hangs does not hold up the live state, or start a second one", async (t) => {
    const net = fakeResi(t);
    resi.telemetry = () => new Promise(() => {});
    await start();
    resi.status = () => [{ uuid: "slate", status: "stopped", operationalState: "stop", lastUpdate: iso(0) }];
    inner.clearReconnect();
    void inner.connect();
    await settle();
    assert.equal(resiService.getLatest().live, false);
    assert.equal(net.sent(TELEMETRY).length, 2);
  });

  test("a hung read that answers after Resi went out of reach shows nothing", async (t) => {
    fakeResi(t);
    recordConsole(t);
    let release!: () => void;
    resi.telemetry = () => new Promise((r) => (release = () => r({})));
    await start({ encoderMode: "selected", devices: [{ kind: "encoder", id: "slate", name: "", site: "" }] });
    resi.status = () => reply(503, {});
    inner.clearReconnect();
    await inner.connect();
    release();
    await settle();
    assert.equal(resiDevices.getLatest().connected, false);
  });

  test("a sign-in Resi refuses later is dropped, and the next read signs in again", async (t) => {
    const net = fakeResi(t);
    recordConsole(t);
    await start();
    resi.status = () => reply(401, {});
    await again();
    resi.status = calm().status;
    assert.equal((await again()).connected, true);
    assert.equal(net.sent(`POST ${V3}/auth/token`).length, 2);
  });

  test("an account replaced while its read is out shows nothing of the old one", async (t) => {
    fakeResi(t);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    resi.telemetry = () => held.then(() => ({ averageBandwidth: 99 }));
    await start();
    resi.telemetry = () => ({ averageBandwidth: 1 });
    resi.status = () => [];
    await start({ encoderMode: "all", devices: [] });
    release();
    await settle();
    assert.deepEqual(resiDevices.getLatest().devices, []);
  });
});

describe("a problem", () => {
  test("outlives a save of the same account: an encoder renamed while its alert is up keeps it", async (t) => {
    fakeResi(t);
    recordConsole(t);
    await start();
    resi.manifest = () => new Response(manifest(2));
    await again();
    const [problem] = encoder(await again()).problems;
    assert.equal(problem?.kind, "missing-audio");
    const seen: unknown[] = [];
    broadcaster.addBroadcastListener((channel, payload) => void (channel === "resi:devices" && seen.push((payload as ResiDevicesDTO).devices)));
    const devices = WATCH.devices.map((d) => ({ ...d, name: "Renamed" }));
    resiService.configure(`user${account}@example.invalid`, "pw", { ...WATCH, devices });
    await settle();
    const slate = encoder(resiDevices.getLatest());
    assert.deepEqual([slate.name, slate.problems], ["Renamed", [problem]]);
    assert.ok(seen.length > 0 && !seen.includes(null), "a rule comparing two reads saw none between them");
  });

  test("does not outlive the account, or Resi being switched off", async (t) => {
    fakeResi(t);
    recordConsole(t);
    resi.inputs = () => ({ lastUpdate: iso(0), captureCardList: [{ formats: [{ available: false }] }] });
    assert.equal(encoder(await start()).problems.length, 1);
    resi.inputs = () => ({});
    assert.deepEqual(encoder(await start()).problems, []);
  });
});

const ask = async (query: string) => {
  const { statusRoutes } = await import("./routes/status-routes.js");
  const { callRoute } = await import("./routes/route-harness.js");
  return callRoute(statusRoutes, `/api/resi/playback?${query}`);
};

describe("where a stream can be played", () => {
  const both = { dash: "https://resi.media/bucket/wide/Manifest.mpd", hls: "https://resi.media/bucket/wide/Manifest.m3u8" };

  test("an encoder's running broadcast, and the decoder playing it", async (t) => {
    fakeResi(t);
    const [running, old] = resi.events() as object[];
    resi.events = () => [{ ...running, hlsUrl: "//resi.media/bucket/wide/Manifest.m3u8" }, old];
    await start();
    assert.deepEqual((await ask("kind=encoder&id=slate")).json, both);
    assert.deepEqual((await ask("kind=decoder&id=juniper")).json, both);
    for (const none of ["kind=encoder&id=basalt", "kind=decoder&id=alder", "kind=encoder&id=unwatched", "kind=encoder&id=juniper", "kind=encoder"]) assert.equal((await ask(none)).status, 404, none);
    assert.equal((await ask("kind=screen&id=slate")).status, 400);
    resiService.stop();
    assert.equal((await ask("kind=encoder&id=slate")).status, 404);
  });

  test("only on Resi's own media host", async (t) => {
    fakeResi(t);
    const [running] = resi.events() as object[];
    resi.events = () => [{ ...running, hlsUrl: "//elsewhere.example/Manifest.m3u8" }];
    await start();
    assert.deepEqual((await ask("kind=encoder&id=slate")).json, { ...both, hls: null });
  });
});

test("a broadcast that is not on the list yet is not taken for the encoder's last one", async (t) => {
  fakeResi(t);
  resi.telemetry = () => ({ currentEventId: "event-new" });
  assert.equal(encoder(await start()).stream, null);
});

describe("the account's devices, for Settings", () => {
  const ENCODERS = "GET https://central.resi.io/api_v2.svc/encoders";

  test("every one by name, with Resi switched off", async (t) => {
    const net = fakeResi(t, { [ENCODERS]: [{ uuid: "slate", name: "Slate" }, { uuid: "basalt" }, {}] });
    assert.deepEqual(await resiService.inventory("off@example.invalid", "pw"), {
      encoders: [{ id: "slate", name: "Slate" }, { id: "basalt", name: "" }],
      decoders: [{ id: "juniper", name: "Juniper" }, { id: "alder", name: "Alder Room" }],
    });
    assert.equal(net.sent(STATUS).length, 0);
    assert.equal(net.sent(`POST ${V3}/auth/token`).length, 1, "two reads made together signed in twice");
  });

  test("while it runs, the sign-in it already has is used", async (t) => {
    const net = fakeResi(t, { [ENCODERS]: [] });
    await start();
    await resiService.inventory(`user${account}@example.invalid`, "pw");
    assert.equal(net.sent(`POST ${V3}/auth/token`).length, 1);
  });

  test("the rule editor offers an encoder by the name Settings read, once it has", async (t) => {
    fakeResi(t, { [ENCODERS]: [{ uuid: "unwatched", name: "Granite" }] });
    named = false;
    await start({ encoderMode: "all", devices: [] });
    const labels = () => resiService.encoderOptions().map((o) => o.label);
    assert.deepEqual(labels(), ["slate", "Basalt Encoder", "Encoder 3"]);
    await resiService.inventory(`user${account}@example.invalid`, "pw");
    assert.deepEqual(labels(), ["slate", "Basalt Encoder", "Granite"]);
  });

  test("Test connection counts decoders, and still passes when only that list fails", async (t) => {
    fakeResi(t);
    assert.deepEqual(await resiService.test("a@example.invalid", "pw"), { ok: true, message: "Connected to Resi — 3 encoders, 2 streaming, 2 decoders" });
    resi.decoders = () => reply(500, {});
    assert.deepEqual(await resiService.test("a@example.invalid", "pw"), { ok: true, message: "Connected to Resi — 3 encoders, 2 streaming, the decoder list could not be read (Resi returned HTTP 500)" });
  });
});

test("when nothing reads details any more, the readings are let go", async (t) => {
  fakeResi(t);
  await start({ encoderMode: "all", devices: [] });
  named = false;
  offAir();
  assert.equal((await again()).devices, null);
});

test("switched off: not connected, and no devices", async (t) => {
  fakeResi(t);
  await start();
  resiService.stop();
  const { connected, devices } = resiDevices.getLatest();
  assert.deepEqual({ connected, devices }, { connected: false, devices: null });
});

describe("video feeds of the devices", () => {
  const CLIP = "https://resi.media/bucket/wide/Manifest.m3u8";
  const playing = () => resiFeeds.playback("encoder", "slate")?.hls;
  /** `calm()` with the HLS copy its events have in life, and nothing showing the devices themselves. */
  function shown(t: TestContext): FakeNetwork {
    named = false;
    showing = true;
    const events = resi.events() as { cloudUrl: string }[];
    const reading = resi.telemetry() as object;
    resi.telemetry = (id) => ({ ...reading, currentEventId: id === "slate" ? "event-1" : null });
    resi.events = () => events.map((e) => ({ ...e, hlsUrl: e.cloudUrl.replace(".mpd", ".m3u8") }));
    return fakeResi(t);
  }
  const refetchEvents = (): void => void ((resiService as unknown as { client: { eventsFetchedAt: number } }).client.eventsFetchedAt = 0);
  const seen = async (then: Promise<unknown>): Promise<ResiFeedsDTO> => (await then, resiFeeds.getLatest());
  const states = (list: ResiFeedDevice[] | null) => Object.fromEntries((list ?? []).map((d) => [d.id, d.state]));

  test("every device on the account, watched or not, with no address on the channel", async (t) => {
    const net = shown(t);
    const dto = await seen(start());
    assert.equal(dto.account, "connected");
    assert.deepEqual(states(dto.encoders), { slate: "live", basalt: "off-air", unwatched: "no-stream" });
    assert.deepEqual(states(dto.decoders), { juniper: "live", alder: "no-stream" });
    const slate = dto.encoders!.find((d) => d.id === "slate")!;
    assert.deepEqual([slate.site, slate.format?.video?.codec, slate.format?.audio?.channels], ["Larkspur Hall", "HEVC", 8]);
    assert.deepEqual(dto.decoders!.map((d) => [d.site, d.event]), [["Juniper Room", "Morning service"], ["", "Something else"]]);
    assert.ok(!JSON.stringify(dto).includes("resi.media"), "a stream's address went out to every screen");
    assert.equal(playing(), CLIP);
    assert.deepEqual([net.sent(TELEMETRY).length, net.sent(INPUTS).length, net.sent(DECODERS).length], [2, 0, 1], "only the encoders that are live are asked which broadcast they are on");
  });

  test("nothing showing one: nothing more is asked, and what was known is let go", async (t) => {
    const net = shown(t);
    await start();
    showing = false;
    net.requests.length = 0;
    const dto = await seen(again());
    assert.deepEqual([dto.account, dto.encoders, playing()], ["unread", null, undefined]);
    assert.deepEqual(net.requests.map((r) => r.route), [STATUS, EVENTS].slice(0, net.requests.length));
  });

  test("asked for between polls, they are read at once; the wait while one is showing is the readout's own", async (t) => {
    shown(t);
    showing = false;
    const waits: number[] = [];
    const real = scheduler.scheduleIn.bind(resiService);
    t.mock.method(scheduler, "scheduleIn", (ms: number, run?: unknown) => (waits.push(ms), real(ms, run)));
    offAir();
    await start();
    showing = true;
    resiService.subscriptionsChanged();
    await again();
    resiService.subscriptionsChanged();
    assert.deepEqual(waits, [120_000, 0, 15_000], "a read every 15 s is the most there is");
  });

  test("a new event is another stream; the same one read again is no news", async (t) => {
    shown(t);
    const first = await seen(start());
    const same = await seen(again());
    assert.equal(same.rev, first.rev, "an unchanged read was sent to every screen");
    resi.events = () => [{ uuid: "event-2", encoderId: "slate", startTime: iso(MIN), stopAfter: iso(-60 * MIN), hlsUrl: "//resi.media/bucket/next/Manifest.m3u8" }];
    resi.telemetry = () => ({ currentEventId: "event-2" });
    refetchEvents();
    const next = await seen(again());
    const stream = (dto: ResiFeedsDTO) => dto.encoders!.find((d) => d.id === "slate")!.stream;
    assert.ok(stream(first) && stream(next) && stream(first) !== stream(next));
    assert.equal(playing(), "https://resi.media/bucket/next/Manifest.m3u8");
  });

  test("a new broadcast Resi does not list yet is no stream, not the last one again", async (t) => {
    shown(t);
    resi.telemetry = () => ({ currentEventId: "event-new" });
    assert.equal(states((await seen(start())).encoders).slate, "no-stream");
    assert.equal(playing(), undefined);
  });

  test("only on Resi's own media host", async (t) => {
    shown(t);
    const [running] = resi.events() as object[];
    resi.events = () => [{ ...running, hlsUrl: "//elsewhere.example/Manifest.m3u8" }];
    assert.equal(states((await seen(start())).encoders).slate, "no-stream");
  });

  test("a decoder list that will not read keeps the decoders it had; Resi out of reach, and off, say so", async (t) => {
    shown(t);
    recordConsole(t);
    const { decoders } = await seen(start());
    resi.decoders = () => reply(500, {});
    assert.deepEqual((await seen(again())).decoders, decoders);
    assert.equal(resiFeeds.playback("decoder", "juniper")?.hls, CLIP);
    resi.status = () => reply(503, {});
    assert.equal((await seen(again())).account, "unreachable");
    resiService.stop();
    assert.equal(resiFeeds.getLatest().account, "off");
  });

  test("a stream's manifest is read once, however long it runs, and once for a page and a wall together", async (t) => {
    const net = shown(t);
    await start();
    await again();
    assert.equal(net.sent(MANIFEST).length, 1);
    named = true;
    net.requests.length = 0;
    await again();
    assert.deepEqual([net.sent(DECODERS).length, net.sent(TELEMETRY).filter((r) => r.path.endsWith("/slate")).length], [1, 1], "the page and the wall each asked Resi");
  });

  test("an encoder that cannot be read just now is still on the event it named, on a wall and on the page", async (t) => {
    shown(t);
    recordConsole(t);
    named = true;
    // Past its scheduled stop, so the clock alone would not find it.
    const [running] = resi.events() as object[];
    resi.events = () => [{ ...running, stopAfter: iso(60 * MIN) }];
    assert.equal(states((await seen(start())).encoders).slate, "live");
    resi.telemetry = () => reply(500, {});
    assert.equal(states((await seen(again())).encoders).slate, "live", "one failed read took the picture down");
    assert.ok(encoder(resiDevices.getLatest()).stream, "and the page lost its format");
    // Stopped and started since: that event is not this one.
    const status = resi.status;
    offAir();
    await again();
    resi.status = status;
    assert.equal(states((await seen(again())).encoders).slate, "no-stream");
  });

  test("another account's devices are gone at once, and the first one's late answer is dropped", async (t) => {
    shown(t);
    await start();
    let [late, answer] = [(_: unknown): void => {}, (_: unknown): void => {}];
    const list = resi.decoders();
    resi.decoders = () => new Promise((r) => (late = r));
    // Not awaited: this poll is the one left hanging.
    inner.clearReconnect();
    void inner.connect();
    await settle();
    resi.status = () => new Promise((r) => (answer = r));
    await start();
    assert.deepEqual([resiFeeds.getLatest().account, playing()], ["unread", undefined]);
    late(list);
    await settle();
    assert.deepEqual([resiFeeds.getLatest().account, playing()], ["unread", undefined], "the old account's devices came back");
    answer([]);
    await settle();
  });

  test("a poll does not read them again while the one before is still reading", async (t) => {
    const net = shown(t);
    let answer = (_: unknown): void => {};
    resi.decoders = () => new Promise((r) => (answer = r));
    await start();
    await again();
    assert.equal(net.sent(DECODERS).length, 1);
    answer([]);
    await settle();
  });

  test("an outage is tried every two minutes at most while a wall shows one, and at once when one opens", async (t) => {
    shown(t);
    recordConsole(t);
    resi.status = () => reply(503, {});
    showing = false;
    const waits: number[] = [];
    const real = scheduler.scheduleIn.bind(resiService);
    t.mock.method(scheduler, "scheduleIn", (ms: number, run?: unknown) => (waits.push(ms), real(ms, run)));
    await start();
    for (let i = 0; i < 12; i++) await again();
    assert.ok(waits.at(-1)! > 120_000, "nobody is looking");
    showing = true;
    resiService.subscriptionsChanged();
    assert.equal(waits.at(-1), 0, "a wall opened mid-week waited out the back-off");
    await again();
    assert.ok(waits.at(-1)! > 0 && waits.at(-1)! <= 120_000);
    const asked = waits.length;
    resiService.subscriptionsChanged();
    assert.equal(waits.length, asked, "each subscription change tried again");
  });

  test("a screen is given the address of a device nobody watches", async (t) => {
    shown(t);
    await start({ encoderMode: "selected", devices: [] });
    assert.equal((await ask("kind=encoder&id=slate")).status, 200);
  });
});
