// The MEDIUM cache tier tightens inside a service window.
//
// Three minutes is the right hold for plan content most of the week and too long
// for the hours either side of a service, which is exactly when someone is
// editing the plan and a stage display is showing the result. Inside a
// serviceWindow the tier drops to 45s.
//
// Two properties are load-bearing and both are tested:
//
//  1. BOTH SIDES. A test that only pinned the fast path would stay green if the
//     window check were deleted outright and every install re-pulled plan content
//     every 45 seconds, forever, against a rate-limited API.
//
//  2. READ TIME, not write time. The TTL is resolved when an entry is read, so a
//     window opening AFTER the entry was written still shortens it. Stamping an
//     absolute expiry at write time instead would leave an entry written moments
//     before the window opened holding its full three minutes inside the window —
//     the tightening would only take effect once the entry it was meant to
//     shorten had already expired on its own.
//
// These drive the real cache through the real client with a stubbed fetch and a
// stubbed clock. getLive() is deliberately UNCACHED and is not touched here.

import assert from "node:assert/strict";
import { fakeNetwork } from "./fixtures/fake-network.js";
import { setPcoAccount } from "./fixtures/pco-request.js";
import { test, describe, beforeEach, afterEach, type TestContext } from "node:test";

import { pcoServicesApi } from "./pco-services-api.js";
import { pcoHttp } from "./pco-http.js";
import { serviceWindow, DEFAULT_RECONNECT_SCHEDULE } from "./service-window.js";

setPcoAccount(pcoHttp, "app", "sec");

const SEC = 1000;
const MIN = 60 * SEC;

/** A fixed instant to hang the fake clock off. Any value; nothing depends on it. */
const T0 = Date.parse("2026-03-01T14:00:00.000Z");

const PCO = "https://api.planningcenteronline.com/services/v2";
const net = fakeNetwork({
  [`GET ${PCO}/service_types/11/plans/21/team_members?include&per_page`]: () => ({ data: [], included: [] }),
  [`GET ${PCO}/service_types?per_page`]: () => ({ data: [], included: [] }),
});

/** Put "now" inside a service window, or well outside every one. */
function inWindow(yes: boolean): void {
  serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
  serviceWindow.setWindows(
    yes
      ? [{ open: Date.now() - 30 * MIN, close: Date.now() + 4 * 60 * MIN }]
      : [{ open: Date.now() + 48 * 60 * MIN, close: Date.now() + 49 * 60 * MIN }],
  );
}

describe("MEDIUM cache TTL inside a service window", () => {
  beforeEach((t) => {
    (t as TestContext).mock.timers.enable({ apis: ["Date"], now: T0 });
    net.requests.length = 0;
    pcoServicesApi.clearCache();
  });

  afterEach(() => {
    serviceWindow.setWindows([]);
    serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
    pcoServicesApi.clearCache();
  });

  // ── Inside the window ───────────────────────────────────────────────────

  test("inside a window a MEDIUM entry is still held at 30s", async (t) => {
    inWindow(true);
    await pcoServicesApi.listTeamMembers("11", "21");
    t.mock.timers.tick(30 * SEC);
    await pcoServicesApi.listTeamMembers("11", "21");
    assert.equal(net.requests.length, 1, "30s is inside the 45s in-window TTL — should be a cache hit");
  });

  test("inside a window a MEDIUM entry expires by 60s", async (t) => {
    inWindow(true);
    await pcoServicesApi.listTeamMembers("11", "21");
    t.mock.timers.tick(60 * SEC);
    await pcoServicesApi.listTeamMembers("11", "21");
    assert.equal(
      net.requests.length,
      2,
      "a plan edit must reach the display inside a minute during a service; " +
        "60s is past the 45s in-window TTL and should have re-pulled",
    );
  });

  // ── Outside the window — the half a fast-path-only test would miss ──────

  test("outside every window the MEDIUM tier is unchanged at 3 minutes", async (t) => {
    inWindow(false);
    await pcoServicesApi.listTeamMembers("11", "21");
    t.mock.timers.tick(60 * SEC);
    await pcoServicesApi.listTeamMembers("11", "21");
    assert.equal(
      net.requests.length,
      1,
      "away from a service this must cost no more requests than before — 60s is " +
        "well inside the 3-minute MEDIUM TTL and should be a cache hit",
    );

    t.mock.timers.tick(2.5 * MIN); // 3.5 min total
    await pcoServicesApi.listTeamMembers("11", "21");
    assert.equal(net.requests.length, 2, "past 3 minutes it should re-pull, as it always did");
  });

  test("with no windows known at all the MEDIUM tier stays at 3 minutes", async (t) => {
    // No PCO schedule — no credentials, or the schedule fetch failed. The roster
    // and plan content then move at the operator's configured cadence, exactly as
    // before. Failing towards MORE requests here would hit every install that has
    // never had a window computed.
    serviceWindow.setWindows([]);
    await pcoServicesApi.listTeamMembers("11", "21");
    t.mock.timers.tick(60 * SEC);
    await pcoServicesApi.listTeamMembers("11", "21");
    assert.equal(net.requests.length, 1);
  });

  // ── Read time, not write time ───────────────────────────────────────────

  test("a window opening AFTER the write shortens an entry already cached", async (t) => {
    inWindow(false);
    await pcoServicesApi.listTeamMembers("11", "21");
    assert.equal(net.requests.length, 1);

    // 60s later a service window opens. Under a write-time TTL this entry was
    // stamped with a 3-minute expiry and would still be served; the tightening
    // would not bite until it had expired on its own.
    t.mock.timers.tick(60 * SEC);
    inWindow(true);
    await pcoServicesApi.listTeamMembers("11", "21");
    assert.equal(
      net.requests.length,
      2,
      "the MEDIUM TTL must be resolved when the entry is READ, so a window that " +
        "opens after the write still shortens what is already in the cache",
    );
  });

  test("a window closing after the write relaxes the entry back to 3 minutes", async (t) => {
    inWindow(true);
    await pcoServicesApi.listTeamMembers("11", "21");

    // The window closes 30s in. The entry is 30s old and, off-window, has a
    // 3-minute life — so it stays valid rather than being dropped at 45s.
    t.mock.timers.tick(30 * SEC);
    inWindow(false);
    t.mock.timers.tick(30 * SEC); // 60s old
    await pcoServicesApi.listTeamMembers("11", "21");
    assert.equal(net.requests.length, 1);
  });

  // ── The other tiers are untouched ───────────────────────────────────────

  test("the LONG tier keeps its 15 minutes inside a window", async (t) => {
    inWindow(true);
    await pcoServicesApi.listServiceTypes();
    t.mock.timers.tick(10 * MIN);
    await pcoServicesApi.listServiceTypes();
    assert.equal(net.requests.length, 1, "service types are static day-of; the window must not shorten them");
  });
});
