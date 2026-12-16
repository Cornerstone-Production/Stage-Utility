// json-read-callers.test.ts — what each integration's untyped-JSON readers do
// to the odd values a box or a feed sends, read through the exported function
// that owns them. Written against the per-file copies before they became
// main/types/json-read.ts, and unchanged by that move: a reader that drifts
// shows here, in the file that depends on it.
//
// The private readers of smaart-protocol (`str`), obs-protocol and prodcom-service
// have no exported seam; json-read.test.ts pins the semantics they share.

import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import { SennheiserSpectera } from "../providers/wireless/sennheiser-spectera.js";
import { parseScoreboard } from "./scores-parse.js";
import { parseWorkspace } from "./pvp-parse.js";
import { flattenMetrics } from "./smaart-protocol.js";
import { reduceSpaceOccupancy, reduceTraffic } from "./sensource-service.js";

describe("smaart-protocol: flattenMetrics keeps finite numbers only", () => {
  test("a numeric string, NaN and Infinity are dropped", () => {
    const out = flattenMetrics([{ a: 1.5, b: "2", c: Number.NaN, d: Infinity, e: null, f: -3 }]);
    assert.deepEqual({ ...out }, { a: 1.5, f: -3 });
  });
});

describe("sensource-service: the reducers' readers", () => {
  const row = (extra: Record<string, unknown>) => ({ spaceId: "s", ...extra });

  test("avgoccupancy is read loosely: a numeric string, a leading number, not a word", () => {
    const avg = (v: unknown) => reduceSpaceOccupancy([row({ avgoccupancy: v })]).avg;
    assert.equal(avg(7), 7);
    assert.equal(avg("7.4"), 7);
    assert.equal(avg("7abc"), 7);
    assert.equal(avg("abc"), 0);
    assert.equal(avg(Number.NaN), 0);
    assert.equal(avg(null), 0);
  });

  test("the counts are read strictly: a numeric string is nothing", () => {
    const r = reduceSpaceOccupancy([row({ sumins: "9", sumouts: 2, maxoccupancy: "5", minoccupancy: Infinity })]);
    assert.equal(r.attendance, 0);
    assert.equal(r.peak, 0);
    assert.equal(r.min, 0);
    assert.equal(reduceSpaceOccupancy([row({ sumins: 9, sumouts: "2" })]).attendance, 9);
  });

  test("zone traffic falls back from sumins to ins, and reads a string as nothing", () => {
    const t = reduceTraffic([{ zoneId: "z", name: "Z", sumins: "4", ins: 3, outs: 1 }]);
    assert.equal(t.totalIns, 3);
    assert.equal(t.totalOuts, 1);
  });
});

describe("pvp-parse: the readers behind parseWorkspace", () => {
  const entry = (layer: Record<string, unknown>, t: Record<string, unknown> = {}) => ({
    transportState: { layer, ...t },
  });

  test("an empty uuid is no layer; an empty name falls back to the uuid", () => {
    const out = parseWorkspace({ data: [entry({ uuid: "" }), entry({ uuid: "u1", name: "" })] });
    assert.equal(out.length, 1);
    assert.equal(out[0].name, "u1");
  });

  test("a numeric string opacity reads as the default, a finite number clamps", () => {
    const opacity = (v: unknown) => parseWorkspace({ data: [entry({ uuid: "u", opacity: v })] })[0].opacity;
    assert.equal(opacity("0.5"), 1);
    assert.equal(opacity(Number.NaN), 1);
    assert.equal(opacity(0.25), 0.25);
    assert.equal(opacity(4), 1);
  });

  test("a non-object payload, an array entry and an array transport read as empty", () => {
    assert.deepEqual(parseWorkspace(null), []);
    assert.deepEqual(parseWorkspace([]), []);
    assert.deepEqual(parseWorkspace({ data: [[], { transportState: [] }] }), []);
  });
});

describe("scores-parse: the readers behind parseScoreboard", () => {
  const payload = (competitor: Record<string, unknown>) => ({
    events: [
      {
        id: "e1",
        date: "2026-01-01T00:00Z",
        status: { type: { state: "in", name: "STATUS_IN_PROGRESS", detail: "d", shortDetail: "s" } },
        competitions: [
          {
            competitors: [
              { id: "1", homeAway: "home", team: { id: "1", name: "Home" }, ...competitor },
              { id: "2", homeAway: "away", team: { id: "2", name: "Away" }, score: 0 },
            ],
          },
        ],
      },
    ],
  });
  const homeScore = (competitor: Record<string, unknown>) =>
    parseScoreboard("nfl", payload(competitor), new Set(["1"]))[0]?.home.score;

  test("a score is a number or a numeric string; blank, a word and NaN are no reading", () => {
    assert.equal(homeScore({ score: 14 }), 14);
    assert.equal(homeScore({ score: "14" }), 14);
    assert.equal(homeScore({ score: " 3 " }), 3);
    assert.equal(homeScore({ score: "" }), null);
    assert.equal(homeScore({ score: "  " }), null);
    assert.equal(homeScore({ score: "14abc" }), null);
    assert.equal(homeScore({ score: Number.NaN }), null);
  });

  test("an empty team name is no name: the id stands in", () => {
    const g = parseScoreboard("nfl", payload({ team: { id: "1", name: "", displayName: "", shortDisplayName: "" } }), new Set(["1"]));
    assert.equal(g[0]?.home.name, "1");
  });
});

describe("sennheiser-spectera: updateSek's first-of readers", () => {
  // The private seam is the only one: the readers sit inside a push handler.
  function read(value: Record<string, unknown>) {
    const p = new SennheiserSpectera() as unknown as {
      updateSek(uid: string, v: unknown): void;
      channels: Map<string, { name: string; battery: number | null; rfBars: number | null }>;
    };
    p.updateSek("u", value);
    return p.channels.get("u")!;
  }

  test("a blank name is skipped, the next candidate wins, and the winner is kept untrimmed", () => {
    assert.equal(read({ name: "  ", link_name: " Lead " }).name, " Lead ");
    assert.equal(read({ name: 5, identity: { name: "Deep" } }).name, "Deep");
  });

  test("a number is read from a numeric string by its leading digits, first usable wins", () => {
    assert.equal(read({ batteryGauge: "abc", bat_gauge: "80%" }).battery, 80);
    assert.equal(read({ batteryGauge: Number.NaN, bat_gauge: "55" }).battery, 55);
    assert.equal(read({ batteryGauge: 20, bat_gauge: 90 }).battery, 20);
  });
});
