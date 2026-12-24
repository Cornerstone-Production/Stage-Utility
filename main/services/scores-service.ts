
import { startOfZonedDay, zonedDateKey } from "./app-timezone.js";
import { errorMessage } from "./errors.js";
import { fetchScoreboard, fetchTeams } from "./espn-client.js";
import { StatusIntegration } from "./integration-base.js";
import {
  baselineOf,
  diffScores,
  parseScoreboard,
  scoresChanged,
  sortGames,
  type ScoreBaseline,
} from "./scores-parse.js";
import { SLOWEST_POLL_MS, nextPoll } from "./scores-schedule.js";
import { scoresFavourites } from "./scores-store.js";
import {
  LEAGUES,
  SCORES_OFFLINE,
  leagueById,
  type LeagueId,
  type ScoreFavourite,
  type ScoreGameDTO,
  type ScoresStatusDTO,
} from "../types/scores.js";

/** How long a league's team list stays good. Teams change about once a decade. */
const TEAM_CACHE_MS = 86_400_000;

export function todayStamp(): string {
  return zonedDateKey(Date.now()).replaceAll("-", "");
}

/** Use calendar arithmetic in the app time zone so DST cannot move the date. */
export function yesterdayStamp(): string {
  const startOfToday = startOfZonedDay(zonedDateKey(Date.now()));
  return zonedDateKey(startOfToday - 1).replaceAll("-", "");
}

class ScoresService extends StatusIntegration<ScoresStatusDTO> {
  private favourites: ScoreFavourite[] = [];
  private baseline: ScoreBaseline = new Map();
  private seeded = false;
  private scoreRev = 0;
  /** Keep each slate that last showed a live followed game. */
  private liveSlates = new Set<string>();
  private carryLogged = false;
  /** One league's team list, cached for the picker. */
  private teamCache = new Map<LeagueId, { at: number; teams: ScoreFavourite[] }>();

  constructor() {
    super("scores", "scores:status", SCORES_OFFLINE);
  }

  protected get configured(): boolean {
    return this.favourites.length > 0;
  }

  /** Outlasts the slowest poll, so an ESPN failing on alternate polls is one outage. */
  protected override get outageSettleMs(): number {
    return 2 * SLOWEST_POLL_MS;
  }

  configure(favourites: ScoreFavourite[]): void {
    this.favourites = favourites;
    // The baseline is keyed by game and team: a favourites change invalidates it so an added team does not report its whole score as new.
    this.baseline = new Map();
    this.seeded = false;
    this.liveSlates.clear();
    this.carryLogged = false;
    this.reconfigure();
    // restart() only starts when configured; following nobody leaves the channel empty rather than holding the last game.
    if (!this.configured) this.emitIfChanged({ ...SCORES_OFFLINE });
  }

  protected override get startNote(): string {
    return `following ${this.favourites.length} team(s)`;
  }

  /** Which leagues have at least one followed team. Never poll an empty league. */
  private activeLeagues(): LeagueId[] {
    return [...new Set(this.favourites.map((f) => f.league))];
  }

  private followedIn(league: LeagueId, favourites: readonly ScoreFavourite[] = this.favourites): Set<string> {
    return new Set(favourites.filter((f) => f.league === league).map((f) => f.teamId));
  }

  protected async connect(): Promise<void> {
    if (!this.running || !this.configured) return;
    const run = this.run;

    // ESPN groups events by the event's local date.
    // A game still live after midnight can stay in yesterday's slate.
    // Keep asking for that slate until the game ends.
    const today = todayStamp();
    const yesterday = yesterdayStamp();
    const carrying = this.liveSlates.has(yesterday);
    const stamps = carrying ? [yesterday, today] : [today];
    if (carrying && !this.carryLogged) {
      this.carryLogged = true;
      console.log(
        `[scores] a followed game from ${yesterday} is still being played past local midnight — also asking ESPN for that slate`,
      );
    } else if (!carrying) {
      this.carryLogged = false;
    }

    const byEvent = new Map<string, ScoreGameDTO>();
    const failures = new Set<string>();
    let answered = 0;
    const failedStamps = new Set<string>();
    const liveSlates = new Set<string>();

    for (const id of this.activeLeagues()) {
      const meta = leagueById(id);
      if (!meta) continue;
      for (const stamp of stamps) {
        try {
          const payload = await fetchScoreboard(meta.path, stamp);
          const parsed = parseScoreboard(id, payload, this.followedIn(id));
          answered++;
          for (const g of parsed) byEvent.set(g.eventId, g);
          if (parsed.some((g) => g.state === "in")) liveSlates.add(stamp);
        } catch (err) {
          // Collected, not swallowed: a partial failure returns what failed.
          failures.add(`${meta.label}: ${errorMessage(err)}`);
          failedStamps.add(stamp);
        }
      }
    }
    // Check current(run) after the awaits because the followed-team list can restart the poller.
    if (!this.current(run)) return;

    // A slate we could not read keeps its last live status, or one failed request would drop the running game. Bounded: `stamps` names only today and yesterday.
    for (const stamp of failedStamps) {
      if (this.liveSlates.has(stamp)) liveSlates.add(stamp);
    }
    this.liveSlates = liveSlates;

    const games = [...byEvent.values()];

    // EVERY read failed. That is a connection failure, not a partial result; a
    // league that answered with no games answered.
    if (failures.size > 0 && answered === 0) {
      this.fail([...failures].join("; "));
      return;
    }

    const sorted = sortGames(games);
    const events = this.seeded ? diffScores(this.baseline, sorted) : [];
    this.baseline = baselineOf(sorted);
    this.seeded = true;

    if (events.length > 0) this.scoreRev++;
    const failed = failures.size > 0 ? [...failures].join("; ") : null;
    // A partial failure is reported but does not stop the feature; the row reads connected again once every league answers.
    this.resetBackoff();
    if (failed) this.report("error", failed);
    else this.report("connected", `Following ${this.favourites.length} team(s)`);

    this.emitIfChanged({
      connected: true,
      games: sorted,
      scoreRev: this.scoreRev,
      // Carried only on the poll that produced them; clients read them when `scoreRev` moves.
      lastEvents: events,
      fetchedAt: new Date().toISOString(),
      error: failed,
    });

    const decision = nextPoll(sorted, Date.now(), this.inDemand);
    this.scheduleIn(decision.delayMs, run);
  }

  /** Compare games by value because each poll creates a new array. fetchedAt alone does not warrant a frame. */
  protected override changed(prev: ScoresStatusDTO, next: ScoresStatusDTO): boolean {
    return scoresChanged(prev, next);
  }

  private fail(message: string): void {
    this.noteOutage(`ESPN unreachable (${message}) — backing off quietly`);
    this.report("error", message);
    // Keep last scores marked stale through a failed poll.
    this.emitIfChanged({ ...this.last, connected: false, error: message });
    this.scheduleReconnect();
  }

  /**
   * One-shot check for the Test button, against the teams it is given: the saved
   * ones, which are what the live poll is configured from, not whatever the
   * poller last held.
   */
  async test(favourites: readonly ScoreFavourite[]): Promise<{ ok: boolean; message?: string }> {
    const league = favourites[0]?.league;
    if (!league) return { ok: false, message: "No teams followed yet" };
    const meta = leagueById(league);
    if (!meta) return { ok: false, message: "No league selected" };
    try {
      const payload = await fetchScoreboard(meta.path, todayStamp());
      const games = parseScoreboard(league, payload, this.followedIn(league, favourites));
      return {
        ok: true,
        message:
          games.length > 0
            ? `Reached ESPN — ${games.length} followed ${meta.label} game(s) today`
            : `Reached ESPN — no followed ${meta.label} games today`,
      };
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    }
  }

  async listTeams(league: LeagueId): Promise<ScoreFavourite[]> {
    const hit = this.teamCache.get(league);
    if (hit && Date.now() - hit.at < TEAM_CACHE_MS) return hit.teams;

    const meta = leagueById(league);
    if (!meta) throw new Error(`Unknown league ${league}`);
    const payload = (await fetchTeams(meta.path)) as {
      sports?: { leagues?: { teams?: { team?: Record<string, unknown> }[] }[] }[];
    };
    const raw = payload.sports?.[0]?.leagues?.[0]?.teams ?? [];
    const teams: ScoreFavourite[] = [];
    for (const entry of raw) {
      const t = entry?.team;
      if (!t || typeof t.id !== "string") continue;
      const colour =
        typeof t.color === "string" && /^[0-9a-f]{6}$/i.test(t.color)
          ? `#${t.color.toLowerCase()}`
          : null;
      const logos = Array.isArray(t.logos) ? (t.logos as { href?: unknown }[]) : [];
      teams.push({
        league,
        teamId: t.id,
        displayName: typeof t.displayName === "string" ? t.displayName : t.id,
        abbreviation: typeof t.abbreviation === "string" ? t.abbreviation : t.id,
        // Cached at selection time so no wall display reaches a.espncdn.com itself (restricted networks, short cache-control).
        logo: typeof logos[0]?.href === "string" ? logos[0].href : null,
        color: colour,
      });
    }
    if (teams.length === 0) throw new Error(`${meta.label} returned no teams`);
    teams.sort((a, b) => a.displayName.localeCompare(b.displayName));
    this.teamCache.set(league, { at: Date.now(), teams });
    return teams;
  }

  /** Every league the picker offers, for the settings panel. */
  leagues(): typeof LEAGUES {
    return LEAGUES;
  }

  async init(): Promise<void> {
    this.configure((await scoresFavourites.load()).favourites);
  }
}

export const scoresService = new ScoresService();
