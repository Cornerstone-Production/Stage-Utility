// "Services in range" on the About sheet is the number of rows on the Services
// sheet.
//
// It counted timelines, and only fell back to attendance when there were no
// timelines at all, so a range holding one recorded service and one that only
// has attendance said 1 over a Services sheet of 2 rows.

import assert from "node:assert/strict";
import { before, describe, test } from "node:test";

import readXlsxFile from "read-excel-file/node";
import { attendanceRecord, timelineRecord } from "./fixtures/history-records.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-export-count-", { home: true });

const { buildHistoryWorkbook } = await import("./history-export.js");
const { attendanceStore } = await import("./attendance-store.js");
const { serviceTimelineStore } = await import("./service-timeline-store.js");

const DATE = "2026-10-04";

before(async () => {
  await serviceTimelineStore.upsert(timelineRecord({ serviceKey: "recorded", serviceDate: DATE }));
  await attendanceStore.upsert(attendanceRecord({ serviceKey: "attendance-only", serviceDate: DATE }));
});

describe("Services in range", () => {
  test("counts the same services the Services sheet lists, attendance-only ones included", async () => {
    const buf = await buildHistoryWorkbook({ include: ["services"], from: DATE, to: DATE });
    const sheets = await readXlsxFile(buf);
    const services = sheets.find((s) => s.sheet === "Services")!;
    const about = sheets.find((s) => s.sheet === "About")!;
    const counted = about.data.find((r) => r[0] === "Services in range")![1];
    assert.equal(services.data.length - 1, 2, "the Services sheet lists both");
    assert.equal(counted, String(services.data.length - 1));
  });
});
