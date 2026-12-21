// A Shure connection that fails keeps saying why until it is working again.
//
// Every failed attempt ends with the socket closing, and the close handler set
// "disconnected", which clears the failure the error handler had just reported.
// So a receiver that refused the connection, or never answered it, read plain
// "disconnected" on the card and the operator was never shown the reason.
//
// The socket is the driver's own net.Socket with connect() stubbed out, so
// nothing is dialled; the test emits the events a refused or silent receiver
// produces and lets the driver's handlers run. All four Shure drivers share this
// base, so one driver stands for them.

import assert from "node:assert/strict";
import * as net from "node:net";
import { describe, it, mock, type TestContext } from "node:test";

import type { ConnectionState } from "../../types/integrations.js";
import { captureConsole } from "../../services/fixtures/capture-console.js";
import { ShureUlxd } from "./shure-ulxd.js";

async function failedAttempt(t: TestContext, fail: (sock: net.Socket) => void) {
  captureConsole(t, "log", "warn", "error");
  mock.method(net.Socket.prototype, "connect", function (this: net.Socket) {
    return this;
  });
  t.after(() => mock.restoreAll());
  const p = new ShureUlxd();
  const states: ConnectionState[] = [];
  p.onConnectionStateChange((s) => states.push(s));
  try {
    await p.connect({ host: "192.0.2.10", port: 2202, channels: 2 });
    const sock = (p as unknown as { socket: net.Socket | null }).socket;
    assert.ok(sock, "connect() built no socket, so this case proves nothing");
    // Not events.once: it rejects on the "error" a refused attempt emits.
    const closed = new Promise((resolve) => sock.once("close", resolve));
    fail(sock);
    await closed;
    return { states, state: p.getConnectionState(), failure: p.getConnectionFailure() };
  } finally {
    // Clears the retry the close queued.
    await p.disconnect();
  }
}

describe("a failed Shure attempt keeps its error through the close that follows", () => {
  it("a refused connection reads error, with its reason, after the socket closes", async (t) => {
    const r = await failedAttempt(t, (sock) => {
      sock.emit("error", Object.assign(new Error("connect ECONNREFUSED 192.0.2.10:2202"), { code: "ECONNREFUSED" }));
    });
    assert.equal(r.state, "error", `the close overwrote the error; states were ${r.states.join(" → ")}`);
    assert.equal(r.failure?.cause, "Can't reach it", "the reason was cleared, so the card says nothing about why");
  });

  it("a receiver that never answers reads error, with its reason, after the socket closes", async (t) => {
    const r = await failedAttempt(t, (sock) => sock.emit("timeout"));
    assert.equal(r.state, "error", `a timed-out attempt never showed as an error; states were ${r.states.join(" → ")}`);
    assert.equal(r.failure?.cause, "Can't reach it", "the reason was cleared, so the card says nothing about why");
  });
});
