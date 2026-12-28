// POST /api/update/exit-for-update through RemoteServer's real request handler
// (`handle`, the one the HTTP server is given), on a real loopback socket: the
// route's own method check, the run state the updater gives it, and the restart
// lock it reads. exit-for-update.test.ts covers who may ask; this covers the one
// line in system-routes.ts that wires it, which no direct call can see.

import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-exit-route-", { home: true });

const { RemoteServer } = await import("../remote-server.js");
const { updater } = await import("../updater.js");
const { stageController } = await import("../stage-controller.js");
const { setWayOut } = await import("./relaunch.js");
const { EXIT_TOKEN_HEADER } = await import("./exit-for-update.js");
type ExitTicket = import("./exit-for-update.js").ExitTicket;

// Were the route to accept, the way out would exit this process: recorded instead.
const left: number[] = [];
setWayOut((code) => void left.push(code));

function ask(port: number, method: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: "/api/update/exit-for-update", headers }, (res) => {
      let body = "";
      res.on("data", (c: Buffer) => (body += c.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("through the real handler: idle, held, and not a POST", async (t) => {
  const server = http.createServer(new RemoteServer().handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;

  // No update running: whatever is presented.
  const idle = await ask(port, "POST", { [EXIT_TOKEN_HEADER]: "FAKE-TOKEN-1" });
  assert.equal(idle.status, 409, idle.body);
  assert.equal((JSON.parse(idle.body) as { reason: string }).reason, "no-update");

  // A run in progress with its token, while Planning Center has not been read since
  // this process started: the restart lock holds (service-activity.ts unknownHolds).
  const inner = updater as unknown as { status: { phase: string }; exitTicket: ExitTicket };
  const phase = inner.status.phase;
  inner.status.phase = "updating";
  t.after(() => (inner.status.phase = phase));
  const token = inner.exitTicket.issue();
  assert.equal(stageController.serviceTimesKnown(), false, "the lock this case relies on is not held");
  const held = await ask(port, "POST", { [EXIT_TOKEN_HEADER]: token });
  assert.equal(held.status, 409, held.body);
  assert.equal((JSON.parse(held.body) as { reason: string }).reason, "restart-held");

  // The route answers a POST only: a GET is not this route's to answer.
  const get = await ask(port, "GET", { [EXIT_TOKEN_HEADER]: token });
  assert.ok(!/"reason"\s*:/.test(get.body) && get.status !== 409, `a GET was answered by the route: ${get.status} ${get.body}`);

  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(left, [], "the route let the server leave");
});
