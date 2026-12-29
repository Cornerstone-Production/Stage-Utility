// The update lock, enforced by the server on every request that restarts it:
// POST /api/update/apply, /api/update/track, /api/update/restart, /api/config/import
// and /api/config/snapshots/:id/recall. While a
// service is under way each answers 409 `locked` with the reasons, unless the
// body says `override: true`; a refusal and an override are each logged.
//
// Restart was guarded only by the dialog: anything else on the network, or a
// lock that began after the page read it, restarted the server mid-service.
// Apply's own 409 had no test at all: only GET /api/update/lock was asserted.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { setPcoAccount } from "../fixtures/pco-request.js";

tempDataDir("stage-update-lock-route-", { home: true });

const { systemRoutes } = await import("./system-routes.js");
const { callRoute } = await import("./route-harness.js");
const { stageController } = await import("../stage-controller.js");
const { pcoHttp } = await import("../pco-http.js");
// As integrationManager.init() does at boot: Planning Center's credentials are loaded (none here).
pcoHttp.configure(null, null);
const { updater } = await import("../updater.js");
const { recordConsole } = await import("../fixtures/console-record.js");
const { configSnapshot } = await import("../config-snapshot.js");
const { splRecorder } = await import("../spl-recorder.js");

const ctl = stageController as unknown as { lastLive: unknown };
const u = updater as unknown as Record<string, unknown>;
const real = { restart: u.restart, applyUpdate: u.applyUpdate, switchTrack: u.switchTrack };
const snap = configSnapshot as unknown as Record<string, unknown>;
const realSnap = { apply: snap.apply, recall: snap.recall };
/** A restore that got past the lock stops here, before anything is written and before
 *  the route schedules its exit: a test that reached the real one would end the test run. */
class Reached extends Error {}
let was: { lastLive: unknown };
let account: [string | null, string | null];
/** What reached the updater, in order. */
let called: string[];

beforeEach(() => {
  was = { lastLive: ctl.lastLive };
  account = setPcoAccount(pcoHttp, null, null);
  ctl.lastLive = null;
  called = [];
  u.restart = () => { called.push("restart"); return { phase: "idle" }; };
  u.applyUpdate = async () => { called.push("apply"); return { phase: "idle" }; };
  u.switchTrack = async () => { called.push("track"); return { phase: "idle" }; };
  snap.apply = async () => { called.push("import"); throw new Reached("reached the restore"); };
  snap.recall = async () => { called.push("recall"); throw new Reached("reached the restore"); };
});
afterEach(() => {
  Object.assign(ctl, was);
  setPcoAccount(pcoHttp, ...account);
  Object.assign(u, real);
  Object.assign(snap, realSnap);
});

const post = (p: string, body: unknown) => callRoute(systemRoutes, p, { method: "POST", body, headers: { host: "127.0.0.1:8788" } });
const underWay = () => { ctl.lastLive = { mode: "item", currentItemId: "item-1" }; };

const ROUTES: [string, string, Record<string, unknown>][] = [
  ["/api/update/apply", "apply", {}],
  ["/api/update/restart", "restart", {}],
  ["/api/update/track", "track", { branch: "beta" }],
  ["/api/config/import", "import", { bundle: { kind: "stage-utility-config", files: {} } }],
  ["/api/config/snapshots/abc-123/recall", "recall", {}],
];

/** What a request the lock let through answers: the updater stubs' 200, or the restore stubs' refusal. */
const wentAhead = (action: string) => (action === "import" || action === "recall" ? 400 : 200);

describe("a request that restarts the server, while a service is under way", () => {
  for (const [route, action, body] of ROUTES) {
    it(`${route} is refused 409 with the reasons, reaches nothing, and says so on [updater]`, async (t: TestContext) => {
      const said = recordConsole(t);
      underWay();
      const r = await post(route, body);
      assert.equal(r.status, 409, `${route} went ahead during a service`);
      assert.deepEqual(r.json, { error: "locked", locked: true, reasons: ["A PCO service is live"] });
      assert.deepEqual(called, []);
      assert.equal(said.text("log", "warn").filter((l) => /^\[updater\] .* refused while a service is under way \(A PCO service is live\): the update lock holds it; answered 409 with the reasons$/.test(l)).length, 1, said.text("log", "warn").join("\n"));
    });

    it(`${route} goes ahead with override: true, and says so once on [updater]`, async (t: TestContext) => {
      const said = recordConsole(t);
      underWay();
      const r = await post(route, { ...body, override: true });
      assert.equal(r.status, wentAhead(action), r.body);
      assert.deepEqual(called, [action]);
      assert.equal(said.text("log", "warn").filter((l) => /^\[updater\] .* let through while a service is under way \(A PCO service is live\): the update lock was overridden, as asked$/.test(l)).length, 1, said.text("log", "warn").join("\n"));
    });
  }

  it("GET /api/update/lock logs nothing, held or not: the page polls it", async (t: TestContext) => {
    const said = recordConsole(t);
    assert.deepEqual((await callRoute(systemRoutes, "/api/update/lock")).json, { active: false, reasons: [] });
    underWay();
    assert.deepEqual((await callRoute(systemRoutes, "/api/update/lock")).json, { active: true, reasons: ["A PCO service is live"] });
    // Nothing at any level: "logs nothing" reads every one.
    assert.deepEqual(said.text(), []);
  });

  it("with nothing under way, each goes ahead without override and logs no override", async (t: TestContext) => {
    const said = recordConsole(t);
    for (const [route, action, body] of ROUTES) assert.equal((await post(route, body)).status, wentAhead(action), route);
    assert.deepEqual(called, ["apply", "restart", "track", "import", "recall"]);
    // Nothing is said at any level: a check that a line is absent reads every one.
    assert.equal(said.text().some((l) => /overridden|refused while/.test(l)), false);
  });
});

describe("an override with a record open", () => {
  const rec = splRecorder as unknown as { current: unknown };
  const OPEN = { endedAt: null };
  let was: unknown;
  beforeEach(() => { was = rec.current; rec.current = OPEN; });
  afterEach(() => { rec.current = was; });

  it("is one line naming the override and the recorder, not two", async (t: TestContext) => {
    const said = recordConsole(t);
    underWay();
    assert.equal((await post("/api/update/restart", { override: true })).status, 200);
    assert.deepEqual(said.text("log", "warn"), ["[updater] Restart let through while a service is under way (A PCO service is live, SPL is recording): the update lock was overridden, as asked; record open: SPL"]);
  });

  it("a bad config bundle refused after the lock is not said to have gone ahead", async (t: TestContext) => {
    const said = recordConsole(t);
    underWay();
    snap.apply = realSnap.apply;
    const r = await post("/api/config/import", { bundle: { kind: "not-a-config" }, override: true });
    assert.equal(r.status, 400, r.body);
    // Absent at any level, so every level is read; the line that was said is read at log and warn.
    assert.equal(said.text().some((l) => /went ahead|goes ahead/.test(l)), false, said.text().join("\n"));
    assert.equal(said.text("log", "warn").filter((l) => /^\[updater\] Restoring a config backup let through while a service is under way /.test(l)).length, 1, said.text("log", "warn").join("\n"));
  });
});

describe("a track switch the updater refuses", () => {
  it("answers 409 with the updater's reason intact, for Settings to show", async (t: TestContext) => {
    recordConsole(t);
    const { Refused } = await import("../refused.js");
    const why = "Cannot switch to main: no signed release on this track yet: the newest release on main is v1.0.0, older than v1.32.0-beta.1, the first with a signed manifest, which this install checks every update against. It stays on its current track until main has a signed release.";
    u.switchTrack = async () => {
      throw new Refused(why, 409);
    };
    const r = await post("/api/update/track", { branch: "main" });
    assert.equal(r.status, 409, r.body);
    assert.deepEqual(r.json, { error: why });
  });
});

describe("a config restore under the lock", () => {
  it("a bare bundle cannot override: override is read only from the {bundle} wrapper", async (t: TestContext) => {
    recordConsole(t);
    underWay();
    const r = await post("/api/config/import", { kind: "stage-utility-config", files: {}, override: true });
    assert.equal(r.status, 409, r.body);
    assert.deepEqual(called, []);
  });
});

describe("while the service state is not known", () => {
  it("a restart is refused 409 naming it, as a service under way would be, and the lock reports it", async (t: TestContext) => {
    recordConsole(t);
    const { serviceWindow } = await import("../service-window.js");
    const { STATE_UNKNOWN } = await import("../stage-controller.js");
    // Planning Center set up, and not yet read: just after a start, or while its reads fail.
    setPcoAccount(pcoHttp, "app", "secret");
    serviceWindow.markUnknown();
    t.after(() => serviceWindow.setWindows([]));
    for (const [route, , body] of ROUTES) {
      const r = await post(route, body);
      assert.equal(r.status, 409, `${route} went ahead not knowing whether a service is on`);
      assert.deepEqual(r.json, { error: "locked", locked: true, reasons: [STATE_UNKNOWN] });
    }
    assert.deepEqual(called, []);
    assert.deepEqual((await callRoute(systemRoutes, "/api/update/lock")).json, { active: true, reasons: [STATE_UNKNOWN] });
  });
});

describe("with Planning Center not set up", () => {
  it("nothing is unknown: the lock is open and a restart goes ahead, even before any window is read", async (t: TestContext) => {
    recordConsole(t);
    const { serviceWindow } = await import("../service-window.js");
    setPcoAccount(pcoHttp, null, null);
    serviceWindow.markUnknown();
    t.after(() => serviceWindow.setWindows([]));
    assert.deepEqual((await callRoute(systemRoutes, "/api/update/lock")).json, { active: false, reasons: [] });
    assert.equal((await post("/api/update/restart", {})).status, 200);
  });
});

describe("an unknown service state past the 30-minute hold", () => {
  it("lets a restart through, and says why on [updater]", async (t: TestContext) => {
    const said = recordConsole(t);
    const { serviceWindow } = await import("../service-window.js");
    const { UNKNOWN_HOLD_MS } = await import("../stage-controller.js");
    setPcoAccount(pcoHttp, "app", "secret");
    serviceWindow.markUnknown();
    t.after(() => serviceWindow.setWindows([]));
    t.mock.timers.enable({ apis: ["Date"], now: stageController.unknownHoldEndsAt() + 60_000 });
    assert.ok(UNKNOWN_HOLD_MS > 0);
    assert.equal((await post("/api/update/restart", {})).status, 200);
    assert.deepEqual(called, ["restart"]);
    assert.equal(said.text("log", "warn").filter((l) => /^\[updater\] service state unknown for 30 min .*; updates and restarts go ahead$/.test(l)).length, 1, said.text("log", "warn").join("\n"));
  });
});


// An update script asks this just before it restarts the server, however long
// after it started. A stalled script that resumed hours later restarted the
// server mid-service; held, it leaves the build installed with a restart pending.
describe("GET /api/update/may-restart, asked by an update script before its restart", () => {
  const ask = () => callRoute(systemRoutes, "/api/update/may-restart", { method: "GET", headers: { host: "127.0.0.1:8788" } });

  it("holds the restart while a service is under way, and says so on [updater]", async (t: TestContext) => {
    const said = recordConsole(t);
    underWay();
    const r = await ask();
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { mayRestart: false, reasons: ["A PCO service is live"] });
    assert.equal(
      said.text("log", "warn").filter((l) => /^\[updater\] an update script asked to restart the server while a service is under way \(A PCO service is live\); held/.test(l)).length,
      1,
      said.text("log", "warn").join("\n"),
    );
  });

  it("allows it with nothing under way, and logs nothing", async (t: TestContext) => {
    const said = recordConsole(t);
    const r = await ask();
    assert.deepEqual(r.json, { mayRestart: true, reasons: [] });
    // Absent at any level, so every level is read.
    assert.equal(said.text().some((l) => /asked to restart/.test(l)), false);
  });
});
