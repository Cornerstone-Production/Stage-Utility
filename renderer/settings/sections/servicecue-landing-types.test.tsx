// servicecue-landing-types.test.tsx — the landing page's service-type ticks against a
// server that takes its time, and can refuse.
//
// A tick used to draw first and save after, with no way back: a refused save left the box
// ticked, so the page offered a type the public page did not; two quick ticks went out
// together and whichever answered last won; and every tick rebuilt the list from the types
// Planning Center lists today, dropping saved ids it no longer lists.
//
// A saved type Planning Center no longer lists (deleted or hidden there) is drawn as a ticked
// row the operator can untick, and the preview skips it: it used to preview against that id
// ("<id> · not found", no plan, red notes), and with only that type saved the row said
// "Loading service types…" for ever, with nothing on the page to remove it. "Gone" is only
// said once Planning Center has answered with its list: while it is loading, or its read
// failed, the saved types are unknown, not gone.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { eventually, installRenderDom, settle, mountInAct, resetClientCaches } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { alerts } from "../../test-fixtures/alerts.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";
import type { PublishSettingsDTO } from "@main/types/servicecue-publish-status";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
// The Landing page row opens on this address, so the ticks are on the page.
window.location.hash = "#landing";

const { render, fireEvent, act, within } = await appProviders();
const React = await import("react");
const { ServiceCueSection } = await import("./servicecue-section.js");

after(teardown);
afterEach(() => resetClientCaches());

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
function fakeServer(
  t: TestContext,
  initial: string[],
  opts: { refuse?: boolean; types?: () => unknown; layouts?: unknown[] } = {},
) {
  let stored = initial;
  const held: (() => void)[] = [];
  const net = fakeNetwork(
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
      "GET /api/service-types": opts.types ?? TYPES,
      "GET /api/servicecue/layouts": opts.layouts ?? [],
      "GET /api/servicecue/publish": PUBLISH,
      "GET /api/servicecue/roles": [],
      // A type Planning Center does not list answers neither its categories nor its plan.
      "GET /api/servicecue/note-categories?serviceTypeId": (req) =>
        TYPES.some((x) => x.id === req.query.get("serviceTypeId")) ? [] : reply(404, { error: "Not Found" }),
      // A type with no upcoming plan.
      "GET /api/servicecue/rundown?serviceTypeId": (req) =>
        TYPES.some((x) => x.id === req.query.get("serviceTypeId"))
          ? { ...NO_PLAN, serviceTypeId: req.query.get("serviceTypeId") ?? "" }
          : reply(404, { error: "Not Found" }),
    },
    t,
  );
  return {
    stored: () => stored,
    /** The service types whose plan the page asked for, in order. */
    plansAskedFor: () => net.sent("GET /api/servicecue/rundown?serviceTypeId").map((r) => r.query.get("serviceTypeId")),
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

/** The section as last drawn: what it shows is looked for inside it, since a toast can say the same. */
let page: ReturnType<typeof render>;

async function mount(): Promise<void> {
  page = await mountInAct(render, React.createElement(ServiceCueSection));
  for (let i = 0; i < 4; i++) await settle();
}

const box = (name: string) => within(page.container).getByRole("checkbox", { name }) as HTMLElement;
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
  assert.match(within(page.container).getByRole("alert").textContent ?? "", /Couldn't save which service types the landing page shows/);
  assert.equal(document.querySelectorAll('[role="alert"]').length, 1, "the refusal is said by one alert");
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

const GONE = "(not in Planning Center)";
const LAYOUT = [{ id: "svl1", name: "Audio", order: 0, columnRoles: [] }];

/** The Landing page's rows as the operator reads them, "label: ticked or not", so a wrong
 *  row fails with text and not with the page. */
const rows = () =>
  [...page.container.querySelectorAll('[role="checkbox"]')].map(
    (b) => `${b.closest("label")?.textContent ?? ""}: ${b.getAttribute("aria-checked") === "true" ? "ticked" : "unticked"}`,
  );

/** The Preview with picker's choice, as the operator reads it, once the layout's card is open. */
async function openPreview(): Promise<() => string> {
  fireEvent.click(await eventually(() => within(page.container).getByRole("button", { name: /^Audio,/ })));
  await settle();
  const picker = () => page.container.querySelector<HTMLSelectElement>('select[aria-label="Preview with"]');
  return () => picker()?.selectedOptions[0]?.textContent ?? "";
}

/** The Landing page row's summary line. */
const summary = () => [...page.container.querySelectorAll("button[aria-expanded]")].map((b) => b.textContent ?? "").find((x) => x.startsWith("Landing page")) ?? "";

test("a saved type Planning Center no longer lists is a ticked row, and the preview uses a listed one", async (t) => {
  const server = fakeServer(t, ["99", "22"], { layouts: LAYOUT });
  await mount();
  await eventually(() => assert.deepEqual(rows(), ["Weekend: unticked", "Youth: ticked", "Kids: unticked", `99 ${GONE}: ticked`]));
  const shown = await openPreview();
  await eventually(() => assert.equal(shown(), "Youth", "the preview kept the gone type"));
  await eventually(() => assert.deepEqual(server.plansAskedFor(), ["22"], "the plan of the gone type was asked for"));
  // Nothing said in red: no category read, no plan read, for an id that has neither.
  assert.equal(alerts(), "");
  assert.equal(page.container.textContent?.includes("not found"), false);
  assert.deepEqual(server.stored(), ["99", "22"], "opening the page changed what is saved");
});

test("when the only saved type is gone, the row lists it and the preview takes Planning Center's first", async (t) => {
  const server = fakeServer(t, ["99"], { layouts: LAYOUT });
  await mount();
  await eventually(() => assert.deepEqual(rows(), ["Weekend: unticked", "Youth: unticked", "Kids: unticked", `99 ${GONE}: ticked`]));
  assert.equal(page.container.textContent?.includes("Loading service types…"), false, "the row says loading for ever");
  assert.equal(summary(), `Landing page· 99 ${GONE}`);
  const shown = await openPreview();
  await eventually(() => assert.equal(shown(), "Weekend"));
  assert.deepEqual(server.plansAskedFor(), ["11"]);
  assert.equal(alerts(), "");
});

test("while the service types are loading, nothing is called gone", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  fakeServer(t, ["99"], { types: async () => { await gate; return TYPES; } });
  await mount();
  assert.equal(page.container.textContent?.includes(GONE), false, "a saved type was called gone before the list was read");
  assert.equal(summary(), "Landing page· Loading service types…");
  await act(async () => release());
  await eventually(() => assert.deepEqual(rows(), ["Weekend: unticked", "Youth: unticked", "Kids: unticked", `99 ${GONE}: ticked`]));
});

test("when the service types cannot be read, nothing is called gone and the preview tries the first saved type", async (t) => {
  const server = fakeServer(t, ["22", "99"], { layouts: LAYOUT, types: () => reply(502, { error: "Planning Center is down" }) });
  await mount();
  await eventually(() => assert.equal(summary(), "Landing page· Service types unavailable"));
  assert.equal(page.container.textContent?.includes(GONE), false, "a failed read was taken for a gone type");
  assert.deepEqual(rows(), []);
  await eventually(() => assert.deepEqual(server.plansAskedFor(), ["22"], "the preview did not draw the first saved type"));
  assert.deepEqual(server.stored(), ["22", "99"]);
});

test("a list with no service types says so, not that it is loading", async (t) => {
  fakeServer(t, [], { types: () => [] });
  await mount();
  await eventually(() => assert.equal(summary(), "Landing page· No service types"));
});

test("a refused untick of a gone type brings its row back", async (t) => {
  const server = fakeServer(t, ["99", "22"], { refuse: true });
  await mount();
  await eventually(() => assert.equal(rows().includes(`99 ${GONE}: ticked`), true));
  fireEvent.click(box(`99 ${GONE}`));
  await settle();
  assert.equal(rows().some((r) => r.startsWith("99 ")), false, "the untick did not draw");
  await server.drain();
  await eventually(() => assert.equal(rows().includes(`99 ${GONE}: ticked`), true, "the row did not come back"));
  assert.deepEqual(server.stored(), ["99", "22"]);
});

test("unticking a gone type and saving sends the list without it", async (t) => {
  const server = fakeServer(t, ["99", "22"]);
  await mount();
  await eventually(() => assert.equal(rows().includes(`99 ${GONE}: ticked`), true));
  fireEvent.click(box(`99 ${GONE}`));
  await settle();
  // A type that is not in Planning Center has nothing to tick again, so its row goes at once.
  assert.deepEqual(rows(), ["Weekend: unticked", "Youth: ticked", "Kids: unticked"], "the untick did not draw");
  assert.deepEqual(server.stored(), ["99", "22"], "the untick was saved before the server answered");
  await server.drain();
  await eventually(() => assert.deepEqual(server.stored(), ["22"], "the gone type stayed saved"));
  assert.deepEqual(rows(), ["Weekend: unticked", "Youth: ticked", "Kids: unticked"], "the row came back after the save");
});

test("a save made for another reason keeps a gone type, with its tick", async (t) => {
  const server = fakeServer(t, ["99", "22"]);
  await mount();
  await eventually(() => assert.equal(rows().includes(`99 ${GONE}: ticked`), true));
  fireEvent.click(box("Kids"));
  await server.drain();
  await eventually(() => assert.deepEqual(server.stored(), ["99", "22", "33"], "the gone type was dropped by another tick"));
  assert.deepEqual(rows(), ["Weekend: unticked", "Youth: ticked", "Kids: ticked", `99 ${GONE}: ticked`]);
});
