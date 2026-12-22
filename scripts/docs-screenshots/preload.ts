// preload.ts — loaded into the screenshot server with `node --import`.
//
// The server under capture runs the app's own, unmodified code. This file changes
// what its process can reach, so a screenshot run cannot touch anything real.
// Loopback (127.0.0.0/8, ::1, localhost) is the only destination left alone;
// everything else is refused, by default, before any DNS lookup:
//
//   fetch                 Planning Center (api.planningcenteronline.com) is answered
//                         by fakes/pco.ts. Every other host is refused, so no update
//                         check, scores feed or photo CDN is ever contacted.
//   TCP and TLS           every net.Socket connect, which is also what http, https,
//                         tls and ws dial through. The invented wireless receivers
//                         (192.168.1.41/42:2202) are redirected to fakes/shure.ts on
//                         loopback. Any other host, private, public or a name, is
//                         refused with an error on the socket.
//   UDP                   a datagram to a private IPv4 address (an OSC target, a
//                         discovery reply to a pretend Pi) is redirected to
//                         loopback, where nothing listens. Any other destination,
//                         broadcast, multicast, public or a name, is refused, on a
//                         connected socket too, and so is joining a multicast
//                         group. A probe from a pretend device arrives from
//                         loopback; it is given the LAN source address the device
//                         claims, so the Screens page names it.
//
// A refusal is the error Node would give for an unreachable host, in the same
// place (the socket's error event, or the send callback), so the app's own
// failure handling runs; its message starts "[docs-screenshots] refused".
//   DNS                   a host name is never looked up (dns.lookup and the resolve
//                         family, callback and promise forms): an OSC target
//                         configured by host name asks directly, outside any socket.
//                         localhost and an IP literal, which query no server, pass.
//   os.networkInterfaces  the machine reports 192.168.1.20, so the connect QR, the
//                         "open on the LAN" addresses and video push URLs name an
//                         invented address rather than this Mac's own.
//
// The kiosk discovery port itself is moved in the scratch settings.json (see
// lib/server.ts), so the real Mac helper's probes on UDP 8789 are never answered.
//
// Controlled by the orchestrator through the environment:
//   DOCS_SHOT_NOW         ISO instant the invented world is anchored to
//   DOCS_SHOT_STATE_FILE  JSON file re-read per Planning Center request: {"live": bool},
//                         and optionally "item": the RUNDOWN index on air, or null for none

import dgram from "node:dgram";
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";

import { handlePco } from "./fakes/pco.ts";
import { startFakeShure } from "./fakes/shure.ts";
import { FAKE_DEVICES, SERVER_LAN_IP, WIRELESS_CHANNELS } from "./world.ts";

const PCO_HOST = "api.planningcenteronline.com";
const PCO_PREFIX = "/services/v2";

/** A private IPv4 address: nothing there is real, and a datagram to one is kept on loopback. */
const isPrivate = (host: unknown): boolean =>
  typeof host === "string" && net.isIPv4(host) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
/** The one place a socket may go: this machine. */
const isLoopback = (host: unknown): boolean =>
  typeof host === "string" && (host === "localhost" || host === "::1" || host === "[::1]" || (net.isIPv4(host) && host.startsWith("127.")));

/** Each refused destination is said once in the server log, then refused quietly. */
const said = new Set<string>();
function refusal(what: string, host: unknown): Error {
  const message = `[docs-screenshots] refused ${what} to ${String(host)}: the screenshot server is offline by design`;
  if (!said.has(message)) {
    said.add(message);
    console.warn(message);
  }
  return Object.assign(new Error(message), { code: "ECONNREFUSED" });
}

// ── time ──────────────────────────────────────────────────────────────────────

const startedAt = Date.now();
/** `now` for the plans: the anchor, moved forward by however long the server has run. */
function anchoredNow() {
  const anchor = process.env.DOCS_SHOT_NOW;
  return anchor ? new Date(Date.parse(anchor) + (Date.now() - startedAt)) : new Date();
}

function liveMode(): { live: boolean; item?: number | null } {
  const file = process.env.DOCS_SHOT_STATE_FILE;
  if (!file) return { live: false };
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8")) as { live?: unknown; item?: unknown };
    const item = state.item === null || (typeof state.item === "number" && Number.isInteger(state.item)) ? state.item : undefined;
    return { live: state.live === true, item };
  } catch {
    return { live: false };
  }
}

// ── fetch ─────────────────────────────────────────────────────────────────────

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const url = new URL(raw);
  if (url.hostname === PCO_HOST && url.pathname.startsWith(PCO_PREFIX)) {
    const answer = handlePco(url.pathname.slice(PCO_PREFIX.length), url.searchParams, { now: anchoredNow(), ...liveMode() });
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  }
  if (isLoopback(url.hostname)) return realFetch(input, init);
  throw new TypeError("fetch failed", { cause: refusal("a request", url.hostname) });
};

// ── TCP: the wireless receivers ───────────────────────────────────────────────

const fakeShure = await startFakeShure();
const RECEIVER_HOSTS = new Set(Object.keys(WIRELESS_CHANNELS));

// The patched methods are overloaded and take their arguments positionally, so the
// replacements take them as a list and are cast back to the method they replace.
const realConnect = net.Socket.prototype.connect as (...args: any[]) => net.Socket;
net.Socket.prototype.connect = function connect(this: net.Socket, ...args: any[]) {
  // net.connect and http hand over one normalised [options, callback] array; a
  // direct call passes (options[, cb]), (path[, cb]) or (port[, host][, cb]).
  const list: any[] = Array.isArray(args[0]) ? args[0] : args;
  const [first, second] = list;
  const options = typeof first === "object" && first !== null;
  // A path is a local socket file, not the network. Truthy, as Node tests it: http
  // passes `path: null` beside a host.
  if (options ? Boolean(first.path) : typeof first === "string" && Number.isNaN(Number(first))) return realConnect.apply(this, args);
  const host: unknown = options ? (first.host ?? "localhost") : typeof second === "string" ? second : "localhost";
  if (RECEIVER_HOSTS.has(host as string)) {
    this.once("connect", () => fakeShure.expect(this.localPort, host as string));
    if (options) list[0] = { ...first, host: "127.0.0.1", port: fakeShure.port };
    else {
      list[0] = fakeShure.port;
      list[1] = "127.0.0.1";
    }
  } else if (!isLoopback(host)) {
    const err = refusal("a connection", host);
    // As a real refused connect does: the socket reads as connecting, so a write
    // made meanwhile (an http request's headers) waits rather than failing on its
    // own, and the error arrives after the current tick, once http has attached
    // its listener on a nextTick of its own.
    (this as { connecting: boolean }).connecting = true;
    setImmediate(() => this.destroy(err));
    return this;
  }
  return realConnect.apply(this, args);
} as typeof net.Socket.prototype.connect;

// ── UDP ───────────────────────────────────────────────────────────────────────

/** Report a refused datagram where Node reports a failed send: the callback, or the socket. */
function refuseSend(sock: dgram.Socket, args: unknown[], host: unknown): void {
  const err = refusal("a datagram", host);
  const callback = args.at(-1);
  if (typeof callback === "function") setImmediate(() => (callback as (err: Error) => void)(err));
  else setImmediate(() => sock.emit("error", err));
}

function connectedTo(sock: dgram.Socket): string | undefined {
  try {
    return sock.remoteAddress().address;
  } catch {
    return undefined; // not connected
  }
}

const realSend = dgram.Socket.prototype.send as (...args: any[]) => void;
dgram.Socket.prototype.send = function send(this: dgram.Socket, ...args: any[]) {
  // A connected socket's destination was allowed when it connected.
  if (connectedTo(this) !== undefined) return realSend.apply(this, args);
  // send(msg, offset, length, port, address, cb) or send(msg, port, address, cb):
  // the same test Node itself uses to tell the two apart.
  const at = args[4] || (args[3] && typeof args[3] !== "function") ? 4 : 2;
  const address: unknown = args[at];
  // No address is Node's default: loopback.
  if (typeof address !== "string" || isLoopback(address)) return realSend.apply(this, args);
  if (!isPrivate(address)) return refuseSend(this, args, address);
  args[at] = "127.0.0.1";
  return realSend.apply(this, args);
} as typeof dgram.Socket.prototype.send;

const realUdpConnect = dgram.Socket.prototype.connect as (...args: any[]) => void;
dgram.Socket.prototype.connect = function connect(this: dgram.Socket, ...args: any[]) {
  const address: unknown = typeof args[1] === "string" ? args[1] : "localhost";
  if (isLoopback(address)) return realUdpConnect.apply(this, args);
  if (isPrivate(address)) {
    args[1] = "127.0.0.1";
    return realUdpConnect.apply(this, args);
  }
  // Never connected, so a later send(msg) with no address fails as Node's own does.
  const err = refusal("a UDP connection", address);
  setImmediate(() => this.emit("error", err));
} as typeof dgram.Socket.prototype.connect;

// Joining a group sends a membership report onto the network. Node throws here
// for a group it cannot join, so the app already expects a throw.
for (const method of ["addMembership", "addSourceSpecificMembership"] as const) {
  dgram.Socket.prototype[method] = function refuseMembership(this: dgram.Socket, ...args: string[]) {
    throw refusal("a multicast membership", args.at(-2) ?? args[0]);
  } as never;
}

const realEmit = dgram.Socket.prototype.emit as (event: string | symbol, ...args: any[]) => boolean;
dgram.Socket.prototype.emit = function emit(this: dgram.Socket, event: string | symbol, ...args: any[]) {
  if (event === "message" && args[1]?.address === "127.0.0.1") {
    try {
      const device = FAKE_DEVICES.find((d) => d.id === JSON.parse(String(args[0])).id);
      if (device) args[1] = { ...args[1], address: device.ip };
    } catch {
      /* not a probe */
    }
  }
  return realEmit.call(this, event, ...args);
} as typeof dgram.Socket.prototype.emit;

// ── DNS ───────────────────────────────────────────────────────────────────────

// A lookup of a name asks the resolver, and the answer names a real device. `lookup` of
// localhost or an IP literal asks nobody and stays; the resolve family always asks a server.
const realLookup = dns.lookup as (...args: any[]) => unknown;
dns.lookup = function lookup(hostname: unknown, ...args: any[]) {
  if (typeof hostname !== "string" || hostname === "" || isLoopback(hostname) || net.isIP(hostname) !== 0) return realLookup.call(dns, hostname, ...args);
  const err = refusal("a lookup", hostname);
  const callback = args.at(-1);
  if (typeof callback === "function") setImmediate(() => (callback as (err: Error) => void)(err));
  return {};
} as typeof dns.lookup;
const realPromiseLookup = dns.promises.lookup as (...args: any[]) => Promise<unknown>;
dns.promises.lookup = async function lookup(hostname: unknown, ...args: any[]) {
  if (typeof hostname !== "string" || hostname === "" || isLoopback(hostname) || net.isIP(hostname) !== 0) return realPromiseLookup.call(dns.promises, hostname, ...args);
  throw refusal("a lookup", hostname);
} as typeof dns.promises.lookup;
for (const name of ["resolve", "resolve4", "resolve6", "resolveAny", "resolveCname", "resolveMx", "resolveNs", "resolveSrv", "resolveTxt", "resolvePtr", "reverse"] as const) {
  (dns as any)[name] = function resolve(hostname: unknown, ...args: any[]) {
    const err = refusal("a DNS query", hostname);
    const callback = args.at(-1);
    if (typeof callback === "function") setImmediate(() => (callback as (err: Error) => void)(err));
    return {};
  };
  (dns.promises as any)[name] = async (hostname: unknown) => {
    throw refusal("a DNS query", hostname);
  };
}

// ── the machine's own address ─────────────────────────────────────────────────

os.networkInterfaces = () => ({
  en0: [
    {
      address: SERVER_LAN_IP,
      netmask: "255.255.255.0",
      family: "IPv4",
      mac: "02:00:00:00:00:01",
      internal: false,
      cidr: `${SERVER_LAN_IP}/24`,
    },
  ],
});
syncBuiltinESMExports();
