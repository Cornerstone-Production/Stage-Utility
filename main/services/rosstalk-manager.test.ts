// Transport tests. These NEVER touch real hardware — every test connects to a local
// fake TCP server that captures bytes. Production runs live switchers; a test that
// dials one is a broken test.

import assert from "node:assert/strict";
import { test, describe, before, after, afterEach, beforeEach } from "node:test";
import * as net from "node:net";
import { addBroadcastListener } from "./broadcaster.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-rosstalk-", { home: true });

const { rosstalkManager } = await import("./rosstalk-manager.js");

/** A fake RossTalk device: accepts TCP, records every byte, never replies. */
function fakeDevice() {
  const received: string[] = [];
  const server = net.createServer((sock) => {
    sock.on("data", (b) => received.push(b.toString("utf8")));
  });
  return {
    received,
    listen: () =>
      new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as net.AddressInfo).port))),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

let device: ReturnType<typeof fakeDevice>;
let port: number;

before(async () => {
  device = fakeDevice();
  port = await device.listen();
  await rosstalkManager.init();
});
after(async () => {
  rosstalkManager.stopAll();
  await device.close();
});
beforeEach(() => {
  device.received.length = 0;
});
// No test sees another's targets. stopAll() stops the sockets and keeps the list, so a
// target left enabled is dialled again by every later edit, at the port it had; once its
// device has closed, the system can hand that port to a later test's device, which then
// counts a connection the test never made ("changing the host or port" saw 2, not 1).
afterEach(async () => {
  rosstalkManager.stopAll();
  for (const t of rosstalkManager.listTargets()) await rosstalkManager.removeTarget({ id: t.id });
});

/** Add an enabled Carbonite target pointing at the fake device, and settle. */
async function target(family: "carbonite" | "ultrix" = "carbonite") {
  const list = await rosstalkManager.addTarget({ name: "fake" });
  const t = list[list.length - 1];
  await rosstalkManager.updateTarget({
    id: t.id,
    patch: { enabled: true, config: { host: "127.0.0.1", port, family } },
  });
  await new Promise((r) => setTimeout(r, 120));
  return t.id;
}

describe("send", () => {
  test("writes the formatted line terminated with exactly one CRLF", async () => {
    await rosstalkManager.setSimulate(false);
    const id = await target();
    const r = await rosstalkManager.send(id, { commandId: "cc", params: { bank: 1, cc: 5 } });

    assert.equal(r.line, "CC 1:05");
    assert.equal(r.simulated, false);
    await new Promise((res) => setTimeout(res, 80));
    assert.equal(device.received.join(""), "CC 1:05\r\n");
  });

  test("a raw command is sanitised to exactly one line", async () => {
    await rosstalkManager.setSimulate(false);
    const id = await target();
    await rosstalkManager.send(id, { raw: "FTB\r\nMECUT ME:1" });
    await new Promise((res) => setTimeout(res, 80));
    // One CRLF total — the injected one was stripped, not forwarded.
    assert.equal((device.received.join("").match(/\r\n/g) || []).length, 1);
  });

  test("simulate mode sends NOTHING", async () => {
    await rosstalkManager.setSimulate(true);
    const id = await target();
    const r = await rosstalkManager.send(id, { commandId: "ftb", params: {} });

    assert.equal(r.simulated, true);
    assert.equal(r.line, "FTB");
    await new Promise((res) => setTimeout(res, 80));
    assert.equal(device.received.join(""), "", "simulate must not put a byte on the wire");
  });

  test("a command from the wrong family is rejected before any write", async () => {
    await rosstalkManager.setSimulate(false);
    const id = await target("ultrix");
    await assert.rejects(
      () => rosstalkManager.send(id, { commandId: "cc", params: { bank: 1, cc: 5 } }),
      /family|carbonite/i,
    );
    await new Promise((res) => setTimeout(res, 80));
    assert.equal(device.received.join(""), "");
  });

  test("an invalid parameter is rejected before any write", async () => {
    await rosstalkManager.setSimulate(false);
    const id = await target();
    // Out of range, not merely absent — a MISSING number now heals to its own
    // shown default (see the next test) rather than refusing.
    await assert.rejects(() => rosstalkManager.send(id, { commandId: "cc", params: { bank: 1, cc: 999 } }), /cc/i);
    await new Promise((res) => setTimeout(res, 80));
    assert.equal(device.received.join(""), "");
  });

  // A button saved before number params were seeded on pick still stores {}
  // for every one of them. It used to throw "Missing required parameter" on
  // every press and never reach the wire at all; a missing number now runs
  // with numberParamDefault(p), the same value inspector.tsx already shows
  // for it — driven here through the real send() path, over a real socket,
  // not just formatCommand() in isolation.
  test("a button saved before number params were seeded fires with the same default the inspector shows", async () => {
    await rosstalkManager.setSimulate(false);
    const id = await target();
    const r = await rosstalkManager.send(id, { commandId: "cc", params: {} });

    assert.equal(r.line, "CC 1:01");
    await new Promise((res) => setTimeout(res, 80));
    assert.equal(device.received.join(""), "CC 1:01\r\n");
  });

  test("an unknown target throws", async () => {
    await assert.rejects(() => rosstalkManager.send("nope", { commandId: "ftb", params: {} }), /unknown id/i);
  });
});

describe("targets", () => {
  test("a new target is disabled and defaults to port 7788", async () => {
    const list = await rosstalkManager.addTarget({ name: "t" });
    const t = list[list.length - 1];
    assert.equal(t.enabled, false, "a new target must not dial out on its own");
    assert.equal(t.config.port, 7788);
  });

  test("test connects and sends nothing", async () => {
    const id = await target();
    const r = await rosstalkManager.testTarget({ id });
    assert.equal(r.ok, true);
    await new Promise((res) => setTimeout(res, 80));
    assert.equal(device.received.join(""), "", "a probe would be a real command here");
  });

  test("removeTarget drops it from the list", async () => {
    const id = await target();
    const after = await rosstalkManager.removeTarget({ id });
    assert.ok(!after.some((t) => t.id === id));
  });
});

describe("editing the target list", () => {
  const events: { channel: string; payload: unknown }[] = [];
  addBroadcastListener((channel, payload) => {
    if (channel === "rosstalk:targets-changed") events.push({ channel, payload });
  });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** A device that counts how many connections it has accepted. */
  async function countingDevice() {
    let accepted = 0;
    const server = net.createServer((sock) => {
      accepted++;
      sock.on("data", () => {});
      sock.on("error", () => {});
    });
    const p = await new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as net.AddressInfo).port)));
    return { port: p, accepted: () => accepted, close: () => new Promise<void>((r) => server.close(() => r())) };
  }

  test("an edit that leaves a target's connection settings alone does not restart its socket", async () => {
    const dev = await countingDevice();
    try {
      const list = await rosstalkManager.addTarget({ name: "steady" });
      const id = list[list.length - 1].id;
      await rosstalkManager.updateTarget({ id, patch: { enabled: true, config: { host: "127.0.0.1", port: dev.port, family: "carbonite" } } });
      await sleep(150);
      assert.equal(dev.accepted(), 1);

      // Rename it, then edit and add OTHER targets: none of it may drop this socket,
      // or a cue fired in that moment fails on a healthy switcher.
      await rosstalkManager.updateTarget({ id, patch: { name: "steady renamed" } });
      await rosstalkManager.addTarget({ name: "other" });
      await sleep(150);
      assert.equal(dev.accepted(), 1, "the socket was restarted by an unrelated edit");
      assert.equal(rosstalkManager.listTargets().find((t) => t.id === id)?.connection, "connected");
    } finally {
      rosstalkManager.stopAll();
      await dev.close();
    }
  });

  test("changing the host or port still restarts the socket", async () => {
    const a = await countingDevice();
    const b = await countingDevice();
    try {
      const list = await rosstalkManager.addTarget({ name: "moves" });
      const id = list[list.length - 1].id;
      await rosstalkManager.updateTarget({ id, patch: { enabled: true, config: { host: "127.0.0.1", port: a.port, family: "carbonite" } } });
      await sleep(150);
      await rosstalkManager.updateTarget({ id, patch: { config: { host: "127.0.0.1", port: b.port, family: "carbonite" } } });
      await sleep(150);
      assert.equal(b.accepted(), 1);
    } finally {
      rosstalkManager.stopAll();
      await a.close();
      await b.close();
    }
  });

  test("a switched-off target reads disconnected, not its last connected state", async () => {
    const dev = await countingDevice();
    try {
      const list = await rosstalkManager.addTarget({ name: "goes off" });
      const id = list[list.length - 1].id;
      await rosstalkManager.updateTarget({ id, patch: { enabled: true, config: { host: "127.0.0.1", port: dev.port, family: "carbonite" } } });
      await sleep(150);
      assert.equal(rosstalkManager.listTargets().find((t) => t.id === id)?.connection, "connected");
      await rosstalkManager.updateTarget({ id, patch: { enabled: false } });
      const t = rosstalkManager.listTargets().find((x) => x.id === id);
      assert.equal(t?.connection, "disconnected");
      assert.equal(t?.message, null);
    } finally {
      rosstalkManager.stopAll();
      await dev.close();
    }
  });

  test("adding and renaming a target broadcast the list", async () => {
    // Nothing enabled (the hook above removed every target), so no socket report can
    // broadcast on the edit's behalf.
    await sleep(50);
    events.length = 0;
    const list = await rosstalkManager.addTarget({ name: "announced" });
    await sleep(20);
    const afterAdd = events.length;
    assert.ok(afterAdd > 0, "addTarget broadcast nothing");
    const id = list[list.length - 1].id;
    await rosstalkManager.updateTarget({ id, patch: { name: "announced 2" } });
    await sleep(20);
    assert.ok(events.length > afterAdd, "a rename broadcast nothing");
    const last = events[events.length - 1].payload as { targets: { id: string; name: string }[] };
    assert.equal(last.targets.find((t) => t.id === id)?.name, "announced 2");
  });

  test("re-saving a target in error retries at once, even with the same host and port", async () => {
    // A port with nothing listening, then a switcher that comes up on it.
    const probe = net.createServer();
    const p = await new Promise<number>((r) => probe.listen(0, "127.0.0.1", () => r((probe.address() as net.AddressInfo).port)));
    await new Promise<void>((r) => probe.close(() => r()));
    let accepted = 0;
    const server = net.createServer((sock) => {
      accepted++;
      sock.on("data", () => {});
      sock.on("error", () => {});
    });
    try {
      const list = await rosstalkManager.addTarget({ name: "retry me" });
      const id = list[list.length - 1].id;
      await rosstalkManager.updateTarget({ id, patch: { enabled: true, config: { host: "127.0.0.1", port: p, family: "carbonite" } } });
      await sleep(150);
      assert.equal(rosstalkManager.listTargets().find((t) => t.id === id)?.connection, "error");

      await new Promise<void>((r) => server.listen(p, "127.0.0.1", () => r()));
      await rosstalkManager.updateTarget({ id, patch: { name: "retry me 2" } });
      await sleep(150); // far inside the reconnect backoff, which is seconds
      assert.equal(accepted, 1, "re-saving did not retry");
      assert.equal(rosstalkManager.listTargets().find((t) => t.id === id)?.connection, "connected");
    } finally {
      rosstalkManager.stopAll();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

