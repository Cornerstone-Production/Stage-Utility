// What an operator sees from an integration's lifecycle, in order: the console
// lines, the connection reports on its Integrations row, the frames on its
// channel, and every timer it arms. Pinned for two shapes on the shared base:
// REAPER (an HTTP poll) and Smaart (a socket with meter streams).
//
// The sequences are the contract the base class refactor must keep, so they are
// compared whole rather than probed field by field.

import assert from "node:assert/strict";
import { afterEach, describe, test, type TestContext } from "node:test";

import { addBroadcastListener, setSubscriberCheck } from "./broadcaster.js";
import { reaperDeps, reaperService } from "./reaper-service.js";
import { serviceWindow, DEFAULT_RECONNECT_SCHEDULE } from "./service-window.js";
import { smaartDeps, smaartService } from "./smaart-service.js";
import type { SmaartAdapter, SmaartInput } from "./smaart-protocol.js";

/** The one place each service is configured or tested, so a signature change is one line here. */
const reaper = {
  configure: (host: string, port: number) => reaperService.configure(host, port),
  test: (host: string, port: number) => reaperService.test(host, port),
};
const smaart = {
  configure: (host: string, port: number) => smaartService.configure(host, port, null),
};

let events: string[] = [];
let watching: string | null = null;
addBroadcastListener((channel, payload) => {
  if (channel === watching) events.push(`frame connected=${(payload as { connected: boolean }).connected}`);
});

/** Record the service's console lines, reports, frames and armed timers into `events`. */
function record(t: TestContext, tag: string, channel: string, svc: { setConnectionListener(cb: (s: string, m: string | null) => void): void }): void {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  events = [];
  watching = channel;
  serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
  serviceWindow.setWindows([]);
  setSubscriberCheck(() => true);
  const mocked = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    events.push(`timer ${ms}`);
    return mocked(fn, ms);
  }) as typeof setTimeout;
  const { log, warn, error } = console;
  const keep = (kind: string) => (...args: unknown[]) => {
    const line = args.map(String).join(" ");
    if (line.startsWith(`[${tag}]`)) events.push(`${kind} ${line}`);
  };
  console.log = keep("log");
  console.warn = keep("warn");
  console.error = keep("error");
  svc.setConnectionListener((state, message) => events.push(`report ${state} | ${message}`));
  t.after(() => {
    globalThis.setTimeout = mocked;
    Object.assign(console, { log, warn, error });
    watching = null;
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

/** Everything recorded since the last call. */
function take(): string[] {
  return events.splice(0);
}

describe("REAPER's lifecycle sequence", () => {
  const ok = (playstate: number) =>
    ({ ok: true, status: 200, text: async () => `TRANSPORT\t${playstate}\t1.0\t0\t0:01.000\t1.1.00` }) as unknown as Response;
  const realFetch = reaperDeps.fetch;
  afterEach(() => {
    reaperDeps.fetch = realFetch;
    reaperService.setConnectionListener(() => {});
    reaper.configure("", 0);
    reaperService.stop();
  });

  test("a good poll reports, publishes and polls again at the watched cadence", async (t) => {
    record(t, "reaper", "reaper:status", reaperService);
    reaperDeps.fetch = (async () => ok(0)) as typeof fetch;
    reaper.configure("reaper.example", 8080);
    await settle();
    assert.deepEqual(take(), [
      "log [reaper] polling reaper.example:8080",
      "report connected | Connected to REAPER at reaper.example:8080",
      "frame connected=true",
      "timer 1000",
    ]);
  });

  test("a failure says so once, backs off, and a recovery reports connected again", async (t) => {
    record(t, "reaper", "reaper:status", reaperService);
    let fail = true;
    reaperDeps.fetch = (async () => {
      if (fail) throw new Error("connect ECONNREFUSED");
      return ok(0);
    }) as typeof fetch;
    reaper.configure("reaper.example", 8080);
    await settle();
    assert.deepEqual(take(), [
      "log [reaper] polling reaper.example:8080",
      "warn [reaper] Can't reach reaper.example:8080 — connect ECONNREFUSED (reaper.example:8080) — backing off quietly",
      "report error | Can't reach reaper.example:8080 — connect ECONNREFUSED (reaper.example:8080)",
      "timer 3000",
    ]);

    t.mock.timers.tick(3000);
    await settle();
    assert.deepEqual(take(), ["timer 6000"], "a second failure is quiet and doubles the wait");

    fail = false;
    t.mock.timers.tick(6000);
    await settle();
    assert.deepEqual(take(), [
      "timer 120000",
      "report connected | Connected to REAPER at reaper.example:8080",
      "frame connected=true",
      "timer 1000",
    ]);
  });

  test("a reconfigure drops the frame, says the start again and re-reports", async (t) => {
    record(t, "reaper", "reaper:status", reaperService);
    reaperDeps.fetch = (async () => ok(0)) as typeof fetch;
    reaper.configure("reaper.example", 8080);
    await settle();
    take();
    reaper.configure("reaper.example", 8080);
    await settle();
    assert.deepEqual(take(), [
      "frame connected=false",
      "log [reaper] polling reaper.example:8080",
      "report connected | Connected to REAPER at reaper.example:8080",
      "frame connected=true",
      "timer 1000",
    ]);
  });

  test("stop publishes offline and arms nothing", async (t) => {
    record(t, "reaper", "reaper:status", reaperService);
    reaperDeps.fetch = (async () => ok(0)) as typeof fetch;
    reaper.configure("reaper.example", 8080);
    await settle();
    take();
    reaperService.stop();
    await settle();
    assert.deepEqual(take(), ["frame connected=false"]);
  });

  test("Test connection answers without touching the live row", async (t) => {
    record(t, "reaper", "reaper:status", reaperService);
    reaperDeps.fetch = (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as typeof fetch;
    const result = await reaper.test("other.example", 8080);
    assert.equal(result.ok, false);
    assert.match(result.message ?? "", /ECONNREFUSED/);
    assert.deepEqual(take(), []);
  });

  test("a read overtaken by a reconfigure is silent, and the new run polls on", async (t) => {
    record(t, "reaper", "reaper:status", reaperService);
    let rejectOld!: (e: Error) => void;
    reaperDeps.fetch = ((input: unknown) =>
      String(input).includes("old.example")
        ? new Promise<Response>((_, reject) => {
            rejectOld = reject;
          })
        : Promise.resolve(ok(0))) as typeof fetch;
    reaper.configure("old.example", 8080);
    await settle();
    reaper.configure("new.example", 8080);
    await settle();
    take();
    rejectOld(new Error("connect ECONNREFUSED"));
    await settle();
    assert.deepEqual(take(), []);
  });
});

describe("Smaart's lifecycle sequence", () => {
  class Scripted implements SmaartAdapter {
    readonly serverInfo = null;
    readonly apiVersion = "4";
    private closes: (() => void)[] = [];
    constructor(private readonly refuse: string | null = null) {}
    connect(): Promise<void> {
      return this.refuse ? Promise.reject(new Error(this.refuse)) : Promise.resolve();
    }
    listInputs(): Promise<SmaartInput[]> {
      return Promise.resolve([{ deviceName: "dev", channelName: "ch1", streamEndpoint: "/s1" } as unknown as SmaartInput]);
    }
    openSplStream(_i: SmaartInput, _fps: number, _r: unknown, onClose: () => void): () => void {
      this.closes.push(onClose);
      return () => {};
    }
    drop(): void {
      this.closes[0]?.();
    }
    close(): void {}
  }
  const realAdapter = smaartDeps.adapter;
  afterEach(() => {
    smaartDeps.adapter = realAdapter;
    smaartService.setConnectionListener(() => {});
    smaartService.stop();
  });

  test("a connect reports its inputs and publishes them", async (t) => {
    record(t, "smaart", "spl:metrics", smaartService);
    smaartDeps.adapter = () => new Scripted();
    smaart.configure("smaart.example", 26000);
    await settle();
    assert.deepEqual(take(), [
      "log [smaart] connecting smaart.example:26000",
      "report connected | Connected to Smaart — 1 input(s)",
      "frame connected=true",
    ]);
  });

  test("a refused connect says so once and backs off", async (t) => {
    record(t, "smaart", "spl:metrics", smaartService);
    smaartDeps.adapter = () => new Scripted("ECONNREFUSED");
    smaart.configure("smaart.example", 26000);
    await settle();
    assert.deepEqual(take(), [
      "log [smaart] connecting smaart.example:26000",
      "warn [smaart] smaart.example:26000 unreachable (ECONNREFUSED) — backing off quietly",
      "report error | Can't reach smaart.example:26000 — ECONNREFUSED",
      "timer 3000",
    ]);
  });

  test("a dropped stream reports, blanks and reconnects", async (t) => {
    record(t, "smaart", "spl:metrics", smaartService);
    const live = new Scripted();
    smaartDeps.adapter = () => live;
    smaart.configure("smaart.example", 26000);
    await settle();
    take();
    live.drop();
    await settle();
    assert.deepEqual(take(), [
      "warn [smaart] stream closed — reconnecting",
      "report error | Smaart stream dropped — reconnecting",
      "frame connected=false",
      "timer 3000",
    ]);
  });
});
