// advanced-timezone.test.tsx — Settings → Advanced → General: the Time zone picker.
//
// Its options are the browser's own zone list, and a browser's list can lack a
// zone the server accepted (most omit "UTC"). The stored zone then matched no
// option and Select drew it as "UTC · not found", which reads as a broken
// setting. The stored zone is always one of the options.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND: node:assert inspects
// `actual` to build its message, and inspecting a live jsdom element does not
// finish in any useful time.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { eventually, installRenderDom, unmountAndTeardown } from "../../test-dom.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import type { SectionHandlers } from "../types.js";

const teardown = installRenderDom();

const { render, screen, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { AdvancedSection } = await import("./advanced-section.js");
const { TooltipProvider } = await import("../../components/ui/index.js");

// The General tab also reads the update status and the host names; neither is what this tests.
fakeNetwork({
  "GET /api/update/lock": { active: false, reasons: [] },
  "GET /api/update/status": {
    isGitRepo: false,
    branch: null,
    tracks: ["beta", "main"],
    version: "9.9.9",
    currentSha: null,
    currentDate: null,
    behind: 0,
    behindUserFacing: 0,
    latestSha: null,
    latestDate: null,
    changelog: [],
    lastCheckedAt: null,
    phase: "idle",
    step: null,
    restartPending: false,
    lastResult: null,
    error: null,
    canUpdate: false,
    selfRecovers: false,
  },
  "GET /api/security/host-names": { enforce: false, automatic: [], accepted: [], waiting: [], dismissed: [] },
});

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

test("a stored zone the browser does not list is offered as itself, not as not found", async () => {
  const intl = Intl as unknown as { supportedValuesOf?: (k: string) => string[] };
  const real = intl.supportedValuesOf;
  // A non-empty list without the stored zone. An empty one would take the
  // fallback list, which names UTC anyway.
  intl.supportedValuesOf = () => ["America/Chicago", "Europe/London"];
  try {
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0, retry: false } } });
    render(
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(
          TooltipProvider,
          null,
          React.createElement(AdvancedSection, {
            tab: "general",
            stageState: { timezone: "UTC", hostTimezone: "America/Chicago", hourCycle: "24h" } as unknown as StageState,
            updateStatus: null,
            handlers: {} as unknown as SectionHandlers,
          }),
        ),
      ),
    );
    const shown = await eventually(() => {
      const select = screen.getByRole("combobox", { name: "Time zone" }) as HTMLSelectElement;
      return select.selectedOptions[0]?.textContent ?? "NOTHING SELECTED";
    });
    assert.equal(shown, "UTC", `the stored zone UTC is drawn as "${shown}"`);
  } finally {
    intl.supportedValuesOf = real;
  }
});
