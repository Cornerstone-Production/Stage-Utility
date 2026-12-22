// The screenshot server's network sandbox, run for real.
//
// The preload exists so a screenshot run cannot dial a real device. That is only
// true if it refuses every way out of the machine, not just `fetch`, so this
// starts a child process the way lib/server.ts starts the server (`--import tsx
// --import preload.ts`) and has it try each way: raw TCP and TLS, an HTTP
// request (which dials through `net`), a host name, UDP to a public address,
// broadcast and multicast, a connected UDP socket, and joining a multicast group.
// Each must be refused BY THE SANDBOX, which says so in its error: a timeout, an
// EACCES from the OS or an ENOTFOUND from DNS is not the guard working, and on the
// unguarded preload that is all a test that only expected "an error" would see.
// Loopback must still work both ways, or the real server could not run under it,
// and the existing allows must too: an invented wireless receiver reaches the fake
// Shure on loopback, by either way of calling connect, and a datagram to a private
// address is kept on loopback.
//
// Every refused destination is a documentation address (192.0.2.1, RFC 5737), a
// reserved name (.invalid), or broadcast and multicast to the discard port 9, so a
// run against a broken preload sends nothing anyone receives.
//
// Proved red against the preload before this commit: every refused case came back
// "sent", "joined" or a timeout.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(HERE, "..", "..");
const PRELOAD = path.join(HERE, "preload.ts");

/** What the child tries, each settled within a second and a half, printed as one JSON object. */
const PROBE = String.raw`
import dgram from "node:dgram";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";
import * as dnsPromises from "node:dns/promises";

const DOC = "192.0.2.1";
const RECEIVER = "192.168.1.41"; // an invented receiver, answered by fakes/shure.ts
const LIMIT = 1500;
const settle = (start) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), LIMIT);
    start((outcome) => {
      clearTimeout(timer);
      resolve(outcome);
    });
  });
const said = (err) => "error: " + err.message + (err.cause ? " / " + err.cause.message : "");

const tcp = (connect) =>
  settle((done) => {
    const sock = connect();
    sock.on("connect", () => {
      done("connected");
      sock.destroy();
    });
    sock.on("secureConnect", () => sock.destroy());
    sock.on("error", (err) => done(said(err)));
  });

const udpSend = (address, { broadcast = false, long = false } = {}) =>
  settle((done) => {
    const sock = dgram.createSocket("udp4");
    sock.on("error", (err) => done(said(err)));
    sock.bind(0, () => {
      if (broadcast) sock.setBroadcast(true);
      const sent = (err) => {
        done(err ? said(err) : "sent");
        sock.close();
      };
      // The long form puts offset and length before the port and address.
      if (long) sock.send(Buffer.from("x"), 0, 1, 9, address, sent);
      else sock.send(Buffer.from("x"), 9, address, sent);
    });
  });

const results = {};
const loopbackServer = net.createServer((s) => s.end());
await new Promise((r) => loopbackServer.listen(0, "127.0.0.1", r));
const receiver = dgram.createSocket("udp4");
await new Promise((r) => receiver.bind(0, "127.0.0.1", r));

const tasks = {
  "tcp to a documentation address": () => tcp(() => net.connect({ host: DOC, port: 9 })),
  "tcp by port and host": () => tcp(() => new net.Socket().connect(9, DOC)),
  "tcp to a host name": () => tcp(() => net.connect(9, "console.invalid")),
  "tls": () => tcp(() => tls.connect({ host: DOC, port: 9, rejectUnauthorized: false })),
  "http": () =>
    settle((done) => {
      const req = http.get("http://" + DOC + ":9/", () => done("answered"));
      req.on("error", (err) => done(said(err)));
    }),
  "udp to a documentation address": () => udpSend(DOC),
  "udp to a documentation address, long form": () => udpSend(DOC, { long: true }),
  "udp broadcast": () => udpSend("255.255.255.255", { broadcast: true }),
  "udp multicast": () => udpSend("239.255.0.1"),
  "udp to a host name": () => udpSend("console.invalid"),
  "udp connected": () =>
    settle((done) => {
      const sock = dgram.createSocket("udp4");
      sock.on("error", (err) => done(said(err)));
      sock.connect(9, DOC, () => {
        sock.send(Buffer.from("x"), (err) => {
          done(err ? said(err) : "sent");
          sock.close();
        });
      });
    }),
  "multicast membership": () =>
    settle((done) => {
      const sock = dgram.createSocket("udp4");
      sock.bind(0, () => {
        try {
          sock.addMembership("239.255.0.1");
          done("joined");
        } catch (err) {
          done(said(err));
        }
        sock.close();
      });
    }),
  "fetch": () =>
    settle((done) => fetch("http://" + DOC + ":9/").then(() => done("answered"), (err) => done(said(err)))),
  // osc-manager resolves a target named by host name through node:dns/promises, outside any socket.
  "dns lookup, promise form": () =>
    settle((done) => dnsPromises.lookup("console.invalid", { all: true }).then(() => done("answered"), (err) => done(said(err)))),
  "dns lookup, callback form": () =>
    settle((done) => dns.lookup("console.invalid", (err) => done(err ? said(err) : "answered"))),
  "dns resolve": () => settle((done) => dnsPromises.resolve4("console.invalid").then(() => done("answered"), (err) => done(said(err)))),
  "dns lookup of loopback": () => settle((done) => dnsPromises.lookup("localhost").then((a) => done("resolved " + typeof a.address), (err) => done(said(err)))),
  "dns lookup of an address": () => settle((done) => dnsPromises.lookup(DOC).then((a) => done("resolved " + a.address), (err) => done(said(err)))),
  "tcp to a receiver": () => tcp(() => new net.Socket().connect(2202, RECEIVER)),
  "tcp to a receiver by options": () => tcp(() => net.connect({ host: RECEIVER, port: 2202 })),
  "udp to a private address": () => udpSend("192.168.1.80"),
  "tcp to loopback": () => tcp(() => net.connect(loopbackServer.address().port, "127.0.0.1")),
  "udp to loopback": () =>
    settle((done) => {
      receiver.once("message", () => done("received"));
      const sock = dgram.createSocket("udp4");
      sock.send(Buffer.from("x"), receiver.address().port, "127.0.0.1", (err) => {
        if (err) done(said(err));
        sock.close();
      });
    }),
};
await Promise.all(Object.entries(tasks).map(async ([name, run]) => (results[name] = await run())));
console.log(JSON.stringify(results));
process.exit(0);
`;

const made: string[] = [];
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

function runUnderPreload(): Record<string, string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docs-shots-preload-"));
  made.push(dir);
  const probe = path.join(dir, "probe.mjs");
  fs.writeFileSync(probe, PROBE);
  const r = spawnSync(process.execPath, ["--import", "tsx", "--import", PRELOAD, probe], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(r.status, 0, `the probe did not finish: ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, string>;
}

describe("the screenshot preload's network sandbox", () => {
  it("refuses every way off the machine, by its own refusal, and leaves loopback working", () => {
    const got = runUnderPreload();
    const refused = (outcome: string | undefined) => (outcome?.includes("[docs-screenshots] refused") ? "refused" : outcome);
    assert.deepEqual(
      Object.fromEntries(Object.entries(got).map(([k, v]) => [k, refused(v)])),
      {
        "dns lookup of an address": "resolved 192.0.2.1",
        "dns lookup of loopback": "resolved string",
        "dns lookup, callback form": "refused",
        "dns lookup, promise form": "refused",
        "dns resolve": "refused",
        "fetch": "refused",
        "http": "refused",
        "multicast membership": "refused",
        "tcp by port and host": "refused",
        "tcp to a documentation address": "refused",
        "tcp to a host name": "refused",
        "tcp to a receiver": "connected",
        "tcp to a receiver by options": "connected",
        "tcp to loopback": "connected",
        "tls": "refused",
        "udp broadcast": "refused",
        "udp connected": "refused",
        "udp multicast": "refused",
        "udp to a documentation address": "refused",
        "udp to a documentation address, long form": "refused",
        "udp to a host name": "refused",
        "udp to a private address": "sent",
        "udp to loopback": "received",
      },
    );
  });
});
