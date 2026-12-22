// The open plan list keeps the operator's scroll position.
//
// The list centres the current plan when it opens, and again when the current
// plan changes. It must not re-centre on any other render: the rundown page
// re-renders every second on its clock, and typing in the paste field re-renders
// too, and either snapping the list back would fight an operator scrolling it.
//
// jsdom lays nothing out, so every offset is 0 and the centring arithmetic
// cannot be checked here; what is counted is WHETHER the list's scrollTop is
// written. How the list looks and where it lands was not checked in a browser.
//
// The built bundle runs the React Compiler, which already caches an inline ref
// callback that captures nothing; this suite runs uncompiled, so it holds the
// component to the behaviour without relying on the compiler.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, settle, unmountAndTeardown } from "../test-dom.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { ServiceCuePlanNav } = await import("./servicecue-plan-nav.js");
const { TooltipProvider } = await import("../components/ui/index.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

function plans(): UpcomingPlan[] {
  return Array.from({ length: 30 }, (_, i) => ({
    serviceTypeId: "st1",
    serviceTypeName: "Weekend",
    planId: String(300 + i),
    title: `Plan ${i}`,
    sortDate: new Date(Date.UTC(2026, 9, 4 + i * 7, 14)).toISOString(),
    dates: `Plan ${i}`,
    isCurrent: i === 10,
  })) as unknown as UpcomingPlan[];
}

function nav(currentPlanId: string) {
  return React.createElement(TooltipProvider, null, React.createElement(ServiceCuePlanNav, {
    serviceTypeId: "st1",
    serviceTypeName: "Weekend",
    plans: plans(),
    plansLoaded: true,
    currentPlanId,
    followedPlanId: "310",
    following: currentPlanId === "310",
    fallbackLabel: null,
    timeZone: "America/Chicago",
    onSelect: () => {},
    onOpenElsewhere: () => {},
  }));
}

/** Open the list and count every write to its scrollTop from here on. */
async function openAndWatch(rerender: (el: React.ReactElement) => void): Promise<{ writes: () => number; rerender: typeof rerender }> {
  const trigger = screen.queryByLabelText("Choose a plan");
  assert.ok(trigger, "the plan button never rendered");
  await act(async () => void fireEvent.click(trigger!));
  for (let i = 0; i < 4; i++) await settle();
  const list = document.querySelector('[role="listbox"]');
  assert.ok(list, "the plan list never opened");
  let writes = 0;
  Object.defineProperty(list, "scrollTop", { configurable: true, get: () => 0, set: () => { writes++; } });
  return { writes: () => writes, rerender };
}

test("a render with nothing changed leaves the open list where the operator scrolled it", async () => {
  const { rerender } = render(nav("310"));
  const w = await openAndWatch(rerender);
  await act(async () => w.rerender(nav("310")));
  await act(async () => w.rerender(nav("310")));
  await settle();
  assert.equal(w.writes(), 0, "the open list was re-centred by a render that changed nothing");
});

test("typing in the paste field leaves the open list where it is", async () => {
  const { rerender } = render(nav("310"));
  const w = await openAndWatch(rerender);
  const field = screen.getByLabelText("Paste a Planning Center plan link");
  await act(async () => void fireEvent.change(field, { target: { value: "h" } }));
  await settle();
  assert.equal(w.writes(), 0, "typing re-centred the open list");
});

test("a change of the current plan centres it again", async () => {
  const { rerender } = render(nav("310"));
  const w = await openAndWatch(rerender);
  await act(async () => w.rerender(nav("315")));
  await settle();
  assert.equal(w.writes(), 1, "the new current plan was not centred");
});
