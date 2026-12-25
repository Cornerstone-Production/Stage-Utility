// The sidebar's count of devices not set up, through the real Rail and the real
// data path: GET /api/devices on arrival, then a refetch on every `kiosk:devices`
// frame the server pushes. Nothing here polls, which is what the last test pins.
//
// Every id and name below is INVENTED. This is a public repository.
//
// NOT covered here, driven in a browser instead: where the badge sits in an
// expanded and a collapsed rail, and its colour.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { eventually, installDom, settle, resetClientCaches } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installDom(undefined, { intersectionObserver: true, matchMedia: true });
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { appProviders } = await import("../test-fixtures/app-providers.js");
const { render, act } = await appProviders();
const React = (await import("react")).default;
const { createRootRoute, createRouter, createMemoryHistory, RouterProvider } = await import("@tanstack/react-router");
const { Rail } = await import("./rail.js");
const { __resetDevicesForTests } = await import("./screens/use-devices.js");
const { DISMISSED_KEY, __resetDismissedForTests } = await import("./screens/dismissed-found.js");

type SeenDevice = import("@main/types/kiosk").SeenDevice;

const device = (id: string, over: Partial<SeenDevice> = {}): SeenDevice => ({
  id, macs: [], hostname: id, os: "Linux", ip: "192.0.2.10", firstSeen: 1, lastSeen: 2, ...over,
});

const APP = "Rail count test app";
let seen: SeenDevice[];
/** What the devices read answers: the listing, or whatever a test says the server sent instead. */
let devices: () => unknown;

const net = fakeNetwork({
  "GET /api/state": () => ({ views: [], outputs: [], appName: APP }),
  "GET /api/devices": () => devices(),
  // What the rail reads beside these; none of it is under test, so each is idle.
  "GET /api/update/status": {
    isGitRepo: false, branch: null, tracks: [], version: "0.0.0", currentSha: null, currentDate: null, behind: 0,
    latestSha: null, latestDate: null, changelog: [], lastCheckedAt: null, phase: "idle", step: null, restartPending: false, lastResult: null,
  },
  "GET /api/security/host-names": { enforce: false, automatic: [], accepted: [], waiting: [], dismissed: [] },
});

beforeEach(() => {
  seen = [];
  devices = () => ({ scanning: false, seen, matches: {}, bound: [], health: [] });
  net.requests.length = 0;
  localStorage.clear();
  __resetDismissedForTests();
});
afterEach(async () => {
  await resetClientCaches();
  __resetDevicesForTests();
});
after(teardown);

async function renderRail(url = "/"): Promise<HTMLElement> {
  const rootRoute = createRootRoute({
    component: () => React.createElement(Rail, { onToggleCollapsed() {}, dragging: false, onStartResize() {}, onResetWidth() {} }),
  });
  const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: [url] }) });
  const { container } = render(React.createElement(RouterProvider, { router }));
  await eventually(() => assert.ok((container.textContent ?? "").includes(APP), "the rail never read the state"));
  return container;
}

const devicesReads = () => net.sent("GET /api/devices").length;

/** The Screens row's own button: not Video feeds, not a console called Screens. */
const screensRow = (c: HTMLElement): HTMLButtonElement => {
  const row = [...c.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").startsWith("Screens"));
  assert.ok(row, "the Screens row is not in the rail");
  return row;
};
const countOn = (c: HTMLElement): string | null => {
  const row = screensRow(c);
  const badge = row.querySelector(".tabular-nums");
  return badge ? badge.textContent : null;
};

describe("the Screens row's count", () => {
  test("is absent when nothing is waiting", async () => {
    const c = await renderRail();
    assert.equal(screensRow(c).getAttribute("aria-label"), null, "a row with no badge carries a label of its own");
    assert.equal(countOn(c), null);
  });

  test("counts what the server has heard, on a page that is not Screens, and says so to a screen reader", async () => {
    seen = [device("pi-1"), device("pi-2")];
    const c = await renderRail("/");
    await eventually(() => assert.equal(countOn(c), "2", "the count never appeared"));
    assert.equal(screensRow(c).getAttribute("aria-label"), "Screens, 2 not set up");
  });

  test("an answer with no lists in it reads as nothing heard, and the navigation still draws", async () => {
    // The count is read on every page, so one odd answer (a server mid-update, a
    // proxy's error body) must not throw inside the rail and take the app with it.
    devices = () => ({});
    const c = await renderRail();
    await act(async () => {
      await settle();
    });
    assert.equal(countOn(c), null);
  });

  test("does not count a device that is set up on another server", async () => {
    seen = [device("pi-1"), device("pi-2", { boundTo: "srv-other", unreachable: true })];
    const c = await renderRail();
    await eventually(() => assert.equal(countOn(c), "1"));
  });

  test("does not drop a device the banner has dismissed: the count is how many are not set up", async () => {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify(["pi-1"]));
    seen = [device("pi-1")];
    const c = await renderRail();
    await eventually(() => assert.equal(countOn(c), "1"));
  });

  test("follows the server's pushes: a device appearing, and the last one going", async () => {
    const c = await renderRail();
    assert.equal(countOn(c), null);
    const es = FakeEventSource.last;
    assert.ok(es, "the rail never opened the event stream");

    seen = [device("pi-1")];
    await act(async () => {
      es.push("kiosk:devices", { scanning: false, seen, health: [] });
      await settle();
    });
    await eventually(() => assert.equal(countOn(c), "1", "a device heard after the page loaded never reached the count"));

    seen = [];
    await act(async () => {
      es.push("kiosk:devices", { scanning: false, seen, health: [] });
      await settle();
    });
    await eventually(() => assert.equal(countOn(c), null, "the count outlived the device"));
  });

  test("reads the listing once on arrival and again only when told, never on a timer", async () => {
    const c = await renderRail();
    await eventually(() => assert.ok(devicesReads() >= 1, "the listing was never read"));
    const afterArrival = devicesReads();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    assert.equal(devicesReads(), afterArrival, "the listing was read again with nothing pushed");
    const es = FakeEventSource.last!;
    await act(async () => {
      es.push("kiosk:devices", { scanning: false, seen, health: [] });
      await settle();
    });
    await eventually(() => assert.equal(devicesReads(), afterArrival + 1, "a push did not cause exactly one read"));
    assert.ok(c.isConnected);
  });
});
