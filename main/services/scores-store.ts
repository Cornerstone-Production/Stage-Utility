// scores-store.ts — which teams the operator follows.
//
// "config": these are the operator's choices, and losing them to a reinstall is
// losing their setup. Being config is also what puts the file in every backup —
// the allowlist is derived from this classification, so a store misfiled as
// "runtime" is silently missing from every snapshot with the suite green.
//
// GLOBAL, not per-device, like bar-config: two operators on two machines should
// be following the same teams.

import { broadcast } from "./broadcaster.js";
import { DataStore, keepUnreadableEntriesIn } from "./data-store.js";
import { asArray, asObject, checked, restoreKept } from "./restore-check.js";
import { isHex6 } from "./settings-rules.js";
import { isOneLine, isRecord } from "../types/is-record.js";
import { leagueById, type ScoreFavourite, type ScoresConfig } from "../types/scores.js";

const DEFAULT: ScoresConfig = { favourites: [] };

/** A restore takes every favourite as it is, rather than refusing the backup: one
 *  this build cannot poll (favouriteProblem, a league it lacks) is kept aside by
 *  the store, as the server the backup came from kept it (restoreKept). A save is
 *  held to more: see checkFavourites. */
const restoreCheck = checked((raw, _leaveOut, kept) => {
  const file = asObject(raw, "the followed teams");
  const list = asArray(file.favourites, "the followed teams' favourites");
  return { ...file, favourites: restoreKept(list, "scores-favourites.json's favourites", "scores", favouriteProblem, kept, (f) => f) };
});

/**
 * Only the entries naming a team id and a league this build knows. A favourite
 * for a league that no longer exists would make every poll ask for a path ESPN
 * does not serve. A save goes through checkFavourites.
 */
export function keepKnownFavourites(list: readonly unknown[]): ScoreFavourite[] {
  return list.filter((f): f is ScoreFavourite => favouriteProblem(f) === null);
}

/** Why a stored favourite is not one this build can poll, or null. */
function favouriteProblem(f: unknown): string | null {
  if (!isRecord(f)) return "not an object";
  if (typeof f.teamId !== "string" || f.teamId === "") return "no team id";
  return leagueById(f.league as string) === null ? "a league this build does not know" : null;
}

/** The most teams one save may name, and the longest each text field may be. */
export const FAVOURITES_LIMITS = { count: 100, teamId: 32, name: 100, abbreviation: 20, logo: 500 } as const;

const TEAM_ID = /^[A-Za-z0-9_-]+$/;

/** `v` when it is a one-line string of at most `max` characters, else null.
 *  Empty is allowed: listTeams passes through whatever ESPN sent, and one empty
 *  name must not make every later save of the list a 400. */
function oneLine(v: unknown, max: number): string | null {
  return isOneLine(v, max) ? v : null;
}

/** `v` when it is an http or https URL as URL writes it, else null. Never a
 *  javascript: or data: URL: the logo is drawn as an image source. */
function httpUrl(v: unknown): string | null {
  if (typeof v !== "string" || v.length > FAVOURITES_LIMITS.logo || !URL.canParse(v)) return null;
  const u = new URL(v);
  return u.protocol === "https:" || u.protocol === "http:" ? v : null;
}

/** `v` as a hex colour, else null. */
function hexColour(v: unknown): string | null {
  return isHex6(v) ? v : null;
}

/** An absent or null `v` is null, a `v` that passes `check` is what `check` made
 *  of it, and anything else is undefined: the caller's cue to refuse it. */
function nullOr<T>(v: unknown, check: (v: unknown) => T | null): T | null | undefined {
  return v === null || v === undefined ? null : (check(v) ?? undefined);
}

/** True when `r` names the same team as `stored` with every field the same. */
function isUnchanged(r: Record<string, unknown>, stored: ScoreFavourite): boolean {
  return r.league === stored.league && r.teamId === stored.teamId && r.displayName === stored.displayName &&
    r.abbreviation === stored.abbreviation && (r.logo ?? null) === (stored.logo ?? null) && (r.color ?? null) === (stored.color ?? null);
}

/**
 * What a save of the followed teams is held to, field by field: a known league,
 * a team id, one-line names, a logo that is an http(s) URL or null, a colour
 * that is `#rrggbb` or null. Fields outside the shape are not carried, and a
 * team named twice is kept once. Returns the cleaned list, or what is wrong.
 *
 * STRICTER than keepKnownFavourites, which loads, and only for what the save
 * adds or changes: an entry identical to one in `stored` saves back as it is, so
 * one old entry the check would refuse (an empty logo, say) cannot lock every
 * later save of the list.
 */
export function checkFavourites(
  list: readonly unknown[],
  stored: readonly ScoreFavourite[] = [],
): { favourites: ScoreFavourite[] } | { problem: string } {
  // A list already over the limit may shrink or be saved back, never grow.
  if (list.length > Math.max(FAVOURITES_LIMITS.count, stored.length)) {
    return { problem: `no more than ${FAVOURITES_LIMITS.count} teams can be followed` };
  }
  const seen = new Set<string>();
  const favourites: ScoreFavourite[] = [];
  for (const [i, f] of list.entries()) {
    const what = `favourite ${i + 1}`;
    if (typeof f !== "object" || f === null || Array.isArray(f)) return { problem: `${what} must be an object` };
    const r = f as Record<string, unknown>;
    const league = typeof r.league === "string" ? leagueById(r.league) : null;
    if (!league) return { problem: `${what} names a league this build does not know` };
    const unchanged = stored.find((s) => isUnchanged(r, s));
    if (unchanged) {
      const key = `${league.id}:${unchanged.teamId}`;
      if (!seen.has(key)) {
        seen.add(key);
        favourites.push(unchanged);
      }
      continue;
    }
    if (typeof r.teamId !== "string" || r.teamId.length > FAVOURITES_LIMITS.teamId || !TEAM_ID.test(r.teamId)) {
      return { problem: `${what}'s teamId must be 1 to ${FAVOURITES_LIMITS.teamId} letters, digits, - or _` };
    }
    const displayName = oneLine(r.displayName, FAVOURITES_LIMITS.name);
    if (displayName === null) return { problem: `${what}'s displayName must be one line of at most ${FAVOURITES_LIMITS.name} characters` };
    const abbreviation = oneLine(r.abbreviation, FAVOURITES_LIMITS.abbreviation);
    if (abbreviation === null) return { problem: `${what}'s abbreviation must be one line of at most ${FAVOURITES_LIMITS.abbreviation} characters` };
    const logo = nullOr(r.logo, httpUrl);
    if (logo === undefined) return { problem: `${what}'s logo must be an http or https URL, or null` };
    const color = nullOr(r.color, hexColour);
    if (color === undefined) return { problem: `${what}'s color must be #rrggbb, or null` };
    const key = `${league.id}:${r.teamId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    favourites.push({ league: league.id, teamId: r.teamId, displayName, abbreviation, logo, color });
  }
  return { favourites };
}

/** A file whose `favourites` is not a list (a hand edit) read as none: the
 *  poller's `.length` on it made every boot exit. In memory only; the file is not
 *  written. A favourite in the list this build cannot poll is kept aside (`keep`). */
function readable(stored: ScoresConfig): ScoresConfig {
  if (Array.isArray(stored.favourites)) return stored;
  console.warn("[scores] scores-favourites.json has no list of followed teams; following none until the next save");
  return { ...stored, favourites: [] };
}

export const scoresFavourites = new DataStore<ScoresConfig>("scores-favourites.json", DEFAULT, "config", {
  restoreCheck,
  keep: keepUnreadableEntriesIn("scores-favourites.json", "scores", { favourites: favouriteProblem }),
  normalize: readable,
});

/**
 * ANNOUNCED, like the other three lists that are an integration's setup
 * (wireless connections, OSC targets, RossTalk targets): integration-manager
 * answers "scores:favourites-changed" by re-applying the poll (see
 * setupListRefreshers there), so a second writer cannot leave scores stopped
 * with the panel reporting teams followed.
 */
export async function setFavourites(favourites: ScoreFavourite[]): Promise<ScoresConfig> {
  const next = await scoresFavourites.update((c) => ({ ...c, favourites }));
  broadcast("scores:favourites-changed", next);
  return next;
}
