// What the settings routes in system-routes.ts refuse, and that a refusal changes
// nothing on disk. Driven through the route, since each bug lived in the route's
// own reading of a body it was handed.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const DIR = tempDataDir("stage-system-routes-bounds-", { home: true });

const { systemRoutes } = await import("./system-routes.js");
const { callRoute } = await import("./route-harness.js");

const post = (p: string, body: unknown) => callRoute(systemRoutes, p, { method: "POST", body });
/** settings.json as it reached the disk, not the cache. */
const onDisk = () => JSON.parse(fs.readFileSync(path.join(DIR, "settings.json"), "utf8")) as Record<string, unknown>;

describe("POST /api/timezone", () => {
  it("saves a zone, and null to follow the server clock", async () => {
    assert.equal((await post("/api/timezone", { timezone: null })).status, 200);
    assert.equal(onDisk().timezone, null);
    assert.equal((await post("/api/timezone", { timezone: "America/New_York" })).status, 200);
    assert.equal(onDisk().timezone, "America/New_York");
  });

  // A body that names no zone used to save null, "follow the host clock", with a 200:
  // on a UTC server that moves every schedule.
  for (const body of [{}, { timezone: 5 }, { timezone: "" }, { timezone: "  " }, { timezone: "Mars/Base" }]) {
    it(`refuses ${JSON.stringify(body)} with 400 and keeps the saved zone`, async () => {
      const r = await post("/api/timezone", body);
      assert.equal(r.status, 400, r.body);
      assert.equal(onDisk().timezone, "America/New_York");
    });
  }
});

describe("POST /api/backup/schedule", () => {
  // A newline in the destination wrote a forged line to the service journal on the next backup.
  for (const destination of ["/mnt/nas/bk\n[updater] update applied: v9.9.9 installed", "/mnt/\u0007bell", `/${"d".repeat(1024)}`]) {
    it(`refuses the destination ${JSON.stringify(destination).slice(0, 40)} with 400 and saves nothing`, async () => {
      const before = onDisk().backupSchedule;
      const r = await post("/api/backup/schedule", { destination });
      assert.equal(r.status, 400, r.body);
      assert.deepEqual(onDisk().backupSchedule, before);
    });
  }

  it("takes a path, and blank for the data directory", async () => {
    assert.equal((await post("/api/backup/schedule", { destination: "/mnt/nas/stage-backups" })).status, 200);
    assert.equal((onDisk().backupSchedule as { destination: string }).destination, "/mnt/nas/stage-backups");
    assert.equal((await post("/api/backup/schedule", { destination: "" })).status, 200);
  });
});
