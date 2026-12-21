// The Active Service Types switches on the Plan page.
//
// Two toggles before the server's broadcast lands both used to build from the
// same stale `allowedServiceTypeIds`, so the second save undid the first. A save
// the server refuses must not linger either: the next toggle would send the
// refused change along with the new one.
//
// NOT unit-tested here: that the switches read as on/off (jsdom loads no
// stylesheet) — driven in a browser instead.

import assert from "node:assert/strict";
import { test, after, afterEach } from "node:test";
import { installDom } from "../../test-dom.js";

const teardown = installDom();

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { PlanSection } = await import("./plan-section.js");

afterEach(cleanup);
after(() => {
  cleanup();
  teardown();
});

const TYPES = [
  { id: "A", name: "Alpha" },
  { id: "B", name: "Bravo" },
  { id: "C", name: "Charlie" },
];

function mount(allowed: string[], answer: (ids: string[]) => Promise<boolean>) {
  const sent: string[][] = [];
  const handlers = new Proxy(
    {
      handleSetAllowedServiceTypes: (ids: string[]) => {
        sent.push(ids);
        return answer(ids);
      },
    },
    { get: (t, k) => (k in t ? (t as never)[k] : async () => {}) },
  );
  const stageState = {
    planMode: "auto",
    allowedServiceTypeIds: allowed,
    serviceTypeId: null,
    planTitle: null,
    planDates: null,
    planSwitcherMode: "upcoming",
    checklistSources: [],
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const node = React.createElement(
    QueryClientProvider,
    { client },
    React.createElement(PlanSection, {
      stageState: stageState as never,
      serviceTypes: TYPES as never,
      plans: [],
      isRefreshing: false,
      handlers: handlers as never,
    }),
  );
  return { node, sent, client };
}

const toggle = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole("switch", { name: `Activate ${name}` }));
  });
};

test("two quick toggles both survive: the second builds from the first", async () => {
  const { node, sent, client } = mount([], () => new Promise(() => {}));
  render(node);
  await toggle("Alpha"); // all active -> [B, C]
  await toggle("Bravo"); // must start from [B, C], not from the stale []
  assert.deepEqual(sent, [["B", "C"], ["C"]], "the second toggle was built from the stale list and undid the first");
  client.clear();
});

test("a toggle the server refuses is not sent again with the next one", async () => {
  let n = 0;
  const { node, sent, client } = mount([], async () => ++n > 1);
  render(node);
  await toggle("Alpha"); // refused
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  await toggle("Bravo");
  assert.deepEqual(sent, [["B", "C"], ["A", "C"]], "the refused change rode along with the next one");
  client.clear();
});
