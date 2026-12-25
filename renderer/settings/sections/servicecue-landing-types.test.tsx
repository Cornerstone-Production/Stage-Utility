// servicecue-landing-types.test.tsx — the landing page's service-type ticks against a
// server that takes its time, and can refuse.
//
// A tick used to draw first and save after, with no way back: a refused save left the box
// ticked, so the page offered a type the public page did not; two quick ticks went out
// together and whichever answered last won; and every tick rebuilt the list from the types
// Planning Center lists today, dropping saved ids it no longer lists.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND (see servicecue-section-reads.test.tsx).

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { eventually, installRenderDom, settle, unmountAndTeardown, mountInAct, resetClientCaches } from "../../test-dom.js";
import { alerts } from "../../test-fixtures/fetch-log.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";
import type { PublishSettingsDTO } from "@main/types/servicecue-publish-status";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
// The Landing page row opens on this address, so the ticks are on the page.
window.location.hash = "#landing";

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const React = await import("react");
const { ServiceCueSection } = await import("./servicecue-section.js");
const { TooltipProvider } = await import("../../components/ui/index.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(async () => {
  cleanup();
  await resetClientCaches();
});

const TYPES = [
  { id: "11", name: "Weekend" },
  { id: "22", name: "Youth" },
  { id: "33", name: "Kids" },
];

const NO_PLAN: ServiceCueRundownDTO = {
  serviceTypeId: "",
  planId: null,
  planTitle: null,
  planSeriesTitle: null,
  planDates: null,
  items: [],
  noteCategories: [],
  serviceTimes: [],
  timeZone: null,
  isActivePlan: false,
  isDefaultPlan: true,
};

/** The public link card's read, for a server with publishing off. */
const PUBLISH: PublishSettingsDTO = {
  enabled: false,
  url: "",
  token: "",
  status: { enabled: false, state: "off", lastSentAt: null, lastError: null, sourceProblem: null, counts: { types: 0, plans: 0, layouts: 0 }, now: 1_800_000_000_000 },
  deploy: { state: "off", accountId: "", token: "", bundle: null, noBundle: null, runningVersion: "9.9.9", page: null, files: null, waitingFor: null, waitingUntil: null, liveReasons: null, error: null, now: 1_800_000_000_000 },
  generating: null,
};

/** A config server. Each save is held until released, then applied to what it holds. */
function fakeServer(t: TestContext, initial: string[], opts: { refuse?: boolean } = {}) {
  let stored = initial;
  const held: (() => void)[] = [];
  fakeNetwork(
    {
      "POST /api/servicecue/config": async (req) => {
        const body = req.body as { serviceTypeIds: string[] };
        await new Promise<void>((r) => held.push(r));
        if (opts.refuse) return reply(500, { error: "disk full" });
        stored = body.serviceTypeIds;
        return { serviceTypeIds: stored };
      },
      "GET /api/servicecue/config": () => ({ serviceTypeIds: stored }),
      "GET /api/state": { ...DEFAULT_STAGE_STATE, pcoConfigured: true, views: [] },
      "GET /api/service-types": TYPES,
      "GET /api/servicecue/layouts": [],
      "GET /api/servicecue/publish": PUBLISH,
      "GET /api/servicecue/roles": [],
      "GET /api/servicecue/note-categories?serviceTypeId": [],
      // A type with no upcoming plan.
      "GET /api/servicecue/rundown?serviceTypeId": (req) => ({ ...NO_PLAN, serviceTypeId: req.query.get("serviceTypeId") ?? "" }),
    },
    t,
  );
  return {
    stored: () => stored,
    /** Answer saves, newest first, until none is waiting: the order a slow first save loses. */
    drain: async () => {
      for (let quiet = 0; quiet < 4; quiet++) {
        await settle();
        const r = held.pop();
        if (!r) continue;
        quiet = -1;
        await act(async () => r());
      }
    },
  };
}

async function mount(): Promise<void> {
  await mountInAct(
    render,
    React.createElement(
      QueryClientProvider,
      { client: new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }) },
      React.createElement(TooltipProvider, null, React.createElement(ServiceCueSection)),
    ),
  );
  for (let i = 0; i < 4; i++) await settle();
}

const box = (name: string) => screen.getByRole("checkbox", { name }) as HTMLElement;
const ticked = (name: string) => box(name).getAttribute("aria-checked") === "true";

test("a refused tick is rolled back and says so", async (t) => {
  const server = fakeServer(t, ["11"], { refuse: true });
  await mount();
  await eventually(() => assert.equal(ticked("Weekend"), true));
  fireEvent.click(box("Youth"));
  await settle();
  assert.equal(ticked("Youth"), true, "a tick draws at once");
  await server.drain();
  await eventually(() => assert.equal(ticked("Youth"), false, "the box stayed ticked after the server refused"));
  assert.equal(ticked("Weekend"), true);
  assert.match(alerts(), /Couldn't save which service types the landing page shows/);
});

test("two quick ticks both land, whichever save answers first", async (t) => {
  const server = fakeServer(t, ["11"]);
  await mount();
  await eventually(() => assert.equal(ticked("Weekend"), true));
  fireEvent.click(box("Youth"));
  fireEvent.click(box("Kids"));
  await settle();
  await server.drain();
  await eventually(() => assert.deepEqual(server.stored(), ["11", "22", "33"], "a tick was lost on the server"));
  assert.deepEqual(["Weekend", "Youth", "Kids"].map(ticked), [true, true, true]);
  assert.equal(alerts(), "");
});

test("a saved id Planning Center no longer lists survives a tick of another type", async (t) => {
  const server = fakeServer(t, ["99", "11"]);
  await mount();
  await eventually(() => assert.equal(ticked("Weekend"), true));
  fireEvent.click(box("Youth"));
  await server.drain();
  await eventually(() => assert.deepEqual(server.stored(), ["99", "11", "22"], "the unlisted id was dropped"));
  fireEvent.click(box("Youth"));
  await server.drain();
  await eventually(() => assert.deepEqual(server.stored(), ["99", "11"]));
});
