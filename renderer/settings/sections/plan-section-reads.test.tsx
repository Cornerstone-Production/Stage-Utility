// The Plan page's two pickers and its Active Service Types card, over the hook that
// reads them (useStageSettings).
//
// A list that could not be READ is not an empty one: "No types found" and "No plans
// found" are said only after an answer that was empty. Before the first answer the
// picker is a spinner, after a failure it says "Couldn't load …" with the reason and a
// Retry that asks again, and a refresh that fails leaves the rows already drawn.
// Planning Center switched off is not a failure: the pickers say what they always did.
//
// A saved service type Planning Center no longer lists had no row on the card, so it could
// not be turned off, and with it the only one saved Auto followed nothing with every row
// off and no reason on the page. "(not in Planning Center)" is a claim: only a list that
// has been read makes it. The card itself was drawn only over a list, so a failed read took
// it off the page, Export plan… with it, without a word.
//
// NOT unit-tested here, and driven in a browser instead: how the failure block sits
// beside the label (jsdom loads no stylesheet).
//
// Every id and name is invented.

import { strict as assert } from "node:assert";
import { after, beforeEach, describe, test } from "node:test";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { eventually, installRenderDom, mountInAct, settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { settingsHookReads } from "../../test-fixtures/idle-reads.js";

const teardown = installRenderDom();

const { render, client, screen, act } = await appProviders();
const React = (await import("react")).default;
const { shareStageState } = await import("../../main/use-stage-state.js");
const { PlanRoute } = await import("../../app/settings-routes.js");

after(teardown);

type StageState = import("@main/types/stage").StageState;

const stateOf = (over: Partial<StageState>): StageState =>
  ({
    views: [],
    outputs: [],
    planMode: "manual",
    allowedServiceTypeIds: [],
    serviceTypeId: "st-1",
    planId: null,
    planTitle: null,
    planDates: null,
    planSwitcherMode: "upcoming",
    checklistSources: [],
    pcoConfigured: true,
    ...over,
  }) as unknown as StageState;

/** How a list read answers: its rows, an empty list, a 500, or never. */
type Answer = "rows" | "empty" | "fail" | "held";
let types: Answer;
let plans: Answer;
let state: StageState;

const TYPES = [{ id: "st-1", name: "Sunday" }, { id: "st-2", name: "Youth" }];
const PLANS = [{ id: "pl-1", title: "Sunday morning", dates: "Jan 4", past: false }];

function answer(which: Answer, rows: unknown[], reason: string) {
  if (which === "held") return new Promise<never>(() => {});
  if (which === "fail") return reply(500, { error: reason });
  return which === "empty" ? [] : rows;
}

const net = fakeNetwork({
  ...settingsHookReads(),
  "GET /api/state": () => state,
  "GET /api/pco/checklist-sources": { categories: [], teams: [] },
  "GET /api/service-types": () => answer(types, TYPES, "types unreachable"),
  "GET /api/plans?serviceTypeId": () => answer(plans, PLANS, "plans unreachable"),
  "POST /api/allowed-service-types": (req) => (state = { ...state, allowedServiceTypeIds: (req.body as { ids: string[] }).ids }),
});

/** What the network had seen when the test began: the base keeps every test's requests. */
let seen: { sent: Record<string, number>; logs: number };
const ROUTES = ["GET /api/service-types", "GET /api/plans?serviceTypeId"];
beforeEach(() => {
  seen = { sent: Object.fromEntries(ROUTES.map((r) => [r, net.sent(r).length])), logs: net.logs.length };
  types = "rows";
  plans = "rows";
  state = stateOf({});
});

const text = () => document.body.textContent ?? "";
const reads = (route: string) => net.sent(route).length - (seen.sent[route] ?? 0);
const logged = (what: string) => net.logs.slice(seen.logs).filter((l) => l.message.includes(what)).length;

async function mountPlan(over: Partial<StageState> = {}) {
  state = stateOf(over);
  shareStageState(client());
  client().setQueryData(["stage:getState"], state);
  await mountInAct(render, React.createElement(PlanRoute));
}

/** Presses the first button of that name: a failed service type read is said at the picker and
 *  on the card, each with a Retry. */
async function click(name: string) {
  await act(async () => {
    screen.getAllByRole("button", { name })[0]!.click();
  });
}

describe("the service type picker", () => {
  test("before the answer it says neither none nor failed", async () => {
    types = "held";
    await mountPlan();
    assert.doesNotMatch(text(), /No types found|Couldn.t load the service types/);
  });

  test("an empty answer says none", async () => {
    types = "empty";
    await mountPlan();
    await eventually(() => assert.match(text(), /No types found/));
    assert.doesNotMatch(text(), /Couldn.t load/);
  });

  test("a failed read says so with the reason; Retry asks again and the picker comes back", async () => {
    types = "fail";
    await mountPlan();
    await eventually(() => assert.match(text(), /Couldn.t load the service types\./));
    assert.match(text(), /types unreachable/);
    assert.doesNotMatch(text(), /No types found/, "a failed read was called empty");
    const before = reads("GET /api/service-types");
    assert.equal(logged("the service types"), before, "one /log line per failed request");

    types = "rows";
    await click("Retry");
    await eventually(() => assert.doesNotMatch(text(), /Couldn.t load the service types/));
    assert.equal(reads("GET /api/service-types"), before + 1, "Retry did not read again");
    assert.doesNotMatch(text(), /No types found/);
  });

  test("a refresh that fails leaves the picker that is on screen", async () => {
    await mountPlan();
    await eventually(() => assert.equal(reads("GET /api/service-types"), 1));
    await act(async () => {});
    types = "fail";
    await act(async () => {
      await client().refetchQueries({ queryKey: ["stage:listServiceTypes"] });
    });
    assert.equal(reads("GET /api/service-types"), 2);
    // The failure is drawn a moment after the read settles: wait for it to have landed.
    await eventually(() => assert.equal(client().getQueryState(["stage:listServiceTypes"])?.status, "error"));
    await act(settle);
    assert.doesNotMatch(text(), /Couldn.t load the service types|No types found/);
  });

  test("Planning Center switched off after a failure goes back to what it always said", async () => {
    types = "fail";
    await mountPlan();
    await eventually(() => assert.match(text(), /Couldn.t load the service types/));
    await act(async () => {
      state = stateOf({ pcoConfigured: false });
      client().setQueryData(["stage:getState"], state);
    });
    await eventually(() => assert.match(text(), /No types found/));
    assert.doesNotMatch(text(), /Couldn.t load/, "a cached failure was shown for a switched-off integration");
  });

  test("Planning Center not set up reads nothing and says none", async () => {
    await mountPlan({ pcoConfigured: false });
    assert.match(text(), /No types found/);
    assert.equal(reads("GET /api/service-types"), 0);
  });
});

describe("the plan picker", () => {
  test("before the answer it says neither none nor failed", async () => {
    plans = "held";
    await mountPlan();
    assert.doesNotMatch(text(), /No plans found|Couldn.t load the plans/);
  });

  test("an empty answer says none", async () => {
    plans = "empty";
    await mountPlan();
    await eventually(() => assert.match(text(), /No plans found/));
  });

  test("a failed read says so with the reason; Retry asks again and the picker comes back", async () => {
    plans = "fail";
    await mountPlan();
    await eventually(() => assert.match(text(), /Couldn.t load the plans\./));
    assert.match(text(), /plans unreachable/);
    assert.doesNotMatch(text(), /No plans found/, "a failed read was called empty");
    const before = reads("GET /api/plans?serviceTypeId");

    plans = "rows";
    await click("Retry");
    await eventually(() => assert.doesNotMatch(text(), /Couldn.t load the plans/));
    assert.equal(reads("GET /api/plans?serviceTypeId"), before + 1, "Retry did not read again");
    assert.doesNotMatch(text(), /No plans found/);
  });

  test("Planning Center switched off, with a service type still chosen, reads nothing and says none", async () => {
    plans = "fail";
    await mountPlan();
    await eventually(() => assert.match(text(), /Couldn.t load the plans/));
    const before = reads("GET /api/plans?serviceTypeId");
    await act(async () => {
      state = stateOf({ pcoConfigured: false });
      client().setQueryData(["stage:getState"], state);
    });
    await eventually(() => assert.match(text(), /No plans found/));
    assert.doesNotMatch(text(), /Couldn.t load/, "a cached failure was shown for a switched-off integration");
    assert.equal(reads("GET /api/plans?serviceTypeId"), before);
  });

  test("Planning Center not set up, with a service type still chosen, reads nothing and says none", async () => {
    plans = "fail";
    await mountPlan({ pcoConfigured: false });
    await act(settle);
    assert.match(text(), /No plans found/);
    assert.equal(reads("GET /api/plans?serviceTypeId"), 0);
  });

  test("no service type chosen reads no plans and says none", async () => {
    await mountPlan({ serviceTypeId: null });
    assert.match(text(), /No plans found/);
    assert.equal(reads("GET /api/plans?serviceTypeId"), 0);
  });
});

describe("the Active Service Types card", () => {
  const GONE = "99 (not in Planning Center)";
  /** The card's switches as the operator reads them, "label: on or off". */
  const switches = () =>
    screen.queryAllByRole("switch", { name: /^Activate / }).map((s) => `${s.getAttribute("aria-label")!.slice("Activate ".length)}: ${s.getAttribute("aria-checked") === "true" ? "on" : "off"}`);
  /** Every list the card has saved in this test. */
  const saves = () => net.sent("POST /api/allowed-service-types").slice(savedBefore).map((r) => (r.body as { ids: string[] }).ids);
  let savedBefore = 0;
  beforeEach(() => void (savedBefore = net.sent("POST /api/allowed-service-types").length));

  async function toggle(name: string) {
    await act(async () => screen.getByRole("switch", { name: `Activate ${name}` }).click());
  }

  test("a saved type Planning Center no longer lists is a row that is on, and turning it off saves the list without it", async () => {
    await mountPlan({ planMode: "auto", allowedServiceTypeIds: ["st-1", "99"] });
    await eventually(() => assert.deepEqual(switches(), ["Sunday: on", `${GONE}: on`]));
    await toggle(GONE);
    await eventually(() => assert.deepEqual(saves(), [["st-1"]]));
    await eventually(() => assert.deepEqual(switches(), ["Sunday: on"]));
  });

  test("when it is the only one saved, it is the one row that is on, and turning it off makes every type active", async () => {
    await mountPlan({ planMode: "auto", allowedServiceTypeIds: ["99"] });
    await eventually(() => assert.deepEqual(switches(), [`${GONE}: on`]));
    assert.match(text(), /Inactive service types.*2 hidden/);
    await toggle(GONE);
    await eventually(() => assert.deepEqual(saves(), [[]]));
    await eventually(() => assert.deepEqual(switches(), ["Sunday: on", "Youth: on"]));
  });

  test("turning another type off keeps it", async () => {
    await mountPlan({ planMode: "auto", allowedServiceTypeIds: ["st-1", "99"] });
    await eventually(() => assert.equal(switches().length, 2));
    await toggle("Sunday");
    await eventually(() => assert.deepEqual(saves(), [["99"]]));
  });

  test("an answer that lists no types still shows the saved one", async () => {
    types = "empty";
    await mountPlan({ planMode: "auto", allowedServiceTypeIds: ["99"] });
    await eventually(() => assert.deepEqual(switches(), [`${GONE}: on`]));
  });

  test("before the answer, after a failed one, and with Planning Center off, no saved type is called gone", async () => {
    types = "held";
    await mountPlan({ planMode: "auto", allowedServiceTypeIds: ["99"] });
    await act(settle);
    assert.doesNotMatch(text(), /not in Planning Center/, "called gone while the list was loading");

    types = "fail";
    await act(async () => void client().resetQueries({ queryKey: ["stage:listServiceTypes"] }));
    await eventually(() => assert.match(text(), /Couldn.t load the service types/));
    assert.doesNotMatch(text(), /not in Planning Center/, "called gone after a failed read");

    types = "rows";
    await click("Retry");
    await eventually(() => assert.match(text(), /not in Planning Center/));
    await act(async () => {
      state = { ...state, pcoConfigured: false };
      client().setQueryData(["stage:getState"], state);
    });
    await eventually(() => assert.doesNotMatch(text(), /not in Planning Center/, "called gone with Planning Center off"));
  });

  test("a failed read is said on the card, in place of Export; Retry brings both back", async () => {
    types = "fail";
    await mountPlan({ planMode: "auto" });
    await eventually(() => assert.match(text(), /Active Service Types.*Couldn.t load the service types\.types unreachable/));
    assert.equal(screen.queryAllByRole("button", { name: "Export plan…" }).length, 0, "Export was offered with no types to export");
    types = "rows";
    await click("Retry");
    await eventually(() => assert.deepEqual(switches(), ["Sunday: on", "Youth: on"]));
    assert.equal(screen.queryAllByRole("button", { name: "Export plan…" }).length, 1);
  });

  test("Planning Center not set up, draws no card", async () => {
    await mountPlan({ planMode: "auto", pcoConfigured: false, allowedServiceTypeIds: ["99"] });
    await act(settle);
    assert.doesNotMatch(text(), /Active Service Types/);
  });
});

/** The service type the Manual picker shows as chosen, and every one it offers. */
const picker = () => document.querySelector("select")!;
const chosen = () => picker().selectedOptions[0]?.textContent;
const offered = () => [...picker().options].map((o) => o.textContent);

test("the Manual picker marks a chosen type Planning Center no longer lists, once the list is read", async () => {
  await mountPlan({ serviceTypeId: "99" });
  await eventually(() => assert.equal(chosen(), "99 (not in Planning Center)"));
});

test("switching off the chosen type keeps its name in the Manual picker, marked inactive, and leaves the choice as it was", async () => {
  await mountPlan({ serviceTypeId: "st-2", allowedServiceTypeIds: ["st-1", "st-2"] });
  await eventually(() => assert.equal(chosen(), "Youth"));
  await act(async () => screen.getByRole("switch", { name: "Activate Youth" }).click());
  await eventually(() => assert.equal(chosen(), "Youth (inactive)"));
  assert.deepEqual(offered().slice(1), ["Sunday", "Youth (inactive)"]);
  assert.equal(state.serviceTypeId, "st-2");
});

test("a switched-off type that is not the chosen one is not offered, and the chosen one is offered once", async () => {
  await mountPlan({ serviceTypeId: "st-1", allowedServiceTypeIds: ["st-1"] });
  await eventually(() => assert.equal(chosen(), "Sunday"));
  assert.deepEqual(offered().slice(1), ["Sunday"]);
});
