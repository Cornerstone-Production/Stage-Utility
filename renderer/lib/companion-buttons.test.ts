// A read of Companion that failed reaches /log, whichever way it failed: a request that
// threw, or Companion's own "ok: false" answer. Browse buttons and the page grid drew the
// sentence and logged nothing, so the evidence was gone with the page.
//
// Runs the queries' own queryFn, the function the components hand to react-query.

import { strict as assert } from "node:assert";
import { after, test } from "node:test";

import { installDom } from "../test-dom.js";
import { fakeNetwork } from "../../main/services/fixtures/fake-network.js";

const teardown = installDom();
after(() => teardown());

const { companionButtonsQuery } = await import("./companion-buttons.js");

test("a request that throws is logged on the companion tag and still rejects", async (t) => {
  const net = fakeNetwork({
    "GET /api/companion/buttons": () => {
      throw new TypeError("fetch failed");
    },
  }, t);
  await assert.rejects(() => companionButtonsQuery.queryFn(), /fetch failed/);
  assert.deepEqual(net.logs, [{ tag: "companion", message: "could not read Companion's pages: fetch failed" }]);
});

test("an ok:false answer is logged with Companion's reason and handed back unchanged", async (t) => {
  const net = fakeNetwork({ "GET /api/companion/buttons": { ok: false, reason: "Companion is not reachable", buttons: [] } }, t);
  const reply = await companionButtonsQuery.queryFn();
  assert.equal(reply.ok, false);
  assert.deepEqual(net.logs, [{ tag: "companion", message: "could not read Companion's pages: Companion is not reachable" }]);
});

test("a good read logs nothing", async (t) => {
  const net = fakeNetwork({ "GET /api/companion/buttons": { ok: true, buttons: [], pages: [] } }, t);
  await companionButtonsQuery.queryFn();
  assert.deepEqual(net.logs, []);
});
