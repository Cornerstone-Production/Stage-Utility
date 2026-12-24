// Scores' Test asks about the SAVED teams, which is what the live poll is
// configured from (applyScores reads the favourites store). It used to read the
// poller's in-memory list, so with the integration off and a team saved it said "No
// teams followed yet" and asked ESPN nothing, and with the poller holding a team the
// operator had since removed it said ok about a feed nothing was polling.
//
// Through the real IntegrationManager, with fetch stubbed so nothing reaches ESPN.

import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("scores-test-saved-", { home: true });

const asked: string[] = [];
const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    asked.push(String(input));
    return new Response(JSON.stringify({ events: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
  scoresService.stop();
});

const { integrationManager } = await import("./integration-manager.js");
const { scoresFavourites } = await import("./scores-store.js");
const { scoresService } = await import("./scores-service.js");

const TEAM = { league: "mlb", teamId: "9101", displayName: "Harbor Kestrels", abbreviation: "HKS", logo: null, color: null };
type Row = { id: string; enabled: boolean; connection: string; message: string | null; config: Record<string, unknown> };
const states = (integrationManager as unknown as { states: Map<string, Row> }).states;
const seed = (enabled: boolean) =>
  states.set("scores", { id: "scores", enabled, connection: "connecting", message: "SENTINEL", config: {} });

afterEach(() => {
  scoresService.stop();
  asked.length = 0;
});

describe("Scores: Test reads the saved teams", () => {
  it("a team saved while the poller holds none: Test asks ESPN about it", async () => {
    await scoresFavourites.save({ favourites: [TEAM] } as never);
    scoresService.configure([]);
    seed(false);
    const answer = await integrationManager.test("scores");
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.match(answer.message ?? "", /Reached ESPN/);
    assert.equal(asked.length, 1, `Test asked ${JSON.stringify(asked)}`);
    assert.match(asked[0]!, /baseball\/mlb\/scoreboard/);
  });

  it("the list emptied while the poller still holds a team: Test says there is nothing to follow", async () => {
    await scoresFavourites.save({ favourites: [] } as never);
    scoresService.configure([TEAM] as never);
    seed(true);
    const answer = await integrationManager.test("scores");
    assert.deepEqual(answer, { ok: false, message: "No teams followed yet" });
    assert.equal(states.get("scores")!.connection, "error");
  });

  it("asks about the saved teams' leagues, one at a time, and says which league it reached", async () => {
    await scoresFavourites.save({ favourites: [TEAM, { ...TEAM, league: "nfl", teamId: "9102" }] } as never);
    scoresService.configure([]);
    seed(true);
    const answer = await integrationManager.test("scores");
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /baseball\/mlb\/scoreboard/, "the first saved team's league");
  });
});
