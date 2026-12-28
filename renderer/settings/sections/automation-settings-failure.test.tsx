// Simulate and Disarm all write through one setSettings. A refused or unreachable write
// used to be an unhandled rejection: no toast, no log line, and the switch stayed where
// the operator left it. Now it toasts, logs a tagged line, and re-reads the settings.

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";

import { installRenderDom, settleChain as settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";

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

const { render, fireEvent, within } = await appProviders();
const { AutomationSection } = await import("./automation-section.js");

async function mount(): Promise<HTMLElement> {
  const { container } = render(<AutomationSection tab="rules" />);
  await settle();
  return container;
}

const toasts = (): string => [...document.querySelectorAll(".text-footnote")].map((e) => e.textContent ?? "").join(" | ");
const ruleReads = () => net.sent("GET /api/automation/rules").length;

after(teardown);

describe("a refused settings write", () => {
  for (const [name, press, toastRe, key] of [
    ["Disarm all", (page: HTMLElement) => fireEvent.click(within(page).getByRole("button", { name: /Disarm all/ })), /Could not change the disarm switch: disk full/, "disarmed"],
    ["Simulate", (page: HTMLElement) => fireEvent.click(within(page).getByLabelText("Simulate mode")), /Could not change Simulate mode: disk full/, "simulate"],
  ] as const) {
    test(`${name} toasts, logs a tagged line and re-reads`, async () => {
      FAIL_SETTINGS = true;
      net.requests.length = 0;
      const page = await mount();
      const readsBefore = ruleReads();
      press(page);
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
