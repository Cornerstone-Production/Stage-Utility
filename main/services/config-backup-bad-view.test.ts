// A box that already holds a view a save would refuse, as an import before
// views were checked could leave one: its backups are taken, the view on disk is
// never touched by them, every backup names it on one log line, and a restore of
// that backup lands, leaving out or cleaning only what it must, each on a
// [config-snapshot] line, and its reply names the view it left out.
// Every id and name is invented.
//
// Runs in order: the backups first, then a restore through the real route, whose
// landing exits the process (stood in for below) and holds the restore lock.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("su-backup-bad-view-", { home: true });

// On disk before any store module loads, as on a box that has run for a while.
const VIEWS = [
  { id: "v-1", name: "Main", kind: "custom", createdAt: "" },
  { id: "v-2", name: "Odd kind", kind: "wall", createdAt: "" },
  { id: "v-3", name: "Odd surface", kind: "custom", createdAt: "", surface: 5 },
];
const VIEWS_FILE = path.join(TMP, "views.json");
fs.writeFileSync(VIEWS_FILE, JSON.stringify(VIEWS, null, 2));
const before = fs.readFileSync(VIEWS_FILE);

const { configSnapshot } = await import("./config-snapshot.js");
const { backupScheduler } = await import("./backup-scheduler.js");
const { recordConsole } = await import("./fixtures/console-record.js");
const { serveOnSocket } = await import("./fixtures/socket-server.js");
const { RemoteServer } = await import("./remote-server.js");
// The controller listens for the account; imported for that.
await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
// As integrationManager.init() does at boot: Planning Center's credentials are loaded (none here).
pcoHttp.configure(null, null);

after(() => backupScheduler.stop());

/** The one line a backup says about the stored views a restore would change. */
const BACKUP_LINE =
  `[config-snapshot] backup carries views.json as it is; a restore of it would clean or leave out: ` +
  `view "Odd kind" (v-2)'s kind was "wall"; not a kind this app has; the view left out | ` +
  `view "Odd surface" (v-3)'s surface was 5; dropped back to its default`;
const backupLines = (lines: string[]) => lines.filter((l) => l.startsWith("[config-snapshot] backup"));

describe("a box already holding a view a save would refuse", () => {
  it("names it at start-up", async (t) => {
    const said = recordConsole(t);
    // Start-up names each bad field, worded as what a restore would do.
    assert.deepEqual(await configSnapshot.checkOnDisk(), []);
    const lines = said.text("warn");
    assert.ok(lines.some((l) => l.includes(`stored view "Odd kind" (v-2)'s kind was "wall"`)), lines.join("\n"));
    assert.ok(lines.some((l) => l.includes(`stored view "Odd surface" (v-3)'s surface was 5`)), lines.join("\n"));
  });

  it("a scheduled backup runs, leaves views.json as it was, and names both views on one line", async (t) => {
    const said = recordConsole(t);
    await backupScheduler.setSchedule({ enabled: true, destination: path.join(TMP, "backups") });
    // The real timer path: start() checks at once, and a schedule never run is due.
    backupScheduler.start();
    while (!(await backupScheduler.getSchedule()).lastRunAt) await new Promise((r) => setTimeout(r, 20));
    // Saved before the older copies are pruned: the next test's run would join this one.
    await (backupScheduler as unknown as { running: Promise<unknown> | null }).running;
    backupScheduler.stop();
    assert.equal((await backupScheduler.getSchedule()).lastError, null);
    assert.deepEqual(backupLines(said.text("warn", "log")), [BACKUP_LINE]);
    assert.ok(fs.readFileSync(VIEWS_FILE).equals(before), "a backup changed views.json");
  });

  it("Back up now does the same, once per backup", async (t) => {
    const said = recordConsole(t);
    const sched = await backupScheduler.runNow();
    assert.equal(sched.lastError, null);
    assert.deepEqual(backupLines(said.text("warn", "log")), [BACKUP_LINE]);
    assert.ok(fs.readFileSync(VIEWS_FILE).equals(before), "a backup changed views.json");
  });

  it("says nothing when every view is clean", async (t) => {
    fs.writeFileSync(VIEWS_FILE, JSON.stringify([VIEWS[0]], null, 2));
    try {
      const said = recordConsole(t);
      await backupScheduler.runNow();
      await configSnapshot.build();
      assert.deepEqual(backupLines(said.text("warn", "log")), []);
    } finally {
      fs.writeFileSync(VIEWS_FILE, before);
    }
  });

  it("the backup carries views.json as it is, and a restore of it through the route says what it left out", async (t) => {
    const said = recordConsole(t);
    const snapshot = await configSnapshot.build();
    assert.deepEqual(snapshot.files["views.json"], VIEWS, "the backup does not carry views.json as it is");
    assert.ok(fs.readFileSync(VIEWS_FILE).equals(before), "taking a backup changed views.json");

    // The route exits ~1.2 s after it answers; that exit is caught here, not taken.
    const realExit = process.exit;
    let exited: (code: unknown) => void = () => {};
    const exit = new Promise((resolve) => (exited = resolve));
    process.exit = ((code?: unknown) => exited(code)) as typeof process.exit;
    const server = await serveOnSocket(new RemoteServer().handle);
    try {
      said.lines.length = 0;
      const r = await server.send("POST", "/api/config/import", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bundle: snapshot }),
      });
      assert.equal(r.status, 200, r.body);
      const reply = JSON.parse(r.body) as { leftOut?: unknown };
      assert.deepEqual(reply.leftOut, [`Left out view "Odd kind": this version does not know its kind. It is still in the backup file.`]);
      await exit;
    } finally {
      process.exit = realExit;
      await server.close();
    }

    const restoreLines = said.text("warn", "log").filter((l) => l.startsWith("[config-snapshot] restore:"));
    assert.deepEqual(restoreLines, [
      `[config-snapshot] restore: view "Odd kind" (v-2)'s kind was "wall"; not a kind this app has; the view left out`,
      `[config-snapshot] restore: view "Odd surface" (v-3)'s surface was 5; dropped back to its default`,
    ]);
    const restored = JSON.parse(fs.readFileSync(VIEWS_FILE, "utf8")) as unknown;
    assert.deepEqual(restored, [VIEWS[0], { id: "v-3", name: "Odd surface", kind: "custom", createdAt: "" }]);
  });
});
