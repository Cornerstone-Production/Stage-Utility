// Test connection asks the device, and says what it found.
//
// It returned ok: true for every connection with a driver, without asking
// anything, so Test read green for a receiver that was switched off. It now
// asks the running driver: a connection still connecting is waited out, one
// in error reports its reason, and a connected Shure receiver is sent a
// read-only GET on the socket already open and must answer it.
//
// Real path: wirelessManager.testConnection on a connection added and turned on
// through the manager, with a real Shure driver. Only net.Socket's connect() is
// stubbed, so nothing is dialled; each case emits what the receiver would.

import assert from "node:assert/strict";
import * as net from "node:net";
import { afterEach, beforeEach, describe, it, mock, type TestContext } from "node:test";

import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("wireless-test-connection-");
const { wirelessManager } = await import("./wireless-manager.js");

let sockets: net.Socket[] = [];
let written: string[] = [];

beforeEach(() => {
  sockets = [];
  written = [];
  mock.method(net.Socket.prototype, "connect", function (this: net.Socket) {
    sockets.push(this);
    // On this socket only: the test runner reports over a socket of its own.
    mock.method(this, "write", (chunk: string) => {
      written.push(String(chunk).trim());
      return true;
    });
    return this;
  });
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

/** A Shure connection, saved and turned on; returns its id and the driver's socket. */
async function shureOn(t: TestContext): Promise<{ id: string; sock: net.Socket; said: ReturnType<typeof recordConsole> }> {
  const said = recordConsole(t);
  await wirelessManager.init();
  const views = await wirelessManager.addConnection({ name: "Rack", providerId: "shure-ulxd" });
  const id = views[views.length - 1].id;
  t.after(() => wirelessManager.removeConnection({ id }));
  await wirelessManager.updateConnection({ id, patch: { enabled: true, config: { host: "192.0.2.10", port: 2202, channels: 1 } } });
  assert.equal(sockets.length, 1, "turning the connection on opened no socket, so this case proves nothing");
  return { id, sock: sockets[0], said };
}

/** Let the test's awaits run up to the point where it waits on a timer or the device. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("Test connection on a Shure receiver", () => {
  it("fails, with the reason, when the receiver refuses the connection", async (t) => {
    const { id, sock, said } = await shureOn(t);
    sock.emit("error", Object.assign(new Error("connect ECONNREFUSED 192.0.2.10:2202"), { code: "ECONNREFUSED" }));
    // Asked before the socket's close queues a retry, so there is none to run
    // early and the failure is reported as it stands.
    const outcome = await wirelessManager.testConnection({ id });
    assert.equal(outcome.ok, false, `Test read green for a receiver that refused the connection: ${JSON.stringify(outcome)}`);
    assert.match(outcome.message ?? "", /Can't reach the receiver/);
    assert.ok(
      said.text("log", "warn", "error").some((l) => l.startsWith("[wireless] test of Rack failed: Can't reach the receiver")),
      `a failed test left no line in /log. Saw: ${JSON.stringify(said.text("log", "warn", "error"))}`,
    );
  });

  it("passes when the receiver answers the question on the open socket", async (t) => {
    const { id, sock } = await shureOn(t);
    sock.emit("connect");
    written.length = 0;
    const pending = wirelessManager.testConnection({ id });
    await settle();
    sock.emit("data", "< REP 1 METER_RATE 01000 >");
    assert.deepEqual(await pending, { ok: true, message: "Connected" });
    assert.deepEqual(written, ["< GET 1 METER_RATE >"], "a test wrote something other than one read-only GET");
    assert.equal(sockets.length, 1, "a test opened a second session to the receiver");
  });

  it("fails when a connected receiver does not answer, and stops waiting", async (t) => {
    const { id, sock } = await shureOn(t);
    sock.emit("connect");
    mock.timers.enable({ apis: ["setTimeout"] });
    const pending = wirelessManager.testConnection({ id });
    await settle();
    mock.timers.tick(12_000);
    const outcome = await pending;
    assert.equal(outcome.ok, false, "Test read green for a receiver that never answered");
    assert.match(outcome.message ?? "", /did not answer/);
  });

  it("waits out a connect in flight and reports how it ended", async (t) => {
    const { id, sock } = await shureOn(t);
    mock.timers.enable({ apis: ["setTimeout"] });
    const pending = wirelessManager.testConnection({ id });
    await settle();
    mock.timers.tick(250);
    await settle();
    sock.emit("error", Object.assign(new Error("connect EHOSTUNREACH 192.0.2.10:2202"), { code: "EHOSTUNREACH" }));
    mock.timers.tick(250);
    const outcome = await pending;
    assert.equal(outcome.ok, false);
    assert.match(outcome.message ?? "", /Can't reach the receiver/);
  });
});

describe("Test connection after a failure", () => {
  it("retries at once, so a receiver that is back reads as back", async (t) => {
    const { id, sock } = await shureOn(t);
    // Before the failure, so the retry it queues is on the mock clock.
    mock.timers.enable({ apis: ["setTimeout"] });
    sock.emit("error", Object.assign(new Error("connect ECONNREFUSED 192.0.2.10:2202"), { code: "ECONNREFUSED" }));
    await settle();
    const pending = wirelessManager.testConnection({ id });
    await settle();
    assert.equal(sockets.length, 2, "Test waited out the back-off instead of retrying, and reported the old failure");
    sockets[1].emit("connect");
    mock.timers.tick(250);
    await settle();
    sockets[1].emit("data", "< REP 1 METER_RATE 01000 >");
    assert.deepEqual(await pending, { ok: true, message: "Connected" });
  });

  it("a link that drops while the test waits reports why, without waiting out the timeout", async (t) => {
    const { id, sock } = await shureOn(t);
    sock.emit("connect");
    mock.timers.enable({ apis: ["setTimeout"] });
    const pending = wirelessManager.testConnection({ id });
    await settle();
    sock.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
    await settle();
    const outcome = await Promise.race([pending, settle().then(() => "still waiting")]);
    assert.notEqual(outcome, "still waiting", "the test went on waiting for an answer on a socket that had closed");
    assert.match((outcome as { message: string }).message, /Can't reach the receiver/);
  });
});

describe("Test connection on a connection that is off", () => {
  it("says to turn it on, and dials nothing", async (t) => {
    recordConsole(t);
    await wirelessManager.init();
    const views = await wirelessManager.addConnection({ name: "Spare", providerId: "shure-ulxd" });
    const id = views[views.length - 1].id;
    t.after(() => wirelessManager.removeConnection({ id }));
    // An address, so a test that dialled would have somewhere to dial.
    await wirelessManager.updateConnection({ id, patch: { config: { host: "192.0.2.11", port: 2202, channels: 1 } } });
    const outcome = await wirelessManager.testConnection({ id });
    assert.deepEqual(outcome, { ok: false, message: "The connection is off · turn it on to test it" });
    assert.equal(sockets.length, 0, "a test dialled a connection that is off");
  });
});
