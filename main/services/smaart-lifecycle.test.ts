// Smaart's connect path against a scripted adapter (smaartDeps.adapter).
//
// Two guards live here. The run check (integration-base.ts `current(run)`): a
// reconfigure restarts while a connect to the OLD host is still in flight, and
// that connect must neither report its failure on the new host's row nor
// publish its inputs as the new host's. And the order of a close: the service
// lets go of an adapter BEFORE closing it, so a stream close the adapter fires
// from close() reads as superseded rather than as a second drop with a second
// reconnect queued.

import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "node:test";

import { smaartDeps, smaartService } from "./smaart-service.js";
import type { SmaartAdapter, SmaartInput, SplReading, SplStreamStall } from "./smaart-protocol.js";

const realAdapter = smaartDeps.adapter;

/** A Smaart that answers as scripted. close() fires every stream's close, as a
 *  torn-down socket does. */
class ScriptedSmaart implements SmaartAdapter {
  readonly serverInfo = null;
  closed = false;
  /** How many of its streams the service closed. */
  streamsClosed = 0;
  private streamCloses: ((stall?: SplStreamStall) => void)[] = [];
  private streamReadings: ((r: SplReading) => void)[] = [];
  private held: { resolve: () => void; reject: (e: Error) => void } | null = null;

  constructor(
    readonly apiVersion: string,
    private readonly inputs: SmaartInput[],
    private readonly opts: { hold?: boolean; closeRejects?: boolean } = {},
  ) {}

  connect(): Promise<void> {
    if (!this.opts.hold) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.held = { resolve, reject };
    });
  }

  release(): void {
    this.held?.resolve();
  }

  listInputs(): Promise<SmaartInput[]> {
    return Promise.resolve(this.inputs);
  }

  openSplStream(
    _input: SmaartInput,
    _fps: number,
    onReading: (r: SplReading) => void,
    onClose: (stall?: SplStreamStall) => void,
  ): () => void {
    this.streamCloses.push(onClose);
    this.streamReadings.push(onReading);
    return () => {
      this.streamsClosed++;
    };
  }

  /** Every stream gives up at once, as the adapter's watchdog does when Smaart stops pushing. */
  stallAll(stall: SplStreamStall): void {
    for (const cb of [...this.streamCloses]) cb(stall);
  }

  /** One stream delivers a reading. */
  read(r: SplReading, stream = 0): void {
    this.streamReadings[stream]?.(r);
  }

  /** One stream drops, as Smaart closing a meter socket does. */
  dropStream(): void {
    this.streamCloses[0]?.();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.opts.closeRejects !== false) this.held?.reject(new Error("socket closed"));
    for (const cb of [...this.streamCloses]) cb();
  }
}

const input = (n: number): SmaartInput =>
  ({ deviceName: "dev", channelName: `ch${n}`, streamEndpoint: `/s${n}` }) as unknown as SmaartInput;

afterEach(() => {
  smaartDeps.adapter = realAdapter;
  smaartService.setConnectionListener(() => {});
  smaartService.stop();
});

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

/** Every delay the service hands to scheduleIn, for the life of the test. */
function retries(t: TestContext): number[] {
  const delays: number[] = [];
  const svc = smaartService as unknown as { scheduleIn(ms: number): void };
  const real = svc.scheduleIn.bind(smaartService);
  svc.scheduleIn = (ms: number) => {
    delays.push(ms);
    real(ms);
  };
  t.after(() => {
    delete (svc as { scheduleIn?: unknown }).scheduleIn;
  });
  return delays;
}

function quiet(t: TestContext): void {
  const { warn, log } = console;
  console.warn = () => {};
  console.log = () => {};
  t.after(() => {
    console.warn = warn;
    console.log = log;
  });
}

test("Smaart: a connect to the replaced host failing is not the new host's failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  quiet(t);
  const old = new ScriptedSmaart("3", [input(1)], { hold: true });
  smaartDeps.adapter = (host) => (host === "old.example" ? old : new ScriptedSmaart("4", [input(1)]));
  const reports: string[] = [];
  smaartService.setConnectionListener((state) => reports.push(state));

  smaartService.configure("old.example", 26000, null);
  await settle();
  smaartService.configure("new.example", 26000, null); // teardown closes the old adapter
  await settle();

  assert.deepEqual(reports.filter((s) => s === "error"), [], "the replaced host's failure was reported on the new one");
  assert.equal(smaartService.getLatest().connected, true, "the replaced host's failure blanked the new one");
});

test("Smaart: a connect to the replaced host succeeding late is not published", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  quiet(t);
  const old = new ScriptedSmaart("3", [input(1), input(2), input(3)], { hold: true, closeRejects: false });
  smaartDeps.adapter = (host) => (host === "old.example" ? old : new ScriptedSmaart("4", [input(1)]));

  smaartService.configure("old.example", 26000, null);
  await settle();
  smaartService.configure("new.example", 26000, null);
  await settle();
  old.release();
  await settle();

  assert.equal(smaartService.getLatest().apiVersion, "4", "the replaced host's Smaart was published as the new one");
});

test("Smaart: a dropped stream queues one reconnect, not one per stream the close tears down", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  quiet(t);
  const live = new ScriptedSmaart("4", [input(1), input(2)]);
  smaartDeps.adapter = () => live;
  const delays = retries(t);

  smaartService.configure("smaart.example", 26000, null);
  await settle();
  assert.equal(smaartService.getLatest().connected, true);
  live.dropStream();
  await settle();

  assert.equal(delays.length, 1, `one dropped stream queued ${delays.length} reconnects`);
});

test("Smaart: a failure after the streams opened queues one reconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  quiet(t);
  const live = new ScriptedSmaart("4", [input(1)]);
  smaartDeps.adapter = () => live;
  const delays = retries(t);
  // Something past openStreams throws — here the connection listener — so the
  // connect fails with a stream already open on the adapter it closes.
  smaartService.setConnectionListener((state) => {
    if (state === "connected") throw new Error("listener failed");
  });

  smaartService.configure("smaart.example", 26000, null);
  await settle();

  assert.equal(delays.length, 1, `one failed connect queued ${delays.length} reconnects`);
  assert.equal(live.streamsClosed, 1, "the failed connect left its stream open");
});

test("Smaart: streams that stall on every connect back off instead of retrying at the base delay", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  quiet(t);
  const adapters: ScriptedSmaart[] = [];
  smaartDeps.adapter = () => {
    const a = new ScriptedSmaart("4", [input(1), input(2)]);
    adapters.push(a);
    return a;
  };
  const delays = retries(t);

  smaartService.configure("smaart.example", 26000, null);
  await settle();
  for (let i = 0; i < 3; i++) {
    adapters.at(-1)?.stallAll("idle");
    await settle();
    t.mock.timers.tick(delays.at(-1) ?? 0);
    await settle();
  }

  assert.equal(delays.length, 3, `three stalls of two streams queued ${delays.length} reconnects`);
  assert.ok(
    delays[0] < delays[1] && delays[1] < delays[2],
    `a Smaart that connects but never streams was retried at ${delays.join(", ")} ms`,
  );
});

test("Smaart: a reading forgives the back-off", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  quiet(t);
  const adapters: ScriptedSmaart[] = [];
  smaartDeps.adapter = () => {
    const a = new ScriptedSmaart("4", [input(1)]);
    adapters.push(a);
    return a;
  };
  const delays = retries(t);

  smaartService.configure("smaart.example", 26000, null);
  await settle();
  adapters.at(-1)?.stallAll("idle");
  await settle();
  t.mock.timers.tick(delays[0]);
  await settle();
  adapters.at(-1)?.read({ deviceName: "dev", channelName: "ch1", metrics: { "SPL A Slow": 80 }, timestamp: null });
  adapters.at(-1)?.stallAll("idle");
  await settle();

  assert.equal(delays[1], delays[0], "a stream that read before stalling kept the back-off");
});

test("Smaart: Test connection sends the password the live connection sends", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  quiet(t);
  const sent: (string | null | undefined)[] = [];
  smaartDeps.adapter = () => {
    const a = new ScriptedSmaart("4", [input(1)]);
    a.connect = (opts?: { password?: string | null }) => {
      sent.push(opts?.password);
      return Promise.resolve();
    };
    return a;
  };

  smaartService.configure("smaart.example", 26000, "  secret  ");
  await settle();
  await smaartService.test("smaart.example", 26000, "  secret  ");

  assert.equal(sent.length, 2, `expected a live connect and a test connect, saw ${sent.length}`);
  assert.equal(sent[1], sent[0], "Test connection and the live connection sent different passwords");
});

test("Smaart: a reading after going offline leaves no meter in later offline snapshots", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  quiet(t);
  const adapters: ScriptedSmaart[] = [];
  smaartDeps.adapter = () => {
    const a = new ScriptedSmaart("4", [input(1)]);
    adapters.push(a);
    return a;
  };
  const delays = retries(t);
  const late = { deviceName: "dev", channelName: "ch1", metrics: { "SPL A Slow": 80 }, timestamp: null };

  smaartService.configure("smaart.example", 26000, null);
  await settle();
  const first = adapters[0];
  first.dropStream();
  await settle();
  first.read(late); // a frame the dropped stream had already queued
  assert.deepEqual(Object.keys(smaartService.getLatest().meters), [], "a late reading put a meter in the offline snapshot");

  t.mock.timers.tick(delays[0]);
  await settle();
  assert.equal(smaartService.getLatest().connected, true);
  adapters[1].dropStream();
  await settle();

  assert.deepEqual(
    Object.keys(smaartService.getLatest().meters),
    [],
    "a reading taken while offline came back in a later offline snapshot",
  );
});

test("Smaart: one silent meter beside a reading one still backs off", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  quiet(t);
  const adapters: ScriptedSmaart[] = [];
  smaartDeps.adapter = () => {
    const a = new ScriptedSmaart("4", [input(1), input(2)]);
    adapters.push(a);
    return a;
  };
  const delays = retries(t);
  const reading = { deviceName: "dev", channelName: "ch1", metrics: { "SPL A Slow": 80 }, timestamp: null };

  smaartService.configure("smaart.example", 26000, null);
  await settle();
  for (let i = 0; i < 3; i++) {
    adapters.at(-1)?.read(reading, 0);
    adapters.at(-1)?.stallAll("idle");
    await settle();
    t.mock.timers.tick(delays.at(-1) ?? 0);
    await settle();
  }

  assert.ok(
    delays[0] < delays[1] && delays[1] < delays[2],
    `a Smaart with one silent meter was redialled at ${delays.join(", ")} ms`,
  );
});

test("Smaart: a snapshot already read does not change under its reader", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  quiet(t);
  const live = new ScriptedSmaart("4", [input(1)]);
  smaartDeps.adapter = () => live;

  smaartService.configure("smaart.example", 26000, null);
  await settle();
  const before = smaartService.getLatest();
  live.read({ deviceName: "dev", channelName: "ch1", metrics: { "SPL A Slow": 80 }, timestamp: null });

  assert.deepEqual(before.meters["dev::ch1"]?.metrics, {}, "a reading wrote into a snapshot already handed out");
  assert.deepEqual(smaartService.getLatest().meters["dev::ch1"]?.metrics, { "SPL A Slow": 80 });
});

test("Smaart: a connect that throws before it reaches Smaart reports and retries", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  quiet(t);
  let calls = 0;
  smaartDeps.adapter = () => {
    calls++;
    if (calls === 1) throw new Error("adapter could not be built");
    return new ScriptedSmaart("4", [input(1)]);
  };
  const reports: string[] = [];
  smaartService.setConnectionListener((state) => reports.push(state));

  smaartService.configure("smaart.example", 26000, null);
  await settle();
  assert.deepEqual(reports, ["error"], "a connect that threw early was never reported");

  t.mock.timers.tick(3000);
  await settle();
  assert.equal(calls, 2, "a connect that threw early never retried");
  assert.equal(smaartService.getLatest().connected, true);
});
