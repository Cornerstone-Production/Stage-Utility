// unclaimed-screens-scan.test.tsx — the Screens page's "Not set up yet" list,
// when the scan it holds open cannot be started.
//
// The section renders nothing until a device is heard, so a scan that never
// started looked exactly like a network with nothing on it. Driven through the
// real component with a stand-in for the network. No DOM node is passed as an assert
// operand (see recent-services-reads.test.tsx for why).

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { alerts } from "../../test-fixtures/alerts.js";
import { idleReads } from "../../test-fixtures/idle-reads.js";

const teardown = installRenderDom();

const { render, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { UnclaimedScreens } = await import("./unclaimed-screens.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const NOTHING_HEARD = { scanning: false, seen: [], matches: {}, bound: [], health: [], updates: [], updatesListeningFor: null };

/** What starting a scan answers; nothing here reads the answer to a stop. */
const SCANNING = { scanning: true };

/** No screen has a page open; none of that is under test here. */
const PRESENCE = idleReads("GET /api/displays/presence");

test("a scan that cannot start says so, rather than reading as an empty network", async (t) => {
  const net = fakeNetwork(
    {
      ...PRESENCE,
      "GET /api/devices": NOTHING_HEARD,
      "POST /api/devices/scan": () => {
        throw new TypeError("fetch failed");
      },
    },
    t,
  );
  render(React.createElement(UnclaimedScreens, { outputs: [], onSetUpNew: () => {} }));
  await settle();
  await settle();
  assert.match(alerts(), /Couldn't look for screens on the network/, `no error shown: "${alerts()}"`);
  assert.ok(
    net.logs.some((l) => l.tag === "screens" && l.message.includes("scan")),
    `the failure never reached /log: ${JSON.stringify(net.logs)}`,
  );
});

test("a scan that starts shows nothing while nothing has been heard", async (t) => {
  fakeNetwork({ ...PRESENCE, "GET /api/devices": NOTHING_HEARD, "POST /api/devices/scan": SCANNING }, t);
  render(React.createElement(UnclaimedScreens, { outputs: [], onSetUpNew: () => {} }));
  await settle();
  await settle();
  assert.equal(alerts(), "");
});

test("a device whose id is an Object.prototype member still lists", async (t) => {
  // data.matches[id] read Object's constructor for "constructor", and calling
  // .map on a function threw while rendering: the whole page went blank.
  const heard = {
    ...NOTHING_HEARD,
    seen: [{ id: "constructor", macs: ["02:00:00:00:00:77"], hostname: "wall-pi", os: "Linux", ip: "192.0.2.60", firstSeen: 1, lastSeen: 1 }],
  };
  fakeNetwork({ ...PRESENCE, "GET /api/devices": heard, "POST /api/devices/scan": SCANNING }, t);
  const { screen } = await import("@testing-library/react");
  render(React.createElement(UnclaimedScreens, { outputs: [], onSetUpNew: () => {} }));
  await settle();
  await settle();
  assert.ok(screen.queryByText(/wall-pi/), "the device did not list");
});

test("two Screens pages hold separate scans, so one leaving does not stop the other's", async (t) => {
  // Every browser sent holder "screens-page", and the server keeps one scan per
  // holder name: a tab leaving deleted the scan another tab was still using.
  const net = fakeNetwork({ ...PRESENCE, "GET /api/devices": NOTHING_HEARD, "POST /api/devices/scan": SCANNING }, t);
  const scans = () =>
    net.sent("POST /api/devices/scan").map((req) => {
      const body = req.body as { holder: string; stop?: boolean };
      return { holder: body.holder, stop: body.stop === true };
    });
  const props = { outputs: [], onSetUpNew: () => {} };
  const a = render(React.createElement(UnclaimedScreens, props));
  const b = render(React.createElement(UnclaimedScreens, props));
  await settle();
  await settle();
  const started = scans().filter((s) => !s.stop).map((s) => s.holder);
  assert.equal(new Set(started).size, 2, `both pages held "${started.join('", "')}"`);
  a.unmount();
  await settle();
  const stopped = scans().filter((s) => s.stop).map((s) => s.holder);
  assert.equal(stopped.length, 1);
  assert.ok(started.includes(stopped[0]), "the page stopped a holder it never started");
  assert.notEqual(stopped[0], started.find((h) => h !== stopped[0]));
  b.unmount();
});
