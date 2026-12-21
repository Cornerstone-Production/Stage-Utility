// ModernSmaartAdapter against a scripted global WebSocket: no Smaart, no network.

import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "node:test";

import { ModernSmaartAdapter } from "./smaart-protocol.js";

type Listener = (ev: { data?: unknown }) => void;

/** A WebSocket the test drives: it opens, answers and goes quiet on cue. */
class FakeSocket {
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  closed = false;
  private listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }

  addEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((l) => l !== fn));
  }

  send(body: string): void {
    this.sent.push(JSON.parse(body) as Record<string, unknown>);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.fire("close", {});
  }

  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.fire("open", {});
  }

  reply(msg: Record<string, unknown>): void {
    this.fire("message", { data: JSON.stringify(msg) });
  }

  private fire(type: string, ev: { data?: unknown }): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
}

const realWebSocket = globalThis.WebSocket;
afterEach(() => {
  globalThis.WebSocket = realWebSocket;
  FakeSocket.all = [];
});

function useFakeSocket(t: TestContext): void {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  const { warn } = console;
  console.warn = () => {};
  t.after(() => {
    console.warn = warn;
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

/** Connect an adapter: the control socket opens and answers the version probe. */
async function connected(): Promise<{ adapter: ModernSmaartAdapter; control: FakeSocket }> {
  const adapter = new ModernSmaartAdapter("smaart.example", 26000, "/api/v4/");
  const done = adapter.connect({ password: null });
  const control = FakeSocket.all[0];
  control.open();
  await settle();
  control.reply({ response: { applicationName: "Smaart", authenticationRequired: false } });
  await done;
  return { adapter, control };
}

const lastSeq = (ws: FakeSocket): number => ws.sent.at(-1)?.sequenceNumber as number;

const devices = (...channels: string[]) => ({
  devices: [
    {
      deviceName: "dev",
      activeCalibratedChannels: channels.map((c, i) => ({ channelIndex: i, channelName: c, streamEndpoint: `/s/${c}` })),
    },
  ],
});

test("Smaart: a late reply to a timed-out request does not answer the next one", async (t) => {
  useFakeSocket(t);
  const { adapter, control } = await connected();

  const first = adapter.listInputs();
  const firstSeq = lastSeq(control);
  t.mock.timers.tick(5000);
  await assert.rejects(first, /timed out/);

  const second = adapter.listInputs();
  const secondSeq = lastSeq(control);
  control.reply({ sequenceNumber: firstSeq, response: devices() });
  control.reply({ sequenceNumber: secondSeq, response: devices("FOH") });

  const inputs = await second;
  assert.deepEqual(
    inputs.map((i) => i.channelName),
    ["FOH"],
    "the timed-out request's late reply resolved the next request",
  );
});

test("Smaart: a reply carrying no sequence number still answers the oldest request", async (t) => {
  useFakeSocket(t);
  const { adapter, control } = await connected();

  const inputs = adapter.listInputs();
  control.reply({ response: devices("FOH") });

  assert.deepEqual((await inputs).map((i) => i.channelName), ["FOH"]);
});

test("Smaart: a reply numbered by the server's own count, not ours, still answers the oldest request", async (t) => {
  useFakeSocket(t);
  const { adapter, control } = await connected();

  const inputs = adapter.listInputs();
  control.reply({ sequenceNumber: lastSeq(control) + 9000, response: devices("FOH") });

  assert.deepEqual((await inputs).map((i) => i.channelName), ["FOH"], "a number this client never issued dropped the reply");
});

const meter = { deviceName: "dev", channelName: "FOH", channelIndex: 0, streamEndpoint: "/s/FOH" };
const frame = { deviceName: "dev", channelName: "FOH", timestamp: null, metrics: [{ "SPL A Slow": 80 }] };

test("Smaart: a meter stream that never opens is given up on", async (t) => {
  useFakeSocket(t);
  const adapter = new ModernSmaartAdapter("smaart.example", 26000);
  const closes: unknown[] = [];
  adapter.openSplStream(meter, 4, () => {}, (stall) => closes.push(stall));
  const stream = FakeSocket.all[0];

  t.mock.timers.tick(60_000);

  assert.deepEqual(closes, ["connect-timeout"], "a stream that never opened was never closed");
  assert.equal(stream.closed, true, "the unopened socket was left open");
});

test("Smaart: a meter stream that goes silent is closed; one that keeps reading is not", async (t) => {
  useFakeSocket(t);
  const adapter = new ModernSmaartAdapter("smaart.example", 26000);
  const closes: unknown[] = [];
  const readings: number[] = [];
  adapter.openSplStream(meter, 4, (r) => readings.push(r.metrics["SPL A Slow"]), (stall) => closes.push(stall));
  const stream = FakeSocket.all[0];
  stream.open();

  // Readings at 4 fps for a minute keep it alive.
  for (let i = 0; i < 240; i++) {
    t.mock.timers.tick(250);
    stream.reply(frame);
  }
  assert.deepEqual(closes, [], "a stream still reading was closed");

  t.mock.timers.tick(60_000);

  assert.deepEqual(closes, ["idle"], "a silent stream was never closed");
  assert.equal(stream.closed, true, "the silent socket was left open");
  stream.reply(frame);
  assert.equal(readings.length, 240, "a frame after the stream closed was read");
});

test("Smaart: a meter stream the service closes reports one plain close, not a stall", async (t) => {
  useFakeSocket(t);
  const adapter = new ModernSmaartAdapter("smaart.example", 26000);
  const closes: unknown[] = [];
  const close = adapter.openSplStream(meter, 4, () => {}, (stall) => closes.push(stall));
  FakeSocket.all[0].open();

  close();
  t.mock.timers.tick(60_000);

  assert.deepEqual(closes, [undefined], "the service's own close was reported as a stall, or twice");
});
