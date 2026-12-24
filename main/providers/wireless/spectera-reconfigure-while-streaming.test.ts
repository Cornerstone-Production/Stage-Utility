// Reconfiguring a Spectera connection while its event stream is live must leave
// the NEW stream up.
//
// Saving the settings (connect() again) and accepting a presented certificate
// (trustPresented) both abort the old stream and open the new one in the same
// tick. The old request's own listeners are stripped on the way (discardRequest),
// but its RESPONSE keeps `end` and `close` handlers that call onStreamClosed():
// if Node delivers the old response's close after the new request exists, that
// handler would tear the new stream down, mark the packs offline and queue a
// reconnect: a needless flap on every save.
//
// Real path: a loopback HTTPS server plays the base station and holds each
// stream's response open. Two orderings of the old response's end are driven on
// the server side: after the new request was accepted, and in the same tick it
// arrives. (The client's own abort of the old socket delivers the old response's
// close in whatever order Node does; that is the ordering this settles.)
//
// Timers in play, and their values here (production in brackets):
//   idle watchdog   120 ms  (20 s)   set once the new stream has spoken, then re-armed
//   check timeout   500 ms  (10 s)   the quiet stand-in answers the check at once
//   reconnect       150 ms  (3 s)    connect() route; trustPresented resets it to the
//                                    real 3 s, which a flap is seen BEFORE, as the
//                                    error state and a pending reconnect, not by waiting it out
// The observation window runs 1 s after the new stream's first event: past the
// idle watchdog many times over, past the check timeout, and past the 150 ms
// back-off. The 3 s back-off after trustPresented is covered by asserting that no
// reconnect is pending at all, which a flap would have set.

import assert from "node:assert/strict";
import { afterEach, before, after, describe, it } from "node:test";
import type * as http from "node:http";

import type { DeviceStatus } from "../../types/devices.js";
import type { ConnectionState } from "../../types/integrations.js";
import { makeCertificate, startSelfSignedServer, type CertificatePair, type SelfSignedServer } from "../../services/fixtures/self-signed-page.js";
import { SennheiserSpectera } from "./sennheiser-spectera.js";
import { certificateFromPem } from "./tls-certificate.js";
import { until } from "../../services/fixtures/within.js";

const IDLE_MS = 120;
const WINDOW_MS = 1_000;
const SESSION = "0f0e0d0c-test";

let server: SelfSignedServer;
const original: CertificatePair = makeCertificate();
/** Every stream response the stand-in has answered, oldest first. */
let streams: http.ServerResponse[] = [];
/** Run as the Nth stream request arrives (1-based), before it is answered. */
let onStreamRequest: ((n: number) => void) | null = null;

/** Stream requests the stand-in has recorded in the case running now. */
const streamRequests = () => server.requests.slice(seenBefore).filter((r) => r.method === "GET" && r.url === "/api/ssc/state/subscriptions").length;
let seenBefore = 0;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  server = await startSelfSignedServer((req, res) => {
    const url = req.url ?? "";
    if (req.method === "GET" && url === "/api/ssc/state/subscriptions") {
      onStreamRequest?.(streamRequests());
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ sessionUUID: SESSION })}\n\n`);
      res.write(`data: ${JSON.stringify({ address: "/api/mts/paired/all/sek1", value: { name: "Lead", state: "Connected", battery: { gauge: 80 } } })}\n\n`);
      streams.push(res); // held open: the old one is ended by the case
      return;
    }
    if (req.method === "PUT") res.writeHead(200).end();
    else res.writeHead(200).end("{}"); // the check on a quiet stream
  }, original);
});

after(async () => {
  await server.close();
});

afterEach(async () => {
  onStreamRequest = null;
  for (const r of streams) r.destroy();
  streams = [];
  await until(async () => (await server.openConnections()) === 0, "the case's connections to close");
});

type Inner = { idleMs: number; timeoutMs: number; reconnectMs: number; reconnectPending: boolean; req: { destroyed: boolean } | null; armStreamWatchdog(): void };

async function streaming() {
  seenBefore = server.requests.length;
  const p = new SennheiserSpectera();
  const inner = p as unknown as Inner;
  inner.idleMs = 60_000; // the short window is applied once a stream has spoken, as the liveness test does
  inner.timeoutMs = 500;
  inner.reconnectMs = 150;
  const states: ConnectionState[] = [];
  const statuses: DeviceStatus[] = [];
  p.onConnectionStateChange((s) => states.push(s));
  p.onStatus((s) => statuses.push(s));
  const cert = certificateFromPem(original.cert);
  const tlsPin = { certPem: cert.pem, certSha256: cert.certSha256, spkiSha256: cert.spkiSha256, trustedAt: "2026-09-14T10:00:00.000Z" };
  const cfg = { host: "localhost", port: server.port, password: "pw", tlsPin };
  await p.connect(cfg);
  await until(() => states.includes("connected"), "the first stream to open", 10_000);
  await until(() => statuses.some((s) => s.channelId === "sek1" && s.online), "the pack to read online");
  return { p, inner, states, statuses, cfg, sha: cert.certSha256 };
}

/** What the connection did from `fromState` and `fromStatus` on, once the new stream had its first event and was watched for the window. */
async function observe(w: Awaited<ReturnType<typeof streaming>>, fromState: number, fromStatus: number): Promise<void> {
  // The new stream speaks, or the old one's close has already torn it down.
  await until(() => w.states.slice(fromState).some((s) => s === "connected" || s === "error"), "the new stream to open or fail", 10_000).catch(() => {});
  w.inner.idleMs = IDLE_MS;
  w.inner.armStreamWatchdog();
  await wait(WINDOW_MS);
  const since = w.states.slice(fromState);
  assert.deepEqual(since, ["connecting", "connected"], `the new stream was torn down or flapped: ${since.join(" → ")}`);
  assert.deepEqual(
    w.statuses.slice(fromStatus).filter((s) => !s.online).map((s) => s.channelId),
    [],
    "a pack read offline after the settings were saved",
  );
  assert.equal(w.inner.reconnectPending, false, "a reconnect was queued for a stream that is up");
  assert.equal(w.inner.req?.destroyed, false, "the new stream's request was aborted");
  assert.equal(streamRequests(), 2, "the stand-in saw other than exactly one new stream request");
  assert.equal(w.p.getConnectionState(), "connected");
}

describe("reconfiguring a Spectera connection while its stream is live", () => {
  for (const [ordering, endOld] of [
    ["the old response ends after the new request was accepted", "after"],
    ["the old response ends in the tick the new request arrives", "same-tick"],
  ] as const) {
    describe(ordering, () => {
      const arrange = (): void => {
        if (endOld === "same-tick") onStreamRequest = (n) => n === 2 && streams[0]?.end();
      };
      const endOldAfter = async (): Promise<void> => {
        if (endOld !== "after") return;
        // A new request torn down before it was sent never arrives: the observation
        // below then names what happened to it, which is the clearer failure.
        await until(() => streamRequests() === 2, "the new stream request to be accepted", 1_500).catch(() => {});
        streams[0]!.end();
      };

      it("saving the settings (connect again) leaves the new stream up", async () => {
        const w = await streaming();
        try {
          const fromState = w.states.length;
          const fromStatus = w.statuses.length;
          arrange();
          await w.p.connect(w.cfg);
          await endOldAfter();
          await observe(w, fromState, fromStatus);
        } finally {
          await w.p.disconnect();
        }
      });

      it("accepting the presented certificate (trustPresented) leaves the new stream up", async () => {
        const w = await streaming();
        try {
          const fromState = w.states.length;
          const fromStatus = w.statuses.length;
          arrange();
          assert.deepEqual(await w.p.trustPresented(w.sha), { ok: true });
          await endOldAfter();
          await observe(w, fromState, fromStatus);
        } finally {
          await w.p.disconnect();
        }
      });
    });
  }
});
