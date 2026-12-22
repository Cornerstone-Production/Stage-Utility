// A live reading belongs to the plan it was read for, and the public page sees it only for that plan.
//
// The live poller reads Planning Center Live for the plan the machine follows, and the controller keeps the
// last reading for the displays. The publisher sends that reading's public part to the ServiceCue Worker when the
// followed plan is one the page is offered. A reading kept across a plan switch, or a read for the old plan that
// lands after the switch, then went out under the new plan: a plan the page is never offered (a weekday funeral)
// had its live item title, id and length published under next Sunday's. This drives the REAL stage controller and
// the real publisher, wired through the app's own source (servicecue-publisher-instance.ts appSource); Planning
// Center is stubbed at the controller's service calls, and the page is the fixture receiver.

import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";

import { setPcoAccount } from "./fixtures/pco-request.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-live-follows-plan-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
const { pcoLive } = await import("./pco-live.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { broadcast } = await import("./broadcaster.js");
const { appSource } = await import("./servicecue-publisher-instance.js");
const { captureConsole } = await import("./fixtures/capture-console.js");
const { HIDDEN, LIVE, TYPES } = await import("./fixtures/publish-source.js");
const { framesOf, harness, installPublisherHooks, publishAll } = await import("./fixtures/publisher-harness.js");

installPublisherHooks();
setPcoAccount(pcoHttp, "app", "secret");

const ctl = stageController as unknown as { state: Record<string, unknown> };
const svc = pcoServicesApi as unknown as Record<string, unknown>;
const liveSvc = pcoLive as unknown as Record<string, unknown>;
const real = {
  listServiceTypes: svc.listServiceTypes,
  listUpcomingPlans: svc.listUpcomingPlans,
  listRecentPlans: svc.listRecentPlans,
  listTeamMembers: svc.listTeamMembers,
  listPersonPrepTags: svc.listPersonPrepTags,
  getLive: liveSvc.getLive,
};

/** A plan of a landing-page type that the page's switcher does not offer: 1001 and 1002 are the ones it does. */
const UNOFFERED = { typeId: "100", planId: "1099" };

const planDto = (id: string) => ({ id, title: `Plan ${id}`, seriesTitle: null, sortDate: "2099-11-01T15:00:00Z", dates: "November 1, 2099" });

/** What Planning Center Live says for each plan; a function throws or holds the read open. */
let liveByPlan: Map<string, () => Promise<unknown>>;

/** The reading of a plan the page must never see: every field the page reads carries a canary. */
const SECRET = { ...LIVE, currentItemId: "canary-secret-item", label: "Canary secret: family viewing", lengthSec: 4321 };
const OFFERED = { ...LIVE, currentItemId: "item-1001", label: "Welcome to 1001" };

beforeEach(() => {
  liveByPlan = new Map();
  svc.listServiceTypes = async () => TYPES;
  svc.listUpcomingPlans = async () => [planDto("1001"), planDto("1002"), planDto("2001"), planDto(HIDDEN.planId), planDto(UNOFFERED.planId)];
  svc.listRecentPlans = async () => [];
  svc.listTeamMembers = async () => [];
  svc.listPersonPrepTags = async () => [];
  liveSvc.getLive = async (typeId: string, planId: string) => {
    const answer = liveByPlan.get(`${typeId}:${planId}`);
    if (!answer) throw new Error(`no live stub for ${typeId}:${planId}`);
    return answer();
  };
});
after(() => Object.assign(svc, real) && Object.assign(liveSvc, { getLive: real.getLive }));

/** Follow a plan by hand, in manual mode, as the operator's picker does. */
async function follow(typeId: string, planId: string): Promise<void> {
  // pcoConfigured is what tells the publisher to read the plans on offer at all.
  ctl.state = { ...ctl.state, planMode: "manual", pcoConfigured: true };
  if (ctl.state.serviceTypeId !== typeId) await stageController.setServiceType(typeId);
  await stageController.setPlan(planId);
}

/** The publisher on the app's own state and live accessors, listening to the real broadcaster. */
async function publisherOnTheApp() {
  const h = await harness({}, { real: true });
  h.source.state = appSource.state;
  h.source.live = appSource.live;
  return h;
}

const liveLabels = (h: Awaited<ReturnType<typeof harness>>) =>
  framesOf(h, "pco:live").map((f) => (f.data as { label?: string } | null)?.label ?? null);
// Matched as fields, not bare numbers: a heartbeat's epoch milliseconds can hold any four digits.
const leaked = (h: Awaited<ReturnType<typeof harness>>) =>
  h.page.requests.filter((r) => /canary-secret|Canary secret|"lengthSec":4321/.test(`${r.path}${r.body}`)).map((r) => `${r.method} ${r.path} ${r.body}`);

/** Read Live for the followed plan the way the poller does, and let the publisher hear what it broadcasts. */
async function poll(): Promise<void> {
  const live = await stageController.fetchLive().catch(() => null);
  if (live) broadcast("pco:live", live);
}

describe("the live position on the public page, through the real controller", () => {
  for (const [what, from] of [
    ["a plan of a type that is not on the landing page (applyServiceType, then applyPlan)", HIDDEN],
    ["a plan of a landing-page type that the switcher does not offer (applyPlan)", UNOFFERED],
  ] as const) {
    it(`never carries the reading of ${what} over to the offered plan, while the new plan's live read fails`, async (t) => {
      captureConsole(t, "log", "warn", "error");
      liveByPlan.set(`${from.typeId}:${from.planId}`, async () => SECRET);
      liveByPlan.set("100:1001", async () => {
        throw new Error("Planning Center returned 503");
      });
      await follow(from.typeId, from.planId);
      await stageController.fetchLive();
      const h = await publisherOnTheApp();
      await publishAll(h);
      assert.deepEqual(liveLabels(h), [null], "the unoffered plan's reading went out before the switch");

      await follow("100", "1001");
      await h.pub.flush();
      await poll();
      await h.pub.flush();
      assert.deepEqual(leaked(h), [], "the left plan's live reading reached the public page under the offered plan");

      // The pipeline is live, not merely silent: once the offered plan's own read answers, its position goes out.
      liveByPlan.set("100:1001", async () => OFFERED);
      await poll();
      await h.pub.flush();
      assert.equal(liveLabels(h).at(-1), "Welcome to 1001");
      assert.deepEqual(leaked(h), []);
    });
  }

  it("drops a read for the old plan that lands after the switch, rather than keeping or publishing it", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    let land!: (v: unknown) => void;
    liveByPlan.set(`${UNOFFERED.typeId}:${UNOFFERED.planId}`, () => new Promise((resolve) => (land = resolve)));
    liveByPlan.set("100:1001", async () => {
      throw new Error("Planning Center returned 503");
    });
    await follow(UNOFFERED.typeId, UNOFFERED.planId);
    const h = await publisherOnTheApp();
    await publishAll(h);

    const inFlight = stageController.fetchLive();
    await follow("100", "1001");
    land(SECRET);
    const answered = await inFlight.catch(() => null);
    assert.notDeepEqual(answered, SECRET, "fetchLive answered with the left plan's reading as the followed plan's");
    broadcast("pco:live", answered);
    await h.pub.flush();
    assert.deepEqual(leaked(h), [], "a late read for the left plan reached the public page");
    assert.equal(appSource.live(), null, "a late read for the left plan was kept as the followed plan's");
    assert.ok(lines.some((l) => l.includes("[pco]") && l.includes("dropped a live reading")), JSON.stringify(lines));
  });

  it("reads the newly followed plan in place of the late read it dropped, so the poller is not left a tick behind", async (t) => {
    captureConsole(t, "log", "warn", "error");
    let land!: (v: unknown) => void;
    liveByPlan.set(`${UNOFFERED.typeId}:${UNOFFERED.planId}`, () => new Promise((resolve) => (land = resolve)));
    liveByPlan.set("100:1001", async () => OFFERED);
    await follow(UNOFFERED.typeId, UNOFFERED.planId);

    const inFlight = stageController.fetchLive();
    await follow("100", "1001");
    land(SECRET);
    assert.deepEqual(await inFlight, OFFERED, "the dropped read was not followed by a read of the plan followed now");
    assert.deepEqual(appSource.live(), { serviceTypeId: "100", planId: "1001", live: OFFERED });
  });
});

describe("the reading the controller keeps", () => {
  /** Follow a plan and hold its reading. */
  async function holding(typeId: string, planId: string): Promise<void> {
    liveByPlan.set(`${typeId}:${planId}`, async () => ({ ...OFFERED, label: `Welcome to ${planId}` }));
    await follow(typeId, planId);
    await stageController.fetchLive();
    assert.equal(stageController.getLastLive()?.label, `Welcome to ${planId}`);
  }

  it("is kept when the plan already followed is applied again (auto mode re-choosing it, mid-service included)", async (t) => {
    captureConsole(t, "log", "warn", "error");
    await holding("100", "1001");
    await stageController.setPlan("1001");
    assert.equal(stageController.getLastLive()?.label, "Welcome to 1001", "re-applying the followed plan dropped its reading");
    assert.equal(appSource.live()?.planId, "1001");
  });

  it("is let go when the plan moves (applyPlan)", async (t) => {
    captureConsole(t, "log", "warn", "error");
    await holding("100", "1001");
    await stageController.setPlan("1002");
    assert.equal(stageController.getLastLive(), null, "applyPlan kept the reading of the plan it left");
    assert.equal(appSource.live(), null);
  });

  it("is let go when the service type moves (applyServiceType)", async (t) => {
    captureConsole(t, "log", "warn", "error");
    await holding("100", "1001");
    await stageController.setServiceType("200");
    assert.equal(stageController.getLastLive(), null, "applyServiceType kept the reading of the plan it left");
    assert.equal(appSource.live(), null);
  });

  it("is let go when no plan is left to follow (clearPlan)", async (t) => {
    captureConsole(t, "log", "warn", "error");
    await holding("200", "2001");
    svc.listUpcomingPlans = async () => [];
    await stageController.selectNextPlan();
    assert.equal(ctl.state.planId, null);
    assert.equal(stageController.getLastLive(), null, "clearPlan kept the reading of the plan it left");
    assert.equal(appSource.live(), null);
  });
});
