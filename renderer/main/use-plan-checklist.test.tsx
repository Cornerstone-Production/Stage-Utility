// One checklist behind every widget that draws one, and a failed read that says so.
//
// Two properties, both of which used to be false while every test passed:
//
// 1. TWO MOUNTED CHECKLISTS ARE ONE LIST. The rows lived in each hook's own
//    useState, so a page carrying the Home card and the layout object held two
//    copies that never spoke again after the first tick. notes-objects.tsx tells
//    the reader the opposite in as many words.
//
// 2. A FAILED READ IS NOT AN EMPTY PLAN. The catch invented
//    `{ rows: [], unconfigured: false }` — a DTO asserting this plan legitimately
//    has no rows — so with Planning Center unreachable the object drew "No plan
//    notes chosen — Settings, Plan" and sent the operator to fix a setting that
//    was already correct.
//
// Every id and every row below is INVENTED. This is a public repository.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { eventually, installDom, unmountAndTeardown } from "../test-dom.js";
import { captureClientLog } from "../test-log-capture.js";

const teardown = installDom();

/** jsdom ships no EventSource, and useStageState subscribes to one. */
(globalThis as unknown as { EventSource: unknown }).EventSource = class {
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {}
};

const PLAN_ID = "plan-alpha";
const OTHER_PLAN = "plan-bravo";
/** The plan the stubbed server is on: what /api/state and the checklist read say. */
let serverPlan = PLAN_ID;

/** Rows as the server would answer them. */
let checklistRowsOnServer = [
  { key: "prod:batteries", text: "Wireless batteries fresh", done: false },
  { key: "prod:co2", text: "CO2 tank hooked up", done: false },
];
/** Set to fail the checklist read — Planning Center unreachable. */
let checklistFails = false;
/** Row keys whose TICK fails, the write half of the same outage. */
const tickFails = new Set<string>();
/** Held until released, so two ticks can genuinely overlap in flight. */
let holdTick: Promise<void> | null = null;
/** Held until released, so a read can land while a tick is still in flight. */
let holdRead: Promise<void> | null = null;
/** Every checklist:get the page issued, so "one read for the page" is countable. */
let checklistReads = 0;

(globalThis as unknown as { fetch: unknown }).fetch = async (url: string, init?: RequestInit) => {
  const ok = (payload: unknown) =>
    ({ ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) });

  if (url.includes("/api/state")) return ok({ planId: serverPlan, hourCycle: "24h", accentColor: null });

  if (url.includes("/api/pco/checklist/tick")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as { key: string; done: boolean };
    if (holdTick) await holdTick;
    if (tickFails.has(body.key)) {
      return { ok: false, status: 502, json: async () => ({ error: "save failed" }), text: async () => '{"error":"save failed"}' };
    }
    checklistRowsOnServer = checklistRowsOnServer.map((r) =>
      r.key === body.key ? { ...r, done: body.done } : r,
    );
    return ok({ planId: PLAN_ID, rows: checklistRowsOnServer, unconfigured: false });
  }

  if (url.includes("/api/pco/checklist")) {
    checklistReads++;
    if (holdRead) await holdRead;
    if (checklistFails) {
      return { ok: false, status: 502, json: async () => ({ error: "planning center unreachable" }), text: async () => '{"error":"planning center unreachable"}' };
    }
    return ok({ planId: serverPlan, rows: checklistRowsOnServer, unconfigured: false });
  }

  return ok({});
};

const { render, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { usePlanChecklist, __resetForTests } = await import("./use-plan-checklist.js");
const stage = await import("./use-stage-state.js");

/** The mount fetch settles through several macrotasks before the rows land. */
const settled = async () => {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
};

after(() => unmountAndTeardown(cleanup, teardown));

beforeEach(() => {
  cleanup();
  __resetForTests();
  stage.__resetForTests();
  checklistFails = false;
  checklistReads = 0;
  tickFails.clear();
  holdTick = null;
  holdRead = null;
  serverPlan = PLAN_ID;
  checklistRowsOnServer = [
    { key: "prod:batteries", text: "Wireless batteries fresh", done: false },
    { key: "prod:co2", text: "CO2 tank hooked up", done: false },
  ];
});

afterEach(async () => {
  cleanup();
  await settled();
});

/** One widget: its rows, and a button per row that ticks it. */
function Widget({ name }: { name: string }) {
  const { rows, error, toggle } = usePlanChecklist();
  return React.createElement(
    "div",
    { "data-widget": name },
    React.createElement("span", { "data-error": name }, error ?? ""),
    ...rows.map((r) =>
      React.createElement(
        "button",
        {
          key: r.key,
          type: "button",
          "data-row": `${name}:${r.key}`,
          onClick: () => void toggle(r.key, !r.done),
        },
        r.done ? "done" : "todo",
      ),
    ),
  );
}

const row = (name: string, key: string) =>
  document.querySelector(`[data-row="${name}:${key}"]`) as HTMLElement | null;

describe("one list behind every widget", () => {
  test("a tick on one checklist moves the other one on the same page", async () => {
    // THE GUARD. Two hooks, one store. With the rows in per-consumer useState the
    // second widget holds "todo" for the life of the page — and neither widget
    // can tell, because each is internally consistent.
    render(
      React.createElement(
        "div",
        null,
        React.createElement(Widget, { key: "a", name: "home" }),
        React.createElement(Widget, { key: "b", name: "object" }),
      ),
    );
    await settled();

    assert.equal(row("home", "prod:co2")?.textContent, "todo", "the rows never arrived");
    assert.equal(row("object", "prod:co2")?.textContent, "todo");

    fireEvent.click(row("home", "prod:co2") as HTMLElement);
    await settled();

    assert.equal(row("home", "prod:co2")?.textContent, "done", "the tick did not land at all");
    assert.equal(
      row("object", "prod:co2")?.textContent,
      "done",
      "the second checklist kept the old value — there are two stores, not one",
    );
  });

  test("THE GUARD: a row keyed like an Object.prototype member is not read as ticked", async () => {
    // `r.key in pending` walked the prototype, so with ANY tick in flight a row
    // keyed "constructor" took Object's constructor function as its `done`.
    checklistRowsOnServer = [
      { key: "constructor", text: "Row with a hostile key", done: false },
      { key: "__proto__", text: "Row with a hostile key too", done: false },
      { key: "prod:co2", text: "CO2 tank hooked up", done: false },
    ];
    let releaseTick: () => void = () => {};
    holdTick = new Promise<void>((r) => { releaseTick = r; });
    render(React.createElement(Widget, { name: "home" }));
    await settled();

    fireEvent.click(row("home", "prod:co2") as HTMLElement);
    await settled();

    assert.equal(row("home", "prod:co2")?.textContent, "done", "the tick in flight is not showing");
    assert.equal(row("home", "constructor")?.textContent, "todo", "an inherited member was read as a pending tick");
    assert.equal(row("home", "__proto__")?.textContent, "todo", "an inherited member was read as a pending tick");
    releaseTick();
    await settled();
  });

  test("THE GUARD: a failed tick snaps its row back, even with another tick in flight", async () => {
    // The optimistic value is keyed per ROW; the sequence that decides which
    // answer wins must be too. With one counter for the whole store, ticking a
    // second row bumps it, and when the FIRST row's save comes back its cleanup
    // sees a newer sequence and never removes its own optimistic value. The
    // toast then says the save failed while the box stays ticked for the life of
    // the page — "an operator whose tick was silently kept locally does not
    // know", which this hook's header says the optimism must never produce.
    //
    // Both writes are held open so they genuinely overlap, which is the whole
    // case: released in the order they were started, so the first is the one
    // whose cleanup runs against the second's sequence.
    tickFails.add("prod:co2");
    let release!: () => void;
    holdTick = new Promise<void>((r) => { release = r; });

    render(React.createElement(Widget, { name: "object" }));
    await settled();

    fireEvent.click(row("object", "prod:co2") as HTMLElement);
    fireEvent.click(row("object", "prod:batteries") as HTMLElement);
    release();
    await settled();

    assert.equal(
      row("object", "prod:co2")?.textContent,
      "todo",
      "a tick that the server refused stayed ticked on screen",
    );
    assert.equal(
      row("object", "prod:batteries")?.textContent,
      "done",
      "the tick that did save was rolled back with the one that did not",
    );
  });

  // A tick in flight is not answered by a read, so a read for the SAME plan must
  // keep it, and a read for ANOTHER plan must not: row keys come from the note
  // text, so a weekly row has the same key next week and plan B's read would show
  // plan A's unsaved tick. The reads below are reached the only way a second read
  // of one plan can happen: a read for another plan fails, leaving `error` set, and
  // the page comes back to the first plan.
  const showing = () => document.querySelector('[data-testid="co2"]')?.textContent;
  const reload = () => act(async () => { await stage.reloadStageState(); });

  function TickNow() {
    const { rows, toggle } = usePlanChecklist();
    return React.createElement(
      "div",
      null,
      React.createElement("button", { "data-testid": "tick", onClick: () => void toggle("prod:co2", true) }, "tick"),
      React.createElement("span", { "data-testid": "co2" }, rows.find((r) => r.key === "prod:co2")?.done ? "done" : "todo"),
    );
  }

  /** Plan A loaded, then a failed read for plan B leaves `error` set, then the tick
   *  is sent and held, and the page returns to plan A with its read held open. */
  async function backToPlanAWithTickInFlight(readFails: boolean): Promise<{ releaseRead: () => void; releaseTick: () => void }> {
    render(React.createElement(TickNow));
    await settled();
    checklistFails = true;
    serverPlan = OTHER_PLAN;
    await reload();
    await settled();
    let releaseTick!: () => void;
    holdTick = new Promise<void>((r) => { releaseTick = r; });
    fireEvent.click(document.querySelector('[data-testid="tick"]') as HTMLElement);
    let releaseRead!: () => void;
    holdRead = new Promise<void>((r) => { releaseRead = r; });
    checklistFails = readFails;
    serverPlan = PLAN_ID;
    await reload();
    await settled(); // plan A's second read is in flight
    return { releaseRead, releaseTick };
  }

  test("THE GUARD: a read of the same plan landing during a tick does not un-tick the box", async () => {
    const { releaseRead, releaseTick } = await backToPlanAWithTickInFlight(false);
    releaseRead();
    await settled();
    assert.equal(showing(), "done", "the read's answer un-ticked a box whose tick was still in flight");
    releaseTick();
    await settled();
    assert.equal(showing(), "done", "the tick's own answer did not land");
  });

  test("THE GUARD: a FAILED read of the same plan during a tick does not un-tick the box", async () => {
    const { releaseRead, releaseTick } = await backToPlanAWithTickInFlight(true);
    releaseRead();
    await settled();
    assert.equal(showing(), "done", "a failed read un-ticked a box whose tick was still in flight");
    releaseTick();
    await settled();
  });

  test("THE GUARD: another plan's read does not show this plan's tick in flight", async () => {
    render(React.createElement(TickNow));
    await settled();
    let releaseTick!: () => void;
    holdTick = new Promise<void>((r) => { releaseTick = r; });
    fireEvent.click(document.querySelector('[data-testid="tick"]') as HTMLElement);
    serverPlan = OTHER_PLAN;
    await reload();
    await settled();
    assert.equal(showing(), "todo", "plan B showed plan A's unsaved tick, because both have a row with the same key");
    releaseTick();
    await settled();
  });

  test("a page of many widgets issues ONE read, not one each", async () => {
    // A nine-tile producer multiview asked Planning Center nine times for the
    // same list. Exact, not a ceiling: the point is that the count does not
    // follow the number of tiles.
    render(
      React.createElement(
        "div",
        null,
        ...["a", "b", "c", "d", "e"].map((n) => React.createElement(Widget, { key: n, name: n })),
      ),
    );
    await settled();
    assert.equal(checklistReads, 1, `five widgets issued ${checklistReads} reads`);
  });
});

describe("a failed read is not an empty plan", () => {
  test("THE GUARD: it reports the failure rather than inventing zero rows", async () => {
    // The catch used to publish `{ planId, rows: [], unconfigured: false }`,
    // which neither rethrows nor returns the failure — it asserts that this plan
    // legitimately has nothing on it. The operator was then told to choose plan
    // notes they had already chosen.
    checklistFails = true;
    const log = captureClientLog();
    render(React.createElement(Widget, { name: "object" }));
    await settled();
    log.restore();
    // The same failure is on /log, where the operator debugging it reads.
    await eventually(() => assert.ok(log.lines.some((l) => l.tag === "plan-checklist" && l.message === "could not read the plan's notes: planning center unreachable"), `not on /log: ${JSON.stringify(log.lines)}`));

    const shown = document.querySelector('[data-error="object"]')?.textContent ?? "";
    assert.notEqual(shown, "", "a failed read looked exactly like a plan with no notes on it");
    assert.equal(document.querySelectorAll('[data-row^="object:"]').length, 0, "rows appeared out of a failure");
  });

  test("and a read that simply has no rows reports no failure", async () => {
    // The other half: an empty plan is a real, ordinary answer and must not be
    // dressed up as an outage.
    checklistRowsOnServer = [];
    render(React.createElement(Widget, { name: "object" }));
    await settled();
    assert.equal(document.querySelector('[data-error="object"]')?.textContent, "");
  });
});

describe("a failed read is tried again while its consumers stay mounted", () => {
  /** setTimeout with the 60 s retry held back, so the test fires it by hand. Every
   *  other delay (settled()'s 10 ms waits, React's own) runs for real. */
  function holdRetryTimer() {
    const realSetTimeout = globalThis.setTimeout;
    const held: (() => void)[] = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms === 60_000) {
        held.push(fn);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(fn, ms, ...rest);
    }) as typeof setTimeout;
    return { held, restore: () => void (globalThis.setTimeout = realSetTimeout) };
  }

  test("THE GUARD: a read that failed is retried, and the error clears when it answers", async () => {
    // Retry-on-next-mount only helps a surface that mounts late. A wall that booted
    // while Planning Center was unreachable stays mounted all week, so the error
    // note sat on it until somebody reloaded the page.
    const timers = holdRetryTimer();
    try {
      checklistFails = true;
      render(React.createElement(Widget, { name: "object" }));
      await settled();
      assert.equal(checklistReads, 1);
      assert.notEqual(document.querySelector('[data-error="object"]')?.textContent, "", "the failure never showed");
      assert.equal(timers.held.length, 1, "no 60 s retry was scheduled after the failed read");

      checklistFails = false;
      await act(async () => timers.held[0]());
      await settled();
      assert.equal(checklistReads, 2, "the retry did not read");
      assert.equal(document.querySelector('[data-error="object"]')?.textContent, "", "the error outlived a read that answered");
      assert.equal(document.querySelectorAll('[data-row^="object:"]').length, 2, "the rows never arrived");
    } finally {
      timers.restore();
    }
  });

  test("with nothing mounted any more, the retry reads nothing", async () => {
    const timers = holdRetryTimer();
    try {
      checklistFails = true;
      render(React.createElement(Widget, { name: "object" }));
      await settled();
      cleanup();
      await act(async () => timers.held[0]());
      await settled();
      assert.equal(checklistReads, 1, "a retry read for a page nobody is showing");
    } finally {
      timers.restore();
    }
  });
});
