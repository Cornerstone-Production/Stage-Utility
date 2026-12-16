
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
import { scoresStore } from "./scores-store.js";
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
  /** One league's team list, cached for the picker. Teams change about once a
   *  decade; re-opening a dropdown must not re-fetch 30 rows. */
  private teamCache = new Map<LeagueId, { at: number; teams: ScoreFavourite[] }>();

  constructor() {
    super("scores", "scores:status", SCORES_OFFLINE);
  }

  protected get configured(): boolean {
    return this.favourites.length > 0;
  }

  /** Outlasts the slowest poll (half an hour between games), so an ESPN failing
   *  on alternate polls is one outage. A recovery is said up to an hour late. */
  protected override get outageSettleMs(): number {
    return 2 * SLOWEST_POLL_MS;
  }

  configure(favourites: ScoreFavourite[]): void {
    this.favourites = favourites;
    // The baseline is keyed by game and team, so a favourites change invalidates
    // it: a team added mid-game must not immediately report its whole score as
    // having just happened.
    this.baseline = new Map();
    this.seeded = false;
    this.liveSlates.clear();
    this.carryLogged = false;
    this.resetReport();
    this.restart();
    // restart() only starts when configured. Following nobody is a legitimate
    // state (the operator removed their last team), and it must leave the
    // channel empty rather than holding the last game up forever.
    if (!this.configured) this.emitIfChanged({ ...SCORES_OFFLINE });
  }

  override start(): void {
    if (this.running || !this.configured) return;
    console.log(`[scores] following ${this.favourites.length} team(s)`);
    super.start();
  }

  /** Which leagues have at least one followed team. Never poll an empty league. */
  private activeLeagues(): LeagueId[] {
    return [...new Set(this.favourites.map((f) => f.league))];
  }

  private followedIn(league: LeagueId): Set<string> {
    return new Set(this.favourites.filter((f) => f.league === league).map((f) => f.teamId));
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
    const failedStamps = new Set<string>();
    const liveSlates = new Set<string>();

    for (const id of this.activeLeagues()) {
      const meta = leagueById(id);
      if (!meta) continue;
      for (const stamp of stamps) {
        try {
          const payload = await fetchScoreboard(meta.path, stamp);
          const parsed = parseScoreboard(id, payload, this.followedIn(id));
          for (const g of parsed) byEvent.set(g.eventId, g);
          if (parsed.some((g) => g.state === "in")) liveSlates.add(stamp);
        } catch (err) {
          // Collected, not swallowed. A function that can partially fail returns
          // what failed; the operator decides what it means that MLB is reachable
          // and the NHL is not.
          failures.add(`${meta.label}: ${errorMessage(err)}`);
          failedStamps.add(stamp);
        }
      }
    }
    // Check current(run) after the awaits because the followed-team list can restart the poller.
    if (!this.current(run)) return;

    // A slate we could not read this time keeps whatever it last said about
    // being live. Otherwise one failed request would end the carry and drop the
    // running game — the same disappearance, arrived at from the other side.
    // Bounded, because `stamps` only ever names today and yesterday: an older
    // stamp is never re-added and falls out on the next roll.
    for (const stamp of failedStamps) {
      if (this.liveSlates.has(stamp)) liveSlates.add(stamp);
    }
    this.liveSlates = liveSlates;

    const games = [...byEvent.values()];

    // EVERY league failed. That is a connection failure, not a partial result.
    if (failures.size > 0 && games.length === 0) {
      this.fail([...failures].join("; "));
      return;
    }

    const sorted = sortGames(games);
    const events = this.seeded ? diffScores(this.baseline, sorted) : [];
    this.baseline = baselineOf(sorted);
    this.seeded = true;

    if (events.length > 0) this.scoreRev++;
    if (!this.last.connected) {
      this.resetBackoff();
      this.report("connected", `Following ${this.favourites.length} team(s)`);
    }
    // A partial failure is reported but does not stop the feature: the leagues
    // that answered still show.
    if (failures.size > 0) this.report("error", [...failures].join("; "));

    this.emitIfChanged({
      connected: true,
      games: sorted,
      scoreRev: this.scoreRev,
      // Carried only on the poll that produced them. A client reads them when
      // `scoreRev` moves and ignores them otherwise.
      lastEvents: events,
      fetchedAt: new Date().toISOString(),
      error: failures.size > 0 ? [...failures].join("; ") : null,
    });

    const decision = nextPoll(sorted, Date.now(), this.inDemand);
    this.scheduleIn(decision.delayMs);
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

  /** One-shot check for the panel's Test button. */
  async test(): Promise<{ ok: boolean; message?: string }> {
    const league = this.activeLeagues()[0];
    if (!league) return { ok: false, message: "No teams followed yet" };
    const meta = leagueById(league);
    if (!meta) return { ok: false, message: "No league selected" };
    try {
      const payload = await fetchScoreboard(meta.path, todayStamp());
      const games = parseScoreboard(league, payload, this.followedIn(league));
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
        // Cached at selection time so no wall display ever reaches a.espncdn.com
        // itself — some church networks will not allow it, and the logo's own
        // cache-control is 103 seconds, so a display left running would re-fetch
        // it all week.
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
    await scoresStore.init();
    this.configure(scoresStore.get().favourites);
  }
}

export const scoresService = new ScoresService();
