// A Test is a one-shot question. Its answer always goes back to the caller. On the
// integration's ROW (connection and message): a failure is written whether or not the
// integration is switched on (fill in, Save, Test, then switch on is the usual order,
// and the card is where the reason stays); a pass is written only while it is on.
// A pass while it is off writes the plain off state (disconnected, no message), what
// switching it off writes, so the row never reads "Connected" with nothing running and
// an earlier failure is cleared.
//
// Driven through the real IntegrationManager. ProPresenter dials a stand-in on
// 127.0.0.1 (an ephemeral port); REAPER, PVP and the cloud one go through a fake
// network. Nothing dials a real device. The table at the end covers every id whose Test writes the
// row, with each service's own test() stubbed.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { after, afterEach, describe, it, mock } from "node:test";
import { recordConsole, type ConsoleRecord } from "./fixtures/console-record.js";
import { fakeNetwork, reply } from "./fixtures/fake-network.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("test-switched-off-", { home: true });

const { integrationManager } = await import("./integration-manager.js");
const { addBroadcastListener } = await import("./broadcaster.js");
const { secretsStore } = await import("./secrets.js");
const { obsService } = await import("./obs-service.js");
const { prodcomService } = await import("./prodcom-service.js");
const { propresenterService } = await import("./propresenter-service.js");
const { pvpService } = await import("./pvp-service.js");
const { reaperService } = await import("./reaper-service.js");
const { resiService } = await import("./resi-service.js");
const { scoresService } = await import("./scores-service.js");
const { sensourceService } = await import("./sensource-service.js");
const { smaartService } = await import("./smaart-service.js");
const { tslService } = await import("./tsl-service.js");
const { youtubeService } = await import("./youtube-service.js");
const { pcoServicesApi } = await import("./pco-services-api.js");

type Row = { id: string; enabled: boolean; connection: string; message: string | null; config: Record<string, unknown> };
const states = (integrationManager as unknown as { states: Map<string, Row> }).states;

/** What the SSE stream was told about each integration's row, in order. */
const told: { id: string; connection: string }[] = [];
addBroadcastListener((channel, payload) => {
  if (channel !== "integrations:state-changed") return;
  for (const s of payload as Row[]) told.push({ id: s.id, connection: s.connection });
});

const SENTINEL = { connection: "connecting", message: "SENTINEL: the row before the Test" };
/** What switching an integration off writes, and what a passing Test while off writes. */
const PLAIN_OFF = { connection: "disconnected", message: null };

function seed(id: string, enabled: boolean, config: Record<string, unknown>): void {
  states.set(id, { id, enabled, ...SENTINEL, config });
}
const rowOf = (id: string) => {
  const s = states.get(id)!;
  return { enabled: s.enabled, connection: s.connection, message: s.message };
};
const connectedFrames = (id: string) => told.filter((t) => t.id === id && t.connection === "connected").length;

/** An HTTP stand-in for ProPresenter, which dials with http.get and so never reaches the fake network; counts what it was asked. */
const asked: string[] = [];
const held: net.Socket[] = [];
const stand = http.createServer((req, res) => {
  asked.push(req.url ?? "");
  if ((req.url ?? "").startsWith("/version")) return void res.end(JSON.stringify({ host_description: "Stand-in" }));
  res.statusCode = 404;
  res.end("{}");
});
stand.on("connection", (s) => void held.push(s));
await new Promise<void>((r) => stand.listen(0, "127.0.0.1", r));
const standPort = (stand.address() as net.AddressInfo).port;
/** A port nothing listens on, so a dial is refused. */
const probe = net.createServer();
await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
const closedPort = (probe.address() as net.AddressInfo).port;
await new Promise<void>((r) => probe.close(() => r()));

after(async () => {
  for (const s of held) s.destroy();
  await new Promise<void>((r) => stand.close(() => r()));
});

/** What a refused dial throws from fetch: Node's "fetch failed", with the reason under it. */
const refusedDial = (): never => {
  throw new TypeError("fetch failed", { cause: Object.assign(new Error(`connect ECONNREFUSED 127.0.0.1:${closedPort}`), { code: "ECONNREFUSED" }) });
};
/** What dialling REAPER on the closed port does: refuses, unless a test holds the dial out. */
let dialReaper: () => unknown = refusedDial;

const RESI = "https://central.resi.io";
/** Resi answers 401 to everything while this is set. */
let refuse = false;
const resi = (answer: unknown) => () => (refuse ? reply(401, {}) : answer);

const fake = fakeNetwork({
  [`GET http://127.0.0.1:${standPort}/_/TRANSPORT`]: () => new Response("TRANSPORT\t0\t0.0\n"),
  [`GET http://127.0.0.1:${closedPort}/_/TRANSPORT`]: () => dialReaper(),
  [`GET http://127.0.0.1:${standPort}/api/0/transportState/workspace`]: { data: [] },
  [`GET http://127.0.0.1:${closedPort}/api/0/transportState/workspace`]: refusedDial,
  [`POST ${RESI}/api/v3/auth/token`]: resi({ access_token: "FAKE-token-0001", expires_in: 3600 }),
  [`GET ${RESI}/api_v2.svc/users/me`]: resi({ customerId: "cust-1" }),
  [`GET ${RESI}/api/v3/customers/cust-1/encoders/status?wide`]: resi([]),
  [`GET ${RESI}/api/v3/customers/cust-1/venuedecoders`]: resi([]),
});

afterEach(() => {
  mock.restoreAll();
  asked.length = 0;
  told.length = 0;
  fake.requests.length = 0;
  refuse = false;
  dialReaper = refusedDial;
});

const quiet = async (): Promise<void> => void (await new Promise((r) => setTimeout(r, 60)));

/** Host/port integrations and the one credentialed one, each against the stand-in. */
const DEVICES: { id: string; ok: RegExp; config: (port: number) => Record<string, unknown>; secret?: Record<string, string>; path: string }[] = [
  { id: "propresenter", ok: /Connected to Stand-in/, config: (p) => ({ name: "Main", host: "127.0.0.1", port: String(p) }), path: "/version" },
  { id: "reaper", ok: /Connected to REAPER/, config: (p) => ({ host: "127.0.0.1", port: String(p) }), path: "/_/TRANSPORT" },
  { id: "pvp", ok: /Connected to ProVideoPlayer/, config: (p) => ({ host: "127.0.0.1", port: String(p), https: false }), secret: { token: "FAKE-key-0001" }, path: "/api/0/transportState/workspace" },
];

/** What reached the device: ProPresenter's stand-in counts its own, the others went through the fake network. */
const reached = (id: string): string[] => (id === "propresenter" ? asked : fake.requests.map((req) => req.path));

describe("a Test on a switched-off integration whose device answers", () => {
  for (const d of DEVICES) {
    it(`${d.id}: answers ok to the caller, writes the plain off state, and starts nothing`, async () => {
      seed(d.id, false, d.config(standPort));
      if (d.secret) await secretsStore.setSecrets(d.id, d.secret);
      const answer = await integrationManager.test(d.id);
      assert.equal(answer.ok, true, JSON.stringify(answer));
      assert.match(answer.message ?? "", d.ok);
      assert.deepEqual(rowOf(d.id), { enabled: false, ...PLAIN_OFF }, "a passing Test left a switched-off row anything but plain off");
      assert.equal(connectedFrames(d.id), 0, "a connected row was broadcast for a switched-off integration");
      await quiet();
      assert.deepEqual(reached(d.id), [d.path], "something besides the Test's one question reached the device");
    });

    it(`${d.id}: switched ON, the row says what the Test found`, async () => {
      seed(d.id, true, d.config(standPort));
      const answer = await integrationManager.test(d.id);
      assert.equal(answer.ok, true, JSON.stringify(answer));
      assert.deepEqual(rowOf(d.id), { enabled: true, connection: "connected", message: answer.message ?? null });
      assert.ok(connectedFrames(d.id) >= 1, "the connected row was not broadcast");
    });
  }
});

describe("a Test on a switched-off integration whose device refuses", () => {
  for (const d of DEVICES) {
    it(`${d.id}: answers the failure to the caller and the row reads the error, as when it is on`, async () => {
      seed(d.id, false, d.config(closedPort));
      const answer = await integrationManager.test(d.id);
      assert.equal(answer.ok, false, JSON.stringify(answer));
      assert.ok(answer.message, "the failure carries its reason");
      assert.deepEqual(rowOf(d.id), { enabled: false, connection: "error", message: answer.message });
      assert.ok(told.some((t) => t.id === d.id && t.connection === "error"), "the error row was not broadcast");
    });

    it(`${d.id}: switched ON, the row says the failure`, async () => {
      seed(d.id, true, d.config(closedPort));
      const answer = await integrationManager.test(d.id);
      assert.equal(answer.ok, false);
      assert.deepEqual(rowOf(d.id), { enabled: true, connection: "error", message: answer.message ?? null });
    });
  }
});

describe("Resi, a cloud integration with its fetch stubbed", () => {
  const urls = (): string[] => fake.requests.map((req) => req.url);

  it("switched off, answers ok, leaves the row and starts no poll", async () => {
    seed("resi", false, { username: "fake@example.test" });
    await secretsStore.setSecrets("resi", { password: "FAKE-key-0001" });
    const answer = await integrationManager.test("resi");
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.deepEqual(rowOf("resi"), { enabled: false, ...PLAIN_OFF });
    assert.equal(connectedFrames("resi"), 0);
    const during = urls().length;
    await quiet();
    assert.equal(urls().length, during, "a poll started after the Test");
    assert.equal(during, 4, `the Test asked ${JSON.stringify(urls())}`);
  });

  it("switched off, a refusal is answered and the row reads the error with its full message", async () => {
    refuse = true;
    seed("resi", false, { username: "fake@example.test" });
    const answer = await integrationManager.test("resi");
    assert.equal(answer.ok, false);
    assert.match(answer.message ?? "", /Resi rejected the username or password/);
    assert.deepEqual(rowOf("resi"), { enabled: false, connection: "error", message: answer.message });
  });

  it("switched on, the row says connected", async () => {
    seed("resi", true, { username: "fake@example.test" });
    const answer = await integrationManager.test("resi");
    assert.equal(answer.ok, true);
    assert.deepEqual(rowOf("resi"), { enabled: true, connection: "connected", message: answer.message ?? null });
  });
});

describe("a Test whose service throws", () => {
  it("puts the failure on a switched-off row too", async () => {
    seed("reaper", false, { host: "127.0.0.1", port: "9" });
    mock.method(reaperService, "test", () => Promise.reject(new Error("socket hang up")));
    const answer = await integrationManager.test("reaper");
    assert.deepEqual(answer, { ok: false, message: "socket hang up" });
    assert.deepEqual(rowOf("reaper"), { enabled: false, connection: "error", message: "socket hang up" });
  });

  it("puts it on a switched-on row", async () => {
    seed("reaper", true, { host: "127.0.0.1", port: "9" });
    mock.method(reaperService, "test", () => Promise.reject(new Error("socket hang up")));
    await integrationManager.test("reaper");
    assert.deepEqual(rowOf("reaper"), { enabled: true, connection: "error", message: "socket hang up" });
  });
});

describe("where a failing Test while off shows, as when it is on", () => {
  it("PVP: its long self-signed-certificate advice arrives on the row whole", async () => {
    const advice =
      "self-signed certificate. PVP's HTTPS mode normally uses a self-signed certificate, which this app will not accept. " +
      'Turn "Use HTTPS Connection" off in PVP unless you have installed a certificate this machine trusts.';
    assert.ok(advice.length > 200);
    seed("pvp", false, { host: "127.0.0.1", port: "9", https: true });
    mock.method(pvpService, "test", () => Promise.resolve({ ok: false, message: advice }));
    await integrationManager.test("pvp");
    assert.deepEqual(rowOf("pvp"), { enabled: false, connection: "error", message: advice });
  });

  it("ProPresenter: the primary's instances payload carries the same error, and plain off after a pass", async () => {
    const { propresenterManager } = await import("./propresenter-service.js");
    seed("propresenter", false, { name: "Main", host: "127.0.0.1", port: String(closedPort) });
    const answer = await integrationManager.test("propresenter");
    assert.deepEqual(propresenterManager.getInstancesDto().conn.default, { state: "error", message: answer.message });
    states.set("propresenter", { ...states.get("propresenter")!, config: { name: "Main", host: "127.0.0.1", port: String(standPort) } });
    await integrationManager.test("propresenter");
    assert.deepEqual(propresenterManager.getInstancesDto().conn.default, { state: "disconnected", message: null });
  });

  for (const id of ["youtube", "scores"]) {
    it(`${id}: unconfigured and off, a failing Test leaves the row in error, which is what puts the tile in use`, async () => {
      seed(id, false, {});
      mock.method(id === "youtube" ? youtubeService : scoresService, "test", () => Promise.resolve({ ok: false, message: "Stubbed failure" }));
      await integrationManager.test(id);
      const row = integrationManager.getStates().find((r) => r.id === id)!;
      // integrations-panel.tsx isInUse() reads exactly these three: see integration-move-signature.test.ts.
      assert.deepEqual({ enabled: row.enabled, configured: row.configured, connection: row.connection }, { enabled: false, configured: false, connection: "error" });
    });
  }
});

describe("sequences on a switched-off integration", () => {
  let said: ConsoleRecord;
  const offLines = () => said.text("log").filter((l) => l.includes("is switched off, so its row is not marked connected"));
  const answers = (ok: boolean) => mock.method(reaperService, "test", () => Promise.resolve({ ok, message: ok ? "Stubbed ok" : "Stubbed failure" }));
  const seedReaper = (enabled: boolean) => seed("reaper", enabled, { host: "127.0.0.1", port: "9" });

  it("a failing Test, then a passing one: error, then plain off with no stale error", async () => {
    seedReaper(false);
    answers(false);
    await integrationManager.test("reaper");
    assert.deepEqual(rowOf("reaper"), { enabled: false, connection: "error", message: "Stubbed failure" });
    mock.restoreAll();
    answers(true);
    await integrationManager.test("reaper");
    assert.deepEqual(rowOf("reaper"), { enabled: false, ...PLAIN_OFF });
  });

  it("a row already in error from something else, then a passing Test: plain off", async () => {
    seedReaper(false);
    states.set("reaper", { ...states.get("reaper")!, connection: "error", message: "written by something else" });
    answers(true);
    await integrationManager.test("reaper");
    assert.deepEqual(rowOf("reaper"), { enabled: false, ...PLAIN_OFF });
  });

  it("a passing Test on a clean row stays plain off and says so once, id scrubbed", async (t) => {
    seedReaper(false);
    states.set("reaper", { ...states.get("reaper")!, ...PLAIN_OFF });
    answers(true);
    said = recordConsole(t);
    await integrationManager.test("reaper");
    assert.deepEqual(rowOf("reaper"), { enabled: false, ...PLAIN_OFF });
    assert.deepEqual(offLines(), ["[integration-manager] test reaper passed; the integration is switched off, so its row is not marked connected"]);
  });

  it("a failing Test while off adds no line of its own", async (t) => {
    seedReaper(false);
    answers(false);
    said = recordConsole(t);
    await integrationManager.test("reaper");
    assert.deepEqual(offLines(), []);
  });

  it("switched on, a passing Test says nothing about the switch", async (t) => {
    seedReaper(true);
    answers(true);
    said = recordConsole(t);
    await integrationManager.test("reaper");
    assert.deepEqual(rowOf("reaper"), { enabled: true, connection: "connected", message: "Stubbed ok" });
    assert.deepEqual(offLines(), []);
  });

  it("a failing Test, then a Save of the settings: plain off", async () => {
    answers(false);
    seedReaper(false);
    await integrationManager.setConfig("reaper", { host: "127.0.0.1", port: 9 });
    await integrationManager.test("reaper");
    assert.equal(rowOf("reaper").connection, "error");
    await integrationManager.setConfig("reaper", { host: "127.0.0.1", port: 10 });
    assert.deepEqual(rowOf("reaper"), { enabled: false, ...PLAIN_OFF });
  });

  it("a failing Test, then switching on: connecting, as on beta", async () => {
    answers(false);
    await integrationManager.setConfig("reaper", { host: "127.0.0.1", port: closedPort });
    await integrationManager.test("reaper");
    assert.equal(rowOf("reaper").connection, "error");
    // The dial is still out when the row is read: it has neither connected nor been refused.
    dialReaper = () => new Promise<never>(() => {});
    try {
      await integrationManager.setEnabled("reaper", true);
      assert.equal(rowOf("reaper").connection, "connecting");
    } finally {
      await integrationManager.setEnabled("reaper", false);
    }
  });
});

describe("OBS: a passing Test restarts a stood-down connection only while the integration is on", () => {
  for (const enabled of [false, true]) {
    it(`switched ${enabled ? "on" : "off"}: resume() is ${enabled ? "" : "not "}called`, async () => {
      seed("obs", enabled, { host: "127.0.0.1", port: "9" });
      mock.method(obsService, "test", () => Promise.resolve({ ok: true, message: "Stubbed ok" }));
      const resume = mock.method(obsService, "resume", () => undefined);
      await integrationManager.test("obs");
      assert.equal(resume.mock.callCount(), enabled ? 1 : 0);
    });
  }
});

describe("every integration whose Test writes the row", () => {
  type Stub = { seed: () => Promise<void>; stub: (ok: boolean) => void };
  const answer = (ok: boolean) => ({ ok, message: ok ? "Stubbed ok" : "Stubbed failure" });
  const viaService = (svc: { test: (...args: never[]) => unknown }, secrets?: Record<string, string>, config: Record<string, unknown> = { host: "127.0.0.1", port: "9" }) =>
    (id: string): Stub => ({
      seed: async () => {
        if (secrets) await secretsStore.setSecrets(id, secrets);
        seed(id, false, config);
      },
      stub: (ok) => void mock.method(svc, "test", () => Promise.resolve(answer(ok))),
    });

  const TABLE: Record<string, (id: string) => Stub> = {
    obs: viaService(obsService),
    "planning-center": (id) => ({
      seed: async () => {
        await secretsStore.setSecrets(id, { secret: "FAKE-key-0001" });
        const { settingsStore } = await import("./settings-store.js");
        await settingsStore.patchIntegrationConfig(id, { appId: "fake-app" });
        seed(id, false, {});
      },
      stub: (ok) =>
        void mock.method(pcoServicesApi, "checkCredentials", () => (ok ? Promise.resolve(2) : Promise.reject(new Error("Stubbed failure")))),
    }),
    prodcom: viaService(prodcomService),
    propresenter: viaService(propresenterService),
    pvp: viaService(pvpService),
    reaper: viaService(reaperService),
    resi: viaService(resiService, { password: "FAKE-key-0001" }, { username: "fake@example.test" }),
    "ross-tsl": viaService(tslService),
    scores: (id) => ({
      seed: async () => seed(id, false, {}),
      stub: (ok) => void mock.method(scoresService, "test", () => Promise.resolve(answer(ok))),
    }),
    sensource: viaService(sensourceService, { apiToken: "FAKE-key-0001" }, { clientId: "fake-client" }),
    smaart: viaService(smaartService),
    youtube: (id) => ({
      seed: async () => seed(id, false, {}),
      stub: (ok) => void mock.method(youtubeService, "test", () => Promise.resolve(answer(ok))),
    }),
  };

  it("is exactly this list", () => {
    const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "integration-manager.ts"), "utf8")
      .split("\n")
      .filter((l) => !l.trim().startsWith("//"))
      .join("\n");
    const writers = [...new Set([...src.matchAll(/this\.(?:reportTest|recordTest)\(\s*"([a-z-]+)"/g)].map((m) => m[1]!))].sort();
    assert.deepEqual(writers, Object.keys(TABLE).sort(), "a Test that writes the row has no line in the table, or the table names one that does not");
    assert.deepEqual(Object.keys(TABLE).sort(), [
      "obs",
      "planning-center",
      "prodcom",
      "propresenter",
      "pvp",
      "reaper",
      "resi",
      "ross-tsl",
      "scores",
      "sensource",
      "smaart",
      "youtube",
    ]);
  });

  for (const id of Object.keys(TABLE).sort()) {
    for (const ok of [true, false]) {
      it(`${id}: switched off, a ${ok ? "passing Test writes the plain off state, never connected" : "failing Test writes the error and its message"}`, async () => {
        const row = TABLE[id]!(id);
        await row.seed();
        row.stub(ok);
        const result = await integrationManager.test(id);
        assert.equal(result.ok, ok, JSON.stringify(result));
        assert.ok(result.message, "the caller got no message");
        assert.deepEqual(rowOf(id), { enabled: false, ...(ok ? PLAIN_OFF : { connection: "error", message: result.message }) });
        assert.equal(connectedFrames(id), 0, "a connected row was broadcast for a switched-off integration");
      });
    }
    it(`${id}: switched on, a passing Test puts its answer on the row`, async () => {
      const row = TABLE[id]!(id);
      await row.seed();
      states.set(id, { ...states.get(id)!, enabled: true });
      mock.method(obsService, "resume", () => undefined);
      row.stub(true);
      const result = await integrationManager.test(id);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.deepEqual(rowOf(id), { enabled: true, connection: "connected", message: result.message ?? null });
    });
  }
});
