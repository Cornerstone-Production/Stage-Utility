// The ServiceCue page's plan switcher: ‹ plan ▾ › with a Following / Browsing
// badge, a paste field in its menu, and the choice kept in the address as
// `?plan=<id>`.
//
// Driven through the real ServiceCuePlan on a real TanStack router (a memory
// history), a stubbed fetch and a real QueryClient, so what is proved is a
// navigation resolving to a page, not a mock agreeing with itself. The fetch stub
// answers like the server does: no `planId` resolves to the plan the app follows
// (isDefaultPlan: true), a `planId` to that plan.
//
// The one thing the switcher must NEVER do is write the app's own plan. Every
// request the page makes is recorded, and "nothing wrote" is asserted as: no
// request that was not a GET, over a flow that steps, pastes and goes back.
//
// NOT asserted, because jsdom loads no stylesheet and does no layout: that the
// controls are vertically centred in the header, and what the menu looks like.
// Measured in a real browser instead (see the PR). NOTHING BELOW PASSES A DOM
// NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, test } from "node:test";

import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { eventually, installRenderDom, isPlumbing, settle, unmountAndTeardown, resetClientCaches } from "../test-dom.js";
import { alerts } from "../test-fixtures/fetch-log.js";
import { fakeNetwork, reply, type FakeRequest } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "./test-render-ctx.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createRootRoute, createRoute, createRouter, createMemoryHistory, RouterProvider, useParams } = await import("@tanstack/react-router");
const { ServiceCuePlan } = await import("./servicecue-plan-view.js");
const { TooltipProvider } = await import("../components/ui/index.js");

after(() => unmountAndTeardown(cleanup, teardown));
beforeEach(() => localStorage.clear());
afterEach(async () => {
  cleanup();
  await resetClientCaches();
});

const FUTURE = "2099-01-01T00:00:00Z";

/** The weekend type's plans, in the order the server sends them. 302 is the one
 *  the app follows. Youth has one plan, 901. */
const PLANS = [
  plan("st1", "Weekend", "301", "Early", "2026-10-04T14:00:00Z", false),
  plan("st1", "Weekend", "302", "Sunday", "2026-10-11T14:00:00Z", true),
  plan("st2", "Youth", "901", "Youth night", "2026-10-14T00:00:00Z", false),
  plan("st1", "Weekend", "303", "Special", "2026-10-18T14:00:00Z", false),
];

function plan(serviceTypeId: string, serviceTypeName: string, planId: string, title: string, sortDate: string, isCurrent: boolean) {
  return { serviceTypeId, serviceTypeName, planId, title, sortDate, dates: title, isCurrent };
}

function rundown(typeId: string, planId: string, title: string, isDefaultPlan: boolean, isActivePlan: boolean) {
  return {
    serviceTypeId: typeId,
    planId,
    planTitle: title,
    planSeriesTitle: null,
    planDates: null,
    items: [{ id: "i1", title: "Welcome", itemType: "item", lengthSec: 60, sequence: 0, notesByCategory: {}, description: null }],
    noteCategories: [],
    serviceTimes: [FUTURE],
    timeZone: "America/Chicago",
    isActivePlan,
    isDefaultPlan,
  };
}

interface Opts {
  pcoConfigured?: boolean;
  /** How the upcoming list answers. */
  upcoming?: () => unknown;
  /** The ids the rundown route knows for a type; any other planId comes back empty. */
  known?: string[];
  live?: unknown;
  /** Holds the rundown answer for a plan (null = the default) until the promise
   *  settles, so a test can have two reads in flight and settle them out of order. */
  hold?: (planId: string | null) => Promise<void> | undefined;
  /** The rundown route answers 500. */
  rundownFails?: boolean;
}

/** What the test set: the routes below read it as they are asked. */
let opts: Opts = {};

const rundownAnswer = (q: URLSearchParams) => {
  const known = opts.known ?? ["301", "302", "303"];
  const typeId = q.get("serviceTypeId") ?? "";
  const id = q.get("planId");
  if (typeId === "st2") return rundown("st2", "901", "Youth night", !id, false);
  if (!id) return rundown("st1", "302", "Sunday", true, true);
  if (!known.includes(id)) return { ...rundown("st1", "", "", false, false), planId: null, items: [], serviceTimes: [] };
  return rundown("st1", id, PLANS.find((p) => p.planId === id)?.title ?? id, id === "302", id === "302");
};
const rundownRoute = (req: FakeRequest) => {
  if (opts.rundownFails) return reply(500, { error: "boom" });
  const held = opts.hold?.(req.query.get("planId"));
  const answer = rundownAnswer(req.query);
  return held ? held.then(() => answer) : answer;
};

/** The network answering like the server, with every request recorded. */
const net = fakeNetwork({
  "GET /api/state": () => ({ ...DEFAULT_STAGE_STATE, serviceTypeId: "st1", planId: "302", pcoConfigured: opts.pcoConfigured ?? true, hourCycle: "12h" as const }),
  "GET /api/service-types": [{ id: "st1", name: "Weekend" }, { id: "st2", name: "Youth" }],
  "GET /api/servicecue/layouts": [{ id: "svl1", name: "Audio", order: 0, columnRoles: [] }],
  "GET /api/servicecue/roles": [],
  "GET /api/plans/upcoming?days": () => (opts.upcoming ? opts.upcoming() : { plans: PLANS, cacheAgeMs: 0 }),
  "GET /api/pco/live": () => opts.live ?? null,
  "GET /api/servicecue/rundown?serviceTypeId": rundownRoute,
  "GET /api/servicecue/rundown?planId&serviceTypeId": rundownRoute,
  "GET /api/spl/history/current": null,
});

/** A test starts with what it set and none of the earlier tests' requests. */
function stubServer(o: Opts = {}) {
  opts = o;
  net.requests.length = 0;
  return {
    get calls() {
      return net.requests.map((r) => ({ method: r.method, url: r.url }));
    },
    get logs() {
      return net.logs;
    },
  };
}

/** The real route shape: /servicecue/$serviceType/$layout, mounted at `url`. */
function PageRoute() {
  const p = useParams({ strict: false }) as { serviceType?: string; layout?: string };
  return React.createElement(ServiceCuePlan, { serviceTypeParam: p.serviceType ?? "", layoutParam: p.layout ?? "" });
}

async function mountAt(url: string) {
  const rootRoute = createRootRoute({});
  const route = createRoute({ getParentRoute: () => rootRoute, path: "/servicecue/$serviceType/$layout", component: PageRoute });
  const router = createRouter({ routeTree: rootRoute.addChildren([route]), history: createMemoryHistory({ initialEntries: [url] }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(TooltipProvider, null, React.createElement(RouterProvider, { router } as never)),
    ),
  );
  for (let i = 0; i < 6; i++) await settle();
  return router;
}

const page = () => document.body.textContent ?? "";
const badge = () => document.querySelector("[data-plan-badge]")?.getAttribute("data-plan-badge") ?? null;
const button = (label: string) => screen.queryByLabelText(label) as HTMLButtonElement | null;
const hasText = (t: string) => [...document.querySelectorAll("button")].some((b) => (b.textContent ?? "").trim() === t);
const planParam = (router: { state: { location: { search: Record<string, unknown> } } }) => router.state.location.search.plan;
/** Every request that was not a read. The event stream's own subscription POST is
 *  not one that writes anything the operator owns (it registers which channels
 *  this page listens to, and fires whenever the page subscribes), so it is not
 *  counted: left in, this guard flaked whenever the subscription landed mid-test. */
const writes = (calls: { method: string; url: string }[]) =>
  calls.filter((c) => c.method !== "GET" && !isPlumbing(c.url));

async function click(el: HTMLElement | null): Promise<void> {
  assert.ok(el, "the control never rendered");
  await act(async () => void fireEvent.click(el!));
  for (let i = 0; i < 6; i++) await settle();
}

test("on the plan the app follows it says Following, with no way back to live", async () => {
  const f = stubServer();
  await mountAt("/servicecue/weekend/audio");
  await eventually(() => assert.equal(badge(), "following"));
  assert.equal(hasText("Back to live"), false);
  await eventually(() => assert.ok(page().includes("Sunday"), "the followed plan's own title is on the page"));
  assert.equal(
    f.calls.some((c) => c.url.includes("/api/servicecue/rundown") && c.url.includes("planId")),
    false,
    "following asks the server for the default and names no plan",
  );
});

test("an arrow moves the page to the next plan, in the address, and it reads Browsing with Back to live", async () => {
  const f = stubServer();
  const router = await mountAt("/servicecue/weekend/audio");
  await click(button("Next plan"));
  await eventually(() => assert.equal(String(planParam(router)), "303"));
  assert.ok(router.state.location.href.includes("plan=303"), router.state.location.href);
  assert.ok(!router.state.location.href.includes("%22"), "an id is not quoted in the address");
  await eventually(() => assert.equal(badge(), "browsing"));
  await eventually(() => assert.equal(hasText("Back to live"), true));
  await eventually(() => assert.ok(f.calls.some((c) => c.url.includes("/api/servicecue/rundown") && c.url.includes("planId=303")), "the rundown was asked for that plan"));
  await eventually(() => assert.ok(page().includes("Special"), "and that plan is what is drawn"));
});

test("Back to live drops the param and reads Following again", async () => {
  stubServer();
  const router = await mountAt("/servicecue/weekend/audio?plan=303");
  await eventually(() => assert.equal(badge(), "browsing"));
  await click([...document.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "Back to live") ?? null);
  await eventually(() => assert.equal(planParam(router), undefined));
  await eventually(() => assert.equal(badge(), "following"));
});

test("stepping onto the followed plan reads Following, from the server's own word", async () => {
  stubServer();
  const router = await mountAt("/servicecue/weekend/audio?plan=303");
  await click(button("Previous plan"));
  await eventually(() => assert.equal(String(planParam(router)), "302"));
  await eventually(() => assert.equal(badge(), "following", "plan 302 is the app's plan, so it is the followed one even with a param"));
});

test("a refresh stays put: ?plan= on load shows that plan, browsing", async () => {
  stubServer();
  await mountAt("/servicecue/weekend/audio?plan=301");
  await eventually(() => assert.equal(badge(), "browsing"));
  await eventually(() => assert.ok(page().includes("Early")));
});

test("the arrows stop at the first and last plan instead of wrapping", async () => {
  stubServer();
  await mountAt("/servicecue/weekend/audio?plan=301");
  assert.equal(button("Previous plan")?.disabled, true);
  await eventually(() => assert.equal(button("Next plan")?.disabled, false));
  cleanup();
  await mountAt("/servicecue/weekend/audio?plan=303");
  assert.equal(button("Next plan")?.disabled, true);
  await eventually(() => assert.equal(button("Previous plan")?.disabled, false));
});

test("it walks this service type's plans only, never another type's", async () => {
  stubServer();
  const router = await mountAt("/servicecue/weekend/audio?plan=303");
  // 901 (Youth) sits between 302 and 303 by date in the shared list; stepping
  // back must skip it.
  await click(button("Previous plan"));
  await eventually(() => assert.equal(String(planParam(router)), "302"));
});

test("nothing it does writes the app's plan: no request but GETs, through step, paste and back", async () => {
  const f = stubServer();
  const router = await mountAt("/servicecue/weekend/audio");
  await click(button("Next plan"));
  await click(button("Previous plan"));
  await click(button("Choose a plan"));
  const field = screen.getByLabelText("Paste a Planning Center plan link");
  await act(async () => void fireEvent.change(field, { target: { value: "https://services.planningcenteronline.com/plans/301" } }));
  await act(async () => void fireEvent.keyDown(field, { key: "Enter" }));
  for (let i = 0; i < 6; i++) await settle();
  await eventually(() => assert.equal(String(planParam(router)), "301"));
  await click([...document.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "Back to live") ?? null);
  await eventually(() => assert.equal(planParam(router), undefined));
  assert.deepEqual(writes(f.calls), [], "a write went out");
  assert.equal(f.calls.some((c) => /\/api\/(plan|service-type)(\/|$|\?)/.test(c.url) && c.method !== "GET"), false);
});

test("a browsed plan counts down to its own start and shows no Live, Remaining or Over", async () => {
  const live = { mode: "item", currentItemId: "i1", label: "Welcome", lengthSec: 600, liveStartAt: new Date().toISOString(), targetAt: null, serverNow: new Date().toISOString(), currentItemTitle: "Welcome", nextItemTitle: null, serviceTimeId: null, serviceTimeStartsAt: null };
  stubServer({ live });
  await mountAt("/servicecue/weekend/audio");
  await eventually(() => assert.ok(page().includes("Remaining"), "the followed plan carries the live timer"));
  await eventually(() => assert.ok(page().includes("Live")));
  cleanup();
  await mountAt("/servicecue/weekend/audio?plan=303");
  await eventually(() => assert.ok(page().includes("Starts in"), "a browsed plan shows its own countdown"));
  assert.equal(page().includes("Remaining"), false);
  assert.equal(page().includes("Over"), false);
  assert.equal(page().includes("Live"), false);
});

test("pasting a link to a plan of this type browses to it", async () => {
  stubServer();
  const router = await mountAt("/servicecue/weekend/audio");
  await click(button("Choose a plan"));
  const field = screen.getByLabelText("Paste a Planning Center plan link");
  await act(async () => void fireEvent.change(field, { target: { value: "https://services.planningcenteronline.com/plans/303/live" } }));
  await act(async () => void fireEvent.keyDown(field, { key: "Enter" }));
  for (let i = 0; i < 6; i++) await settle();
  await eventually(() => assert.equal(String(planParam(router)), "303"));
  assert.equal(router.state.location.pathname, "/servicecue/weekend/audio");
});

test("pasting a link to another service type's plan opens that type's page on it", async () => {
  stubServer();
  const router = await mountAt("/servicecue/weekend/audio");
  await click(button("Choose a plan"));
  const field = screen.getByLabelText("Paste a Planning Center plan link");
  await act(async () => void fireEvent.change(field, { target: { value: "https://services.planningcenteronline.com/plans/901" } }));
  await act(async () => void fireEvent.keyDown(field, { key: "Enter" }));
  for (let i = 0; i < 6; i++) await settle();
  assert.equal(router.state.location.pathname, "/servicecue/youth/audio");
  await eventually(() => assert.equal(String(planParam(router)), "901"));
  await eventually(() => assert.ok(page().includes("Youth night")));
});

test("opening another service type's plan keeps the rest of the address: ?text= and ?transport=", async () => {
  stubServer();
  const router = await mountAt("/servicecue/weekend/audio?plan=303&text=150&transport=poll");
  await click(button("Choose a plan"));
  const field = screen.getByLabelText("Paste a Planning Center plan link");
  await act(async () => void fireEvent.change(field, { target: { value: "https://services.planningcenteronline.com/plans/901" } }));
  await act(async () => void fireEvent.keyDown(field, { key: "Enter" }));
  for (let i = 0; i < 6; i++) await settle();
  const search = router.state.location.search as Record<string, unknown>;
  assert.equal(router.state.location.pathname, "/servicecue/youth/audio");
  assert.equal(String(search.plan), "901", "the pasted plan replaces the one being browsed");
  assert.equal(String(search.text), "150", "a panel's text size survives the move");
  assert.equal(search.transport, "poll", "and so does how it hears the server, which a refresh would lose");
});

test("text that is not a plan link says so in the menu and goes nowhere", async () => {
  stubServer();
  const router = await mountAt("/servicecue/weekend/audio");
  await click(button("Choose a plan"));
  const field = screen.getByLabelText("Paste a Planning Center plan link");
  await act(async () => void fireEvent.change(field, { target: { value: "hello" } }));
  await act(async () => void fireEvent.keyDown(field, { key: "Enter" }));
  assert.match(alerts(), /doesn't look like a Planning Center plan link/i);
  await eventually(() => assert.equal(planParam(router), undefined));
});

test("a link whose plan this type does not have says so on the page, and reaches the log", async () => {
  const f = stubServer();
  await mountAt("/servicecue/weekend/audio?plan=777");
  assert.match(alerts(), /isn't one of this service type's plans/i);
  assert.ok(f.logs.some((l) => l.tag === "servicecue" && /plan 777/.test(l.message)), `expected a [servicecue] line, got ${JSON.stringify(f.logs)}`);
  await eventually(() => assert.equal(badge(), "browsing", "an unresolved plan is not the followed one"));
  await eventually(() => assert.equal(hasText("Back to live"), true, "and the way out is there"));
});

test("the menu lists this type's plans, the current one selected", async () => {
  stubServer();
  await mountAt("/servicecue/weekend/audio?plan=303");
  await click(button("Choose a plan"));
  const options = [...document.querySelectorAll('[role="option"]')];
  assert.deepEqual(
    options.map((o) => o.querySelector(".truncate")?.textContent ?? ""),
    ["Early", "Sunday", "Special"],
    "three weekend plans, none of Youth's",
  );
  assert.equal(options.filter((o) => o.getAttribute("aria-selected") === "true").length, 1);
  assert.equal(options.find((o) => o.getAttribute("aria-selected") === "true")?.textContent?.startsWith("Special"), true);
  assert.equal(options.some((o) => (o.textContent ?? "").includes("Following") && (o.textContent ?? "").startsWith("Sunday")), true, "the followed plan is marked");
  assert.match(options.map((o) => o.textContent ?? "").join(" "), /\d{1,2}:\d{2}/, "each carries its time");
});

test("a failed plan list says so, logs it, and leaves the arrows off", async () => {
  const f = stubServer({ upcoming: () => { throw new TypeError("fetch failed"); } });
  await mountAt("/servicecue/weekend/audio");
  assert.match(alerts(), /Couldn't load the plan list/i);
  assert.ok(f.logs.some((l) => l.tag === "servicecue" && /plan list/.test(l.message)), JSON.stringify(f.logs));
  assert.equal(button("Next plan")?.disabled, true);
  assert.equal(button("Previous plan")?.disabled, true);
  await eventually(() => assert.ok(page().includes("Sunday"), "the page itself still follows its plan"));
});

test("a plan list Planning Center could not refresh is reported the same way", async () => {
  const f = stubServer({ upcoming: () => ({ plans: [], cacheAgeMs: 0, unavailable: "Planning Center answered 503" }) });
  await mountAt("/servicecue/weekend/audio");
  assert.match(alerts(), /Couldn't load the plan list/i);
  assert.ok(f.logs.some((l) => l.tag === "servicecue" && /503/.test(l.message)), JSON.stringify(f.logs));
});

test("an empty list is not an error: disabled arrows and a plain line in the menu", async () => {
  stubServer({ upcoming: () => ({ plans: [], cacheAgeMs: 0 }) });
  await mountAt("/servicecue/weekend/audio");
  assert.equal(alerts(), "");
  assert.equal(button("Next plan")?.disabled, true);
  await click(button("Choose a plan"));
  await eventually(() => assert.ok(page().includes("No plans for this service type")));
  assert.ok(screen.getByLabelText("Paste a Planning Center plan link"), "pasting still works with no list");
});

test("with Planning Center not connected there is no switcher and no plan list asked for", async () => {
  const f = stubServer({ pcoConfigured: false });
  await mountAt("/servicecue/weekend/audio");
  assert.equal(button("Next plan"), null);
  assert.equal(f.calls.some((c) => c.url.includes("/api/plans/upcoming")), false);
  assert.equal(alerts(), "", "not connected is a state, not a failure");
});

test("a rundown read that fails is still an error, not a browse", async () => {
  const f = stubServer({ rundownFails: true });
  await mountAt("/servicecue/weekend/audio?plan=303");
  assert.ok(f.logs.some((l) => l.tag === "servicecue" && /rundown/.test(l.message)));
  assert.equal(page().includes("isn't one of this service type's plans"), false, "a failure is not reported as a missing plan");
});

/** A promise and the function that settles it. */
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  return { promise, release };
}

test("a layout change keeps the plan being browsed, and the text size, in the address", async () => {
  stubServer();
  const router = await mountAt("/servicecue/weekend/all-columns?plan=303&text=150");
  const select = screen.getByLabelText("Layout") as HTMLSelectElement;
  await act(async () => void fireEvent.change(select, { target: { value: "svl1" } }));
  for (let i = 0; i < 6; i++) await settle();
  assert.equal(router.state.location.pathname, "/servicecue/weekend/audio");
  await eventually(() => assert.equal(String(planParam(router)), "303", "still browsing 303"));
  assert.equal(String((router.state.location.search as Record<string, unknown>).text), "150");
  await eventually(() => assert.equal(badge(), "browsing"));
});

test("the arrows wait for the page's own plan: forward before it has loaded does not jump to the first plan", async () => {
  const gate = deferred();
  stubServer({ hold: () => gate.promise });
  const router = await mountAt("/servicecue/weekend/audio");
  assert.equal(button("Next plan")?.disabled, true);
  assert.equal(button("Previous plan")?.disabled, true);
  gate.release();
  for (let i = 0; i < 6; i++) await settle();
  await eventually(() => assert.equal(button("Next plan")?.disabled, false));
  assert.equal(planParam(router), undefined, "nothing was navigated while it loaded");
});

test("stepping on drops the previous plan from the screen at once, rather than drawing it under the new one's name", async () => {
  const gate = deferred();
  stubServer({ hold: (id) => (id === "303" ? gate.promise : undefined) });
  await mountAt("/servicecue/weekend/audio");
  await eventually(() => assert.ok(page().includes("Sunday")));
  await click(button("Next plan"));
  assert.equal(page().includes("Sunday"), false, "303 has not answered, and 302 must not still be on screen");
  gate.release();
  for (let i = 0; i < 6; i++) await settle();
  await eventually(() => assert.ok(page().includes("Special")));
});

test("a slow answer for the plan stepped away from does not overwrite the one stepped to", async () => {
  const slow303 = deferred();
  stubServer({ hold: (id) => (id === "303" ? slow303.promise : undefined) });
  const router = await mountAt("/servicecue/weekend/audio?plan=303");
  await click(button("Previous plan"));
  await eventually(() => assert.equal(String(planParam(router)), "302"));
  await eventually(() => assert.ok(page().includes("Sunday"), "302 answered"));
  slow303.release();
  for (let i = 0; i < 6; i++) await settle();
  assert.ok(page().includes("Sunday"), "302 is still what is on screen");
  assert.equal(page().includes("Special"), false, "303's late answer was dropped");
});
