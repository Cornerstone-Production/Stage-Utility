// A report that failed is sent again. Until one lands the server sends this page no
// channel a page must name, so a PVP countdown would sit stale until the page's
// channels next changed. api-subscribe-order.test.ts holds the order they go in.

import assert from "node:assert/strict";
import { test } from "node:test";

import { createSubscribeReporter, SUBSCRIBE_RETRY_MS } from "./subscribe-reporter.js";

const turn = () => new Promise<void>((r) => setImmediate(r));

test("a failed report goes again after the wait, with the channels as they are then, and stops once one lands", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent: string[][] = [];
  let channels = ["pvp:status"];
  let down = true;
  const failures: unknown[] = [];
  const reporter = createSubscribeReporter(
    () => channels,
    async (c) => {
      sent.push(c);
      if (down) throw new Error("refused");
    },
    (err) => failures.push(err),
  );
  reporter.report();
  await turn();
  assert.equal(failures.length, 1);
  t.mock.timers.tick(SUBSCRIBE_RETRY_MS - 1);
  assert.equal(sent.length, 1, "it did not wait");

  channels = ["pvp:status", "pvp:time"];
  down = false;
  t.mock.timers.tick(1);
  await turn();
  assert.deepEqual(sent.at(-1), channels);
  t.mock.timers.tick(SUBSCRIBE_RETRY_MS * 3);
  await turn();
  assert.equal(sent.length, 2, "it went on reporting after one landed");
});

test("a change of channels before the wait is up takes the retry's place", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let sent = 0;
  const reporter = createSubscribeReporter(
    () => [],
    async () => {
      if (++sent === 1) throw new Error("refused");
    },
    () => {},
  );
  reporter.report();
  await turn();
  reporter.report();
  await turn();
  t.mock.timers.tick(SUBSCRIBE_RETRY_MS * 2);
  await turn();
  assert.equal(sent, 2);
});
