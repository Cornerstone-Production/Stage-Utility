// What an outage of Planning Center's plan lists writes on /log.
//
// The service types answered and every plan list was 503: one scan of 20 types wrote 184
// lines, and after a failed start there is a scan every minute, so /log's 10,000 lines
// were gone within hours, and what led up to the outage with them. It is said once, with
// why, and so is its end.
//
// The real client, controller and outage logs; only the fetch and the clock are replaced.

import assert from "node:assert/strict";
import { beforeEach, describe, it, type TestContext } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { jsonApi, setPcoAccount } from "./fixtures/pco-request.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const heard = recordConsole();
tempDataDir("stage-outage-lines-", { home: true });
const { pcoHttp } = await import("./pco-http.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { stageController } = await import("./stage-controller.js");

const MINUTE = 60_000;
const ctl = stageController as unknown as { state: Record<string, unknown> };
const TYPES = Array.from({ length: 20 }, (_, i) => String(101 + i));
const PLAN = { id: "900", type: "Plan", attributes: { title: "A plan", dates: "Today", sort_date: "2030-01-06T15:00:00Z" } };

/** The service types whose plan list answers 503. */
let down: string[] = [];
/** Each test on a day of its own: the outage logs last as long as the process. */
let day = Date.parse("2029-12-01T12:00:00Z");

beforeEach((context) => {
  const t = context as TestContext;
  t.mock.timers.enable({ apis: ["Date"], now: (day += 24 * 60 * MINUTE) });
  setPcoAccount(pcoHttp, "app", "secret");
  ctl.state = { ...ctl.state, planMode: "auto", allowedServiceTypeIds: [], serviceTypeId: "101", planId: "900" };
  t.mock.method(pcoHttp as unknown as { sleep(): Promise<void> }, "sleep", async () => {});
  t.mock.method(pcoHttp as unknown as { pcoFetch(url: string): Promise<Response> }, "pcoFetch", async (url: string) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith("/service_types")) return Response.json(jsonApi(TYPES.map((id) => ({ id, type: "ServiceType", attributes: { name: `Type ${id}` } }))));
    const [, type] = /\/service_types\/(\d+)\/plans$/.exec(pathname) ?? [];
    if (type && down.includes(type)) return Response.json({ errors: [{ title: "No healthy upstream" }] }, { status: 503 });
    return Response.json(jsonApi(type ? [PLAN] : []));
  });
});

/** What a minute's retry does after a start that failed: the scan and the reconnect windows. */
async function scans(t: TestContext, minutes: number): Promise<string[]> {
  heard.lines.length = 0;
  for (let i = 0; i < minutes; i++) {
    t.mock.timers.setTime(Date.now() + MINUTE);
    pcoServicesApi.clearCache();
    await stageController.selectGlobalNextPlan().catch(() => {});
    await stageController.refreshServiceWindows();
  }
  return heard.text("log", "warn", "error").filter((l) => /^\[(pco|plans)\]|reconnect windows|scanning|candidate types/.test(l));
}

describe("an outage of every plan list", () => {
  it("is said once with why, and once when it is over", async (t) => {
    down = TYPES;
    const said = await scans(t, 10);
    assert.deepEqual(
      said.map((l) => l.replace(/https:\S+?(\/service_types\/\d+\/plans)[^\s:]*/, "$1").replace(/\(101, .*120\)/, "(ids)")),
      [
        "[stage-controller] selectGlobalNextPlan — scanning allowed service types",
        `[stage-controller] selectGlobalNextPlan — 20 candidate types: ${TYPES.join(", ")}`,
        "[pco] 503 from /service_types/101/plans: {\"errors\":[{\"title\":\"No healthy upstream\"}]}; said once until it reads again",
        "[plans] could not read the upcoming plans of 20 of 20 service types (ids): PCO API error 503: No healthy upstream",
        "[stage-controller] reconnect windows recomputed with 20 plan read(s) failing; 0 window(s) kept from the last good read, so the schedule counts as unknown until they can be read",
      ],
    );

    down = [];
    const back = (await scans(t, 5)).filter((l) => /again/.test(l));
    assert.equal(back.length, 3, back.join("\n"));
    assert.match(back[0]!, /^\[pco\] https:\S+\/service_types\/101\/plans\S* reads again after 1600 failed attempts \(/);
    assert.match(back[1]!, /^\[plans\] auto mode reads every service type's plans again after 10 failed attempts \(/);
    assert.match(back[2]!, /^\[stage-controller\] reconnect windows can be read again after 10 failed attempts \(/);
  });

  it("is not over because another service type's list reads", async (t) => {
    down = ["105"];
    const said = await scans(t, 10);
    assert.equal(said.filter((l) => l.startsWith("[pco] 503 from ")).length, 1, said.join("\n"));
    assert.deepEqual(said.filter((l) => /again after/.test(l)), []);
    assert.equal(said.filter((l) => l.includes("of 1 of 20 service types (105)")).length, 1, said.join("\n"));

    // The one that failed answers: over.
    down = [];
    assert.equal((await scans(t, 5)).filter((l) => /^\[pco\] \S+\/105\/plans\S* reads again/.test(l)).length, 1);
  });

  it("a second kind of failure is news", async (t) => {
    down = ["105"];
    await scans(t, 2);
    t.mock.method(pcoHttp as unknown as { pcoFetch(url: string): Promise<Response> }, "pcoFetch", async () => new Response("slow down", { status: 429 }));
    await assert.rejects(pcoServicesApi.listUpcomingPlans("105"));
    assert.equal(heard.text("warn").filter((l) => /^\[pco\] 429 from .*: slow down/.test(l)).length, 1);
  });
});
