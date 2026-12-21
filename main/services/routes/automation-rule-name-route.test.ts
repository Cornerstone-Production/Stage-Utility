// A rule's name on POST/PATCH /api/automation/rules: one short line, 400 otherwise.
// A rule already saved with a name past the rule can still be edited and saved back.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("automation-rule-name-");

const { automationRoutes } = await import("./automation-routes.js");
const { callRoute } = await import("./route-harness.js");
const { automationEngine } = await import("../automation-engine.js");
const { captureConsole } = await import("../fixtures/capture-console.js");
const { CALL_TRIGGER_ID } = await import("../cue-aliases.js");

const browser = { origin: "http://stage.local:8788", host: "stage.local:8788" };
const rule = (name: string) => ({
  name,
  enabled: false,
  conditions: [],
  trigger: { id: CALL_TRIGGER_ID, params: { name: `cue_${Math.abs(name.length)}`, says: "go" } },
  action: { id: "companion.press", params: {} },
});
const post = (body: unknown) => callRoute(automationRoutes, "/api/automation/rules", { method: "POST", headers: browser, body });

describe("a rule name", () => {
  test("a create refuses one with a line break, a direction override or past 120 characters, with 400", async (t) => {
    captureConsole(t, "log");
    for (const name of ["a\nb", "Pastor\u202e...", "x".repeat(121)]) {
      const out = await post(rule(name));
      assert.equal(out.status, 400, `${JSON.stringify(name).slice(0, 30)} answered ${out.status}: ${out.body}`);
      assert.match(out.body, /a rule name must be one line of at most 120 characters/);
    }
    assert.equal(automationEngine.listRules().length, 0);
  });

  test("a PATCH holds a new name to the rule and lets the stored one save back", async (t) => {
    captureConsole(t, "log");
    const made = await post(rule("Fine"));
    assert.equal(made.status, 201, made.body);
    const id = (made.json as { id: string }).id;
    const patch = (body: unknown) => callRoute(automationRoutes, `/api/automation/rules/${id}`, { method: "PATCH", headers: browser, body });
    assert.equal((await patch({ name: "two\nlines" })).status, 400);
    assert.equal((await patch({ name: "Renamed" })).status, 200);
  });

  test("one saved before the rule saves back unchanged, and a longer one does not", async (t) => {
    captureConsole(t, "log");
    const long = "L".repeat(200);
    const stored = await automationEngine.addRule(rule(long) as never);
    const patch = (body: unknown) => callRoute(automationRoutes, `/api/automation/rules/${stored.id}`, { method: "PATCH", headers: browser, body });
    assert.equal((await patch({ name: long, enabled: false })).status, 200, "the stored name was refused on its own save");
    assert.equal((await patch({ name: `${long}x` })).status, 400);
  });
});
