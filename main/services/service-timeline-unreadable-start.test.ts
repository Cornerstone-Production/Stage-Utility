// A live start time Planning Center sends that does not parse must not be
// recorded as if it were a time.
//
// openItem took `startedAt: live.liveStartAt ?? now`, so a value such as "soon"
// was stored verbatim. Every reader of the timeline then Date.parse()d it to NaN:
// the item's actualDurationSec stayed null when it closed, and History's Actual
// total, the row and the overrun stats all skipped it. The SPL recorder's twin
// stamps `now`, and itemLiveSinceMs falls back to now for the same reading, so
// the timeline now does too: an unreadable stamp is treated as a missing one, and
// a valid stamp is kept exactly as Planning Center spelled it.
//
// Driven through the real recorder's onLiveTick, as the live poller feeds it,
// with Date and setTimeout under the test's hand. The recording must never stop
// or split for this: one record stays open across every tick.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import type { PcoLiveDTO } from "../types/stage.js";
import { recordConsole } from "./fixtures/console-record.js";
import { readForState } from "./fixtures/live-dto.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-timeline-unreadable-start-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { serviceTimelineRecorder } = await import("./service-timeline-recorder.js");

type Item = { itemId: string; startedAt: string; endedAt: string | null; actualDurationSec: number | null };
type Held = { current: { serviceKey: string; startedAt: string; endedAt: string | null; items: Item[] } | null };
const rec = serviceTimelineRecorder as unknown as Held & { forget(key: string): boolean };

const NOW = Date.parse("2026-11-08T15:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const KEY = "75953:unreadable-start:occ-a";

async function tick(atMs: number, itemId: string, liveStartAt: string | null): Promise<void> {
  mock.timers.setTime(atMs);
  const live: PcoLiveDTO = {
    mode: "item",
    currentItemId: itemId,
    label: itemId,
    itemType: "item",
    lengthSec: null,
    liveStartAt,
    targetAt: null,
    serverNow: iso(atMs),
    currentItemTitle: itemId,
    nextItemTitle: null,
    serviceTimeId: "occ-a",
    serviceTimeStartsAt: iso(NOW),
    serviceEnded: false,
    beforeServiceStart: false,
  };
  await serviceTimelineRecorder.onLiveTick(live, readForState(stageController.getState()));
}

describe("service-timeline-recorder: a start time that does not parse", () => {
  let recorded: ReturnType<typeof recordConsole>;
  const lines = () => recorded.text("log", "warn", "error");

  beforeEach((t) => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });
    recorded = recordConsole(t);
    (stageController as unknown as { getState(): unknown }).getState = () => ({
      serviceTypeId: "75953",
      serviceTypeName: "Service",
      planId: "unreadable-start",
      planTitle: "Unreadable",
      planSeriesTitle: null,
    });
    rec.current = null;
  });

  afterEach(() => {
    rec.forget(KEY);
    rec.current = null;
    mock.timers.tick(61_000);
    mock.timers.reset();
  });

  it("stamps now, measures the item, keeps one record open and says so once", async () => {
    await tick(NOW, "welcome", "soon");
    await tick(NOW + 2_000, "welcome", "soon"); // a repeat tick of the same item
    await tick(NOW + 60_000, "song", "not a time"); // the next item arrives with a bad stamp too
    await tick(NOW + 120_000, "message", iso(NOW + 100_000)); // then a good one

    const record = rec.current;
    assert.ok(record, "no record is open: the bad stamp stopped the recording");
    assert.equal(record.serviceKey, KEY, "the record split or moved");
    assert.equal(record.endedAt, null, "the record closed");
    assert.deepEqual(
      record.items.map((i) => i.itemId),
      ["welcome", "song", "message"],
    );

    const [welcome, song, message] = record.items as [Item, Item, Item];
    assert.equal(welcome.startedAt, iso(NOW), `the unreadable stamp was stored as the start: ${welcome.startedAt}`);
    assert.equal(song.startedAt, iso(NOW + 60_000), `the unreadable stamp was stored as the start: ${song.startedAt}`);
    assert.equal(welcome.actualDurationSec, 60, "an item that started at the first reading and ended at the next has a length");
    assert.equal(song.actualDurationSec, 60);
    assert.equal(message.startedAt, iso(NOW + 100_000), "a readable stamp must be kept exactly as sent");
    assert.equal(message.actualDurationSec, null, "the item still on air has no length yet");

    const said = lines().filter((l) => l.includes("[service-timeline]") && l.includes("could not be read"));
    assert.equal(said.length, 1, `expected one line for the record, got ${said.length}:\n${lines().join("\n")}`);
    assert.match(said[0]!, /"welcome"/, "the line does not name the item");
    assert.match(said[0]!, /soon/, "the line does not show the value that would not parse");
  });

  it("keeps a readable stamp exactly as Planning Center spelled it, and says nothing", async () => {
    const spelled = "2026-11-08T09:59:58-06:00"; // not toISOString's spelling
    await tick(NOW, "welcome", spelled);
    assert.equal(rec.current?.items[0]?.startedAt, spelled);
    assert.equal(lines().filter((l) => l.includes("could not be read")).length, 0, "said something about a good stamp");
  });

  it("treats an empty string as a missing stamp: stamps now, measures the item, and says nothing", async () => {
    // "" is falsy, so the unreadable-start log line (guarded by `pcoStart &&`) is not written for it:
    // an empty stamp reads as absent rather than as a value that failed to parse.
    await tick(NOW, "welcome", "");
    await tick(NOW + 60_000, "song", iso(NOW + 60_000));

    const [welcome, song] = rec.current?.items as [Item, Item];
    assert.equal(welcome.startedAt, iso(NOW), `the empty stamp was stored as the start: ${JSON.stringify(welcome.startedAt)}`);
    assert.equal(welcome.actualDurationSec, 60, "the item that started with an empty stamp has no length when it closed");
    assert.equal(song.actualDurationSec, null);
    assert.equal(lines().filter((l) => l.includes("could not be read")).length, 0, "said something about an empty stamp");
  });
});
