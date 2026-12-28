// The ServiceCue layout editor: what its Under the title row offers, and the ground
// its preview draws the rundown on.
//
// Both are things that render, keep every other test green, and are wrong:
//
//   the Time signature toggle  delete one line of UNDER_TITLE and the toggle is gone
//                              from the editor while the rundown, the spec and
//                              their tests all still work — there was simply no
//                              way left to turn the time signature off
//   the preview's kiosk ground the preview sits in the LIGHT app, where
//                              `--color-fg-strong` resolves to #000 unless
//                              `.kiosk-surface` re-declares it, so notes drew
//                              black on the near-black panel
//
// Driven through the real section with the network stood in for. NOTHING BELOW PASSES A DOM
// NODE AS AN ASSERT OPERAND — see servicecue-section-reads.test.tsx.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { installRenderDom, settle, unmountAndTeardown, resetClientCaches } from "../../test-dom.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";
import type { PublishSettingsDTO } from "@main/types/servicecue-publish-status";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, screen, cleanup, fireEvent } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const React = await import("react");
const { ServiceCueSection } = await import("./servicecue-section.js");
const { TooltipProvider } = await import("../../components/ui/index.js");

after(() => unmountAndTeardown(cleanup, teardown));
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
  items: [
    { id: "i1", title: "Opening song", itemType: "song", lengthSec: 300, sequence: 0, notesByCategory: { Audio: "Kick up" }, description: null },
  ],
  noteCategories: ["Audio"],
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

function stubFetch(t: TestContext, rundown: ServiceCueRundownDTO = RUNDOWN): void {
  fakeNetwork(
    {
      "GET /api/state": { ...DEFAULT_STAGE_STATE, pcoConfigured: true },
      "GET /api/service-types": [{ id: "st1", name: "Weekend" }],
      "GET /api/servicecue/layouts": [{ id: "svl1", name: "Audio", order: 0, columnRoles: ["r1"] }],
      "GET /api/servicecue/config": { serviceTypeIds: ["st1"] },
      "GET /api/servicecue/publish": PUBLISH,
      "GET /api/servicecue/roles": [{ id: "r1", name: "Sound", members: ["Audio"] }],
      "GET /api/servicecue/note-categories?serviceTypeId": ["Audio"],
      "GET /api/servicecue/rundown?serviceTypeId": rundown,
    },
    t,
  );
}

async function mountOpen(): Promise<void> {
  render(React.createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }) }, React.createElement(TooltipProvider, null, React.createElement(ServiceCueSection))));
  for (let i = 0; i < 4; i++) await settle();
  fireEvent.click(screen.getByRole("button", { name: /^Audio,/ }));
  await settle();
  await settle();
}

test("Under the title offers a Time signature toggle, on for a layout saved without it", async (t) => {
  stubFetch(t);
  await mountOpen();
  // The toggles in the order the row draws them: the time signature sits with the
  // other two pieces of song meta, between BPM and Arrangement.
  const toggles = screen.getAllByRole("button").filter((b) => b.hasAttribute("aria-pressed") && !b.hasAttribute("data-grip"));
  const labels = toggles.map((b) => b.textContent ?? "");
  const at = (name: string) => labels.indexOf(name);
  assert.ok(at("Time signature") > -1, `no Time signature toggle in: ${JSON.stringify(labels)}`);
  assert.ok(at("BPM") < at("Time signature") && at("Time signature") < at("Arrangement"), JSON.stringify(labels));
  // The layout has no showMeter field at all: shown.
  assert.equal(toggles[at("Time signature")].getAttribute("aria-pressed"), "true");
});

test("the layout preview draws the rundown on a kiosk ground", async (t) => {
  stubFetch(t);
  await mountOpen();
  const table = document.querySelector("table");
  assert.equal(!!table, true, "the preview drew no rundown table");
  assert.equal(!!table?.closest(".kiosk-surface"), true, "the preview is off the kiosk ground: department notes draw #000 in the light app");
});

test("the preview draws Clock at a card's width, as the Columns row says, where a narrow rundown would drop it", async (t) => {
  // A rundown under 1024px wide drops the Clock column first. The editor's preview is
  // that narrow inside its card, so a layout with Clock on previewed without one.
  // jsdom measures nothing: the observer reports the card's width.
  const g = globalThis as unknown as { ResizeObserver?: unknown };
  const real = g.ResizeObserver;
  g.ResizeObserver = class {
    constructor(private cb: (e: { contentRect: { width: number } }[]) => void) {}
    observe() { this.cb([{ contentRect: { width: 880 } }]); }
    unobserve() {}
    disconnect() {}
  };
  // A plan with a service time, which is what gives the Clock column times to show.
  stubFetch(t, { ...RUNDOWN, serviceTimes: ["2026-11-15T15:00:00Z"] });
  try {
    await mountOpen();
    const heads = [...document.querySelectorAll("[data-preview] th")].map((th) => th.textContent ?? "");
    assert.equal(heads.includes("Clock"), true, `the preview left out the Clock its layout shows: ${JSON.stringify(heads)}`);
  } finally {
    g.ResizeObserver = real;
  }
});
