// A stored slot of the wrong shape does not stop the server: it boots, serves
// /api/state, says once which slot it skipped, and leaves slots.json exactly as
// it was. Both shapes here once made every boot exit, a crash loop under a
// supervisor until someone edited the file by hand:
//
//   a numeric personId, with a service type selected: `raw.trim is not a
//   function` in normalizePcoPersonId, from StageController.init
//   a null slot, with no service type at all: `Cannot set properties of null`
//   in the link migration, on load
//
// The real server.ts in its own process on a seeded data dir: an in-process
// init() shares the stores' caches, so it would not read what is on disk.
// Every id and name is invented.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { bootServer } from "./fixtures/boot-server.js";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const TYPE = "100";
const good = { id: "s-good", channel: "01", order: 0, link: { kind: "static", label: "Pastor", color: "#334455" } };
const VIEWS = [{ id: "display-1", name: "Wall", kind: "slots", surface: "display", createdAt: "", boardId: "b-1" }];

function seed(slots: unknown[], serviceTypeId: string | null, planId: string | null = null): { dir: string; slotsFile: string; bytes: Buffer } {
  const dir = mkdtempSync(path.join(tmpdir(), "stage-slot-boot-"));
  dirs.push(dir);
  writeFileSync(
    path.join(dir, "settings.json"),
    JSON.stringify({ serviceTypeId, planId, outputs: [{ id: "display-1", name: "Wall", viewId: "display-1" }] }),
  );
  writeFileSync(path.join(dir, "views.json"), JSON.stringify(VIEWS));
  const slotsFile = path.join(dir, "slots.json");
  // v4 and complete, so nothing but the bug could have a reason to rewrite it.
  writeFileSync(
    slotsFile,
    JSON.stringify(
      planId
        ? { version: 4, boards: { "b-1": { name: "Wall", columnWidthIn: null, createdAt: "" } }, defaults: { "b-1": { [TYPE]: [good] } }, overrides: { "b-1": { [planId]: { serviceTypeId: TYPE, sortDate: null, slots } } } }
        : { version: 4, boards: { "b-1": { name: "Wall", columnWidthIn: null, createdAt: "" } }, defaults: { "b-1": { [TYPE]: slots } }, overrides: {} },
      null,
      2,
    ),
  );
  return { dir, slotsFile, bytes: readFileSync(slotsFile) };
}

describe("a stored slot of the wrong shape, at boot", { timeout: 120_000 }, () => {
  it("a numeric personId with a service type selected: boots, logs once, file untouched", async () => {
    const s = seed([good, { id: "s-bad", channel: "02", order: 1, link: { kind: "pco", matchBy: "person", personId: 5 } }], TYPE);
    const r = await bootServer(s.dir);
    assert.equal(r.ended, "listening", `the server did not start:\n${r.output.slice(-3000)}`);
    assert.equal(r.stateStatus, 200);
    const said = r.output.split("\n").filter((l) => l.startsWith("[slots] board b-1 default:100: slot 2"));
    assert.equal(said.length, 1, `expected one line about the skipped slot:\n${said.join("\n") || r.output.slice(-3000)}`);
    assert.match(said[0]!, /link\.personId must be text/);
    assert.deepEqual(readFileSync(s.slotsFile), s.bytes, "slots.json changed");
  });

  it("a numeric personId in this plan's own layout: boots, logs once, file untouched", async () => {
    // The same crash through the other branch of resolve: a plan override.
    const s = seed([good, { id: "s-bad", channel: "02", order: 1, link: { kind: "pco", matchBy: "person", personId: 5 } }], TYPE, "200");
    const r = await bootServer(s.dir);
    assert.equal(r.ended, "listening", `the server did not start:\n${r.output.slice(-3000)}`);
    assert.equal(r.stateStatus, 200);
    assert.equal(r.output.split("\n").filter((l) => l.startsWith("[slots] board b-1 plan:200: slot 2")).length, 1, r.output.slice(-3000));
    assert.deepEqual(readFileSync(s.slotsFile), s.bytes, "slots.json changed");
  });

  it("a null slot with no service type: boots, file untouched", async () => {
    const s = seed([good, null], null);
    const r = await bootServer(s.dir);
    assert.equal(r.ended, "listening", `the server did not start:\n${r.output.slice(-3000)}`);
    assert.equal(r.stateStatus, 200);
    assert.deepEqual(readFileSync(s.slotsFile), s.bytes, "slots.json changed");
  });

  it("a null slot with a service type selected: boots, logs once, file untouched", async () => {
    const s = seed([null, good], TYPE);
    const r = await bootServer(s.dir);
    assert.equal(r.ended, "listening", `the server did not start:\n${r.output.slice(-3000)}`);
    assert.equal(r.stateStatus, 200);
    assert.equal(r.output.split("\n").filter((l) => l.startsWith("[slots] board b-1 default:100: slot 1")).length, 1, r.output.slice(-3000));
    assert.deepEqual(readFileSync(s.slotsFile), s.bytes, "slots.json changed");
  });
});
