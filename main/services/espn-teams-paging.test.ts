import { strict as assert } from "node:assert";
import { describe, test, type TestContext } from "node:test";

import { fetchTeams } from "./espn-client.js";
import { fakeNetwork, type FakeNetwork, type FakeRequest } from "./fixtures/fake-network.js";
import { scoresService } from "./scores-service.js";
import { LEAGUES, leagueById } from "../types/scores.js";

// ESPN's /teams endpoint PAGES AT 50 and never says so: the envelope for 50 of
// college football's 760 is shaped exactly like the envelope for all of them, so
// asking without a limit returns a seventh of the league and looks like it
// worked. That is the bug this file exists for, and it is why the fake ESPN
// below PAGES THE SAME WAY the real one does rather than answering with
// everything regardless — a stub that ignores the parameter would stay green
// with the parameter deleted, which is the definition of a vacuous guard.

/** Real league sizes, measured against ESPN on 2026-08-30. */
const REAL_SIZE: Record<string, number> = {
  mlb: 30,
  nfl: 32,
  nba: 30,
  nhl: 32,
  ncaaf: 760,
  ncaam: 362,
  ncaaw: 362,
  ncaabb: 437,
};

/** ESPN's default when no limit is given. The whole trap. */
const ESPN_DEFAULT_PAGE = 50;

const ESPN = "https://site.api.espn.com/apis/site/v2/sports/:sport/:league";

/** A fake ESPN that pages exactly as the real one does. */
function fakeEspn(t: TestContext, total: number): FakeNetwork {
  const page = ({ query }: FakeRequest): unknown => {
    const limit = Number(query.get("limit") ?? ESPN_DEFAULT_PAGE);
    const n = Math.min(total, Number.isFinite(limit) && limit > 0 ? limit : ESPN_DEFAULT_PAGE);
    const teams = Array.from({ length: n }, (_, i) => ({
      team: {
        id: String(i + 1),
        abbreviation: `T${i + 1}`,
        displayName: `Team ${String(i + 1).padStart(4, "0")}`,
        color: "112233",
        logos: [{ href: `https://a.espncdn.com/i/teamlogos/x/${i + 1}.png` }],
      },
    }));
    return Response.json({ sports: [{ leagues: [{ teams }] }] });
  };
  return fakeNetwork({ [`GET ${ESPN}/teams`]: page, [`GET ${ESPN}/scoreboard`]: page }, t);
}

describe("the /teams request", () => {
  test("THE GUARD: it asks for more teams than the largest league has", async (t) => {
    // Delete `?limit=` from fetchTeams and this reads 50 — ESPN's default —
    // which is smaller than college football and the assertion fails by name.
    const net = fakeEspn(t, REAL_SIZE.ncaaf);
    await fetchTeams("football/college-football");
    const asked = net.requests.at(-1)!.query.get("limit");
    const limit = Number(asked);
    assert.ok(
      Number.isFinite(limit) && limit >= REAL_SIZE.ncaaf,
      `/teams was asked for ${asked !== null ? limit : "no limit at all"}, ` +
        `which cannot return college football's ${REAL_SIZE.ncaaf} teams`,
    );
  });

  test("the scoreboard is left alone — only /teams pages", async (t) => {
    // The cadence work lives in the poll, and a limit on the scoreboard would
    // silently truncate a day's slate. Only the team list needed this.
    const { fetchScoreboard } = await import("./espn-client.js");
    const net = fakeEspn(t, 0);
    await fetchScoreboard("baseball/mlb", "20260830");
    assert.equal(net.requests.at(-1)!.query.get("limit"), null);
  });
});

describe("listTeams over a paging ESPN", () => {
  test("THE GUARD: a college league folds far more than one page of teams", async (t) => {
    // The real defect, through the real code path: without the limit the fake
    // ESPN answers with 50 and this is 50, not 760.
    fakeEspn(t, REAL_SIZE.ncaaf);
    const teams = await scoresService.listTeams("ncaaf");
    assert.equal(
      teams.length,
      REAL_SIZE.ncaaf,
      `college football folded ${teams.length} teams; ${ESPN_DEFAULT_PAGE} means the page limit was not asked for`,
    );
    assert.ok(teams.length > ESPN_DEFAULT_PAGE * 2, "a single page of teams came back");
  });

  test("a professional league is unaffected", async (t) => {
    // The other half: the pro leagues fit inside one page and must not change.
    fakeEspn(t, REAL_SIZE.nfl);
    const teams = await scoresService.listTeams("nfl");
    assert.equal(teams.length, REAL_SIZE.nfl);
  });
});

describe("the league catalogue", () => {
  test("every league has a distinct id and a real ESPN path", () => {
    // An EXACT sorted list, not a bare count: the picker, the docs and the poll
    // all read this list, a league added without a path here is a dropdown row
    // that fetches nothing, and a count cannot tell an add plus a remove from no
    // change.
    const EXPECTED_LEAGUES = ["mlb", "nba", "ncaabb", "ncaaf", "ncaam", "ncaaw", "nfl", "nhl"];
    assert.deepEqual(
      LEAGUES.map((l) => l.id).sort(),
      EXPECTED_LEAGUES,
      "a league was added or removed; update EXPECTED_LEAGUES deliberately",
    );
    assert.deepEqual([...new Set(LEAGUES.map((l) => l.id))].sort(), EXPECTED_LEAGUES, "a duplicate id");
    assert.equal(new Set(LEAGUES.map((l) => l.path)).size, EXPECTED_LEAGUES.length, "a duplicate ESPN path");
    for (const l of LEAGUES) {
      assert.ok(/^[a-z-]+\/[a-z-]+$/.test(l.path), `${l.id} has an implausible path ${l.path}`);
      assert.equal(leagueById(l.id)?.path, l.path);
    }
  });

  test("the college leagues reuse the sports the parser already draws", () => {
    // A new `kind` would be a new arm in parseSituation AND in the per-sport
    // centre. These four deliberately need neither.
    const pro = new Set(LEAGUES.filter((l) => !l.id.startsWith("ncaa")).map((l) => l.kind));
    for (const l of LEAGUES.filter((l) => l.id.startsWith("ncaa"))) {
      assert.ok(pro.has(l.kind), `${l.id} introduces a sport kind nothing renders: ${l.kind}`);
    }
  });
});
