// OBS's connect failure side, against the stub OBS (obs-server-harness.ts).
//
// Two guards. A reconfigure tears down the adapter whose handshake is still in
// flight, and that handshake's rejection must not be reported as the new host's
// failure, blank it, or queue a reconnect that builds a second adapter over the
// live one. And a failure AFTER the handshake closes an adapter that has
// identified: the service lets go of it before closing it, because close()
// fires onClose synchronously and would otherwise take the "connection dropped"
// path too — a second line and a second retry for one failure.
//
// Then the seed, the keepalive and Test connection, which share the same stub:
// a status read OBS refuses on connect is said and asked again rather than
// published as "stopped"; an event that lands while the seed is still being read
// is newer than the reads before it and wins; a link whose far end has gone
// silent is dropped and redialled; and Test sends the password the live
// connection sends.

import assert from "node:assert/strict";
import * as net from "node:net";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { sleep, until } from "./fixtures/within.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-utility-obs-lifecycle-", { home: true });

const { obsService } = await import("./obs-service.js");
const { FakeObs } = await import("./obs-server-harness.js");
const { addBroadcastListener } = await import("./broadcaster.js");
import type { ObsStatusDTO } from "../types/stage.js";

const fake = new FakeObs();
/** Every `obs:status` frame that went out, in order. */
const frames: ObsStatusDTO[] = [];
addBroadcastListener((channel, payload) => {
  if (channel === "obs:status") frames.push(payload as ObsStatusDTO);
});

/** The keepalive, shadowed by an own accessor as obs-record-clock.test.ts does. */
function setKeepalive(ms: number): void {
  Object.defineProperty(obsService, "anchorKeepaliveMs", { get: () => ms, configurable: true });
}

before(async () => {
  await fake.listen();
  Object.defineProperty(obsService, "reconnectBaseMs", { get: () => 100, configurable: true });
});
after(async () => {
  obsService.stop();
  await fake.close();
});
beforeEach(() => {
  obsService.stop();
  obsService.setConnectionListener(() => {});
  fake.reset();
  frames.length = 0;
  setKeepalive(60_000);
});

/** A port that refuses: bound, read, and closed again. */
async function refusingPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

/** [obs] warn lines, and every delay handed to scheduleIn, for the test. */
function watch(t: TestContext): { lines: string[]; delays: number[] } {
  const lines: string[] = [];
  const { warn, log } = console;
  console.warn = (...a: unknown[]) => {
    const line = a.map(String).join(" ");
    if (line.startsWith("[obs]")) lines.push(line);
  };
  console.log = () => {};
  const delays: number[] = [];
  const svc = obsService as unknown as { scheduleIn(ms: number): void };
  const real = svc.scheduleIn.bind(obsService);
  svc.scheduleIn = (ms: number) => {
    delays.push(ms);
    real(ms);
  };
  t.after(() => {
    console.warn = warn;
    console.log = log;
    delete (svc as { scheduleIn?: unknown }).scheduleIn;
  });
  return { lines, delays };
}

test("OBS: the replaced host's handshake failing is not the new host's failure", async (t) => {
  const { delays } = watch(t);
  const reports: { state: string; message: string | null }[] = [];
  obsService.setConnectionListener((state, message) => reports.push({ state, message }));
  const gone = await refusingPort();
  // Seen when the old handshake's failure reaches the catch and asks whether
  // its run is still current — or, with that check gone, when it reports.
  let staleHandled = false;
  const svc = obsService as unknown as { current(run: number): boolean };
  const realCurrent = svc.current.bind(obsService);
  svc.current = (run: number) => {
    const now = realCurrent(run);
    if (!now) staleHandled = true;
    return now;
  };
  t.after(() => {
    delete (svc as { current?: unknown }).current;
  });

  obsService.configure("127.0.0.1", gone, null);
  obsService.configure("127.0.0.1", fake.port, null); // before the first handshake can finish
  await until(() => obsService.getLatest().connected, "the new host to connect");
  await until(() => staleHandled || reports.some((r) => r.state === "error"), "the old handshake's failure to land");

  assert.deepEqual(
    reports.filter((r) => r.state === "error"),
    [],
    "the replaced host's failure was reported on the new one",
  );
  assert.equal(obsService.getLatest().connected, true, "the replaced host's failure blanked the new one");
  assert.deepEqual(delays, [], "the replaced host's failure queued a reconnect over the live connection");
});

test("OBS: a failure after the handshake is one line and one retry", async (t) => {
  const { lines, delays } = watch(t);
  // Something past the handshake throws — here the connection listener — so the
  // connect fails holding an adapter that has identified.
  obsService.setConnectionListener((state) => {
    if (state === "connected") throw new Error("listener failed");
  });

  obsService.configure("127.0.0.1", fake.port, null);
  await until(() => delays.length > 0, "the retry");
  // A second line and retry, when there is one, come from the same catch in the
  // same tick; a few turns is margin, not a wait for something in flight.
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));

  assert.equal(lines.length, 1, `one failure wrote ${lines.length} lines:\n${lines.join("\n")}`);
  assert.equal(delays.length, 1, `one failure queued ${delays.length} retries`);
});

const RECORDING = { outputActive: true, outputPaused: false, outputTimecode: "00:01:40.000", outputDuration: 100_000 };

test("OBS: a status read refused on connect is said and asked again, never published as stopped", async (t) => {
  // GUARD. Each seed read sat in a bare catch: a refused GetRecordStatus left
  // `recording` false with no line, and the keepalive only re-read a recording it
  // already knew about, so a recording that was rolling stayed "stopped" for the
  // whole connection with nothing in /log to say why.
  const { lines } = watch(t);
  setKeepalive(200);
  fake.recordStatus = { ...RECORDING };
  fake.outputActive = { GetStreamStatus: true };
  const refused = new Set<string>();
  fake.onRequest = (type) => {
    if (type === "GetRecordStatus" || type === "GetStreamStatus") {
      if (!refused.has(type)) {
        refused.add(type);
        return "refuse";
      }
    }
    return "answer";
  };

  obsService.configure("127.0.0.1", fake.port, null);
  await until(() => obsService.getLatest().connected, "the connection");
  assert.ok(
    lines.some((l) => l.includes("record anchor (connect) failed")),
    `a refused record read on connect wrote nothing:\n${lines.join("\n")}`,
  );
  assert.ok(lines.some((l) => l.includes("streaming state (connect) failed")), "a refused stream read wrote nothing");
  await until(
    () => obsService.getLatest().recording && obsService.getLatest().streaming,
    () => `the refused reads were never asked again: ${JSON.stringify(obsService.getLatest())}`,
  );
  assert.equal(obsService.getLatest().recordAnchorMs, 100_000, "the recovered recording carries no anchor");
});

test("OBS: an event that lands while the seed is read wins over the older read", async () => {
  // GUARD. The event folded into the OFFLINE snapshot (a frame saying
  // disconnected AND recording), and then the seed, read before the event,
  // overwrote it: a recording started during the connect read as stopped.
  fake.onRequest = (type) => {
    // OBS answered the record read (idle) first; the recording starts after it.
    if (type === "GetStreamStatus") {
      fake.recordStatus = { ...RECORDING };
      fake.pushEvent("RecordStateChanged", { outputActive: true, outputState: "OBS_WEBSOCKET_OUTPUT_STARTED" });
    }
    return "answer";
  };

  obsService.configure("127.0.0.1", fake.port, null);
  await until(() => obsService.getLatest().connected, "the connection");
  // The event's own record read, which follows it on the same socket, has landed.
  await sleep(100);

  assert.equal(obsService.getLatest().recording, true, "the seed read before the event overwrote it");
  assert.deepEqual(
    frames.filter((f) => !f.connected && f.recording),
    [],
    "an event during the seed was published on the offline snapshot",
  );
});

test("OBS: a link that stops answering is dropped and redialled", async (t) => {
  // GUARD. OBS sends nothing on an idle link and nothing read it while idle, so a
  // far end that vanished without a close (power cut, pulled cable) read as
  // connected until an operator's action timed out on it.
  const { lines } = watch(t);
  setKeepalive(200);
  obsService.configure("127.0.0.1", fake.port, null);
  await until(() => obsService.getLatest().connected, "the connection");
  const attempts = fake.attempts.length;
  fake.onRequest = () => "hold";

  await until(() => fake.attempts.length > attempts, "a redial after OBS went silent", 9000);
  assert.ok(
    lines.some((l) => l.includes("did not answer") && l.includes("reconnecting")),
    `the drop wrote no line:\n${lines.join("\n")}`,
  );
});

test("OBS: an idle link is read once per keepalive and publishes nothing", async () => {
  // The cost of the check above, held: one record read per keepalive, no frames.
  setKeepalive(200);
  obsService.configure("127.0.0.1", fake.port, null);
  await until(() => obsService.getLatest().connected, "the connection");
  const reads = fake.requests.length;
  const published = frames.length;
  const t0 = Date.now();
  await until(() => fake.requests.length - reads >= 2, "two keepalive reads");
  await sleep(300);
  const asked = fake.requests.slice(reads);
  assert.deepEqual([...new Set(asked)], ["GetRecordStatus"], "the keepalive asked for more than the record status");
  assert.ok(asked.length <= Math.floor((Date.now() - t0) / 200) + 2, `${asked.length} reads is more than one per keepalive`);
  assert.equal(frames.length - published, 0, "an idle keepalive published a frame");
});

test("OBS: Test connection sends the password the live connection sends", async () => {
  // GUARD. configure() trimmed the saved password and test() sent it raw, so a
  // password saved with a trailing space connected and failed Test, or the
  // other way round.
  fake.password = "secret";
  obsService.configure("127.0.0.1", fake.port, " secret ");
  await until(() => obsService.getLatest().connected, "the live connection with the trimmed password");

  const tested = await obsService.test("127.0.0.1", fake.port, " secret ");
  assert.equal(tested.ok, true, `Test failed on the password the live connection uses: ${tested.message}`);
});
