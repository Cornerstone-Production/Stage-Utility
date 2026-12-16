// The responder's socket failing: a port that will not bind. Each socket the
// responder makes is caught at bind(), so a test can fail it by hand.

import assert from "node:assert/strict";
import * as dgram from "node:dgram";
import { afterEach, test, type TestContext } from "node:test";
import { captureConsole } from "./fixtures/capture-console.js";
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
  const lines = captureConsole(t, "warn", "log");
  const err = Object.assign(new Error("bind EADDRINUSE 0.0.0.0:8789"), { code: "EADDRINUSE" });
  const port = await udpPort();
  catchSockets(t, err);
  const told: DuplicateCheck[] = [];
  startKioskResponder(options(port, (s) => told.push(s)));
  await new Promise((r) => setImmediate(r));
  assert.equal(told.at(-1)?.check.state, "failed", `the Screens page was never told discovery failed; told ${JSON.stringify(told)}`);
  assert.match(told.at(-1)?.check.reason ?? "", /EADDRINUSE/);
  assert.ok(lines.some((l) => l.startsWith("[kiosk-responder] socket error")), JSON.stringify(lines));
});
