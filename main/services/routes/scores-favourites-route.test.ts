// POST /api/scores/favourites — what a save of the followed teams is held to.
//
// The list used to be saved after keeping only entries with a team id and a
// known league, so a javascript: logo, a colour that breaks out of a style
// attribute, an unbounded name or a hundred thousand duplicates were all stored
// and then drawn. A stored list is still loaded as it is; only a save is held.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-scores-favourites-", { home: true });

const { statusRoutes } = await import("./status-routes.js");
const { callRoute } = await import("./route-harness.js");
const { keepKnownFavourites, scoresStore } = await import("../scores-store.js");
const { scoresService } = await import("../scores-service.js");

const good = {
  league: "mlb",
  teamId: "16",
  displayName: "Chicago Cubs",
  abbreviation: "CHC",
  logo: "https://a.espncdn.com/i/teamlogos/mlb/500/chc.png",
  color: "#0e3386",
};

const save = (favourites: unknown) => callRoute(statusRoutes, "/api/scores/favourites", { method: "POST", body: { favourites } });

describe("POST /api/scores/favourites", () => {
  test("a good list is saved as sent", async () => {
    const r = await save([good]);
    assert.equal(r.status, 200, r.body);
    assert.deepEqual((r.json as { favourites: unknown[] }).favourites, [good]);
  });

  test("a team with no logo or colour is saved with nulls", async () => {
    const r = await save([{ ...good, logo: null, color: null }]);
    assert.equal(r.status, 200, r.body);
  });

  test("fields outside the shape are not stored", async () => {
    const r = await save([{ ...good, isAdmin: true, __proto__x: 1 }]);
    assert.equal(r.status, 200, r.body);
    assert.deepEqual((r.json as { favourites: unknown[] }).favourites, [good]);
  });

  test("an empty name or abbreviation is saved, as listTeams can pass one through", async () => {
    const r = await save([{ ...good, displayName: "", abbreviation: "" }]);
    assert.equal(r.status, 200, r.body);
  });

  test("every team listTeams offers is one a save accepts", async () => {
    // The panel saves what the picker showed, so a field shape the picker can
    // produce and a save refuses would lock the list for that team.
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          sports: [{ leagues: [{ teams: [
            { team: { id: "3", abbreviation: "CHC", displayName: "Chicago Cubs", color: "0e3386", logos: [{ href: "https://a.espncdn.com/i/teamlogos/mlb/500/chc.png" }] } },
            { team: { id: "4", abbreviation: "X", displayName: "No Logo Or Colour" } },
          ] }] }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    try {
      const teams = await scoresService.listTeams("mlb");
      const r = await save(teams);
      assert.equal(r.status, 200, r.body);
      assert.equal((r.json as { favourites: unknown[] }).favourites.length, 2);
    } finally {
      globalThis.fetch = real;
    }
  });

  test("a team named twice is kept once", async () => {
    const r = await save([good, { ...good, displayName: "Cubs again" }]);
    assert.equal(r.status, 200, r.body);
    assert.equal((r.json as { favourites: unknown[] }).favourites.length, 1);
  });

  test("the same team id in two leagues is two teams", async () => {
    const r = await save([good, { ...good, league: "nfl" }]);
    assert.equal((r.json as { favourites: unknown[] }).favourites.length, 2);
  });

  const refused: [string, unknown][] = [
    ["a javascript: logo", { ...good, logo: "javascript:alert(1)" }],
    ["a data: logo", { ...good, logo: "data:image/svg+xml,<svg/>" }],
    ["a logo that is not a URL", { ...good, logo: "chc.png" }],
    ["a logo that is not text", { ...good, logo: 5 }],
    ["a logo of 501 characters", { ...good, logo: `https://a.espncdn.com/${"a".repeat(480)}.png` }],
    ["a colour that breaks out of a style", { ...good, color: "red;} body{display:none" }],
    ["a colour name", { ...good, color: "red" }],
    ["a three-digit colour", { ...good, color: "#fff" }],
    ["an unknown league", { ...good, league: "nope" }],
    ["a team id with a slash", { ...good, teamId: "../x" }],
    ["an empty team id", { ...good, teamId: "" }],
    ["a name with a line break", { ...good, displayName: "Cubs\nx" }],
    ["a name of 101 characters", { ...good, displayName: "a".repeat(101) }],
    ["a missing name", { ...good, displayName: undefined }],
    ["a name that is not text", { ...good, displayName: 7 }],
    ["an abbreviation of 21 characters", { ...good, abbreviation: "A".repeat(21) }],
    ["an entry that is not an object", "CHC"],
    ["an entry that is null", null],
  ];
  for (const [name, entry] of refused) {
    test(`400 for ${name}, and nothing is saved`, async () => {
      await save([good]);
      const r = await save([entry]);
      assert.equal(r.status, 400, r.body);
      assert.deepEqual(scoresStore.get().favourites, [good], "a refused save changed the stored list");
    });
  }

  test("400 for more than 100 teams", async () => {
    const many = Array.from({ length: 101 }, (_, i) => ({ ...good, teamId: String(i) }));
    assert.equal((await save(many)).status, 400);
    assert.equal((await save(many.slice(0, 100))).status, 200);
  });

  test("a stored entry the checks would refuse still saves back, and a team can be added beside it", async () => {
    // An old list can hold an entry the shape check refuses (an empty logo). The
    // panel saves the whole list, so refusing it would lock every later add.
    const old = { ...good, league: "mlb" as const, logo: "" };
    await scoresStore.setFavourites([old]);
    const added = { ...good, teamId: "17", displayName: "Chicago White Sox", abbreviation: "CWS" };
    const r = await save([old, added]);
    assert.equal(r.status, 200, r.body);
    assert.deepEqual((r.json as { favourites: unknown[] }).favourites, [old, added]);
  });

  test("an entry that is not unchanged is checked, even beside a stored one", async () => {
    const old = { ...good, league: "mlb" as const, logo: "" };
    await scoresStore.setFavourites([old]);
    assert.equal((await save([{ ...old, logo: "javascript:alert(1)" }])).status, 400);
    assert.equal((await save([old, { ...good, teamId: "17", logo: "" }])).status, 400, "a NEW entry with an empty logo");
  });

  test("a stored list over 100 teams saves back and can shrink, but cannot grow", async () => {
    const stored = Array.from({ length: 105 }, (_, i) => ({ ...good, league: "mlb" as const, teamId: String(i) }));
    await scoresStore.setFavourites(stored);
    assert.equal((await save(stored)).status, 200, "the same list saved back");
    assert.equal((await save(stored.slice(0, 104))).status, 200, "one removed");
    assert.equal((await save([...stored.slice(0, 104), { ...good, teamId: "new1" }, { ...good, teamId: "new2" }])).status, 400, "grown past what was stored");
  });

  test("a stored list is still loaded as it is, bad entries and all", () => {
    // Never drop an operator's data on read: only a save is held to the rules.
    const stored = [{ ...good, logo: "javascript:alert(1)", extra: 1 }, { ...good, teamId: "" }];
    assert.deepEqual(keepKnownFavourites(stored), [stored[0]]);
  });
});
