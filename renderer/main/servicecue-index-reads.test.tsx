// servicecue-index-reads.test.tsx — the ServiceCue launcher at /servicecue.
//
// Its one read listed Planning Center's service types beside this app's
// layouts, and printed whatever came back when that failed. Planning Center not
// connected then read as a red error ("PCO not configured — add App ID…"), and a
// failure that was real reached no log. Not connected is now a state, said
// plainly with nothing read; a real failure is an ErrorNote and a line.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { appProviders } from "../test-fixtures/app-providers.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { eventually, installRenderDom, settle, resetClientCaches } from "../test-dom.js";
import { alerts } from "../test-fixtures/alerts.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "./test-render-ctx.js";

const teardown = installRenderDom();

(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, screen, act } = await appProviders();
const { ServiceCueIndex } = await import("./servicecue-index-view.js");

after(teardown);
// The stage state is one cache for the whole page, and the stream replays its
// last frame to a late subscriber; both are reset so no case starts in the
// state the one above it left.
afterEach(resetClientCaches);

interface Setup {
  pcoConfigured?: boolean;
  failing?: "load" | "state";
  /** Read at call time, so a test can let a later read through. */
  live?: { loadFails: boolean };
}

/** What the test set: the routes below read it as they are asked. */
let setup: Setup = {};
/** A test starts with what it set and none of the earlier tests' requests. */
const stubFetch = (s: Setup = {}): void => {
  setup = s;
  net.requests.length = 0;
};
const net = fakeNetwork({
  "GET /api/state": () => {
    if (setup.failing === "state") throw new TypeError("fetch failed");
    return { ...DEFAULT_STAGE_STATE, pcoConfigured: setup.pcoConfigured ?? true };
  },
  "GET /api/service-types": () => {
    if (setup.failing === "load" || setup.live?.loadFails) throw new TypeError("fetch failed");
    if (setup.pcoConfigured === false) return reply(502, { error: "PCO not configured — add App ID and Secret in Integrations settings" });
    return [{ id: "st1", name: "Weekend" }];
  },
  "GET /api/servicecue/layouts": [],
  "GET /api/servicecue/config": { serviceTypeIds: ["st1"] },
});

/** The page's own element: a note the page says is in it, and a toast is not. */
async function mount(): Promise<HTMLElement> {
  const { container } = render(<ServiceCueIndex />);
  await settle();
  await settle();
  await settle();
  return container;
}

test("Planning Center not connected says to connect it — no alert, no log, nothing read", async () => {
  stubFetch({ pcoConfigured: false });
  const page = await mount();
  await eventually(() => assert.match(page.textContent ?? "", /Connect Planning Center to use ServiceCue/i));
  assert.equal(!!screen.queryByText(/PCO not configured/i), false, "not an error printed from the server");
  assert.equal(alerts(), "");
  assert.deepEqual(net.logs, []);
  assert.deepEqual(net.sent("GET /api/service-types"), [], "without credentials the read can only fail");
});

test("a failed read on a connected server says so, and reaches the log", async () => {
  stubFetch({ failing: "load" });
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load ServiceCue's service types and layouts/i));
  await eventually(() => assert.ok(
    net.logs.some((l) => l.tag === "servicecue" && /ServiceCue service types/.test(l.message)),
    `expected a [servicecue] line — got ${JSON.stringify(net.logs)}`,
  ));
});

test("a stage state that cannot be read does not leave the launcher spinning for ever", async () => {
  stubFetch({ failing: "state" });
  await mount();
  await eventually(() => assert.equal(!!screen.queryByText("Weekend"), true, "the service types are still read, and listed"));
});

test("a failure a later read answers is taken away", async () => {
  // The read fails; Planning Center is disconnected and connected again, which
  // is what makes the launcher read again — and this time it works.
  const live = { loadFails: true };
  stubFetch({ live });
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load ServiceCue's service types and layouts/i));
  live.loadFails = false;
  await act(async () => FakeEventSource.last?.push("stage:state-changed", { pcoConfigured: false }));
  await settle();
  await act(async () => FakeEventSource.last?.push("stage:state-changed", { pcoConfigured: true }));
  await settle();
  await settle();
  await eventually(() => assert.equal(alerts(), "", "the read that worked is the page now"));
  await eventually(() => assert.equal(!!screen.queryByText("Weekend"), true));
});

test("control: connected, the enabled service types are listed with no alert", async () => {
  stubFetch();
  await mount();
  await eventually(() => assert.equal(!!screen.queryByText("Weekend"), true));
  assert.equal(alerts(), "");
  assert.deepEqual(net.logs, []);
});
