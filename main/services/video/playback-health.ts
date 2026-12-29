// main/services/video/playback-health.ts — a rolling one-minute window of each (output, feed) pair's playback
// deltas, and whether the pair is struggling (dropped frames, stalls) or lagging (delay held in the screen's own
// browser): independent flags. video-service.ts is the one caller; it reads snapshot() into a cached
// VideoState.screens only when record() or the expiry timer says something changed.

import type { ScreenVideoHealth, StreamInUse, VideoPlaybackReport } from "../../types/video.js";

/** How far back samples are summed, and how long a stale pair stays in snapshot() before it reads as gone. */
export const WINDOW_MS = 60_000;
/** `dropped / decoded` strictly above this is struggling: 5.1% is, exactly 5% is not (see classifyWindow). */
export const DROPPED_FRACTION = 0.05;
/** This many stalls in the window is struggling whatever the dropped fraction says. */
export const STALLS_IN_WINDOW = 3;
/** How long `struggling` stays true after the last bad sample; equal to WINDOW_MS today but a separate concept. */
export const CLEAR_AFTER_MS = 60_000;
/** A window whose worst jitterBufferMs is strictly above this is lagging, held for CLEAR_AFTER_MS like struggling. */
export const LAGGING_MS = 1_000;

/** A heartbeat's cap (see parseVideoReports): refuses a body trying to make the server hold an unbounded array. */
export const MAX_REPORTS = 32;

/** The most decoded, dropped or stalls one report may carry; keeps window sums exact (two 1e308 reports sum to Infinity). */
export const MAX_COUNT_PER_REPORT = 100_000;
/** The largest width or height one report may carry. */
export const MAX_DIMENSION = 16_384;
/** The most jitterBufferMs one report may carry; the page sends null past it, so a larger value is refused whole. */
export const MAX_LAG_MS = 600_000;

/** Samples held per pair, so a LAN client posting in a tight loop cannot grow one array for a full window (a real one holds ~6). */
export const MAX_SAMPLES_PER_PAIR = 30;

/** One report's deltas, timestamped. */
interface Sample {
  at: number;
  decoded: number;
  dropped: number;
  stalls: number;
  jitterBufferMs: number | null;
}

/** A lagging pair's peak: the worst `jitterBufferMs` since it started lagging. */
interface LagPeak {
  jitterBufferMs: number;
}

/** The larger of two figures, null only when both are. */
function maxOrNull(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

/** The one sentence the card, the log line and the docs say about a lagging pair; it claims only that this screen's browser holds the delay. */
export const LAGGING_ADVICE = "The delay is held on this screen: check its network or decoding.";

/** A figure in displayed tenths of a second, so a peak creeping inside one tenth is not a moved peak. */
function tenths(ms: number): number {
  return Math.round(ms / 100);
}

/** The lagging peak after one more window; returns `held` itself unless it rose a whole displayed tenth, so a creeping
 *  1001, 1002 ms is not a new episode (and a video:state frame) per heartbeat. */
function raisePeak(held: LagPeak, fresh: LagPeak): LagPeak {
  return tenths(fresh.jitterBufferMs) > tenths(held.jitterBufferMs) ? { jitterBufferMs: Math.max(held.jitterBufferMs, fresh.jitterBufferMs) } : held;
}

/** The worst `jitterBufferMs` across `samples`, null when none carried one. */
function worstJitter(samples: readonly Sample[]): number | null {
  let worst: number | null = null;
  for (const s of samples) worst = maxOrNull(worst, s.jitterBufferMs);
  return worst;
}

/** One sticky flag with its episode, shared by struggling and lagging so the hold, the time clear and the episode identity cannot drift. */
interface Sticky<E> {
  /** Last time a report was itself bad and held; null if never. The flag reads off this, not a fresh window check:
   *  a clean report's large counts would DILUTE the window back under threshold before the bad one ages out. */
  lastBadAt: number | null;
  /** Stored, not recomputed: the old lastBadAt against the new now reads past the clear boundary on both sides,
   *  reports no flip, and neither `changed` nor the clear log line would fire. */
  on: boolean;
  /** Peak since the flag last turned on, null when off. Reset (never merged) on a new episode; replaced, never mutated. */
  episode: E | null;
  /** This episode's identity, minted only when the flag turns on. Unlike `episode`'s object it survives a peak moving, so
   *  video-service.ts's log tells a new episode from a worsening one (including a sweep clear plus same-call re-arm). */
  episodeId: number | null;
}

function newSticky<E>(): Sticky<E> {
  return { lastBadAt: null, on: false, episode: null, episodeId: null };
}

/** Clears a flag whose hold ran out by time alone, so the next bad report seeds a new episode. Returns whether it cleared. */
function sweepSticky(s: Sticky<unknown>, now: number): boolean {
  if (!s.on || isHeldAt(s.lastBadAt, now)) return false;
  s.on = false;
  s.episode = null;
  s.episodeId = null;
  return true;
}

/** Folds one report into a flag. `bad` is the verdict on THIS report; only it re-arms the hold, never the window alone.
 *  `peak` must return the held object itself when nothing got worse. Returns the new state and whether the flag
 *  flipped or the peak moved. */
function advanceSticky<E>(
  prev: Sticky<E>,
  bad: boolean,
  now: number,
  fresh: E,
  peak: (held: E, fresh: E) => E,
  mintId: () => number,
): { next: Sticky<E>; changed: boolean } {
  const lastBadAt = bad ? now : prev.lastBadAt;
  const on = isHeldAt(lastBadAt, now);
  let episode = prev.episode;
  let episodeId = prev.episodeId;
  if (!on) {
    episode = null;
    episodeId = null;
  } else if (!prev.on || episode === null) {
    episode = fresh;
    episodeId = mintId();
  } else {
    episode = peak(episode, fresh);
  }
  return { next: { lastBadAt, on, episode, episodeId }, changed: prev.on !== on || (on && episode !== prev.episode) };
}

/** The peak a struggling pair holds: one window's totals and the frame size. */
interface StruggleEpisode {
  dropped: number;
  decoded: number;
  stalls: number;
  width: number;
  height: number;
}

interface Pair {
  via: "webrtc" | "hls";
  /** Which stream the last report was playing, and why — see StreamInUse. */
  inUse: StreamInUse;
  width: number;
  height: number;
  /** This pair's last report — see ScreenVideoHealth's own comment. */
  reportedAt: number;
  /** Pruned to WINDOW_MS on every touch (record()/snapshot()). */
  samples: Sample[];
  /** Whether this pair is struggling, and its peak window — see Sticky. */
  struggle: Sticky<StruggleEpisode>;
  /** Whether this pair is lagging, and its worst figure — see Sticky. */
  lag: Sticky<LagPeak>;
}

export interface Totals {
  decoded: number;
  dropped: number;
  stalls: number;
}

/** One comparable measure of a window's badness, for choosing a new episode peak only (never struggling itself).
 *  Each axis is normalized to its own threshold so a stall-only episode is not pulled down by a zero dropped fraction. */
function severity(totals: Totals): number {
  const droppedRatio =
    totals.decoded === 0
      ? totals.dropped > 0
        ? Number.POSITIVE_INFINITY
        : 0
      : totals.dropped / totals.decoded / DROPPED_FRACTION;
  const stallRatio = totals.stalls / STALLS_IN_WINDOW;
  return Math.max(droppedRatio, stallRatio);
}

function sumSamples(samples: readonly Sample[]): Totals {
  let decoded = 0, dropped = 0, stalls = 0;
  for (const s of samples) {
    decoded += s.decoded;
    dropped += s.dropped;
    stalls += s.stalls;
  }
  return { decoded, dropped, stalls };
}

/** Which thresholds a window crosses: the one statement of the struggle rule, shared by record() and the Screens card.
 *  `>`, not `>=`: 50 of 1000 dropped is exactly 5% and must not read as struggling. */
export function classifyWindow(totals: Totals): { droppedBad: boolean; stallsBad: boolean } {
  return {
    droppedBad: totals.decoded === 0 ? totals.dropped > 0 : totals.dropped / totals.decoded > DROPPED_FRACTION,
    stallsBad: totals.stalls >= STALLS_IN_WINDOW,
  };
}

/** Whether a sticky flag reads true at `at`: the one definition record(), sweep() and snapshot() share. */
function isHeldAt(lastBadAt: number | null, at: number): boolean {
  return lastBadAt !== null && at - lastBadAt < CLEAR_AFTER_MS;
}

/** A pair's Map key; exported so video-service.ts's before/after snapshot diff agrees on what identifies a pair. */
export function pairKey(outputId: string, feedId: string): string {
  return `${outputId}\u0000${feedId}`;
}

/** The StreamInUse of a report, with nothing else and no key it did not carry. */
function streamInUseOf(r: StreamInUse): StreamInUse {
  return { ...(r.stream && { stream: r.stream }), ...(r.moved && { moved: true }), ...(r.substreamDown && { substreamDown: true }) };
}

function sameInUse(a: StreamInUse, b: StreamInUse): boolean {
  return a.stream === b.stream && a.moved === b.moved && a.substreamDown === b.substreamDown;
}

/** Two widgets of one feed on one screen: at full size if either is, and a move or a failure on either is said. */
function foldInUse(a: StreamInUse, b: StreamInUse): StreamInUse {
  return streamInUseOf({ stream: a.stream === "full" || b.stream === "full" ? "full" : (a.stream ?? b.stream), moved: a.moved || b.moved, substreamDown: a.substreamDown || b.substreamDown });
}

export class PlaybackHealth {
  /** outputId -> feedId -> pair state. Maps, never plain objects: both ids arrive on an unauthenticated LAN POST
   *  (property injection). Nested so one screen's pairs prune without scanning the rest. */
  private readonly pairs = new Map<string, Map<string, Pair>>();
  /** Next Sticky.episodeId. A counter, not a timestamp: two episodes minted at the same `now` must differ. */
  private nextEpisodeId = 1;

  private pruneSamples(samples: readonly Sample[], now: number): Sample[] {
    return samples.filter((s) => now - s.at < WINDOW_MS);
  }

  /** Brings every pair (any output) up to `now`: drops pairs aged past WINDOW_MS and clears flags that ran out by time.
   *  Clearing here, not only for the reporting pair, makes the next bad report a NEW episode (a stale `on` kept the old peak).
   *  Returns whether snapshot() now reads differently. */
  private sweep(now: number): boolean {
    let changed = false;
    for (const [outputId, byFeed] of this.pairs) {
      for (const [feedId, pair] of byFeed) {
        if (now - pair.reportedAt >= WINDOW_MS) {
          byFeed.delete(feedId);
          changed = true;
          continue;
        }
        // Both, never short-circuited: a pair can clear both in one pass.
        if (sweepSticky(pair.struggle, now)) changed = true;
        if (sweepSticky(pair.lag, now)) changed = true;
      }
      if (byFeed.size === 0) this.pairs.delete(outputId);
    }
    return changed;
  }

  /** Records one heartbeat's reports for one screen; `reports` must already be parseVideoReports-checked and filtered to known feed ids.
   *  Returns whether snapshot() would read differently (flag flipped, pair appeared or left, an episode moved):
   *  video-service.ts publishes only then. A live window moving while the episode holds is not a change. */
  record(outputId: string, reports: readonly VideoPlaybackReport[], now: number): boolean {
    let changed = this.sweep(now);
    if (reports.length === 0) return changed;

    const byFeed = this.pairs.get(outputId) ?? new Map<string, Pair>();
    if (!this.pairs.has(outputId)) this.pairs.set(outputId, byFeed);

    // Two widgets on one screen can report the same feed: folded into one pair (the last report's via/width/height wins).
    // The receive-delay figure folds as a MAX: the worse view is the one to act on.
    const merged = new Map<string, { via: "webrtc" | "hls"; width: number; height: number; decoded: number; dropped: number; stalls: number; jitterBufferMs: number | null; inUse: StreamInUse }>();
    for (const r of reports) {
      const acc = merged.get(r.feedId);
      if (acc) {
        acc.decoded += r.decoded;
        acc.dropped += r.dropped;
        acc.stalls += r.stalls;
        acc.via = r.via;
        acc.width = r.width;
        acc.height = r.height;
        acc.jitterBufferMs = maxOrNull(acc.jitterBufferMs, r.jitterBufferMs ?? null);
        acc.inUse = foldInUse(acc.inUse, r);
      } else {
        merged.set(r.feedId, {
          via: r.via,
          width: r.width,
          height: r.height,
          decoded: r.decoded,
          dropped: r.dropped,
          stalls: r.stalls,
          jitterBufferMs: r.jitterBufferMs ?? null,
          inUse: streamInUseOf(r),
        });
      }
    }

    for (const [feedId, r] of merged) {
      const existing = byFeed.get(feedId);
      const samples = this.pruneSamples(existing?.samples ?? [], now);
      // At the cap, merge into the newest sample (see MAX_SAMPLES_PER_PAIR); its `at` becomes now.
      if (samples.length >= MAX_SAMPLES_PER_PAIR) {
        const newest = samples[samples.length - 1]!;
        samples[samples.length - 1] = {
          at: now,
          decoded: newest.decoded + r.decoded,
          dropped: newest.dropped + r.dropped,
          stalls: newest.stalls + r.stalls,
          jitterBufferMs: maxOrNull(newest.jitterBufferMs, r.jitterBufferMs),
        };
      } else {
        samples.push({ at: now, decoded: r.decoded, dropped: r.dropped, stalls: r.stalls, jitterBufferMs: r.jitterBufferMs });
      }
      const totals = sumSamples(samples);
      // Re-arm only when THIS sample is bad, not when the window still reads bad: otherwise one old bad sample plus
      // clean heartbeats re-arms on every one, and the flag clears 80 s after the last bad sample instead of 60.
      const sampleIsBad = r.dropped > 0 || r.stalls > 0;
      const crossed = classifyWindow(totals);
      const struggle = advanceSticky(
        existing?.struggle ?? newSticky<StruggleEpisode>(),
        sampleIsBad && (crossed.droppedBad || crossed.stallsBad),
        now,
        { dropped: totals.dropped, decoded: totals.decoded, stalls: totals.stalls, width: r.width, height: r.height },
        (held, fresh) => (severity(fresh) > severity(held) ? fresh : held),
        () => this.nextEpisodeId++,
      );

      // Lagging: re-armed only by THIS report's figure; the window's worst would re-arm on every clean heartbeat.
      const lag = advanceSticky(
        existing?.lag ?? newSticky<LagPeak>(),
        (r.jitterBufferMs ?? 0) > LAGGING_MS,
        now,
        { jitterBufferMs: worstJitter(samples) ?? 0 },
        raisePeak,
        () => this.nextEpisodeId++,
      );

      byFeed.set(feedId, { via: r.via, inUse: r.inUse, width: r.width, height: r.height, reportedAt: now, samples, struggle: struggle.next, lag: lag.next });

      // A pair appearing, a flag flipping, a held peak moving or a change of stream is a change; the live window moving alone is not.
      if (!existing || struggle.changed || lag.changed || !sameInUse(existing.inUse, r.inUse)) changed = true;
    }
    return changed;
  }

  /** Removes every pair naming `feedId`: a feed deleted while struggling and re-added under the same name (ids are
   *  deterministic) would otherwise read as struggling with no measurement of its own. */
  forgetFeed(feedId: string): void {
    for (const [outputId, byFeed] of this.pairs) {
      byFeed.delete(feedId);
      if (byFeed.size === 0) this.pairs.delete(outputId);
    }
  }

  /** Exposed for tests: how many samples one pair currently holds. */
  samplesHeld(outputId: string, feedId: string): number {
    return this.pairs.get(outputId)?.get(feedId)?.samples.length ?? 0;
  }

  /** A pair's lagging-episode identity, or null; read by video-service.ts's logLaggingFlips, since a clear and re-flag
   *  inside one record() never shows as a flip in a before/after of `lagging`. */
  laggingEpisodeIdFor(outputId: string, feedId: string): number | null {
    return this.pairs.get(outputId)?.get(feedId)?.lag.episodeId ?? null;
  }

  /** A pair's struggling-episode identity, or null; compared instead of snapshot()'s `episode`, a fresh object every call. */
  episodeIdFor(outputId: string, feedId: string): number | null {
    return this.pairs.get(outputId)?.get(feedId)?.struggle.episodeId ?? null;
  }

  /** Every live pair's health, in no particular order. A pair whose last report is WINDOW_MS old is left out even if never swept. */
  snapshot(now: number): ScreenVideoHealth[] {
    const out: ScreenVideoHealth[] = [];
    for (const [outputId, byFeed] of this.pairs) {
      for (const [feedId, pair] of byFeed) {
        if (now - pair.reportedAt >= WINDOW_MS) continue;
        const inWindow = this.pruneSamples(pair.samples, now);
        const totals = sumSamples(inWindow);
        // Recomputed fresh, never a bare read of the stored episode, which stays stale until the next record() notices the clear.
        const struggling = isHeldAt(pair.struggle.lastBadAt, now);
        const lagging = isHeldAt(pair.lag.lastBadAt, now);
        const struggleEpisode = struggling ? pair.struggle.episode : null;
        const worstJitterMs = worstJitter(inWindow);
        out.push({
          outputId,
          feedId,
          via: pair.via,
          ...pair.inUse,
          struggling,
          droppedInWindow: totals.dropped,
          decodedInWindow: totals.decoded,
          stallsInWindow: totals.stalls,
          lagging,
          jitterBufferMsInWindow: worstJitterMs,
          width: pair.width,
          height: pair.height,
          reportedAt: pair.reportedAt,
          episode: struggleEpisode
            ? {
                droppedInWindow: struggleEpisode.dropped,
                decodedInWindow: struggleEpisode.decoded,
                stallsInWindow: struggleEpisode.stalls,
                width: struggleEpisode.width,
                height: struggleEpisode.height,
              }
            : null,
          laggingEpisode: lagging && pair.lag.episode ? { ...pair.lag.episode } : null,
        });
      }
    }
    return out;
  }

  /** Earliest future moment a pair's state changes with no heartbeat (it ages out, or a flag clears); null with nothing held.
   *  video-service.ts arms its one expiry timer to this. */
  nextExpiryAt(now: number): number | null {
    let earliest: number | null = null;
    for (const byFeed of this.pairs.values()) {
      for (const pair of byFeed.values()) {
        const ageOutAt = pair.reportedAt + WINDOW_MS;
        // A past ageOutAt fires at once, and the sweep then removes it.
        if (earliest === null || ageOutAt < earliest) earliest = ageOutAt;
        for (const flag of [pair.struggle, pair.lag]) {
          if (flag.lastBadAt === null) continue;
          const clearAt = flag.lastBadAt + CLEAR_AFTER_MS;
          // Only while in the future: a past clearAt would fire a timer at once, forever.
          if (clearAt > now && (earliest === null || clearAt < earliest)) earliest = clearAt;
        }
      }
    }
    return earliest;
  }

  /** sweep() then snapshot(): the one caller with no heartbeat behind it (the expiry timer). Without an actual sweep,
   *  a pair that never reports again would sit in memory forever. */
  tick(now: number): ScreenVideoHealth[] {
    this.sweep(now);
    return this.snapshot(now);
  }
}

function isCountUpTo(max: number): (n: unknown) => n is number {
  return (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= max;
}
const isReportCount = isCountUpTo(MAX_COUNT_PER_REPORT);
const isDimension = isCountUpTo(MAX_DIMENSION);
/** A receive-delay figure: absent/null reads as null; otherwise a finite 0..MAX_LAG_MS, or the whole array is refused. */
function lagFigure(n: unknown): number | null | undefined {
  if (n === undefined || n === null) return null;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= MAX_LAG_MS ? n : undefined;
}

/** `body.video`'s refusal rules: a non-array, over MAX_REPORTS, or any bad entry (shape, via, counts, dimensions, lag figure)
 *  refuses the WHOLE array (null), so a malformed screen cannot poison one pair while its others look normal.
 *  The heartbeat's presence half is unaffected. */
export function parseVideoReports(body: unknown): VideoPlaybackReport[] | null {
  if (!Array.isArray(body) || body.length > MAX_REPORTS) return null;
  const out: VideoPlaybackReport[] = [];
  for (const item of body) {
    if (typeof item !== "object" || item === null) return null;
    const r = item as Record<string, unknown>;
    if (typeof r.feedId !== "string" || r.feedId.length === 0) return null;
    if (r.via !== "webrtc" && r.via !== "hls") return null;
    if (![r.decoded, r.dropped, r.stalls].every(isReportCount)) return null;
    if (![r.width, r.height].every(isDimension)) return null;
    const jitterBufferMs = lagFigure(r.jitterBufferMs);
    if (jitterBufferMs === undefined) return null;
    if (r.stream !== undefined && r.stream !== "full" && r.stream !== "720p") return null;
    if (![r.moved, r.substreamDown].every((f) => f === undefined || typeof f === "boolean")) return null;
    out.push({
      feedId: r.feedId,
      via: r.via,
      decoded: r.decoded as number,
      dropped: r.dropped as number,
      stalls: r.stalls as number,
      width: r.width as number,
      height: r.height as number,
      jitterBufferMs,
      ...streamInUseOf(r as StreamInUse),
    });
  }
  return out;
}
