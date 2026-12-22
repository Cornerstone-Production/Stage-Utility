import type { RevisionedStatus } from "./live.js";


/** College leagues reuse the pro kind because ESPN uses the same sport path and situation keys. */
export const LEAGUES = [
  { id: "mlb", path: "baseball/mlb", label: "MLB", kind: "baseball" },
  { id: "nfl", path: "football/nfl", label: "NFL", kind: "football" },
  { id: "nba", path: "basketball/nba", label: "NBA", kind: "basketball" },
  { id: "nhl", path: "hockey/nhl", label: "NHL", kind: "hockey" },
  { id: "ncaaf", path: "football/college-football", label: "College football", kind: "football" },
  {
    id: "ncaam",
    path: "basketball/mens-college-basketball",
    label: "Men's college basketball",
    kind: "basketball",
  },
  {
    id: "ncaaw",
    path: "basketball/womens-college-basketball",
    label: "Women's college basketball",
    kind: "basketball",
  },
  { id: "ncaabb", path: "baseball/college-baseball", label: "College baseball", kind: "baseball" },
] as const;

export type LeagueId = (typeof LEAGUES)[number]["id"];
export type SportKind = (typeof LEAGUES)[number]["kind"];

export function leagueById(id: string): (typeof LEAGUES)[number] | null {
  return LEAGUES.find((l) => l.id === id) ?? null;
}

/** Identity is league:teamId because ESPN ids collide across leagues. */
export interface ScoreFavourite {
  league: LeagueId;
  teamId: string;
  /** Cached for the settings row. Refreshed on every successful /teams read. */
  displayName: string;
  abbreviation: string;
  /** Cached at selection time so no display ever fetches a.espncdn.com itself. */
  logo: string | null;
  /** "#0e3386", already prefixed. null when ESPN sent nothing usable. */
  color: string | null;
}

export interface ScoresConfig {
  favourites: ScoreFavourite[];
}

/** ESPN's three-way game state. `status.type.state`. */
export type ScoreState = "pre" | "in" | "post";

export interface ScoreTeamDTO {
  id: string;
  abbreviation: string;
  /** "Cubs" — shortDisplayName. What a card shows. */
  name: string;
  /** "Chicago Cubs" — for the settings row and the accessible label. */
  displayName: string;
  /** "#0e3386", already prefixed. null means "no colour" — render neutral. */
  color: string | null;
  logo: string | null;
  /** "78-56", or null. */
  record: string | null;
  /** Null means no score reading, distinct from zero. */
  score: number | null;
}

export type ScoreSituation =
  | {
      kind: "baseball";
      onFirst: boolean;
      onSecond: boolean;
      onThird: boolean;
      balls: number;
      strikes: number;
      outs: number;
    }
  | {
      kind: "football";
      down: number | null;
      distance: number | null;
      redZone: boolean;
      /** ESPN omits possession at dead balls. Render nothing and ignore possessionText. */
      possession: string | null;
      /** Down and distance can be present independently of possession. */
      downDistance: string | null;
    }
  | { kind: "basketball" }
  | { kind: "hockey" };

export interface ScoreGameDTO {
  /** ESPN event id. Half of the diff key — see diffScores. */
  eventId: string;
  league: LeagueId;
  sport: SportKind;
  state: ScoreState;
  /** Rain delays still report state in. */
  delayed: boolean;
  /** ESPN's own pre-formatted, already-sport-appropriate string: "Top 3rd". */
  detail: string;
  shortDetail: string;
  /** ESPN's clock string, e.g. "3:22". Empty for sports without one. */
  clock: string;
  /** ISO-8601. Render through app-timezone, never the host clock. */
  startsAt: string;
  venue: string | null;
  away: ScoreTeamDTO;
  home: ScoreTeamDTO;
  situation: ScoreSituation | null;
}

export interface ScoreEvent {
  eventId: string;
  teamId: string;
  from: number;
  to: number;
}

export interface ScoresStatusDTO extends RevisionedStatus {
  connected: boolean;
  games: ScoreGameDTO[];
  /** Unlike rev, scoreRev advances only for scoring events. */
  scoreRev: number;
  lastEvents: ScoreEvent[];
  fetchedAt: string | null;
  error: string | null;
}

export const SCORES_OFFLINE: ScoresStatusDTO = {
  connected: false,
  games: [],
  scoreRev: 0,
  lastEvents: [],
  fetchedAt: null,
  error: null,
};
