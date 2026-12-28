// The automation log's two edges with the disk.
//
//  - init() replaced the in-memory list with the file's, so an entry recorded
//    before init (an engine event during startup) vanished.
//  - clear() emptied memory before its save, so a save that failed left the
//    operator's log gone from the screen while it was still on disk.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import type { AutomationLogEntry } from "../types/automation.js";

const DATA = tempDataDir("stage-automation-log-");
const FILE = path.join(DATA, "automation-log.json");

const entry = (ruleName: string): AutomationLogEntry => ({
  at: "2026-12-01T10:00:00.000Z",
  ruleId: ruleName,
  ruleName,
  triggerId: "t",
  actionId: "a",
  outcome: "fired",
  detail: "ok",
});

fs.writeFileSync(FILE, JSON.stringify([entry("from-disk")]));

const { automationLog } = await import("./automation-log.js");
const { DataStore } = await import("./data-store.js");

describe("automation log", () => {
  it("keeps an entry added before init, ahead of the file's", async () => {
    automationLog.add(entry("early"));
    await automationLog.init();
    assert.deepEqual(automationLog.list().map((e) => e.ruleName), ["early", "from-disk"]);
  });

  it("a clear whose save fails leaves the log in memory", async (t) => {
    t.mock.method(DataStore.prototype, "save", async () => {
      throw new Error("disk full");
    });
    await assert.rejects(automationLog.clear(), /disk full/);
    assert.deepEqual(automationLog.list().map((e) => e.ruleName), ["early", "from-disk"], "the log was emptied in memory though the save failed");
  });

  it("a clear that saves empties it", async () => {
    await automationLog.clear();
    assert.deepEqual(automationLog.list(), []);
    assert.deepEqual(JSON.parse(fs.readFileSync(FILE, "utf8")), []);
  });

  it("keeps an entry added while init is still reading the file", async (t) => {
    let release!: (rows: AutomationLogEntry[]) => void;
    t.mock.method(DataStore.prototype, "load", () => new Promise<AutomationLogEntry[]>((resolve) => (release = resolve)));
    const initializing = automationLog.init();
    automationLog.add(entry("during"));
    release([entry("from-disk")]);
    await initializing;
    assert.deepEqual(automationLog.list().map((e) => e.ruleName), ["during", "from-disk"], "an entry added during the read was dropped");
  });
});
