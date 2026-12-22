// The rule editor's "forced off" flow: a save that finds issues stores the
// rule OFF (automation-routes.ts's forcedOff()), and the dialog offers to turn
// it back on once every field is fixed.
//
// The bug this guards: the offer applied unconditionally — "if forcedOff and
// no issues, send enabled:true" — with no regard for what the Enabled switch
// on screen actually read. An operator who explicitly switched a broken rule
// off, or a rule that was never on in the first place (every automatic rule is
// created off), got enabled behind their back the moment the field was fixed and Save
// was pressed again. Reverting either `onDraft.enabled`/`offDraft.enabled`
// gate in save(), or the matching `onWillReenable`/`offWillReenable` gate on
// the footer, turns the tests below red.
//
// A cue PAIR has the same shape twice over — one gate for the ON half's patch,
// one for the OFF half's — and each half's switch is independent: the ON half
// being left on says nothing about what the operator wants for the OFF half.
// The pair describe block below exercises the OFF half's gate the same way the
// single-rule tests exercise the ON half's.
//
// Driven through the REAL RuleEditorDialog against a stub fetch that computes
// issues with the real ruleIssues (automation-routes.ts's own PATCH logic,
// faithfully: a bare enabled:true patch over issues is refused with 409;
// anything else saves with enabled forced to false while issues remain).

import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { eventually, installRenderDom, settle } from "../../test-dom.js";
import { ruleIssues, type RuleStepsLike } from "@main/services/automation-param-validation";
import type { ParamDef } from "@main/types/automation";
import type { OptionSources } from "./automation-option-sources.js";

import type { Rule } from "@main/types/automation";
import { rule as ruleOf } from "../../test-fixtures/automation-rules.js";

const teardown = installRenderDom();

const REGISTRY = {
  triggers: [
    {
      id: "pco.item-reached",
      label: "Plan reaches an item",
      channel: "pco:live",
      params: [{ key: "title", label: "Item title contains", type: "string" }] as ParamDef[],
    },
  ],
  conditions: [] as { id: string; label: string; params: ParamDef[] }[],
  actions: [
    { id: "log.message", label: "Write a log message", params: [{ key: "message", label: "Message", type: "string" }] as ParamDef[] },
  ],
};
const lookup = (kind: "trigger" | "condition" | "action", id: string) => {
  const list = kind === "trigger" ? REGISTRY.triggers : kind === "condition" ? REGISTRY.conditions : REGISTRY.actions;
  const s = list.find((x) => x.id === id);
  return s ? { label: s.label, params: s.params } : null;
};

// Keyed by id, so a pair's two halves — two rules, two ids — are told apart
// by the stub the same way the real server tells them apart: by the id in the
// PATCH path, never by which one the test happened to touch last.
let RULES: Record<string, Rule> = {};
let calls: { id: string; body: Record<string, unknown> }[] = [];

(globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
  const method = init?.method ?? "GET";
  if (method === "PATCH") {
    // automation-routes.ts's real PATCH logic, faithfully: a candidate is the
    // server's current record merged with the patch, re-validated, and a bare
    // "turn it on" over issues is the one refusal — everything else saves,
    // forced off while issues remain.
    const id = String(input).split("/").pop()!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ id, body });
    const server = RULES[id];
    const candidate = { ...server, ...body } as unknown as RuleStepsLike;
    const issues = ruleIssues(candidate, lookup);
    const onlyAsksToEnable = body.enabled === true && Object.keys(body).length === 1;
    if (issues.length > 0 && onlyAsksToEnable) {
      const e = { error: "This rule needs setup before it can be turned on", code: "invalid-params", issues };
      return { ok: false, status: 409, statusText: "Conflict", json: async () => e, text: async () => JSON.stringify(e) };
    }
    const patch = issues.length > 0 ? { ...body, enabled: false } : body;
    Object.assign(server, patch);
    const answered = { ...server, issues: ruleIssues(server as unknown as RuleStepsLike, lookup) };
    return { ok: true, status: 200, json: async () => answered, text: async () => JSON.stringify(answered) };
  }
  const body: unknown = {};
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
};

/** Every PATCH body sent for one id, in the order it was sent. */
function patchesFor(id: string): Record<string, unknown>[] {
  return calls.filter((c) => c.id === id).map((c) => c.body);
}

const { render, cleanup, act, fireEvent, within } = await import("@testing-library/react");
const React = (await import("react")).default;
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider } = await import("../../components/ui/tooltip-provider.js");
const { RuleEditorDialog } = await import("./rule-editor-dialog.js");
const { tooltipTextOf } = await import("./baptisms/rebuild-button-test-helpers.js");

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(RuleEditorDialog, {
          target: { kind: "rule", rule: structuredClone(RULES.r1) },
          onClose: () => {},
          registry: REGISTRY,
          optionSources: {} as OptionSources,
          customVariables: [],
          appSources: [],
          pvpLayers: [],
          inferredFor: () => null,
          onChanged: () => {},
        }),
      ),
    ),
  );
  await settle();
}

async function mountPair() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(RuleEditorDialog, {
          target: {
            kind: "pair",
            pair: {
              base: "doors",
              name: "Doors",
              onName: "Doors on",
              offName: "Doors off",
              hidden: false,
              on: { ...structuredClone(RULES.on1), issues: ruleIssues(RULES.on1 as unknown as RuleStepsLike, lookup) },
              off: { ...structuredClone(RULES.off1), issues: ruleIssues(RULES.off1 as unknown as RuleStepsLike, lookup) },
            },
            toggle: false,
            cueState: null,
          },
          onClose: () => {},
          registry: REGISTRY,
          optionSources: {} as OptionSources,
          customVariables: [],
          appSources: [],
          pvpLayers: [],
          inferredFor: () => null,
          onChanged: () => {},
        }),
      ),
    ),
  );
  await settle();
}

const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!;
const enabledSwitch = () => document.querySelector('[aria-label="Rule enabled"]') as HTMLElement;
const titleInput = () =>
  [...document.querySelectorAll("label")].find((l) => l.textContent?.includes("Item title contains"))!.querySelector("input")!;
async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
  await settle();
}
/** Press Save, and wait for the PATCH it sends to have reached the server. What
 *  the save did to the rule is read only after that: "it stayed off" is
 *  meaningless before the save that might have turned it on has happened. */
async function save() {
  const before = calls.length;
  await click(button("Save"));
  await eventually(() => assert.ok(calls.length > before, "Save sent nothing"));
  await settle();
}

beforeEach(() => {
  calls = [];
});
afterEach(async () => {
  cleanup();
  await settle();
});
after(() => teardown());

const base = (enabled: boolean): Rule => ruleOf({
  id: "r1",
  name: "Doors cue",
  enabled,
  trigger: { id: "pco.item-reached", params: {} }, // title missing — an issue
  action: { id: "log.message", params: { message: "hi" } },
  cooldownSec: 30,
});

const pairHalf = (id: string, title: string): Rule => ruleOf({
  id,
  name: id,
  enabled: true,
  trigger: { id: "pco.item-reached", params: title ? { title } : {} }, // blank title — an issue
  action: { id: "log.message", params: { message: "hi" } },
  cooldownSec: 30,
});

describe("a save that turned the rule off over an issue", () => {
  test("A: enabled with an issue; forced off; operator switches Enabled OFF, fixes the field, saves — it must stay off", async () => {
    RULES = { r1: base(true) };
    await mount();
    await save();
    assert.equal(RULES.r1.enabled, false, "first save should have been forced off");

    await click(enabledSwitch());
    await eventually(() => assert.equal(enabledSwitch().getAttribute("aria-checked"), "false", "switch should now show OFF"));
    await act(async () => {
      fireEvent.change(titleInput(), { target: { value: "Doors" } });
    });
    await settle();
    await save();

    assert.equal(RULES.r1.enabled, false, "the operator switched it OFF and the save turned it back ON");
    const last = patchesFor("r1").at(-1);
    assert.equal(last?.enabled, false, `the second save's patch must ask for OFF, not re-add enabled:true, got ${JSON.stringify(last)}`);
  });

  test("B: OFF as New cue creates an automatic rule, with an issue; operator never touches Enabled; saves twice — it must stay off", async () => {
    RULES = { r1: base(false) };
    await mount();
    await save();
    await eventually(() => assert.equal(enabledSwitch().getAttribute("aria-checked"), "false"));

    await act(async () => {
      fireEvent.change(titleInput(), { target: { value: "Doors" } });
    });
    await settle();
    assert.equal(
      (document.body.textContent ?? "").includes("Save to turn it back on"),
      false,
      "the footer promised to re-enable a rule that was never on",
    );
    await save();

    assert.equal(RULES.r1.enabled, false, "a rule that was never on, with its switch showing OFF, was enabled by the save");
    const last = patchesFor("r1").at(-1);
    assert.equal(
      last?.enabled,
      undefined,
      `a half never touched must not gain an enabled key at all, got ${JSON.stringify(last)}`,
    );
  });

  test("control: switch stays ON throughout — the fixed field DOES turn it back on", async () => {
    RULES = { r1: base(true) };
    await mount();
    await save();
    assert.equal(RULES.r1.enabled, false, "first save should have been forced off");
    await eventually(() => assert.equal(enabledSwitch().getAttribute("aria-checked"), "true", "the switch itself still reads ON"));

    await act(async () => {
      fireEvent.change(titleInput(), { target: { value: "Doors" } });
    });
    await settle();
    await eventually(() => assert.equal((document.body.textContent ?? "").includes("Save to turn it back on"), true, "the footer must offer to re-enable when the switch still reads on"));
    await save();

    assert.equal(RULES.r1.enabled, true, "a switch left ON, once its field is fixed, must turn back on");
  });
});

describe("a pair whose OFF half was forced off over its own issue", () => {
  test("operator switches the OFF half off, fixes it, saves — it must stay off", async () => {
    // The ON half has no issue and is never touched; only the OFF half's
    // trigger is missing its title. Isolates the OFF half's own gate from the
    // ON half's — the two are independent `if`s in save().
    RULES = { on1: pairHalf("on1", "Doors"), off1: pairHalf("off1", "") };
    await mountPair();

    await save();
    assert.equal(RULES.off1.enabled, false, "the off half with an issue should have been forced off");
    assert.equal(RULES.on1.enabled, true, "the on half had no issue and must be unaffected");

    await click(button("Turn off · Doors off"));
    await eventually(() => assert.equal(
      enabledSwitch().getAttribute("aria-checked"),
      "true",
      "the off half's own switch still reads ON after the forced-off save",
    ));
    await click(enabledSwitch());
    await eventually(() => assert.equal(enabledSwitch().getAttribute("aria-checked"), "false", "operator switched the off half OFF"));
    await act(async () => {
      fireEvent.change(titleInput(), { target: { value: "Doors" } });
    });
    await settle();
    await save();

    assert.equal(RULES.off1.enabled, false, "the operator switched the off half OFF and the save turned it back ON");
    const last = patchesFor("off1").at(-1);
    assert.equal(
      last?.enabled,
      false,
      `the off half's patch must ask for OFF, not re-add enabled:true, got ${JSON.stringify(last)}`,
    );
  });
});

describe("a pair whose OFF half was forced off, switch left ON", () => {
  test("the OFF half's own re-enable: field fixed, Save, the OFF rule turns back on", async () => {
    RULES = { on1: pairHalf("on1", "Doors"), off1: pairHalf("off1", "") };
    await mountPair();
    await save();
    assert.equal(RULES.off1.enabled, false, "the off half with an issue should have been forced off");

    await click(button("Turn off · Doors off"));
    await eventually(() => assert.equal(enabledSwitch().getAttribute("aria-checked"), "true", "the off half's switch still reads ON"));
    await act(async () => {
      fireEvent.change(titleInput(), { target: { value: "Doors" } });
    });
    await settle();
    await eventually(() => assert.equal((document.body.textContent ?? "").includes("Save to turn it back on"), true));
    await save();

    assert.equal(RULES.off1.enabled, true, "a switch left ON, once its field is fixed, must turn the OFF half back on");
  });
});

describe("the fields outside the rule's steps", () => {
  // The Cooldown row is a <label> whose first control is its hint button, so
  // the label names the hint and the number field beside it is left unnamed.
  test("Cooldown is named, hint and all", async () => {
    RULES = { r1: base(true) };
    await mount();
    assert.ok(within(document.body).getByRole("textbox", { name: "Cooldown" }));
  });
});

// A save that leaves the dialog open (it found an issue, so the rule was saved
// turned off) must move what the next save diffs against to what it wrote.
// Otherwise a field edited A to B, saved, then edited back to A reads as
// unchanged against the open-time value, the patch leaves it out, and the
// server keeps B while the box reads A. A scalar (name) and a step param (the
// action's message) take different paths through changesOnly, so both.
describe("a save that stays open, then a field edited back to its first value", () => {
  const labelled = (text: string) =>
    [...document.querySelectorAll("label")].find((l) => (l.textContent ?? "").startsWith(text))!.querySelector("input")!;
  async function type(el: HTMLInputElement, value: string) {
    await act(async () => {
      fireEvent.change(el, { target: { value } });
    });
    await settle();
  }

  test("the second save carries the first value back to the server", async () => {
    RULES = { r1: base(true) };
    await mount();
    await type(labelled("Name"), "Doors B");
    await type(labelled("Message"), "bye");
    await save();
    assert.equal(RULES.r1.name, "Doors B", "the first save did not write the name");
    assert.equal(button("Save") !== undefined, true, "the dialog closed over a save with an issue");

    await type(labelled("Name"), "Doors cue");
    await type(labelled("Message"), "hi");
    await type(titleInput(), "Doors");
    await save();

    const last = patchesFor("r1").at(-1) ?? {};
    assert.equal(last.name, "Doors cue", `the name edited back to its first value was left out of the patch: ${JSON.stringify(last)}`);
    assert.equal(RULES.r1.name, "Doors cue", "the server kept the name the box no longer shows");
    const message = (RULES.r1.action.params as Record<string, unknown>).message;
    assert.equal(message, "hi", "the server kept the message the box no longer shows");
  });

  test("a pair's ON half: the second save carries the first value back", async () => {
    // The OFF half's issue is what keeps the dialog open over the first save.
    RULES = { on1: pairHalf("on1", "Doors"), off1: pairHalf("off1", "") };
    await mountPair();
    await type(labelled("Message"), "bye");
    await save();
    assert.equal((RULES.on1.action.params as Record<string, unknown>).message, "bye", "the first save did not write the ON half");

    await type(labelled("Message"), "hi");
    await save();
    const message = (RULES.on1.action.params as Record<string, unknown>).message;
    assert.equal(message, "hi", `the ON half kept the message the box no longer shows: ${JSON.stringify(patchesFor("on1").at(-1))}`);
  });
});

// Test runs the rule the SERVER holds. While the draft differs from it, Test
// would fire the old version at real equipment under a toast that reads as if
// it fired what is on screen, so it waits for a save, and says so.
describe("Test while the draft has unsaved changes", () => {
  const testButton = () => button("Test") ?? button("Test turn on");
  const messageInput = () =>
    [...document.querySelectorAll("label")].find((l) => (l.textContent ?? "").startsWith("Message"))!.querySelector("input")!;
  async function type(el: HTMLInputElement, value: string) {
    await act(async () => {
      fireEvent.change(el, { target: { value } });
    });
    await settle();
  }

  test("an edit disables Test with its reason; a save that stays open enables it again", async () => {
    RULES = { r1: base(true) };
    await mount();
    assert.equal(testButton().disabled, false, "Test was disabled before anything was edited");

    await type(messageInput(), "bye");
    assert.equal(testButton().disabled, true, "Test stayed enabled over an unsaved edit");
    assert.equal(await tooltipTextOf(testButton()), "Save to test the changes");

    await type(messageInput(), "hi");
    assert.equal(testButton().disabled, false, "an edit put back by hand still reads as unsaved");

    await type(messageInput(), "bye");
    await save(); // the missing title keeps the dialog open
    assert.equal(testButton().disabled, false, "Test stayed disabled after the change was saved");
  });

  test("a pair opens with Test enabled", async () => {
    RULES = { on1: pairHalf("on1", "Doors"), off1: pairHalf("off1", "Doors") };
    await mountPair();
    assert.equal(testButton().disabled, false, "a pair nobody has edited opened with Test disabled");
  });
});
