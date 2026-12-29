// POST /api/config/import with a body that is not an object.
//
// The route accepts the bundle itself or {bundle}, and told them apart with
// `"bundle" in body`, which throws on a JSON null or a string: the answer was a
// 500, as if the server had failed, for a request that was simply wrong. It is a
// 400 now, saying the body must be an object, and nothing is restored.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { recordConsole } from "./fixtures/console-record.js";
import { serveOnSocket, type SocketServer } from "./fixtures/socket-server.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-import-body-", { home: true });
recordConsole();

const { RemoteServer } = await import("./remote-server.js");
const { configSnapshot } = await import("./config-snapshot.js");

let server: SocketServer;
const realApply = configSnapshot.apply;
let reached = 0;

before(async () => {
  (configSnapshot as unknown as Record<string, unknown>).apply = async () => {
    reached += 1;
    throw new Error("stubbed: nothing is restored");
  };
  server = await serveOnSocket(new RemoteServer().handle);
});

after(async () => {
  (configSnapshot as unknown as Record<string, unknown>).apply = realApply;
  await server.close();
});

for (const body of ["null", '"a string"', "42", "true"]) {
  test(`a body of ${body} is a 400, and restores nothing`, async () => {
    reached = 0;
    const r = await server.send("POST", "/api/config/import", { headers: { "Content-Type": "application/json" }, body });
    assert.equal(r.status, 400, `answered ${r.status}`);
    assert.match(r.body, /must be a JSON object/);
    assert.equal(reached, 0);
  });
}
