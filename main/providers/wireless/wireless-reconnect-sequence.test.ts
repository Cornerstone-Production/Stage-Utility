// The retry schedule of each wireless driver, pinned as it is: the raw delays a
// run of failures walks and where each stops (Shure caps the exponent at 20, the
// Sennheiser drivers cap the delay at an hour), what puts it back to the start,
// that a disconnect leaves nothing armed, that a retry already queued wins over
// a second, and the lines a Shure outage and its recovery write.
//
// The raw delay is read where the driver hands it to DeviceProviderBase's
// queueReconnect: the service-window clamp after it holds any timer to two
// minutes here, so the timer alone cannot tell the two ceilings apart.
//
// Nothing is dialled. The Shure socket's connect() and write() are stubbed and
// the test emits what a refusing or answering receiver produces; the Sennheiser
// drivers are given no address, so they open nothing, and their retries are
// driven directly. node:test's mock timers, Date included.

import assert from "node:assert/strict";
import * as net from "node:net";
import { afterEach, beforeEach, describe, it, mock, type TestContext } from "node:test";

import { setSubscriberCheck } from "../../services/broadcaster.js";
import { recordConsole } from "../../services/fixtures/console-record.js";
import { serviceWindow, DEFAULT_RECONNECT_SCHEDULE } from "../../services/service-window.js";
import { DeviceProviderBase } from "./device-provider-base.js";
import { SennheiserEwDx } from "./sennheiser-ewdx.js";
import { SennheiserSpectera } from "./sennheiser-spectera.js";
import { ShureUlxd } from "./shure-ulxd.js";

const MIN = 60_000;
const HOUR = 60 * MIN;

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.UTC(2026, 11, 20, 15) });
  serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
  // Inside a service window: every queued retry waits at most 2 minutes.
  serviceWindow.setWindows([{ open: Date.now() - MIN, close: Date.now() + 24 * HOUR }]);
  setSubscriberCheck(() => false);
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  setSubscriberCheck(() => true);
  serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
  serviceWindow.setWindows([]);
});

const turn = () => new Promise<void>((r) => setImmediate(r));

// ── Shure ─────────────────────────────────────────────────────────────────────

class RecordedShure extends ShureUlxd {
  readonly raws: number[] = [];
  protected override queueReconnect(rawMs: number, fn: () => void): void {
    this.raws.push(rawMs);
    super.queueReconnect(rawMs, fn);
  }
  get sock(): net.Socket | null {
    return (this as unknown as { socket: net.Socket | null }).socket;
  }
  retry(): void {
    (this as unknown as { scheduleReconnect(): void }).scheduleReconnect();
  }
}

/** Count of sockets the driver tried to open, with nothing dialled. */
function stubSockets(): { dials: number } {
  const seen = { dials: 0 };
  mock.method(net.Socket.prototype, "connect", function (this: net.Socket) {
    seen.dials++;
    // On this socket only: the test runner's own stdout is a net.Socket too.
    Object.assign(this, { write: () => true });
    return this;
  });
  return seen;
}

async function shure(t: TestContext): Promise<{ p: RecordedShure; seen: { dials: number }; said: ReturnType<typeof recordConsole> }> {
  const said = recordConsole(t);
  const seen = stubSockets();
  const p = new RecordedShure();
  t.after(() => p.disconnect());
  await p.connect({ host: "192.0.2.10", port: 2202, channels: 2 });
  return { p, seen, said };
}

/** The receiver refuses the open socket; resolves once its close has queued the retry. */
async function refuse(p: RecordedShure): Promise<void> {
  const sock = p.sock;
  assert.ok(sock, "no socket is open to refuse");
  const closed = new Promise((r) => sock.once("close", r));
  sock.emit("error", Object.assign(new Error("connect ECONNREFUSED 192.0.2.10:2202"), { code: "ECONNREFUSED" }));
  await closed;
}

/** Refuse, then let the queued retry open the next socket. */
async function refuseAndRetry(p: RecordedShure): Promise<void> {
  await refuse(p);
  mock.timers.tick(2 * MIN);
  await turn();
}

describe("a Shure receiver's reconnect back-off", () => {
  it("starts at 3 s and doubles per failure", async (t) => {
    const { p } = await shure(t);
    for (let i = 0; i < 4; i++) await refuseAndRetry(p);
    assert.deepEqual(p.raws, [3000, 6000, 12000, 24000]);
  });

  it("stops doubling after the 20th, at 3 s × 2^20", async (t) => {
    const { p } = await shure(t);
    for (let i = 0; i < 23; i++) await refuseAndRetry(p);
    assert.equal(p.raws[19], 3000 * 2 ** 19);
    assert.deepEqual(p.raws.slice(20), [3000 * 2 ** 20, 3000 * 2 ** 20, 3000 * 2 ** 20]);
  });

  it("goes back to 3 s once the socket connects", async (t) => {
    const { p } = await shure(t);
    for (let i = 0; i < 3; i++) await refuseAndRetry(p);
    p.sock!.emit("connect");
    await refuse(p);
    assert.deepEqual(p.raws, [3000, 6000, 12000, 3000]);
  });

  it("goes back to 3 s after a disconnect", async (t) => {
    const { p } = await shure(t);
    await refuseAndRetry(p);
    await refuseAndRetry(p);
    await p.disconnect();
    await p.connect({ host: "192.0.2.10", port: 2202, channels: 2 });
    await refuse(p);
    assert.deepEqual(p.raws, [3000, 6000, 3000]);
  });

  it("dials nothing after a disconnect", async (t) => {
    const { p, seen } = await shure(t);
    await refuse(p);
    const dials = seen.dials;
    await p.disconnect();
    assert.equal(p.retryNow(), false, "disconnect() left a retry queued");
    mock.timers.tick(24 * HOUR);
    await turn();
    assert.equal(seen.dials, dials, "a retry dialled after disconnect()");
  });

  it("keeps the retry already queued, and counts one failure, when asked twice", async (t) => {
    const { p, seen } = await shure(t);
    await refuse(p);
    p.retry();
    assert.deepEqual(p.raws, [3000]);
    const dials = seen.dials;
    mock.timers.tick(2 * MIN);
    await turn();
    assert.equal(seen.dials, dials + 1, "the queued retry did not dial once");
    await refuse(p);
    assert.deepEqual(p.raws, [3000, 6000]);
  });

  it("writes an outage once, then its recovery once it has held", async (t) => {
    const { p, said } = await shure(t);
    for (let i = 0; i < 3; i++) await refuseAndRetry(p);
    p.sock!.emit("connect");
    mock.timers.tick(2 * MIN);
    p.sock!.emit("data", "< REP 1 CHAN_NAME {Vox} >");
    // The link's own lines; what the receiver reports once up is not this test's.
    assert.deepEqual(said.text("log", "warn").filter((l) => !/init commands|ch1 name/.test(l)), [
      "[shure:shure-ulxd] connecting to 192.0.2.10:2202",
      "[shure:shure-ulxd] socket error: connect ECONNREFUSED 192.0.2.10:2202",
      "[shure:shure-ulxd] socket closed",
      "[shure:shure-ulxd] connected to 192.0.2.10:2202",
      "[shure:shure-ulxd] working again after 3 failed attempts (8 min)",
    ]);
  });
});

// ── Sennheiser SSC (EW-DX) and Spectera ───────────────────────────────────────

class RecordedEwDx extends SennheiserEwDx {
  readonly raws: number[] = [];
  protected override queueReconnect(rawMs: number, fn: () => void): void {
    this.raws.push(rawMs);
    super.queueReconnect(rawMs, fn);
  }
  retry(): void {
    (this as unknown as { scheduleReconnect(): void }).scheduleReconnect();
  }
  frame(): void {
    (this as unknown as { onDatagram(text: string): void }).onDatagram('{"device":{"name":"Rack"}}');
  }
}

class RecordedSpectera extends SennheiserSpectera {
  readonly raws: number[] = [];
  protected override queueReconnect(rawMs: number, fn: () => void): void {
    this.raws.push(rawMs);
    super.queueReconnect(rawMs, fn);
  }
  retry(): void {
    (this as unknown as { scheduleReconnect(): void }).scheduleReconnect();
  }
  /** The stream's first event, carrying its session; the subscription it would send is stubbed. */
  session(): void {
    Object.assign(this, { sendSubscription: () => {} });
    (this as unknown as { handleEvent(e: { event?: string; data: string }): void }).handleEvent({ data: '{"sessionUUID":"s-1"}' });
  }
}

const SENNHEISER = [
  {
    name: "an EW-DX receiver (SSC)",
    make: () => new RecordedEwDx(),
    opener: "open",
    reset: (p: RecordedEwDx | RecordedSpectera) => (p as RecordedEwDx).frame(),
    resetBy: "any frame",
  },
  {
    name: "a Spectera base station",
    make: () => new RecordedSpectera(),
    opener: "openStream",
    reset: (p: RecordedEwDx | RecordedSpectera) => (p as RecordedSpectera).session(),
    resetBy: "the stream's session",
  },
] as const;

/** Queue a retry and let it run (it finds no address and queues nothing). */
function retryAndFire(p: RecordedEwDx | RecordedSpectera): void {
  p.retry();
  mock.timers.tick(2 * MIN);
}

for (const kind of SENNHEISER) {
  describe(`${kind.name}'s reconnect back-off`, () => {
    async function driver(t: TestContext): Promise<RecordedEwDx | RecordedSpectera> {
      recordConsole(t);
      const p = kind.make();
      t.after(() => p.disconnect());
      // No address: nothing is opened, and each retry finds none and queues nothing.
      await p.connect({});
      return p;
    }

    it("starts at 3 s and doubles per failure", async (t) => {
      const p = await driver(t);
      for (let i = 0; i < 4; i++) retryAndFire(p);
      assert.deepEqual(p.raws, [3000, 6000, 12000, 24000]);
    });

    it("stops at an hour", async (t) => {
      const p = await driver(t);
      for (let i = 0; i < 14; i++) retryAndFire(p);
      assert.equal(p.raws[10], 3000 * 2 ** 10);
      assert.deepEqual(p.raws.slice(11), [HOUR, HOUR, HOUR]);
    });

    it(`goes back to 3 s on ${kind.resetBy}`, async (t) => {
      const p = await driver(t);
      for (let i = 0; i < 3; i++) retryAndFire(p);
      kind.reset(p);
      p.retry();
      assert.deepEqual(p.raws, [3000, 6000, 12000, 3000]);
    });

    it("keeps its place across a disconnect and a fresh connect", async (t) => {
      const p = await driver(t);
      retryAndFire(p);
      retryAndFire(p);
      await p.disconnect();
      await p.connect({});
      p.retry();
      assert.deepEqual(p.raws, [3000, 6000, 12000]);
    });

    it("runs nothing, and queues nothing, after a disconnect", async (t) => {
      const p = await driver(t);
      let opens = 0;
      p.retry();
      Object.assign(p, { [kind.opener]: () => (opens += 1) });
      await p.disconnect();
      assert.equal(p.retryNow(), false, "disconnect() left a retry queued");
      mock.timers.tick(24 * HOUR);
      assert.equal(opens, 0, "a retry ran after disconnect()");
      p.retry();
      assert.deepEqual(p.raws, [3000], "a disconnected driver queued a retry");
    });

    it("keeps the retry already queued, and counts one failure, when asked twice", async (t) => {
      const p = await driver(t);
      let opens = 0;
      Object.assign(p, { [kind.opener]: () => (opens += 1) });
      p.retry();
      p.retry();
      assert.deepEqual(p.raws, [3000]);
      mock.timers.tick(2 * MIN);
      assert.equal(opens, 1, "the queued retry did not run once");
      p.retry();
      assert.deepEqual(p.raws, [3000, 6000]);
    });
  });
}

// ── The clamp every driver's retry goes through ───────────────────────────────

class Probe extends DeviceProviderBase {
  protected logTag(): string {
    return "[probe]";
  }
  queue(rawMs: number, fn: () => void): void {
    this.queueReconnect(rawMs, fn);
  }
  stop(): void {
    this.stopAllTimers();
  }
}

describe("a wireless retry queued while dormant", () => {
  function dormant(): void {
    serviceWindow.setWindows([{ open: Date.now() + 24 * HOUR, close: Date.now() + 25 * HOUR }]);
  }

  it("waits the 30 minute dormant ceiling when nobody watches the wireless panel", () => {
    dormant();
    setSubscriberCheck((channel) => channel !== "wireless:connections-changed");
    const p = new Probe();
    let ran = 0;
    p.queue(HOUR, () => (ran += 1));
    mock.timers.tick(30 * MIN - 1);
    assert.equal(ran, 0);
    mock.timers.tick(1);
    assert.equal(ran, 1);
    p.stop();
  });

  it("waits the 2 minute active cap while the wireless panel is watched", () => {
    dormant();
    setSubscriberCheck((channel) => channel === "wireless:connections-changed");
    const p = new Probe();
    let ran = 0;
    p.queue(HOUR, () => (ran += 1));
    mock.timers.tick(2 * MIN - 1);
    assert.equal(ran, 0);
    mock.timers.tick(1);
    assert.equal(ran, 1);
    p.stop();
  });
});
