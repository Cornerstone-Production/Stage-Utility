// The Activity tab's log: what its header says, and what a push costs.
//
// The server keeps up to 500 entries and the page draws 60, so the header counts
// what is drawn ("60 recent", not "500 recent"). Every log push carries the newest
// 50; the page adds what is new to the list it holds and does not read the 500
// again. A push it cannot place (it never saw the entry the push starts from) is
// read again, since building the list from it would drop rows.
//
// Every name below is INVENTED. NOTHING BELOW PASSES A DOM NODE AS AN ASSERT
// OPERAND (see test-dom.ts).

import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { eventually, installRenderDom, resetClientCaches, settle } from "../../test-dom.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

interface Entry {
  at: string;
  ruleName: string;
  triggerId: string;
  actionId: string;
  outcome: "fired";
  detail: string;
}
/** Entry n is the nth most recent when listed newest first: a higher n is older. */
const entry = (n: number): Entry => ({
  at: new Date(Date.UTC(2026, 0, 1, 12, 0, 0) - n * 1000).toISOString(),
  ruleName: `Rule ${n}`,
  triggerId: "call.by-name",
  actionId: "log.message",
  outcome: "fired",
  detail: `ran ${n}`,
});
const newest = (count: number, from = 0): Entry[] => Array.from({ length: count }, (_, i) => entry(from + i));

let SERVER: Entry[] = [];

const net = fakeNetwork({
  "GET /api/automation/log": () => ({ entries: SERVER }),
  "GET /api/automation/registry": { triggers: [], conditions: [], actions: [] },
  "GET /api/automation/rules": { rules: [], settings: { simulate: false, disarmed: false } },
  "GET /api/cues/tokens": { tokens: [] },
  // Read whichever tab is open.
  "GET /api/automation/plan-items": {},
  "GET /api/automation/propresenter-instances": {},
  "GET /api/automation/propresenter-macros": {},
  "GET /api/cues/usage": {},
  "GET /api/integrations": {},
  "GET /api/messaging": {},
  "GET /api/osc/targets": {},
  "GET /api/rosstalk/commands": {},
  "GET /api/rosstalk/targets": {},
  "GET /api/state": {},
});
const logReads = (): number => net.sent("GET /api/automation/log").length;

const { render, cleanup, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider } = await import("../../components/ui/tooltip-provider.js");
const { AutomationSection } = await import("./automation-section.js");

let client: InstanceType<typeof QueryClient> | null = null;
async function mount() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(TooltipProvider, null, React.createElement(AutomationSection, { tab: "activity" })),
    ),
  );
  for (let i = 0; i < 4; i++) await settle();
}
const push = (entries: Entry[]) =>
  act(async () => {
    FakeEventSource.last!.push("automation:log", { entries });
    await settle();
  });
const header = () => document.querySelector("[data-automation-activity] p")?.textContent ?? "";
const rows = () => [...document.querySelectorAll("[data-automation-activity] .border-b")].map((r) => r.textContent ?? "");

beforeEach(async () => {
  SERVER = [];
  net.requests.length = 0;
  await resetClientCaches();
});
afterEach(async () => {
  cleanup();
  client?.clear();
  await settle();
});
after(async () => {
  cleanup();
  await settle();
  teardown();
});

describe("the activity log", () => {
  test("the header counts the rows drawn, not the entries the server holds", async () => {
    SERVER = newest(100);
    await mount();
    assert.equal(rows().length, 60);
    assert.equal(header(), "60 recent");
  });

  test("a push adds its new entry at the top, and the list stays at 60, without reading the log again", async () => {
    SERVER = newest(100);
    await mount();
    assert.equal(logReads(), 1);
    // One more entry has happened: the push carries it and the 49 before it.
    await push([entry(-1), ...newest(49)]);
    assert.equal(logReads(), 1, "a push read all of the log again");
    assert.equal(rows().length, 60);
    assert.match(rows()[0]!, /Rule -1/);
    assert.match(rows()[1]!, /Rule 0/);
    assert.match(rows()[59]!, /Rule 58/, "the oldest drawn row did not move down");
  });

  test("a push the page already has changes nothing", async () => {
    SERVER = newest(5);
    await mount();
    await push(newest(5));
    assert.equal(logReads(), 1);
    assert.equal(rows().length, 5);
    assert.equal(header(), "5 recent");
  });

  test("a push that cannot be placed reads the log again", async () => {
    SERVER = newest(5);
    await mount();
    // 60 entries have happened since: the push no longer holds what the page shows.
    SERVER = newest(60, -60);
    await push(newest(50, -60));
    await eventually(() => assert.equal(logReads(), 2));
    await eventually(() => assert.match(rows()[0]!, /Rule -60/));
  });

  test("a cleared log empties the list", async () => {
    SERVER = newest(5);
    await mount();
    SERVER = [];
    await push([]);
    assert.equal(rows().length, 0);
    assert.equal(logReads(), 1);
  });
});
