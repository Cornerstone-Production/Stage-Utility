// What the Companion import may name a cue's rules. The rule name is the button's label
// and page name as the operator sees them, and it reached the rule list, the spoken
// words and Home Assistant unbounded: a 1,000-character label or a line break in a page
// name was created as it came. A rule name is one short line, and an import that would
// make one says so and creates neither half.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("cue-import-names-");

const { cueRoutes } = await import("./cue-routes.js");
const { callRoute } = await import("./route-harness.js");
const { automationEngine } = await import("../automation-engine.js");
const { captureConsole } = await import("../fixtures/capture-console.js");

const browser = { origin: "http://stage.local:8788", host: "stage.local:8788" };
const button = (label: string) => ({ page: 1, row: 0, col: 1, label, pageId: "p1", actionIds: [] });

async function importPairs(pairs: unknown[]): Promise<{ created: string[]; skipped: { name: string; why: string }[] }> {
  const r = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", { method: "POST", headers: browser, body: { pairs } });
  assert.equal(r.status, 200, r.body);
  return r.json as { created: string[]; skipped: { name: string; why: string }[] };
}

describe("importing pairs whose words are not a short line", () => {
  test("a page name with a line break, or a label past a rule name's 120 characters, is skipped and creates neither half", async (t) => {
    captureConsole(t, "log");
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    const out = await importPairs([
      // A slug that differs from the base's is disambiguated by page, and the page name goes into the words.
      { base: "Projectors", slug: "pg_projectors", pageName: "Pg\none", on: button("Projectors ON"), off: button("Projectors OFF") },
      // 200 characters: the words a rule says may run to 500 (issuesFor takes them), the name it is listed under to 120.
      { base: `Lobby ${"x".repeat(194)}`, slug: "lobby", on: button("Lobby ON"), off: button("Lobby OFF") },
    ]);
    assert.deepEqual(out.created, [], "a pair with a bad rule name was created");
    const why = (slug: string) => out.skipped.filter((s) => s.name.startsWith(slug)).map((s) => s.why);
    // The line break is in the words too, so the rule editor's own check names it first.
    assert.deepEqual(why("pg_projectors"), Array(2).fill("Spoken as: Must be one line of at most 500 characters"), JSON.stringify(out.skipped));
    assert.deepEqual(why("lobby"), Array(2).fill("a rule name must be one line of at most 120 characters"), JSON.stringify(out.skipped));
    assert.equal(automationEngine.listRules().length, 0, "half a pair was left behind");
  });

  test("a pair with an ordinary name is created", async (t) => {
    captureConsole(t, "log");
    const out = await importPairs([{ base: "Lobby TVs", on: button("Lobby TVs ON"), off: button("Lobby TVs OFF") }]);
    assert.deepEqual(out.created, ["lobby_tvs_on", "lobby_tvs_off"]);
    assert.deepEqual(out.skipped, []);
  });
});
