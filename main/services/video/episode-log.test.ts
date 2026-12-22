// episode-log.test.ts — what a pair's [video] lines last announced.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { EpisodeLog } from "./episode-log.js";

function recorder() {
  const said: string[] = [];
  return { said, say: { started: () => said.push("started"), ended: () => said.push("ended") } };
}

test("a line when an episode starts and another when it ends, nothing while it holds", () => {
  const log = new EpisodeLog();
  const r = recorder();
  log.note("k", null, r.say);
  log.note("k", 1, r.say);
  log.note("k", 1, r.say);
  log.note("k", 1, r.say);
  log.note("k", null, r.say);
  log.note("k", null, r.say);
  assert.deepEqual(r.said, ["started", "ended"]);
});

test("a new id while an episode is still announced is an end then a start, in that order", () => {
  const log = new EpisodeLog();
  const r = recorder();
  log.note("k", 1, r.say);
  log.note("k", 2, r.say);
  assert.deepEqual(r.said, ["started", "ended", "started"]);
});

test("pairs are independent", () => {
  const log = new EpisodeLog();
  const r = recorder();
  log.note("a", 1, r.say);
  log.note("b", null, r.say);
  assert.deepEqual(r.said, ["started"]);
});

test("prune forgets a pair that left, so its return announces afresh and ends nothing", () => {
  const log = new EpisodeLog();
  const r = recorder();
  log.note("a", 1, r.say);
  log.prune(new Set());
  log.note("a", 1, r.say);
  assert.deepEqual(r.said, ["started", "started"]);
  log.prune(new Set(["a"]));
  log.note("a", 1, r.say);
  assert.deepEqual(r.said, ["started", "started"], "a pair still present is kept: its episode is not announced again");
});

test("forgetFeed forgets that feed's pairs on every output and no other", () => {
  const log = new EpisodeLog();
  const r = recorder();
  log.note("out1\u0000cam", 1, r.say);
  log.note("out2\u0000cam", 1, r.say);
  log.note("out1\u0000other", 1, r.say);
  log.forgetFeed("cam");
  // A forgotten pair announces its episode afresh; the kept one says nothing.
  r.said.length = 0;
  const said = (key: string) => {
    const before = r.said.length;
    log.note(key, 1, r.say);
    return r.said.length > before;
  };
  assert.deepEqual([said("out1\u0000cam"), said("out2\u0000cam"), said("out1\u0000other")], [true, true, false]);
});
