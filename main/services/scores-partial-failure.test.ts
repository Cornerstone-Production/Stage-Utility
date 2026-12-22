// One league failing while another answers is a partial failure: the board stays
// up, and the row says what failed. When every league answers again, the row has
// to say so too, or it reads as broken over a working board.
//
// Driven through the REAL service against a fake ESPN that pages by league.
// Every identifier in the fixtures is invented. This is a public repository.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";

import { setAppTimeZone } from "./app-timezone.js";
import { scoresService } from "./scores-service.js";
import type { ScoreFavourite } from "../types/scores.js";

const LATE_SLATE = readFileSync(new URL("./fixtures/espn-late-slate.json", import.meta.url), "utf8");

const team = (league: string, teamId: string): ScoreFavourite =>
  ({ league, teamId, displayName: "Invented", abbreviation: "INV", logo: null, color: null }) as ScoreFavourite;

const realFetch = globalThis.fetch;
const realNow = Date.now;

async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
}

afterEach(() => {
  scoresService.setConnectionListener(() => {});
  scoresService.stop();
  globalThis.fetch = realFetch;
  Date.now = realNow;
  setAppTimeZone(null);
});

test("the row goes back to connected when the failing league answers again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  setAppTimeZone("America/New_York");
  // 23:50 on the late slate's day, so the followed baseball game is on it.
  Date.now = () => Date.parse("2026-09-01T03:50:00.000Z");
  let footballDown = true;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("football/nfl")) {
      if (footballDown) throw new Error("connect ETIMEDOUT");
      return new Response(JSON.stringify({ events: [] }), { status: 200 });
    }
    return new Response(LATE_SLATE, { status: 200 });
  }) as typeof fetch;
  const reports: string[] = [];
  scoresService.setConnectionListener((state) => reports.push(state));

  scoresService.configure([team("mlb", "9101"), team("nfl", "9201")]);
  await settle();
  assert.equal(reports.at(-1), "error", "a league that failed was not reported");
  assert.equal(scoresService.getLatest().connected, true, "one league failing took the board down");

  footballDown = false;
  // The next poll, on the service's own timer.
  t.mock.timers.tick(60 * 60_000);
  await settle();
  assert.equal(reports.at(-1), "connected", "every league answered and the row still reads as failing");
});

test("a league that answers with no games counts as answered when another fails", async () => {
  setAppTimeZone("America/New_York");
  Date.now = () => Date.parse("2026-09-01T03:50:00.000Z");
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).includes("football/nfl")) return new Response(JSON.stringify({ events: [] }), { status: 200 });
    throw new Error("connect ETIMEDOUT");
  }) as typeof fetch;
  const reports: string[] = [];
  scoresService.setConnectionListener((state) => reports.push(state));

  scoresService.configure([team("mlb", "9101"), team("nfl", "9201")]);
  await settle();
  assert.equal(reports.at(-1), "error", "the league that failed was not reported");
  assert.equal(scoresService.getLatest().connected, true, "an empty answer from one league read as ESPN unreachable");
});

test("every league failing still takes the board offline", async () => {
  setAppTimeZone("America/New_York");
  Date.now = () => Date.parse("2026-09-01T03:50:00.000Z");
  globalThis.fetch = (async () => {
    throw new Error("connect ETIMEDOUT");
  }) as typeof fetch;
  scoresService.configure([team("mlb", "9101"), team("nfl", "9201")]);
  await settle();
  assert.equal(scoresService.getLatest().connected, false, "no league answered and the board still read as up");
});
