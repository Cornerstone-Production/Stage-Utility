// The responder's socket failing: a port that will not bind, and a late error
// from a socket already replaced. Each socket the responder makes is caught at
// bind(), so a test can fail it or fire an error on an old one by hand.

import assert from "node:assert/strict";
import * as dgram from "node:dgram";
import { afterEach, test, type TestContext } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { udpPort } from "./fixtures/free-port.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import type { DuplicateCheck } from "../types/kiosk.js";

tempDataDir("stage-responder-socket-", { home: true });

const { startKioskResponder, stopKioskResponder } = await import("./kiosk-responder.js");

afterEach(() => stopKioskResponder());

/** Every socket the responder binds, in order. `fail` makes bind() report an error instead. */
function catchSockets(t: TestContext, fail?: NodeJS.ErrnoException): dgram.Socket[] {
  const sockets: dgram.Socket[] = [];
  const realBind = dgram.Socket.prototype.bind;
  t.mock.method(dgram.Socket.prototype, "bind", function (this: dgram.Socket, ...args: unknown[]) {
    sockets.push(this);
    if (fail) {
      process.nextTick(() => this.emit("error", fail));
      return this;
    }
    return (realBind as (...a: unknown[]) => dgram.Socket).apply(this, args);
  });
  return sockets;
}

const options = (port: number, onCheck?: (s: DuplicateCheck) => void) => ({
  serverId: () => "srv-socket",
  serverName: "Socket test",
  url: () => "http://192.0.2.10:8788",
  port,
  ownMacs: () => new Set<string>(),
  probeTo: { address: "127.0.0.1", port },
  onCheck,
});

test("a port that will not bind reaches the duplicate check as failed, with the reason", async (t) => {
  const said = recordConsole(t);
  const err = Object.assign(new Error("bind EADDRINUSE 0.0.0.0:8789"), { code: "EADDRINUSE" });
  const port = await udpPort();
  catchSockets(t, err);
  const told: DuplicateCheck[] = [];
  startKioskResponder(options(port, (s) => told.push(s)));
  await new Promise((r) => setImmediate(r));
  assert.equal(told.at(-1)?.check.state, "failed", `the Screens page was never told discovery failed; told ${JSON.stringify(told)}`);
  assert.match(told.at(-1)?.check.reason ?? "", /EADDRINUSE/);
  const lines = said.text("warn", "log");
  assert.ok(lines.some((l) => l.startsWith("[kiosk-responder] socket error")), JSON.stringify(lines));
});

test("a late error from a socket already stopped does not take down the one that replaced it", async (t) => {
  const said = recordConsole(t);
  const port = await udpPort();
  const sockets = catchSockets(t);
  const told: DuplicateCheck[] = [];
  startKioskResponder(options(port));
  stopKioskResponder();
  startKioskResponder(options(port, (s) => told.push(s)));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sockets.length, 2);
  sockets[0].emit("error", new Error("late error on the old socket"));
  await new Promise((r) => setImmediate(r));
  assert.notEqual(told.at(-1)?.check.state, "failed", "the old socket's error marked the new responder failed");
  const lines = said.text("warn", "log");
  assert.ok(lines.some((l) => l.startsWith("[kiosk-responder] error on a socket already stopped") && l.includes("late error")), JSON.stringify(lines));
  // Still listening: the new socket answers a probe.
  t.mock.restoreAll();
  const client = dgram.createSocket("udp4");
  const replies: string[] = [];
  client.on("message", (buf) => replies.push(buf.toString()));
  await new Promise<void>((resolve) => client.bind(0, "127.0.0.1", resolve));
  const { encodeProbe } = await import("./kiosk-discovery.js");
  client.send(encodeProbe({ id: "late-error-probe", macs: [], hostname: "pi", os: "linux", boundTo: "srv-socket" }), port, "127.0.0.1");
  const until = Date.now() + 1000;
  while (replies.length === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
  await new Promise<void>((resolve) => client.close(() => resolve()));
  assert.ok(replies.length > 0, "the new responder stopped answering after the old socket's error");
});

test("a probe whose handling throws is logged on [kiosk-responder], never an unhandled rejection", async (t) => {
  const said = recordConsole(t);
  // The loop below waits on it, so it is read each time, not once.
  const lines = () => said.text("warn", "log", "error");
  const { kioskDevicesStore } = await import("./kiosk-devices-store.js");
  t.mock.method(kioskDevicesStore, "load", async () => {
    throw new Error("bindings read failed");
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const port = await udpPort();
  startKioskResponder(options(port));
  await new Promise((r) => setTimeout(r, 50));
  const client = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => client.bind(0, "127.0.0.1", resolve));
  const { encodeProbe } = await import("./kiosk-discovery.js");
  client.send(encodeProbe({ id: "throwing-probe", macs: ["02:00:00:00:00:09"], hostname: "pi", os: "linux" }), port, "127.0.0.1");
  const until = Date.now() + 1000;
  while (!lines().some((l) => l.includes("bindings read failed")) && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 20));
  await new Promise<void>((resolve) => client.close(() => resolve()));
  assert.deepEqual(unhandled, [], "a datagram from the LAN raised an unhandled rejection");
  assert.ok(
    lines().some((l) => l.startsWith("[kiosk-responder]") && l.includes("bindings read failed")),
    `the failure was not logged on [kiosk-responder]; saw ${JSON.stringify(lines())}`,
  );
});
