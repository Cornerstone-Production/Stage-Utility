// unclaimed-screens-scan.test.tsx — the Screens page's "Not set up yet" list,
// when the scan it holds open cannot be started.
//
// The section renders nothing until a device is heard, so a scan that never
// started looked exactly like a network with nothing on it. Driven through the
// real component with a stubbed fetch. No DOM node is passed as an assert
// operand (see recent-services-reads.test.tsx for why).

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { alerts, ok, stubFetchWithLog } from "../../test-fixtures/fetch-log.js";

const teardown = installRenderDom();

const { render, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { UnclaimedScreens } = await import("./unclaimed-screens.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const NOTHING_HEARD = { scanning: false, seen: [], matches: {}, bound: [] };

test("a scan that cannot start says so, rather than reading as an empty network", async () => {
  const f = stubFetchWithLog((url) => {
    if (url.endsWith("/api/devices/scan")) throw new TypeError("fetch failed");
    return ok(NOTHING_HEARD);
  });
  try {
    render(React.createElement(UnclaimedScreens, { outputs: [], onSetUpNew: () => {} }));
    await settle();
    await settle();
    assert.match(alerts(), /Couldn't look for screens on the network/, `no error shown: "${alerts()}"`);
    assert.ok(
      f.logs.some((l) => l.tag === "screens" && l.message.includes("scan")),
      `the failure never reached /log: ${JSON.stringify(f.logs)}`,
    );
  } finally {
    f.restore();
  }
});

test("a scan that starts shows nothing while nothing has been heard", async () => {
  const f = stubFetchWithLog(() => ok(NOTHING_HEARD));
  try {
    render(React.createElement(UnclaimedScreens, { outputs: [], onSetUpNew: () => {} }));
    await settle();
    await settle();
    assert.equal(alerts(), "");
  } finally {
    f.restore();
  }
});

test("a device whose id is an Object.prototype member still lists", async () => {
  // data.matches[id] read Object's constructor for "constructor", and calling
  // .map on a function threw while rendering: the whole page went blank.
  const heard = {
    scanning: false,
    seen: [{ id: "constructor", macs: ["02:00:00:00:00:77"], hostname: "wall-pi", os: "Linux", ip: "192.0.2.60", firstSeen: 1, lastSeen: 1 }],
    matches: {},
    bound: [],
  };
  const f = stubFetchWithLog(() => ok(heard));
  try {
    const { screen } = await import("@testing-library/react");
    render(React.createElement(UnclaimedScreens, { outputs: [], onSetUpNew: () => {} }));
    await settle();
    await settle();
    assert.ok(screen.queryByText(/wall-pi/), "the device did not list");
  } finally {
    f.restore();
  }
});

test("two Screens pages hold separate scans, so one leaving does not stop the other's", async () => {
  // Every browser sent holder "screens-page", and the server keeps one scan per
  // holder name: a tab leaving deleted the scan another tab was still using.
  const scans: { holder: string; stop: boolean }[] = [];
  const f = stubFetchWithLog((url, init) => {
    if (url.endsWith("/api/devices/scan")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { holder: string; stop?: boolean };
      scans.push({ holder: body.holder, stop: body.stop === true });
    }
    return ok(NOTHING_HEARD);
  });
  try {
    const props = { outputs: [], onSetUpNew: () => {} };
    const a = render(React.createElement(UnclaimedScreens, props));
    const b = render(React.createElement(UnclaimedScreens, props));
    await settle();
    await settle();
    const started = scans.filter((s) => !s.stop).map((s) => s.holder);
    assert.equal(new Set(started).size, 2, `both pages held "${started.join('", "')}"`);
    a.unmount();
    await settle();
    const stopped = scans.filter((s) => s.stop).map((s) => s.holder);
    assert.equal(stopped.length, 1);
    assert.ok(started.includes(stopped[0]), "the page stopped a holder it never started");
    assert.notEqual(stopped[0], started.find((h) => h !== stopped[0]));
    b.unmount();
  } finally {
    f.restore();
  }
});
