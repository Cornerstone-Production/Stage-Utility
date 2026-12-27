// The operator app refetches what depends on Planning Center when PCO
// CONNECTS — not on every integrations:state-changed message while it is
// connected.
//
// The channel carries every integration's state and fires on a change to any
// of them: about every twenty seconds on prod on a Sunday (27 Sep 2026). The
// handler checked "is PCO connected?" rather than "did it just connect?", so
// each message re-downloaded the stage state (60 KB), the service types and the
// plans, in every open tab, for as long as the tab stayed open.
//
// Driven through the real hook and the real onNotification, with pushes on a
// fake EventSource; what is counted is invalidateQueries on the two query keys,
// and a read of the stage state, which its store (main/use-stage-state.ts) makes.

import { strict as assert } from "node:assert";
import { after, beforeEach, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { recordConsole } from "@main/services/fixtures/console-record";
import { DEFAULT_STAGE_STATE } from "../main/test-render-ctx.js";
import { installRenderDom, settle } from "../test-dom.js";
import { appProviders } from "../test-fixtures/app-providers.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const said = recordConsole();
const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
const net = fakeNetwork({ "GET /api/state": DEFAULT_STAGE_STATE });

const { client, render, act } = await appProviders();
const { useStageLiveWiring } = await import("./live-wiring.js");
const { QUERY_KEYS } = await import("./queries.js");
const { __resetReplayCacheForTests } = await import("../lib/api.js");
const { __resetForTests: resetStageState } = await import("../main/use-stage-state.js");

after(teardown);
beforeEach(() => {
  resetStageState();
  __resetReplayCacheForTests();
});

const states = (pco: "connected" | "disconnected", otherMessage = "ok") => [
  { id: "planning-center", enabled: true, connection: pco, message: null, config: {} },
  // Some other integration whose change is what fired the message.
  { id: "companion", enabled: true, connection: "error", message: otherMessage, config: {} },
];

/** Mount the wiring, counting the client's invalidations. */
function mount(serviceTypesLoaded: boolean) {
  const qc = client();
  if (serviceTypesLoaded) qc.setQueryData(QUERY_KEYS.serviceTypes, [{ id: "41227", name: "Weekend" }]);
  net.requests.length = 0;
  const invalidated: string[] = [];
  const real = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = ((filters?: { queryKey?: readonly unknown[] }) => {
    invalidated.push(String(filters?.queryKey?.[0]));
    return real(filters);
  }) as typeof qc.invalidateQueries;
  function Wired() {
    useStageLiveWiring();
    return null;
  }
  render(<Wired />);
  /** What was refetched: each invalidated key, and each read of the stage state by the key it is kept under. */
  const refetched = () => [...invalidated, ...net.sent("GET /api/state").map(() => "stage:getState")];
  return { refetched };
}

const push = (payload: unknown) => act(async () => FakeEventSource.last?.push("integrations:state-changed", payload));

test("messages while PCO stays connected refetch nothing", async () => {
  const { refetched } = mount(true);
  await settle();
  for (let i = 0; i < 5; i++) await push(states("connected", `change ${i}`));
  assert.deepEqual(refetched(), []);
});

test("PCO connecting refetches the stage state, the service types and the plans once", async () => {
  const { refetched } = mount(true);
  await settle();
  await push(states("disconnected"));
  await push(states("connected"));
  await push(states("connected", "later change"));
  assert.deepEqual(refetched().sort(), ["stage:getState", "stage:listPlans", "stage:listServiceTypes"].sort());
});

test("a page that opened while PCO was down refetches on the first message saying it is up", async () => {
  // The first message a page hears cannot say whether PCO JUST connected; a
  // page holding no service types opened without it.
  const { refetched } = mount(false);
  await settle();
  await push(states("connected"));
  assert.equal(refetched().length, 3);
});

test("a malformed frame on either channel is skipped: nothing thrown, nothing cached", async () => {
  // fanOut (lib/api.ts) already contains a handler's throw, so what a bad frame
  // costs is the console line and, for update:status, a null in the cache.
  const { refetched } = mount(true);
  await settle();
  said.lines.length = 0;
  await act(async () => FakeEventSource.last?.push("update:status", null));
  for (const bad of [null, {}, [null], "connected"]) await push(bad);
  assert.equal(client().getQueryData(QUERY_KEYS.updateStatus), undefined, "a null status was cached");
  assert.deepEqual(said.text(), []);
  // And the channel still works after them.
  await push(states("disconnected"));
  await push(states("connected"));
  assert.equal(refetched().length, 3);
});
