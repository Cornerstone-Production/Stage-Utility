// After a restart, the Wireless Gear row says what the receivers are doing.
//
// A Shure driver's connect() returns while its socket is still opening, and the
// "connected" it reports later is broadcast once, on change. Boot derived the
// master row right after starting wireless, while the receiver was still
// connecting, and subscribed to the wireless broadcasts a dozen integrations
// later. A receiver that answered in between told nobody: the row, and every
// display's status object reading it, said Disconnected (WIRELESS GEAR OFFLINE)
// while the log said connected, until something next changed.
//
// Real WirelessManager, DeviceManager and Shure ULX-D driver against a loopback
// listener standing in for the receiver, which is all "connected" needs: the
// driver reports it on the TCP connect. integrationManager.init() is not run (it
// starts reconnect timers that never let the process exit); its subscription step,
// followBroadcasts(), is called directly, as boot calls it, after wireless is up.

import assert from "node:assert/strict";
import * as net from "node:net";
import { after, describe, it } from "node:test";

import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("wireless-state-after-restart-");

const { integrationManager } = await import("./integration-manager.js");
const { wirelessManager } = await import("./wireless-manager.js");
const { wirelessStore } = await import("./wireless-store.js");
const { deviceManager } = await import("./device-manager.js");
const { stageController } = await import("./stage-controller.js");

const LIMIT = { timeout: 20_000 };

/** A receiver on 127.0.0.1 that accepts and holds the socket. */
class StandIn {
  private server: net.Server | null = null;
  private peers = new Set<net.Socket>();
  constructor(public port = 0) {}
  async open(): Promise<void> {
    const server = net.createServer((s) => {
      this.peers.add(s);
      s.on("error", () => {});
      s.on("close", () => this.peers.delete(s));
    });
    await new Promise<void>((resolve) => server.listen(this.port, "127.0.0.1", resolve));
    this.port = (server.address() as net.AddressInfo).port;
    this.server = server;
  }
  async close(): Promise<void> {
    for (const s of this.peers) s.destroy();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const im = integrationManager as unknown as {
  states: Map<string, unknown>;
  followBroadcasts(): void;
};
im.states.set("wireless", { id: "wireless", enabled: true, connection: "disconnected", message: null, config: {} });

const row = () => integrationManager.getStates().find((s) => s.id === "wireless")?.connection;
const link = () => wirelessManager.listConnections()[0]?.connection;

async function until(what: string, ok: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what} (row=${row()}, link=${link()})`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function seed(port: number): Promise<void> {
  await wirelessStore.save([{ id: "rx", name: "Receiver", providerId: "shure-ulxd", enabled: true, config: { host: "127.0.0.1", port, channels: 4 } }]);
}

/** A restart, as far as wireless goes: drop every driver, then boot it from disk. */
async function boot(): Promise<void> {
  await deviceManager.stop();
  await wirelessManager.init();
}

const rx = new StandIn();

after(async () => {
  await deviceManager.stop();
  await rx.close();
  stageController.stopAutoRefresh();
});

describe("the Wireless Gear row after a restart", () => {
  it("reads Connected when the receiver answered before boot subscribed", LIMIT, async () => {
    await rx.open();
    await seed(rx.port);
    await boot();
    await until("the driver to connect", () => link() === "connected");
    // Boot subscribes only after a dozen more integrations have started: the
    // receiver's one "connected" broadcast has already gone out by then.
    im.followBroadcasts();
    assert.equal(row(), "connected", "the receiver is connected, but its row (and every display's status object) says it is not");
  });

  it("goes offline when the receiver drops later", LIMIT, async () => {
    await rx.close();
    await until("the driver to see the drop", () => link() !== "connected");
    await until("the row to follow", () => row() !== "connected");
    assert.equal(row(), "disconnected");
  });

  it("reads Connected again when it comes back", LIMIT, async () => {
    await rx.open();
    await until("the driver to reconnect", () => link() === "connected");
    await until("the row to follow", () => row() === "connected");
  });

  it("reads offline after a restart with the receiver unreachable", LIMIT, async () => {
    await rx.close();
    await until("the row to see the drop", () => row() !== "connected");
    await boot();
    // The connect is refused on loopback at once; give it its turn to say so.
    await until("the driver to give up", () => link() !== "connecting");
    im.followBroadcasts();
    assert.notEqual(link(), "connected");
    assert.equal(row(), "disconnected", "nothing answers, so the row must not say Connected");
  });
});
