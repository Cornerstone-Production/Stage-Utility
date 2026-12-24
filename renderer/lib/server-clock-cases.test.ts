// What ServerClock does TODAY in the cases a display has actually met, pinned
// before anyone changes it. These are characterisation tests: each asserts the
// numbers the current class produces, so the file is green on the code as it
// stands. Where that differs from what the clock SHOULD do, the test says so in
// its comment ("beta: ...; invariant: ..."), and the change that closes the gap
// is the one that edits the expectation, on purpose and in the same commit.
//
// THE INVARIANT
//
// 1. Evidence. The clock is an estimate of the server's time, and only these
//    count as evidence about it:
//    - A PAIRED reading (a request whose reply carries the server's stamp, with
//      the round trip measured on this page's monotonic clock: the poll
//      transport, the messages read, the public page's edge read). It bounds
//      the server's time on BOTH sides: at arrival it is at least `stamp` and at
//      most `stamp + rtt`. Taking the midpoint is right only for symmetric
//      legs; the honest error is +/- rtt/2.
//    - An UNPAIRED reading (a pushed SSE frame, the 15 s pco:live keepalive, a
//      frame inside a poll body). Delivery can only make it LATE, never early,
//      so it proves one thing: the server's time is at least `stamp`. It is
//      evidence for moving FORWARD. On its own it is never evidence for moving
//      back: a display 17 s ahead on prompt frames and a correct display on
//      frames 17 s late read exactly the same, reading for reading.
//    - A REPLAYED frame (the SSE hello burst, the client's own replay cache) is
//      not a reading. The page cannot always tell (the hello burst is not
//      flagged on the wire), so it must reach the clock as nothing worse than a
//      very late unpaired reading.
//    - The host's wall clock is evidence only until the first reading lands.
//
// 2. Steps. Forward: any size, at once, as far as what one reading PROVES:
//    an unpaired stamp, or a paired reading's `stamp` (its lower bound, not its
//    midpoint), 1 s or more past the clock (SERVER_CLOCK_STEP_MS; decided C
//    below). Backward: never a
//    step. A backward correction is a PAUSE: the displayed time runs at a rate
//    of 0 to 1 until it has given back the difference, so `now()` never
//    decreases after the first reading. That is what keeps an ended stage alert
//    ended and a countdown from gaining time. Beta gives back at most 1 s per
//    accepted reading, eased over 1 s.
//
// 3. Convergence (the numbers are a judgement; see OPEN below).
//    - From a LAG (display behind): on the first reading, whatever its kind.
//      That is 1 s at one reading a second, up to 15 s on keepalives only, about
//      2 s on the poll transport. Beta does this.
//    - From a LEAD (display ahead) with paired evidence: within one paired
//      reading of the lead being seen, plus the pause it takes to give it back.
//      On the poll transport that is about 2 s plus the pause; for a 17 s lead
//      at the recommended half speed (OPEN B), about 36 s in all.
//    - From a LEAD with only unpaired evidence: the lead cannot be told from
//      delivery delay (see 1). The clock may not pause on it indefinitely
//      (case 2 is a stream that really is late) and may not ignore it for
//      minutes (case 5 is a display that really is ahead). Under the
//      recommended OPEN A (b), a sustained disagreement of over 5 s asks for a
//      paired reading: at one reading a second, about 5 s to decide plus one
//      round trip plus the pause (17 s lead: about 40 s); on 15 s keepalives
//      only, two keepalives to decide (30 s) plus the same (about 65 s). Beta
//      takes 377 s and 435 to 630 s.
//
// 4. Never.
//    - `now()` decreases after the first reading (an ended alert reappears).
//    - Late or replayed readings, however many and however spread, move the
//      clock back further than the least-late of them says.
//    - One paired reading with a lopsided round trip sets the clock further out
//      than the smallest round trip seen allows.
//    - A display stays wrong by more than a second for longer than the
//      convergence above, when the evidence to correct it has arrived.
//
// OPEN (the maintainer's call):
//   A. Unpaired-only lead. Options: (a) beta's slow decay, 1 s per 30-45 s; (b)
//      treat a sustained disagreement over 5 s as a reason to take a PAIRED
//      reading (the messages read already is one) and correct on that, which
//      needs no guess; (c) believe unpaired readings that agree over a confirm
//      time and step back (the pulled branch: it stepped a merely late stream
//      back 10 s). Recommendation: (b).
//   B. Backward rate. 1 s per accepted reading (beta), or a full pause until the
//      lead is given back (17 s frozen for a 17 s lead), or half speed (34 s at
//      half rate). Recommendation: half speed, capped; a frozen countdown for
//      17 s reads as a fault on a stage.
//   C. DECIDED: one reply moves the clock no further than its range
//      [stamp, stamp + rtt] allows, a never-set clock included (its estimate is
//      the host's clock). The rule is at the top of server-clock.ts; the rows it
//      changed are 3 (added), 4 (added) and the lopsided read in 6, and the
//      cost it carries is pinned beside case 4.
//
// HOW THESE RUN. ServerClock arms no timers of its own: it reads two injected
// clocks. The `mono` source below IS the fake timer, advanced in 100 ms steps so
// every intermediate reading is checked for a backward tick. Every "does not
// move" case runs at least 90 s past its last event, beyond the 30 s window and
// the 15 s keepalive. Every number is a literal, never a SERVER_CLOCK_* constant,
// so a change to a constant changes the answer and turns the test red.
//
// The World here follows the one in server-clock.test.ts, which is not
// exported. It adds what characterisation needs: the action of each reading and
// a record of every backward tick.
//
// Already pinned elsewhere, and not repeated: a host wall clock that steps or
// runs fast does not move the display, and a minute of frames released after
// the window has emptied does not tick it backward (server-clock.test.ts).

import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import { type ServerClockAction, ServerClock } from "./server-clock.js";

class World {
  /** TRUE server time, epoch ms. */
  serverMs = Date.UTC(2026, 8, 20, 15, 0, 0);
  /** This page's monotonic clock: the fake timer. */
  monoMs = 12_345;
  /** How far the page's WALL clock is ahead of true time. */
  hostErrorMs = 0;
  readonly logs: string[] = [];
  readonly actions: ServerClockAction[] = [];
  /** Every decrease in `now()` once the clock was synced, in ms. */
  readonly reversals: number[] = [];
  private lastNow: number | null = null;

  readonly clock = new ServerClock({
    wall: () => this.serverMs + this.hostErrorMs,
    mono: () => this.monoMs,
    log: (m) => this.logs.push(m),
  });

  private watch(): void {
    if (!this.clock.synced()) return;
    const n = this.clock.now();
    if (this.lastNow !== null && n < this.lastNow) this.reversals.push(n - this.lastNow);
    this.lastNow = n;
  }

  advance(ms: number): void {
    while (ms > 0) {
      const d = Math.min(100, ms);
      this.serverMs += d;
      this.monoMs += d;
      ms -= d;
      this.watch();
    }
  }

  /** Hand the clock one stamp, unpaired unless a round trip is given. */
  observe(stampMs: number, rttMs?: number): void {
    const wasSynced = this.clock.synced();
    this.actions.push(this.clock.observe(stampMs, rttMs));
    // The first reading replaces the host clock and may move either way; that
    // transition is not a tick of the server clock.
    if (wasSynced) this.watch();
    else this.lastNow = this.clock.synced() ? this.clock.now() : null;
  }

  /** A pushed frame stamped now and received `delayMs` later. */
  deliver(delayMs: number): void {
    const stamped = this.serverMs;
    this.advance(delayMs);
    this.observe(stamped);
  }

  /** A request/reply: `outMs` to the server, stamped, `backMs` home. */
  deliverPaired(outMs: number, backMs = outMs): void {
    this.advance(outMs);
    const stamped = this.serverMs;
    this.advance(backMs);
    this.observe(stamped, outMs + backMs);
  }

  errorMs(): number {
    return this.clock.now() - this.serverMs;
  }

  /** Forget the actions so far, so a case asserts only its own. */
  mark(): void {
    this.actions.length = 0;
    this.logs.length = 0;
  }
}

/** A display on time, with ten prompt frames a second behind it. */
function settled(): World {
  const w = new World();
  for (let i = 0; i < 10; i++) {
    w.deliver(0);
    w.advance(1000);
  }
  w.mark();
  return w;
}

const repeat = <T>(value: T, n: number): T[] => Array.from({ length: n }, () => value);

describe("ServerClock cases — late and replayed readings", () => {
  // Case 1. Two hello-burst replays after two reconnects, 14 s old, with nothing
  // on time between them; then keepalives on time every 15 s for 90 s.
  const twoReplays = (gapMs: number): { w: World; errs: number[] } => {
    const w = settled();
    const errs: number[] = [];
    w.observe(w.serverMs - 14_000);
    errs.push(w.errorMs());
    w.advance(gapMs);
    w.observe(w.serverMs - 14_000);
    errs.push(w.errorMs());
    w.advance(1100);
    errs.push(w.errorMs());
    for (let i = 0; i < 6; i++) {
      w.advance(13_900);
      w.deliver(0);
      w.advance(1100);
      errs.push(w.errorMs());
    }
    return { w, errs };
  };

  for (const gapMs of [5_000, 25_000]) {
    test(`case 1: two replays ${gapMs / 1000} s apart do not move a settled clock`, () => {
      // beta: both refused as stale while the pool holds the last prompt frame;
      // the clock moves 0 ms for the 90 s that follow.
      // invariant: the same. Replays are not readings.
      const { w, errs } = twoReplays(gapMs);
      assert.deepEqual(errs, repeat(0, 9), `the clock moved on two replayed frames: ${JSON.stringify(errs)}`);
      assert.deepEqual(w.actions.slice(0, 2), ["stale", "stale"]);
      assert.deepEqual(w.logs, []);
      assert.deepEqual(w.reversals, []);
    });
  }

  test("case 1: two replays 30 s apart DO move it: back 1 s, then forward 1 s", () => {
    // What decides it is not the gap but the age of the last prompt reading
    // when the second replay lands: past 30 s the window is empty. Here the
    // last prompt frame was 31 s earlier.
    // beta: the stale refusal is suspended, the replay is taken, and the clock
    // eases back the 1 s clamp. The next keepalive steps it 1 s forward again.
    // Two log lines for nothing.
    // invariant: 0 ms. A replay is never evidence for moving back, pool or no
    // pool. Gap: yes.
    const { w, errs } = twoReplays(30_000);
    assert.deepEqual(errs, [0, 0, -1000, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(w.actions.slice(0, 3), ["stale", "slew", "step"]);
    assert.deepEqual(w.logs, [
      "holding the clock back: the server reads 14.0s slow of where this display had it, easing rather than jumping",
      "stepped 1.0s fast to follow the server",
    ]);
    // Eased back, not stepped: the display paused for a second, never reversed.
    assert.deepEqual(w.reversals, []);
  });

  test("case 1: on keepalives only, replays 17 s apart already move it", () => {
    // After a reconnect the last prompt reading is a keepalive, here 14 s before
    // the first replay. beta: a 16 s gap moves nothing; at 17 s the last prompt
    // reading is 31 s old and the case above repeats: back 1 s, forward 1 s.
    // invariant: 0 ms. Gap: yes, at any gap once the last prompt reading is
    // over 30 s old.
    const run = (gapMs: number): { w: World; errs: number[] } => {
      const w = new World();
      w.deliver(0);
      w.advance(1500);
      w.deliver(0);
      for (let i = 0; i < 3; i++) {
        w.advance(15_000);
        w.deliver(0);
      }
      w.mark();
      w.advance(14_000);
      w.observe(w.serverMs - 14_000);
      w.advance(gapMs);
      w.observe(w.serverMs - 14_000);
      const errs: number[] = [];
      w.advance(1100);
      errs.push(w.errorMs());
      for (let i = 0; i < 6; i++) {
        w.advance(13_900);
        w.deliver(0);
        w.advance(1100);
        errs.push(w.errorMs());
      }
      return { w, errs };
    };
    const quiet = run(16_000);
    assert.deepEqual(quiet.errs, repeat(0, 7));
    assert.deepEqual(quiet.w.actions.slice(0, 2), ["stale", "stale"]);
    const moved = run(17_000);
    assert.deepEqual(moved.errs, [-1000, ...repeat(0, 6)]);
    assert.deepEqual(moved.w.actions.slice(0, 3), ["stale", "slew", "step"]);
    assert.deepEqual(moved.w.reversals, []);
  });

  // Case 2. A browser that buffers the event stream: keepalives stamped every
  // 15 s, the buffer released every 20 s, each release carrying the frames
  // stamped at least 6 s before it. Thirty releases, ten minutes. Two phases of
  // the release against the keepalive: the reviewer's (releases on the 20 s
  // grid, least-late frame 10 s) and one where the least-late frame is 6 s.
  const heldStream = (phaseMs: number): { w: World; perRelease: number[] } => {
    const w = new World();
    w.deliver(0);
    w.advance(1500);
    w.deliver(0);
    w.mark();
    const t0 = w.serverMs;
    const buffered: number[] = [];
    let nextStamp = t0 + 15_000;
    const perRelease: number[] = [];
    for (let n = 1; n <= 30; n++) {
      w.advance(t0 + n * 20_000 + phaseMs - w.serverMs);
      for (; nextStamp <= w.serverMs; nextStamp += 15_000) buffered.push(nextStamp);
      const released = buffered.filter((s) => s <= w.serverMs - 6000);
      buffered.splice(0, released.length);
      for (const s of released) w.observe(s);
      w.advance(1100); // read once the release's ease has finished
      perRelease.push(w.errorMs());
    }
    return { w, perRelease };
  };
  const held15 =
    "holding the clock back: the server reads 15.0s slow of where this display had it, easing rather than jumping";

  test("case 2: a held stream, least-late frame 10 s: eases back to 10 s slow and stays", () => {
    // beta: 1 s at a time, never a jump, never a backward tick; 10 s slow from
    // the 17th release (340 s) on. The reviewer's nine releases stop at -4 s;
    // the run does not end there. One clamp line per episode: five.
    // invariant: unpaired readings are no evidence to move back (OPEN A). Gap:
    // yes, beta follows a late stream down to its least-late frame.
    const { w, perRelease } = heldStream(0);
    assert.deepEqual(perRelease, [
      0, -1000, -1000, -2000, -2000, -3000, -3000, -4000, -4000, -5000, -6000, -6000, -7000, -8000, -8000, -9000,
      ...repeat(-10_000, 14),
    ]);
    assert.deepEqual(w.reversals, [], "the display ticked backward");
    assert.deepEqual(w.logs, [
      "holding the clock back: the server reads 25.0s slow of where this display had it, easing rather than jumping",
      ...repeat(held15, 4),
    ]);
  });

  test("case 2: a held stream, least-late frame 6 s: eases back to 6 s slow and stays", () => {
    // beta: as above, 6 s slow from the 10th release (200 s) on; seven lines.
    // invariant and gap: as above.
    const { w, perRelease } = heldStream(1000);
    assert.deepEqual(perRelease, [
      0, -1000, -1000, -2000, -2000, -3000, -4000, -4000, -5000, -6000, ...repeat(-6000, 20),
    ]);
    assert.deepEqual(w.reversals, [], "the display ticked backward");
    assert.deepEqual(w.logs, [
      "holding the clock back: the server reads 11.0s slow of where this display had it, easing rather than jumping",
      ...repeat(held15, 6),
    ]);
  });
});

describe("ServerClock cases — paired readings with a long round trip", () => {
  test("case 3: one read on a cold clock with a 2.5 s round trip syncs it exactly", () => {
    // The public ServiceCue page reads the edge's clock once per socket open
    // (renderer/lib/public-live.ts readEdge). Host clock 7 s fast.
    // beta: synced on the first read, 0 ms out, held for 90 s.
    // invariant: the same. Gap: no.
    const w = new World();
    w.hostErrorMs = 7000;
    w.deliverPaired(1250);
    assert.deepEqual(w.actions, ["step"]);
    assert.equal(w.errorMs(), 0);
    w.advance(90_000);
    assert.equal(w.errorMs(), 0);
    assert.deepEqual(w.logs, ["this browser's clock is 7.0s fast — showing server time instead"]);
    assert.deepEqual(w.reversals, []);
  });

  test("case 3 (added): one LOPSIDED read on a cold clock keeps the host's clock, which lies in its range", () => {
    // A request that waited 34 s before it left the browser, answered at once.
    // The host's clock is right, and lies inside the reply's range.
    // beta (v1.31.1 and beta before this fix): the midpoint was trusted, so the
    // clock stepped to 17 s fast; at the public page's cadence (one honest read
    // a minute) it came back 1 s a minute: 17, 16, 15, 14, 13 s.
    // now: one reply moves the clock no further than its range allows, so the
    // host's clock is kept and the honest reads after it move nothing.
    // invariant: the same. Gap: closed (OPEN C).
    const w = new World();
    w.deliverPaired(34_000, 0);
    const errs = [w.errorMs()];
    for (let i = 0; i < 4; i++) {
      w.advance(57_500);
      w.deliverPaired(1250);
      errs.push(w.errorMs());
      w.advance(1100);
      errs.push(w.errorMs());
    }
    assert.deepEqual(errs, repeat(0, 9));
    assert.deepEqual(w.actions, ["step", "slew", "slew", "slew", "slew"]);
    assert.deepEqual(w.logs, []);
    assert.deepEqual(w.reversals, []);
  });

  for (const rttMs of [3000, 6000]) {
    test(`case 4: the poll transport with every round trip ${rttMs / 1000} s is exact`, () => {
      // A poll every 2 s after each answer, legs symmetric.
      // beta: synced on the first poll and 0 ms out at every sample, 90 s on.
      // invariant: the same. Gap: no.
      const w = new World();
      const errs: number[] = [];
      for (let i = 0; i < 45; i++) {
        w.deliverPaired(rttMs / 2);
        w.advance(2000);
        if (i % 5 === 0) errs.push(w.errorMs());
      }
      assert.deepEqual(errs, repeat(0, 9));
      assert.deepEqual(w.actions, ["step", ...repeat("slew", 44)]);
      assert.deepEqual(w.logs, []);
      assert.deepEqual(w.reversals, []);
    });
  }

  test("case 4 (added): a poll transport whose every round trip is lopsided keeps a clock that is right", () => {
    // 3 s to the server, 0 back, on every poll; the host's clock is right.
    // beta (before this fix): 1.5 s fast, for as long as it lasted, because each
    // poll set the midpoint.
    // now: the host's clock lies in the first poll's range and is kept, and
    // every later poll finds the clock inside its own range and moves nothing,
    // so a clock that is right is no longer dragged out by lopsided polls: 0 ms.
    // invariant: within the range, which this is. Gap: no.
    const w = new World();
    for (let i = 0; i < 45; i++) {
      w.deliverPaired(3000, 0);
      w.advance(2000);
    }
    assert.equal(w.errorMs(), 0);
    assert.deepEqual(w.reversals, []);
  });

  // The cost of keeping the host's clock on a cold page: a host that is wrong
  // but still inside a wide first range keeps its error until a prompt reading
  // says otherwise. A first reply that took 34 s, legs symmetric.
  // beta (before this fix): the midpoint, so 0 ms on that first reply in both
  // directions, with "this browser's clock is 10.0s fast/slow" on /log.
  const coldWideRange = (hostErrorMs: number): World => {
    const w = new World();
    w.hostErrorMs = hostErrorMs;
    w.deliverPaired(17_000);
    return w;
  };

  test("the cost: a host 10 s fast inside a 34 s first range stays 10 s fast until a prompt reading", () => {
    // now: 10 s fast after the first reply, and nothing on /log. A prompt paired
    // reading a second (100 ms round trip) takes it back through the 1 s ease:
    // within 1 s after 10 readings, settling at the range's upper edge (+50 ms).
    // On 15 s keepalives alone it is case 5's decay: the 34 s reply holds the
    // pool for 30 s, then 1 s per 45 s, within 1 s at 285 s, exact at 300 s.
    const w = coldWideRange(10_000);
    const errs = [w.errorMs()];
    for (let i = 0; i < 15; i++) {
      w.advance(900);
      w.deliverPaired(50);
      errs.push(w.errorMs());
    }
    w.advance(90_000);
    errs.push(w.errorMs());
    assert.deepEqual(errs, [10_000, 10_000, 9000, 8000, 7000, 6000, 5000, 4000, 3000, 2000, 1000, ...repeat(50, 6)]);
    assert.deepEqual(w.logs, [
      "holding the clock back: the server reads 9.9s slow of where this display had it, easing rather than jumping",
    ]);
    assert.deepEqual(w.reversals, []);

    const k = coldWideRange(10_000);
    const changes: Array<[number, number]> = [];
    let last = k.errorMs();
    // A keepalive every 15 s, the error read 1.1 s after each, once its ease
    // has finished.
    for (let t = 15_000; t <= 390_000; t += 15_000) {
      k.advance(t === 15_000 ? 15_000 : 13_900);
      k.deliver(0);
      k.advance(1100);
      const e = k.errorMs();
      if (e !== last) changes.push([t, e]);
      last = e;
    }
    assert.deepEqual(changes, [
      [45_000, 9000],
      [90_000, 8000],
      [135_000, 7000],
      [180_000, 6000],
      [225_000, 5000],
      [240_000, 4000],
      [255_000, 3000],
      [270_000, 2000],
      [285_000, 1000],
      [300_000, 0],
    ]);
    assert.deepEqual(k.reversals, []);
  });

  test("the cost: a host 10 s slow inside a 34 s first range stays 10 s slow until a prompt reading", () => {
    // now: 10 s slow after the first reply. A prompt paired reading steps it
    // forward at once to the range's lower edge (-50 ms). On 15 s keepalives
    // alone the forward step waits for the 34 s reply to leave the pool: the
    // paired pool wins outright while it holds anything, so the keepalives at
    // 15 and 30 s move nothing and the one at 45 s steps it to 0.
    const w = coldWideRange(-10_000);
    const errs = [w.errorMs()];
    for (let i = 0; i < 15; i++) {
      w.advance(900);
      w.deliverPaired(50);
      errs.push(w.errorMs());
    }
    w.advance(90_000);
    errs.push(w.errorMs());
    assert.deepEqual(errs, [-10_000, ...repeat(-50, 16)]);
    assert.deepEqual(w.logs, ["stepped 9.9s fast to follow the server"]);
    assert.deepEqual(w.reversals, []);

    const k = coldWideRange(-10_000);
    const errsK: number[] = [];
    for (let i = 0; i < 8; i++) {
      k.advance(15_000);
      k.deliver(0);
      errsK.push(k.errorMs());
    }
    assert.deepEqual(errsK, [-10_000, -10_000, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(k.reversals, []);
  });
});

describe("ServerClock cases — a display ahead of the server", () => {
  /** Synced on time, then 17.0 s ahead: the server's clock is now 17 s behind
   *  where the display has it, which from the display is the same thing. */
  const ahead17 = (): World => {
    const w = new World();
    w.deliver(0);
    w.advance(1500);
    w.deliver(0);
    w.serverMs -= 17_000;
    w.mark();
    return w;
  };

  /** Prompt readings every `periodMs` until the lead is gone; returns each
   *  change of lead as [ms since the lead began, lead in ms], read the instant
   *  before each reading. */
  const decay = (w: World, periodMs: number): Array<[number, number]> => {
    const changes: Array<[number, number]> = [];
    let last = w.errorMs();
    for (let t = periodMs; t <= 1_500_000; t += periodMs) {
      w.advance(periodMs);
      const e = w.errorMs();
      if (e !== last) changes.push([t, e]);
      last = e;
      w.deliver(0);
      if (e === 0) break;
    }
    return changes;
  };

  test("case 5: 17 s ahead at one reading a second takes 377 s to come within 1 s", () => {
    // The logged production lead. Every prompt reading is more than 5 s behind
    // the clock and is refused as stale while the 30 s pool holds anything, so
    // one is taken (and clamped to 1 s) each time the pool empties: 1 s per
    // 31 s. Inside 5 s readings are taken and the rest goes 1 s a reading.
    // beta: within 5 s at 373 s, within 1 s at 377 s, exact at 378 s; one log
    // line for the whole episode.
    // invariant: within one paired reading plus the give-back pause (OPEN A, B);
    // with readings a second, well under a minute. Gap: yes.
    const w = ahead17();
    assert.deepEqual(decay(w, 1000), [
      [32_000, 16_000],
      [63_000, 15_000],
      [94_000, 14_000],
      [125_000, 13_000],
      [156_000, 12_000],
      [187_000, 11_000],
      [218_000, 10_000],
      [249_000, 9_000],
      [280_000, 8_000],
      [311_000, 7_000],
      [342_000, 6_000],
      [373_000, 5_000],
      [374_000, 4_000],
      [375_000, 3_000],
      [376_000, 2_000],
      [377_000, 1_000],
      [378_000, 0],
    ]);
    assert.deepEqual(w.logs, [
      "holding the clock back: the server reads 17.0s slow of where this display had it, easing rather than jumping",
    ]);
    assert.deepEqual(w.reversals, []);
    // And it stays there.
    for (let i = 0; i < 90; i++) {
      w.advance(1000);
      w.deliver(0);
    }
    assert.equal(w.errorMs(), 0);
  });

  test("case 5: 17 s ahead on 15 s keepalives only takes 615 s to come within 1 s", () => {
    // beta: 1 s per 45 s, not per 30 s: a sample exactly 30 000 ms old is still
    // in the window (the drop is strict), so the second keepalive after a taken
    // one is refused too. Within 5 s at 555 s, within 1 s at 615 s, exact at 630.
    // invariant: within two keepalives plus the give-back pause (OPEN A, B).
    // Gap: yes.
    const w = ahead17();
    assert.deepEqual(decay(w, 15_000), [
      [60_000, 16_000],
      [105_000, 15_000],
      [150_000, 14_000],
      [195_000, 13_000],
      [240_000, 12_000],
      [285_000, 11_000],
      [330_000, 10_000],
      [375_000, 9_000],
      [420_000, 8_000],
      [465_000, 7_000],
      [510_000, 6_000],
      [555_000, 5_000],
      [570_000, 4_000],
      [585_000, 3_000],
      [600_000, 2_000],
      [615_000, 1_000],
      [630_000, 0],
    ]);
    assert.equal(w.logs.length, 1);
    assert.deepEqual(w.reversals, []);
  });

  test("case 5 (added): keepalives a millisecond over 15 s decay 1 s per 30 s, not per 45", () => {
    // The same lead, the keepalive 1 ms late each time, so the window's strict
    // edge is not what sets the pace (the case above is the one that catches a
    // change to the edge). Real keepalives jitter, so beta's keepalive-only
    // answer is the range between the two: 435 to 615 s within 1 s.
    // beta: within 1 s at about 435 s. invariant: as above. Gap: yes.
    const w = ahead17();
    const changes = decay(w, 15_001);
    assert.deepEqual(changes.slice(0, 3), [
      [45_003, 16_000],
      [75_005, 15_000],
      [105_007, 14_000],
    ]);
    assert.deepEqual(changes.at(-2), [435_029, 1_000]);
  });
});

describe("ServerClock cases — one outlier on a settled clock", () => {
  /** One unpaired reading `offsetMs` from true time, then 90 s of prompt
   *  readings a second; the error every 5 s. */
  const outlier = (offsetMs: number): { w: World; errs: number[] } => {
    const w = settled();
    w.observe(w.serverMs + offsetMs);
    const errs = [w.errorMs()];
    for (let i = 0; i < 90; i++) {
      w.advance(1000);
      w.deliver(0);
      if (i % 5 === 4) errs.push(w.errorMs());
    }
    return { w, errs };
  };

  for (const lateMs of [3000, 20_000]) {
    test(`case 6: one reading ${lateMs / 1000} s late does not move the clock`, () => {
      // beta: 3 s late is pooled but is not the best of the window; 20 s late is
      // refused as stale. 0 ms either way, for 90 s.
      // invariant: the same. Gap: no.
      const { w, errs } = outlier(-lateMs);
      assert.deepEqual(errs, repeat(0, 19));
      assert.equal(w.actions[0], lateMs > 5000 ? "stale" : "slew");
      assert.deepEqual(w.logs, []);
      assert.deepEqual(w.reversals, []);
    });
  }

  test("case 6: one reading 3 s early steps the clock 3 s fast and holds it 30 s", () => {
    // An unpaired reading cannot be early by delivery, only by the server's own
    // clock: stepped and stepped back, or a stamp from somewhere else.
    // beta: steps +3 s at once, then that sample is the maximum of the window
    // for 30 s; once it ages out, prompt readings take it back 1 s each.
    // invariant: forward at once is right for one reading (2); what the
    // invariant asks is how long it stands against 30 prompt readings that
    // disagree. Gap: OPEN A.
    const { w, errs } = outlier(3000);
    assert.deepEqual(errs, [3000, ...repeat(3000, 6), ...repeat(0, 12)]);
    assert.deepEqual(w.logs, [
      "stepped 3.0s fast to follow the server",
      "holding the clock back: the server reads 3.0s slow of where this display had it, easing rather than jumping",
    ]);
    assert.deepEqual(w.reversals, []);
  });

  test("case 6: one reading 20 s early leaves the clock 18 s fast 90 s later", () => {
    // beta: the largest movement it makes on one reading is UNBOUNDED forward:
    // +20 s at once, and then case 5's decay, 1 s per 31 s. This is a way into
    // the production lead.
    // invariant: forward at once, then corrected by the readings that disagree
    // within the convergence in (3). Gap: yes.
    const { w, errs } = outlier(20_000);
    assert.deepEqual(errs, [
      20_000,
      ...repeat(20_000, 6),
      ...repeat(19_000, 6),
      ...repeat(18_000, 6),
    ]);
    assert.equal(w.errorMs(), 18_000);
    assert.deepEqual(w.reversals, []);
  });

  test("case 6: one lopsided paired read on a settled SSE clock does not move it", () => {
    // The realistic early outlier. A display on 1 Hz pushed frames makes one
    // paired read (the messages read is one) that waited 34 s before it left.
    // beta (before this fix): the midpoint was trusted and paired wins
    // outright, so the clock stepped 17 s fast at once; every prompt frame after
    // it was refused as stale, and it was still 14 s fast two minutes on: the
    // production lead's shape.
    // now: the clock already lies inside the reply's range, so it moves
    // nothing. invariant: the same. Gap: closed.
    const w = settled();
    w.deliverPaired(34_000, 0);
    const errs = [w.errorMs()];
    for (let i = 0; i < 120; i++) {
      w.advance(1000);
      w.deliver(0);
      if (i % 10 === 9) errs.push(w.errorMs());
    }
    assert.deepEqual(errs, repeat(0, 13));
    assert.deepEqual(w.actions.slice(0, 3), ["slew", "slew", "slew"]);
    assert.deepEqual(w.logs, []);
    assert.deepEqual(w.reversals, []);
  });

  test("case 6: one lopsided paired reading on a settled poll does not move it", () => {
    // beta: 4 s out and 0 back, then 0 out and 4 s back, among 20 ms polls; the
    // smallest round trip wins, so 0 ms. invariant: the same. Gap: no.
    const w = new World();
    for (let i = 0; i < 10; i++) {
      w.deliverPaired(10);
      w.advance(2000);
    }
    w.mark();
    w.deliverPaired(4000, 0);
    assert.equal(w.errorMs(), 0);
    w.deliverPaired(0, 4000);
    assert.equal(w.errorMs(), 0);
    w.advance(90_000);
    assert.equal(w.errorMs(), 0);
    assert.deepEqual(w.actions, ["slew", "slew"]);
  });
});

describe("ServerClock cases — a stream released in one instant (added)", () => {
  test("a 20 s stall released at once, pool still holding: no movement", () => {
    // beta: frames more than 5 s behind are stale, the last five are pooled but
    // none beats the window's maximum. 0 ms for 90 s. invariant: the same.
    const w = settled();
    const s0 = w.serverMs;
    w.advance(20_000);
    for (let k = 0; k < 20; k++) w.observe(s0 + k * 1000);
    assert.deepEqual(w.actions, [...repeat("stale", 15), ...repeat("slew", 5)]);
    const errs: number[] = [];
    for (let i = 0; i < 90; i++) {
      w.advance(1000);
      w.deliver(0);
      if (i % 10 === 0) errs.push(w.errorMs());
    }
    assert.deepEqual(errs, repeat(0, 9));
    assert.deepEqual(w.reversals, []);
  });

  test("a 60 s stall released at once, pool empty: back 1 s, then forward 1 s", () => {
    // beta: the first frame of the batch is taken through the empty-pool escape
    // and clamped to 1 s back; the rest are stale until the last five; the next
    // prompt frame steps the clock 1 s forward again.
    // invariant: 0 ms, since a batch is late readings (4). Gap: yes, 1 s.
    const w = settled();
    const s0 = w.serverMs;
    w.advance(60_000);
    for (let k = 0; k < 60; k++) w.observe(s0 + k * 1000);
    assert.deepEqual(w.actions, ["slew", ...repeat("stale", 54), ...repeat("slew", 5)]);
    const errs = [w.errorMs()];
    for (let i = 0; i < 90; i++) {
      w.advance(1000);
      errs.push(w.errorMs());
      w.deliver(0);
    }
    assert.deepEqual(errs, [0, -1000, ...repeat(0, 89)]);
    assert.deepEqual(w.logs, [
      "holding the clock back: the server reads 1m slow of where this display had it, easing rather than jumping",
      "stepped 1.0s fast to follow the server",
    ]);
    assert.deepEqual(w.reversals, []);
  });
});
