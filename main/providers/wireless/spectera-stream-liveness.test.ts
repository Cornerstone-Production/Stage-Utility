// A Spectera base station that goes away reads as offline, and one whose
// certificate changes is refused before the password is sent.
//
// The telemetry arrives on a receive-only HTTPS event stream. Nothing writes to
// that socket and nothing timed it, so a base station that lost power or network
// without closing the connection never produced an 'end' or an 'error': every
// pack stayed online at its last battery and RF figures, and the connection
// stayed "connected", for as long as the process ran.
//
// Real path: a loopback HTTPS server (certificate made for the run, which the
// driver remembers on its first connection as it does a base station's
// self-signed one) plays the base station. The idle window is shortened through
// the provider's own field; the device's real event cadence is not known, which
// is why a quiet stream is checked with a request before anything is marked
// offline.
//
// The certificate cases swap what that server presents: a certificate for
// another key (a factory reset, or another device at the address), one
// re-issued for the same key, and one for the same key that expired in 2021.
// What matters is what reaches the server, so each counts the requests it
// records and the Authorization headers on them.

import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import type * as http from "node:http";

import type { CertificateEvent, DeviceStatus, Failure, TlsPin } from "../../types/devices.js";
import type { ConnectionState } from "../../types/integrations.js";
import { captureConsoleDuringAsync } from "../../services/fixtures/capture-console.js";
import { makeCertificate, startSelfSignedServer, type CertificatePair, type SelfSignedServer } from "../../services/fixtures/self-signed-page.js";
import { SennheiserSpectera } from "./sennheiser-spectera.js";
import { certificateFromPem } from "./tls-certificate.js";
import { until as waitUntil } from "../../services/fixtures/within.js";

const IDLE_MS = 120;
const SESSION = "0f0e0d0c-test";

/** How the stand-in base station behaves once the stream is open. */
type Mode =
  | "dead" // stream goes silent and the check is never answered: power cut
  | "quiet" // stream goes silent but the box answers the check: idle, alive
  | "mute" // accepts the stream request and never answers it at all
  | "notfound"; // answers the stream request 404: a wrong port, or API access off

let mode: Mode = "dead";
/** What the stand-in answers the subscription PUT with. */
let putStatus = 200;
let server: SelfSignedServer;
const held = new Set<http.ServerResponse>();
/** What the server presents unless a case swaps it, and what the cases remember. */
const original: CertificatePair = makeCertificate();
/** Run when the stream request arrives, before it is answered. */
let onStream: (() => void) | null = null;

before(async () => {
  server = await startSelfSignedServer((req, res) => {
    const url = req.url ?? "";
    if (req.method === "GET" && url === "/api/ssc/state/subscriptions") {
      onStream?.();
      if (mode === "mute") {
        held.add(res);
        return;
      }
      if (mode === "notfound") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ sessionUUID: SESSION })}\n\n`);
      res.write(
        `data: ${JSON.stringify({ address: "/api/mts/paired/all/sek1", value: { name: "Lead", state: "Connected", battery: { gauge: 80 } } })}\n\n`,
      );
      held.add(res); // and then nothing, ever
      return;
    }
    if (req.method === "PUT") {
      res.writeHead(putStatus).end();
      return;
    }
    // Anything else is the driver checking on a quiet stream.
    if (mode === "quiet") res.writeHead(200).end("{}");
    else held.add(res);
  }, original);
});

after(async () => {
  held.clear();
  await server.close();
});

type Watch = { p: SennheiserSpectera; states: ConnectionState[]; messages: (Failure | null)[]; statuses: DeviceStatus[]; certs: CertificateEvent[] };

/**
 * `timeoutMs` bounds the connect and handshake (the agent's and the reader's)
 * and the wait for the check's answer. `opens` is whether the stand-in base
 * station answers the stream request and the case expects it up. When it does,
 * the short idle window is applied only once the stream is up: the provider
 * arms its watchdog before the request is answered, so a 120 ms window set from
 * the start also times the TLS handshake and the first reply, and a loaded
 * runner that is slower than that closes the stream before it ever opens (the
 * case then reads "never read online"). When it does not (mute, 404, and the
 * certificate cases that are refused) the short window from the start is what
 * applies. The rest of the options go to connect().
 */
async function watch(m: Mode, timeoutMs = 500, { opens = true, ...cfg }: { opens?: boolean } & Record<string, unknown> = {}): Promise<Watch> {
  mode = m;
  const p = new SennheiserSpectera();
  const knobs = p as unknown as { idleMs: number; timeoutMs: number; reconnectMs: number; armStreamWatchdog(): void };
  knobs.idleMs = opens ? 60_000 : IDLE_MS;
  knobs.timeoutMs = timeoutMs;
  // Retries as soon as the service window allows, so a case can watch several.
  knobs.reconnectMs = 1;
  const states: ConnectionState[] = [];
  const messages: (Failure | null)[] = [];
  const statuses: DeviceStatus[] = [];
  const certs: CertificateEvent[] = [];
  p.onConnectionStateChange((s, m) => {
    states.push(s);
    messages.push(m);
  });
  p.onStatus((s) => statuses.push(s));
  p.onCertificate((e) => certs.push(e));
  await p.connect({ host: "localhost", port: server.port, password: "pw", ...cfg });
  if (opens) {
    await waitUntil(() => states.includes("connected"), "the stream to open", 10_000);
    knobs.idleMs = IDLE_MS;
    knobs.armStreamWatchdog(); // the window is read when armed; re-arm so the short one applies from now
  }
  return { p, states, messages, statuses, certs };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll until `ok()` or the deadline: a loaded runner is slower, not different. */
const until = (ok: () => boolean, ms = 3_000): Promise<boolean> =>
  waitUntil(ok, "the condition", ms).then(() => true, () => false);

describe("a Spectera stream that goes silent", () => {
  it("reads offline when the base station stops answering", async () => {
    const { p, states, statuses } = await watch("dead");
    try {
      assert.ok(
        await until(() => statuses.some((s) => s.channelId === "sek1" && s.online)),
        "the pack never read online, so this case proves nothing",
      );
      assert.ok(states.includes("connected"), "the stream never connected, so this case proves nothing");
      // The first retry is 3 s away, so nothing can flip it back inside this deadline.
      assert.ok(
        await until(() => p.getConnectionState() !== "connected", 2_500),
        "the base station went silent and stopped answering, and the connection still reads connected",
      );
      const last = statuses.filter((s) => s.channelId === "sek1").at(-1);
      assert.equal(last?.online, false, "the pack still reads online at its last battery figure");
    } finally {
      await p.disconnect();
    }
  });

  it("stays connected while a quiet base station answers the check", async () => {
    // A generous check timeout: this case asserts the box is NOT dropped, so a
    // slow TLS handshake on a loaded runner must not decide it.
    const { p, states } = await watch("quiet", 1_000);
    try {
      await wait(900); // several idle windows
      assert.equal(p.getConnectionState(), "connected", `a healthy, quiet base station was dropped: ${states.join(" → ")}`);
      assert.ok(!states.includes("error"), `a healthy, quiet base station flapped: ${states.join(" → ")}`);
    } finally {
      await p.disconnect();
    }
  });

  it("gives up on a stream request that is never answered", async () => {
    const { p, states } = await watch("mute", 5_000, { opens: false });
    try {
      assert.ok(
        await until(() => states.includes("error"), 2_500),
        `the request was accepted and never answered, and the connection sat at: ${states.join(" → ")}`,
      );
    } finally {
      await p.disconnect();
    }
  });

  it("hangs up on a check still in flight when the connection is turned off", async () => {
    const { p } = await watch("dead", 10_000);
    try {
      const inner = p as unknown as { probe: http.ClientRequest | null };
      assert.ok(await until(() => inner.probe !== null), "no check was ever sent, so this case proves nothing");
      const probe = inner.probe!;
      await p.disconnect();
      assert.equal(probe.destroyed, true, "the check outlived the connection it was checking");
      assert.equal(probe.listenerCount("response"), 0, "the check's response handler survived the teardown");
    } finally {
      await p.disconnect();
    }
  });

  it("reads error, not connecting, when the base station answers the stream with a 404", async () => {
    const { p, states, messages } = await watch("notfound", 5_000, { opens: false });
    try {
      assert.ok(
        await until(() => states.includes("error"), 2_500),
        `a base station answering 404 left the connection at: ${states.join(" → ")}`,
      );
      assert.equal(messages[states.indexOf("error")]?.cause, "Stream refused", "the card would say a bare Error");
      assert.match(messages[states.indexOf("error")]?.detail ?? "", /HTTP 404/);
    } finally {
      await p.disconnect();
    }
  });

  it("takes the sentence off the card once the base station answers again", async () => {
    const w = await watch("notfound", 5_000, { opens: false });
    try {
      assert.ok(await until(() => w.states.includes("error"), 2_500), `never failed: ${w.states.join(" → ")}`);
      mode = "quiet"; // the retry, at 1 ms, now reaches a working stream
      assert.ok(await until(() => w.states.at(-1) === "connected", 5_000), `never recovered: ${w.states.join(" → ")}`);
      assert.equal(w.messages.at(-1), null, "a recovered connection kept saying why it failed");
    } finally {
      await w.p.disconnect();
    }
  });

  it("says the telemetry subscription was refused, though the stream is open", async () => {
    putStatus = 403;
    try {
      const w = await watch("quiet", 1_000, { opens: true });
      try {
        assert.ok(await until(() => w.states.at(-1) === "error", 3_000), `the refusal left the card at: ${w.states.join(" → ")}`);
        assert.equal(w.messages.at(-1)?.cause, "Subscription refused");
        assert.match(w.messages.at(-1)?.detail ?? "", /telemetry subscription \(HTTP 403\)/);
      } finally {
        await w.p.disconnect();
      }
    } finally {
      putStatus = 200;
    }
  });
});

// ── The remembered certificate ────────────────────────────────────────────────

const TRUSTED_AT = "2026-09-14T10:00:00.000Z";
const pinOf = (pair: CertificatePair): TlsPin => {
  const c = certificateFromPem(pair.cert);
  return { certPem: c.pem, certSha256: c.certSha256, spkiSha256: c.spkiSha256, trustedAt: TRUSTED_AT };
};
const sha = (pair: CertificatePair) => certificateFromPem(pair.cert).certSha256;
const pinned = (certs: CertificateEvent[]) => certs.flatMap((e) => ("pin" in e ? [e.pin] : []));
const changes = (certs: CertificateEvent[]) => certs.flatMap((e) => ("change" in e ? [e.change] : []));
const said = (lines: string[], what: string) => lines.filter((l) => l.startsWith("[spectera]") && l.includes(what));

describe("a Spectera base station's certificate", () => {
  const other = makeCertificate();
  /** Requests recorded since `from`, as `METHOD url (auth)`. */
  const since = (from: number) => server.requests.slice(from).map((r) => `${r.method} ${r.url}${r.authorization ? " (auth)" : ""}`);

  afterEach(async () => {
    onStream = null;
    for (const r of held) r.destroy();
    held.clear();
    server.present(original);
    // A subscription sent just before a case disconnected can still be on the
    // wire; it must be recorded here, not counted against the next case.
    await waitUntil(async () => (await server.openConnections()) === 0, "the last case's connections to close");
  });

  it("is remembered on the first connection, before the stream opens", async () => {
    let w: Watch | undefined;
    const lines = await captureConsoleDuringAsync(["log", "warn"], async () => {
      w = await watch("quiet", 1_000);
      await waitUntil(() => w!.states.includes("connected"), "the first connection to stream");
    });
    try {
      assert.deepEqual(pinned(w!.certs).map((p) => p.certSha256), [sha(original)], "the first connection remembered no certificate, or another one");
      assert.equal(said(lines, "certificate remembered (SHA-256 ").length, 1, JSON.stringify(lines));
    } finally {
      await w!.p.disconnect();
    }
  });

  it("connects to the remembered certificate without reading it again", async () => {
    const { p, states, certs } = await watch("quiet", 1_000, { tlsPin: pinOf(original) });
    try {
      await waitUntil(() => states.includes("connected"), "the pinned connection to stream");
      assert.deepEqual(certs, [], "a connection with a remembered certificate remembered one again");
    } finally {
      await p.disconnect();
    }
  });

  it("refuses a certificate for another key before a request is sent, and says so once", async () => {
    server.present(other);
    const from = server.requests.length;
    let w: Watch | undefined;
    const lines = await captureConsoleDuringAsync(["log", "warn"], async () => {
      w = await watch("quiet", 1_000, { opens: false, tlsPin: pinOf(original) });
      // Either way: a request arriving is the failure this case is for, and must say so.
      await waitUntil(() => w!.states.includes("error") || since(from).length > 0, "the refused connection to read error");
      assert.deepEqual(since(from), [], "a request reached a base station presenting a certificate for another key");
      // Retries carry on, on the usual backoff: wait for one more refusal.
      await waitUntil(() => w!.states.filter((s) => s === "error").length >= 2, "a retry to be refused too", 5_000);
    });
    try {
      assert.deepEqual(since(from), [], "a retry reached a base station presenting a certificate for another key");
      assert.deepEqual(
        changes(w!.certs)[0],
        { presentedSha256: sha(other), presentedValidFrom: certificateFromPem(other.cert).validFrom, rememberedSha256: sha(original), rememberedAt: TRUSTED_AT },
        "the change was not reported, or not as presented",
      );
      assert.deepEqual(pinned(w!.certs), [], "a certificate for another key was remembered without the operator");
      const line = said(lines, "presented a different certificate");
      assert.equal(line.length, 1, `expected one line for the change across its retries. Saw: ${JSON.stringify(lines)}`);
      assert.ok(line[0]!.endsWith("refused before sending the password"), line[0]);
    } finally {
      await w!.p.disconnect();
    }
  });

  it("takes a certificate re-issued for the same key in its place, keeps when it was trusted, and connects", async () => {
    const reissued = makeCertificate({ key: original.key });
    server.present(reissued);
    let w: Watch | undefined;
    const lines = await captureConsoleDuringAsync(["log", "warn"], async () => {
      w = await watch("quiet", 1_000, { tlsPin: pinOf(original) });
      await waitUntil(() => w!.states.includes("connected"), "the re-issued certificate to connect");
      await waitUntil(() => pinned(w!.certs).length > 0, "the re-issued certificate to be remembered");
    });
    try {
      assert.deepEqual(w!.states, ["connecting", "connected"], "a re-issue for the same key should connect at once, with no refusal and no reconnect");
      assert.deepEqual(pinned(w!.certs).map((p) => [p.certSha256, p.trustedAt]), [[sha(reissued), TRUSTED_AT]]);
      assert.deepEqual(changes(w!.certs).filter((c) => c !== null), [], "a re-issue for the same key was reported as a change");
      assert.equal(said(lines, "certificate re-issued with the same key (now ").length, 1, JSON.stringify(lines));
    } finally {
      await w!.p.disconnect();
    }
  });

  it("connects again, and clears the change, when the remembered base station answers again", async () => {
    server.present(other);
    const { p, states, certs } = await watch("quiet", 1_000, { opens: false, tlsPin: pinOf(original) });
    try {
      await waitUntil(() => changes(certs).some((c) => c !== null), "the change to be reported");
      server.present(original);
      await waitUntil(() => states.at(-1) === "connected", "a retry to reach the remembered base station", 5_000);
      assert.equal(changes(certs).at(-1), null, "the change outlived the remembered base station answering");
    } finally {
      await p.disconnect();
    }
  });

  it("marks packs offline with their last readings when the certificate changes mid-service", async () => {
    const { p, states, statuses } = await watch("quiet", 1_000, { tlsPin: pinOf(original) });
    try {
      await waitUntil(() => statuses.some((s) => s.channelId === "sek1" && s.online), "the pack to read online");
      server.present(other);
      for (const r of held) r.destroy(); // the stream drops, and the retry meets the new certificate
      await waitUntil(() => states.at(-1) === "error", "the refused retry to read error");
      const last = statuses.filter((s) => s.channelId === "sek1").at(-1);
      assert.equal(last?.online, false, "the pack still reads online");
      assert.equal(last?.battery, 80, "the pack lost its last battery reading");
    } finally {
      await p.disconnect();
    }
  });

  it("sends the subscription and the check on a quiet stream only to the remembered certificate", async () => {
    // The stream is answered on the remembered certificate; every connection
    // after it meets another key, so the subscription and the check must be refused.
    onStream = () => server.present(other);
    const from = server.requests.length;
    const { p, states } = await watch("quiet", 300, { tlsPin: pinOf(original) });
    try {
      await waitUntil(() => states.includes("connected"), "the stream to open");
      await waitUntil(() => states.includes("error") || since(from).length > 1, "the refused check to end the stream", 5_000);
      assert.deepEqual(since(from), ["GET /api/ssc/state/subscriptions (auth)"], "a request after the stream's own reached another certificate");
    } finally {
      await p.disconnect();
    }
  });

  it("connects to an expired certificate for the remembered key: trust is the key, not the dates", async () => {
    // A base station's factory certificate outlives its dates, and a Pi's clock
    // can be wrong. Node's own check refused both for good.
    const expired = makeCertificate({ key: original.key, expired: true });
    server.present(expired);
    const { p, states, certs } = await watch("quiet", 1_000, { tlsPin: pinOf(original) });
    try {
      await waitUntil(() => states.includes("connected") || states.filter((s) => s === "error").length >= 2, "the expired certificate to connect or be refused");
      assert.ok(states.includes("connected"), `an expired certificate for the remembered key was refused: ${states.join(" → ")}`);
      assert.deepEqual(changes(certs).filter((c) => c !== null), [], "an expired certificate for the remembered key was reported as a change");
    } finally {
      await p.disconnect();
    }
  });
});

describe("a Spectera connection whose remembered certificate cannot be read", () => {
  afterEach(async () => {
    server.present(original);
    for (const r of held) r.destroy();
    held.clear();
    await waitUntil(async () => (await server.openConnections()) === 0, "the last case's connections to close");
  });

  it("sends nothing, reports the change, and connects once the operator trusts what is presented", async () => {
    // Treated as a remembered certificate changed, never as a first connection:
    // that would trust whatever answers.
    const from = server.requests.length;
    const { p, states, certs } = await watch("quiet", 1_000, { opens: false, tlsPin: { certPem: "-----BEGIN CERTIFICATE-----\ndamaged\n-----END CERTIFICATE-----", trustedAt: TRUSTED_AT } });
    try {
      await waitUntil(() => states.includes("error") || server.requests.length > from, "the connection to be refused");
      assert.deepEqual(server.requests.slice(from), [], "the password went to a base station while the remembered certificate could not be read");
      assert.deepEqual(pinned(certs), [], "a certificate was remembered without the operator");
      const change = changes(certs).find((c) => c !== null);
      assert.equal(change?.presentedSha256, sha(original), "the change does not say what is presented");
      assert.equal(change?.rememberedSha256, "", "the change should say the remembered certificate is unreadable");
      assert.deepEqual(await p.trustPresented(sha(original)), { ok: true });
      await waitUntil(() => states.at(-1) === "connected", "the trusted connection to stream");
      assert.equal(pinned(certs).at(-1)?.certSha256, sha(original));
    } finally {
      await p.disconnect();
    }
  });
});

describe("trusting a Spectera certificate", () => {
  it("says so when the base station cannot be reached", async () => {
    const closed = await startSelfSignedServer((_req, res) => res.end());
    const port = closed.port;
    await closed.close();
    const p = new SennheiserSpectera();
    (p as unknown as { reconnectMs: number }).reconnectMs = 60_000;
    try {
      await p.connect({ host: "127.0.0.1", port, password: "pw", tlsPin: pinOf(original) });
      const out = await p.trustPresented(sha(original));
      assert.ok(!out.ok && /could not be reached/.test(out.reason), JSON.stringify(out));
    } finally {
      await p.disconnect();
    }
  });
});

describe("a Spectera connection with no API password", () => {
  it("remembers the certificate but sends nothing, says so once, and does not retry", async () => {
    // The base station keeps its API off until a password is set, so a request
    // without one can only be refused: a moved address, which clears the
    // password, sent one with nothing in it before the operator's save landed.
    const from = server.requests.length;
    let w: Watch | undefined;
    const lines = await captureConsoleDuringAsync(["log", "warn"], async () => {
      w = await watch("quiet", 1_000, { opens: false, password: "" });
      // Either way: a request arriving is the failure this case is for, and must say so.
      await waitUntil(() => w!.states.includes("error") || server.requests.length > from, "the connection to stop");
      await new Promise((r) => setTimeout(r, 1_500)); // past the shortest retry
    });
    try {
      assert.deepEqual(server.requests.slice(from), [], "a request went out with no password");
      assert.deepEqual(pinned(w!.certs).map((p) => p.certSha256), [sha(original)], "the certificate was not remembered");
      assert.equal(w!.states.filter((s) => s === "connecting").length, 1, `it retried: ${w!.states.join(" → ")}`);
      assert.equal(said(lines, "has no API password; not connecting until one is set").length, 1, JSON.stringify(lines));
      assert.deepEqual(
        w!.messages[w!.states.lastIndexOf("error")],
        { cause: "No API password", detail: "No API password is set · add it under Wireless Gear" },
        "the card would say a bare Error",
      );
    } finally {
      await w!.p.disconnect();
    }
  });
});
