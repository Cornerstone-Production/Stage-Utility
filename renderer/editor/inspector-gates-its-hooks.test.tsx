// The Inspector opens a channel or makes a read only for the object type that
// draws it.
//
// It used to call eight live-data hooks unconditionally, so selecting a plain
// text box subscribed the editor to Smaart, ProVideoPlayer, the people counter,
// the charger bays, OSC, the ProPresenter instances and the integration list, and
// read the wireless channels and the plan rundown. The server keeps its poll at
// full rate while ANY client subscribes to a source, so an open inspector cost the
// building device traffic for fields nobody was looking at.
//
// Subscriptions are read from the body of the client's /api/events/subscribe
// report, not from the EventSource: api.ts attaches a cache listener for every
// hydrated channel on its own, deliberately unreported (layout-data-reads.test.tsx
// has the same note). Reads are read from the network's request log by path.
//
// Each row below is an object type and the sources it draws. EVERY source is
// checked on EVERY row, so a gate that turns a source off for the wrong type, or
// turns everything off, fails the row that uses it, and a gate that is missing
// fails every row that does not.
//
// NOT unit-tested: the mergeChannels memo on the transcript strip. It changes how
// often a pure function runs, never what it returns, and a render count is not
// something jsdom can speak for under the React Compiler the build uses.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import type { LayoutObject, LayoutObjectConfig } from "@main/types/views.js";
import { installRenderDom, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, act } = await import("@testing-library/react");
const React = await import("react");
const { Inspector } = await import("./inspector.js");
const { LAYOUT_OBJECTS } = await import("../main/layout-objects.js");
const { DEFAULT_STAGE_STATE } = await import("../main/test-render-ctx.js");
const { TooltipProvider } = await import("../components/ui/index.js");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(async () => {
  cleanup();
  await settle();
  await resetClientCaches();
});

/** What each gated hook costs: the request it makes and the channel it holds. */
const SOURCES = {
  chargerBays: { read: "/api/integrations/wireless/chargers", channel: "wireless:chargers" },
  spl: { read: "/api/spl/metrics", channel: "spl:metrics" },
  wirelessChannels: { read: "/api/integrations/wireless/channels", channel: null },
  pvp: { read: "/api/pvp/status", channel: "pvp:status" },
  peopleCount: { read: "/api/people/count", channel: "people:count" },
  oscTargets: { read: "/api/osc/targets", channel: "osc:targets-changed" },
  planItems: { read: "/api/pco/plan-items", channel: null },
  propInstances: { read: "/api/propresenter/instances", channel: "propresenter:instances" },
  integrations: { read: "/api/integrations", channel: "integrations:state-changed" },
} as const;
type Source = keyof typeof SOURCES;

/** The object types, the config each is selected with beyond its default, and the sources it draws. */
const ROWS: { type: string; config?: object; uses: Source[] }[] = [
  { type: "text", uses: [] },
  { type: "clock", uses: [] },
  { type: "charger-battery", uses: ["chargerBays"] },
  { type: "spl-meter", uses: ["spl"] },
  { type: "wireless-channel", uses: ["wirelessChannels"] },
  { type: "pvp-layers", uses: ["pvp"] },
  { type: "pvp-now", uses: ["pvp"] },
  { type: "home-pvp-now", uses: ["pvp"] },
  { type: "people-counter", uses: ["peopleCount"] },
  { type: "osc-button", uses: ["oscTargets"] },
  { type: "service-order", uses: ["planItems"] },
  { type: "integration-status", uses: ["integrations"] },
  // A ProPresenter widget readConfig leaves alone, so the registry arm of the gate
  // is held on its own: pp-timer below reaches the gate as a Timer.
  { type: "slide-progress", uses: ["propInstances"] },
  // The legacy pp-timer, read as a Timer, and the Timer only while its source is ProPresenter.
  { type: "pp-timer", uses: ["propInstances"] },
  { type: "timer", config: { source: "propresenter" }, uses: ["propInstances"] },
  { type: "timer", uses: [] },
];

/** What an idle server answers for each source in SOURCES, and for the state every page reads. */
const net = fakeNetwork({
  "GET /api/state": DEFAULT_STAGE_STATE,
  "GET /api/integrations/wireless/chargers": [],
  "GET /api/spl/metrics": { connected: false, apiVersion: null, meters: {}, rev: 0 },
  "GET /api/integrations/wireless/channels": [],
  "GET /api/pvp/status": { connected: false, layers: [], sampledAt: null, imageDurationSec: null },
  "GET /api/people/count": { connected: false, updatedAt: null, total: { attendance: null, occupancy: null }, zones: [], rev: 0 },
  "GET /api/osc/targets": [],
  "GET /api/pco/plan-items": { planId: null, items: [], noteCategories: [] },
  "GET /api/propresenter/instances": { list: [], status: {}, conn: {} },
  "GET /api/integrations": { descriptors: [], states: [] },
});

beforeEach(() => {
  net.requests.length = 0;
});

/** Every path read, query stripped, in order. The client's own reports and log lines are not reads. */
const reads = (): string[] => net.requests.filter((r) => r.route !== "POST /api/events/subscribe" && r.route !== "POST /api/log/client").map((r) => r.path);
/** Each channel set the client reported, oldest first. */
const reports = (): string[][] => net.sent("POST /api/events/subscribe").map((r) => (r.body as { channels: string[] }).channels);

async function mountInspector(type: string, config: object = {}) {
  const spec = LAYOUT_OBJECTS[type as keyof typeof LAYOUT_OBJECTS];
  assert.ok(spec, `${type} is not a registered object type`);
  const o = {
    id: "o1", x: 0.1, y: 0.1, w: 0.5, h: 0.5, z: 0,
    config: { ...spec.config(), ...config } as LayoutObjectConfig,
    style: spec.style(),
  } as LayoutObject;
  const noop = () => {};
  await act(async () => {
    render(
      React.createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }) },
        React.createElement(
          TooltipProvider,
          null,
          React.createElement(Inspector, {
            o, viewId: "v1", viewName: "Test", draftObjects: [], canvas: { width: 1920, height: 1080, background: null },
            parentW: 1920, parentH: 1080, nested: false, locked: false,
            onGeom: noop, onStyle: noop, onResetLook: noop, onReorder: noop, onDuplicate: noop, onRemove: noop,
            onReparentOut: noop, onToggleLock: noop, onSaveGroup: noop, onSnapToGrid: noop, onBound: noop, onConfig: noop,
          }),
        ),
      ),
    );
  });
  await settle();
  await settle();
  // The report is debounced 200 ms after the channel set last changed.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 230));
  });
  assert.ok(reports().length > 0, "the client never reported its channels, so nothing below would mean anything");
  return new Set(reports().at(-1));
}

describe("the Inspector opens only what the selected object type draws", () => {
  for (const row of ROWS) {
    const label = row.type + (row.config ? ` ${JSON.stringify(row.config)}` : "");
    test(`${label}: ${row.uses.length ? `draws ${row.uses.join(", ")} and nothing else` : "draws no live source"}`, async () => {
      const channels = await mountInspector(row.type, row.config);
      const wrong: string[] = [];
      for (const [name, s] of Object.entries(SOURCES) as [Source, (typeof SOURCES)[Source]][]) {
        const wanted = row.uses.includes(name);
        const read = reads().includes(s.read);
        const held = s.channel !== null && channels.has(s.channel);
        if (read !== wanted) wrong.push(`${name}: ${wanted ? "NOT read" : "read"} ${s.read}`);
        if (s.channel !== null && held !== wanted) wrong.push(`${name}: ${wanted ? "NOT subscribed to" : "subscribed to"} ${s.channel}`);
      }
      assert.deepEqual(wrong, [], `${label} selected:\n  ${wrong.join("\n  ")}`);
    });
  }
});
