// servicecue-plan-view-layout-url.test.tsx — which layout a rundown address opens.
//
// /servicecue/<type>/<layout> names a layout by its slug. A tablet pinned to one is
// the whole point of the address, so:
//
//   - the slug is the layout's STORED one: a layout renamed since it was created is
//     still found under the address it was pinned with
//   - an address naming no layout says so, above the All columns it falls back to,
//     rather than opening All columns as though that were asked for
//   - nothing is said before the layouts have answered (every pinned address would
//     flash it), and a failed read has its own note, not this one
//
// Driven through the real component with a stubbed fetch. NOTHING BELOW PASSES A DOM
// NODE AS AN ASSERT OPERAND — see servicecue-plan-view-reads.test.tsx.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { installRenderDom, settle, unmountAndTeardown, resetClientCaches } from "../test-dom.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "./test-render-ctx.js";

const teardown = installRenderDom();

(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, screen, cleanup, act } = await import("@testing-library/react");
const React = await import("react");
const { ServiceCuePlan } = await import("./servicecue-plan-view.js");
const { TooltipProvider } = await import("../components/ui/index.js");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");

after(() => unmountAndTeardown(cleanup, teardown));
// The stage state is one cache for the whole page, and the stream replays its
// last frame to a late subscriber; without both resets, one case's
// `pcoConfigured` is the next case's starting state.
// The page asks for the plan switcher's list through react-query, as the real
// app's provider allows. A fresh client per case so one case's cached list is not
// the next one's starting state.
let queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
afterEach(async () => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  cleanup();
  await resetClientCaches();
});

const RUNDOWN: ServiceCueRundownDTO = {
  serviceTypeId: "st1",
  planId: "p1",
  planTitle: "Sunday",
  planSeriesTitle: null,
  planDates: null,
  items: [],
  noteCategories: [],
  serviceTimes: [],
  timeZone: "UTC",
  isActivePlan: false,
  isDefaultPlan: true,
};

type Failing = "layouts" | null;

function stubFetch(t: TestContext, failing: Failing, layouts: unknown[] | (() => Promise<unknown[]>)) {
  return fakeNetwork(
    {
      "GET /api/service-types": [{ id: "st1", name: "Weekend" }],
      "GET /api/servicecue/layouts": () => {
        if (failing === "layouts") throw new TypeError("fetch failed");
        return typeof layouts === "function" ? layouts() : layouts;
      },
      "GET /api/servicecue/roles": [{ id: "r1", name: "Sound", members: ["Audio"] }],
      "GET /api/servicecue/rundown?serviceTypeId": RUNDOWN,
      "GET /api/pco/live": null,
      "GET /api/state": { ...DEFAULT_STAGE_STATE, pcoConfigured: true },
      // The plan switcher's list and the live SPL recording, which the page also reads: nothing upcoming, nothing recording.
      "GET /api/plans/upcoming?days": { plans: [], cacheAgeMs: 0 },
      "GET /api/spl/history/current": null,
    },
    t,
  );
}

async function mount(layoutParam: string): Promise<void> {
  render(
    React.createElement(
      QueryClientProvider,
      { client: queryClient },
      React.createElement(TooltipProvider, null, React.createElement(ServiceCuePlan, { serviceTypeParam: "weekend", layoutParam })),
    ),
  );
  await settle();
  await settle();
  await settle();
}


const page = () => document.body.textContent ?? "";

const PINNED = [{ id: "svl1", name: "Audio Crew", slug: "audio", order: 0, columnRoles: ["r1"] }];

test("an address finds a layout by its stored slug, whatever it is called now", async (t) => {
  stubFetch(t, null, PINNED);
  await mount("audio");
  assert.equal(document.title.endsWith("Audio Crew"), true, document.title);
  assert.doesNotMatch(page(), /not found/);
});

test("an address naming no layout says so and shows All columns under it", async (t) => {
  stubFetch(t, null, PINNED);
  await mount("audio-crew"); // the NEW name's slug: this is what a rename used to do to every pin
  assert.match(page(), /Layout "audio-crew" not found. Showing All columns./);
  assert.equal(screen.getByRole("alert").textContent, 'Layout "audio-crew" not found. Showing All columns.');
  assert.equal(document.title.endsWith("All columns"), true, document.title);
  // The fallback content stays under the notice.
  assert.match(page(), /Sunday/);
});

test("the All columns address is not a missing layout", async (t) => {
  stubFetch(t, null, PINNED);
  await mount("all-columns");
  assert.doesNotMatch(page(), /not found/);
});

test("nothing is said while the layouts have not answered yet", async (t) => {
  let answer: () => void = () => {};
  stubFetch(t, null, () => new Promise((resolve) => { answer = () => resolve(PINNED); }));
  await mount("audio");
  assert.doesNotMatch(page(), /not found/, "every pinned address flashed the notice until the layouts arrived");
  await act(async () => answer());
  await settle();
  assert.doesNotMatch(page(), /not found/);
  assert.equal(document.title.endsWith("Audio Crew"), true, document.title);
});

test("a failed layouts read is not reported as a missing layout", async (t) => {
  stubFetch(t, "layouts", PINNED);
  await mount("audio");
  assert.match(page(), /Couldn't load the layouts/);
  assert.doesNotMatch(page(), /not found/);
});
