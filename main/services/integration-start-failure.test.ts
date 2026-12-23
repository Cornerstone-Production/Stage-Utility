// One integration whose start throws at boot does not stop the server: it is
// that integration's failure, said once on an [integration-manager] line and on
// its row of the Integrations page, and every other integration still starts.
// Before, integrationManager.init() rejected at server.ts's top level, an
// uncaught exception, and the process exited before it listened, on every
// supervisor restart, so /log could not be read.
//
// The real server.ts in its own process (bootServer), with the OSC manager's
// start made to throw by a preloaded module: init() cannot run in a unit test
// (it starts the reconnect timers), and nothing stored makes a start throw
// once the stores keep what they cannot use aside.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { after, it } from "node:test";
import { bootServer } from "./fixtures/boot-server.js";

const PRELOAD = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "throwing-start.ts");
const dir = mkdtempSync(path.join(tmpdir(), "stage-start-failure-"));
after(() => rmSync(dir, { recursive: true, force: true }));

type Row = { id: string; connection: string; message: string | null };

it("an integration whose start throws is its row's error, said once, and the server listens", { timeout: 300_000 }, async () => {
  const rows: Row[][] = [];
  const booted = await bootServer(dir, 120_000, undefined, {
    preload: PRELOAD,
    whileUp: async (port) => {
      const states = async () => ((await (await fetch(`http://127.0.0.1:${port}/api/integrations`)).json()) as { states: Row[] }).states;
      rows.push(await states());
      // A list edit refreshes the row's summary: the failure must outlast it.
      const added = await fetch(`http://127.0.0.1:${port}/api/osc/targets`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Added" }) });
      assert.ok(added.ok, `adding a target answered ${added.status}`);
      rows.push(await states());
    },
  });
  assert.equal(booted.ended, "listening", `did not start:\n${booted.output.slice(-3000)}`);
  const lines = booted.output.split("\n");
  const said = lines.filter((l) => l.startsWith("[integration-manager] osc did not start: "));
  assert.equal(said.length, 1, booted.output.slice(-3000));
  assert.match(said[0]!, /boom\\n\[osc\] forged line/);
  assert.equal(lines.filter((l) => l.startsWith("[osc] forged")).length, 0, "the failure's text forged a line");
  assert.ok(lines.some((l) => l.startsWith("[integration-manager] init complete")), "the integrations after it did not start");
  for (const [i, states] of rows.entries()) {
    const osc = states.find((s) => s.id === "osc");
    assert.equal(osc?.connection, "error", `read ${i + 1}: ${JSON.stringify(osc)}`);
    assert.match(osc?.message ?? "", /did not start: boom/);
    assert.equal(states.find((s) => s.id === "rosstalk")?.connection === "error", false, "a start after it failed too");
  }
});
