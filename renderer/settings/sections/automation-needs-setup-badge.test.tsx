// The rules-list "Needs setup" badge and the switch's refusal over it — the
// List.dc.html board of the validation-canvas mockup.
//
// The list reads `issues` straight off GET /api/automation/rules (computed by
// the server against the current registry, never stored) — see
// automation-routes.ts and automation-param-validation.ts. This file is the
// wiring: that a rule with issues shows the badge and a rule without one does
// not, and that trying to switch a broken rule ON is refused WITHOUT a round
// trip, with the exact toast List.dc.html shows.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND — see
// automation-rule-row.test.tsx for why.
//
// NOT unit-tested here, and driven in a browser instead: that the badge reads
// amber. jsdom loads no stylesheet, so a colour is not observable in it.

import assert from "node:assert/strict";
import { mock } from "node:test";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";

import { installRenderDom, settleChain as settle } from "../../test-dom.js";

import type { Rule } from "@main/types/automation";
import { rule as ruleOf } from "../../test-fixtures/automation-rules.js";

const teardown = installRenderDom();

const CALL_TRIGGER_ID = "call.by-name";

/** A trigger with a required "meter" string and a required "threshold"
 *  number, and an action with a required "targetId" enum — real registry
 *  shapes (spl.crossed-above, rosstalk.command), not a stub invention. */
const REGISTRY = {
  triggers: [
    { id: CALL_TRIGGER_ID, label: "Called by name (voice or HTTP)", channel: "cue:call", params: [{ key: "name", label: "Command name", type: "string" }] },
    {
      id: "spl.crossed-above",
      label: "SPL rises above",
      channel: "spl:metrics",
      params: [
        { key: "meter", label: "Meter", type: "string" },
        { key: "threshold", label: "Threshold (dB)", type: "number", min: 0, max: 140 },
      ],
    },
  ],
  conditions: [],
  actions: [
    {
      id: "rosstalk.command",
      label: "Send a RossTalk command",
      params: [{ key: "targetId", label: "Target", type: "enum", optionsFrom: "rosstalk-targets" }],
    },
    { id: "log.message", label: "Write a log message", params: [{ key: "message", label: "Message", type: "string" }] },
  ],
};

let RULES: Rule[] = [];

// Compute the same issues the server includes on a rules read.
const rulesWithIssues = () => ({ rules: RULES.map((r) => ({ ...r, issues: issuesFor(r) })), settings: { simulate: true, disarmed: false } });

const net = fakeNetwork({
  "GET /api/automation/plan-items": { items: [] },
  "GET /api/automation/propresenter-instances": { items: [] },
  "GET /api/automation/propresenter-macros": { items: [] },
  "GET /api/automation/registry": REGISTRY,
  "GET /api/automation/rules": rulesWithIssues,
  "GET /api/companion/pairs": { ok: true, pairs: [], buttons: [], customVariables: [] },
  "GET /api/cues/usage": {},
  "GET /api/integrations": { descriptors: [], states: [] },
  "GET /api/messaging": { version: 1, groups: [], quickMessages: [], quickReplies: [] },
  "GET /api/osc/targets": [],
  "GET /api/rosstalk/commands": [],
  "GET /api/rosstalk/targets": { targets: [] },
  "GET /api/state": { pcoConfigured: false, outputs: [] },
  "PATCH /api/automation/rules/:id": (req) => {
    const rule = { ...RULES.find((r) => req.path.endsWith(`/${r.id}`)), ...(req.body as object) } as Rule;
    return { ...rule, issues: issuesFor(rule) };
  },
});

/** A minimal stand-in for ruleIssues, over the same two rules this file uses —
 *  not imported from the real module, because this is a RENDERER test and the
 *  real validator's own correctness is proven in
 *  automation-param-validation.test.ts. This just has to agree with what a
 *  real server would say about these two specific rules. */
function issuesFor(r: Rule): { key: string; message: string; step: string; label: string }[] {
  const out: { key: string; message: string; step: string; label: string }[] = [];
  if (r.trigger.id === "spl.crossed-above") {
    if (!String(r.trigger.params.meter ?? "").trim()) {
      out.push({ step: "trigger", key: "meter", label: "Meter", message: "Required" });
    }
  }
  if (r.action.id === "rosstalk.command") {
    if (!String(r.action.params.targetId ?? "").trim()) {
      out.push({ step: "action", key: "targetId", label: "Target", message: "Pick a target" });
    }
  }
  return out;
}

const needsSetup = (over: Partial<Rule> = {}): Rule => ruleOf({
  id: "rule-spl",
  name: "SPL alarm cue",
  enabled: false,
  trigger: { id: "spl.crossed-above", params: { threshold: 95 } }, // meter missing
  action: { id: "rosstalk.command", params: {} }, // targetId missing
  ...over,
});

const clean = (over: Partial<Rule> = {}): Rule => ruleOf({
  id: "rule-clean",
  name: "Walk-in music",
  enabled: true,
  trigger: { id: CALL_TRIGGER_ID, params: { name: "walk_in" } },
  action: { id: "log.message", params: { message: "cue" } },
  ...over,
});

/** A cue pair — `<base>_on` / `<base>_off`, matched by cuePairs.ts on that
 *  naming convention alone. The OFF half's action is left unpicked
 *  (targetId missing), the one issue in the pair. */
const pair = (base: string): Rule[] => [
  {
    id: `rule-${base}_on`,
    name: `Rule ${base}_on`,
    enabled: true,
    trigger: { id: CALL_TRIGGER_ID, params: { name: `${base}_on` } },
    conditions: [],
    action: { id: "log.message", params: { message: "on" } },
    cooldownSec: 0,
    oncePerService: false,
  },
  {
    id: `rule-${base}_off`,
    name: `Rule ${base}_off`,
    enabled: false,
    trigger: { id: CALL_TRIGGER_ID, params: { name: `${base}_off` } },
    conditions: [],
    action: { id: "rosstalk.command", params: {} }, // targetId missing — the pair's one issue
    cooldownSec: 0,
    oncePerService: false,
  },
];

const { render, cleanup, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider } = await import("../../components/ui/tooltip-provider.js");
const { toast } = await import("../../components/ui/toast.js");
const { AutomationSection } = await import("./automation-section.js");

let client: InstanceType<typeof QueryClient> | null = null;

async function mount(tab: "rules" | "commands" = "rules") {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(TooltipProvider, null, React.createElement(AutomationSection, { tab })),
    ),
  );
  await settle();
}

const badge = (): HTMLElement | null => document.querySelector("[data-needs-setup]");
const switchFor = (name: string): HTMLButtonElement | null =>
  document.querySelector(`[data-rule-name="${name}"]`)?.closest("[data-rule-row]")?.querySelector('button[role="switch"]') ?? null;

beforeEach(() => {
  RULES = [];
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

describe("the Needs setup badge", () => {
  test("a rule with issues shows it, naming the fields", async () => {
    RULES = [needsSetup()];
    await mount();
    const b = badge();
    assert.ok(b, "no badge rendered for a rule with issues");
    assert.match(b!.textContent ?? "", /Needs setup: 2 fields/);
    assert.match(b!.getAttribute("title") ?? "", /Meter/);
    assert.match(b!.getAttribute("title") ?? "", /Target/);
  });

  test("a rule with no issues shows no badge at all", async () => {
    RULES = [clean()];
    await mount("commands");
    assert.equal(badge(), null, "a clean rule got a Needs setup badge");
  });

  // A pair's OFF half lost its target (a hand edit, or a restore from a
  // damaged file) — GET answers issues on that half, but PairRow never read
  // them at all. The first sign was the save that turned the half off, with
  // nothing on the list itself pointing at it. Reverting PairRowData.on/off
  // back to plain `Rule` (dropping their issues) or PairRow's `issues` prop
  // turns this red.
  test("a pair with an issue on one half shows the badge on the pair's own row", async () => {
    RULES = pair("projectors");
    await mount("commands");
    const row = document.querySelector('[data-cue-pair-row="projectors"]');
    assert.ok(row, "no pair row rendered");
    const b = row!.querySelector("[data-needs-setup]");
    assert.ok(b, "the pair's row showed no Needs setup badge over an issue on its OFF half");
    assert.match(b!.textContent ?? "", /Needs setup: 1 field/);
    assert.match(b!.getAttribute("title") ?? "", /Target/);
  });

  test("a pair with no issues on either half shows no badge", async () => {
    const [on, off] = pair("projectors");
    RULES = [on!, { ...off!, action: { id: "rosstalk.command", params: { targetId: "t1" } } }];
    await mount("commands");
    const row = document.querySelector('[data-cue-pair-row="projectors"]');
    assert.ok(row, "no pair row rendered");
    assert.equal(row!.querySelector("[data-needs-setup]"), null, "a clean pair got a Needs setup badge");
  });
});

describe("turning a needs-setup rule ON", () => {
  test("is refused without a round trip, with the toast List.dc.html shows", async () => {
    RULES = [needsSetup()];
    await mount();
    const errorSpy = mock.method(toast, "error");
    const sw = switchFor("SPL alarm cue");
    assert.ok(sw, "no switch rendered for the rule");
    await act(async () => {
      sw!.click();
    });
    await settle();
    // PATCHes only: the section's SSE reconnect can fire an unrelated GET in
    // this harness at any moment (see the next test), and counting that made
    // this guard fail on a slow CI runner with the refusal working.
    const patches = net.sent("PATCH /api/automation/rules/:id");
    assert.equal(patches.length, 0, `a refused enable must not even reach the server: ${JSON.stringify(patches)}`);
    assert.equal(errorSpy.mock.calls.length, 1);
    assert.equal(
      errorSpy.mock.calls[0]?.arguments[0],
      'Can\'t turn on "SPL alarm cue": 2 fields need attention. Open it to fix them.',
    );
    errorSpy.mock.restore();
  });

  test("turning it OFF is never refused, issues or not", async () => {
    RULES = [needsSetup({ enabled: true })];
    await mount();
    const sw = switchFor("SPL alarm cue");
    await act(async () => {
      sw!.click();
    });
    await settle();
    // At least one PATCH, not exactly one: the section's own SSE reconnect can
    // trigger an incidental refetch in this harness independent of the click,
    // and that GET is not what this guard is about — see
    // renderer-test-and-browser-gotchas for the same SSE-timing class of noise.
    assert.ok(
      net.sent("PATCH /api/automation/rules/:id").some((r) => r.url.endsWith("/rule-spl")),
      `turning a broken rule off must still reach the server, got ${JSON.stringify(net.sent("PATCH /api/automation/rules/:id"))}`,
    );
  });

  test("a clean rule's switch is never blocked", async () => {
    RULES = [clean({ enabled: false })];
    await mount("commands");
    const sw = switchFor("Walk-in music");
    await act(async () => {
      sw!.click();
    });
    await settle();
    assert.ok(
      net.sent("PATCH /api/automation/rules/:id").some((r) => r.url.endsWith("/rule-clean")),
      `a clean rule's switch must reach the server, got ${JSON.stringify(net.sent("PATCH /api/automation/rules/:id"))}`,
    );
  });
});
