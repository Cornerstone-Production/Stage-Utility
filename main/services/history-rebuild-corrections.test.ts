// Rebuild from raw stores no item time correction the edit route would refuse.
//
// The timeline recorder takes a run's start from Planning Center's go-live; the
// raw events.csv row for the same change is stamped when the sound-level
// recorder saw it (sample-archive.ts recordEvent), a moment or more later. A
// correction that ends within those seconds of go-live is valid on the record
// the recorder wrote, and ends before its run starts on the record a rebuild
// derives from the rows. The rebuild leaves it out and names it, item and times.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it } from "node:test";

import type { ServiceTimeline, ServiceTimelineItem } from "../types/stage.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { timelineItem, timelineRecord } from "./fixtures/history-records.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-history-rebuild-corrections-", { home: true });

const { serviceTimelineStore } = await import("./service-timeline-store.js");
const { rebuildServiceRecords } = await import("./history-edit.js");
const { serviceDirPath } = await import("./archive/archive-paths.js");
const { correctionFits } = await import("./archive/merge-records.js");
const { clockOf } = await import("./app-timezone.js");

const KEY = "st1:plan-1:t-1";
const DATE = "2026-11-08";
const at = (hms: string) => `${DATE}T${hms}.000Z`;

/** An item as an older install kept it, before a run was marked pre-service. */
function ran(over: Partial<ServiceTimelineItem>): ServiceTimelineItem {
  const { preService: _preService, ...item } = timelineItem(over);
  return item;
}

/** The service on DATE, as an older install kept it: no opening item or pacing reset yet. The
 *  rebuild carries a prior record's pacing reset, so the one the builder gives would show in the result. */
function sunday(over: Partial<ServiceTimeline>): ServiceTimeline {
  const { openingItemId: _opening, pacingResetAt: _reset, ...record } = timelineRecord({
    serviceTypeId: "st1", serviceTypeName: null, planId: "plan-1", planTitle: "Sunday", seriesTitle: null,
    serviceDate: DATE, serviceTimeStartsAt: at("09:00:00"), startedAt: at("09:00:00"), endedAt: at("10:00:00"),
    ...over,
  });
  return record;
}

describe("Rebuild from raw and a correction set within seconds of go-live", () => {
  it("leaves out the correction that ends before its rebuilt run starts, and names it", async (t) => {
    const lines = captureConsole(t, "log", "warn");
    const dir = serviceDirPath(KEY, DATE);
    await fs.mkdir(dir, { recursive: true });
    // The sound-level recorder saw the song five seconds after Planning Center's go-live.
    await fs.writeFile(
      path.join(dir, "events.csv"),
      ["at,source,kind,detail,itemId,plannedLengthSec,preService", `${at("09:13:05")},pco,item,Great Are You Lord,912345670,300,false`, `${at("09:30:00")},pco,item,Message,912345671,1800,false`, ""].join("\n"),
      "utf8",
    );
    await serviceTimelineStore.upsert(
      sunday({
        serviceKey: KEY, serviceTimeId: "t-1",
        items: [
          ran({ itemId: "912345670", title: "Great Are You Lord", sequence: 0, plannedLengthSec: 300, startedAt: at("09:13:00"), endedAt: at("09:30:00"), actualDurationSec: 1020 }),
          ran({ itemId: "912345671", title: "Message", sequence: 1, plannedLengthSec: 1800, startedAt: at("09:30:00"), endedAt: at("10:00:00"), actualDurationSec: 1800 }),
        ],
        // The operator stopped the song three seconds in: a false start.
        itemTimeEdits: [{ itemId: "912345670", sequence: 0, endedAt: at("09:13:03"), editedAt: at("11:00:00") }],
      }),
    );

    const outcome = await rebuildServiceRecords(KEY);

    const rec = (await serviceTimelineStore.get(KEY))!;
    assert.equal(rec.items[0]!.startedAt, at("09:13:05"), "precondition: the rebuild took the row's stamp");
    for (const e of rec.itemTimeEdits ?? []) {
      const r = rec.items.find((i) => i.itemId === e.itemId && i.sequence === e.sequence)!;
      assert.ok(correctionFits(r, e), `the rebuild stored a correction the edit route refuses: ${JSON.stringify(e)}`);
    }
    assert.equal(rec.itemTimeEdits, undefined);
    assert.deepEqual(outcome.itemTimeEditsRemoved, [{ run: "912345670#0", item: "Great Are You Lord", endedAt: at("09:13:03") }]);
    assert.deepEqual(
      lines.filter((l) => l.includes("rebuild from raw removed")),
      [
        `[history] ${KEY}: a rebuild from raw removed 1 item time correction(s) whose run is gone or that no longer fit the rebuilt record ` +
          `("Great Are You Lord" 912345670#0: end ${clockOf(Date.parse(at("09:13:03")))}); re-enter them in Edit times if they still apply.`,
      ],
      lines.join("\n"),
    );
  });
});

describe("Rebuild from raw and a record holding what is not an item or a correction", () => {
  it("rebuilds, and names the correction that is not one by its position", async (t) => {
    const lines = captureConsole(t, "log", "warn");
    const key = "st1:plan-1:t-null";
    const dir = serviceDirPath(key, DATE);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "events.csv"),
      ["at,source,kind,detail,itemId,plannedLengthSec,preService", `${at("09:13:00")},pco,item,Great Are You Lord,912345670,300,false`, ""].join("\n"),
      "utf8",
    );
    // What an import stores as it came when the archive held it (flagged).
    await serviceTimelineStore.upsert(
      sunday({
        serviceKey: key, serviceTimeId: "t-null",
        items: [null, ran({ itemId: "912345670", title: "Great Are You Lord", sequence: 1, plannedLengthSec: 300, startedAt: at("09:13:00"), endedAt: at("10:00:00"), actualDurationSec: 2820 })] as never,
        itemTimeEdits: [null, { itemId: "912345670", sequence: 1, endedAt: at("09:20:00"), editedAt: at("11:00:00") }] as never,
      }),
    );

    const outcome = await rebuildServiceRecords(key);

    assert.equal(outcome.timeline.rebuilt, true, "the rebuild ran");
    const rec = (await serviceTimelineStore.get(key))!;
    assert.deepEqual(rec.items.map((i) => i.itemId), ["912345670"]);
    assert.deepEqual(rec.itemTimeEdits?.map((e) => e.endedAt), [at("09:20:00")], "the real correction is carried");
    assert.deepEqual(outcome.itemTimeEditsRemoved, [{ run: "(not a correction)#0", item: "(not a correction)" }], "the null one is named by its position");
    assert.ok(lines.some((l) => l.includes('"(not a correction)" (not a correction)#0: no times')), lines.join("\n"));
  });
});

describe("Rebuild from raw and a correction whose run the raw rows no longer produce", () => {
  it("names it with its item and times, in the reply and on the one line", async (t) => {
    const lines = captureConsole(t, "log", "warn");
    const key = "st1:plan-1:t-gone";
    const dir = serviceDirPath(key, DATE);
    await fs.mkdir(dir, { recursive: true });
    // The rows hold the song once; the stored record had it twice, and the
    // operator corrected the second run.
    await fs.writeFile(
      path.join(dir, "events.csv"),
      ["at,source,kind,detail,itemId,plannedLengthSec,preService", `${at("09:13:00")},pco,item,Great Are You Lord,912345670,300,false`, `${at("09:30:00")},pco,item,Message,912345671,1800,false`, ""].join("\n"),
      "utf8",
    );
    await serviceTimelineStore.upsert(
      sunday({
        serviceKey: key, serviceTimeId: "t-gone",
        items: [
          ran({ itemId: "912345670", title: "Great Are You Lord", sequence: 0, plannedLengthSec: 300, startedAt: at("09:13:00"), endedAt: at("09:30:00"), actualDurationSec: 1020 }),
          ran({ itemId: "912345671", title: "Message", sequence: 1, plannedLengthSec: 1800, startedAt: at("09:30:00"), endedAt: at("09:50:00"), actualDurationSec: 1200 }),
          ran({ itemId: "912345670", title: "Great Are You Lord", sequence: 2, plannedLengthSec: 300, startedAt: at("09:50:00"), endedAt: at("10:00:00"), actualDurationSec: 600 }),
        ],
        itemTimeEdits: [{ itemId: "912345670", sequence: 2, startedAt: at("09:51:00"), endedAt: at("09:56:00"), editedAt: at("11:00:00") }],
      }),
    );

    const outcome = await rebuildServiceRecords(key);

    assert.equal((await serviceTimelineStore.get(key))!.itemTimeEdits, undefined, "its run is gone, so it is not stored");
    assert.deepEqual(outcome.itemTimeEditsRemoved, [{ run: "912345670#2", item: "Great Are You Lord", startedAt: at("09:51:00"), endedAt: at("09:56:00") }]);
    const said = lines.filter((l) => l.includes("912345670#2"));
    assert.deepEqual(said, [
      `[history] ${key}: a rebuild from raw removed 1 item time correction(s) whose run is gone or that no longer fit the rebuilt record ` +
        `("Great Are You Lord" 912345670#2: start ${clockOf(Date.parse(at("09:51:00")))}, end ${clockOf(Date.parse(at("09:56:00")))}); re-enter them in Edit times if they still apply.`,
    ], lines.join("\n"));
  });
});
