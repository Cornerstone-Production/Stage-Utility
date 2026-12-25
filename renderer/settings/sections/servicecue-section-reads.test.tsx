// servicecue-section-reads.test.tsx — the ServiceCue settings page, when a read
// fails, and when Planning Center is simply not connected.
//
// Reads here rendered a failure as something else:
//
//   the settings          "No layouts yet" with an Add layout button, and Save
//                         writes the WHOLE list, so adding one would have
//                         replaced every real layout on the server
//   note categories       `.catch(() => setNoteCats([]))`: no categories to
//                         add to a role, as though the type had none
//   the preview's plan    `.catch(() => setRundown(null))`: "Loading plan…"
//                         for ever
//
// And not connected is a state, not a failure: the service types, and each
// type's categories and plan, are Planning Center's. Without credentials the
// service types answer 502 and the rest answer empty, so none of them is asked
// for, the preview says to connect, and the layouts editor still works.
//
// Driven through the real component with the network stood in for. NOTHING BELOW PASSES
// A DOM NODE AS AN ASSERT OPERAND — node:assert inspects `actual` to build its
// failure message, and inspecting a live jsdom element does not finish in any
// useful time. Every query is coerced to a boolean or a string first.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { eventually, installRenderDom, settle, unmountAndTeardown, resetClientCaches } from "../../test-dom.js";
import { alerts } from "../../test-fixtures/fetch-log.js";
import { fakeNetwork, ok, reply } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";
import type { PublishSettingsDTO } from "@main/types/servicecue-publish-status";

const teardown = installRenderDom();

(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const React = await import("react");
const { ServiceCueSection } = await import("./servicecue-section.js");
const { TooltipProvider } = await import("../../components/ui/index.js");

after(() => unmountAndTeardown(cleanup, teardown));
// The stage state is one cache for the whole page, and the stream replays its
// last frame to a late subscriber; without both resets, one case's
// `pcoConfigured` is the next case's starting state.
afterEach(async () => {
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
  timeZone: null,
  isActivePlan: false,
  isDefaultPlan: true,
};

type Read = "layouts" | "types" | "noteCats" | "rundown";

interface Setup {
  failing?: Read | "state";
  pcoConfigured?: boolean;
  /** Answer a note-category read by service type, for the races below. */
  noteCats?: (typeId: string) => unknown;
  /** Answer a plan read by service type. */
  rundown?: (typeId: string) => unknown;
  /** Answer the landing-page config read — held back, in the ordering test. */
  config?: () => unknown;
  /** Answer the service-type read — held back, or with a status. */
  types?: () => unknown;
  /** Answer the layouts read — held back, for the pending-settings-read test. */
  layouts?: () => unknown;
}

/** The public link card's read, for a server with publishing off. */
const PUBLISH: PublishSettingsDTO = {
  enabled: false,
  url: "",
  token: "",
  status: { enabled: false, state: "off", lastSentAt: null, lastError: null, sourceProblem: null, counts: { types: 0, plans: 0, layouts: 0 }, now: 1_800_000_000_000 },
  deploy: { state: "off", accountId: "", token: "", bundle: null, noBundle: null, runningVersion: "9.9.9", page: null, files: null, waitingFor: null, waitingUntil: null, liveReasons: null, error: null, now: 1_800_000_000_000 },
  generating: null,
};

const typeOf = (url: string) => new URL(url, "http://x").searchParams.get("serviceTypeId") ?? "";

const TYPES = [{ id: "st1", name: "Weekend" }, { id: "st2", name: "Youth" }];

function stubFetch(t: TestContext, { failing, pcoConfigured = true, noteCats, rundown, config, types, layouts }: Setup = {}) {
  const read = (name: Read | "state", json: unknown) => {
    if (failing === name) throw new TypeError("fetch failed");
    return json;
  };
  const net = fakeNetwork(
    {
      "GET /api/state": () => read("state", { ...DEFAULT_STAGE_STATE, pcoConfigured }),
      "GET /api/service-types": () => (types ? types() : read("types", TYPES)),
      "GET /api/servicecue/layouts": () => (layouts ? layouts() : read("layouts", [{ id: "svl1", name: "Audio", order: 0, columnRoles: [] }])),
      "GET /api/servicecue/config": () => (config ? config() : { serviceTypeIds: ["st1"] }),
      "GET /api/servicecue/publish": PUBLISH,
      "GET /api/servicecue/roles": [{ id: "r1", name: "Sound", members: [] }],
      "GET /api/servicecue/note-categories?serviceTypeId": (req) => (noteCats ? noteCats(typeOf(req.url)) : read("noteCats", ["Audio", "Lighting"])),
      "GET /api/servicecue/rundown?serviceTypeId": (req) => (rundown ? rundown(typeOf(req.url)) : read("rundown", RUNDOWN)),
    },
    t,
  );
  return {
    get logs() {
      return net.logs;
    },
    /** Every URL asked for. */
    get asked() {
      return net.requests.map((r) => r.url);
    },
    // Every `servicecue:saveLayouts` POST is a whole-list replacement the section issues via
    // `persist()`: the exact write that must not go out before the layouts are read. No route
    // answers one, so a save fails the test by refusal as well.
    get posts() {
      return net.requests.filter((r) => r.method === "POST" && r.path === "/api/servicecue/layouts").map((r) => r.body);
    },
  };
}

const previewWith = () => (screen.getByRole("combobox", { name: "Preview with" }) as HTMLSelectElement).value;
/** What the Preview with picker reads as: its selected option's text. */
const previewShows = () =>
  (screen.getByRole("combobox", { name: "Preview with" }) as HTMLSelectElement).selectedOptions[0]?.textContent ?? "";

async function mount(): Promise<void> {
  render(React.createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }) }, React.createElement(TooltipProvider, null, React.createElement(ServiceCueSection))));
  await settle();
  await settle();
  await settle();
}

/** Open the Audio layout's card, which is where its preview, and Preview with, draw. */
async function openLayout(): Promise<void> {
  fireEvent.click(await eventually(() => screen.getByRole("button", { name: /^Audio,/ })));
  await settle();
}

/** The Audio layout is on the page: a shut card's title, or the open card's name field. */
const audioListed = () =>
  [...document.querySelectorAll("[data-layout-name]")].some((n) => n.textContent === "Audio") ||
  !!screen.queryByDisplayValue("Audio");

const logged = (logs: { tag: string; message: string }[], re: RegExp) =>
  logs.some((l) => l.tag === "servicecue" && re.test(l.message));

test("a failed settings read says so, and offers no empty list to add a layout to", async (t) => {
  const f = stubFetch(t, { failing: "layouts" });
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load the ServiceCue layouts/i));
  assert.equal(!!screen.queryByText(/No layouts yet/i), false, "a failed read is not an empty layout list");
  assert.equal(
    !!screen.queryByRole("button", { name: /New layout/i }),
    false,
    "adding to a list that never loaded would save over every real layout",
  );
  await eventually(() => assert.ok(logged(f.logs, /layouts/i), `expected a [servicecue] line — got ${JSON.stringify(f.logs)}`));
});

test("while the settings read is still in flight, no New layout button can post over the saved layouts", async (t) => {
  let answerLayouts: () => void = () => {};
  const f = stubFetch(t, { layouts: () => new Promise((resolve) => { answerLayouts = () => resolve(ok([{ id: "svl1", name: "Audio", order: 0, columnRoles: [] }])); }) });
  await mount();
  assert.equal(!!screen.queryByText(/No layouts yet/i), false, "no empty state while the read has not answered");
  assert.equal(
    !!screen.queryByRole("button", { name: /New layout/i }),
    false,
    "no New layout button before the layouts have been read — clicking it would post an empty list",
  );
  await act(async () => answerLayouts());
  await settle();
  await eventually(() => assert.equal(audioListed(), true, "the real layout is there once the read lands"));
  assert.equal(f.posts.length, 0, "the pending window issued no save");
});

test("a failed service-type read costs the previews, never the layouts editor", async (t) => {
  const f = stubFetch(t, { failing: "types" });
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load the service types/i));
  assert.equal(/ServiceCue layouts/i.test(alerts()), false, "the layouts themselves loaded");
  await eventually(() => assert.equal(audioListed(), true, "the layout is there to edit"));
  await eventually(() => assert.ok(logged(f.logs, /the service types/i), `expected a [servicecue] line — got ${JSON.stringify(f.logs)}`));
});

test("Planning Center not connected: the editor works, nothing alerts or logs, nothing of Planning Center's is asked for", async (t) => {
  const f = stubFetch(t, { pcoConfigured: false });
  await mount();
  await openLayout();
  await eventually(() => assert.equal(audioListed(), true, "the layouts editor works without Planning Center"));
  await eventually(() => assert.equal(!!screen.queryByText(/Connect Planning Center to preview a plan/i), true));
  assert.equal(alerts(), "", "not connected is a state, not a failure");
  assert.deepEqual(f.logs, []);
  for (const route of ["/api/service-types", "/api/servicecue/note-categories", "/api/servicecue/rundown"]) {
    assert.equal(f.asked.some((u) => u.includes(route)), false, `${route} can only fail without credentials`);
  }
});

test("a failed note-category read says so, by service type, above the previews and inside the roles section", async (t) => {
  const f = stubFetch(t, { failing: "noteCats" });
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load the note categories for Weekend, so its preview is missing them\./));
  assert.equal(
    screen.queryAllByRole("alert").filter((n) => /note categories for Weekend/.test(n.textContent ?? "")).length,
    3,
    "the preview, the notice's place at the top and the roles section each say it: without the last, no + Add category and no Categories in no role read as a type with none",
  );
  await eventually(() => assert.ok(logged(f.logs, /note categories/i), `expected a [servicecue] line — got ${JSON.stringify(f.logs)}`));
});

test("a slow failure for the type the operator left does not land on the type they chose", async (t) => {
  // Weekend's categories are still being read when the operator switches the
  // preview to Youth; Youth's answer, and only then Weekend's failure.
  // Weekend is not on the landing page, so once it is not previewed either its
  // categories are not needed.
  let failWeekend: (e: Error) => void = () => {};
  const f = stubFetch(t, {
    config: () => ok({ serviceTypeIds: [] }),
    noteCats: (typeId) => (typeId === "st1" ? new Promise((_, reject) => { failWeekend = reject; }) : ok(["Audio"])),
  });
  await mount();
  await openLayout();
  fireEvent.change(screen.getByRole("combobox", { name: "Preview with" }), { target: { value: "st2" } });
  await settle();
  await settle();
  await act(async () => failWeekend(new TypeError("fetch failed")));
  await settle();
  assert.equal(alerts(), "", "Weekend's read no longer applies; its failure is not Youth's");
  assert.equal(logged(f.logs, /service type st1/), false, `a read nothing needs any more was logged as failing: ${JSON.stringify(f.logs)}`);
});

test("a note-category failure for the type the operator left goes with it", async (t) => {
  // Weekend's categories FAIL, promptly; the operator switches to Youth, whose
  // categories load. The note was Weekend's, and must not stay for Youth.
  // Weekend is not on the landing page: previewed no longer, nothing needs its categories.
  stubFetch(t, {
    config: () => ok({ serviceTypeIds: [] }),
    noteCats: (typeId) => (typeId === "st1" ? Promise.reject(new TypeError("fetch failed")) : ok(["Video"])),
  });
  await mount();
  await eventually(() => assert.match(alerts(), /note categories/i));
  await openLayout();
  fireEvent.change(screen.getByRole("combobox", { name: "Preview with" }), { target: { value: "st2" } });
  await settle();
  await settle();
  await eventually(() => assert.equal(alerts(), "", "Youth's categories loaded"));
});

test("the plan the operator left, answering late, is not previewed as the one they chose", async (t) => {
  let answerWeekend: (v: unknown) => void = () => {};
  stubFetch(t, {
    rundown: (typeId) =>
      typeId === "st1"
        ? new Promise((resolve) => { answerWeekend = resolve; }).then((json) => ok(json))
        : ok({ ...RUNDOWN, serviceTypeId: "st2", planTitle: "Youth night" }),
  });
  await mount();
  await openLayout();
  fireEvent.change(screen.getByRole("combobox", { name: "Preview with" }), { target: { value: "st2" } });
  await settle();
  await settle();
  await act(async () => answerWeekend({ ...RUNDOWN, planTitle: "Weekend service" }));
  await settle();
  await eventually(() => assert.equal(!!screen.queryByText("Youth night"), true, "the preview is Youth's plan"));
  assert.equal(!!screen.queryByText("Weekend service"), false, "Weekend's late answer no longer applies");
});

test("the landing page's first enabled type is the preview default, whichever read answers first", async (t) => {
  // Youth is the only type the landing page shows; Planning Center lists
  // Weekend first. The settings are held back until the service types have had
  // every chance to answer first.
  let answerConfig: () => void = () => {};
  stubFetch(t, {
    config: () => new Promise((resolve) => { answerConfig = () => resolve(ok({ serviceTypeIds: ["st2"] })); }),
  });
  render(React.createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }) }, React.createElement(TooltipProvider, null, React.createElement(ServiceCueSection))));
  await settle();
  await settle();
  await act(async () => answerConfig());
  await settle();
  await settle();
  await settle();
  await openLayout();
  assert.equal(previewWith(), "st2", "the landing page's own first type, not Planning Center's first");
});

test("while the service types are on their way, the preview picker waits rather than calling its default 'not found'", async (t) => {
  // The settings answer first and name the landing page's first type; the
  // picker cannot name it until Planning Center has.
  let answerTypes: () => void = () => {};
  stubFetch(t, { types: () => new Promise((resolve) => { answerTypes = () => resolve(ok(TYPES)); }) });
  await mount();
  await openLayout();
  assert.equal(/not found/i.test(previewShows()), false, `the picker reads "${previewShows()}"`);
  assert.match(previewShows(), /Loading service types/i);
  await act(async () => answerTypes());
  await settle();
  await settle();
  assert.equal(previewShows(), "Weekend", "then the landing page's first type, by name");
});

test("Planning Center not connected: the preview picker says to connect it, never 'not found'", async (t) => {
  stubFetch(t, { pcoConfigured: false });
  await mount();
  await openLayout();
  assert.equal(/not found/i.test(previewShows()), false, `the picker reads "${previewShows()}"`);
  assert.match(previewShows(), /Connect Planning Center/i);
});

test("a failure from before the state said not connected gives way to the connect prompt", async (t) => {
  // The state could not be read, so the service types were tried — and answered
  // as they do without credentials. Then the state arrives.
  stubFetch(t, {
    failing: "state",
    types: () => reply(502, { error: "PCO not configured — add App ID and Secret in Integrations settings" }),
  });
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load the service types/i, "tried while the state was unknown, and failed"));
  await act(async () => FakeEventSource.last?.push("stage:state-changed", { pcoConfigured: false }));
  await settle();
  await eventually(() => assert.equal(alerts(), "", "not connected is a state, not a failure"));
  await openLayout();
  await eventually(() => assert.match(previewShows(), /Connect Planning Center/i));
});

test("a failed settings read still says so once the state says Planning Center is not connected", async (t) => {
  // Not connected clears Planning Center's failures, which it explains; the settings
  // are this app's own, and clearing theirs left a skeleton where the failure was.
  stubFetch(t, { failing: "layouts" });
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load the ServiceCue layouts/i));
  await act(async () => FakeEventSource.last?.push("stage:state-changed", { pcoConfigured: false }));
  for (let i = 0; i < 3; i++) await settle();
  assert.match(alerts(), /Couldn't load the ServiceCue layouts/i, "the failure gave way to a skeleton that never loads");
});

test("a stage state that cannot be read does not leave the page waiting for ever", async (t) => {
  const f = stubFetch(t, { failing: "state" });
  await mount();
  await eventually(() => assert.equal(f.asked.some((u) => u.includes("/api/service-types")), true, "the service types are still tried"));
  await openLayout();
  await eventually(() => assert.equal(!!screen.queryByRole("option", { name: "Weekend" }), true, "and the picker fills"));
});

test("a failed plan read says so in the preview, not 'Loading plan…' for ever", async (t) => {
  const f = stubFetch(t, { failing: "rundown" });
  await mount();
  await openLayout();
  await eventually(() => assert.match(alerts(), /Couldn't load the plan to preview/i));
  assert.equal(!!screen.queryByText(/Loading plan/i), false, "the read has finished; it failed");
  assert.equal(!!screen.queryByText(/No upcoming plan/i), false, "and it is not an empty plan either");
  await eventually(() => assert.ok(logged(f.logs, /plan/i), `expected a [servicecue] line — got ${JSON.stringify(f.logs)}`));
});

test("control: every read loads, the preview reaches its own empty state, nothing alerts", async (t) => {
  const f = stubFetch(t);
  await mount();
  await openLayout();
  await eventually(() => assert.equal(!!screen.queryByText(/No upcoming plan for this service type/i), true));
  assert.equal(alerts(), "");
  assert.deepEqual(f.logs, []);
});
