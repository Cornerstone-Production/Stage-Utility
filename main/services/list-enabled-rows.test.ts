// Wireless Gear, OSC and RossTalk are on while any one of their own connections
// or targets is, whatever settings.json says.
//
// Each row carried a switch of its own that gated nothing: every receiver and
// target has its own switch, and the managers read only those. The row's
// `enabled` came from the stored switch all the same, and the context bar's
// health count and Home's attention list read it. So an install whose switch
// was off (the default) with a receiver connected never counted that receiver
// going down, and one whose switch was on with nothing enabled stood ready to.
//
// Real managers, booted from files written before any store is read, as an
// upgraded install boots: settings.json holding each stored value, and each
// list. A stand-in receiver and a stand-in switcher on loopback answer the TCP
// connects; the OSC target needs none (sending is UDP, and "connected" means
// enabled with an address). integrationManager.init() is not run: it starts
// reconnect timers that never let the process exit. Its two steps that matter
// here, loadStates() and followBroadcasts(), are called as boot calls them.
//
// The health half drives the renderer's own rules (integrationHealth, and the
// Home attention source built on it) with the states the server produced, which
// is why main/tsconfig.json excludes this file.

import assert from "node:assert/strict";
import * as dgram from "node:dgram";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import type { IntegrationState } from "../types/integrations.js";

const DATA = tempDataDir("list-enabled-rows-", { home: true });

/** A free UDP port for the OSC feedback socket. NEVER 9000, the default a real
 *  instance on this machine may already hold. */
async function freeUdpPort(): Promise<number> {
  const s = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => s.bind(0, "127.0.0.1", resolve));
  const { port } = s.address();
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

/** A TCP device on 127.0.0.1 that accepts and holds each socket, and counts them. */
class StandIn {
  private server: net.Server | null = null;
  private peers = new Set<net.Socket>();
  accepted = 0;
  port = 0;
  async open(): Promise<void> {
    const server = net.createServer((s) => {
      this.accepted++;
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

const receiver = new StandIn();
const switcher = new StandIn();
await receiver.open();
await switcher.open();

/** What an upgraded install has on disk, the stored switches deliberately the
 *  opposite of what each list says. */
const STORED = { wireless: false, osc: false, rosstalk: true };
const RX = "rx";
const OSC = "11111111-1111-4111-8111-111111111111";
const ROSS = "22222222-2222-4222-8222-222222222222";
fs.writeFileSync(
  path.join(DATA, "settings.json"),
  JSON.stringify({ integrationEnabled: STORED, oscFeedbackPort: await freeUdpPort() }),
);
fs.writeFileSync(
  path.join(DATA, "wireless-connections.json"),
  JSON.stringify([{ id: RX, name: "Receiver", providerId: "shure-ulxd", enabled: true, config: { host: "127.0.0.1", port: receiver.port, channels: 4 } }]),
);
fs.writeFileSync(
  path.join(DATA, "osc-targets.json"),
  JSON.stringify([{ id: OSC, name: "Desk", enabled: true, offMeansOff: true, config: { host: "127.0.0.1", port: 9 } }]),
);
fs.writeFileSync(
  path.join(DATA, "rosstalk-targets.json"),
  JSON.stringify([{ id: ROSS, name: "Switcher", enabled: false, config: { host: "127.0.0.1", port: switcher.port, family: "carbonite" } }]),
);

const { integrationManager } = await import("./integration-manager.js");
const { wirelessManager } = await import("./wireless-manager.js");
const { oscManager } = await import("./osc-manager.js");
const { rosstalkManager } = await import("./rosstalk-manager.js");
const { deviceManager } = await import("./device-manager.js");
const { stageController } = await import("./stage-controller.js");
const { addBroadcastListener } = await import("./broadcaster.js");
const { Refused } = await import("./refused.js");
const { integrationHealth } = await import("../../renderer/app/context-bar.js");
const { integrationDown, DOWN_FOR_MS } = await import("../../renderer/app/home/attention/sources/integration-down.js");

const LIMIT = { timeout: 20_000 };
const IDS = ["osc", "rosstalk", "wireless"] as const;

const im = integrationManager as unknown as { loadStates(): Promise<void>; followBroadcasts(): void };

/** Every integrations frame broadcast, newest last. */
const frames: IntegrationState[][] = [];
addBroadcastListener((channel, payload) => {
  if (channel === "integrations:state-changed") frames.push(payload as IntegrationState[]);
});

const row = (id: string) => integrationManager.getStates().find((s) => s.id === id);
/** The row as the last frame carried it: a page sees only frames. */
const framed = (id: string) => frames.at(-1)?.find((s) => s.id === id);
const enabledRows = () => Object.fromEntries(IDS.map((id) => [id, row(id)?.enabled]));
const stored = () =>
  (JSON.parse(fs.readFileSync(path.join(DATA, "settings.json"), "utf8")) as { integrationEnabled?: unknown })
    .integrationEnabled;

async function until(what: string, ok: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what} (${JSON.stringify(enabledRows())})`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Boot, as far as these three go: the state map from disk, the lists, then the
 *  subscription and first read. */
async function boot(): Promise<void> {
  await im.loadStates();
  await wirelessManager.init();
  await oscManager.init();
  await rosstalkManager.init();
  im.followBroadcasts();
}

/** Home's integration-down source over the server's states, as a page that has
 *  watched every row down for longer than the source waits. */
function attentionTitles(): string[] {
  const states = integrationManager.getStates();
  const now = Date.now();
  const downSince = new Map(states.map((s) => [s.id, now - DOWN_FOR_MS - 1]));
  const labels = Object.fromEntries(integrationManager.getDescriptors().map((d) => [d.id, d.label]));
  return integrationDown
    .items({ integrations: states, integrationsKnown: true, downSince, now, mood: "idle", integrationLabels: labels } as never)
    .map((i) => i.title);
}

after(async () => {
  await deviceManager.stop();
  oscManager.stop();
  rosstalkManager.stopAll();
  await receiver.close();
  await switcher.close();
  stageController.stopAutoRefresh();
});

describe("an upgraded install boots on its lists, not its stored switches", () => {
  it("a stored false with a connected receiver: still connected, and the row is on", LIMIT, async () => {
    await boot();
    await until("the receiver to connect", () => wirelessManager.listConnections()[0]?.connection === "connected");
    await until("the row to follow", () => row("wireless")?.connection === "connected");
    assert.equal(row("wireless")?.enabled, true, "a connected, enabled receiver under a row that says it is off");
  });

  it("a stored false with an enabled OSC target: still sending, and the row is on", () => {
    assert.equal(oscManager.listTargets()[0]?.connection, "connected", "the OSC target stopped on upgrade");
    assert.equal(row("osc")?.enabled, true);
  });

  it("a stored true with no RossTalk target on: nothing dials, and the row is off", async () => {
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(switcher.accepted, 0, "the upgrade dialled a switcher whose only target is off");
    assert.equal(row("rosstalk")?.enabled, false, "a row with every target off says it is on");
  });

  it("the boot's frame says the same, and the stored switches are left on disk", () => {
    assert.deepEqual(
      IDS.map((id) => framed(id)?.enabled),
      [true, false, true],
      "the frame a page hydrates from disagrees with the rows",
    );
    assert.deepEqual(stored(), STORED, "the stored switches were rewritten or removed");
  });
});

describe("the row follows its list, frame by frame", () => {
  it("wireless: off when its one connection is switched off, on when it is back", LIMIT, async () => {
    await wirelessManager.updateConnection({ id: RX, patch: { enabled: false } });
    assert.equal(framed("wireless")?.enabled, false);
    await wirelessManager.updateConnection({ id: RX, patch: { enabled: true } });
    assert.equal(framed("wireless")?.enabled, true);
    await until("the receiver to reconnect", () => row("wireless")?.connection === "connected");
  });

  it("osc: on with one target on, off with none, on again when one is added", async () => {
    await oscManager.updateTarget({ id: OSC, patch: { enabled: false } });
    assert.equal(framed("osc")?.enabled, false);
    const list = await oscManager.addTarget({ name: "Second desk" });
    assert.equal(framed("osc")?.enabled, true, "a new target is made switched on, so the row is on");
    const added = list.find((t) => t.id !== OSC)!;
    await oscManager.removeTarget({ id: added.id });
    assert.equal(framed("osc")?.enabled, false, "removing the only target on left the row on");
    await oscManager.updateTarget({ id: OSC, patch: { enabled: true } });
    assert.equal(framed("osc")?.enabled, true);
  });

  it("rosstalk: on when its target is switched on, and it dials; off when removed", LIMIT, async () => {
    await rosstalkManager.updateTarget({ id: ROSS, patch: { enabled: true } });
    assert.equal(framed("rosstalk")?.enabled, true);
    await until("the switcher to be dialled", () => switcher.accepted > 0);
    await rosstalkManager.removeTarget({ id: ROSS });
    assert.equal(framed("rosstalk")?.enabled, false);
  });
});

describe("health and Home attention read the row's own list", () => {
  it("an enabled receiver that drops is down, in the bar and on Home", LIMIT, async () => {
    await receiver.close();
    await until("the row to see the drop", () => row("wireless")?.connection !== "connected");
    assert.ok(
      integrationHealth(integrationManager.getStates()).down.some((s) => s.id === "wireless"),
      "a receiver that is on and down is not counted",
    );
    assert.ok(
      attentionTitles().some((t) => t.startsWith("Wireless Gear ")),
      `Home does not list it: ${JSON.stringify(attentionTitles())}`,
    );
  });

  it("with every connection off it is not counted at all", async () => {
    await wirelessManager.updateConnection({ id: RX, patch: { enabled: false } });
    assert.ok(!integrationHealth(integrationManager.getStates()).setUp.some((s) => s.id === "wireless"));
    assert.ok(!attentionTitles().some((t) => t.startsWith("Wireless Gear ")));
  });
});

describe("a row with no switch of its own refuses to be switched", () => {
  for (const [id, on] of [["wireless", true], ["osc", false], ["rosstalk", true], ["companion", false]] as const) {
    it(`${id}: 409, said on [integration-manager], and nothing written`, async (t) => {
      const said = recordConsole(t);
      const before = row(id)?.enabled;
      await assert.rejects(integrationManager.setEnabled(id, on), (err: unknown) => {
        assert.ok(err instanceof Refused, `not a refusal: ${String(err)}`);
        assert.equal(err.status, 409);
        return true;
      });
      assert.ok(
        said.text("warn").some((l) => l.includes("[integration-manager] refused to switch") && l.includes(id)),
        `no log line: ${said.text("warn").join(" | ")}`,
      );
      assert.equal(row(id)?.enabled, before, "the row moved");
      assert.deepEqual(stored(), STORED, "the refusal wrote the stored switches");
    });
  }
});
