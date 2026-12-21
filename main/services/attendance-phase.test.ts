// The bug these exist to prevent: the 60-minute post-service taper was configured,
// read from settings every tick, and unreachable. PCO reports mode "preservice"
// whenever a service time exists and no item is live — the normal state the moment
// an operator drops out of live mode after the benediction — and the preservice
// branch returned before the taper check could run. Every Sunday's attendance
// curve stopped dead at the last item instead of tracking the room emptying.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PcoLiveDTO } from "../types/stage.js";
import { RAMP_GRACE_MS, classifyPhase, inTaper, type PhaseContext } from "./attendance-phase.js";
import { makeLive } from "./fixtures/live-dto.js";

const SERVICE_START = Date.parse("2026-08-09T15:30:00Z"); // 10:30 America/Chicago
const HOUR = 60 * 60_000;

/** No item live, but PCO still reports the service time — the post-benediction state. */
function preservice(over: Partial<PcoLiveDTO> = {}): PcoLiveDTO {
  return makeLive({
    mode: "preservice",
    label: "Service starts",
    targetAt: new Date(SERVICE_START).toISOString(),
    serviceTimeId: "st-1",
    serviceTimeStartsAt: new Date(SERVICE_START).toISOString(),
    ...over,
  });
}

/** A live plan item running. */
function item(over: Partial<PcoLiveDTO> = {}): PcoLiveDTO {
  return { ...preservice(), mode: "item", currentItemId: "item-1", label: "Sermon", ...over };
}

const ctx = (over: Partial<PhaseContext> = {}): PhaseContext => ({
  hasOpenRecord: false,
  endedAt: null,
  // Default: the held record covered a service that actually ran, which is what
  // the taper is for. Cases about a ramp-only record set this to null.
  heldServiceStartedAt: new Date(SERVICE_START).toISOString(),
  preMs: 60 * 60_000,
  postMs: 60 * 60_000,
  ...over,
});

describe("post-service taper", () => {
  // The regression. Service ended 11:50, we are at 12:05, PCO says "preservice"
  // because the service time is still set. The taper has 45 minutes left to run.
  const ENDED = Date.parse("2026-08-09T16:50:00Z"); // 11:50 local
  const ended = new Date(ENDED).toISOString();

  it("keeps sampling in preservice mode after the service ends", () => {
    const phase = classifyPhase(preservice(), ctx({ endedAt: ended }), ENDED + 15 * 60_000);
    assert.equal(phase, "post", "the taper must not be shadowed by the preservice branch");
  });

  it("runs for the full configured window", () => {
    const c = ctx({ endedAt: ended });
    assert.equal(classifyPhase(preservice(), c, ENDED + 59 * 60_000), "post");
    assert.equal(classifyPhase(preservice(), c, ENDED + HOUR), "post", "inclusive at the boundary");
  });

  it("stops once the window has passed", () => {
    const phase = classifyPhase(preservice(), ctx({ endedAt: ended }), ENDED + HOUR + 60_000);
    assert.equal(phase, null);
  });

  it("still works in mode none, as it always did", () => {
    const live = preservice({ mode: "none", serviceTimeStartsAt: null, targetAt: null });
    assert.equal(classifyPhase(live, ctx({ endedAt: ended }), ENDED + 15 * 60_000), "post");
  });

  it("does not run when the taper is disabled", () => {
    const phase = classifyPhase(preservice(), ctx({ endedAt: ended, postMs: 0 }), ENDED + 60_000);
    assert.equal(phase, null);
  });

  it("does not run for a record that was never closed", () => {
    assert.equal(classifyPhase(preservice(), ctx({ endedAt: null }), ENDED), null);
  });
});

describe("arrival ramp", () => {
  it("samples inside the lead window", () => {
    assert.equal(classifyPhase(preservice(), ctx(), SERVICE_START - 30 * 60_000), "pre");
  });

  it("does not sample before the lead window opens", () => {
    assert.equal(classifyPhase(preservice(), ctx(), SERVICE_START - 90 * 60_000), null);
  });

  it("wins over a previous service's taper when the two overlap", () => {
    // 9am ends 10:15, 10:30 starts: at 10:20 both windows are open. The room is
    // filling for the next service, not emptying from the last.
    const ended = new Date(SERVICE_START - 15 * 60_000).toISOString();
    const phase = classifyPhase(preservice(), ctx({ endedAt: ended }), SERVICE_START - 10 * 60_000);
    assert.equal(phase, "pre");
  });

  it("gives way to the taper once the start has passed by more than the grace", () => {
    const ended = new Date(SERVICE_START - 15 * 60_000).toISOString();
    const phase = classifyPhase(
      preservice(),
      ctx({ endedAt: ended }),
      SERVICE_START + RAMP_GRACE_MS + 60_000,
    );
    assert.equal(phase, "post", "an unreachable ramp must fall through, not return null");
  });
});

describe("a service that starts late", () => {
  // The regression the fall-through introduced. PCO sits in "preservice" past the
  // ramp grace because the service has not gone live yet; the recorder closes the
  // fresh record, and the taper then reopened it — recording the room FILLING for
  // that service as its own post-service taper, before it had begun.
  // A ramp-only record: opened while the room filled, closed by the fall-through,
  // never having classified as "service" — so it has no serviceStartedAt.
  const RAMP_ONLY = null;

  it("never tapers a record that only ever held an arrival ramp", () => {
    const c = ctx({
      endedAt: new Date(SERVICE_START + 5 * 60_000).toISOString(),
      heldServiceStartedAt: RAMP_ONLY,
    });
    const phase = classifyPhase(preservice(), c, SERVICE_START + 12 * 60_000);
    assert.notEqual(phase, "post", "the arrival crowd must not be recorded as taper");
  });

  it("tapers the LAST service of the day, whose occurrence PCO still reports", () => {
    // The regression that made the whole taper unreachable on a normal Sunday.
    // Once everything is over, pickServiceTime (pco-live.ts) deliberately keeps reporting the
    // service that just happened — "the last one is the service that just
    // happened, which the taper and the history record still belong to" — so the
    // held record's occurrence and the live one are the SAME. The old guard
    // compared those ids for inequality and returned null here, meaning a
    // single-service Sunday recorded nothing after the benediction.
    const c = ctx({
      endedAt: new Date(SERVICE_START + 70 * 60_000).toISOString(),
      heldServiceStartedAt: new Date(SERVICE_START).toISOString(),
    });
    // preservice() reports occurrence "st-1"; the held record is that same one.
    assert.equal(classifyPhase(preservice(), c, SERVICE_START + 90 * 60_000), "post");
  });

  it("still tapers after a service that actually ran", () => {
    // The case the taper exists for must keep working. Placed BEFORE the ramp
    // window opens, since the ramp deliberately outranks the taper where the two
    // overlap — covered separately above.
    const c = ctx({
      endedAt: new Date(SERVICE_START - 100 * 60_000).toISOString(),
      heldServiceStartedAt: new Date(SERVICE_START - 160 * 60_000).toISOString(),
    });
    assert.equal(classifyPhase(preservice(), c, SERVICE_START - 90 * 60_000), "post");
  });
});

describe("the latch", () => {
  it("records the service proper while an item is live", () => {
    assert.equal(classifyPhase(item(), ctx({ hasOpenRecord: true }), SERVICE_START + HOUR), "service");
  });

  it("is never demoted to the taper by a stale endedAt", () => {
    // The outage in one line: a live item with an open record outranks every clock.
    const c = ctx({ hasOpenRecord: true, endedAt: new Date(SERVICE_START).toISOString() });
    assert.equal(classifyPhase(item(), c, SERVICE_START + 3 * HOUR), "service");
  });

  it("reclassifies to post on the plan's own SERVICE END header", () => {
    const c = ctx({ hasOpenRecord: true });
    assert.equal(classifyPhase(item({ serviceEnded: true }), c, SERVICE_START + HOUR), "post");
  });

  it("reclassifies to pre for an item above the SERVICE START header", () => {
    const c = ctx({ hasOpenRecord: true });
    assert.equal(classifyPhase(item({ beforeServiceStart: true }), c, SERVICE_START), "pre");
  });
});

// Planning Center stays parked on the item below SERVICE END for as long as the
// operator leaves it there. The tick that reaches it closes the record (the case
// above, an OPEN record); every tick after that holds a CLOSED record, and is the
// emptying room: the taper, bounded by postMs like any other. It used to read
// "post" for as long as the start window allowed, 12 h past the start, so the
// recorder kept appending taper samples long after the taper was over, with the
// taper switched off too.
describe("parked past SERVICE END, record closed", () => {
  const ENDED = SERVICE_START + HOUR;
  const parked = () => item({ currentItemId: "dismissal", serviceEnded: true });
  const closed = (over: Partial<PhaseContext> = {}) =>
    ctx({ hasOpenRecord: false, endedAt: new Date(ENDED).toISOString(), ...over });

  it("is the taper while the window runs", () => {
    assert.equal(classifyPhase(parked(), closed(), ENDED + 15 * 60_000), "post");
    assert.equal(classifyPhase(parked(), closed(), ENDED + HOUR), "post", "inclusive at the boundary");
  });

  it("stops once the window has passed", () => {
    assert.equal(classifyPhase(parked(), closed(), ENDED + HOUR + 60_000), null);
    assert.equal(classifyPhase(parked(), closed(), ENDED + 3 * HOUR), null);
  });

  it("does not run when the taper is disabled", () => {
    assert.equal(classifyPhase(parked(), closed({ postMs: 0 }), ENDED + 60_000), null);
  });

  it("never tapers a record that only ever held an arrival ramp", () => {
    assert.equal(classifyPhase(parked(), closed({ heldServiceStartedAt: null }), ENDED + 60_000), null);
  });
});

describe("inTaper", () => {
  const ENDED = SERVICE_START + HOUR;
  const ended = new Date(ENDED).toISOString();

  it("is inclusive at the far edge of the window", () => {
    assert.equal(inTaper(ended, HOUR, ENDED + HOUR), true);
    assert.equal(inTaper(ended, HOUR, ENDED + HOUR + 1), false);
  });

  it("is never true with the window at 0, an open record or an unreadable end", () => {
    assert.equal(inTaper(ended, 0, ENDED), false);
    assert.equal(inTaper(null, HOUR, ENDED), false);
    assert.equal(inTaper("not a date", HOUR, ENDED), false);
  });
});

describe("the arrival ramp needs a start it can read", () => {
  // Pinned before the ramp test was shortened to lean on nearStart's null.
  const before = SERVICE_START - 20 * 60_000;
  const rampCtx = ctx({ heldServiceStartedAt: null });

  it("ramps twenty minutes before a readable start", () => {
    assert.equal(classifyPhase(preservice(), rampCtx, before), "pre");
  });

  it("does not ramp with no service start", () => {
    assert.equal(classifyPhase(preservice({ serviceTimeStartsAt: null }), rampCtx, before), null);
  });

  it("does not ramp with a start it cannot read", () => {
    assert.equal(classifyPhase(preservice({ serviceTimeStartsAt: "soon" }), rampCtx, before), null);
  });
});
