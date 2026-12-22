// ESPN's public API has no auth or contract and can block requests by IP.

import { parseJsonResponse } from "./parse-json.js";

const BASE = "https://site.api.espn.com/apis/site/v2/sports";

/** ESPN's own cache-control on the scoreboard is max-age=10; six seconds is a
 *  network timeout, not a cadence. */
const REQUEST_TIMEOUT_MS = 6000;

/** A league path, e.g. "baseball/mlb". */
export type LeaguePath = string;

async function getJson(url: string): Promise<unknown> {
  // AbortSignal.timeout also covers reading the response body.
  const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`ESPN returned HTTP ${res.status} for ${url}`);
  return await parseJsonResponse(res, "ESPN's answer");
}

/**
 * One league's scoreboard.
 *
 * `dates` is YYYYMMDD in the LEAGUE's own reckoning, which is why the caller
 * computes it through app-timezone rather than this file reaching for a clock.
 */
export function fetchScoreboard(league: LeaguePath, dates?: string): Promise<unknown> {
  const q = dates ? `?dates=${encodeURIComponent(dates)}` : "";
  return getJson(`${BASE}/${league}/scoreboard${q}`);
}

/** /teams pages at 50 by default, so request 1000 to cover large college leagues. */
const TEAMS_PAGE_LIMIT = 1000;

/** One league's teams — for the picker, and to re-resolve cached display fields. */
export function fetchTeams(league: LeaguePath): Promise<unknown> {
  return getJson(`${BASE}/${league}/teams?limit=${TEAMS_PAGE_LIMIT}`);
}
