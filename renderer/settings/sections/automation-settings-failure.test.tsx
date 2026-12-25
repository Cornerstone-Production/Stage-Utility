// Simulate and Disarm all write through one setSettings. A refused or unreachable write
// used to be an unhandled rejection: no toast, no log line, and the switch stayed where
// the operator left it. Now it toasts, logs a tagged line, and re-reads the settings.
//
// Nothing below passes a DOM node as an assert operand.

import assert from "node:assert/strict";
import { after, afterEach, describe, test } from "node:test";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";

import { installRenderDom, settleChain as settle } from "../../test-dom.js";

const teardown = installRenderDom();

let FAIL_SETTINGS = true;
const REGISTRY = { triggers: [], conditions: [], actions: [] };

const net = fakeNetwork({
  "GET /api/automation/plan-items": { items: [] },
  "GET /api/automation/propresenter-instances": { items: [] },
  "GET /api/automation/propresenter-macros": { items: [] },
  "GET /api/automation/registry": REGISTRY,
  "GET /api/automation/rules": { rules: [], settings: { simulate: false, disarmed: false } },
  "GET /api/cues/usage": {},
  "GET /api/integrations": { descriptors: [], states: [] },
  "GET /api/messaging": { version: 1, groups: [], quickMessages: [], quickReplies: [] },
  "GET /api/osc/targets": [],
  "GET /api/rosstalk/commands": [],
  "GET /api/rosstalk/targets": { targets: [] },
  "GET /api/state": { pcoConfigured: false, outputs: [] },
  "POST /api/automation/settings": () => FAIL_SETTINGS ? reply(500, { error: "disk full" }) : {},
});

const { render, cleanup, fireEvent, screen } = await import("@testing-library/react");
const React = (await import("react")).default;
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider, Toaster } = await import("../../components/ui/index.js");
const { AutomationSection } = await import("./automation-section.js");

let client: InstanceType<typeof QueryClient> | null = null;

async function mount() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(TooltipProvider, null, React.createElement(AutomationSection, { tab: "rules" }), React.createElement(Toaster)),
    ),
  );
  await settle();
}

const toasts = (): string => [...document.querySelectorAll(".text-footnote")].map((e) => e.textContent ?? "").join(" | ");
const ruleReads = () => net.sent("GET /api/automation/rules").length;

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

describe("a refused settings write", () => {
  for (const [name, press, toastRe, key] of [
    ["Disarm all", () => fireEvent.click(screen.getByRole("button", { name: /Disarm all/ })), /Could not change the disarm switch: disk full/, "disarmed"],
    ["Simulate", () => fireEvent.click(screen.getByLabelText("Simulate mode")), /Could not change Simulate mode: disk full/, "simulate"],
  ] as const) {
    test(`${name} toasts, logs a tagged line and re-reads`, async () => {
      FAIL_SETTINGS = true;
      net.requests.length = 0;
      await mount();
      const readsBefore = ruleReads();
      press();
      await settle();
      assert.match(toasts(), toastRe);
      const line = net.logs[0];
      assert.ok(line, "nothing reached /log");
      assert.equal(line.tag, "automation");
      assert.match(line.message, new RegExp(`${key}.*disk full`));
      assert.ok(ruleReads() > readsBefore, "the switches were not re-read");
    });
  }
});
