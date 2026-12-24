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

import { captureConsole } from "./fixtures/capture-console.js";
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
    await serviceTimelineStore.upsert({
      serviceKey: KEY, serviceTypeId: "st1", serviceTypeName: null, planId: "plan-1", planTitle: "Sunday", seriesTitle: null,
      serviceDate: DATE, serviceTimeId: "t-1", serviceTimeStartsAt: at("09:00:00"), startedAt: at("09:00:00"), endedAt: at("10:00:00"),
      items: [
        { itemId: "912345670", title: "Great Are You Lord", sequence: 0, plannedLengthSec: 300, startedAt: at("09:13:00"), endedAt: at("09:30:00"), actualDurationSec: 1020 },
        { itemId: "912345671", title: "Message", sequence: 1, plannedLengthSec: 1800, startedAt: at("09:30:00"), endedAt: at("10:00:00"), actualDurationSec: 1800 },
      ],
      // The operator stopped the song three seconds in: a false start.
      itemTimeEdits: [{ itemId: "912345670", sequence: 0, endedAt: at("09:13:03"), editedAt: at("11:00:00") }],
    });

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
        `[history] ${KEY}: a rebuild from raw removed 1 item time correction(s) that no longer fit the rebuilt record ` +
          `("Great Are You Lord" 912345670#0: end ${clockOf(Date.parse(at("09:13:03")))}); re-enter them in Edit times if they still apply.`,
      ],
      lines.join("\n"),
    );
  });
});
