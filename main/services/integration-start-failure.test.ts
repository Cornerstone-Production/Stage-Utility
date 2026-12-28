// One integration whose start throws at boot does not stop the server: it is
// that integration's failure, said once on an [integration-manager] line and on
// its row of the Integrations page, and every other integration still starts.
// Before, integrationManager.init() rejected at server.ts's top level, an
// uncaught exception, and the process exited before it listened, on every
// supervisor restart, so /log could not be read.
//
// A start that threw before it read its list leaves that list empty in memory,
// and saving it whole would replace every stored entry: an edit is refused
// until a restart reads it, and the file is left as it was.
//
// The real server.ts in its own process (bootServer), with the OSC targets'
// read made to throw by a preloaded module: only a fresh process shows the
// server listening, and nothing stored makes a start throw once the stores keep
// what they cannot use aside.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { after, it } from "node:test";
import { bootServer } from "./fixtures/boot-server.js";

const PRELOAD = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "throwing-start.ts");
const dir = mkdtempSync(path.join(tmpdir(), "stage-start-failure-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const TARGETS = [
  { id: "11111111-1111-4111-8111-111111111111", name: "Desk", enabled: false, offMeansOff: true, config: { host: "192.0.2.10", port: 53000 } },
  { id: "33333333-3333-4333-8333-333333333333", name: "Media", enabled: false, offMeansOff: true, config: { host: "192.0.2.11", port: 53000 } },
];
writeFileSync(path.join(dir, "osc-targets.json"), JSON.stringify(TARGETS, null, 2));

type Row = { id: string; connection: string; message: string | null };

it("an integration whose start throws is its row's error, said once, refuses edits, and the server listens", { timeout: 300_000 }, async () => {
  const rows: Row[][] = [];
  const refused = { status: 0, text: "" };
  const edits: string[] = [];
  const booted = await bootServer(dir, 120_000, undefined, {
    preload: PRELOAD,
    whileUp: async (port) => {
      const states = async () => ((await (await fetch(`http://127.0.0.1:${port}/api/integrations`)).json()) as { states: Row[] }).states;
      rows.push(await states());
      const added = await fetch(`http://127.0.0.1:${port}/api/osc/targets`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Added" }) });
      refused.status = added.status;
      refused.text = await added.text();
      // An id the empty list lacks: the refusal comes before a 404.
      for (const method of ["PATCH", "DELETE"]) {
        const r = await fetch(`http://127.0.0.1:${port}/api/osc/targets/${TARGETS[0]!.id}`, { method, headers: { "content-type": "application/json" }, ...(method === "PATCH" ? { body: JSON.stringify({ name: "Renamed" }) } : {}) });
        edits.push(`${method} ${r.status}`);
      }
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
  assert.equal(refused.status, 503, `adding a target to the unread list answered ${JSON.stringify(refused)}`);
  assert.match(refused.text, /osc-targets\.json did not load when the server started, so they cannot be changed until that integration starts/);
  assert.deepEqual(edits, ["PATCH 503", "DELETE 503"]);
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "osc-targets.json"), "utf8")), TARGETS, "an edit to the unread list replaced the stored targets");
  for (const [i, states] of rows.entries()) {
    const osc = states.find((s) => s.id === "osc");
    assert.equal(osc?.connection, "error", `read ${i + 1}: ${JSON.stringify(osc)}`);
    assert.match(osc?.message ?? "", /did not start: boom/);
    assert.equal(states.find((s) => s.id === "rosstalk")?.connection === "error", false, "a start after it failed too");
  }
});

it("the video service's start throwing is the video row's error, and the server listens", { timeout: 300_000 }, async () => {
  const videoDir = mkdtempSync(path.join(tmpdir(), "stage-start-failure-video-"));
  after(() => rmSync(videoDir, { recursive: true, force: true }));
  let video: Row | undefined;
  const booted = await bootServer(videoDir, 120_000, undefined, {
    preload: path.join(path.dirname(PRELOAD), "throwing-video-start.ts"),
    whileUp: async (port) => {
      video = ((await (await fetch(`http://127.0.0.1:${port}/api/integrations`)).json()) as { states: Row[] }).states.find((s) => s.id === "video");
    },
  });
  assert.equal(booted.ended, "listening", `did not start:\n${booted.output.slice(-3000)}`);
  assert.equal(booted.output.split("\n").filter((l) => l.startsWith("[integration-manager] video did not start: video feeds unreadable")).length, 1);
  assert.equal(video?.connection, "error", JSON.stringify(video));
  assert.match(video?.message ?? "", /did not start: video feeds unreadable/);
});
