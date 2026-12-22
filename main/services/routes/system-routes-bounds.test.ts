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
  // A relative one resolved against wherever the service manager started the server.
  for (const destination of ["/mnt/nas/bk\n[updater] update applied: v9.9.9 installed", "/mnt/\u0007bell", `/${"d".repeat(1024)}`, "backups", "./nas/bk", "~/backups"]) {
    it(`refuses the destination ${JSON.stringify(destination).slice(0, 40)} with 400 and saves nothing`, async () => {
      const before = onDisk().backupSchedule;
      const r = await post("/api/backup/schedule", { destination });
      assert.equal(r.status, 400, r.body);
      assert.deepEqual(onDisk().backupSchedule, before);
    });
  }

  it("a destination stored before the rule saves back, beside a change to another field", async () => {
    const { settingsStore } = await import("../settings-store.js");
    const old = "/mnt/bk\nold";
    await settingsStore.patch({ backupSchedule: { ...(onDisk().backupSchedule as object), destination: old } as never });
    assert.equal((await post("/api/backup/schedule", { destination: old, keep: 4 })).status, 200);
    assert.equal((onDisk().backupSchedule as { keep: number }).keep, 4);
  });

  it("takes a path, and blank for the data directory", async () => {
    assert.equal((await post("/api/backup/schedule", { destination: "/mnt/nas/stage-backups" })).status, 200);
    assert.equal((onDisk().backupSchedule as { destination: string }).destination, "/mnt/nas/stage-backups");
    assert.equal((await post("/api/backup/schedule", { destination: "" })).status, 200);
  });
});

// A field of the wrong type was dropped and the route answered 200, so the caller
// read a change as saved that was not. typedFields answers 400 naming the field.
const { automationRoutes } = await import("./automation-routes.js");
const { brandingRoutes } = await import("./branding-routes.js");
const { displaySettingsRoutes } = await import("./display-settings-routes.js");
const { presetRoutes } = await import("./preset-routes.js");
const { viewRoutes } = await import("./view-routes.js");

describe("a partial-update field of the wrong type is a 400, and saves nothing", () => {
  type Route = typeof systemRoutes;
  const CASES: [Route, string, string, Record<string, unknown>][] = [
    [systemRoutes, "POST", "/api/taper-window", { preMin: "30" }],
    [systemRoutes, "POST", "/api/reconnect-schedule", { leadMin: "30" }],
    [systemRoutes, "POST", "/api/update/auto", { hour: "3" }],
    [systemRoutes, "POST", "/api/update/auto", { mode: "nightly-ish" }],
    [systemRoutes, "POST", "/api/backup/schedule", { keep: "5" }],
    [systemRoutes, "POST", "/api/backup/schedule", { enabled: "yes" }],
    [displaySettingsRoutes, "POST", "/api/baptism-auto-start", { enabled: true, testimonyKeyword: 7 }],
    [brandingRoutes, "POST", "/api/branding", { monochrome: "yes" }],
    [automationRoutes, "POST", "/api/automation/settings", { simulate: "true" }],
    [viewRoutes, "PATCH", "/api/layout-templates/any", { name: 5, layout: { objects: [], canvas: { width: 1920, height: 1080 } } }],
    [presetRoutes, "PATCH", "/api/presets/any", { name: 5 }],
  ];
  for (const [route, method, p, body] of CASES) {
    it(`${method} ${p} ${JSON.stringify(body)}`, async () => {
      const before = fs.readFileSync(path.join(DIR, "settings.json"), "utf8");
      const r = await callRoute(route, p, { method, body });
      assert.equal(r.status, 400, r.body);
      assert.equal(fs.readFileSync(path.join(DIR, "settings.json"), "utf8"), before);
    });
  }
});

describe("a wrong-typed field's 400 names the type it must be, in the words a restore uses", () => {
  const CASES: [string, Record<string, unknown>, string][] = [
    ["/api/taper-window", { preMin: "30" }, "body.preMin must be a number"],
    ["/api/update/auto", { dayOfWeek: "Sunday" }, "body.dayOfWeek must be a number or null"],
    ["/api/backup/schedule", { enabled: "yes" }, "body.enabled must be true or false"],
  ];
  for (const [p, body, said] of CASES) {
    it(`${p} ${JSON.stringify(body)}`, async () => {
      const r = await post(p, body);
      assert.equal(r.status, 400, r.body);
      assert.equal((r.json as { error: string }).error, said);
    });
  }
  it("a text field", async () => {
    const r = await callRoute(brandingRoutes, "/api/branding", { method: "POST", body: { name: 5 } });
    assert.equal((r.json as { error: string }).error, "body.name must be text");
  });
});

describe("saved config snapshots", () => {
  it("a name past 100 characters, or on two lines, is refused and saves nothing", async () => {
    for (const name of ["n".repeat(101), "Sunday\nAM", 7]) {
      const r = await post("/api/config/snapshots", { name });
      assert.equal(r.status, 400, r.body);
    }
    assert.deepEqual((await callRoute(systemRoutes, "/api/config/snapshots")).json, []);
  });

  it("deleting one that is not there, or a malformed id, is 404; one that is, 200", async () => {
    const saved = await post("/api/config/snapshots", { name: "n".repeat(100) });
    assert.equal(saved.status, 201, saved.body);
    const id = (saved.json as { id: string }).id;
    const del = (p: string) => callRoute(systemRoutes, p, { method: "DELETE" });
    assert.equal((await del("/api/config/snapshots/a.b")).status, 404);
    assert.equal((await del("/api/config/snapshots/does-not-exist")).status, 404);
    assert.equal((await del(`/api/config/snapshots/${id}`)).status, 200);
    assert.equal((await del(`/api/config/snapshots/${id}`)).status, 404);
  });
});

describe("how many snapshots a server keeps", () => {
  it("a save past MAX_SNAPSHOTS is 409 and writes nothing; one deleted makes room", async () => {
    const { MAX_SNAPSHOTS } = await import("../config-snapshot.js");
    const dir = path.join(DIR, "snapshots");
    fs.mkdirSync(dir, { recursive: true });
    const have = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).length;
    for (let i = have; i < MAX_SNAPSHOTS; i++) fs.writeFileSync(path.join(dir, `filler-${i}.json`), "{}");
    const r = await post("/api/config/snapshots", { name: "One more" });
    assert.equal(r.status, 409, r.body);
    assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".json")).length, MAX_SNAPSHOTS);
    fs.rmSync(path.join(dir, `filler-${MAX_SNAPSHOTS - 1}.json`));
    assert.equal((await post("/api/config/snapshots", { name: "One more" })).status, 201);
  });
});

describe("saves in flight together at the snapshot cap", () => {
  it("at MAX_SNAPSHOTS - 1, three at once save exactly one", async () => {
    const { MAX_SNAPSHOTS } = await import("../config-snapshot.js");
    const dir = path.join(DIR, "snapshots");
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
    for (let i = 0; i < MAX_SNAPSHOTS - 1; i++) fs.writeFileSync(path.join(dir, `filler-${i}.json`), "{}");
    const answers = (await Promise.all([0, 1, 2].map((i) => post("/api/config/snapshots", { name: `Race ${i}` })))).map((r) => r.status).sort();
    assert.deepEqual(answers, [201, 409, 409]);
    assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".json")).length, MAX_SNAPSHOTS);
  });
});

