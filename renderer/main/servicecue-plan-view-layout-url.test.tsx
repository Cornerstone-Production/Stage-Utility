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
// Driven through the real component with a stubbed fetch.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { appProviders } from "../test-fixtures/app-providers.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { installRenderDom, settle, resetClientCaches } from "../test-dom.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "./test-render-ctx.js";

const teardown = installRenderDom();

(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, screen, act } = await appProviders();
const { ServiceCuePlan } = await import("./servicecue-plan-view.js");

after(teardown);
// The stage state is one cache for the whole page, and the stream replays its
// last frame to a late subscriber; without both resets, one case's
// `pcoConfigured` is the next case's starting state.
afterEach(resetClientCaches);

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

/** The page's own element: a note the page says is in it, and a toast is not. */
async function mount(layoutParam: string): Promise<HTMLElement> {
  const { container } = render(<ServiceCuePlan serviceTypeParam="weekend" layoutParam={layoutParam} />);
  await settle();
  await settle();
  await settle();
  return container;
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
  const own = await mount("audio-crew"); // the NEW name's slug: this is what a rename used to do to every pin
  assert.match(own.textContent ?? "", /Layout "audio-crew" not found. Showing All columns./);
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
  const own = await mount("audio");
  assert.match(own.textContent ?? "", /Couldn't load the layouts/);
  assert.doesNotMatch(page(), /not found/);
});
