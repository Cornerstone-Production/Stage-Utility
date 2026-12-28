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
const { addBroadcastListener, broadcast } = await import("./broadcaster.js");
const { appSource } = await import("./servicecue-publisher-instance.js");
const { captureConsole } = await import("./fixtures/capture-console.js");
const { HIDDEN, LIVE, TYPES } = await import("./fixtures/publish-source.js");
const { framesOf, harness, installPublisherHooks, publishAll } = await import("./fixtures/publisher-harness.js");
const { livePoller } = await import("./live-poller.js");
const { splRecorder } = await import("./spl-recorder.js");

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
after(() => {
  Object.assign(svc, real);
  Object.assign(liveSvc, { getLive: real.getLive });
  // Cancels its save, a minute away, which would keep this process up until then.
  const open = splRecorder.getCurrent();
  if (open) splRecorder.forget(open.serviceKey);
});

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

describe("a switch between the live read and the recorders", () => {
  /** The poller starts the recorders and does not wait for them: wait until the SPL recorder has filed the tick. */
  async function recorded(): Promise<void> {
    const spl = splRecorder as unknown as { busy: boolean };
    await new Promise((r) => setImmediate(r));
    for (let i = 0; spl.busy && i < 200; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(spl.busy, false, "the SPL recorder never finished the tick");
  }

  it("never files the left plan's live item under the plan followed now, so spl:history never carries it", async (t) => {
    captureConsole(t, "log", "warn", "error");
    // Running now: the recorders file only a service near the clock.
    const now = Date.now();
    const running = { liveStartAt: new Date(now - 60_000).toISOString(), serverNow: new Date(now).toISOString(), serviceTimeStartsAt: new Date(now - 300_000).toISOString() };
    liveByPlan.set(`${UNOFFERED.typeId}:${UNOFFERED.planId}`, async () => ({ ...SECRET, ...running }));
    liveByPlan.set("100:1001", async () => ({ ...OFFERED, ...running }));
    await follow(UNOFFERED.typeId, UNOFFERED.planId);
    const h = await publisherOnTheApp();
    h.source.spl = appSource.spl;
    await publishAll(h);

    // The read of the unoffered plan passes the controller's own plan check; the operator's switch lands after it,
    // before the poller hands the reading to the recorders. A few microtask hops in production; held open here.
    const read = stageController.fetchLiveReading.bind(stageController);
    t.mock.method(stageController, "fetchLiveReading", async () => {
      const reading = await read();
      await follow("100", "1001");
      return reading;
    });
    const poller = livePoller as unknown as { tick(): Promise<unknown> };
    await poller.tick();
    await recorded();
    await h.pub.flush();
    const splFrames = () => framesOf(h, "spl:history").map((f) => JSON.stringify(f.data));
    assert.deepEqual(splFrames().filter((f) => f.includes("canary-secret")), [], "the left plan's live item went out on spl:history under the offered plan");
    assert.deepEqual(leaked(h), [], "the left plan's live reading reached the public page");

    // Not silence: the offered plan's own reading is recorded and published.
    t.mock.restoreAll();
    await poller.tick();
    await recorded();
    await h.pub.flush();
    assert.ok(splFrames().some((f) => f.includes("item-1001")), JSON.stringify(splFrames()));
    assert.deepEqual(splRecorder.getCurrent()?.items.map((i) => i.itemId), ["item-1001"]);
  });

  /** What the poller broadcast on pco:live, for the displays and automation. */
  const shown: unknown[] = [];
  addBroadcastListener((channel, payload) => {
    if (channel === "pco:live") shown.push(payload);
  });

  it("neither shows the left plan's reading as the followed plan's nor makes the rollover decision on it", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    // Between items on the plan left: its own cadence would be the idle one, and the plan followed now may be live.
    liveByPlan.set(`${UNOFFERED.typeId}:${UNOFFERED.planId}`, async () => ({ ...SECRET, mode: "preservice", currentItemId: null }));
    liveByPlan.set("100:1001", async () => OFFERED);
    await follow(UNOFFERED.typeId, UNOFFERED.planId);
    const advance = t.mock.method(stageController, "maybeAutoAdvance", async () => {});
    const read = stageController.fetchLiveReading.bind(stageController);
    const switching = t.mock.method(stageController, "fetchLiveReading", async () => {
      const reading = await read();
      await follow("100", "1001");
      return reading;
    });
    shown.length = 0;
    const poller = livePoller as unknown as { tick(): Promise<unknown> };
    const outcome = await poller.tick();
    assert.deepEqual(shown, [], "the left plan's reading was broadcast as the followed plan's");
    assert.equal(advance.mock.callCount(), 0, "auto rollover was decided on the left plan's reading");
    assert.equal(outcome, "item", "the followed plan's next read waits on the left plan's cadence");
    assert.ok(lines.some((l) => l.includes("[live-poller]") && l.includes("landed after the followed plan changed")), JSON.stringify(lines));

    switching.mock.restore();
    await poller.tick();
    assert.equal((shown.at(-1) as { label?: string } | undefined)?.label, "Welcome to 1001");
    assert.equal(advance.mock.callCount(), 1);
  });

  it("makes no rollover decision on a tick whose read and re-read were both dropped: unknown, not \"nothing live\"", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    const held = new Map<string, (v: unknown) => void>();
    const hold = (key: string) => liveByPlan.set(key, () => new Promise((resolve) => held.set(key, resolve)));
    hold(`${UNOFFERED.typeId}:${UNOFFERED.planId}`);
    hold("100:1001");
    await follow(UNOFFERED.typeId, UNOFFERED.planId);
    const advance = t.mock.method(stageController, "maybeAutoAdvance", async () => {});
    shown.length = 0;

    const poller = livePoller as unknown as { tick(): Promise<unknown> };
    const ticking = poller.tick();
    await follow("100", "1001");
    held.get(`${UNOFFERED.typeId}:${UNOFFERED.planId}`)!(SECRET);
    // The re-read of 1001 is out; the operator moves again before it answers.
    for (let i = 0; !held.has("100:1001") && i < 100; i++) await new Promise((r) => setImmediate(r));
    await follow("100", "1002");
    held.get("100:1001")!(OFFERED);
    const outcome = await ticking;

    assert.equal(advance.mock.callCount(), 0, "auto rollover was decided with no reading of the followed plan");
    assert.equal(outcome, "item", "a tick with no reading of the followed plan slowed the poller");
    assert.deepEqual(shown, []);
    const dropped = lines.filter((l) => l.includes("[pco] dropped a live reading"));
    assert.deepEqual(
      dropped.map((l) => l.replace(/^.*?\[pco\]/, "[pco]")),
      [
        `[pco] dropped a live reading for plan ${UNOFFERED.planId}: the followed plan changed while it was read; reading the followed plan now`,
        "[pco] dropped a live reading for plan 1001: the followed plan changed while it was read; the live state is unknown until the next read",
      ],
    );
  });
});
