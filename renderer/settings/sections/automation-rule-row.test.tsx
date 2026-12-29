// The Companion button status ON THE RULES-LIST ROW.
//
// The pill itself is covered in companion-button-status.test.tsx, which renders
// `CueButtonStatus` on its own. That says the component works; it says nothing
// about whether the rules list renders it, and the wiring is one line in
// automation-section.tsx that nothing else touches. A `missing` cue REFUSES to
// press rather than guessing at a coordinate, so this pill is the only warning
// an operator gets — a row that dropped it would look exactly like a healthy
// cue.
//
// Two halves, and both have to hold:
//
//  - a `companion.press` rule whose last reconcile came back `missing` shows
//    the pill in its row,
//  - a rule with any other action shows nothing. A grey pill on every log-message
//    rule in the list is noise, and readFingerprint would happily read a
//    `status` param off an action that has none.
//
// NOT unit-tested here, and driven in a browser instead: that the pill sits
// inside the row's own button (so pressing the warning opens the editor that
// fixes it), that amber reads as amber and red as red, and that a long detail
// truncates instead of pushing Test off the row. jsdom loads no stylesheet and
// reports every offsetHeight as 0, so none of those is observable in it.

import assert from "node:assert/strict";
import { after, beforeEach, describe, test } from "node:test";

import { installRenderDom, settleChain as settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";

import type { Rule } from "@main/types/automation";
import { rule as ruleOf } from "../../test-fixtures/automation-rules.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();

const CALL_TRIGGER_ID = "call.by-name";

/** The registry the section renders its fields from, cut to what it reads. */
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

fakeNetwork({
  "GET /api/automation/registry": REGISTRY,
  "GET /api/automation/rules": () => ({ rules: RULES.map((r) => ({ ...r, issues: [] })), settings: { simulate: true, disarmed: false } }),
  "GET /api/automation/log": { entries: [] },
  "GET /api/automation/plan-items": { items: [] },
  "GET /api/rosstalk/targets": { targets: [] },
  "GET /api/rosstalk/commands": [],
  "GET /api/cues/tokens": { tokens: [] },
  "GET /api/automation/propresenter-instances": {},
  "GET /api/automation/propresenter-macros": {},
  "GET /api/cues/usage": {},
  "GET /api/integrations": {},
  "GET /api/messaging": {},
  "GET /api/osc/targets": {},
  "GET /api/state": {},
});

const { render } = await appProviders();
const { AutomationSection } = await import("./automation-section.js");

/** Drawn, and returned as the page's own element: what it shows is looked for inside it. */
async function mount(): Promise<HTMLElement> {
  const { container } = render(<AutomationSection />);
  await settle();
  return container;
}

/** A cue whose Companion button the last reconcile could not find. */
const missing = (over: Partial<Rule> = {}): Rule => ruleOf({
  id: "rule-1",
  name: "Projectors ON",
  enabled: true,
  trigger: { id: CALL_TRIGGER_ID, params: { name: "projectors_on", says: "the projectors" } },
  action: {
    id: "companion.press",
    params: {
      page: 1,
      row: 0,
      col: 1,
      pageId: "page-one",
      label: "Projectors ON",
      actionIds: "a1",
      status: "missing",
      lastSeenAt: "2026-09-01T09:00:00.000Z",
      movedFrom: "",
    },
  },
  ...over,
});

/** The pill's own status, from its attribute rather than from the node. `where` is the page for "it shows", the whole document for "there is none". */
const pill = (where: ParentNode): string =>
  where.querySelector("[data-cue-button-status]")?.getAttribute("data-cue-button-status") ?? "none";

/** Everything the pill's wrapper says, as one string. */
const pillText = (page: HTMLElement): string => page.querySelector("[data-cue-button-status]")?.textContent?.trim() ?? "";

beforeEach(() => {
  RULES = [missing()];
});
after(teardown);

describe("the rules list row", () => {
  test("shows the button-missing pill for a cue whose button is gone", async () => {
    const page = await mount();
    assert.equal(pill(page), "button missing");
    assert.match(pillText(page), /button missing/);
    // And it names the button, because "missing" alone is not actionable.
    assert.match(pillText(page), /Projectors ON is no longer on Companion page 1/);
  });

  test("shows the moved pill, with where it went", async () => {
    RULES = [
      missing({
        action: {
          id: "companion.press",
          params: {
            page: 1,
            row: 4,
            col: 6,
            pageId: "page-one",
            label: "Projectors ON",
            actionIds: "a1",
            status: "moved",
            lastSeenAt: "2026-09-09T13:00:00.000Z",
            movedFrom: "p1 r0 c1",
          },
        },
      }),
    ];
    const page = await mount();
    assert.equal(pill(page), "moved");
    assert.match(pillText(page), /r0c1 → r4c6/);
  });

  test("shows NOTHING for a rule whose action is not a Companion press", async () => {
    // The params are a whole fingerprint of a missing button, only under another action id.
    RULES = [missing({ action: { id: "log.message", params: { ...missing().action.params, message: "x" } } })];
    await mount();
    // readFingerprint would read these happily, so the guard is on the action id,
    // not on the shape of what the params hold.
    assert.equal(pill(document), "none", "a non-Companion rule got a Companion pill");
  });

  test("shows nothing for a press rule that has never been reconciled", async () => {
    RULES = [
      missing({
        action: { id: "companion.press", params: { page: 1, row: 0, col: 1, label: "Projectors ON" } },
      }),
    ];
    await mount();
    assert.equal(pill(document), "none", "an upgraded install got a pill on every cue");
  });
});
