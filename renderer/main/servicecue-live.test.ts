// The Live pill and the live row on a ServiceCue page, in the building and on the
// public page, read the same live position the recorders do.
//
// The public page reads only what publicLive() lets out (servicecue-publish-docs.ts),
// so each case runs the reader over that projection too: a field the reader needs
// and the allowlist drops turns the public page into a second answer.

import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import { publicLive } from "../../main/services/servicecue-publish-docs.js";
import { serviceCueLive } from "./servicecue-body.js";

const RUNNING = {
  mode: "item",
  currentItemId: "benediction",
  label: "Benediction",
  lengthSec: 90,
  liveStartAt: "2026-08-14T14:04:00.000Z",
  targetAt: null,
  serverNow: "2026-08-14T14:05:00.000Z",
  currentItemTitle: "Benediction",
  nextItemTitle: null,
  serviceTimeId: "st1",
  serviceTimeStartsAt: "2026-08-14T13:00:00.000Z",
  serviceEnded: false,
} as PcoLiveDTO;

/** Live parked on the trailing buffer item below SERVICE END: how every service ends. */
const PARKED = { ...RUNNING, currentItemId: "buffer", label: "Stream Buffer", serviceEnded: true } as PcoLiveDTO;

const COUNTDOWN = { ...RUNNING, mode: "preservice", currentItemId: null, liveStartAt: null, targetAt: "2026-08-21T13:00:00.000Z" } as PcoLiveDTO;

const both = (live: PcoLiveDTO) => [
  ["in the building", live],
  ["on the public page", publicLive(live) as PcoLiveDTO],
] as const;

describe("ServiceCue's live pill and row", () => {
  for (const [where, live] of both(RUNNING)) {
    test(`a running item is Live, ${where}`, () => {
      assert.deepEqual(serviceCueLive(live, true), { liveNow: true, currentItemId: "benediction" });
    });
  }

  for (const [where, live] of both(PARKED)) {
    test(`parked past SERVICE END is not Live, and the row stays where Live sits, ${where}`, () => {
      assert.deepEqual(serviceCueLive(live, true), { liveNow: false, currentItemId: "buffer" });
    });
  }

  for (const [where, live] of both(COUNTDOWN)) {
    test(`a countdown is not Live, ${where}`, () => {
      assert.deepEqual(serviceCueLive(live, true), { liveNow: false, currentItemId: null });
    });
  }

  test("a plan that is not the app's gets no live feed", () => {
    assert.deepEqual(serviceCueLive(RUNNING, false), { liveNow: false, currentItemId: null });
  });

  test("no live position (unheard, or nothing live) is not Live", () => {
    assert.deepEqual(serviceCueLive(null, true), { liveNow: false, currentItemId: null });
  });
});
