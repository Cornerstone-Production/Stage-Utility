// What the device manager does with a provider it is done with.
//
// A connect() that threw left the provider as it was, half-open, with whatever
// socket and timers it had started still running; nothing ever disconnected it.
// And every provider's callbacks were wired straight through, so a replaced
// provider still answering (a frame in flight, a socket closing late) wrote its
// channels and its state over the new one's.
//
// Real DeviceManager, real applyConnections; the providers are fakes handed out
// by the registry, so nothing is dialled.

import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import type { DeviceChannel, DeviceProvider, DeviceStatus, Failure, WirelessConnection } from "../types/devices.js";
import type { ConnectionState } from "../types/integrations.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("device-manager-lifecycle-");
const { DeviceManager } = await import("./device-manager.js");
const { providerRegistry } = await import("../providers/registry.js");
const { stageController } = await import("./stage-controller.js");

class FakeProvider implements DeviceProvider {
  readonly id = "fake";
  readonly label = "Fake";
  status: ((s: DeviceStatus) => void) | null = null;
  state: ((s: ConnectionState, f: Failure | null) => void) | null = null;
  disconnects = 0;
  connectError: Error | null = null;
  /** Something a driver reports while it is still connecting. */
  duringConnect: ((p: FakeProvider) => void) | null = null;
  private connState: ConnectionState = "disconnected";
  async connect(): Promise<void> {
    this.connState = "connecting";
    this.duringConnect?.(this);
    if (this.connectError) throw this.connectError;
  }
  async disconnect(): Promise<void> {
    this.disconnects++;
    this.connState = "disconnected";
    this.emitStatus("1", false);
    this.state?.("disconnected", null);
  }
  async listChannels(): Promise<DeviceChannel[]> {
    return [];
  }
  onStatus(cb: (s: DeviceStatus) => void): void {
    this.status = cb;
  }
  onConnectionStateChange(cb: (s: ConnectionState, f: Failure | null) => void): void {
    this.state = cb;
  }
  getConnectionFailure(): Failure | null {
    return null;
  }
  getConnectionState(): ConnectionState {
    return this.connState;
  }
  emitStatus(channelId: string, online: boolean): void {
    this.status?.({ channelId, online, updatedAt: new Date().toISOString() } as unknown as DeviceStatus);
  }
}

function conn(host: string): WirelessConnection {
  return { id: "w1", name: "Rack", providerId: "fake", enabled: true, config: { host }, connection: "disconnected", message: null };
}

/** A manager whose registry hands out `providers` in turn, recording what reaches the stage. */
function harness(t: TestContext, providers: FakeProvider[]) {
  const lines = captureConsole(t, "log", "warn", "error");
  t.mock.method(providerRegistry, "hasDriver", () => true);
  t.mock.method(providerRegistry, "createProvider", () => providers.shift() ?? null);
  const applied: string[] = [];
  t.mock.method(stageController, "applyDeviceStatus", (id: string, s: DeviceStatus) => applied.push(`${id} ${s.online ? "online" : "offline"}`));
  const dm = new DeviceManager();
  const states: string[] = [];
  dm.setConnectionStateListener((id, s) => states.push(`${id} ${s}`));
  return { dm, lines, applied, states };
}

describe("a provider whose connect() fails", () => {
  it("is disconnected, and the connection still reads the error", async (t) => {
    const p = new FakeProvider();
    p.connectError = new Error("socket refused");
    const { dm } = harness(t, [p]);
    const c = conn("192.0.2.10");
    await dm.applyConnections([c]);
    assert.equal(p.disconnects, 1, "a provider whose connect() threw was left running, with its socket and timers");
    assert.equal(c.connection, "error", "its own disconnect wrote over the failure");
    assert.equal(c.message, "Connection failed: socket refused");
  });
});

describe("a replaced provider", () => {
  it("still reports while it connects, and its teardown counts", async (t) => {
    const first = new FakeProvider();
    first.duringConnect = (p) => p.emitStatus("1", true);
    const second = new FakeProvider();
    const { dm, applied } = harness(t, [first, second]);
    await dm.applyConnections([conn("192.0.2.10")]);
    assert.deepEqual(applied, ["w1::1 online"], "a frame sent while connecting was dropped");
    await dm.applyConnections([conn("192.0.2.11")]);
    assert.deepEqual(applied, ["w1::1 online", "w1::1 offline"], "the old provider's own offline frame on disconnect was dropped");
    await dm.stop();
  });

  it("is ignored once replaced, and says so once", async (t) => {
    const first = new FakeProvider();
    const second = new FakeProvider();
    const { dm, applied, states, lines } = harness(t, [first, second]);
    await dm.applyConnections([conn("192.0.2.10")]);
    await dm.applyConnections([conn("192.0.2.11")]);
    applied.length = 0;
    states.length = 0;

    first.emitStatus("1", true);
    first.state?.("connected", null);
    first.emitStatus("2", true);
    second.emitStatus("1", true);

    assert.deepEqual(applied, ["w1::1 online"], "a replaced provider's late frames reached the stage");
    assert.deepEqual(states, [], "a replaced provider's late state reached the connection");
    assert.deepEqual(
      lines.filter((l) => l.includes("ignoring updates")),
      ["[device-manager] w1: ignoring updates from a driver that was replaced or stopped"],
    );
    await dm.stop();
  });
});
