// What a pair's ONE row shows and does, driven through the real section: the
// "Needs setup" badge over BOTH halves' issues, the service-guard marker over
// both halves' conditions, a half that arrives with no `issues` field at all,
// and what pressing the row and each Run sends.
//
// Written against the PairRow prop list as it was before it was cut down to the
// pair itself, and left passing through that rewrite: the row's own output is
// the contract, not the props.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND — see
// automation-rule-row.test.tsx for why.
//
// NOT unit-tested here, and driven in a browser instead: the badge's amber and
// the row's hover fill. jsdom loads no stylesheet.

import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { installRenderDom, settleChain as settle } from "../../test-dom.js";

import type { Rule } from "@main/types/automation";
import { rule as ruleOf } from "../../test-fixtures/automation-rules.js";

const teardown = installRenderDom();

const GUARD_ID = "service.is-not-live";

const REGISTRY = {
  triggers: [
    {
      id: "call.by-name",
      label: "Called by name (voice or HTTP)",
      channel: "cue:call",
      params: [{ key: "name", label: "Command name", type: "string" }],
    },
  ],
  conditions: [{ id: GUARD_ID, label: "No service is live", params: [] }],
  actions: [{ id: "log.message", label: "Write a log message", params: [] }],
};

type Issue = { key: string; message: string; step: string; label: string };
type Served = Rule & { issues?: Issue[] };

/** Served as given: a half with no `issues` key arrives with none, as an older server's would. */
let SERVED: Served[] = [];
let DISARMED = false;
let requests: { method: string; url: string; body: string | null }[] = [];

(globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  let body: unknown = {};
  if (method === "POST" && url.endsWith("/run")) {
    requests.push({ method, url, body: typeof init?.body === "string" ? init.body : null });
    body = { outcome: "fired", detail: "x" };
  } else if (url.includes("/api/automation/registry")) body = REGISTRY;
  else if (url.includes("/api/automation/rules")) body = { rules: SERVED, settings: { simulate: false, disarmed: DISARMED } };
  else if (url.includes("/api/automation/log")) body = { entries: [] };
  else if (url.includes("/api/automation/plan-items")) body = { items: [] };
  else if (url.includes("/api/rosstalk/targets")) body = { targets: [] };
  else if (url.includes("/api/rosstalk/commands")) body = [];
  else if (url.includes("/api/cues/tokens")) body = { tokens: [] };
  else if (url.includes("/api/companion/buttons")) body = { ok: true, buttons: [] };
  else if (url.includes("/api/companion/pairs")) body = { ok: true, pairs: [], buttons: [], customVariables: [] };
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
};

const { render, cleanup, act, fireEvent } = await import("@testing-library/react");
const React = (await import("react")).default;
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider } = await import("../../components/ui/tooltip-provider.js");
const { AutomationSection } = await import("./automation-section.js");

let client: InstanceType<typeof QueryClient> | null = null;

async function mount() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(TooltipProvider, null, React.createElement(AutomationSection, { tab: "commands" })),
    ),
  );
  await settle();
}

const issue = (key: string, label: string): Issue => ({ key, label, message: "Required", step: "action" });

const half = (which: "on" | "off", over: Partial<Served> = {}): Served => ({
  ...ruleOf({
    id: `rule-${which}`,
    name: `Projectors ${which.toUpperCase()}`,
    trigger: { id: "call.by-name", params: { name: `projectors_${which}` } },
  }),
  issues: [],
  ...over,
});

const row = (): Element => {
  const r = document.querySelector('[data-cue-pair-row="projectors"]');
  assert.ok(r, "no pair row rendered");
  return r!;
};
const badge = (): Element | null => row().querySelector("[data-needs-setup]");
const guard = (): string | null => row().querySelector("[data-service-guard]")?.getAttribute("data-service-guard") ?? null;

beforeEach(() => {
  SERVED = [half("on"), half("off")];
  DISARMED = false;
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

describe("a pair row's Needs setup badge", () => {
  test("counts both halves' issues together and names them all", async () => {
    SERVED = [half("on", { issues: [issue("a", "Meter")] }), half("off", { issues: [issue("b", "Target"), issue("c", "Level")] })];
    await mount();
    assert.match(badge()?.textContent ?? "", /Needs setup: 3 fields/);
    assert.equal(badge()?.getAttribute("data-needs-setup"), "3");
    const title = badge()?.getAttribute("title") ?? "";
    for (const label of ["Meter", "Target", "Level"]) assert.match(title, new RegExp(label));
  });

  test("an issue on the ON half alone shows it, and on the OFF half alone shows it", async () => {
    SERVED = [half("on", { issues: [issue("a", "Meter")] }), half("off")];
    await mount();
    assert.equal(badge()?.getAttribute("data-needs-setup"), "1");
    assert.match(badge()?.getAttribute("title") ?? "", /Meter/);
    cleanup();
    SERVED = [half("on"), half("off", { issues: [issue("b", "Target")] })];
    await mount();
    assert.equal(badge()?.getAttribute("data-needs-setup"), "1");
    assert.match(badge()?.getAttribute("title") ?? "", /Target/);
  });

  test("no issues on either half shows no badge", async () => {
    await mount();
    assert.equal(badge(), null);
  });

  test("a half served with no issues field counts as none, and the other half's still show", async () => {
    const on = half("on");
    delete on.issues;
    const off = half("off", { issues: [issue("b", "Target")] });
    SERVED = [on, off];
    await mount();
    assert.equal(badge()?.getAttribute("data-needs-setup"), "1");
    cleanup();
    const bare = half("off");
    delete bare.issues;
    const bareOn = half("on");
    delete bareOn.issues;
    SERVED = [bareOn, bare];
    await mount();
    assert.equal(badge(), null, "two halves with no issues field drew a badge, or threw");
  });
});

describe("a pair row's service-guard marker", () => {
  test("is 'on' only when BOTH halves carry the guard", async () => {
    SERVED = [half("on", { conditions: [{ id: GUARD_ID, params: {} }] }), half("off", { conditions: [{ id: GUARD_ID, params: {} }] })];
    await mount();
    assert.equal(guard(), "on");
  });

  test("is 'off' when only one half carries it, either one", async () => {
    SERVED = [half("on", { conditions: [{ id: GUARD_ID, params: {} }] }), half("off")];
    await mount();
    assert.equal(guard(), "off");
    cleanup();
    SERVED = [half("on"), half("off", { conditions: [{ id: GUARD_ID, params: {} }] })];
    await mount();
    assert.equal(guard(), "off");
  });

  test("is 'off' when neither does", async () => {
    await mount();
    assert.equal(guard(), "off");
  });
});

describe("a pair row's actions", () => {
  test("pressing the row opens the pair's one editor, named for the pair", async () => {
    await mount();
    assert.equal(document.querySelector('[role="dialog"]'), null);
    await act(async () => {
      fireEvent.click(document.querySelector('[aria-label="Projectors pair"]')!);
    });
    await settle();
    assert.ok(document.querySelector('[role="dialog"]'), "pressing the pair row opened no editor");
  });

  test("each Run posts to its own half, and the result lines name the half", async () => {
    await mount();
    const run = (id: string) => document.querySelector<HTMLButtonElement>(`[data-run-button][data-run-rule="${id}"]`)!;
    await act(async () => {
      fireEvent.click(run("rule-off"));
    });
    await settle();
    await act(async () => {
      fireEvent.click(run("rule-on"));
    });
    await settle();
    assert.deepEqual(
      requests.map((r) => r.url.split("/").at(-2)),
      ["rule-off", "rule-on"],
    );
    const lines = [...row().querySelectorAll("[data-run-half]")].map((n) => n.textContent ?? "");
    assert.equal(lines.length, 2);
    assert.ok(lines.some((l) => l.startsWith("On:")) && lines.some((l) => l.startsWith("Off:")));
  });

  test("a disarmed section disables both Runs, and pressing sends nothing", async () => {
    DISARMED = true;
    await mount();
    const buttons = [...row().querySelectorAll<HTMLButtonElement>("[data-run-button]")];
    assert.equal(buttons.length, 2);
    for (const b of buttons) {
      assert.equal(b.disabled, true);
      fireEvent.click(b);
    }
    await settle();
    assert.deepEqual(requests, []);
  });
});
