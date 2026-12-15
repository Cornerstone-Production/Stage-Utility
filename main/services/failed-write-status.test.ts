// A route that catches a failed write answers it as the server's fault.
//
// Route catches that turn a thrown error into a reply used to answer 400 for every
// error, so a disk that was full or read-only read, to the client, as its own bad
// request. These drive RemoteServer's real handler on a real socket with a data
// folder that really refuses writes (mode 0500: the temp file the atomic write
// opens cannot be created, EACCES), and read the status a client receives. The
// same routes still answer 400 for a body they refuse, which is what keeps the
// fix from being "answer 500 for everything".
//
// Not run as root, which can write to a read-only folder: the tests skip, saying so.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";

import { serveOnSocket, type SocketServer } from "./fixtures/socket-server.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-failed-write-status-", { home: true });

const { RemoteServer } = await import("./remote-server.js");
const { settingsStore } = await import("./settings-store.js");
const { automationEngine } = await import("./automation-engine.js");
const { stageController } = await import("./stage-controller.js");
const { pcoService } = await import("./pco-service.js");
// As integrationManager.init() does at boot: Planning Center's credentials are loaded (none here).
pcoService.configure(null, null);
const { checklistTicksStore } = await import("./checklist-ticks-store.js");

let server: SocketServer;
let ruleId = "";
const asRoot = process.getuid?.() === 0;

const RULE = {
  conditions: [],
  name: "House lights",
  trigger: { id: "spl.crossed-above", params: { meter: "carbonite::1", threshold: 95 } },
  action: { id: "rosstalk.command", params: { targetId: "t1", commandId: "cut" } },
};

before(async () => {
  // Read once while the folder is writable: a failed READ refuses every later save (data-store.ts).
  await settingsStore.patch({});
  // The checklist routes act on the selected plan.
  (stageController as unknown as { state: { planId: string | null } }).state.planId = "plan-1";
  await checklistTicksStore.set("plan-1", "seeded", true); // a clear with nothing ticked writes nothing
  ruleId = (await automationEngine.addRule({ ...RULE, enabled: false } as never)).id;
  server = await serveOnSocket(new RemoteServer().handle);
});
after(async () => {
  await fs.chmod(TMP, 0o700);
  await server.close();
});

const send = (method: string, pathname: string, body: unknown) =>
  server.send(method, pathname, {
    headers: { "content-type": "application/json", host: server.host, origin: `http://${server.host}` },
    body: JSON.stringify(body),
  });

/** A called-by-name trigger whose name the engine refuses: a body the caller got wrong. */
const BAD_CUE = { id: "call.by-name", params: { name: "Bad Name!" } };

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** Each route that catches a store write: the request that saves, and one it refuses. */
const ROUTES: ReadonlyArray<{ name: string; method: string; path: () => string; save: unknown; refused?: unknown }> = [
  { name: "PATCH /api/automation/rules/:id", method: "PATCH", path: () => `/api/automation/rules/${ruleId}`, save: { name: "Lights up" }, refused: { trigger: BAD_CUE } },
  { name: "POST /api/automation/rules", method: "POST", path: () => "/api/automation/rules", save: { ...RULE, name: "Another" }, refused: { ...RULE, trigger: BAD_CUE } },
  { name: "POST /api/hour-cycle", method: "POST", path: () => "/api/hour-cycle", save: { hourCycle: "24h" }, refused: { hourCycle: "99h" } },
  { name: "POST /api/icon-color", method: "POST", path: () => "/api/icon-color", save: { key: "x", color: "#ff0000" }, refused: { key: "x", color: "red" } },
  { name: "POST /api/icon-glyph", method: "POST", path: () => "/api/icon-glyph", save: { key: "x", glyph: "star" }, refused: { key: "x", glyph: "not a name!" } },
  { name: "POST /api/timezone", method: "POST", path: () => "/api/timezone", save: { timezone: "America/Chicago" }, refused: { timezone: "Mars/Base" } },
  { name: "POST /api/layout-images", method: "POST", path: () => "/api/layout-images", save: { dataUrl: PNG }, refused: { dataUrl: "data:text/plain;base64,aGk=" } },
  { name: "POST /api/history/milestones", method: "POST", path: () => "/api/history/milestones", save: { date: "2026-01-04", label: "Easter" }, refused: { date: "soon", label: "Easter" } },
  { name: "POST /api/pco/checklist/tick", method: "POST", path: () => "/api/pco/checklist/tick", save: { key: "a", done: true }, refused: { key: "a" } },
  { name: "POST /api/pco/checklist/clear", method: "POST", path: () => "/api/pco/checklist/clear", save: {} },
];

describe("recalling a snapshot", () => {
  it("that nothing was saved under is the caller's mistake, a 400, not a failed read of the server's disk", async () => {
    const answer = await send("POST", "/api/config/snapshots/no-such-snapshot/recall", {});
    assert.equal(answer.status, 400, answer.body);
    assert.match(JSON.parse(answer.body).error, /no saved snapshot/);
  });

  it("whose file holds invalid JSON is a damaged store, a 503, and says so without naming the file's path", async () => {
    await fs.mkdir(path.join(TMP, "snapshots"), { recursive: true });
    await fs.writeFile(path.join(TMP, "snapshots", "damaged.json"), "{ not json");
    const answer = await send("POST", "/api/config/snapshots/damaged/recall", {});
    assert.equal(answer.status, 503, answer.body);
    assert.match(JSON.parse(answer.body).error, /damaged/);
    assert.ok(!answer.body.includes(TMP), answer.body);
  });
});

describe("a route whose write fails", { skip: asRoot ? "root can write to a read-only folder" : false }, () => {
  for (const route of ROUTES) {
    it(`${route.name} answers 400 for a refused body (where it can) and 500 when the disk refuses the save`, async () => {
      if (route.refused !== undefined) {
        const refused = await send(route.method, route.path(), route.refused);
        assert.equal(refused.status, 400, `a refused body: ${refused.body}`);
      }

      await fs.chmod(TMP, 0o500);
      try {
        const failed = await send(route.method, route.path(), route.save);
        assert.equal(failed.status, 500, `a failed write answered ${failed.status}: ${failed.body}`);
        assert.ok(!failed.body.includes(TMP), `the body names the data folder: ${failed.body}`);
      } finally {
        await fs.chmod(TMP, 0o700);
      }
    });
  }
});
