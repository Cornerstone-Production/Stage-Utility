import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { START_GRACE_MS } from "../../../main/services/live-service-gate.js";
import { homeMode, PRESERVICE_LIVE_WINDOW_MS } from "./home-mode.js";

const NOW = Date.parse("2026-08-16T15:00:00.000Z");

/** Planning Center counting down to a start `seconds` from NOW (negative: passed, nothing live). */
const countdown = (seconds: number) => ({ mode: "preservice", targetAt: new Date(NOW + seconds * 1000).toISOString() }) as PcoLiveDTO;

describe("home mode", () => {
  test("no live payload at all is idle", () => {
    assert.equal(homeMode(true, null, NOW), "idle");
  });

  test('"not known yet" is its own answer, never "idle"', () => {
    // The flash this exists for: pco:live hydrates on its own channel, so for
    // the first frames of every visit to Home there is no payload. Reading that
    // as "idle" made Home filter its cards on a guess and then correct itself -
    // mid-service, the whole rest-of-the-week set drew and was taken away.
    //
    // "unknown" is not "idle" and not "live". It is the caller's cue to draw
    // nothing, which is why visibleCards cannot be handed one.
    assert.equal(homeMode(false, null, NOW), "unknown");
    assert.notEqual(homeMode(false, null, NOW), homeMode(true, null, NOW));
  });

  test("a payload that WOULD be live is still unknown until the channel answers", () => {
    // The same instant, told two ways: the value is not the point, the fact
    // that it has arrived is. A hydrating channel has no mode at all.
    const item = { mode: "item", currentItemId: "i1" } as PcoLiveDTO;
    assert.equal(homeMode(false, item, NOW), "unknown");
    assert.equal(homeMode(false, countdown(20 * 60), NOW), "unknown");
  });

  test('mode "none" is idle, even though a payload exists', () => {
    // The server sends mode "none" to say the service ENDED. Treating any
    // payload as live leaves Home in service mode all week - the same mistake
    // the context bar guards against one layer down.
    assert.equal(homeMode(true, { mode: "none" } as PcoLiveDTO, NOW), "idle");
  });

  test("a live item is live", () => {
    assert.equal(homeMode(true, { mode: "item", currentItemId: "i1" } as PcoLiveDTO, NOW), "live");
  });

  test("a countdown past its start by more than the grace is idle", () => {
    // Planning Center stays in preservice past the start while nobody drives
    // Live, until rollover or, in manual plan mode, for days. Home's grid stayed
    // live all that time; automation had gone quiet half an hour after the start.
    assert.equal(homeMode(true, countdown(-40 * 60), NOW), "idle");
  });

  test("a countdown just past its start stays live through the grace, and no longer", () => {
    // A late start. The grid and the Needs attention card inside it ask this one
    // function, so neither can keep the live mood a second longer than the other.
    const grace = START_GRACE_MS / 1000;
    assert.equal(homeMode(true, countdown(-10 * 60), NOW), "live");
    assert.equal(homeMode(true, countdown(-grace), NOW), "live");
    assert.equal(homeMode(true, countdown(-grace - 1), NOW), "idle");
  });

  test("parked past SERVICE END is idle", () => {
    // Live stays in the trailing buffer item below SERVICE END until somebody
    // moves it: the service is over, the recorders have closed, and Home kept
    // the live mood (and "the service is live and OBS is idle") regardless.
    const parked = { mode: "item", currentItemId: "buffer", serviceEnded: true } as PcoLiveDTO;
    assert.equal(homeMode(true, parked, NOW), "idle");
  });

  test("pre-service close to the start is live", () => {
    // The half hour before a service is exactly when an operator is watching
    // this screen. Counting down is participating; showing the Thursday view
    // is not.
    assert.equal(homeMode(true, countdown(20 * 60), NOW), "live");
  });

  test("pre-service DAYS out is idle", () => {
    // This is the bug a real install showed: PCO reports "preservice" from
    // whenever it knows about the next service, so Home read
    // "Service starts 1d 15h" on a Thursday and hid the readiness list -
    // exactly when that list is the point of the page.
    assert.equal(homeMode(true, countdown(39 * 60 * 60), NOW), "idle");
  });

  test("the boundary is inclusive, and just past it is idle", () => {
    assert.equal(homeMode(true, countdown(PRESERVICE_LIVE_WINDOW_MS / 1000), NOW), "live");
    assert.equal(homeMode(true, countdown(PRESERVICE_LIVE_WINDOW_MS / 1000 + 1), NOW), "idle");
  });

  test("an unknown time to start is idle, not a guess", () => {
    // Guessing "live" puts a countdown in front of someone all week; guessing
    // "idle" at worst shows the readiness list during a service, which is
    // wrong but not misleading.
    assert.equal(homeMode(true, { mode: "preservice", targetAt: null, serviceTimeStartsAt: null } as PcoLiveDTO, NOW), "idle");
  });

  test("a running item is live regardless of any countdown", () => {
    // Once an item is live the service IS happening; the pre-service window
    // has nothing to say about it.
    assert.equal(homeMode(true, { mode: "item", currentItemId: "i1", targetAt: null } as PcoLiveDTO, NOW), "live");
  });
});
