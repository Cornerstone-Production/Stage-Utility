// "Used on" chips and "Belongs to a button", on the Commands tab.
//
// What is guarded, and why each is a bug rather than a nicety:
//
//  - A COMMAND THAT NOTHING USES SAYS SO, and one whose usage has not been read
//    says nothing at all. "nothing yet" over a usage that simply is not in is a
//    claim the page cannot back, and it is what a failed read would otherwise draw.
//  - A PAIR IS USED BY ITS BASE. A Button stores the pair's base, so a pair
//    looked up by `projectors_on` alone would read "nothing yet" over a Button
//    that sits on three consoles.
//  - A RULE A BUTTON MADE FOR ITSELF IS NOT IN THE COMMAND LIST. It is under
//    Belongs to a button, collapsed, where a removed Button is marked and the
//    row offers Delete: a rule is never deleted for the operator, so the row is
//    the only place its Button's absence is said.
//  - LIST IT WITH THE OTHER COMMANDS RELEASES THE RULE (`ownedBy: null`), and
//    nothing else changes on it.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND — see
// automation-rule-row.test.tsx for why.

import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";

import { installRenderDom, settleChain as settle } from "../../test-dom.js";

import type { Rule } from "@main/types/automation";
import { rule as ruleOf } from "../../test-fixtures/automation-rules.js";

const teardown = installRenderDom();

type Use = { viewId: string; viewName: string; objectId: string; label: string; home: boolean };

const CALL = "call.by-name";
const REGISTRY = {
  triggers: [{ id: CALL, label: "Called by name (voice or HTTP)", channel: "cue:call", params: [{ key: "name", label: "Command name", type: "string" }] }],
  conditions: [],
  actions: [
    { id: "companion.press", label: "Press a Companion button", params: [] },
    { id: "log.message", label: "Write a log message", params: [] },
  ],
};

// ownerMissing is computed by the rules list route, never stored, so it is not on Rule.
let RULES: (Rule & { ownerMissing?: boolean })[] = [];
let USAGE: Record<string, Use[]> | "fail" = {};
/** Answer every automation write with a 500. */
let FAIL_WRITES = false;

const net = fakeNetwork({
  "DELETE /api/automation/rules/rule-btn_shutter": () => {
    if (FAIL_WRITES) return reply(500, { error: "write refused" });
    RULES = RULES.filter((r) => r.id !== "rule-btn_shutter");
    return {};
  },
  "GET /api/automation/plan-items": { items: [] },
  "GET /api/automation/propresenter-instances": { items: [] },
  "GET /api/automation/propresenter-macros": { items: [] },
  "GET /api/automation/registry": REGISTRY,
  "GET /api/automation/rules": () => ({ rules: RULES.map((r) => ({ ...r, issues: [] })), settings: { simulate: true, disarmed: false } }),
  "GET /api/companion/pairs": { ok: true, pairs: [], buttons: [], customVariables: [] },
  "GET /api/cues/usage": () => USAGE === "fail" ? reply(503, { error: "views.json could not be read" }) : USAGE,
  "GET /api/integrations": { descriptors: [], states: [] },
  "GET /api/messaging": { version: 1, groups: [], quickMessages: [], quickReplies: [] },
  "GET /api/osc/targets": [],
  "GET /api/rosstalk/commands": [],
  "GET /api/rosstalk/targets": { targets: [] },
  "GET /api/state": { pcoConfigured: false, outputs: [] },
  "PATCH /api/automation/rules/rule-btn_shutter": () => FAIL_WRITES
    ? reply(500, { error: "write refused" })
    : { ...RULES.find((r) => r.id === "rule-btn_shutter"), issues: [] },
});
const writes = () => net.requests.filter((r) => r.method !== "GET" && r.path.startsWith("/api/automation/"));

const { render, cleanup, act, fireEvent } = await import("@testing-library/react");
const React = (await import("react")).default;
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider } = await import("../../components/ui/tooltip-provider.js");
const { ConfirmHost } = await import("../../components/ui/confirm-dialog.js");
const { AutomationSection } = await import("./automation-section.js");

let client: InstanceType<typeof QueryClient> | null = null;
async function mount() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(TooltipProvider, null, React.createElement(AutomationSection, { tab: "commands" }), React.createElement(ConfirmHost, {})),
    ),
  );
  await settle();
}
async function press(el: Element | null | undefined, what: string) {
  assert.ok(el, `nothing to press: ${what}`);
  await act(async () => {
    fireEvent.click(el as HTMLElement);
  });
  await settle();
}
const button = (text: string): HTMLButtonElement | null =>
  [...document.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === text) ?? null;

const cue = (name: string, over: Partial<Rule> = {}, params: Record<string, string | number> = {}): Rule => ruleOf({
  id: `rule-${name}`,
  name: `Rule ${name}`,
  enabled: true,
  trigger: { id: CALL, params: { name, ...params } },
  action: { id: "log.message", params: {} },
  ...over,
});
const use = (viewName: string, objectId = "o1", label = ""): Use => ({ viewId: `v-${viewName}`, viewName, objectId, label, home: viewName === "Home" });

/** The Used on line under a row, as text; null when the row has none. */
function usedOn(rowName: string): string | null {
  const row =
    document.querySelector(`[data-cue-pair-row="${rowName}"]`) ??
    document.querySelector(`[data-rule-name="${rowName}"]`)?.closest("[data-rule-row]");
  assert.ok(row, `no row ${rowName}`);
  return row.querySelector("[data-used-on]")?.textContent ?? null;
}
const ownedRows = () => [...document.querySelectorAll("[data-owned-rule]")].map((r) => r.getAttribute("data-owned-rule"));

beforeEach(() => {
  RULES = [];
  USAGE = {};
  FAIL_WRITES = false;
  net.requests.length = 0;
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

describe("Used on", () => {
  test("lists each screen a command's Buttons are on, once, and says nothing yet for none", async () => {
    RULES = [cue("take_screens"), cue("house_lights")];
    USAGE = { take_screens: [use("Booth console", "o1"), use("Booth console", "o2"), use("Home", "o3")] };
    await mount();
    assert.equal(usedOn("Rule take_screens"), "Used onBooth consoleHome");
    assert.equal(usedOn("Rule house_lights"), "Used onnothing yet");
  });

  test("a pair is used by its base, whichever half a Button names", async () => {
    RULES = [cue("projectors_on"), cue("projectors_off")];
    USAGE = { projectors: [use("FOH iPad")], projectors_off: [use("Booth console", "o9")] };
    await mount();
    assert.equal(usedOn("projectors"), "Used onFOH iPadBooth console");
  });

  test("a command is found through a former name a Button still names", async () => {
    RULES = [cue("take_screens", {}, { aliases: "old_screens" })];
    USAGE = { old_screens: [use("Booth console")] };
    await mount();
    assert.equal(usedOn("Rule take_screens"), "Used onBooth console");
  });

  test("a usage that could not be read draws no chips and says why, rather than reading as unused", async () => {
    RULES = [cue("take_screens")];
    USAGE = "fail";
    await mount();
    assert.equal(usedOn("Rule take_screens"), null, "a command read as unused over a failed read");
    assert.match(document.querySelector("[data-cue-usage-error]")?.textContent ?? "", /could not be read/);
    assert.ok(
      net.logs.some((l) => l.tag === "automation" && /could not read where each command is used/.test(l.message)),
      `the failed read never reached /log: ${JSON.stringify(net.logs)}`,
    );
  });

  test("a rule with another trigger has no Used on line: it is not a command", async () => {
    RULES = [cue("take_screens")];
    await mount();
    assert.equal(document.querySelectorAll("[data-used-on]").length, 1);
  });
});

describe("Belongs to a button", () => {
  const held = (name: string) => cue(name, { ownedBy: { viewId: "v-Booth console", objectId: "o1" } });

  test("a rule a Button made for itself is not in the command list, and the disclosure starts closed", async () => {
    RULES = [cue("take_screens"), held("btn_shutter")];
    USAGE = { btn_shutter: [use("Booth console", "o1", "Shutter")] };
    await mount();
    assert.deepEqual(
      [...document.querySelectorAll("[data-rule-name]")].map((e) => e.getAttribute("data-rule-name")),
      ["Rule take_screens"],
    );
    const details = document.querySelector("[data-belongs-to-button]") as HTMLDetailsElement;
    assert.ok(details, "no Belongs to a button disclosure");
    assert.equal(details.open, false);
    assert.deepEqual(ownedRows(), ["rule-btn_shutter"]);
  });

  test("with none owned the disclosure is not drawn at all", async () => {
    RULES = [cue("take_screens")];
    await mount();
    assert.equal(document.querySelector("[data-belongs-to-button]"), null);
  });

  test("a held row names its screen and Button and offers no Delete", async () => {
    RULES = [held("btn_shutter")];
    USAGE = { btn_shutter: [use("Booth console", "o1", "Shutter")] };
    await mount();
    const row = document.querySelector('[data-owned-rule="rule-btn_shutter"]');
    assert.match(row?.textContent ?? "", /Belongs to Booth console · Shutter/);
    assert.equal(row?.querySelector("[data-owner-state]")?.getAttribute("data-owner-state"), "held");
    assert.equal(button("Delete"), null);
  });

  test("a rule whose Button is gone says Button removed, and Delete asks, then deletes it", async () => {
    RULES = [{ ...held("btn_shutter"), ownerMissing: true }];
    await mount();
    const row = document.querySelector('[data-owned-rule="rule-btn_shutter"]');
    assert.equal(row?.querySelector("[data-owner-state]")?.getAttribute("data-owner-state"), "removed");
    assert.match(row?.textContent ?? "", /Button removed/);
    await press(button("Delete"), "Delete");
    assert.equal(writes().length, 0, "Delete wrote before it asked");
    // Two buttons read Delete now: the row's, and the confirm's, which is last in the DOM.
    await press([...document.querySelectorAll("button")].filter((b) => (b.textContent ?? "").trim() === "Delete").at(-1), "the confirm's Delete");
    assert.deepEqual(
      writes().map((r) => `${r.method} ${r.url.split("/").slice(-2).join("/")}`),
      ["DELETE rules/rule-btn_shutter"],
    );
  });

  test("a rule whose Button now presses another command says so, not Button removed", async () => {
    RULES = [{ ...held("btn_shutter"), ownerMissing: true }];
    USAGE = { other_command: [use("Booth console", "o1", "Shutter")] };
    await mount();
    const row = document.querySelector('[data-owned-rule="rule-btn_shutter"]');
    assert.equal(row?.querySelector("[data-owner-state]")?.getAttribute("data-owner-state"), "repointed");
    assert.match(row?.textContent ?? "", /No longer used by its button/);
    assert.ok(button("Delete"), "a row that lost its Button offers no Delete");
  });

  test("List it with the other commands releases the rule, and writes nothing else", async () => {
    RULES = [held("btn_shutter")];
    USAGE = { btn_shutter: [use("Booth console", "o1", "Shutter")] };
    await mount();
    await press(button("List it with the other commands"), "List it");
    assert.equal(writes().length, 1);
    assert.equal(writes()[0]!.method, "PATCH");
    assert.deepEqual(writes()[0]!.body, { ownedBy: null });
  });

  test("a refused List it and a refused Delete each log the failure and leave the row's buttons usable", async () => {
    RULES = [{ ...held("btn_shutter"), ownerMissing: true }];
    FAIL_WRITES = true;
    await mount();
    await press(button("List it with the other commands"), "List it");
    assert.ok(
      net.logs.some((l) => l.tag === "automation" && /could not list btn_shutter: /.test(l.message)),
      JSON.stringify(net.logs),
    );
    assert.equal(button("List it with the other commands")?.disabled, false, "busy was left set after the failure");
    await press(button("Delete"), "Delete");
    await press([...document.querySelectorAll("button")].filter((b) => (b.textContent ?? "").trim() === "Delete").at(-1), "the confirm's Delete");
    assert.ok(
      net.logs.some((l) => l.tag === "automation" && /could not delete btn_shutter: /.test(l.message)),
      JSON.stringify(net.logs),
    );
    assert.equal(button("List it with the other commands")?.disabled, false, "busy was left set after the failure");
  });
});
