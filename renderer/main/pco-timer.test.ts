import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import { computePcoTimer } from "./pco-timer.js";

const NOW = Date.parse("2026-08-14T14:05:00.000Z");

const ITEM = {
  mode: "item",
  currentItemId: "i1",
  label: "Benediction",
  lengthSec: 120,
  liveStartAt: "2026-08-14T14:04:00.000Z",
  targetAt: null,
  serverNow: "2026-08-14T14:05:00.000Z",
  currentItemTitle: "Benediction",
  nextItemTitle: null,
  serviceTimeId: "st1",
  serviceTimeStartsAt: "2026-08-14T13:00:00.000Z",
} as PcoLiveDTO;

describe("computePcoTimer", () => {
  test("a malformed live start shows no timer, not NaN", () => {
    assert.equal(computePcoTimer({ ...ITEM, liveStartAt: "not a date" }, NOW), null);
  });

  test("a malformed pre-service target shows no timer, not NaN", () => {
    const pre = { ...ITEM, mode: "preservice", liveStartAt: null, targetAt: "not a date" } as PcoLiveDTO;
    assert.equal(computePcoTimer(pre, NOW), null);
  });

  test("a running item counts down", () => {
    assert.equal(computePcoTimer(ITEM, NOW)?.seconds, 60);
  });

  test("A FRAME NEVER ADDS TIME: an item drawn with a `now` from before its start reads its length", () => {
    // The frame that starts an item is drawn with the last tick's `now`, up to
    // a second before liveStartAt. It read 2:01 (and a count-up −0:01).
    const start = Date.parse(ITEM.liveStartAt!);
    assert.equal(computePcoTimer(ITEM, start - 600)?.seconds, 120);
    assert.equal(computePcoTimer({ ...ITEM, lengthSec: null }, start - 600)?.seconds, 0);
  });

  test("an item parked past SERVICE END has nothing to count", () => {
    // Every surface that draws this timer (the bar, the dashboards, the layout
    // Timer, ServiceCue) went on counting the trailing buffer item, and into
    // "Over", after the service had ended and the recorders had closed.
    assert.equal(computePcoTimer({ ...ITEM, serviceEnded: true }, NOW), null);
  });
});
