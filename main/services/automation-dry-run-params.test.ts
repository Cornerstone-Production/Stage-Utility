// A dry run refuses what the live run refuses.
//
// osc.send and rosstalk.command used to return "would send" BEFORE their
// manager had looked at the params, so Simulate said ok for a rule whose live
// run failed on its address or command. Each case below asserts the simulated
// and the live verdict together: a simulated result that differs from the live
// refusal is the bug. No packet leaves this process: the targets point at
// TEST-NET-1 and RossTalk's own simulate is on, so a live-path send never
// opens a socket (a bad param is refused before that anyway).

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-dry-run-params-", { home: true });

const { AUTOMATION_ACTIONS } = await import("./automation-actions.js");
const { oscManager } = await import("./osc-manager.js");
const { rosstalkManager } = await import("./rosstalk-manager.js");

const OSC_ID = "33333333-3333-4333-8333-333333333333";
let rossId = "";

before(async () => {
  await oscManager.importTargets([
    { id: OSC_ID, name: "Dry desk", enabled: true, config: { host: "192.0.2.10", port: 8000 } },
  ]);
  const list = await rosstalkManager.addTarget({ name: "Dry switcher" });
  rossId = list[list.length - 1].id;
  await rosstalkManager.setSimulate(true);
});

after(() => {
  oscManager.stop();
  rosstalkManager.stopAll();
});

const osc = AUTOMATION_ACTIONS["osc.send"];
const ross = AUTOMATION_ACTIONS["rosstalk.command"];

describe("osc.send", () => {
  test("a bad address fails in simulate as it does live", async () => {
    const params = { targetId: OSC_ID, address: "ch/01/mix/on" };
    const sim = await osc.run(params, { simulate: true });
    const live = await osc.run(params, { simulate: false });
    assert.equal(live.ok, false);
    assert.equal(sim.ok, false, `simulate said ok: ${JSON.stringify(sim)}`);
    assert.match(sim.detail, /must start with/);
  });

  test("an address past the codec's cap fails in simulate as it does live", async () => {
    const params = { targetId: OSC_ID, address: `/${"a".repeat(299)}` };
    const sim = await osc.run(params, { simulate: true });
    const live = await osc.run(params, { simulate: false });
    assert.equal(live.ok, false);
    assert.equal(sim.ok, false, `simulate said ok: ${JSON.stringify(sim)}`);
    assert.match(sim.detail, /address is at most 256/);
  });

  test("an unknown target fails in simulate", async () => {
    const sim = await osc.run({ targetId: "nope", address: "/x" }, { simulate: true });
    assert.equal(sim.ok, false);
  });

  test("a good one still simulates ok", async () => {
    const sim = await osc.run({ targetId: OSC_ID, address: "/ch/01/mix/on" }, { simulate: true });
    assert.equal(sim.ok, true);
    assert.match(sim.detail, /would send \/ch\/01\/mix\/on/);
  });
});

describe("rosstalk.command", () => {
  test("a bad command fails in simulate as it does live", async () => {
    const params = { targetId: rossId, commandId: "no-such-command" };
    const sim = await ross.run(params, { simulate: true });
    const live = await ross.run(params, { simulate: false });
    assert.equal(live.ok, false);
    assert.equal(sim.ok, false, `simulate said ok: ${JSON.stringify(sim)}`);
  });

  test("an out-of-range parameter fails in simulate", async () => {
    const sim = await ross.run({ targetId: rossId, commandId: "cc", bank: 1, cc: 999 }, { simulate: true });
    assert.equal(sim.ok, false);
  });

  test("a good one still simulates ok", async () => {
    const sim = await ross.run({ targetId: rossId, commandId: "ftb" }, { simulate: true });
    assert.equal(sim.ok, true);
    assert.match(sim.detail, /would send ftb/);
  });
});
