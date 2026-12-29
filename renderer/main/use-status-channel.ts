import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

import { getStreamStatus, onNotification, onStreamStatusChange } from "../lib/api";
import { logReadFailure } from "../lib/client-log";
import { withJitter } from "../lib/retry-delay";
import { useLatestRef } from "../lib/use-latest-ref";
import { useResyncOn } from "../lib/use-resync-on";

/**
 * Hydrate a change-driven status channel and keep it live, without the older
 * read ever overwriting a newer push.
 *
 * ── The bug this exists for ────────────────────────────────────────────────
 * Every integration status hook did the same two things: read the current value
 * once, and subscribe to a channel that broadcasts ONLY on change. If a push
 * landed before the read resolved, the read's `setState` ran last and put the
 * older value back. Nothing corrects it, because the next frame does not arrive
 * until something else changes — in a quiet building, hours. OBS is where it was
 * noticed; the shape was in seven hooks.
 *
 * ── Why not "ignore the read once a push has arrived" ──────────────────────
 * Because a push always arrives. `renderer/lib/api.ts` caches the last frame of
 * each hydrated channel and replays it to every late subscriber in a microtask,
 * so any component mounting into an already-open stream is handed a CACHED value
 * immediately — and the server filters a channel out for a client with nothing
 * subscribed to it, so once the last subscriber goes away that cache stops being
 * updated and can be hours old. Correcting exactly that is what the read is for.
 * A bare "a push has arrived" flag trades a rare race for a guaranteed regression
 * on every mount after the first.
 *
 * ── What it does instead ───────────────────────────────────────────────────
 * The server stamps a monotonic `rev` on both halves, bumped only when a frame
 * really goes out (see `RevisionedStatus` in main/types/live.ts). Pushes always
 * apply — they arrive in order on one stream, and applying them unconditionally
 * is also what lets a client recover when the server restarts and the counter
 * goes back to 0. The read applies unless it is STRICTLY older than a push
 * already applied:
 *
 *   - push rev 6 beat the read at rev 5  → read dropped, the push stands
 *   - replayed connect-time rev 3, read rev 7 → read applies, staleness fixed
 *   - equal revs → the read applies, and is at worst identical; Smaart keeps its
 *     snapshot current between throttled broadcasts, so at the same rev the read
 *     can legitimately be the fresher of the two
 *
 * ── Channels that cannot carry a rev ─────────────────────────────────
 * Not every change-driven channel is a StatusIntegration. OSC feedback, the
 * baptism timer, wireless telemetry, the transcript buffer and the integration
 * list are pushed by other machinery and stamp nothing, and the same race is the
 * same bug there — an OSC button showing the wrong lamp until somebody touches
 * the desk again.
 *
 * With no revs to compare, the only fact left is WHICH FRAME IS A REPLAY.
 * `onNotification` says so, and the answer is exactly what a rev would tell us:
 * a LIVE frame is something the server sent after this read went out, so it
 * wins; a REPLAYED frame is the cached snapshot the read exists to correct, so
 * it does not. That is the identity used above, without the counter.
 *
 * A replayed frame still APPLIES — first paint from a cache beats an empty
 * widget, and it is the reason the cache exists. It just does not veto the read.
 *
 * @param read  issues the one-shot hydrate. A thunk rather than a channel name,
 *              so each caller writes its own invoke call, with its channel and
 *              the type it answers, in one place.
 * @param pushChannel  SSE channel carrying the live frames.
 * @param options.resubscribeKey  bump it to open a fresh window: re-subscribe and
 *   re-read, ordering intact. For a caller whose read has no argument to change
 *   when the answer's scope does (wireless: connections added or removed). A real
 *   input, not a `void rev` inside `read`: the React Compiler drops that and
 *   hoists `read`, so nothing would ever re-run this.
 * @param options.rereadOnReconnect  open a fresh window, re-subscribe and re-read, when the
 *   stream returns after a drop or after a failed read, a jittered moment later (at most
 *   RECONNECT_REREAD_MS). For a channel the server's connect-time snapshot does not carry, whose
 *   pushes sent while the stream was down are otherwise lost. The value on screen stays.
 * @param options.onReadFailure  told why a hydrate failed, INSTEAD of the generic
 *   [status-channel] /log line: for a caller that says it in its own words
 *   (logReadFailure), as the stage plots document does. Read when the failure
 *   lands, so it need not be memoised.
 * @param options.clearOnReadFailure  drop back to null when the hydrate fails,
 *   instead of keeping whatever was already there. OFF by default, which is what
 *   every integration status wants: a value that was true a moment ago is better
 *   than a blank readout, and the live channel will correct it. ON for a set that
 *   is a CLAIM ABOUT THE PRESENT — display presence is the one, where keeping the
 *   old set across an `enabled` false→true flip reports screens as Connected on
 *   the strength of a read that just failed. Empty is the honest reading of "we
 *   do not know" there, and it fails toward "go and look at the screen".
 *
 * @param options.skipReplay  do not apply a replayed frame: for a caller whose
 *   value is only true as it is sent (a clip's time left). Nothing is drawn until
 *   the read or a live frame answers, and a read that lands after one is dropped.
 * @param options.onValue  told each value as it is applied, in the order frames
 *   arrive, for a caller that keeps something beside `value` in step with it.
 *
 * @returns `value`, exactly as before, plus `known` — whether ANY answer, a
 *   read (success or failure) or a push (replayed or live), has landed yet for
 *   THIS mount. `value === null` is not that fact: it is also the settled
 *   answer for "not configured" and for a channel whose DTO is legitimately
 *   falsy, so a caller cannot tell "nothing yet" from "nothing, ever" by value
 *   alone — exactly the ambiguity `pcoLiveKnown` was written for on the
 *   dashboard's own channel. A caller that renders a negative claim from
 *   `value` (recorders() calling a `null` OBS "not connected", `null` display
 *   presence "no screens online") must gate on `known` first: unknown is its
 *   own state, not a false claim of the state's absence. While `enabled` is
 *   false it is `{ value: null, known: false }`, including after an enabled
 *   window that had answered.
 */
/**
 * The frame's `rev`, or null when it carries none.
 *
 * Read off the value rather than declared in the type parameter: the constraint
 * that said so was `{ rev?: number }`, which is a WEAK TYPE — every property
 * optional — so TypeScript rejects any payload with no property in common with
 * it, which is every rev-less channel and every array-shaped one. The rule is a
 * fact about the payload at run time, so it is checked at run time.
 */
function revOf(frame: unknown): number | null {
  const rev = (frame as { rev?: unknown } | null)?.rev;
  return typeof rev === "number" ? rev : null;
}

/** How long after the stream returns a window reads again, at most; a wall of displays that
 *  lost it together reads over the half of this before. */
const RECONNECT_REREAD_MS = 2000;

/**
 * Call `reread` when the stream comes back from a drop, or comes up after a read that failed
 * (`failed`), a jittered moment later. For a channel whose current value the server does not send
 * on connect (patch:updated, stageplots:drafts): whatever was saved while the stream was down was
 * announced to nobody. Once per return: the one timer is not a poll. `reread` must be memoised.
 */
export function useStreamReturn(enabled: boolean, failed: RefObject<boolean>, reread: () => void): void {
  useEffect(() => {
    if (!enabled) return;
    // Whether the stream has been up before: its first connect is not a return.
    let wasUp = getStreamStatus().up || getStreamStatus().downSince !== null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = onStreamStatusChange(() => {
      if (!getStreamStatus().up) return;
      const returned = wasUp;
      wasUp = true;
      if (timer || !(returned || failed.current)) return;
      timer = setTimeout(() => {
        timer = null;
        reread();
      }, withJitter(RECONNECT_REREAD_MS));
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [enabled, failed, reread]);
}

export interface StatusChannelResult<T> {
  value: T | null;
  /** Whether any answer — a read (success or failure) or a push (replayed or
   *  live) — has landed yet for this mount. See the header above. */
  known: boolean;
  /** The window's hydrate read FAILED and no push has answered since. `known`
   *  is still true (the window settled), so a caller that turns an empty
   *  `value` into a claim ("no screens online", "nothing is down") reads this
   *  too: a read that failed is not an answer of "none". */
  failed: boolean;
}

/** What useStatusChannel returns: the result, plus what a list that must say it could
 *  not be read needs. A hook that only passes the result on declares StatusChannelResult. */
export interface StatusChannelRead<T> extends StatusChannelResult<T> {
  /** Why the hydrate failed, while `failed` is true. */
  error: unknown;
  /** Ask again: opens a fresh window (known and failed reset, the read is sent anew). */
  retry: () => void;
}

export function useStatusChannel<T extends object>(
  read: () => Promise<T | null | undefined>,
  pushChannel: string,
  enabled = true,
  options: {
    clearOnReadFailure?: boolean;
    resubscribeKey?: number;
    onReadFailure?: (err: unknown) => void;
    skipReplay?: boolean;
    onValue?: (value: T) => void;
    rereadOnReconnect?: boolean;
  } = {},
): StatusChannelRead<T> {
  // Destructured, not carried as an object: an options literal is a new object
  // every render, and as an effect dependency that re-subscribes and re-hydrates
  // on every one.
  const clearOnReadFailure = options.clearOnReadFailure ?? false;
  const resubscribeKey = options.resubscribeKey;
  const onReadFailure = useLatestRef(options.onReadFailure);
  const skipReplay = options.skipReplay ?? false;
  const onValue = useLatestRef(options.onValue);
  const rereadOnReconnect = options.rereadOnReconnect ?? false;
  const [value, setValue] = useState<T | null>(null);
  const [known, setKnown] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // Bumped to open a fresh window: by `retry`, and when the stream returns (see rereadOnReconnect).
  const [attempt, setAttempt] = useState(0);
  const failedNow = useLatestRef(failed);

  // Highest rev applied from a push during THIS hydration window.
  const pushedRev = useRef<number | null>(null);
  // Whether a LIVE frame (not a replayed cache snapshot) landed in this window.
  // The rev-less stand-in for `pushedRev` — see the header.
  const pushedLive = useRef(false);

  // A new window forgets what the last one knew, in the render that opens it.
  // `known` used to be cleared by a microtask after the effect, so the first
  // render of a re-enabled hook (or one pointed at another channel) reported the
  // previous window's answer as known until that microtask ran: a frame of a
  // claim made on a read that had not happened. The two refs below are reset in
  // the effect because only the effect reads them. Every caller memoises `read`,
  // so this does not resync on every render.
  useResyncOn([enabled, pushChannel, read, clearOnReadFailure, resubscribeKey, attempt], () => {
    setKnown(false);
    setFailed(false);
    setError(null);
  });

  // What is on screen stays, as for any window.
  const reopen = useCallback(() => setAttempt((n) => n + 1), []);
  useStreamReturn(enabled && rereadOnReconnect, failedNow, reopen);

  useEffect(() => {
    if (!enabled) return;
    // A fresh window: a rev left over from a previous `enabled` cycle, or from a
    // server that has since restarted its counter, must not block this read.
    pushedRev.current = null;
    pushedLive.current = false;
    let cancelled = false;
    // Subscribe FIRST, so a push that lands while the read is in flight is seen
    // rather than silently lost between the two.
    const off = onNotification(pushChannel, (p, replayed) => {
      if (replayed && skipReplay) return;
      const frame = p as T;
      const rev = revOf(frame);
      if (rev !== null) pushedRev.current = Math.max(pushedRev.current ?? rev, rev);
      if (!replayed) pushedLive.current = true;
      setValue(frame);
      onValue.current?.(frame);
      setKnown(true);
      setFailed(false);
      setError(null);
    });

    read()
      .then((s) => {
        // Answered even when the read is empty — `known` is about whether the
        // window has settled, not about what it settled to. Falling through the
        // `!s` guard below without setting it is how a hook whose read genuinely
        // resolves `null` (nothing configured) stayed "unknown" forever.
        if (cancelled) return;
        setKnown(true);
        setFailed(false);
        setError(null);
        if (!s) return;
        const seen = pushedRev.current;
        const mine = revOf(s);
        // For such a caller a live frame is always the newer, even at an equal rev.
        if (skipReplay && pushedLive.current) return;
        // Revs on both sides: the counter decides, and only STRICTLY older loses.
        if (seen !== null && mine !== null) {
          if (mine < seen) return;
        } else if (pushedLive.current) {
          // No revs to compare. A live frame went out after this read did, so it
          // is the newer of the two; a replay would not have set this.
          return;
        }
        setValue(s);
        onValue.current?.(s);
      })
      .catch((err: unknown) => {
        // ── What a caller can and cannot learn from this ────────────────────
        //
        // Not much, on purpose. This hook returns `T | null`, so "not configured
        // yet", "the integration is down" and "the read fails on every mount"
        // are one value — and unlike useStageState, which was given an `error`
        // field in the same work, that is the right shape HERE. The read is only
        // the first paint before the live channel takes over; the channel stays
        // the source of truth either way; and the place that reports a
        // connection problem an operator can act on is the Integrations page,
        // which asks the server directly rather than inferring it from a widget.
        // An `error` on every one of the nine status hooks would be a field with
        // no reader, and a widget saying "OBS unreachable" in a wall tile is the
        // second, quieter answer to a question that page already answers loudly.
        //
        // What was genuinely missing is any trace at all. Nine hooks swallowed
        // nine failures in silence, so an integration widget that never filled
        // in left nothing behind to read. It is logged now, tagged and naming
        // the channel, the same way useStageState logs its hydrate — that is the
        // 9am-on-a-Sunday answer, and it costs no caller anything.
        //
        // If a surface ever does need to tell the three apart, the change is to
        // return `{ value, error }` and let useStatusChannel keep the plain
        // shape as a wrapper — not to add a tenth hand-rolled hydrate.
        if (cancelled) return;
        // One line per failure: a caller with its own wording says it itself, every
        // other caller gets this one, which names the channel.
        if (onReadFailure.current) onReadFailure.current(err);
        else logReadFailure("status-channel", `the ${pushChannel} channel`, err);
        // A failed read still SETTLES the window: an operator staring at a
        // placeholder because the server is unreachable is worse than the best
        // available answer, which is whatever `value` already holds (or the
        // false-leaning null clearOnReadFailure asks for below).
        setKnown(true);
        setFailed(true);
        setError(err);
        if (clearOnReadFailure) setValue(null);
      });

    return () => {
      cancelled = true;
      off();
    };
    // `read` is a dependency, so every caller memoises it (all seven do, with
    // useCallback). An unmemoised one would re-subscribe and re-hydrate on every
    // render — wasteful, but not wrong: the ordering rule still holds, because a
    // fresh window resets the counter above.
  }, [enabled, pushChannel, read, clearOnReadFailure, resubscribeKey, attempt, onReadFailure, skipReplay, onValue]);

  // A disabled hook neither reads nor subscribes, so what it holds from an
  // earlier enabled window is a snapshot nothing is keeping current. Reporting
  // it would be a claim about the present: unknown is the honest answer.
  const retry = () => setAttempt((n) => n + 1);
  if (!enabled) return { value: null, known: false, failed: false, error: null, retry };
  return { value, known, failed, error, retry };
}
