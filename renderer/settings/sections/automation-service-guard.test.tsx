// The "allowed during a service" switch and the rules-list badge over it.
//
// `service.is-not-live` is what refuses a cue while a service is live or about
// to start — automation-conditions.ts, service-guard.ts. This file is the
// wiring: that the switch READS the condition's presence, that flipping it
// writes exactly that condition added or removed with every other condition
// untouched, and that the list row's badge follows the same presence.
//
// NOT unit-tested here, and driven in a browser instead: that the amber badge
// reads as amber and the service-safe one reads quiet. jsdom loads no
// stylesheet, so a colour is not observable in it at all.

import assert from "node:assert/strict";
import { after, beforeEach, describe, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";

import { installRenderDom, settleChain as settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";

import type { Rule } from "@main/types/automation";
import { rule as ruleOf } from "../../test-fixtures/automation-rules.js";

const teardown = installRenderDom();

interface StubCondition {
  id: string;
  params: Record<string, string | number>;
}

const CALL_TRIGGER_ID = "call.by-name";
const GUARD_ID = "service.is-not-live";

const REGISTRY = {
  triggers: [
    {
      id: CALL_TRIGGER_ID,
      label: "Called by name (voice or HTTP)",
      channel: "cue:call",
      params: [
        { key: "name", label: "Command name", type: "string" },
        { key: "says", label: "Spoken as", type: "string", optional: true },
      ],
    },
  ],
  conditions: [
    { id: GUARD_ID, label: "No service is live", params: [] },
    { id: "service.type-is", label: "Service type is", params: [] },
  ],
  actions: [{ id: "log.message", label: "Write a log message", params: [] }],
};

let RULES: Rule[] = [];

const net = fakeNetwork({
  "GET /api/automation/plan-items": { items: [] },
  "GET /api/automation/propresenter-instances": { items: [] },
  "GET /api/automation/propresenter-macros": { items: [] },
  "GET /api/automation/registry": REGISTRY,
  "GET /api/automation/rules": () => ({ rules: RULES.map((r) => ({ ...r, issues: [] })), settings: { simulate: true, disarmed: false } }),
  "GET /api/companion/pairs": { ok: true, pairs: [], buttons: [], customVariables: [] },
  "GET /api/cues/usage": {},
  "GET /api/integrations": { descriptors: [], states: [] },
  "GET /api/messaging": { version: 1, groups: [], quickMessages: [], quickReplies: [] },
  "GET /api/osc/targets": [],
  "GET /api/rosstalk/commands": [],
  "GET /api/rosstalk/targets": { targets: [] },
  "GET /api/state": { pcoConfigured: false, outputs: [] },
  "PATCH /api/automation/rules/rule-1": (req) => {
    RULES = RULES.map((r) => (r.id === "rule-1" ? { ...r, ...(req.body as Partial<Rule>) } : r));
    return { ...RULES.find((r) => r.id === "rule-1"), issues: [] };
  },
});

const { client, render, cleanup, act, fireEvent } = await appProviders();
const { AutomationSection } = await import("./automation-section.js");

/** The page of the latest mount: what the page shows is looked for inside it. */
let page: HTMLElement;
async function mount(): Promise<void> {
  page = render(<AutomationSection />).container;
  await settle();
}

const cue = (over: Partial<Rule> = {}): Rule => ruleOf({
  id: "rule-1",
  name: "Projectors ON",
  enabled: true,
  trigger: { id: CALL_TRIGGER_ID, params: { name: "projectors_on", says: "the projectors" } },
  conditions: [{ id: GUARD_ID, params: {} }],
  action: { id: "log.message", params: { message: "x" } },
  ...over,
});

const badge = (): string => page.querySelector("[data-service-guard]")?.getAttribute("data-service-guard") ?? "none";

/** Every badge in the document, so a pair growing two can be seen. */
const badges = (): string[] =>
  [...document.querySelectorAll("[data-service-guard]")].map(
    (el) => el.getAttribute("data-service-guard") ?? "",
  );

/** Press the rule's row, which opens its editor in a dialog. */
async function openRow() {
  const nameButtons = [...page.querySelectorAll("button")];
  const rowButton = nameButtons.find((b) => b.textContent?.includes("Projectors ON"));
  assert.ok(rowButton, "row button not found");
  await act(async () => {
    fireEvent.click(rowButton!);
  });
  await settle();
}

/** The editor is a dialog drawn outside the page: its switch and its Save are looked for in it. */
const guardSwitch = (): HTMLElement | null =>
  document.querySelector('[data-rule-editor] [aria-label="Allowed during a service"]');
const saveButtonsInEditor = (): HTMLButtonElement[] =>
  [...document.querySelectorAll<HTMLButtonElement>("[data-rule-editor] button")].filter((b) => b.textContent === "Save");

beforeEach(() => {
  RULES = [cue()];
  net.requests.length = 0;
});
after(teardown);

describe("the rules-list badge", () => {
  test("reads 'off' (amber, any time) when the cue has no guard condition", async () => {
    RULES = [cue({ conditions: [] })];
    await mount();
    assert.equal(badge(), "off");
  });

  test("reads 'on' (service-safe) when the cue has the guard condition", async () => {
    RULES = [cue({ conditions: [{ id: GUARD_ID, params: {} }] })];
    await mount();
    assert.equal(badge(), "on");
  });

  test("a PAIR's row carries ONE badge, and it is 'off' if either half is", async () => {
    // The badge used to be on each half's card, which a pair only ever showed
    // when it was expanded — and the halves are not rendered in the list at
    // all now. A pair whose off cue can fire mid-service has to be spottable
    // down a list of two hundred, and one unguarded half is enough: the engine
    // evaluates each half against its own conditions.
    RULES = [
      cue({ id: "rule-on", name: "Projectors ON", trigger: { id: CALL_TRIGGER_ID, params: { name: "projectors_on", says: "the projectors" } } }),
      cue({
        id: "rule-off",
        name: "Projectors OFF",
        conditions: [],
        trigger: { id: CALL_TRIGGER_ID, params: { name: "projectors_off" } },
      }),
    ];
    await mount();
    assert.deepEqual(badges(), ["off"], "a half-guarded pair did not read as any time");

    RULES = [
      cue({ id: "rule-on", name: "Projectors ON", trigger: { id: CALL_TRIGGER_ID, params: { name: "projectors_on", says: "the projectors" } } }),
      cue({ id: "rule-off", name: "Projectors OFF", trigger: { id: CALL_TRIGGER_ID, params: { name: "projectors_off" } } }),
    ];
    cleanup();
    client().clear();
    await settle();
    await mount();
    assert.deepEqual(badges(), ["on"], "a pair guarded on both halves did not read as service-safe");
  });
});

describe("the allowed-during-a-service switch", () => {
  test("is OFF when the rule carries the guard condition", async () => {
    RULES = [cue({ conditions: [{ id: GUARD_ID, params: {} }] })];
    await mount();
    await openRow();
    const el = guardSwitch();
    assert.ok(el, "switch not found");
    assert.equal(el!.getAttribute("aria-checked"), "false");
  });

  test("is ON when the rule carries no guard condition", async () => {
    RULES = [cue({ conditions: [] })];
    await mount();
    await openRow();
    const el = guardSwitch();
    assert.ok(el, "switch not found");
    assert.equal(el!.getAttribute("aria-checked"), "true");
  });

  test("flipping it ON removes the guard condition and leaves others untouched", async () => {
    RULES = [
      cue({
        conditions: [
          { id: "service.type-is", params: { serviceTypeId: "sunday" } },
          { id: GUARD_ID, params: {} },
        ],
      }),
    ];
    await mount();
    await openRow();
    const el = guardSwitch();
    assert.ok(el, "switch not found");
    await act(async () => {
      fireEvent.click(el!);
    });
    await settle();
    // The Save button appears once the draft is dirty.
    const saveButtons = saveButtonsInEditor();
    assert.equal(saveButtons.length, 1, "no Save button after flipping the switch");
    await act(async () => {
      fireEvent.click(saveButtons[0]!);
    });
    await settle();
    const patch = net.sent("PATCH /api/automation/rules/rule-1").at(-1)?.body as { conditions?: StubCondition[] };
    assert.ok(patch.conditions, "no conditions in the saved patch");
    assert.deepEqual(patch.conditions, [{ id: "service.type-is", params: { serviceTypeId: "sunday" } }]);
  });

  test("flipping it OFF (back to guarded) adds exactly the guard condition, once", async () => {
    RULES = [
      cue({
        conditions: [{ id: "service.type-is", params: { serviceTypeId: "sunday" } }],
      }),
    ];
    await mount();
    await openRow();
    const el = guardSwitch();
    assert.ok(el, "switch not found");
    await act(async () => {
      fireEvent.click(el!);
    });
    await settle();
    const saveButtons = saveButtonsInEditor();
    assert.equal(saveButtons.length, 1);
    await act(async () => {
      fireEvent.click(saveButtons[0]!);
    });
    await settle();
    const patch = net.sent("PATCH /api/automation/rules/rule-1").at(-1)?.body as { conditions?: StubCondition[] };
    assert.deepEqual(patch.conditions, [
      { id: "service.type-is", params: { serviceTypeId: "sunday" } },
      { id: GUARD_ID, params: {} },
    ]);
  });

  test("a rule with the guard twice loses BOTH when the switch turns on", async () => {
    RULES = [
      cue({
        conditions: [{ id: GUARD_ID, params: {} }, { id: GUARD_ID, params: {} }],
      }),
    ];
    await mount();
    await openRow();
    const el = guardSwitch();
    await act(async () => {
      fireEvent.click(el!);
    });
    await settle();
    const saveButtons = saveButtonsInEditor();
    await act(async () => {
      fireEvent.click(saveButtons[0]!);
    });
    await settle();
    const patch = net.sent("PATCH /api/automation/rules/rule-1").at(-1)?.body as { conditions?: StubCondition[] };
    assert.deepEqual(patch.conditions, []);
  });
});
