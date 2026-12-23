// Characterisation of the rule editor and the commands list, written BEFORE the
// duplicate-shape rewrites in rule-editor-dialog.tsx, automation-section.tsx and
// cue-manifest.ts, so each can be shown to leave what it writes and draws as it was.
//
// What each pins:
//  - the four switches (enabled, once per service, ask twice, allowed during a service)
//    and the Home Assistant switch write their own field and nothing else;
//  - a trigger param, a condition param and an action param each write only that
//    key, on only that step (the second of two conditions leaves the first alone);
//  - a state variable typed with stray spaces is stored trimmed;
//  - the Voice chip on a pair row appears for a spoken name on EITHER half and not
//    for blank or whitespace.
//
// NOT unit-tested here, and driven in a browser instead: how any of it looks. jsdom
// loads no stylesheet and reports every offsetHeight as 0.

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

/** One field in the open editor, by the label its row carries. */
function field(label: string): HTMLInputElement | null {
  const row = [...document.querySelectorAll("label")].find((el) =>
    (el.textContent ?? "").startsWith(label),
  );
  return row?.querySelector("input") ?? null;
}

const button = (text: string): HTMLButtonElement | null =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) ?? null;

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

type Patch = {
  enabled?: boolean;
  oncePerService?: boolean;
  confirmRequired?: boolean;
  conditions?: { id: string; params: Record<string, string | number> }[];
  trigger?: { id: string; params: Record<string, string | number> };
  action?: { id: string; params: Record<string, string | number> };
};
const lastPatch = (): Patch => JSON.parse(writes().at(-1)?.body ?? "{}") as Patch;
const flip = (label: string) => press(document.querySelector(`[aria-label="${label}"]`), `the ${label} switch`);

describe("the editor's switches", () => {
  test("each writes its own field, and the Home Assistant one writes the hidden flag", async () => {
    RULES = [cue("take_screens", { says: "the screens" })];
    await mount();
    await openRow("Rule take_screens");
    await flip("Rule enabled");
    await flip("Once per service");
    await flip("Ask twice before running");
    await flip("Shown in Home Assistant");
    await flip("Allowed during a service");
    await press(button("Save"), "Save");
    const p = lastPatch();
    assert.deepEqual(
      { enabled: p.enabled, once: p.oncePerService, ask: p.confirmRequired, home: p.trigger?.params.homeAssistant, conds: p.conditions?.map((c) => c.id) },
      { enabled: false, once: true, ask: true, home: "hidden", conds: ["service.is-not-live"] },
    );
    assert.equal(p.trigger?.params.name, "take_screens");
    assert.equal(p.trigger?.params.says, "the screens");
  });
});

describe("a param edited on each kind of step", () => {
  test("writes that key on that step only", async () => {
    RULES = [
      ruleOf({
        id: "rule-due",
        name: "Item due",
        trigger: { id: "pco.item-due", params: { title: "Sermon", anchor: "item", offsetMinutes: -5 } },
        conditions: [
          { id: "battery.below", params: { threshold: 20 } },
          { id: "time.between", params: { from: "09:00", to: "12:00" } },
        ],
        action: { id: "osc.send", params: { argument: 3 } },
      }),
    ];
    await mount();
    await openRow("Item due");
    await typeIn(field("Item"), "Offering", "trigger title");
    await typeIn(field("From"), "08:30", "second condition's From");
    await typeIn(field("Argument"), "5", "action argument");
    await press(button("Save"), "Save");
    const p = lastPatch();
    assert.deepEqual(p.trigger?.params, { title: "Offering", anchor: "item", offsetMinutes: -5 });
    assert.deepEqual(p.conditions, [
      { id: "battery.below", params: { threshold: 20 } },
      { id: "time.between", params: { from: "08:30", to: "12:00" } },
    ]);
    assert.deepEqual(p.action?.params, { argument: 5 });
  });
});

describe("a condition's issue", () => {
  test("is shown on that condition's field and not on a sibling that shares the key", async () => {
    RULES = [
      ruleOf({
        id: "rule-two",
        name: "Two windows",
        trigger: { id: "pco.plan-item", params: {} },
        conditions: [
          { id: "time.between", params: { from: "08:00", to: "09:00" } },
          { id: "time.between", params: { from: "9am", to: "17:00" } },
        ],
        action: { id: "log.message", params: { message: "x" } },
      }),
    ];
    await mount();
    await openRow("Two windows");
    await press(button("Save"), "Save");
    assert.deepEqual(writes(), []);
    const shown = (document.body.textContent ?? "").match(/From must be a 24-hour time in HH:MM format/g) ?? [];
    assert.equal(shown.length, 1, `the second window's From issue was shown ${shown.length} times`);
  });
});

describe("a pair's state variable", () => {
  test("typed with stray spaces is stored trimmed, on both halves' save", async () => {
    RULES = [cue("projectors_on", { says: "the projectors on" }), cue("projectors_off")];
    await mount();
    await openPair("the projectors");
    await typeIn(field("State variable"), "  projectors_state ", "State variable");
    await press(button("Save"), "Save");
    const bodies = writes().map((r) => JSON.parse(String(r.body)) as Patch);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0]?.trigger?.params.stateVariable, "projectors_state");
  });
});

describe("a pair's state variable typed as only spaces", () => {
  test("clears the whole binding, values included, not just the variable", async () => {
    RULES = [cue("projectors_on", { says: "the projectors on", stateOnValue: "ON", stateOffValue: "OFF" }), cue("projectors_off")];
    await mount();
    await openPair("the projectors");
    await typeIn(field("State variable"), "   ", "State variable");
    await press(button("Save"), "Save");
    const on = JSON.parse(String(writes()[0]?.body)) as Patch;
    assert.deepEqual(
      [on.trigger?.params.stateVariable, on.trigger?.params.stateOnValue, on.trigger?.params.stateOffValue],
      ["", "", ""],
    );
  });
});

describe("the Voice chip on a pair row", () => {
  const voiceChips = (pair: string): number =>
    document.querySelector(`[aria-label="${pair} pair"]`)?.parentElement?.querySelectorAll('[data-command-badge="voice"]').length ?? -1;

  test("shows for a spoken name on either half, not for blank or whitespace", async () => {
    RULES = [
      cue("projectors_on", { says: "the projectors on" }),
      cue("projectors_off"),
      cue("lights_on"),
      cue("lights_off", { says: "lights off" }),
      cue("fans_on", { says: "   " }),
      cue("fans_off"),
    ];
    await mount();
    assert.deepEqual(
      [voiceChips("the projectors"), voiceChips("Lights"), voiceChips("Fans")],
      [1, 1, 0],
    );
  });
});
