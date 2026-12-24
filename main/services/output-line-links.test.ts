// The two TCP line outputs, TSL (tsl-service.ts) and RossTalk (rosstalk-manager.ts),
// each hold one outgoing connection to a switcher, re-dial it, and probe it for the
// Test button. What an operator sees of that is pinned here, protocol by protocol,
// so the two can be moved onto one link without changing it.
//
// Already pinned elsewhere, and not repeated:
//   output-reconnect.test.ts       the 3/6/12/24/30/30 s back-off and one log line per outage,
//                                  a restart leaving one socket, RossTalk's unref'd reconnect
//   tsl-test-sends-nothing.test.ts TSL's Test sends zero bytes
//   rosstalk-manager.test.ts       RossTalk's Test sends zero bytes; write adds exactly one CRLF
//
// Every socket here is to a server this file opened on 127.0.0.1, port 0. A connect
// TIMEOUT cannot be had from loopback, so Test's timeout is pinned through a stand-in
// net.connect that records the timeout it was given.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { test, type TestContext } from "node:test";
import { until } from "./fixtures/within.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-output-line-links-", { home: true });

const { RossTalkConnection, rosstalkManager } = await import("./rosstalk-manager.js");
const { tslService, buildTsl31Packet } = await import("./tsl-service.js");

/** A port that refuses: bound, read, and closed again. */
async function refusingPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

interface Switcher {
  port: number;
  /** Every socket accepted, in order. */
  sockets: net.Socket[];
  /** The bytes each accepted socket has sent, in order. */
  received: Buffer[][];
}

/** A switcher that holds every connection open and records what it is sent. */
async function switcher(t: TestContext): Promise<Switcher> {
  const sw: Switcher = { port: 0, sockets: [], received: [] };
  const server = net.createServer((s) => {
    const mine: Buffer[] = [];
    sw.sockets.push(s);
    sw.received.push(mine);
    s.on("data", (d) => mine.push(d));
    s.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  sw.port = (server.address() as net.AddressInfo).port;
  t.after(async () => {
    for (const s of sw.sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  });
  return sw;
}

const bytes = (sw: Switcher, i: number): Buffer => Buffer.concat(sw.received[i] ?? []);

/** The queued back-off timer of an integration, or null when none is armed. */
const queued = (o: object): unknown => (o as { reconnectTimer: unknown }).reconnectTimer;

// ── TSL ──────────────────────────────────────────────────────────────────────

const FEED = { id: "f", metric: "attendance" as const, zoneId: null, displayIndex: 7, prefix: "P" };
/** No count has arrived, so the label is "P" and a dash (outside printable ASCII, so a space). */
const FRAME = buildTsl31Packet(7, "P—");

function tslListener(t: TestContext): { state: string; message: string | null }[] {
  const seen: { state: string; message: string | null }[] = [];
  tslService.setConnectionListener((state, message) => seen.push({ state, message }));
  t.after(() => {
    tslService.setConnectionListener(() => {});
    tslService.stop();
  });
  return seen;
}

test("TSL: a new connection says where it is sending and sends the current frame", async (t) => {
  const sw = await switcher(t);
  const seen = tslListener(t);
  tslService.configure("127.0.0.1", sw.port, [FEED]);

  await until(() => bytes(sw, 0).length >= FRAME.length, "the first frame");
  assert.deepEqual(bytes(sw, 0), FRAME);
  assert.deepEqual(seen.at(-1), { state: "connected", message: `Sending to 127.0.0.1:${sw.port}` });
});

test("TSL: a connection the switcher drops is dialled again after 3 s, and sent the frame again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sw = await switcher(t);
  tslListener(t);
  tslService.configure("127.0.0.1", sw.port, [FEED]);
  await until(() => bytes(sw, 0).length >= FRAME.length, "the first frame");

  sw.sockets[0].destroy();
  await until(() => queued(tslService) !== null, "the retry to queue");

  t.mock.timers.tick(2999);
  await until(() => sw.sockets.length > 1, "a dial before 3 s", 200).catch(() => {});
  assert.equal(sw.sockets.length, 1, "dialled before the 3 s back-off had passed");
  t.mock.timers.tick(1);
  await until(() => bytes(sw, 1).length >= FRAME.length, "the second connection's frame");
  assert.deepEqual(bytes(sw, 1), FRAME);
});

test("TSL: a refused connection reads as Can't reach host:port with the system's reason", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const port = await refusingPort();
  const seen = tslListener(t);
  t.mock.method(console, "warn", () => {});
  tslService.configure("127.0.0.1", port, []);

  await until(() => seen.some((s) => s.state === "error"), "the error report");
  assert.deepEqual(seen.find((s) => s.state === "error"), {
    state: "error",
    message: `Can't reach 127.0.0.1:${port} — connect ECONNREFUSED 127.0.0.1:${port}`,
  });
});

test("TSL: stopping closes the socket and queues no retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sw = await switcher(t);
  tslListener(t);
  tslService.configure("127.0.0.1", sw.port, []);
  await until(() => sw.sockets.length === 1, "the connection");

  tslService.stop();
  await until(() => sw.sockets[0].destroyed, "the switcher to see the close");
  assert.equal(queued(tslService), null, "a stopped output queued a retry");
  t.mock.timers.tick(60_000);
  await until(() => sw.sockets.length > 1, "a dial after stop", 200).catch(() => {});
  assert.equal(sw.sockets.length, 1, "a stopped output dialled again");
});

test("TSL: a people count while no connection is up is dropped without error or bytes", async (t) => {
  const sw = await switcher(t);
  tslListener(t);
  tslService.setFeeds([FEED]);
  tslService.onPeopleCount({ total: { attendance: 3, occupancy: 3 }, zones: [] } as never);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sw.sockets.length, 0);
});

// ── RossTalk ─────────────────────────────────────────────────────────────────

function rossConn(t: TestContext): { conn: InstanceType<typeof RossTalkConnection>; seen: { state: string; message: string | null }[] } {
  const seen: { state: string; message: string | null }[] = [];
  const conn = new RossTalkConnection("line-links", (state, message) => seen.push({ state, message }));
  t.after(() => conn.stop());
  return { conn, seen };
}

test("RossTalk: a new connection says it is connected and sends nothing by itself", async (t) => {
  const sw = await switcher(t);
  const { conn, seen } = rossConn(t);
  conn.configure("127.0.0.1", sw.port);

  await until(() => seen.at(-1)?.state === "connected", "connected");
  assert.deepEqual(seen.at(-1), { state: "connected", message: `Connected to 127.0.0.1:${sw.port}` });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(bytes(sw, 0).length, 0, "RossTalk wrote on connect");
});

test("RossTalk: a line goes out as written, and a write with no connection throws", async (t) => {
  const sw = await switcher(t);
  const { conn } = rossConn(t);
  assert.throws(() => conn.write("XPT 1"), /^Error: RossTalk: target is not connected$/);

  conn.configure("127.0.0.1", sw.port);
  await until(() => conn.isOpen, "an open socket");
  conn.write("CC 1:2");
  await until(() => bytes(sw, 0).length > 0, "the line");
  assert.equal(bytes(sw, 0).toString(), "CC 1:2\r\n");
});

test("RossTalk: a connection the switcher drops is dialled again after 3 s", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sw = await switcher(t);
  const { conn, seen } = rossConn(t);
  conn.configure("127.0.0.1", sw.port);
  await until(() => seen.at(-1)?.state === "connected", "connected");

  sw.sockets[0].destroy();
  await until(() => queued(conn) !== null, "the retry to queue");

  t.mock.timers.tick(2999);
  await until(() => sw.sockets.length > 1, "a dial before 3 s", 200).catch(() => {});
  assert.equal(sw.sockets.length, 1, "dialled before the 3 s back-off had passed");
  t.mock.timers.tick(1);
  await until(() => sw.sockets.length === 2, "the second connection");
  await until(() => conn.isOpen, "an open socket");
});

test("RossTalk: a refused connection reads as Can't reach host:port with the system's reason", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const port = await refusingPort();
  t.mock.method(console, "warn", () => {});
  const { conn, seen } = rossConn(t);
  conn.configure("127.0.0.1", port);

  await until(() => seen.some((s) => s.state === "error"), "the error report");
  assert.deepEqual(seen.find((s) => s.state === "error"), {
    state: "error",
    message: `Can't reach 127.0.0.1:${port} — connect ECONNREFUSED 127.0.0.1:${port}`,
  });
});

test("RossTalk: stopping closes the socket and queues no retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sw = await switcher(t);
  const { conn, seen } = rossConn(t);
  conn.configure("127.0.0.1", sw.port);
  await until(() => seen.at(-1)?.state === "connected", "connected");

  conn.stop();
  await until(() => sw.sockets[0].destroyed, "the switcher to see the close");
  assert.equal(queued(conn), null, "a stopped output queued a retry");
  t.mock.timers.tick(60_000);
  await until(() => sw.sockets.length > 1, "a dial after stop", 200).catch(() => {});
  assert.equal(sw.sockets.length, 1, "a stopped output dialled again");
});

// ── The Test button of each, at its own timeout ──────────────────────────────

/** A socket that never connects, and what it was asked: the timeout however it arrived. */
class FakeSocket extends EventEmitter {
  asked: { timeoutMs?: number } = {};
  closed = false;
  written = 0;
  setTimeout(ms: number): this {
    this.asked.timeoutMs = ms;
    return this;
  }
  unref(): this {
    return this;
  }
  write(): boolean {
    this.written++;
    return true;
  }
  end(): this {
    this.closed = true;
    return this;
  }
  destroy(): this {
    this.closed = true;
    return this;
  }
}

/** Replace net.connect for the rest of the test, returning the sockets handed out. */
function standInConnect(t: TestContext): FakeSocket[] {
  const made: FakeSocket[] = [];
  t.mock.method(net, "connect", (...args: unknown[]) => {
    const sock = new FakeSocket();
    const opts = args[0] as { timeout?: number };
    if (opts.timeout !== undefined) sock.asked.timeoutMs = opts.timeout;
    const onConnect = args.find((a) => typeof a === "function") as (() => void) | undefined;
    if (onConnect) sock.once("connect", onConnect);
    made.push(sock);
    return sock;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return made;
}

async function rossTarget(): Promise<string> {
  await rosstalkManager.init();
  const list = await rosstalkManager.addTarget({ name: "probe" });
  const id = list[list.length - 1].id;
  await rosstalkManager.updateTarget({ id, patch: { enabled: false, config: { host: "127.0.0.1", port: 7788, family: "carbonite" } } });
  return id;
}

test("TSL: Test gives up after 5 s with Timed out connecting to host:port", async (t) => {
  const made = standInConnect(t);
  const pending = tslService.test("127.0.0.1", 5555);
  assert.equal(made.length, 1);
  assert.equal(made[0].asked.timeoutMs, 5000);
  made[0].emit("timeout");
  assert.deepEqual(await pending, { ok: false, message: "Timed out connecting to 127.0.0.1:5555" });
  assert.equal(made[0].closed, true, "the probe left its socket open");
});

test("TSL: Test reports a reachable switcher, sends nothing, and passes a refusal through as the system words it", async (t) => {
  const made = standInConnect(t);
  const ok = tslService.test("127.0.0.1", 5555);
  made[0].emit("connect");
  assert.deepEqual(await ok, { ok: true, message: "Reachable at 127.0.0.1:5555 (nothing sent)" });
  assert.equal(made[0].written, 0);
  assert.equal(made[0].closed, true);

  const refused = tslService.test("127.0.0.1", 5555);
  made[1].emit("error", new Error("connect ECONNREFUSED 127.0.0.1:5555"));
  assert.deepEqual(await refused, { ok: false, message: "connect ECONNREFUSED 127.0.0.1:5555" });
});

test("RossTalk: Test gives up after 4 s with Timed out reaching host:port", async (t) => {
  const id = await rossTarget();
  const made = standInConnect(t);
  const pending = rosstalkManager.testTarget({ id });
  assert.equal(made.length, 1);
  assert.equal(made[0].asked.timeoutMs, 4000);
  made[0].emit("timeout");
  assert.deepEqual(await pending, { ok: false, message: "Timed out reaching 127.0.0.1:7788" });
  assert.equal(made[0].closed, true, "the probe left its socket open");
});

test("RossTalk: Test reports a reachable switcher, sends nothing, and passes a refusal through as the system words it", async (t) => {
  const id = await rossTarget();
  const made = standInConnect(t);
  const ok = rosstalkManager.testTarget({ id });
  made[0].emit("connect");
  assert.deepEqual(await ok, { ok: true, message: "Reachable at 127.0.0.1:7788 (nothing sent)" });
  assert.equal(made[0].written, 0);
  assert.equal(made[0].closed, true);

  const refused = rosstalkManager.testTarget({ id });
  made[1].emit("error", new Error("connect ECONNREFUSED 127.0.0.1:7788"));
  assert.deepEqual(await refused, { ok: false, message: "connect ECONNREFUSED 127.0.0.1:7788" });
});

test("RossTalk: Test with no host says No host set and dials nothing", async (t) => {
  await rosstalkManager.init();
  const list = await rosstalkManager.addTarget({ name: "empty" });
  const made = standInConnect(t);
  assert.deepEqual(await rosstalkManager.testTarget({ id: list[list.length - 1].id }), { ok: false, message: "No host set" });
  assert.equal(made.length, 0);
});
