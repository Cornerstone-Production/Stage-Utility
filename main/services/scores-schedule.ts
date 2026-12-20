// ESPN's undocumented endpoint can block requests by IP.

import type { ScoreGameDTO } from "../types/scores.js";

/** A followed game is live and somebody (or some rule) is consuming the channel. */
const ACTIVE_MS = 25_000;
/** Live, but nothing is reading. Slow, never stopped — automation still runs. */
const UNWATCHED_MS = 300_000;
/** A followed game starts within the hour. Cheap way to catch first pitch. */
const RAMP_MS = 120_000;
/** How long before a game we start ramping. */
const RAMP_WINDOW_MS = 3_600_000;
/** Nothing to watch today. Wake up occasionally and re-read the schedule. */
const DORMANT_MS = 1_800_000;
/** The longest nextPoll ever waits. */
export const SLOWEST_POLL_MS = DORMANT_MS;

export interface PollDecision {
  /** How long until the next wake-up. Always finite and positive. */
  delayMs: number;
}

export function nextPoll(
  games: readonly ScoreGameDTO[],
  now: number,
  inDemand: boolean,
): PollDecision {
  if (games.some((g) => g.state === "in")) {
    return { delayMs: inDemand ? ACTIVE_MS : UNWATCHED_MS };
  }

  // A past start is the ramp's best case because ESPN can switch to in after kickoff.
  const starts = games
    .filter((g) => g.state === "pre")
    .map((g) => Date.parse(g.startsAt))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b);

  const next = starts[0];
  if (next === undefined) return { delayMs: DORMANT_MS };

  const until = next - now;
  if (until <= RAMP_WINDOW_MS) return { delayMs: RAMP_MS };

  return { delayMs: Math.max(60_000, Math.min(DORMANT_MS, until - RAMP_WINDOW_MS)) };
}
