// Which Planning Center account a read is answered for, and what every read answers
// with none configured.
//
// The account is applied the way the app applies it: stored settings and secret, then
// the integration manager's reconcile (the step behind a save and the tile's switch).
// The network is a fetch stub that answers by the Authorization header, so each account
// has its own service types, plan files, signed links and calendars, and a read handed
// the other account's answer shows up as the wrong name rather than a request count.
//
// Not driven through the Planning Center clients' own methods: what this pins is the controller's and the
// integration manager's answer, whichever way the client below them holds the account.

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { fakeNetwork, reply, type FakeRequest } from "./fixtures/fake-network.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-pco-account-", { home: true });

const { integrationManager } = await import("./integration-manager.js");
const { stageController } = await import("./stage-controller.js");
const { settingsStore } = await import("./settings-store.js");
const { secretsStore } = await import("./secrets.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { pcoCalendarService } = await import("./pco-calendar-service.js");
const { livePoller } = await import("./live-poller.js");
const { serviceWindow } = await import("./service-window.js");

const SERVICE_AT = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 2 * 60 * 60_000).toISOString();
const NOT_CONFIGURED = "Planning Center is not configured: add its App ID and secret in Integrations.";

type Ctl = { state: Record<string, unknown> };
const ctl = stageController as unknown as Ctl;
const im = integrationManager as unknown as {
  states: Map<string, unknown>;
  reconcilePco(): Promise<boolean>;
};

/** A request held until released, by a piece of its url. */
let hold: { match: string; released: Promise<void>; entered: () => void } | null = null;

/** The App ID and secret a request carried. */
function credentialsOf(headers: Headers): [string, string] {
  const auth = headers.get("Authorization") ?? "";
  const [appId, secret = ""] = Buffer.from(auth.replace(/^Basic /, ""), "base64").toString().split(":");
  return [appId, secret];
}

/** Whether service type 1 lists a plan: off unless a case turns it on, so the background
 *  reads the other cases start find nothing to read. Its id says which account listed it. */
let type1Plans: "past" | "future" | null = null;
function bodyFor(account: string, url: string): unknown {
  if (type1Plans && url.includes("/service_types/1/plans?filter=future")) {
    const ago = type1Plans === "past" ? -3 * 3_600_000 : 3_600_000;
    return { data: [{ id: account === "app-b" ? "12" : "11", type: "Plan", attributes: { title: "Sunday", sort_date: new Date(Date.now() + ago).toISOString() } }] };
  }
  if (url.includes("/service_types/2/plans?filter=past")) return { data: [{ id: "24", type: "Plan", attributes: { title: "Last week", sort_date: new Date(Date.now() - 7 * 86_400_000).toISOString() } }] };
  if (url.includes("/service_types?")) {
    // The second account has two types, so a count tells the accounts apart too.
    const names = account === "app-b" ? ["app-b first", "app-b second"] : [`${account} type`];
    return { data: names.map((name, i) => ({ id: String(i + 1), type: "ServiceType", attributes: { name } })) };
  }
  if (url.includes("/all_attachments/31/open")) {
    return { data: { id: "31", type: "Attachment", attributes: { attachment_url: `https://files.invalid/${account}` } } };
  }
  if (url.includes("/all_attachments")) {
    return { data: [{ id: "31", type: "Attachment", attributes: { filename: `${account}.pdf` } }] };
  }
  if (url.includes("/plan_times")) {
    return { data: [{ id: "9", type: "PlanTime", attributes: { name: "9am", time_type: "service", starts_at: SERVICE_AT, ends_at: null } }] };
  }
  if (url.includes("/items?")) {
    // Ten minutes of pre-service before the Service Start header: what the plan-start target counts to.
    return {
      data: [
        { id: "i1", type: "Item", attributes: { title: "Doors", item_type: "item", length: 600, sequence: 0 } },
        { id: "i2", type: "Item", attributes: { title: "Service Start", item_type: "header", length: 0, sequence: 1 } },
      ],
    };
  }
  // Service type 2's plan, read only by the rundown below: no other case lists type 2's plans as app-a.
  if (url.includes("/service_types/2/plans?filter=future")) return { data: [{ id: "22", type: "Plan", attributes: { title: "Sunday", sort_date: SERVICE_AT } }] };
  if (url.includes("/live?")) return { data: { id: "21", type: "Live", attributes: {}, relationships: {} }, included: [] };
  if (url.includes("/calendar/v2/calendars")) {
    return { data: [{ id: "1", type: "Calendar", attributes: { name: `${account} calendar` } }] };
  }
  // The organization, with no time zone set.
  if (url.endsWith("/services/v2")) return { data: { id: "1", type: "Organization", attributes: { time_zone: null } } };
  return { data: [] };
}

before(async () => {
  await settingsStore.patchIntegrationEnabled("planning-center", true);
  im.states.set("planning-center", { id: "planning-center", enabled: true, connection: "connected", message: null, config: {} });
});

/** Every request: the account it carried (its App ID), its method and url. */
const asked = (): { account: string; method: string; url: string }[] =>
  net.requests.map((req) => ({ account: credentialsOf(req.headers)[0], method: req.method, url: req.url }));

/** Answers a request by the account it carries. Each account's secret is `<App ID>-secret`; any other is refused, as Planning Center would. */
async function serve(req: FakeRequest): Promise<unknown> {
  const [account, secret] = credentialsOf(req.headers);
  if (secret !== `${account}-secret`) return reply(401, {});
  if (hold && req.url.includes(hold.match)) {
    const { released, entered } = hold;
    hold = null;
    entered();
    await released;
  }
  return bodyFor(account, req.url);
}

const API = "https://api.planningcenteronline.com";
const net = fakeNetwork({
  [`GET ${API}/services/v2/service_types?per_page`]: serve,
  [`GET ${API}/services/v2/service_types/:type/plans/:plan/live?include`]: serve,
  [`GET ${API}/services/v2/service_types/:type/plans/:plan/all_attachments?per_page`]: serve,
  [`POST ${API}/services/v2/service_types/:type/plans/:plan/all_attachments/:id/open`]: serve,
  [`GET ${API}/services/v2/service_types/:type/plans/:plan/plan_times?per_page`]: serve,
  [`GET ${API}/services/v2/service_types/:type/plans/:plan/items?include&per_page`]: serve,
  [`GET ${API}/services/v2/service_types/:type/plans?filter&order&per_page`]: serve,
  [`GET ${API}/services/v2/service_types/:type/teams?include&per_page`]: serve,
  [`GET ${API}/services/v2/service_types/:type/item_note_categories?per_page`]: serve,
  [`GET ${API}/services/v2`]: serve,
  [`GET ${API}/calendar/v2/calendars?per_page`]: serve,
  [`GET ${API}/calendar/v2/tags?include&order&per_page`]: serve,
});

beforeEach(() => {
  net.requests.length = 0;
  hold = null;
  type1Plans = null;
  pcoServicesApi.clearCache();
  pcoCalendarService.clearCache();
});

after(() => {
  livePoller.stop();
  stageController.stopAutoRefresh();
});

/** Apply `appId` as the app does: stored, then reconciled. */
async function applyAccount(appId: string): Promise<void> {
  await settingsStore.patchIntegrationConfig("planning-center", { appId });
  await secretsStore.setSecrets("planning-center", { secret: `${appId}-secret` });
  await im.reconcilePco();
  ctl.state = { ...ctl.state, serviceTypeId: "1", planId: "21", planMode: "manual" };
}

/** Switch Planning Center off, as the tile's switch does. */
async function switchOff(): Promise<void> {
  await settingsStore.patchIntegrationEnabled("planning-center", false);
  await im.reconcilePco();
  await settingsStore.patchIntegrationEnabled("planning-center", true);
  ctl.state = { ...ctl.state, serviceTypeId: "1", planId: "21", planMode: "auto" };
}

/** The thrown message, or the answer. */
async function answerOf(read: () => Promise<unknown> | unknown): Promise<unknown> {
  try {
    return await read();
  } catch (err) {
    return { threw: (err as Error).message };
  }
}

describe("with no Planning Center account", () => {
  it("each read and write answers as it always has, and nothing is asked", async (t) => {
    await switchOff();
    // The switch-off's own background work settles before the reads are counted.
    await new Promise((resolve) => setTimeout(resolve, 20));
    net.requests.length = 0;
    const said = recordConsole(t);
    const threw = { threw: NOT_CONFIGURED };
    const cases: [string, () => Promise<unknown> | unknown, unknown][] = [
      ["listServiceTypes", () => stageController.listServiceTypes(), threw],
      ["setServiceType", () => stageController.setServiceType("1"), threw],
      ["listPlans", () => stageController.listPlans("1"), threw],
      ["listTeamPositions", () => stageController.listTeamPositions("1"), threw],
      ["listAllTeamPositions", () => stageController.listAllTeamPositions(), threw],
      ["setPlan", () => stageController.setPlan("21"), threw],
      ["selectNextPlan", () => stageController.selectNextPlan(), threw],
      ["selectGlobalNextPlan", () => stageController.selectGlobalNextPlan(), threw],
      ["controlLive", () => stageController.controlLive("next"), threw],
      ["openPlanAttachment", () => stageController.openPlanAttachment("31"), threw],
      ["fetchLive", () => stageController.fetchLive(), null],
      ["liveKnown", () => stageController.liveKnown(), true],
      ["serviceTimesKnown", () => stageController.serviceTimesKnown(), true],
      ["maybeAutoAdvance", () => stageController.maybeAutoAdvance(), undefined],
      ["listPlanAttachments", () => stageController.listPlanAttachments(), []],
      ["listCurrentPlanItems", () => stageController.listCurrentPlanItems(), { planId: "21", items: [], noteCategories: [] }],
      ["listPlanChecklist", () => stageController.listPlanChecklist(), { planId: "21", rows: [], unconfigured: false }],
      ["listChecklistSources", () => stageController.listChecklistSources(), { categories: [], teams: [] }],
      ["listCalendarSources", () => stageController.listCalendarSources(), { calendars: [], tags: [] }],
      ["listServiceCueNoteCategories", () => stageController.listServiceCueNoteCategories("1"), []],
      ["seedServiceCueRoles", () => stageController.seedServiceCueRoles("1", ["Lights"]), []],
      [
        "getServiceCueRundown",
        () => stageController.getServiceCueRundown("1"),
        {
          serviceTypeId: "1", planId: null, planTitle: null, planSeriesTitle: null, planDates: null, items: [],
          noteCategories: [], serviceTimes: [], timeZone: null, isActivePlan: false, isDefaultPlan: true,
        },
      ],
      [
        "resolveSlotsPreview",
        async () => {
          const preview = await stageController.resolveSlotsPreview([], { serviceTypeId: "9", planId: "99" });
          return { roster: preview.roster, reason: preview.reason };
        },
        { roster: "unavailable", reason: "Planning Center is not configured." },
      ],
      ["getCalendarGrid has no events", async () => (await stageController.getCalendarGrid(null)).days.flatMap((d) => d.events), []],
    ];
    for (const [what, read, expected] of cases) {
      assert.deepEqual(await answerOf(read), expected, what);
    }
    assert.ok(
      said.text("log").includes("[servicecue] made no roles for service type 1: Planning Center is not connected"),
      "seeding roles with no account says so",
    );
    assert.deepEqual(asked(), [], "a read with no account asked Planning Center");
  });
});

describe("switching Planning Center accounts", () => {
  it("every read answers for the account now in use, never the last one's", async () => {
    await applyAccount("app-a");
    assert.deepEqual((await stageController.listServiceTypes()).map((t) => t.name), ["app-a type"]);
    assert.deepEqual((await stageController.listPlanAttachments()).map((a) => a.filename), ["app-a.pdf"]);
    assert.equal((await stageController.openPlanAttachment("31")).url, "https://files.invalid/app-a");
    assert.deepEqual((await stageController.listCalendarSources()).calendars.map((c) => c.name), ["app-a calendar"]);

    await applyAccount("app-b");
    assert.deepEqual(
      (await stageController.listServiceTypes()).map((t) => t.name),
      ["app-b first", "app-b second"],
      "service types were answered from the last account's cache",
    );
    assert.deepEqual(
      (await stageController.listPlanAttachments()).map((a) => a.filename),
      ["app-b.pdf"],
      "the plan's files were answered from the last account's cache",
    );
    assert.equal(
      (await stageController.openPlanAttachment("31")).url,
      "https://files.invalid/app-b",
      "the signed link was answered from the last account's cache",
    );
    assert.deepEqual(
      (await stageController.listCalendarSources()).calendars.map((c) => c.name),
      ["app-b calendar"],
      "the calendars were answered from the last account's cache",
    );
  });

  it("a read the last account started, landing after the switch, is not the new account's answer", async () => {
    await applyAccount("app-a");
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    hold = { match: "/all_attachments?", released: new Promise<void>((resolve) => (release = resolve)), entered };
    const late = stageController.listPlanAttachments();
    await started;

    await applyAccount("app-b");
    release();
    assert.deepEqual((await late).map((a) => a.filename), ["app-a.pdf"], "the read started under the last account");
    assert.deepEqual(
      (await stageController.listPlanAttachments()).map((a) => a.filename),
      ["app-b.pdf"],
      "the last account's late answer was kept for the new one",
    );
  });
});

describe("the credential check", () => {
  it("checks the stored credentials without changing the account in use", async () => {
    await applyAccount("app-a");
    assert.deepEqual((await stageController.listServiceTypes()).map((t) => t.name), ["app-a type"]);

    // Stored but not applied: the tile's Test reads what is saved.
    await settingsStore.patchIntegrationConfig("planning-center", { appId: "app-b" });
    await secretsStore.setSecrets("planning-center", { secret: "app-b-secret" });
    net.requests.length = 0;
    const result = await integrationManager.test("planning-center");
    assert.deepEqual(result, { ok: true, message: "Connected — found 2 service type(s)" });
    assert.deepEqual(asked().map((a) => a.account), ["app-b"], "the check did not ask with the stored credentials");

    net.requests.length = 0;
    assert.deepEqual(
      (await stageController.listServiceTypes()).map((t) => t.name),
      ["app-a type"],
      "the check changed the account the app reads with",
    );
    assert.deepEqual(asked(), [], "the account in use lost its cached read to the check");
  });

  it("a wrong secret for the App ID in use is refused, not answered from the account's cached read", async () => {
    await applyAccount("app-a");
    await stageController.listServiceTypes();

    // The service-types cache is keyed by App ID alone: a check through it was answered
    // "Connected" from app-a's cached types without asking, whatever the secret.
    await secretsStore.setSecrets("planning-center", { secret: "not-app-a-secret" });
    net.requests.length = 0;
    const result = await integrationManager.test("planning-center");
    assert.equal(result.ok, false, `the check answered ${JSON.stringify(result)} from the account's cache`);
    assert.deepEqual(asked().map((a) => a.account), ["app-a"], "the check did not ask Planning Center");
    assert.notEqual((im.states.get("planning-center") as { connection: string }).connection, "connected");
  });

  it("a failing check is not held where the account in use reads next", async () => {
    await applyAccount("app-a");
    // Cold: the refused check used to be held under app-a's key for the failure hold, and
    // app-a's own reads answered that refusal until it ran out. The switch-on's background
    // reads settle first, so nothing they cache answers the check.
    await new Promise((resolve) => setTimeout(resolve, 20));
    pcoServicesApi.clearCache();
    await secretsStore.setSecrets("planning-center", { secret: "not-app-a-secret" });
    assert.equal((await integrationManager.test("planning-center")).ok, false);
    assert.deepEqual(
      await answerOf(async () => (await stageController.listServiceTypes()).map((t) => t.name)),
      ["app-a type"],
      "the account in use read the check's failure",
    );
  });
});

describe("the live reading", () => {
  /** Hold the live request, run `meanwhile`, release it, and return the reading. */
  async function liveAcross(meanwhile: () => Promise<void>): Promise<unknown> {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    hold = { match: "/live?", released: new Promise<void>((resolve) => (release = resolve)), entered };
    const reading = stageController.fetchLive().catch((err: unknown) => ({ threw: (err as Error).message }));
    await started;
    await meanwhile();
    release();
    return reading;
  }
  const planReads = () => asked().filter((a) => a.url.includes("/plans/21/"));

  it("makes every request of one reading with the account it started under", async () => {
    await applyAccount("app-a");
    await liveAcross(() => applyAccount("app-b"));
    assert.ok(planReads().length >= 3, JSON.stringify(planReads()));
    assert.deepEqual(
      [...new Set(planReads().map((a) => a.account))],
      ["app-a"],
      "one live reading asked with two accounts",
    );
  });

  it("finishes a reading started before Planning Center was switched off, and says nothing about it", async (t) => {
    await applyAccount("app-a");
    const said = recordConsole(t);
    await liveAcross(() => switchOff());
    assert.deepEqual([...new Set(planReads().map((a) => a.account))], ["app-a"]);
    assert.deepEqual(said.text("warn").filter((l) => l.startsWith("[pco]")), [], "a switch-off mid-reading was logged as a failed read");
  });

  it("counts down to the plan's start, or to the service time when that is saved", async () => {
    await settingsStore.patchIntegrationConfig("planning-center", { countdownTarget: "plan-start" });
    await applyAccount("app-a");
    const toPlanStart = (await stageController.fetchLive()) as { targetAt: string };
    assert.equal(toPlanStart.targetAt, new Date(Date.parse(SERVICE_AT) - 600_000).toISOString());

    await settingsStore.patchIntegrationConfig("planning-center", { countdownTarget: "service-time" });
    await applyAccount("app-a");
    const toService = (await stageController.fetchLive()) as { targetAt: string };
    assert.equal(toService.targetAt, SERVICE_AT);
    await settingsStore.patchIntegrationConfig("planning-center", { countdownTarget: "plan-start" });
  });
});

describe("a read started before Planning Center was switched off", () => {
  /** Start `read` with its first request held, switch Planning Center off, then let it finish. */
  async function across(match: string, read: () => Promise<unknown>, t: { mock: unknown }): Promise<{ out: unknown; warned: string[] }> {
    await applyAccount("app-a");
    // The switch-on's background reads settle first, and nothing they cached answers below.
    await new Promise((resolve) => setTimeout(resolve, 100));
    pcoServicesApi.clearCache();
    net.requests.length = 0;
    const said = recordConsole(t as never);
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    hold = { match, released: new Promise<void>((resolve) => (release = resolve)), entered };
    const out = read().catch((err: unknown) => ({ threw: (err as Error).message }));
    await started;
    await switchOff();
    release();
    return { out: await out, warned: said.text("warn").filter((l) => l.startsWith("[pco]") || l.startsWith("[plans]")) };
  }

  it("finishes a ServiceCue rundown with the account it started under, and says nothing", async (t) => {
    const { out, warned } = await across("/service_types/2/plans?filter=future", () => stageController.getServiceCueRundown("2"), t);
    assert.equal((out as { planId?: string }).planId, "22", JSON.stringify(out));
    assert.deepEqual([...new Set(asked().map((a) => a.account))], ["app-a"], "the rundown asked with no account, or another one");
    assert.deepEqual(warned, [], "a rundown started before the switch-off logged its parts as failed reads");
  });

  it("finishes a ServiceCue rundown of an earlier plan with the account it started under", async (t) => {
    // A plan asked for that is not upcoming is looked up in the last 30 days, a read of its own.
    const { out, warned } = await across("/service_types/2/plans?filter=future", () => stageController.getServiceCueRundown("2", "24"), t);
    assert.equal((out as { planId?: string }).planId, "24", JSON.stringify(out));
    assert.deepEqual([...new Set(asked().map((a) => a.account))], ["app-a"], "the rundown asked with no account, or another one");
    assert.deepEqual(warned, []);
  });

  it("finishes the auto plan scan with the account it started under, and says nothing", async (t) => {
    type1Plans = "past";
    const { warned } = await across("/service_types/1/plans?filter=future", () => stageController.selectGlobalNextPlan(), t);
    assert.deepEqual([...new Set(asked().map((a) => a.account))], ["app-a"], "the scan asked with no account, or another one");
    assert.deepEqual(warned, [], "the scan started before the switch-off logged a failed read");
  });

  it("finishes every service type's team positions with the account it started under", async (t) => {
    const { out, warned } = await across("/service_types?", () => stageController.listAllTeamPositions(), t);
    assert.deepEqual((out as { failed?: string[] }).failed, [], JSON.stringify(out));
    assert.deepEqual([...new Set(asked().map((a) => a.account))], ["app-a"], "the positions asked with no account, or another one");
    assert.deepEqual(warned, [], "positions started before the switch-off logged a failed read");
  });
});

describe("reconnect windows read under an account no longer in use", () => {
  const windows = () => (serviceWindow as unknown as { windows: unknown[] }).windows;

  /** Start the windows read a switch to app-a makes, held at its first request, run
   *  `meanwhile`, then let it finish. */
  async function heldWindowsRead(t: { mock: unknown }, meanwhile: () => Promise<void>): Promise<string[]> {
    type1Plans = "future";
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    hold = { match: "/service_types?", released: new Promise<void>((resolve) => (release = resolve)), entered };
    await applyAccount("app-a");
    await started;
    await meanwhile();
    const said = recordConsole(t as never);
    release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    return said.text("log", "warn").filter((l) => l.startsWith("[stage-controller] reconnect windows"));
  }

  it("are not applied over Planning Center being switched off", async (t) => {
    const said = await heldWindowsRead(t, () => switchOff());
    assert.deepEqual(windows(), [], "a read started before the switch-off put its windows back");
    assert.equal(serviceWindow.isKnown(), true);
    assert.ok(!said.some((l) => l.includes("recomputed")), said.join(" / "));
  });

  it("are not applied over another account's, and never ask it about the last one's plans", async (t) => {
    await heldWindowsRead(t, () => applyAccount("app-b"));
    assert.deepEqual(
      asked().filter((a) => a.account === "app-b" && a.url.includes("/plans/11/")),
      [],
      "the last account's read asked the new account about its plans",
    );
    assert.ok(
      asked().some((a) => a.account === "app-a" && a.url.includes("/plans/11/plan_times")),
      "the last account's read went on with the new account",
    );
    // app-b lists two service types with a plan each, app-a one: two windows are app-b's.
    assert.equal(windows().length, 2, "the new account's windows were replaced by the last one's");
  });
});
