// The Search tab, wired into automation-section.tsx.
//
// rule-search.test.ts covers the matching logic in isolation; this file is
// only the wiring — that the one box filters the rendered rows across every list,
// that the match count and the "Nothing matches" empty state track it, and that
// clearing the field puts the hint back. Each of the fields the spec calls out
// (command name, says, former name, Companion button label, and the screens a
// command is used on) gets one test here so a search box that stopped reading one
// of them would go red.

import assert from "node:assert/strict";
import { after, beforeEach, describe, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";

import { installRenderDom, settleChain as settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";

import type { Rule } from "@main/types/automation";
import { rule as ruleOf } from "../../test-fixtures/automation-rules.js";

const teardown = installRenderDom();

const CALL_TRIGGER_ID = "call.by-name";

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
  conditions: [],
  actions: [
    { id: "companion.press", label: "Press a Companion button", params: [] },
    { id: "log.message", label: "Write a log message", params: [] },
  ],
};

let RULES: Rule[] = [];
/** What GET /api/cues/usage answers with. */
let USAGE: Record<string, { viewId: string; viewName: string; objectId: string; label: string; home: boolean }[]> = {};

fakeNetwork({
  "GET /api/automation/plan-items": { items: [] },
  "GET /api/automation/propresenter-instances": { items: [] },
  "GET /api/automation/propresenter-macros": { items: [] },
  "GET /api/automation/registry": REGISTRY,
  "GET /api/automation/rules": () => ({ rules: RULES.map((r) => ({ ...r, issues: [] })), settings: { simulate: true, disarmed: false } }),
  "GET /api/cues/usage": () => USAGE,
  "GET /api/integrations": { descriptors: [], states: [] },
  "GET /api/messaging": { version: 1, groups: [], quickMessages: [], quickReplies: [] },
  "GET /api/osc/targets": [],
  "GET /api/rosstalk/commands": [],
  "GET /api/rosstalk/targets": { targets: [] },
  "GET /api/state": { pcoConfigured: false, outputs: [] },
});

const { render, act, fireEvent } = await appProviders();
const { AutomationSection } = await import("./automation-section.js");

/** The page of the latest mount: what the page shows is looked for inside it, and "none" anywhere in the document. */
let page: HTMLElement;
async function mount(tab: "commands" | "rules" | "search" = "search"): Promise<void> {
  page = render(<AutomationSection tab={tab} />).container;
  await settle();
}

const searchField = (): HTMLInputElement => page.querySelector('[aria-label="Search automation"]') as HTMLInputElement;

async function type(text: string) {
  await act(async () => {
    fireEvent.change(searchField(), { target: { value: text } });
  });
  await settle();
}

/** The rule-name text on every row in `where`, in order. */
const ruleNamesIn = (where: ParentNode): string[] =>
  [...where.querySelectorAll("[data-rule-name]")].map((el) => el.getAttribute("data-rule-name") ?? "");
const visibleRuleNames = (): string[] => ruleNamesIn(page);

const countTextIn = (where: ParentNode): string => where.querySelector("[data-rule-search-count]")?.textContent ?? "";

const cue = (over: Partial<Rule> = {}): Rule => ruleOf({
  id: over.id ?? "rule-1",
  name: over.name ?? "Rule",
  enabled: true,
  trigger: { id: CALL_TRIGGER_ID, params: { name: "cue_name", says: "" } },
  action: { id: "log.message", params: {} },
  ...over,
});

beforeEach(() => {
  USAGE = {
    projectors_on: [{ viewId: "v1", viewName: "Booth console", objectId: "o1", label: "Big red one", home: false }],
  };
  RULES = [
    cue({ id: "r1", name: "Projectors ON", trigger: { id: CALL_TRIGGER_ID, params: { name: "projectors_on", says: "the projectors" } } }),
    cue({ id: "r2", name: "Foyer TVs OFF", trigger: { id: CALL_TRIGGER_ID, params: { name: "foyer_tvs_off", says: "the foyer screens" } } }),
    cue({
      id: "r3",
      name: "House Lights",
      trigger: { id: CALL_TRIGGER_ID, params: { name: "house_lights_on", says: "house lights", aliases: "stage_wash" } },
    }),
    cue({
      id: "r4",
      name: "Spot cue",
      trigger: { id: CALL_TRIGGER_ID, params: { name: "spot_go", says: "" } },
      action: { id: "companion.press", params: { label: "Stage Left Spot", page: 1, row: 0, col: 1 } },
    }),
    {
      id: "r5",
      name: "Wake displays at 6:00",
      enabled: true,
      trigger: { id: "schedule.weekly", params: {} },
      conditions: [],
      action: { id: "log.message", params: {} },
      cooldownSec: 0,
      oncePerService: false,
    },
    cue({
      id: "r6",
      name: "Shutter",
      trigger: { id: CALL_TRIGGER_ID, params: { name: "btn_shutter" } },
      ownedBy: { viewId: "v2", objectId: "o9" },
    } as Partial<Rule>),
  ];
});
after(teardown);

describe("the Search tab", () => {
  test("with no query, no row shows and no count is shown, only what the box matches", async () => {
    await mount();
    assert.equal(ruleNamesIn(document).length, 0);
    assert.equal(countTextIn(document), "");
    assert.match(page.textContent ?? "", /Matches command names/);
  });

  test("filters by the command name", async () => {
    await mount();
    await type("foyer_tvs_off");
    assert.deepEqual(visibleRuleNames(), ["Foyer TVs OFF"]);
  });

  test("filters by 'says'", async () => {
    await mount();
    // Words that are in the spoken name and in no rule's name or command name.
    await type("foyer screens");
    assert.deepEqual(visibleRuleNames(), ["Foyer TVs OFF"]);
  });

  test("filters by a former name (alias)", async () => {
    await mount();
    await type("stage_wash");
    assert.deepEqual(visibleRuleNames(), ["House Lights"]);
  });

  test("filters by a Companion button label", async () => {
    await mount();
    await type("Stage Left Spot");
    assert.deepEqual(visibleRuleNames(), ["Spot cue"]);
  });

  test("finds a command by the screen it is used on", async () => {
    await mount();
    await type("booth console");
    assert.deepEqual(visibleRuleNames(), ["Projectors ON"]);
  });

  test("finds a command by the label of a Button that names it", async () => {
    await mount();
    await type("big red");
    assert.deepEqual(visibleRuleNames(), ["Projectors ON"]);
  });

  test("searches across every list, each under its own heading", async () => {
    await mount();
    await type("wake");
    assert.deepEqual(visibleRuleNames(), ["Wake displays at 6:00"]);
    assert.deepEqual([...document.querySelectorAll("[data-owned-rule]")].length, 0);
    await type("shutter");
    assert.equal(page.querySelectorAll("[data-owned-rule]").length, 1);
    assert.match(page.textContent ?? "", /Belongs to a button/);
  });

  test("shows the match count while a search is active", async () => {
    await mount();
    await type("foyer");
    assert.equal(countTextIn(page), "1 match of 6 rules");
  });

  test("shows 'Nothing matches' for a query that hits nothing", async () => {
    await mount();
    await type("nothing-here-at-all");
    assert.equal(ruleNamesIn(document).length, 0);
    assert.match(page.textContent ?? "", /Nothing matches/);
  });

  test("clearing the field takes the rows away again", async () => {
    await mount();
    await type("foyer");
    assert.equal(visibleRuleNames().length, 1);
    await type("");
    assert.equal(ruleNamesIn(document).length, 0);
    assert.equal(countTextIn(document), "");
  });
});
