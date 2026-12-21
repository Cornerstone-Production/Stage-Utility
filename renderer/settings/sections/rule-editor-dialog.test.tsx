// The rule editor as a DIALOG: what opens it, what it writes, what it throws
// away.
//
// Each of these is a silent failure from the operator's side:
//
//  - A ROW THAT OPENS NOTHING. The row is the only way into the editor now, so
//    a press that does not open it is a rule nobody can change.
//  - CANCEL THAT SAVES. Escape, the overlay and Cancel are one thing — a
//    discard. A Cancel that wrote would save a half-typed cue name, and the
//    server accepts anything that parses.
//  - A PAIR WITH TWO OF EACH SETTING. A pair is ONE switch in Home Assistant;
//    two Home Assistant switches in its dialog are two settings for one entity,
//    free to disagree, with nothing on screen saying which one won.
//  - A PAIR SAVED BY HALVES. Both halves are written, the ON half first — the
//    pair's settings live there (cue-pairs.ts), and a write that stopped after
//    one leaves a rules file whose off cue claims settings the on cue lost.
//  - A DELETE THAT LEAVES HALF A PAIR. `projectors_off` alone is a cue that
//    turns something off and nothing that turns it on, and it is still a live
//    URL.
//  (Add rule, which saved "Rule 7" before the operator saw anything, is gone:
//  New cue saves nothing until Create. See new-cue-dialog.test.tsx.)
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND. node:assert builds its
// failure message by inspecting `actual`, and inspecting a live jsdom element
// does not terminate in any useful time — a sibling file ran for 81.5 s on one
// such assertion and was killed with no line number.
//
// NOT unit-tested here, and driven in a browser instead: that the dialog's body
// scrolls with the footer staying on screen at 1280x800, that the overlay dims
// the list behind it, and that the selected tab reads as selected. jsdom loads
// no stylesheet and reports every offsetHeight as 0, so a max height, an
// overflow and a colour are not observable in it at all.

import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { installRenderDom, settleChain as settle } from "../../test-dom.js";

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
        { key: "room", label: "Room", type: "string", optional: true },
        { key: "stateVariable", label: "State variable", type: "string", optional: true },
        { key: "stateOnValue", label: "Value meaning on", type: "string", optional: true },
        { key: "stateOffValue", label: "Value meaning off", type: "string", optional: true },
      ],
    },
    { id: "pco.plan-item", label: "A plan item starts", channel: "pco:plan", params: [] },
    {
      id: "occupancy.threshold",
      label: "Occupancy crosses a threshold",
      channel: "people:changed",
      params: [
        { key: "metric", label: "Metric", type: "enum", options: [{ value: "attendance", label: "Attendance" }] },
        { key: "threshold", label: "Threshold", type: "number", min: 0, max: 100 },
      ],
    },
    {
      // The real pco.item-due shape: offsetMinutes is the one param in the
      // whole registry with a negative min, min -720 max 720.
      id: "pco.item-due",
      label: "Plan item is due",
      channel: "pco:live",
      params: [
        { key: "title", label: "Item", type: "string" },
        { key: "anchor", label: "Relative to", type: "enum", options: [{ value: "item", label: "The item's own time" }] },
        { key: "offsetMinutes", label: "Offset (minutes)", type: "number", min: -720, max: 720 },
      ],
    },
  ],
  conditions: [
    { id: "service.is-not-live", label: "No service is live", params: [] },
    {
      // The real shape (automation-conditions.ts): two plain strings, which the
      // server refuses with a 400 unless each is HH:MM.
      id: "time.between",
      label: "Time is between",
      params: [
        { key: "from", label: "From", type: "string", help: "HH:MM, 24-hour" },
        { key: "to", label: "To", type: "string", help: "HH:MM, 24-hour" },
      ],
    },
    {
      id: "battery.below",
      label: "Battery falls below",
      params: [{ key: "threshold", label: "Battery (%)", type: "number", min: 0, max: 100 }],
    },
  ],
  actions: [
    {
      id: "companion.press",
      label: "Press a Companion button",
      // Real shape, not an empty array: page/row/col with real minimums —
      // the exact params that get wrongly seeded if companion.press is ever
      // treated like an ordinary action (see the "no button chosen" test).
      params: [
        { key: "page", label: "Page", type: "number", min: 1, max: 999 },
        { key: "row", label: "Row", type: "number", min: 0, max: 99 },
        { key: "col", label: "Column", type: "number", min: 0, max: 99 },
      ],
    },
    { id: "log.message", label: "Write a log message", params: [] },
    {
      // The real shape of the one key-value action (automation-actions.ts).
      id: "signal.per-slot",
      label: "Send a signal per slot",
      params: [
        { key: "rows", label: "Send for each slot", type: "key-value", keyLabel: "Slot", valueLabel: "Send exactly" },
      ],
    },
    {
      id: "osc.send",
      label: "Send an OSC message",
      params: [{ key: "argument", label: "Argument", type: "number", min: 0, max: 7 }],
    },
  ],
};

const cue = (name: string, params: Record<string, string | number> = {}): Rule => ruleOf({
  id: `rule-${name}`,
  name: `Rule ${name}`,
  enabled: true,
  trigger: { id: CALL_TRIGGER_ID, params: { name, ...params } },
  action: { id: "companion.press", params: { page: 1, row: 0, col: 1 } },
});

let RULES: Rule[] = [];
let requests: { method: string; url: string; body: string | null }[] = [];
/** What GET /api/cues/usage answers: the Buttons that name each command. */
let USAGE: Record<string, unknown[]> = {};
/** A rule id the server refuses to update, as it refuses a duplicate cue name. */
let REFUSE: { id: string; error: string } | null = null;
/** Answer POST .../run the way the server does for a confirm rule: 428 until the
 *  body says `confirmed: true`. */
let RUN_NEEDS_CONFIRM = false;
/** A rule id the server fails to delete, once: the next DELETE of it succeeds. */
let FAIL_DELETE: string | null = null;
/** Answer POST .../run with a 503, as a server whose engine has not started does. */
let FAIL_RUN = false;

(globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  if (method !== "GET") {
    requests.push({ method, url, body: typeof init?.body === "string" ? init.body : null });
    const id = url.split("/").pop() ?? "";
    if (method === "PATCH" && REFUSE?.id === id) {
      const refusal = REFUSE;
      return {
        ok: false,
        status: 400,
        statusText: "Bad Request",
        json: async () => ({ error: refusal.error }),
        text: async () => JSON.stringify({ error: refusal.error }),
      };
    }
    if (method === "PATCH") {
      const patch = JSON.parse(String(init?.body)) as Partial<Rule>;
      RULES = RULES.map((r) => (r.id === id ? { ...r, ...patch } : r));
      // The real route's shape: the rule's own fields, flat, plus `issues` —
      // the SAME shape GET's list items carry, not a { rule, issues } wrapper.
      // Every stub rule here already carries every param its own action/
      // trigger needs, so issues is always empty — the seeding and validation
      // tests read the PATCH's SENT body, not this response.
      const rule = RULES.find((r) => r.id === id);
      const answered = { ...rule, issues: [] };
      return { ok: true, status: 200, json: async () => answered, text: async () => JSON.stringify(answered) };
    }
    if (method === "POST" && url.endsWith("/run") && FAIL_RUN) {
      const failure = { error: "engine is not ready" };
      return {
        ok: false,
        status: 503,
        statusText: "Service Unavailable",
        json: async () => failure,
        text: async () => JSON.stringify(failure),
      };
    }
    if (method === "POST" && url.endsWith("/run")) {
      const confirmed = (JSON.parse(String(init?.body ?? "{}")) as { confirmed?: boolean }).confirmed === true;
      if (RUN_NEEDS_CONFIRM && !confirmed) {
        const refusal = { error: "marked confirm before running" };
        return {
          ok: false,
          status: 428,
          statusText: "Precondition Required",
          json: async () => refusal,
          text: async () => JSON.stringify(refusal),
        };
      }
      const done = { outcome: "fired", detail: "ran" };
      return { ok: true, status: 200, json: async () => done, text: async () => JSON.stringify(done) };
    }
    if (method === "DELETE" && FAIL_DELETE === id) {
      FAIL_DELETE = null;
      const failure = { error: "could not save the rules file" };
      return {
        ok: false,
        status: 500,
        statusText: "Internal Server Error",
        json: async () => failure,
        text: async () => JSON.stringify(failure),
      };
    }
    // The real route answers a DELETE of an id it no longer has with 200 and the
    // list (AutomationEngine.removeRule), so a retry over a half already gone is safe.
    if (method === "DELETE") RULES = RULES.filter((r) => r.id !== id);
  }
  let body: unknown = {};
  if (url.includes("/api/automation/registry")) body = REGISTRY;
  else if (url.includes("/api/automation/rules")) {
    if (method === "GET") rulesReads++;
    body = { rules: RULES.map((r) => ({ ...r, issues: [] })), settings: { simulate: true, disarmed: false } };
  } else if (url.includes("/api/automation/log")) body = { entries: [] };
  else if (url.includes("/api/automation/plan-items")) body = { items: [] };
  else if (url.includes("/api/rosstalk/targets")) body = { targets: [] };
  else if (url.includes("/api/rosstalk/commands")) body = [];
  else if (url.includes("/api/cues/usage")) body = USAGE;
  else if (url.includes("/api/cues/tokens")) body = { tokens: [] };
  else if (url.includes("/api/cues/states")) body = { ok: true, checkedAt: "x", states: {} };
  else if (url.includes("/api/companion/pairs")) {
    body = { ok: true, pairs: [], buttons: [], customVariables: [] };
  } else if (url.includes("/api/companion/buttons")) body = { ok: true, buttons: [] };
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
};

const { render, cleanup, act, fireEvent } = await import("@testing-library/react");
const React = (await import("react")).default;
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider } = await import("../../components/ui/tooltip-provider.js");
const { Toaster } = await import("../../components/ui/index.js");
const { ConfirmHost } = await import("../../components/ui/confirm-dialog.js");
const { AutomationSection } = await import("./automation-section.js");

let client: InstanceType<typeof QueryClient> | null = null;

/**
 * The Automation page is tabs now: commands (called-by-name rules) on one, every
 * other rule on the next. These tests care about the editor, not the tab, so the
 * page opens on the tab holding the rules the test seeded. A seed with both
 * kinds opens Commands.
 */
async function mount() {
  const tab = RULES.some((r) => r.trigger.id === CALL_TRIGGER_ID) || RULES.length === 0 ? "commands" : "rules";
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  // ConfirmHost as well as the section: the app mounts one beside the toaster,
  // and Delete asks through it. Without it the promise never resolves and the
  // delete silently does nothing — which is what the operator would see.
  const view = render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(AutomationSection, { tab }),
        React.createElement(ConfirmHost, {}),
        React.createElement(Toaster),
      ),
    ),
  );
  await settle();
  return view;
}

async function press(el: Element | null | undefined, what: string) {
  assert.ok(el, `nothing to press: ${what}`);
  await act(async () => {
    fireEvent.click(el as HTMLElement);
  });
  await settle();
}

/** The open editor's marker, or "" when none is mounted. */
const editor = (): string =>
  document.querySelector("[data-rule-editor]")?.getAttribute("data-rule-editor") ?? "";

const editors = (): number => document.querySelectorAll("[data-rule-editor]").length;

/** One field in the open editor, by the label its row carries. */
function field(label: string): HTMLInputElement | null {
  const row = [...document.querySelectorAll("label")].find((el) =>
    (el.textContent ?? "").startsWith(label),
  );
  return row?.querySelector("input") ?? null;
}

/** The native <select> Row renders for a field, by the label its row carries. */
function selectField(label: string): HTMLSelectElement | null {
  const row = [...document.querySelectorAll("label")].find((el) =>
    (el.textContent ?? "").startsWith(label),
  );
  return row?.querySelector("select") ?? null;
}

/** Choose `id` in one of the editor's grouped pickers: open it by the label on its
 *  button, then press the option. */
async function pickFrom(label: string, id: string) {
  await press(document.querySelector(`[data-picker-field][aria-label="${label}"]`), `the ${label} picker`);
  // The panel opens on the chosen one's heading; walk the headings to the option.
  for (const heading of [...document.querySelectorAll("[data-picker-group]")]) {
    if (document.querySelector(`[data-picker-option="${id}"]`)) break;
    await press(heading, "a picker heading");
  }
  await press(document.querySelector(`[data-picker-option="${id}"]`), `${id} in the ${label} picker`);
}

/** A rule that is not a cue: what the picker tests start from, since a cue's
 *  editor has no trigger to pick. */
const planRule = (over: Partial<Rule> = {}): Rule => ruleOf({
  id: "rule-plan-item",
  name: "Lights at item 3",
  enabled: true,
  trigger: { id: "pco.plan-item", params: {} },
  action: { id: "log.message", params: { message: "x" } },
  ...over,
});

const button = (text: string): HTMLButtonElement | null =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) ?? null;

/** The text of the topmost dialog: the confirm, when one is asking, since it opens over the editor. */
const topDialogText = () => [...document.querySelectorAll('[role="alertdialog"], [role="dialog"]')].at(-1)?.textContent ?? "";

const tab = (starts: string): HTMLElement | null =>
  ([...document.querySelectorAll('[role="tab"]')].find((el) =>
    (el.textContent ?? "").startsWith(starts),
  ) as HTMLElement) ?? null;

const openRow = async (ruleName: string) =>
  press(document.querySelector(`[data-rule-name="${ruleName}"]`)?.closest("button"), ruleName);

const openPair = async (name: string) =>
  press(document.querySelector(`[aria-label="${name} pair"]`), `${name} pair`);

async function typeIn(el: HTMLInputElement | null, value: string, what: string) {
  assert.ok(el, `no field to type in: ${what}`);
  await act(async () => {
    fireEvent.change(el!, { target: { value } });
  });
  await settle();
}

const writes = () => requests.filter((r) => r.url.includes("/api/automation/rules/"));
/** How many times the page has read the rules list. */
let rulesReads = 0;
const listReads = () => rulesReads;

beforeEach(() => {
  RULES = [];
  USAGE = {};
  REFUSE = null;
  RUN_NEEDS_CONFIRM = false;
  FAIL_DELETE = null;
  FAIL_RUN = false;
  requests = [];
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

describe("one rule", () => {
  beforeEach(() => {
    RULES = [cue("take_screens", { says: "the screens" })];
  });

  test("pressing its row opens the editor, with its fields in it", async () => {
    await mount();
    assert.equal(editors(), 0, "an editor was mounted before anything was pressed");
    await openRow("Rule take_screens");
    assert.equal(editor(), "rule-take_screens");
    assert.equal(field("Name")?.value, "Rule take_screens");
    assert.equal(field("Command name")?.value, "take_screens");
    assert.equal(field("Spoken as")?.value, "the screens");
  });

  test("Test on a confirm rule is answered 428, asks, and resends with confirmed", async () => {
    RUN_NEEDS_CONFIRM = true;
    await mount();
    await openRow("Rule take_screens");
    await press(button("Test"), "Test");
    const sent = () => requests.filter((r) => r.url.endsWith("/run")).map((r) => JSON.parse(r.body ?? "{}"));
    assert.deepEqual(sent(), [{ confirmed: false }], "the first call must go without confirmed");
    assert.ok(button("Run it"), "the confirm dialog did not open on the 428");

    await press(button("Run it"), "Run it");
    assert.deepEqual(sent(), [{ confirmed: false }, { confirmed: true }]);
  });

  test("Delete of a command a Button presses names that Button's screen, and one nobody presses does not", async () => {
    USAGE = { take_screens: [{ viewId: "home", viewName: "Home", objectId: "a", label: "Screens", home: true }] };
    await mount();
    await openRow("Rule take_screens");
    await press(button("Delete"), "Delete");
    assert.match(topDialogText(), /Buttons on Home/, "the confirm did not list where the command is pressed");
    await press([...document.querySelectorAll("button")].filter((b) => (b.textContent ?? "").trim() === "Cancel").at(-1), "Cancel");

    USAGE = {};
    client?.clear();
    cleanup();
    await mount();
    await openRow("Rule take_screens");
    await press(button("Delete"), "Delete");
    assert.match(topDialogText(), /Delete/, "found no confirm");
    assert.equal(/Buttons on/.test(topDialogText()), false, "a command no Button presses mentioned Buttons");
  });

  test("declining the confirm sends no second call", async () => {
    RUN_NEEDS_CONFIRM = true;
    await mount();
    await openRow("Rule take_screens");
    await press(button("Test"), "Test");
    // Two Cancel buttons exist (the editor's and the dialog's); the dialog's is
    // the last one in the document.
    const cancels = [...document.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "Cancel");
    await press(cancels.at(-1), "the confirm dialog's Cancel");
    assert.equal(button("Run it"), null, "the confirm dialog stayed open");
    assert.equal(requests.filter((r) => r.url.endsWith("/run")).length, 1);
  });

  test("Cancel throws the change away and writes nothing", async () => {
    await mount();
    await openRow("Rule take_screens");
    await typeIn(field("Command name"), "the_screens", "Command name");
    await press(button("Cancel"), "Cancel");

    assert.equal(editors(), 0, "Cancel left the editor open");
    assert.deepEqual(writes(), [], "Cancel saved the draft");
    // And re-opening shows the stored rule, not what was typed.
    await openRow("Rule take_screens");
    assert.equal(field("Command name")?.value, "take_screens");
  });

  test("Save writes the change and closes", async () => {
    await mount();
    await openRow("Rule take_screens");
    await typeIn(field("Name"), "Screens", "Name");
    await press(button("Save"), "Save");

    assert.equal(editors(), 0, "a saved editor stayed open");
    const saved = writes();
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.method, "PATCH");
    assert.equal(saved[0]?.url.endsWith("/api/automation/rules/rule-take_screens"), true);
    assert.equal((JSON.parse(String(saved[0]?.body)) as { name: string }).name, "Screens");
  });

  test("Save keeps a change the server made while the dialog was open", async () => {
    // The hourly Companion reconcile finds a button that has moved and writes
    // new page/row/col. The dialog has been open since before that pass. Sending
    // the whole rule put the old coordinates back, and the cue pressed the wrong
    // button until the next hourly pass with nothing on screen having said so.
    await mount();
    await openRow("Rule take_screens");
    RULES = RULES.map((r) => ({
      ...r,
      action: { ...r.action, params: { page: 4, row: 2, col: 3 } },
    }));
    await act(async () => {
      await client!.invalidateQueries({ queryKey: ["automation:rules"] });
    });
    await settle();

    await typeIn(field("Name"), "Screens", "Name");
    await press(button("Save"), "Save");

    const body = JSON.parse(String(writes()[0]?.body)) as Partial<Rule>;
    assert.equal(body.name, "Screens");
    assert.equal(body.action, undefined, "Save sent the action it opened with");
    assert.deepEqual(
      RULES[0]?.action.params,
      { page: 4, row: 2, col: 3 },
      "the moved button's coordinates were overwritten with the ones the dialog opened on",
    );
  });

  test("Save carries a param the server added, alongside the one it changed", async () => {
    // The learn pass writes what it found into the TRIGGER's params, which are
    // the same params the cue name lives in — so a key-level diff is not enough
    // on its own. The patch merges this dialog's changes onto what the server
    // holds now.
    await mount();
    await openRow("Rule take_screens");
    RULES = RULES.map((r) => ({
      ...r,
      trigger: { ...r.trigger, params: { ...r.trigger.params, stateCandidates: "kasa:power_state" } },
    }));
    await act(async () => {
      await client!.invalidateQueries({ queryKey: ["automation:rules"] });
    });
    await settle();

    await typeIn(field("Command name"), "the_screens", "Command name");
    await press(button("Save"), "Save");

    const body = JSON.parse(String(writes()[0]?.body)) as Partial<Rule>;
    assert.deepEqual(body.trigger?.params, {
      // A rename keeps the old name as a former name.
      aliases: "take_screens",
      name: "the_screens",
      says: "the screens",
      stateCandidates: "kasa:power_state",
    });
  });

  test("swapping the action away and back saves the CLEARED params, not the old ones", async () => {
    // The Action select clears the params when it swaps, so the three
    // coordinates read 0 on screen. A patch merged onto the live action would
    // put 1/0/1 back — a box reading 0 and a save writing 1.
    await mount();
    await openRow("Rule take_screens");
    for (const id of ["log.message", "companion.press"]) await pickFrom("Action", id);
    await press(button("Save"), "Save");

    const body = JSON.parse(String(writes()[0]?.body)) as Partial<Rule>;
    assert.deepEqual(body.action, { id: "companion.press", params: {} });
  });

  test("a rule that is not a cue gets no pair section and no halves", async () => {
    RULES = [
      {
        id: "rule-plan",
        name: "Lights at item 3",
        enabled: true,
        trigger: { id: "pco.plan-item", params: {} },
        conditions: [],
        action: { id: "log.message", params: {} },
        cooldownSec: 0,
        oncePerService: false,
      },
    ];
    await mount();
    await openRow("Lights at item 3");
    assert.equal(editor(), "rule-plan");
    assert.equal(document.querySelectorAll("[data-pair-settings]").length, 0);
    assert.equal(document.querySelectorAll('[aria-label="Which half to edit"] [role="tab"]').length, 0);
  });
});

describe("a pair", () => {
  beforeEach(() => {
    RULES = [
      cue("projectors_on", { says: "the projectors on", room: "Auditorium" }),
      cue("projectors_off"),
    ];
  });

  test("opens ONE dialog, with the pair's settings exactly once", async () => {
    await mount();
    await openPair("the projectors");
    assert.equal(editors(), 1, "a pair opened more than one editor");
    assert.equal(
      document.querySelectorAll('[data-pair-settings] [aria-label="Shown in Home Assistant"]').length,
      1,
      "the pair's Home Assistant switch is not in This pair exactly once",
    );
    assert.equal(
      document.querySelectorAll('[aria-label="Shown in Home Assistant"]').length,
      1,
      "a second Home Assistant switch rendered outside This pair",
    );
    // The pair's, not the half's: the room the ON half carries, in the pair
    // section, and not repeated in the half below it.
    assert.equal(document.querySelectorAll('[aria-label="Room"]').length, 1);
    assert.equal(field("Room")?.value, "Auditorium");
  });

  test("a half's cue name is shown and cannot be edited: a pair is not renamed from here", async () => {
    await mount();
    await openPair("the projectors");
    assert.equal(field("Command name")?.readOnly, true, "the ON half's name is editable");
    await press(tab("Turn off"), "the Turn off tab");
    assert.equal(field("Command name")?.readOnly, true, "the OFF half's name is editable");
  });

  test("the segmented control swaps the cue name between the halves", async () => {
    await mount();
    await openPair("the projectors");
    assert.equal(field("Command name")?.value, "projectors_on");
    await press(tab("Turn off"), "the Turn off tab");
    assert.equal(
      field("Command name")?.value,
      "projectors_off",
      "the Turn off tab still showed the ON half's fields",
    );
    await press(tab("Turn on"), "the Turn on tab");
    assert.equal(field("Command name")?.value, "projectors_on");
  });

  test("Save writes BOTH halves, the ON half first", async () => {
    await mount();
    await openPair("the projectors");
    await press(tab("Turn off"), "the Turn off tab");
    await typeIn(field("Name"), "Projectors OFF", "Name");
    await press(button("Save"), "Save");

    const saved = writes();
    assert.deepEqual(
      saved.map((r) => `${r.method} ${r.url.split("/").pop()}`),
      ["PATCH rule-projectors_on", "PATCH rule-projectors_off"],
    );
    assert.equal(
      (JSON.parse(String(saved[1]?.body)) as { name: string }).name,
      "Projectors OFF",
      "the OFF half's own edit was not saved",
    );
  });

  test("the Home Assistant switch writes the ON half", async () => {
    await mount();
    await openPair("the projectors");
    await press(document.querySelector('[aria-label="Shown in Home Assistant"]'), "the Home switch");
    await press(button("Save"), "Save");

    const saved = writes();
    const on = JSON.parse(String(saved[0]?.body)) as { trigger: { params: Record<string, string> } };
    const off = JSON.parse(String(saved[1]?.body)) as { trigger?: { params: Record<string, string> } };
    assert.equal(on.trigger.params.homeAssistant, "hidden");
    // The OFF half's patch does not mention its trigger AT ALL, which is
    // stronger than "not hidden": a patch is merged server-side, so an omitted
    // key is the server keeping its own.
    assert.equal(off.trigger, undefined, "the off half's trigger was rewritten for a pair setting");
  });

  test("a setting the OFF half carries alone is shown, and moves to the ON half", async () => {
    // A hand-edited rules file. The server reads the ON half first and the OFF
    // half as a fallback (cuePairs, cue-manifest), so this pair really is
    // hidden and really is bound — the dialog has to say so, and saving has to
    // put both where the editor writes them.
    RULES = [
      cue("projectors_on", { says: "the projectors on" }),
      cue("projectors_off", { homeAssistant: "hidden", stateVariable: "projectors_state" }),
    ];
    await mount();
    await openPair("the projectors");
    // Inside the pair's own section, not the first [data-cue-home] in the
    // document: the ROW carries one too, and it is computed by cuePairs — so an
    // unscoped query reads the row's answer and passes whatever the dialog says.
    assert.equal(
      document.querySelector("[data-pair-settings] [data-cue-home]")?.getAttribute("data-cue-home"),
      "hidden",
      "a pair hidden by its off half read as shown",
    );
    await press(button("Save"), "Save");

    const saved = writes();
    const on = JSON.parse(String(saved[0]?.body)) as { trigger: { params: Record<string, string> } };
    const off = JSON.parse(String(saved[1]?.body)) as { trigger: { params: Record<string, string> } };
    assert.deepEqual(
      { hidden: on.trigger.params.homeAssistant, variable: on.trigger.params.stateVariable },
      { hidden: "hidden", variable: "projectors_state" },
    );
    assert.deepEqual(
      { hidden: off.trigger.params.homeAssistant, variable: off.trigger.params.stateVariable },
      { hidden: "", variable: "" },
      "the pair's settings were left on the off half as well, free to disagree",
    );
  });

  test("a setting the OFF half carries alone can be CLEARED, and stays cleared", async () => {
    // The read path above only proves the dialog SHOWS an off-half setting. The
    // writer was not symmetric with the reader: the write landed on the ON half,
    // the fallback re-read the OFF half on the next render, and the control
    // snapped straight back. Nothing here can be asserted without operating the
    // control — which is why the read-path test passed on this bug.
    RULES = [
      cue("projectors_on", { says: "the projectors on" }),
      cue("projectors_off", { room: "Auditorium" }),
    ];
    await mount();
    await openPair("the projectors");
    assert.equal(field("Room")?.value, "Auditorium", "the off half's room was not shown");

    await typeIn(field("Room"), "", "Room");
    assert.equal(field("Room")?.value, "", "Room repopulated itself — it cannot be cleared");

    await press(button("Save"), "Save");
    const saved = writes();
    const on = JSON.parse(String(saved[0]?.body)) as { trigger: { params: Record<string, string> } };
    const off = JSON.parse(String(saved[1]?.body)) as { trigger: { params: Record<string, string> } };
    assert.deepEqual(
      { on: on.trigger.params.room, off: off.trigger.params.room },
      { on: "", off: "" },
      "the cleared room came back on one of the halves",
    );
  });

  test("a state binding the OFF half carries alone can be cleared", async () => {
    // The worst of the three. "No state" snapped back AND the save then wrote
    // the still-resolving off-half binding onto the ON half, actively undoing
    // the clear.
    RULES = [
      cue("projectors_on", { says: "the projectors on" }),
      cue("projectors_off", { stateVariable: "projectors_state", stateOnValue: "on", stateOffValue: "off" }),
    ];
    await mount();
    await openPair("the projectors");
    const variable = selectField("State variable");
    assert.equal(variable?.value, "projectors_state", "the off half's binding was not shown");

    await act(async () => {
      fireEvent.change(variable!, { target: { value: "" } });
    });
    await settle();
    // The control SWAPS when nothing is left to offer: with no custom variables
    // in Companion and no stored variable, CueStateFields falls back to a text
    // input under the same label. Either way the field has to be empty.
    assert.equal(
      (selectField("State variable") ?? field("State variable"))?.value,
      "",
      "the binding repopulated itself — No state cannot be chosen",
    );

    await press(button("Save"), "Save");
    const saved = writes();
    const on = JSON.parse(String(saved[0]?.body)) as { trigger: { params: Record<string, string> } };
    const off = JSON.parse(String(saved[1]?.body)) as { trigger: { params: Record<string, string> } };
    assert.deepEqual(
      { on: on.trigger.params.stateVariable, off: off.trigger.params.stateVariable },
      { on: "", off: "" },
      "the save put the off half's binding back",
    );
  });

  test("a hidden flag the OFF half carries alone can be turned back on", async () => {
    RULES = [
      cue("projectors_on", { says: "the projectors on" }),
      cue("projectors_off", { homeAssistant: "hidden" }),
    ];
    await mount();
    await openPair("the projectors");
    const home = () => document.querySelector("[data-pair-settings] [data-cue-home]");
    assert.equal(home()?.getAttribute("data-cue-home"), "hidden");

    await press(document.querySelector('[aria-label="Shown in Home Assistant"]'), "the Home switch");
    assert.equal(
      home()?.getAttribute("data-cue-home"),
      "shown",
      "the hidden flag repopulated itself from the off half",
    );

    await press(button("Save"), "Save");
    const saved = writes();
    const on = JSON.parse(String(saved[0]?.body)) as { trigger: { params: Record<string, string> } };
    const off = JSON.parse(String(saved[1]?.body)) as { trigger: { params: Record<string, string> } };
    assert.deepEqual(
      { on: on.trigger.params.homeAssistant, off: off.trigger.params.homeAssistant },
      { on: "", off: "" },
    );
  });

  test("the allowed-during-a-service switch writes both halves", async () => {
    // No fallback exists for this one: the engine evaluates each half against
    // its OWN conditions. Written to the ON half alone, the off cue would go on
    // refusing mid-service with the switch on screen saying it was allowed.
    RULES = [
      { ...cue("projectors_on"), conditions: [{ id: "service.is-not-live", params: {} }] },
      { ...cue("projectors_off"), conditions: [{ id: "service.is-not-live", params: {} }] },
    ];
    await mount();
    await openPair("Projectors");
    const guard = document.querySelector('[aria-label="Allowed during a service"]');
    assert.equal(guard?.getAttribute("aria-checked"), "false");
    await press(guard, "the service guard switch");
    await press(button("Save"), "Save");

    const saved = writes();
    assert.deepEqual(
      saved.map((r) => (JSON.parse(String(r.body)) as { conditions: unknown[] }).conditions),
      [[], []],
    );
  });

  test("a refused save keeps the dialog open with both drafts intact", async () => {
    // The server refuses a duplicate or malformed cue name with a 400. A dialog
    // that closed on that would lose the change and read as a save — and on a
    // pair the ON half is already written, so the drafts are the only place the
    // rest of the operator's edit still exists.
    REFUSE = { id: "rule-projectors_off", error: "cue name already in use" };
    await mount();
    await openPair("the projectors");
    await press(tab("Turn off"), "the Turn off tab");
    await typeIn(field("Spoken as"), "switch the beamers off", "Spoken as");
    await press(button("Save"), "Save");

    assert.equal(editors(), 1, "a refused save closed the editor");
    assert.equal(field("Spoken as")?.value, "switch the beamers off", "the refused draft was thrown away");
    await press(tab("Turn on"), "the Turn on tab");
    assert.equal(field("Command name")?.value, "projectors_on", "the other half's draft was thrown away");
    assert.deepEqual(
      writes().map((r) => r.url.split("/").pop()),
      ["rule-projectors_on", "rule-projectors_off"],
      "the ON half was not written before the refusal",
    );
  });

  test("Delete removes BOTH halves, after a confirm naming both", async () => {
    await mount();
    await openPair("the projectors");
    await press(button("Delete"), "Delete");
    assert.match(
      document.body.textContent ?? "",
      /projectors_on and projectors_off/,
      "the confirm did not name both cues",
    );
    assert.deepEqual(writes(), [], "the pair was deleted before the confirm was answered");

    await press(button("Delete both"), "Delete both");
    assert.deepEqual(
      writes().map((r) => `${r.method} ${r.url.split("/").pop()}`),
      ["DELETE rule-projectors_on", "DELETE rule-projectors_off"],
    );
    assert.equal(editors(), 0, "the editor stayed open over a rule that is gone");
  });

  test("a pair delete that fails on the OFF half refreshes the list, says which half, and the rest can be deleted", async () => {
    // Two calls, ON first. When the second fails the ON half is already gone, so
    // the list must be read again (it would otherwise go on showing a pair that no
    // longer exists), the toast must say which half failed and which survives,
    // and the surviving half must be deletable.
    FAIL_DELETE = "rule-projectors_off";
    await mount();
    await openPair("the projectors");
    const before = listReads();
    await press(button("Delete"), "Delete");
    await press(button("Delete both"), "Delete both");

    assert.ok(listReads() > before, "the list was not read again after half the pair was deleted");
    const toast = document.body.textContent ?? "";
    assert.match(toast, /Turn off: could not save the rules file/, "the toast did not say the OFF half failed");
    assert.match(toast, /projectors_off is still there/, "the toast did not say which command survives");
    assert.equal(editors(), 0, "the editor stayed open over a pair that no longer exists");
    assert.ok(document.querySelector('[data-rule-name="Rule projectors_off"]'), "the surviving half is not in the list");

    await openRow("Rule projectors_off");
    await press(button("Delete"), "Delete");
    await press([...document.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "Delete").at(-1), "the confirm's Delete");
    assert.deepEqual(
      writes().map((r) => `${r.method} ${r.url.split("/").pop()}`),
      ["DELETE rule-projectors_on", "DELETE rule-projectors_off", "DELETE rule-projectors_off"],
    );
    assert.deepEqual(RULES.map((r) => r.id), [], "a half of the pair is still on the server");
  });

  test("Delete lists the screens whose Buttons press the pair, in the confirm", async () => {
    USAGE = {
      projectors_off: [{ viewId: "home", viewName: "Home", objectId: "a", label: "Lights", home: true }],
      projectors_on: [{ viewId: "booth", viewName: "Booth console", objectId: "b", label: "", home: false }],
    };
    await mount();
    await openPair("the projectors");
    await press(button("Delete"), "Delete");
    // The confirm alone: the editor behind it already draws Used on chips with these names.
    const text = topDialogText();
    assert.match(text, /Delete both/, "found no confirm");
    assert.match(text, /Home/, "the confirm did not say Home's Button presses it");
    assert.match(text, /Booth console/, "the confirm did not say the Booth console's Button presses it");
  });

  test("Test fires the half that is selected, and says which", async () => {
    await mount();
    await openPair("the projectors");
    assert.equal(button("Test turn on") === null, false, "the Test button did not name the half");
    await press(tab("Turn off"), "the Turn off tab");
    await press(button("Test turn off"), "Test turn off");
    assert.deepEqual(
      requests.filter((r) => r.url.endsWith("/run")).map((r) => r.url.split("/").at(-2)),
      ["rule-projectors_off"],
    );
  });
});

// The class of bug this guards: a native <select> whose value matches no
// <option> renders BLANK rather than the value it was given (see select.tsx).
// A rule saved under an older release can still name a trigger, action or enum
// param value this registry no longer lists — a type renamed or retired since.
// Reverting any of the three Select conversions below back to a raw <select>
// (rule-editor-dialog.tsx's Trigger row, Action row, or ParamField's
// enum/multi-enum branch) turns these tests red.
describe("a rule naming a trigger, action or param value the registry no longer lists", () => {
  test("the Trigger and Action pickers still show the stored ids, not blank", async () => {
    RULES = [
      {
        id: "rule-retired",
        name: "Rule retired",
        enabled: true,
        trigger: { id: "obs.retired-trigger", params: {} },
        conditions: [],
        action: { id: "action.retired", params: {} },
        cooldownSec: 0,
        oncePerService: false,
      },
    ];
    await mount();
    await openRow("Rule retired");

    const shown = (label: string) =>
      document.querySelector(`[data-picker-field][aria-label="${label}"]`)?.textContent?.trim() ?? null;
    assert.equal(shown("Trigger"), "obs.retired-trigger · not found", "the stored trigger id must be shown, and labelled as no longer offered");
    assert.equal(shown("Action"), "action.retired · not found", "the stored action id must be shown, and labelled as no longer offered");
  });

  test("a stale enum param value is shown on its ParamField Select, not blank", async () => {
    RULES = [
      {
        id: "rule-stale-metric",
        name: "Rule stale metric",
        enabled: true,
        // "occupancy.threshold" IS in the registry, so its params render — the
        // "metric" value below is what has gone stale, not the trigger itself.
        trigger: { id: "occupancy.threshold", params: { metric: "occupancy" } },
        conditions: [],
        action: { id: "log.message", params: {} },
        cooldownSec: 0,
        oncePerService: false,
      },
    ];
    await mount();
    await openRow("Rule stale metric");

    const metric = selectField("Metric");
    assert.ok(metric, "no Metric select rendered");
    assert.notEqual(metric!.selectedIndex, -1, "the Metric control rendered blank");
    assert.equal(metric!.value, "occupancy", "the stored metric value must be what the control reads");
    const metricOpt = [...metric!.options].find((o) => o.value === "occupancy");
    assert.ok(
      metricOpt?.textContent?.includes("not found"),
      `the stored metric value must be labelled as no longer offered, got ${JSON.stringify(metricOpt?.textContent)}`,
    );
  });
});

// The bug this guards: a number field DISPLAYS Number(value ?? spec.min ?? 0)
// while the stored value stays unset until the operator touches it — a
// "battery falls below" rule nobody touched shows a threshold but saves none,
// and never fires. Reverting any of the three seedNumberDefaults calls below
// back to `params: {}` turns its test red.
describe("picking a trigger, condition or action seeds its number params at once", () => {
  test("picking a trigger with a number param stores it, not just displays it", async () => {
    RULES = [planRule()];
    await mount();
    await openRow("Lights at item 3");
    await pickFrom("Trigger", "occupancy.threshold");
    await press(button("Save"), "Save");
    const patch = JSON.parse(writes().at(-1)?.body ?? "{}") as { trigger?: { params?: Record<string, unknown> } };
    assert.equal(
      patch.trigger?.params?.threshold,
      0,
      `switching to a trigger with a number param must seed it into the saved patch, got ${JSON.stringify(patch)}`,
    );
  });

  test("picking an action with a number param stores it, not just displays it", async () => {
    RULES = [planRule()];
    await mount();
    await openRow("Lights at item 3");
    await pickFrom("Action", "osc.send");
    await press(button("Save"), "Save");
    const patch = JSON.parse(writes().at(-1)?.body ?? "{}") as { action?: { params?: Record<string, unknown> } };
    assert.equal(
      patch.action?.params?.argument,
      0,
      `switching to an action with a number param must seed it into the saved patch, got ${JSON.stringify(patch)}`,
    );
  });

  // The one param in the registry with a negative min. Seeding used
  // `spec.min ?? 0`, so picking this trigger stored offsetMinutes=-720 — 12
  // hours before the item was due, never landing in a live snapshot window
  // during the service. The field must both DISPLAY and SAVE 0.
  test("picking a trigger with a negative-floored number param seeds 0, not the floor", async () => {
    RULES = [planRule()];
    await mount();
    await openRow("Lights at item 3");
    await pickFrom("Trigger", "pco.item-due");
    assert.equal(field("Offset (minutes)")?.value, "0", "the offset field must show 0, not the -720 floor");
    await press(button("Save"), "Save");
    const patch = JSON.parse(writes().at(-1)?.body ?? "{}") as { trigger?: { params?: Record<string, unknown> } };
    assert.equal(
      patch.trigger?.params?.offsetMinutes,
      0,
      `a fresh pick must seed and save offsetMinutes as 0, got ${JSON.stringify(patch)}`,
    );
  });

  test("adding a condition with a number param stores it, not just displays it", async () => {
    RULES = [planRule()];
    await mount();
    await openRow("Lights at item 3");
    await pickFrom("Add condition", "battery.below");
    await press(button("Save"), "Save");
    const patch = JSON.parse(writes().at(-1)?.body ?? "{}") as {
      conditions?: { id: string; params?: Record<string, unknown> }[];
    };
    const added = patch.conditions?.find((c) => c.id === "battery.below");
    assert.equal(
      added?.params?.threshold,
      0,
      `adding a condition with a number param must seed it into the saved patch, got ${JSON.stringify(patch)}`,
    );
  });
});

// The bug this guards: seedNumberDefaults ran unconditionally, including for
// companion.press, whose page (min 1) then seeded to 1 the instant the action
// was picked — before any button was ever chosen. CompanionPressFields reads
// page > 0 as "a button is chosen", so the picker showed "p1 r0 c0" instead of
// "Choose Companion button…", the saved rule carried real-looking coordinates,
// and validateParams saw three in-range numbers and reported nothing. Reverting
// hasCustomParamsPicker to always return false turns this red.
describe("companion.press has its own picker, and is never number-seeded", () => {
  test("picking it shows 'Choose Companion button…', not a fake coordinate, and saves no params", async () => {
    // Starts on a DIFFERENT action (not companion.press already), so the
    // Action select's change actually exercises picking it fresh.
    RULES = [
      { ...cue("take_screens"), action: { id: "log.message", params: { message: "x" } } },
    ];
    await mount();
    await openRow("Rule take_screens");
    await pickFrom("Action", "companion.press");
    assert.ok(
      button("Choose Companion button…"),
      "an unpicked companion.press button must read 'Choose Companion button…', not a seeded coordinate",
    );
    assert.equal(button("p1 r0 c0"), null, "page must not have been seeded to its min the instant the action was picked");

    await press(button("Save"), "Save");
    const patch = JSON.parse(writes().at(-1)?.body ?? "{}") as { action?: { params?: Record<string, unknown> } };
    assert.deepEqual(
      patch.action?.params ?? {},
      {},
      `companion.press must never be number-seeded, got ${JSON.stringify(patch.action?.params)}`,
    );
  });
});

// A key-value param is a JSON OBJECT, so two rows with the same key collapse to
// one when written: the screen shows both, the server stores the last. The rows
// that collide are flagged, nothing collapsed is written, and Save waits.
describe("a table with two rows holding the same key", () => {
  beforeEach(() => {
    RULES = [planRule({ action: { id: "signal.per-slot", params: { rows: JSON.stringify({ "01 Vox": "a" }) } } })];
  });

  const slots = () => [...document.querySelectorAll('input[aria-label="Slot"]')] as HTMLInputElement[];

  test("is flagged on the row, and Save writes nothing until it is resolved", async () => {
    await mount();
    await openRow("Lights at item 3");
    await press(button("row"), "+ row");
    await typeIn(slots()[1] ?? null, "01 Vox ", "the new row's Slot");
    await typeIn(
      ([...document.querySelectorAll('input[aria-label="Send exactly"]')] as HTMLInputElement[])[1] ?? null,
      "b",
      "the new row's value",
    );

    assert.match(document.body.textContent ?? "", /Each row needs a different slot/, "the duplicate was not flagged");
    assert.equal(slots()[1]?.getAttribute("aria-invalid"), "true", "the colliding row was not marked");
    await press(button("Save"), "Save");
    assert.deepEqual(writes(), [], "Save wrote a table with two rows collapsed into one");
    assert.equal(editors(), 1, "Save closed the editor over rows it could not save");
    assert.match(document.body.textContent ?? "", /1 field needs attention\. Fix it to save\./, "the footer did not say why nothing saved");

    await typeIn(slots()[1] ?? null, "02 Keys", "the new row's Slot");
    await press(button("Save"), "Save");
    const body = JSON.parse(writes()[0]?.body ?? "{}") as { action?: { params?: { rows?: string } } };
    assert.deepEqual(JSON.parse(body.action?.params?.rows ?? "{}"), { "01 Vox": "a", "02 Keys": "b" });
  });
});

describe("a stored table whose keys collide once trimmed", () => {
  beforeEach(() => {
    // Two keys an object holds apart and the server, which trims, reads as one.
    RULES = [planRule({ action: { id: "signal.per-slot", params: { rows: JSON.stringify({ "01 Vox": "a", "01 Vox ": "b" }) } } })];
  });

  test("is flagged at open, holds Save, and holds Test", async () => {
    await mount();
    await openRow("Lights at item 3");
    assert.match(document.body.textContent ?? "", /Each row needs a different slot/, "the stored collision was not flagged");
    assert.equal(button("Test")?.disabled, true, "Test was open over a table that cannot be saved as shown");
    await press(button("Save"), "Save");
    assert.deepEqual(writes(), [], "Save wrote a table the server reads as one row fewer than shown");
  });
});

// The server refuses a time window that is not HH:MM with a 400 for the whole
// write, unrelated edits included. The editor says so on the field and does not
// send a save the server would refuse whole.
describe("a time window the server would refuse", () => {
  beforeEach(() => {
    RULES = [planRule({ conditions: [{ id: "time.between", params: { from: "08:00", to: "17:00" } }] })];
  });

  test("is named on its field, and Save waits until it is fixed", async () => {
    await mount();
    await openRow("Lights at item 3");
    await typeIn(field("Name"), "Lights at nine", "Name");
    // An edited condition puts every condition in the patch, which the route checks.
    await typeIn(field("From"), "9am", "From");
    await press(button("Save"), "Save");

    assert.deepEqual(writes(), [], "Save sent a write the server refuses whole");
    assert.match(document.body.textContent ?? "", /From must be a 24-hour time in HH:MM format/, "the field did not say what is wrong");
    assert.match(document.body.textContent ?? "", /1 field needs attention\. Fix it to save\./, "the footer did not say why nothing saved");
    assert.equal(editors(), 1, "the editor closed over a save it did not send");

    await typeIn(field("From"), "09:00", "From");
    await press(button("Save"), "Save");
    const body = JSON.parse(writes()[0]?.body ?? "{}") as Partial<Rule>;
    assert.equal(body.name, "Lights at nine");
    assert.deepEqual(body.conditions, [{ id: "time.between", params: { from: "09:00", to: "17:00" } }]);
  });

  test("a window added and left blank is refused too, not saved turned off", async () => {
    // Blank From and To are Required to the editor and malformed to the route,
    // which refuses the whole write: the commonest way to meet the 400.
    RULES = [planRule()];
    await mount();
    await openRow("Lights at item 3");
    await pickFrom("Add condition", "time.between");
    await press(button("Save"), "Save");
    assert.deepEqual(writes(), [], "Save sent a blank time window the server refuses whole");
    assert.match(document.body.textContent ?? "", /2 fields need attention\. Fix them to save\./);
  });
});

// A failed save, a failed delete and a failed Test each reach /log, under
// [automation] with the id of the rule that failed: a toast is gone in seconds.
describe("a failure reaches /log", () => {
  const logged = () =>
    requests
      .filter((r) => r.url.endsWith("/api/log/client"))
      .map((r) => JSON.parse(r.body ?? "{}") as { tag: string; message: string });

  beforeEach(() => {
    RULES = [cue("projectors_on", { says: "the projectors on" }), cue("projectors_off")];
  });

  test("a refused save, naming the half that was refused", async () => {
    REFUSE = { id: "rule-projectors_off", error: "cue name already in use" };
    await mount();
    await openPair("the projectors");
    await press(tab("Turn off"), "the Turn off tab");
    await typeIn(field("Spoken as"), "beamers off", "Spoken as");
    await press(button("Save"), "Save");
    assert.deepEqual(logged(), [
      { tag: "automation", message: "could not save a rule (rule-projectors_off): cue name already in use" },
    ]);
  });

  test("a failed Test, naming the half that was fired", async () => {
    FAIL_RUN = true;
    await mount();
    await openPair("the projectors");
    await press(tab("Turn off"), "the Turn off tab");
    await press(button("Test turn off"), "Test turn off");
    assert.deepEqual(logged().map((l) => l.message), ["could not test fire a rule (rule-projectors_off): engine is not ready"]);
  });
});
