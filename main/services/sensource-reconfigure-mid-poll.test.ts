// A SenSource poll overtaken by a configure() must not speak for the new
// configuration on its way out.
//
// Operators change Vea credentials exactly when the old ones are failing, so the
// old poll's failure lands after the new configuration has started. Its success
// path already drops the answer (the poll epoch); these pin the failure path and
// the in-flight flag that keeps a fast attendance read off the same sweep.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-sensource-midpoll-", { home: true });

const { sensourceService } = await import("./sensource-service.js");
import { captureLeveledConsole } from "./fixtures/capture-console.js";
import { createClock, recordEmits, resetService, stubFetch, stubSchedulers } from "./fixtures/sensource-stub.js";
import type { PeopleCountDTO } from "../types/live.js";
import type { SenSourceConfig } from "./sensource-service.js";

type Poller = {
  cfg: SenSourceConfig | null;
  running: boolean;
  last: PeopleCountDTO;
  mainPollInFlight: boolean;
  connect: () => Promise<void>;
  configure: (cfg: SenSourceConfig) => void;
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

const realFetch = globalThis.fetch;
const clock = createClock();
const emitted: PeopleCountDTO[] = [];
let reports: string[] = [];
let logs: string[] = [];

/**
 * Vea held at the gate of the poll that asked: `old` for requests made while the
 * first config ran, `new` for those made once configure() replaced it. The token
 * exchange, every poll's first request, then fails with HTTP 500.
 */
function gatedVea(): { phase: { now: "old" | "new" }; open: Record<"old" | "new", () => void> } {
  stubFetch({ requests: [] }, { exchange: () => new Response("exchange refused", { status: 500 }) });
  const inner = globalThis.fetch;
  const opened: Record<string, Promise<void>> = {};
  const open = {} as Record<"old" | "new", () => void>;
  for (const k of ["old", "new"] as const) opened[k] = new Promise((r) => (open[k] = r));
  const phase = { now: "old" as "old" | "new" };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const gate = opened[phase.now];
    await gate;
    return inner(input, init);
  }) as typeof fetch;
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
    logs = captureLeveledConsole(t);
    reports = [];
    svc.setConnectionListener((state) => reports.push(state));
    svc.last = { ...CONNECTED };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    svc.setConnectionListener(() => {});
    svc.running = false;
    svc.cfg = null;
  });

  test("does not report its failure, log it or blank the counts", async () => {
    const { phase, open } = gatedVea();
    const old = svc.connect();
    await settle();
    svc.configure({ ...NEW_CFG });
    phase.now = "new";
    open.old();
    await old;

    assert.deepEqual(reports, [], "the replaced config's failed poll was reported on the new config's row");
    assert.deepEqual(
      logs.filter((l) => l.includes("poll error")),
      [],
      "the replaced config's failed poll was logged as the new one's",
    );
    assert.equal(svc.last.connected, true, "the replaced config's failed poll blanked the counts");
    open.new();
  });

  test("does not clear the in-flight flag of the poll that replaced it", async () => {
    const { phase, open } = gatedVea();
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
