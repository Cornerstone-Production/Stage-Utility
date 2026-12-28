// scores-favourites-load.test.ts — what the followed-teams list reads as, and
// when a save announces. The list is the operator's own file, and a hand edit
// of it stopped every boot once.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const dir = tempDataDir("stage-scores-load-", { home: true });
mkdirSync(dir, { recursive: true });

const { addBroadcastListener } = await import("./broadcaster.js");

const seen: string[] = [];
addBroadcastListener((channel) => channel === "scores:favourites-changed" && seen.push(channel));

const team = { league: "mlb", teamId: "16", displayName: "Cubs", abbreviation: "CHC", logo: null, color: null };

// A new copy of the module reads the file afresh, as a boot does.
let n = 0;
async function boot(file: unknown) {
  if (file !== undefined) writeFileSync(join(dir, "scores-favourites.json"), JSON.stringify(file));
  const m = await import(`./scores-store.js?boot=${++n}`);
  return {
    read: () => m.scoresFavourites.load(),
    write: (favourites: unknown[]) => m.setFavourites(favourites),
  };
}

describe("the followed-teams list", () => {
  it("reads as no teams while no file exists", async () => {
    assert.deepEqual((await (await boot(undefined)).read()).favourites, []);
  });

  it("a file whose favourites is not a list reads as none, and warns", async (t) => {
    const said = recordConsole(t);
    const s = await boot({ favourites: "Cubs" });
    assert.deepEqual((await s.read()).favourites, []);
    const warned = said.text("warn");
    assert.ok(warned.some((w) => /no list of followed teams/.test(w)), warned.join("|"));
  });

  it("a stored entry naming a league this build lacks is dropped from what reads", async () => {
    const s = await boot({ favourites: [team, { ...team, league: "quidditch", teamId: "9" }] });
    assert.deepEqual((await s.read()).favourites, [team]);
  });

  it("a save announces every time, even for the list already stored", async () => {
    const s = await boot({ favourites: [] });
    await s.write([team]);
    seen.length = 0;
    await s.write([team]);
    await s.write([team]);
    assert.equal(seen.length, 2);
  });

  it("a save reads back as saved", async () => {
    const s = await boot({ favourites: [] });
    await s.write([team]);
    assert.deepEqual((await s.read()).favourites, [team]);
    await s.write([]);
    assert.deepEqual((await s.read()).favourites, []);
  });
});
