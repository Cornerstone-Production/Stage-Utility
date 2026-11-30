// baptism-save-error.test.ts — a Finish whose session save fails says so.
//
// finalize() hands the finished session to baptismStore.addSession and returns
// before the write settles. A rejection used to be `.catch`-ed with a log line
// and nothing else, so the operator's screen read "Finished" for a session that
// was never written — on the one record this app keeps of a baptism. The failure
// now lands as an entry on BaptismState.saveErrors and goes out on a push of its
// own.
//
// A LIST, not a single field: session A failing, then session B ALSO
// failing, then B alone saving on retry, used to clear the single field
// entirely — A was never written, but B's own successful retry matched
// whatever id the field currently held, which by then was B's, not A's. See
// "two sessions fail; only the retried one's entry clears" below for that
// exact shape.
//
// Driven through the REAL timer with only addSession stubbed, and read off the
// pushes themselves, through the same broadcast hub the SSE transport listens
// on: the claim is about what reaches the operator's screen, not about what
// getState() returns to a test.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const TMP = await fs.mkdtemp(path.join(os.tmpdir(), "stage-baptism-save-error-"));
process.env.STAGE_UTILITY_DATA = TMP;
process.env.HOME = path.join(TMP, "home");

import { baptismSessionId, type BaptismSaveError, type BaptismState } from "../types/stage.js";
import { interceptAddSession, sleep, type AddSession } from "./baptism-save-harness.js";

const { baptismTimerService: timer } = await import("./baptism-timer-service.js");
const { baptismStore } = await import("./baptism-store.js");
const { addBroadcastListener } = await import("./broadcaster.js");
const { serviceTimelineRecorder } = await import("./service-timeline-recorder.js");

type Held = { current: { serviceKey: string; serviceDate: string; endedAt: string | null } | null };
const rec = () => serviceTimelineRecorder as unknown as Held;

const pushes: BaptismState[] = [];
addBroadcastListener((channel, payload) => {
  if (channel === "baptism:state") pushes.push(payload as BaptismState);
});

/** The first push after index `from` that satisfies `test`. Polled: the save
 *  settles on the store's write queue, not after a fixed delay. */
async function pushWhere(from: number, test: (s: BaptismState) => boolean, what: string): Promise<BaptismState> {
  for (let i = 0; i < 200; i++) {
    const hit = pushes.slice(from).find(test);
    if (hit) return hit;
    await sleep(5);
  }
  const seen = pushes.slice(from).map((s) => ({ phase: s.phase, saveErrors: s.saveErrors }));
  assert.fail(`no push ${what} within 1s; pushes since: ${JSON.stringify(seen)}`);
}

/** The entry for `sessionId` in a state's saveErrors, or undefined. */
function errorEntry(s: BaptismState, sessionId: string): BaptismSaveError | undefined {
  return s.saveErrors?.find((e) => e.sessionId === sessionId);
}

/** A REAL Node fs error, not a hand-built one: its message names the absolute
 *  path it failed on, the way the store's own failed write does (atomicWrite
 *  rethrows the fs error untouched). */
const FS_ERROR: unknown = await fs.readFile(path.join(TMP, "no-such-dir", "baptism.json")).then(
  () => assert.fail("sanity: that read was supposed to fail"),
  (err: unknown) => err,
);
assert.ok(String((FS_ERROR as Error).message).includes(TMP), "sanity: the raw error names the data directory");
/** What the operator's screen may say about FS_ERROR: why, never where. */
const REASON = "ENOENT: no such file or directory";

const rejecting: AddSession = async () => {
  throw FS_ERROR;
};

/** console.error lines starting with `prefix`, so the log line this change
 *  keeps is proven kept. Release in a finally. */
function captureError(prefix: string): { lines: unknown[][]; release: () => void } {
  const lines: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].startsWith(prefix)) lines.push(args);
    else original(...args);
  };
  return {
    lines,
    release: () => {
      console.error = original;
    },
  };
}

/** One grouped session with one person's testimony, finished. Returns the
 *  push index from just before the Finish press. */
async function finishOnePerson(): Promise<number> {
  timer.reset();
  timer.setMode("grouped");
  timer.start();
  await sleep(5);
  const mark = pushes.length;
  const finished = timer.finish();
  assert.equal(finished.phase, "idle", "sanity: the session finished");
  assert.equal(finished.people.length, 1, "sanity: there is a session to save");
  return mark;
}

describe("a session save that fails reaches the operator", () => {
  it("arrives on a push, survives the next press, and a save that lands clears it", async () => {
    const log = captureError("[baptism-timer] session save failed:");
    const { restore } = interceptAddSession(baptismStore, rejecting);
    let sessionId!: string;
    try {
      const mark = await finishOnePerson();
      // Finish returns before the write settles, so its OWN push cannot know
      // yet — the failure has to travel on a push of its own.
      assert.deepEqual(pushes[mark]!.saveErrors ?? [], [], "sanity: Finish's own push predates the failure");
      sessionId = baptismSessionId(timer.getState().sessionStartedAt!);

      const failed = await pushWhere(mark, (s) => !!s.saveErrors?.length, "carrying a saveErrors entry");
      const entry = errorEntry(failed, sessionId);
      assert.equal(entry?.reason, REASON, "the push names what went wrong");
      assert.ok(
        !entry!.reason.includes(TMP),
        "and not where: the state goes to every screen on the LAN, where a filesystem path must never be readable",
      );
      assert.equal(failed.phase, "idle", "and it is the finished session's push, the one on the operator's screen");
      assert.equal(errorEntry(timer.getState(), sessionId)?.reason, REASON);
      assert.equal(log.lines.length, 1, "the [baptism-timer] session save failed: line is still written");
      const logged = String(log.lines[0]![1]);
      assert.ok(logged.includes((FS_ERROR as Error).message), "and the log line keeps the whole error, path and all");
      assert.doesNotMatch(logged, /\n/, "as one line: it is scrubbed, so a newline in the error cannot forge another");

      // The next press must not wipe a failure the operator may not have seen.
      const beforeUndo = pushes.length;
      const reopened = timer.undo();
      assert.equal(reopened.finishedAt, null, "sanity: Undo reopened the session");
      assert.equal(errorEntry(pushes[beforeUndo]!, sessionId)?.reason, REASON, "the next push still carries it");
    } finally {
      restore();
      log.release();
    }

    // Finish again with the store writing: the save lands, and says so.
    const retry = pushes.length;
    timer.finish();
    await pushWhere(retry, (s) => s.phase === "idle" && !errorEntry(s, sessionId), "clearing the saveErrors entry");
    assert.equal(errorEntry(timer.getState(), sessionId), undefined, "a save that lands clears the failure");
    const stored = await baptismStore.listSessions();
    assert.equal(stored.length, 1, "sanity: the retried session really is in the store");

    timer.reset();
  });

  it("is carried across the workflow toggle and a new Start, and cleared by Reset", async () => {
    const log = captureError("[baptism-timer] session save failed:");
    const { restore } = interceptAddSession(baptismStore, rejecting);
    try {
      const mark = await finishOnePerson();
      await pushWhere(mark, (s) => !!s.saveErrors?.length, "carrying a saveErrors entry");
    } finally {
      restore();
      log.release();
    }

    const failedId = timer.getState().saveErrors?.[0]?.sessionId;
    assert.ok(failedId, "sanity: the failed session's own id was captured");

    // A PCO auto-start calls exactly start() — it must not erase a failure
    // before anybody has looked at the screen.
    const toggled = timer.setMode("per-person");
    assert.equal(errorEntry(toggled, failedId!)?.reason, REASON, "switching the workflow keeps it");
    const started = timer.start();
    assert.equal(started.phase, "testimony", "sanity: a new session is running");
    assert.equal(errorEntry(started, failedId!)?.reason, REASON, "starting the next session keeps it");

    const cleared = timer.reset();
    assert.deepEqual(cleared.saveErrors ?? [], [], "Reset is the operator dismissing every entry");
  });

  it("a different session's successful save does not clear an earlier one's unsaved failure", async () => {
    // Session A fails to save, the operator runs session B, B saves cleanly —
    // the note must remain, because A was never written. Without the scope,
    // B's success clears A's entry too, regardless of whose save actually
    // landed.
    rec().current = { serviceKey: "st1:plan1:save-error-scope", serviceDate: "2026-09-20", endedAt: null };
    const log = captureError("[baptism-timer] session save failed:");
    const { restore } = interceptAddSession(baptismStore, rejecting);
    try {
      const mark = await finishOnePerson(); // session A
      await pushWhere(mark, (s) => !!s.saveErrors?.length, "carrying a saveErrors entry for A");
    } finally {
      restore();
      log.release();
    }
    const failedId = timer.getState().saveErrors?.[0]?.sessionId;
    const failedServiceKey = timer.getState().saveErrors?.[0]?.serviceKey;
    assert.ok(failedId, "sanity: A's own id was captured");
    assert.equal(failedServiceKey, "st1:plan1:save-error-scope", "sanity: A's own serviceKey was captured");

    // Session B starts WITHOUT a Reset — the ordinary case of an operator
    // running the next baptism having seen, or not yet seen, A's note — and
    // this time the store really writes (restore() above put the real
    // addSession back).
    await sleep(5); // guarantee B's sessionStartedAt differs from A's
    const started = timer.start();
    assert.equal(errorEntry(started, failedId!)?.reason, REASON, "sanity: starting B still carries A's note");
    await sleep(5);
    const mark2 = pushes.length;
    const savesB = interceptAddSession(baptismStore); // the store really writes
    let finishedB: BaptismState;
    try {
      finishedB = timer.finish();
    } finally {
      savesB.restore();
    }
    assert.equal(finishedB.people.length, 1, "sanity: B has its own session to save");
    await pushWhere(mark2, (s) => s.phase === "idle" && s.finishedAt != null, "B's finish push");

    // B's save has landed — and had its chance to wrongly clear A's note —
    // before asserting it did not. Awaited on the save itself: a fixed sleep
    // let a slow write land after these assertions, which then passed before
    // B's save could have cleared anything.
    await savesB.settled();
    const after = timer.getState();
    assert.equal(errorEntry(after, failedId!)?.reason, REASON, "A's note must survive an unrelated session's successful save");
    assert.equal(errorEntry(after, failedId!)?.serviceKey, failedServiceKey, "still naming A's service, not B's");
    assert.equal(after.saveErrors?.length, 1, "B's own clean save must not add a second entry for B");

    // Checked by id, not by count: earlier tests in this file leave their own
    // successful saves in this same shared store, so the store's total size
    // is not this test's business — whether B and not A is.
    const stored = await baptismStore.listSessions();
    const bId = baptismSessionId(started.sessionStartedAt!);
    assert.ok(stored.some((s) => s.id === bId), "B's session must actually be in the store");
    assert.ok(!stored.some((s) => s.id === failedId), "A's session must never appear in the store");

    timer.reset();
    rec().current = null;
  });

  // TWO sessions both fail (not one succeeding directly), and only the
  // SECOND is retried. The single-field design
  // overwrote its own id to B's the moment B failed, so B's later successful
  // retry cleared the ONE field entirely — A was never written, and the note
  // (and its serviceKey, which PR 3's Rebuild offer reads) ended up naming B,
  // the wrong session to offer a rebuild for.
  it("two sessions fail; only the retried one's entry clears, A's stays exactly as it was", async () => {
    rec().current = { serviceKey: "st1:plan1:save-error-ab", serviceDate: "2026-09-20", endedAt: null };
    const log = captureError("[baptism-timer] session save failed:");
    const { restore } = interceptAddSession(baptismStore, rejecting);
    try {
      const markA = await finishOnePerson(); // session A fails
      await pushWhere(markA, (s) => !!s.saveErrors?.length, "carrying A's entry");

      // Session B starts WITHOUT a Reset, and also fails.
      await sleep(5); // guarantee B's sessionStartedAt differs from A's
      timer.start();
      await sleep(5);
      const markB = pushes.length;
      timer.finish();
      await pushWhere(markB, (s) => (s.saveErrors?.length ?? 0) >= 2, "carrying both A's and B's entries");
    } finally {
      restore();
      log.release();
    }
    const ids = timer.getState().saveErrors!.map((e) => e.sessionId);
    assert.equal(ids.length, 2, "sanity: two distinct sessions both failed");
    const [idA, idB] = ids as [string, string];
    assert.notEqual(idA, idB);
    const reasonA = errorEntry(timer.getState(), idA)!.reason;

    // Undo + Finish retries B specifically; the store really writes now
    // (restore() above put the real addSession back).
    const beforeRetry = pushes.length;
    const reopened = timer.undo();
    assert.equal(reopened.finishedAt, null, "sanity: Undo reopened B");
    timer.finish();
    await pushWhere(beforeRetry, (s) => !errorEntry(s, idB), "clearing B's own entry");

    const after = timer.getState();
    assert.equal(errorEntry(after, idA)?.reason, reasonA, "A must stay listed after B saves");
    assert.equal(errorEntry(after, idB), undefined, "B's own retried entry must be the one that clears");
    assert.equal(after.saveErrors?.length, 1, "exactly A remains — not zero, not both");

    const stored = await baptismStore.listSessions();
    assert.ok(stored.some((s) => s.id === idB), "B's retried session must actually be in the store");
    assert.ok(!stored.some((s) => s.id === idA), "A's session must never appear in the store");

    timer.reset();
    rec().current = null;
  });

  it("a saveErrors entry persists and restores across a restart", async () => {
    rec().current = { serviceKey: "st1:plan1:save-error-persist", serviceDate: "2026-09-20", endedAt: null };
    const log = captureError("[baptism-timer] session save failed:");
    const { restore } = interceptAddSession(baptismStore, rejecting);
    try {
      const mark = await finishOnePerson();
      await pushWhere(mark, (s) => !!s.saveErrors?.length, "carrying a saveErrors entry");
    } finally {
      restore();
      log.release();
    }
    const before = timer.getState();
    assert.equal(before.saveErrors?.length, 1, "sanity: the failed session's entry was captured");
    assert.equal(before.saveErrors?.[0]?.serviceKey, "st1:plan1:save-error-persist", "sanity: and its serviceKey");

    await timer.flush(); // what shutdown does before a restart
    await timer.init(); // simulates a restart: reads back whatever was actually written
    const after = timer.getState();
    assert.deepEqual(after.saveErrors, before.saveErrors, "the entry survives a restart — reason, id and serviceKey alike");

    timer.reset();
    rec().current = null;
  });
});

// Switching the workflow carries every entry into an idle state with nobody
// in it, where the Timer card renders neither Reset nor Undo — so without a
// control of its own the note stayed up until some later session's save.
// Dismissing is the operator's choice, and only theirs: nothing else clears
// every entry at once (a session's OWN successful save still clears only
// its own, as the tests above prove).
describe("the operator can dismiss a failed save", () => {
  async function failSave(): Promise<void> {
    const log = captureError("[baptism-timer] session save failed:");
    const { restore } = interceptAddSession(baptismStore, rejecting);
    try {
      const mark = await finishOnePerson();
      await pushWhere(mark, (s) => !!s.saveErrors?.length, "carrying a saveErrors entry");
    } finally {
      restore();
      log.release();
    }
  }

  function captureDismissLog(): { lines: string[]; release: () => void } {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].startsWith("[baptism-timer] save failure dismissed")) lines.push(args[0]);
      else original(...args);
    };
    return { lines, release: () => void (console.log = original) };
  }

  it("clears it after the workflow toggle, where no other control shows, and says so on a push", async () => {
    await failSave();
    const toggled = timer.setMode("per-person");
    assert.equal(toggled.saveErrors?.length, 1, "sanity: the toggle carried it");
    assert.equal(toggled.people.length, 0, "sanity: nobody in the state, so the card offers no Reset or Undo");

    const log = captureDismissLog();
    const mark = pushes.length;
    let dismissed: BaptismState;
    try {
      dismissed = timer.dismissSaveError();
    } finally {
      log.release();
    }
    assert.deepEqual(dismissed.saveErrors, []);
    assert.deepEqual(pushes[mark]?.saveErrors, [], "every screen hears it on a push, not just this caller");
    assert.equal(dismissed.mode, "per-person", "and nothing else about the state moves");
    // One entry only, so the joined log line reads identically to the old
    // single-field message — see dismissSaveError's own comment for the
    // multi-entry case.
    assert.deepEqual(log.lines, [`[baptism-timer] save failure dismissed: ${REASON}`]);
    timer.reset();
  });

  it("leaves a running session exactly as it was", async () => {
    await failSave();
    const running = timer.start(); // the next session, carrying the failure
    assert.equal(running.saveErrors?.length, 1, "sanity: the failed session's entry carried forward too");
    const dismissed = timer.dismissSaveError();
    assert.deepEqual(dismissed.saveErrors, [], "dismiss clears the whole list, not just trims it");
    assert.deepEqual(
      { ...dismissed, saveErrors: running.saveErrors },
      running,
      "only saveErrors changed",
    );
    timer.reset();
  });

  it("with nothing to dismiss, pushes nothing", () => {
    timer.reset();
    const mark = pushes.length;
    timer.dismissSaveError();
    assert.equal(pushes.length, mark, "no failure, no push");
  });
});

// The reason goes to every screen on the LAN, so it must be path-free by
// construction: built from the errno number alone, never from a string the
// error carries. Today's write path only rejects with fs errors, so these
// errors are made by hand — which is the point: they are the ones a filter on
// the message or the code would let through.
describe("what a failed save may put on the screen is built from the errno alone", () => {
  const SECRET = path.join(TMP, "private", "baptism.json");

  async function reasonFor(error: unknown): Promise<string | undefined> {
    const log = captureError("[baptism-timer] session save failed:");
    const { restore } = interceptAddSession(baptismStore, async () => {
      throw error;
    });
    try {
      const mark = await finishOnePerson();
      const pushed = await pushWhere(mark, (s) => !!s.saveErrors?.length, "carrying a saveErrors entry");
      return pushed.saveErrors![0]!.reason;
    } finally {
      restore();
      log.release();
      timer.reset();
    }
  }

  it("an error with no errno gets a fixed sentence, never its own message", async () => {
    const reason = await reasonFor(new Error(`could not write ${SECRET}`));
    assert.equal(reason, "an unexpected error; the log has the details");
    assert.ok(!reason!.includes(TMP), "the message named a path, and none of it may reach the screen");
  });

  it("a system error's own code and message are not read — only its errno", async () => {
    const doctored = Object.assign(new Error(`EACCES: permission denied, open '${SECRET}'`), {
      errno: -13,
      code: SECRET,
      path: SECRET,
    });
    const reason = await reasonFor(doctored);
    assert.equal(reason, "EACCES: permission denied", "both halves come from Node's table for errno -13");
  });

  it("anything thrown that is not an object at all gets the fixed sentence too", async () => {
    assert.equal(await reasonFor(SECRET), "an unexpected error; the log has the details");
  });

  it("an errno past the safe-integer range gets the fixed sentence, and the handler does not throw", async () => {
    // Both lookups throw ERR_OUT_OF_RANGE on any integer below
    // Number.MIN_SAFE_INTEGER. Inside the rejection handler that throw is an
    // unhandled rejection, and it lands before the failure is ever added to
    // saveErrors: the log line written, nothing on any screen.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const reason = await reasonFor(Object.assign(new Error(`could not write ${SECRET}`), { errno: -(2 ** 60) }));
      assert.equal(reason, "an unexpected error; the log has the details");
      await sleep(20); // room for a stray rejection to surface
      assert.deepEqual(unhandled.map(String), [], "the rejection handler itself must not throw");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
