// A read of Companion that failed reaches /log, whichever way it failed: a request that
// threw, or Companion's own "ok: false" answer. Browse buttons and the page grid drew the
// sentence and logged nothing, so the evidence was gone with the page.
//
// Runs the queries' own queryFn, the function the components hand to react-query.

import { strict as assert } from "node:assert";
import { after, test } from "node:test";

import { installDom } from "../test-dom.js";
import { ok, stubFetchWithLog } from "../test-fixtures/fetch-log.js";

const teardown = installDom();
after(() => teardown());

const { companionButtonsQuery } = await import("./companion-buttons.js");

test("a request that throws is logged on the companion tag and still rejects", async () => {
  const f = stubFetchWithLog(() => {
    throw new TypeError("fetch failed");
  });
  try {
    await assert.rejects(() => companionButtonsQuery.queryFn(), /fetch failed/);
    assert.deepEqual(f.logs, [{ tag: "companion", message: "could not read Companion's pages: fetch failed" }]);
  } finally {
    f.restore();
  }
});

test("an ok:false answer is logged with Companion's reason and handed back unchanged", async () => {
  const f = stubFetchWithLog(() => ok({ ok: false, reason: "Companion is not reachable", buttons: [] }));
  try {
    const reply = await companionButtonsQuery.queryFn();
    assert.equal(reply.ok, false);
    assert.deepEqual(f.logs, [{ tag: "companion", message: "could not read Companion's pages: Companion is not reachable" }]);
  } finally {
    f.restore();
  }
});

test("a good read logs nothing", async () => {
  const f = stubFetchWithLog(() => ok({ ok: true, buttons: [], pages: [] }));
  try {
    await companionButtonsQuery.queryFn();
    assert.deepEqual(f.logs, []);
  } finally {
    f.restore();
  }
});
