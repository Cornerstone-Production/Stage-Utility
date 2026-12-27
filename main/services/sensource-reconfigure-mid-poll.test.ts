// A SenSource poll overtaken by a configure() must not speak for the new
// configuration on its way out.
//
// Operators change Vea credentials exactly when the old ones are failing, so the
// old poll's failure lands after the new configuration has started. Its success
// path already drops the answer (the poll epoch); these pin the failure path and
// the in-flight flag that keeps a fast attendance read off the same sweep.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, type TestContext } from "node:test";
import { recordConsole, type ConsoleRecord } from "./fixtures/console-record.js";
import { fakeNetwork, reply, type FakeRequest } from "./fixtures/fake-network.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-sensource-midpoll-", { home: true });

const { sensourceService } = await import("./sensource-service.js");
import { createClock, DAY, MINUTE, recordEmits, resetService, SPACES, stubSchedulers, TRAFFIC_TWO_ZONES } from "./fixtures/sensource-stub.js";
import type { PeopleCountDTO } from "../types/live.js";
import type { SenSourceConfig } from "./sensource-service.js";

type Poller = {
  cfg: SenSourceConfig | null;
  running: boolean;
  last: PeopleCountDTO;
  mainPollInFlight: boolean;
  connect: () => Promise<void>;
  configure: (cfg: SenSourceConfig) => void;
  test: (cfg: SenSourceConfig) => Promise<{ ok: boolean; message?: string }>;
  setConnectionListener: (cb: (state: string, message: string | null) => void) => void;
};
const svc = sensourceService as unknown as Poller;

const CFG: SenSourceConfig = {
  clientId: "old-client",
  clientSecret: "old-secret",
  apiToken: null,
  pollSeconds: 15,
  attendancePollSeconds: 15,
  locationId: null,
  zoneIds: [],
  safeSpaceId: null,
  safeSpaceEnabled: false,
  safeSpacePollSeconds: 10,
};
const NEW_CFG: SenSourceConfig = { ...CFG, clientId: "new-client", clientSecret: "new-secret" };

const CONNECTED: PeopleCountDTO = {
  connected: true,
  updatedAt: "2026-09-06T15:00:00.000Z",
  total: { attendance: 1600, occupancy: 1500 },
  zones: [],
};

const clock = createClock();
const emitted: PeopleCountDTO[] = [];
let reports: string[] = [];
let said: ConsoleRecord;

const TOKEN = "POST https://auth.sensourceinc.com/oauth/token";
const VEA = "https://vea.sensourceinc.com/api";
const TRAFFIC = `GET ${VEA}/data/traffic?relativeDate&dateGroupings&entityType&metrics&excludeClosedHours`;

/**
 * Vea held at the gate of the poll that asked: `old` for requests made while the
 * first config ran, `new` for those made once configure() replaced it. The token
 * exchange, every poll's first request, then fails with HTTP 500.
 */
function gatedVea(t: TestContext): { phase: { now: "old" | "new" }; open: Record<"old" | "new", () => void> } {
  const opened: Record<string, Promise<void>> = {};
  const open = {} as Record<"old" | "new", () => void>;
  for (const k of ["old", "new"] as const) opened[k] = new Promise((r) => (open[k] = r));
  const phase = { now: "old" as "old" | "new" };
  fakeNetwork(
    {
      [TOKEN]: async () => {
        await opened[phase.now];
        return reply(500, { error: "exchange refused" });
      },
    },
    t,
  );
  return { phase, open };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

describe("a SenSource poll overtaken by a configure()", () => {
  beforeEach((t) => {
    stubSchedulers(svc);
    emitted.length = 0;
    resetService(svc, CFG);
    clock.install(t);
    recordEmits(svc, emitted);
    said = recordConsole(t);
    reports = [];
    svc.setConnectionListener((state) => reports.push(state));
    svc.last = { ...CONNECTED };
  });

  afterEach(() => {
    svc.setConnectionListener(() => {});
    svc.running = false;
    svc.cfg = null;
  });

  test("does not report its failure, log it or blank the counts", async (t) => {
    const { phase, open } = gatedVea(t);
    const old = svc.connect();
    await settle();
    svc.configure({ ...NEW_CFG });
    phase.now = "new";
    open.old();
    await old;

    assert.deepEqual(reports, [], "the replaced config's failed poll was reported on the new config's row");
    assert.deepEqual(
      said.text().filter((l) => l.includes("poll error")),
      [],
      "the replaced config's failed poll was logged as the new one's",
    );
    assert.equal(svc.last.connected, true, "the replaced config's failed poll blanked the counts");
    open.new();
  });

  test("does not clear the in-flight flag of the poll that replaced it", async (t) => {
    const { phase, open } = gatedVea(t);
    const old = svc.connect();
    await settle();
    svc.configure({ ...NEW_CFG });
    phase.now = "new";
    const next = svc.connect();
    await settle();
    open.old();
    await old;

    assert.equal(svc.mainPollInFlight, true, "the replaced poll cleared the running poll's in-flight flag");
    open.new();
    await next;
    assert.equal(svc.mainPollInFlight, false);
  });
});

/**
 * Vea with a token per client (`tok-<client id>`), recording the Authorization of
 * every /data/traffic request. `hold` names clients whose token exchange waits
 * for `release(client)`.
 */
function veaPerClient(t: TestContext, hold: string[] = []): { trafficAuth: () => string[]; exchanges: () => string[]; release: (client: string) => void } {
  const gates = new Map<string, { open: Promise<void>; release: () => void }>();
  for (const client of hold) {
    let release!: () => void;
    gates.set(client, { open: new Promise<void>((r) => (release = r)), release });
  }
  const clientOf = (req: FakeRequest): string => String((JSON.parse(String(req.init?.body)) as { client_id: string }).client_id);
  const net = fakeNetwork(
    {
      [TOKEN]: async (req) => {
        const client = clientOf(req);
        await gates.get(client)?.open;
        return { access_token: `tok-${client}`, expires_in: 3600 };
      },
      [`GET ${VEA}/location`]: () => ({ results: [] }),
      [`GET ${VEA}/space`]: () => SPACES,
      [TRAFFIC]: () => TRAFFIC_TWO_ZONES,
      [`GET ${VEA}/data/occupancy?relativeDate&dateGroupings&entityType&metrics`]: (req) => (req.url.includes("dateGroupings=minute") ? MINUTE : DAY),
    },
    t,
  );
  return {
    trafficAuth: () => net.sent(TRAFFIC).map((req) => req.headers.get("authorization") ?? ""),
    exchanges: () => net.sent(TOKEN).map(clientOf),
    release: (client) => gates.get(client)?.release(),
  };
}

describe("Test connection and a reconfigure leave the live session alone", () => {
  beforeEach((t) => {
    stubSchedulers(svc);
    emitted.length = 0;
    resetService(svc, CFG);
    clock.install(t);
    recordEmits(svc, emitted);
    said = recordConsole(t);
    reports = [];
    svc.setConnectionListener((state) => reports.push(state));
  });

  afterEach(() => {
    svc.setConnectionListener(() => {});
    svc.running = false;
    svc.cfg = null;
  });

  test("two overlapping Tests leave the saved config in place", async (t) => {
    const vea = veaPerClient(t, ["form-a", "form-b"]);
    const a = svc.test({ ...CFG, clientId: "form-a" });
    await settle();
    // Past the minimum gap between token requests, so the second Test mints too.
    clock.ms += 10 * 60_000;
    const b = svc.test({ ...CFG, clientId: "form-b" });
    await settle();
    vea.release("form-a");
    await a;
    vea.release("form-b");
    await b;
    assert.deepEqual(svc.cfg, CFG, "an overlapping Test left an unsaved form as the poller's config");
    await svc.connect();
    assert.deepEqual(vea.trafficAuth(), ["Bearer tok-old-client"], "the poll did not read with the saved credentials");
  });

  test("a Test on the saved credentials does not knock the poll offline", async (t) => {
    const vea = veaPerClient(t);
    await svc.connect();
    clock.ms += 60_000;
    assert.equal((await svc.test({ ...CFG })).ok, true);
    await svc.connect();
    assert.deepEqual(reports, ["connected"], "the poll after a Test failed (its token was reset and the next exchange deferred)");
    assert.deepEqual(vea.trafficAuth(), ["Bearer tok-old-client", "Bearer tok-old-client"]);
  });

  test("Tests on credentials the poller is not running keep their token between presses", { timeout: 5000 }, async (t) => {
    const vea = veaPerClient(t);
    const other = { ...CFG, clientId: "other-client" };
    assert.equal((await svc.test(other)).ok, true);
    assert.equal((await svc.test(other)).ok, true);
    assert.deepEqual(vea.exchanges(), ["other-client"], "every Test press minted a token of its own, past the 30-second floor");
  });

  test("a poll while a Test is out speaks for the saved config", async (t) => {
    const vea = veaPerClient(t, ["unsaved-client"]);
    const testing = svc.test({ ...NEW_CFG, clientId: "unsaved-client", locationId: "a-location-nobody-saved" });
    await settle();
    await svc.connect();
    assert.deepEqual(reports, ["connected"]);
    assert.deepEqual(vea.trafficAuth(), ["Bearer tok-old-client"], "a poll inside Test read with the unsaved credentials");
    vea.release("unsaved-client");
    await testing;
  });

  test("an exchange for replaced credentials does not install its token", async (t) => {
    const vea = veaPerClient(t, ["old-client"]);
    const old = svc.connect();
    await settle();
    svc.configure({ ...NEW_CFG });
    await svc.connect();
    vea.release("old-client");
    await old;
    await svc.connect();
    // The replaced poll reads once with its own late token; its answer is dropped by the epoch.
    assert.equal(vea.trafficAuth().at(-1), "Bearer tok-new-client", "the replaced credentials' late token was installed over the new one");
  });
});
