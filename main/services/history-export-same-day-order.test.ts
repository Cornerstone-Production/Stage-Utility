// Two services on one day come out in the order they happened, whichever order
// the stores hand them over.
//
// The PCO items sheet sorted by day, then item number, so a 9:00 and an 11:00
// service interleaved row by row (9:00 item 1, 11:00 item 1, 9:00 item 2, ...)
// with no column to tell the two apart, and the Services sheet sorted by day
// alone, leaving same-day rows in the store's newest-first order.

import assert from "node:assert/strict";
import { before, describe, test } from "node:test";

import readXlsxFile from "read-excel-file/node";
import { setAppTimeZone } from "./app-timezone.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-export-order-", { home: true });
setAppTimeZone("America/Chicago");

const { buildHistoryWorkbook } = await import("./history-export.js");
const { serviceTimelineStore } = await import("./service-timeline-store.js");
const { attendanceStore } = await import("./attendance-store.js");

const DATE = "2026-10-04";

function record(serviceKey: string, startsAt: string, titles: string[]) {
  return {
    serviceKey,
    serviceTypeId: "st1",
    serviceTypeName: "Weekend",
    planId: serviceKey,
    planTitle: serviceKey,
    seriesTitle: null,
    serviceDate: DATE,
    serviceTimeId: serviceKey,
    serviceTimeStartsAt: startsAt,
    startedAt: startsAt,
    endedAt: null,
    items: titles.map((title, i) => ({
      itemId: `${serviceKey}-${i}`,
      title,
      sequence: i + 1,
      plannedLengthSec: 60,
      startedAt: startsAt,
      endedAt: startsAt,
      actualDurationSec: 60,
    })),
  };
}

before(async () => {
  // The later service is written first, and the store lists newest first anyway.
  await serviceTimelineStore.upsert(record("late", "2026-10-04T16:00:00.000Z", ["L1", "L2"]));
  await serviceTimelineStore.upsert(record("early", "2026-10-04T14:00:00.000Z", ["E1", "E2"]));
  // A service with no timeline sorts by its own start too.
  await attendanceStore.upsert({
    ...record("noon", "2026-10-04T17:00:00.000Z", []),
    samples: [],
    attendanceBaseline: null,
    totalAttendance: 0,
    peakAttendance: 0,
    peakOccupancy: 0,
    minOccupancy: null,
    lastAttendance: 0,
    lastOccupancy: 0,
  } as never);
});

async function rowsOf(include: ("services" | "items")[], sheet: string) {
  const sheets = await readXlsxFile(await buildHistoryWorkbook({ include, from: DATE, to: DATE }));
  const [headerRow, ...rest] = sheets.find((s) => s.sheet === sheet)!.data;
  const headers = headerRow.map((h) => String(h ?? ""));
  return rest.map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? null])));
}

describe("two services on one day", () => {
  test("the PCO items sheet lists one service's items, then the next's, with a Service time column", async () => {
    const rows = await rowsOf(["items"], "PCO items");
    assert.deepEqual(
      rows.map((r) => r["Item"]),
      ["E1", "E2", "L1", "L2"],
    );
    const times = rows.map((r) => r["Service time"]);
    assert.ok(times[0] && times[2] && times[0] !== times[2], `Service time did not tell the services apart: ${times.join(", ")}`);
    assert.equal(times[0], times[1]);
  });

  test("the Services sheet lists them in the order they started", async () => {
    const rows = await rowsOf(["services"], "Services");
    assert.deepEqual(
      rows.map((r) => r["Plan"]),
      ["early", "late", "noon"],
    );
  });
});
