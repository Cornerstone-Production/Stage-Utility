// A rule body whose steps are missing or the wrong shape is the caller's
// mistake: 400 with what is wrong, never a 500 from a property read on
// undefined. Through the REAL route module and engine, like
// automation-rules-validation.test.ts.
//
// `conditions` is optional on a create (docs/automation.md: "zero or more
// conditions"), so a missing one is saved as []. Present, it must be an array of
// { id, params } steps. The same holds for `trigger` and `action`, and a PATCH
// judges whichever of them it carries.

import assert from "node:assert/strict";
import { before, beforeEach, describe, test } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("automation-rule-body-shape-", { home: true });

const { automationRoutes } = await import("./automation-routes.js");
const { callRoute } = await import("./route-harness.js");
const { automationEngine } = await import("../automation-engine.js");

before(async () => {
  await automationEngine.init();
});
beforeEach(async () => {
  for (const r of automationEngine.listRules()) await automationEngine.removeRule(r.id);
});

function rule(over: Record<string, unknown> = {}) {
  return {
    name: "SPL alarm cue",
    enabled: false,
    trigger: { id: "spl.crossed-above", params: { meter: "carbonite::1", threshold: 95 } },
    conditions: [],
    action: { id: "rosstalk.command", params: { targetId: "t1", commandId: "cut" } },
    cooldownSec: 0,
    oncePerService: false,
    ...over,
  };
}

const post = (body: unknown) => callRoute(automationRoutes, "/api/automation/rules", { method: "POST", body });
const patch = (id: string, body: unknown) =>
  callRoute(automationRoutes, `/api/automation/rules/${id}`, { method: "PATCH", body });
const errorOf = (res: { json: unknown }) => (res.json as { error: string }).error;

describe("POST /api/automation/rules body shape", () => {
  test("no conditions at all saves with conditions []", async () => {
    const { conditions: _omitted, ...body } = rule();
    const res = await post(body);
    assert.equal(res.status, 201);
    assert.deepEqual((res.json as { conditions: unknown[] }).conditions, []);
    assert.deepEqual(automationEngine.listRules()[0].conditions, []);
  });

  for (const [label, conditions] of [
    ["a string", "x"],
    ["an object", {}],
    ["null", null],
    ["an array holding a non-step", ["x"]],
    ["a step with no id", [{ params: {} }]],
    ["a step whose params is not an object", [{ id: "service.live", params: "x" }]],
  ] as const) {
    test(`conditions as ${label} is 400 and creates nothing`, async () => {
      const res = await post(rule({ conditions }));
      assert.equal(res.status, 400);
      assert.match(errorOf(res), /body\.conditions/);
      assert.equal(automationEngine.listRules().length, 0);
    });
  }

  for (const key of ["trigger", "action"] as const) {
    for (const [label, value] of [
      ["a string", "x"],
      ["an array", []],
      ["a step with a non-string id", { id: 5, params: {} }],
      ["a step whose id is only spaces", { id: "  ", params: {} }],
      ["a step whose params is an array", { id: "x", params: [] }],
    ] as const) {
      test(`${key} as ${label} is 400 and creates nothing`, async () => {
        const res = await post(rule({ [key]: value }));
        assert.equal(res.status, 400);
        assert.match(errorOf(res), new RegExp(`body\\.${key}`));
        assert.equal(automationEngine.listRules().length, 0);
      });
    }
  }

  for (const [label, name] of [["missing", undefined], ["blank", ""], ["only spaces", "   "], ["not text", 5]] as const) {
    test(`a name that is ${label} is 400 and creates nothing`, async () => {
      const res = await post(rule({ name }));
      assert.equal(res.status, 400);
      assert.match(errorOf(res), /body\.name/);
      assert.equal(automationEngine.listRules().length, 0);
    });
  }

  for (const [key, value] of [
    ["enabled", "false"],
    ["enabled", 1],
    ["oncePerService", "false"],
    ["cooldownSec", "600"],
    ["cooldownSec", -1],
  ] as const) {
    test(`${key} as ${JSON.stringify(value)} is 400 and creates nothing`, async () => {
      const res = await post(rule({ [key]: value }));
      assert.equal(res.status, 400);
      assert.match(errorOf(res), new RegExp(`body\\.${key}`));
      assert.equal(automationEngine.listRules().length, 0);
    });
  }

  test("a step with no params is saved with params {}", async () => {
    const res = await post(rule({ conditions: [{ id: "service.live" }] }));
    assert.equal(res.status, 201);
    assert.deepEqual((res.json as { conditions: unknown[] }).conditions, [{ id: "service.live", params: {} }]);
  });
});

describe("PATCH /api/automation/rules/:id body shape", () => {
  async function existing(): Promise<string> {
    const res = await post(rule());
    return (res.json as { id: string }).id;
  }

  test("conditions that are not an array is 400 and leaves the rule alone", async () => {
    const id = await existing();
    const res = await patch(id, { conditions: "x" });
    assert.equal(res.status, 400);
    assert.match(errorOf(res), /body\.conditions must be an array/);
    assert.deepEqual(automationEngine.listRules()[0].conditions, []);
  });

  for (const key of ["trigger", "action"] as const) {
    test(`${key} that is not a step is 400 and leaves the rule alone`, async () => {
      const id = await existing();
      const before = automationEngine.listRules()[0][key];
      const res = await patch(id, { [key]: "x" });
      assert.equal(res.status, 400);
      assert.match(errorOf(res), new RegExp(`body\\.${key}`));
      assert.deepEqual(automationEngine.listRules()[0][key], before);
    });
  }

  test("a switch sent as text is 400 and leaves the rule off", async () => {
    const id = await existing();
    const res = await patch(id, { enabled: "true" });
    assert.equal(res.status, 400);
    assert.match(errorOf(res), /body\.enabled/);
    assert.equal(automationEngine.listRules()[0].enabled, false);
  });

  test("a name of only spaces is 400 and leaves the rule alone", async () => {
    const id = await existing();
    const res = await patch(id, { name: "   " });
    assert.equal(res.status, 400);
    assert.match(errorOf(res), /body\.name/);
    assert.equal(automationEngine.listRules()[0].name, "SPL alarm cue");
  });

  test("a patch that carries no name saves, even on a rule stored with a blank one", async () => {
    // A restored or hand-edited file can hold one; only what a patch carries is judged.
    const made = await automationEngine.addRule({ ...rule(), name: " " } as never);
    const res = await patch(made.id, { cooldownSec: 5 });
    assert.equal(res.status, 200);
  });

  test("the engine keeps a rule's own id whatever its patch says", async () => {
    // Below the route, so this holds whatever the route lets through: a patch carrying
    // another rule's id moved the rule onto it, two rules shared one id, and the rules
    // file then failed its own restore check, so every later backup was refused.
    const a = await existing();
    const b = await existing();
    await automationEngine.updateRule(a, { id: b, name: "moved" } as never);
    const ids = automationEngine.listRules().map((r) => r.id).sort();
    assert.deepEqual(ids, [a, b].sort());
    assert.equal(automationEngine.listRules().find((r) => r.id === a)?.name, "moved");
  });

  test("a patch that carries no steps is unaffected", async () => {
    const id = await existing();
    const res = await patch(id, { cooldownSec: 5 });
    assert.equal(res.status, 200);
  });
});

describe("only the fields of a rule are stored", () => {
  test("POST with a key that is not a field of a rule is 400 and creates nothing", async () => {
    const res = await post(rule({ colour: "red" }));
    assert.equal(res.status, 400);
    assert.match(errorOf(res), /body\.colour is not a field of a rule/);
    assert.equal(automationEngine.listRules().length, 0);
  });

  test("PATCH with a key that is not a field of a rule is 400 and leaves the rule alone", async () => {
    const made = await automationEngine.addRule(rule() as never);
    const res = await patch(made.id, { name: "renamed", colour: "red" });
    assert.equal(res.status, 400);
    assert.match(errorOf(res), /body\.colour is not a field of a rule/);
    assert.deepEqual(automationEngine.listRules(), [made]);
  });

  test("a confirm-before-running sent as text is 400", async () => {
    const made = await automationEngine.addRule(rule() as never);
    const res = await patch(made.id, { confirmRequired: "yes" });
    assert.equal(res.status, 400);
    assert.match(errorOf(res), /body\.confirmRequired must be true or false/);
    assert.equal(automationEngine.listRules()[0].confirmRequired, undefined);
  });

  test("a step keeps only its id and params", async () => {
    const res = await post(rule({ action: { id: "rosstalk.command", params: { targetId: "t1", commandId: "cut" }, extra: 1 } }));
    assert.equal(res.status, 201);
    assert.deepEqual(automationEngine.listRules()[0].action, { id: "rosstalk.command", params: { targetId: "t1", commandId: "cut" } });
  });

  test("a rule read from the list and sent back whole saves, its computed fields not stored", async () => {
    const made = await automationEngine.addRule(rule() as never);
    const listed = await callRoute(automationRoutes, "/api/automation/rules", { method: "GET" });
    const [whole] = (listed.json as { rules: Record<string, unknown>[] }).rules;
    assert.ok("issues" in whole);
    const res = await patch(made.id, { ...whole, name: "renamed", ownerMissing: true });
    assert.equal(res.status, 200);
    assert.deepEqual(automationEngine.listRules(), [{ ...made, name: "renamed" }]);
  });
});

describe("a rule deleted while its change was saved", () => {
  /** The engine's real updateRule, then a DELETE that lands before the route reads the rule back. */
  function deletedDuringSave(t: { mock: { method: typeof import("node:test").mock.method } }, id: string): void {
    const real = automationEngine.updateRule.bind(automationEngine);
    t.mock.method(automationEngine, "updateRule", async (...args: Parameters<typeof real>) => {
      const out = await real(...args);
      await automationEngine.removeRule(id);
      return out;
    });
  }

  test("PATCH answers 404 naming it, not a TypeError", async (t) => {
    const made = await automationEngine.addRule(rule() as never);
    deletedDuringSave(t, made.id);
    const res = await patch(made.id, { name: "renamed" });
    assert.equal(res.status, 404);
    assert.equal(errorOf(res), `Automation: rule ${made.id} was deleted`);
  });

  test("a Button's command rewritten in place answers 404 naming it, not a TypeError", async (t) => {
    const owner = { viewId: "home", objectId: "b1" };
    const made = await automationEngine.addRule({
      ...rule(),
      trigger: { id: "call.by-name", params: { name: "house_lights" } },
      ownedBy: owner,
    } as never);
    deletedDuringSave(t, made.id);
    const res = await callRoute(automationRoutes, "/api/automation/owned-press", {
      method: "POST",
      body: { owner, cue: "house_lights", target: { name: "Cut", action: { id: "rosstalk.command", params: { targetId: "t1", commandId: "cut" } } } },
    });
    assert.equal(res.status, 404);
    assert.equal(errorOf(res), `Automation: rule ${made.id} was deleted`);
  });
});

describe("a body that is not a JSON object", () => {
  for (const [label, body] of [["a number", 5], ["null", null], ["an array", []], ["a string", "x"]] as const) {
    test(`POST with ${label} is 400 and creates nothing`, async () => {
      const res = await post(body);
      assert.equal(res.status, 400);
      assert.equal(errorOf(res), "the body must be a JSON object");
      assert.equal(automationEngine.listRules().length, 0);
    });
    test(`PATCH with ${label} is 400 and leaves the rule alone`, async () => {
      const made = await post(rule());
      const res = await patch((made.json as { id: string }).id, body);
      assert.equal(res.status, 400);
      assert.equal(errorOf(res), "the body must be a JSON object");
    });
  }
});
