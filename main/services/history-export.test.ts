// The .xlsx export and the .xlsx importer, tested against each other.
//
// These two are the only spreadsheet code in the app and they share a library,
// so a round trip is the honest test: build a workbook from seeded history, read
// the bytes back, and check the values survived. A column silently shifting out
// of step with its heading is the failure worth catching, so the assertions read
// cells by looking their heading up rather than by index.

import assert from "node:assert/strict";
import { test, describe, before, afterEach } from "node:test";

import readXlsxFile from "read-excel-file/node";
import writeXlsxFile from "write-excel-file/node";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { setAppTimeZone } from "./app-timezone.js";
import type { BaptismSession } from "../types/stage.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-history-export-", { home: true });

const { buildHistoryWorkbook, historyFileName, HistoryExportRangeRefused } = await import("./history-export.js");
const { parseXlsx } = await import("./patch-xlsx.js");
const { attendanceStore } = await import("./attendance-store.js");
const { serviceTimelineStore } = await import("./service-timeline-store.js");
const { splHistoryStore } = await import("./spl-history-store.js");
const { baptismStore } = await import("./baptism-store.js");

const KEY = "st1:plan1:t1";

/** Read one sheet out of workbook bytes as { headers, rows-of-cells-by-heading }. */
async function sheetOf(buf: Buffer, name: string) {
  const sheets = await readXlsxFile(buf);
  const found = sheets.find((s) => s.sheet === name);
  assert.ok(found, `sheet ${name} missing — got ${sheets.map((s) => s.sheet).join(", ")}`);
  const [headerRow, ...rest] = found.data;
  const headers = headerRow.map((h) => String(h ?? ""));
  return {
    headers,
    rows: rest.map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? null]))),
  };
}

before(async () => {
  await attendanceStore.upsert({
    serviceKey: KEY,
    serviceTypeId: "st1",
    serviceTypeName: "Weekend",
    planId: "plan1",
    planTitle: "Sunday Plan",
    seriesTitle: "A Series",
    serviceDate: "2026-07-26",
    serviceTimeId: "t1",
    serviceTimeStartsAt: "2026-07-26T09:00:00.000Z",
    startedAt: "2026-07-26T08:45:00.000Z",
    endedAt: "2026-07-26T10:15:00.000Z",
    samples: [
      { t: "2026-07-26T08:50:00.000Z", attendance: 40, occupancy: 38, phase: "pre" },
      { t: "2026-07-26T09:30:00.000Z", attendance: 412, occupancy: 400 },
    ],
    attendanceBaseline: 0,
    totalAttendance: 512,
    peakAttendance: 412,
    peakOccupancy: 400,
    minOccupancy: 38,
    lastAttendance: 412,
    lastOccupancy: 400,
  });

  await serviceTimelineStore.upsert({
    serviceKey: KEY,
    serviceTypeId: "st1",
    serviceTypeName: "Weekend",
    planId: "plan1",
    planTitle: "Sunday Plan",
    seriesTitle: "A Series",
    serviceDate: "2026-07-26",
    serviceTimeId: "t1",
    serviceTimeStartsAt: "2026-07-26T09:00:00.000Z",
    startedAt: "2026-07-26T09:00:00.000Z",
    endedAt: "2026-07-26T10:15:00.000Z",
    items: [
      {
        itemId: "i1",
        title: "Countdown",
        sequence: 1,
        plannedLengthSec: 300,
        startedAt: "2026-07-26T09:00:00.000Z",
        endedAt: "2026-07-26T09:06:00.000Z",
        actualDurationSec: 360,
        preService: true,
      },
      {
        itemId: "i2",
        title: "Welcome",
        sequence: 2,
        plannedLengthSec: null,
        startedAt: "2026-07-26T09:06:00.000Z",
        endedAt: null,
        actualDurationSec: null,
      },
    ],
  });

  await splHistoryStore.upsert({
    serviceKey: KEY,
    serviceTypeId: "st1",
    serviceTypeName: "Weekend",
    planId: "plan1",
    planTitle: "Sunday Plan",
    seriesTitle: "A Series",
    serviceDate: "2026-07-26",
    serviceTimeId: "t1",
    serviceTimeStartsAt: "2026-07-26T09:00:00.000Z",
    meterId: "m1",
    metricKey: "LAeq",
    startedAt: "2026-07-26T09:00:00.000Z",
    endedAt: "2026-07-26T10:15:00.000Z",
    items: [
      {
        itemId: "i1",
        title: "Great Are You Lord",
        itemType: "song",
        sequence: 1,
        metrics: { LAeq: { max: 92.5, avg: 88.1, leq: 90.4, count: 120 }, LCeq: { max: 99, avg: 94, leq: 96.2, count: 120 } },
        maxSpl: 92.5,
        sampleCount: 120,
        startedAt: "2026-07-26T09:00:00.000Z",
        endedAt: "2026-07-26T09:06:00.000Z",
      },
      // Legacy shape: no per-metric stats, just the capture's own single metric.
      {
        itemId: "i2",
        title: "Welcome",
        itemType: "item",
        sequence: 2,
        metrics: {},
        maxSpl: 80,
        leqSpl: 78.5,
        sampleCount: 30,
        startedAt: "2026-07-26T09:06:00.000Z",
        endedAt: null,
      },
    ],
  });
});

describe("buildHistoryWorkbook", () => {
  test("writes a real .xlsx — a zip the reader can open", async () => {
    const buf = await buildHistoryWorkbook({ include: [] });
    assert.ok(Buffer.isBuffer(buf), "must return a Buffer for the HTTP response");
    assert.equal(buf.subarray(0, 2).toString(), "PK", "an .xlsx is a zip archive");
  });

  test("About is always present, so the file explains itself", async () => {
    const buf = await buildHistoryWorkbook({ include: [] });
    const sheets = await readXlsxFile(buf);
    assert.deepEqual(
      sheets.map((s) => s.sheet),
      ["About"],
    );
    const labels = sheets[0]!.data.map((r) => r[0]);
    assert.deepEqual(labels, ["Stage Utility", "Generated", "Date range", "Sheets", "Services in range"]);
  });

  test("only the requested sheets are written, in a stable order", async () => {
    const buf = await buildHistoryWorkbook({ include: ["spl", "services"] });
    const names = (await readXlsxFile(buf)).map((s) => s.sheet);
    // SPL ships in two shapes: wide to read, long to pivot from.
    assert.deepEqual(names, ["About", "Services", "SPL", "SPL data"]);
  });

  // Each sheet's full heading list is pinned. Values are asserted by heading, so
  // without this a dropped or reordered column would go unnoticed — every other
  // assertion would still find its own heading and pass.
  test("every sheet's columns are exactly as declared", async () => {
    const buf = await buildHistoryWorkbook({ include: ["services", "attendance", "items", "spl"] });
    assert.deepEqual((await sheetOf(buf, "Services")).headers, [
      "Date",
      "Scheduled",
      "Service type",
      "Plan",
      "Series",
      "Started",
      "Ended",
      "Duration (s)",
      "Items",
      "Peak attendance",
      "Peak in-room",
      "Lowest in-room",
      "Total attendance",
    ]);
    assert.deepEqual((await sheetOf(buf, "Attendance polls")).headers, [
      "Date",
      "Service type",
      "Timestamp",
      "Attendance",
      "In-room",
      "Phase",
    ]);
    assert.deepEqual((await sheetOf(buf, "PCO items")).headers, [
      "Date",
      "Service time",
      "Service type",
      "#",
      "Item",
      "Planned (s)",
      "Actual (s)",
      "Delta (s)",
      "Pre-service",
      "Started",
      "Ended",
    ]);
    // One column pair per metric, alphabetical — not one row per metric.
    assert.deepEqual((await sheetOf(buf, "SPL")).headers, [
      "Date",
      "Service time",
      "Service type",
      "#",
      "Item",
      "LAeq Max",
      "LAeq Leq",
      "LCeq Max",
      "LCeq Leq",
      "Samples",
    ]);
    // The long shape carries the same identifying columns, then one row per metric.
    assert.deepEqual((await sheetOf(buf, "SPL data")).headers, [
      "Date",
      "Service time",
      "Service type",
      "#",
      "Item",
      "Metric",
      "Max",
      "Leq",
      "Samples",
    ]);
  });

  test("a service row carries values under the right headings", async () => {
    const buf = await buildHistoryWorkbook({ include: ["services"] });
    const { rows } = await sheetOf(buf, "Services");
    assert.equal(rows.length, 1);
    const r = rows[0]!;
    assert.equal(r["Date"], "2026-07-26");
    assert.equal(r["Service type"], "Weekend");
    assert.equal(r["Plan"], "Sunday Plan");
    assert.equal(r["Series"], "A Series");
    assert.equal(r["Items"], 2);
    assert.equal(r["Peak attendance"], 412);
    assert.equal(r["Lowest in-room"], 38);
    assert.equal(r["Total attendance"], 512);
    // 09:00 → 10:15 is 75 minutes.
    assert.equal(r["Duration (s)"], 4500);
  });

  test("numbers stay numbers, so the sheet can be summed", async () => {
    const buf = await buildHistoryWorkbook({ include: ["services"] });
    const { rows } = await sheetOf(buf, "Services");
    assert.equal(typeof rows[0]!["Peak attendance"], "number");
    assert.equal(typeof rows[0]!["Duration (s)"], "number");
  });

  test("every attendance sample becomes a row, including the pre-service ramp", async () => {
    const buf = await buildHistoryWorkbook({ include: ["attendance"] });
    const { rows } = await sheetOf(buf, "Attendance polls");
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!["Phase"], "pre");
    // An omitted phase means in-service; it must be labeled, not left blank.
    assert.equal(rows[1]!["Phase"], "in-service");
    assert.equal(rows[1]!["Attendance"], 412);
  });

  test("a still-live item exports with blanks rather than a bogus duration", async () => {
    const buf = await buildHistoryWorkbook({ include: ["items"] });
    const { rows } = await sheetOf(buf, "PCO items");
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!["Delta (s)"], 60); // 360 actual − 300 planned
    assert.equal(rows[0]!["Pre-service"], "yes");
    const live = rows[1]!;
    assert.equal(live["Actual (s)"], null);
    assert.equal(live["Delta (s)"], null);
    assert.equal(live["Ended"], null);
    assert.equal(live["Pre-service"], null);
  });

  test("each item is one row, with every metric side by side", async () => {
    const buf = await buildHistoryWorkbook({ include: ["spl"] });
    const { rows } = await sheetOf(buf, "SPL");
    assert.equal(rows.length, 2, "two items, not one row per metric per item");
    const song = rows[0]!;
    assert.equal(song["LAeq Max"], 92.5);
    assert.equal(song["LAeq Leq"], 90.4);
    assert.equal(song["LCeq Max"], 99);
    assert.equal(song["LCeq Leq"], 96.2);
  });

  test("songs are prefixed so a filter can isolate them", async () => {
    const buf = await buildHistoryWorkbook({ include: ["spl"] });
    const { rows } = await sheetOf(buf, "SPL");
    assert.equal(rows[0]!["Item"], "SONG: Great Are You Lord");
    assert.equal(rows[1]!["Item"], "Welcome", "only songs get the prefix");
  });

  test("a legacy single-metric record still lands in a column", async () => {
    // Older records kept one metric in maxSpl/leqSpl under the capture's own key,
    // so the pivot must place them rather than exporting an empty row.
    const buf = await buildHistoryWorkbook({ include: ["spl"] });
    const { rows } = await sheetOf(buf, "SPL");
    assert.equal(rows[1]!["LAeq Max"], 80);
    assert.equal(rows[1]!["LAeq Leq"], 78.5);
  });

  test("the arithmetic mean is never exported — it understates by up to 15 dB", async () => {
    const buf = await buildHistoryWorkbook({ include: ["spl"] });
    const { headers, rows } = await sheetOf(buf, "SPL");
    assert.ok(!headers.some((h) => /avg/i.test(h)), `no Avg column, got ${headers.join(", ")}`);
    for (const r of rows) {
      assert.ok(!Object.values(r).includes(88.1), "the stored linear mean must not surface");
      assert.ok(!Object.values(r).includes(76.25), "nor the legacy one");
    }
  });

  test("the internal service key is not exported", async () => {
    const buf = await buildHistoryWorkbook({ include: ["services", "attendance", "items", "spl"] });
    for (const name of ["Services", "Attendance polls", "PCO items", "SPL"]) {
      const { headers } = await sheetOf(buf, name);
      assert.ok(!headers.includes("Service key"), `${name} still exports it`);
    }
  });

  test("rows come out chronologically, not in store order", async () => {
    // Seeded second so the store holds it AFTER the existing service, which is
    // exactly the case that used to surface out of order.
    await splHistoryStore.upsert({
      serviceKey: "earlier",
      serviceTypeId: "st1",
      serviceTypeName: "Weekend",
      planId: "plan0",
      planTitle: "Earlier",
      seriesTitle: null,
      serviceDate: "2026-07-19",
      serviceTimeId: "t0",
      serviceTimeStartsAt: "2026-07-19T09:00:00.000Z",
      meterId: "m1",
      metricKey: "LAeq",
      startedAt: "2026-07-19T09:00:00.000Z",
      endedAt: "2026-07-19T10:00:00.000Z",
      items: [
        {
          itemId: "e1",
          title: "Opener",
          itemType: "item",
          sequence: 1,
          metrics: { LAeq: { max: 90, avg: 80, leq: 85, count: 10 } },
          maxSpl: 90,
          leqSpl: 85,
          sampleCount: 10,
          startedAt: "2026-07-19T09:00:00.000Z",
          endedAt: null,
        },
      ],
    });
    try {
      const { rows } = await sheetOf(await buildHistoryWorkbook({ include: ["spl"] }), "SPL");
      assert.deepEqual(
        rows.map((r) => r["Date"]),
        ["2026-07-19", "2026-07-26", "2026-07-26"],
        "the earlier service must lead",
      );
    } finally {
      await splHistoryStore.delete("earlier");
    }
  });

  test("the date range filters rows out", async () => {
    const buf = await buildHistoryWorkbook({ from: "2026-01-01", to: "2026-01-31", include: ["services"] });
    const { rows } = await sheetOf(buf, "Services");
    assert.equal(rows.length, 0);
  });
});

describe("buildHistoryWorkbook: the Baptisms sheet is a real Excel table", () => {
  // Regression: `specs` (the per-sheet header/row-count list `tableFeature`
  // promotes into a ListObject) used to be computed BEFORE the Baptisms sheet
  // was pushed, so it was always one entry short whenever Baptisms was
  // included and that sheet silently never became a table — no filter arrows,
  // no PivotTable-ready range, despite the docs promising every sheet gets one.
  afterEach(async () => {
    for (const s of await baptismStore.listSessions()) await baptismStore.deleteSession(s.id);
  });

  test("the sheet becomes a real Excel table, same as every other sheet", async () => {
    await baptismStore.addSession({
      id: "bap-table",
      startedAt: "2026-08-02T09:00:00.000Z",
      finishedAt: "2026-08-02T09:30:00.000Z",
      title: null,
      serviceTypeId: null,
      planId: null,
      serviceKey: null,
      people: [{ testimonyMs: 1000, baptizeMs: 2000 }],
    });
    const buf = await buildHistoryWorkbook({ include: ["baptisms"] });
    const files = unzipSync(new Uint8Array(buf));
    const tables = Object.keys(files).filter((n) => n.startsWith("xl/tables/"));
    assert.equal(tables.length, 1, `expected one table part (About is not tabular), got: ${tables.join(", ") || "(none)"}`);
  });
});

describe("buildHistoryWorkbook: a carriage return in a cell", () => {
  // write-excel-file writes a CR raw, and an XML reader turns a raw CR LF into LF, so "a\r\nb" came
  // back "a\nb" from Excel and from this app's own reader. keepCarriageReturns writes it as _x000D_.
  test("a session title with a CR LF reads back with its CR", async () => {
    for (const s of await baptismStore.listSessions()) await baptismStore.deleteSession(s.id);
    await baptismStore.addSession({
      id: "bap-cr",
      startedAt: "2026-08-02T09:00:00.000Z",
      finishedAt: "2026-08-02T09:30:00.000Z",
      title: "a\r\nb",
      serviceTypeId: null,
      planId: null,
      serviceKey: null,
      people: [{ testimonyMs: 1000, baptizeMs: 2000 }],
    });
    const buf = await buildHistoryWorkbook({ include: ["baptisms"] });
    // read-excel-file keeps a raw CR LF, so it cannot see the bug; parseXlsx reads as Excel does.
    // It reads the first sheet, so the About sheet is taken out of the workbook index first.
    const parts = unzipSync(new Uint8Array(buf));
    const index = strFromU8(parts["xl/workbook.xml"]!).replace(/<sheet [^>]*name="About"[^>]*\/>/, "");
    parts["xl/workbook.xml"] = strToU8(index);
    const { headers, rows } = await parseXlsx(Buffer.from(zipSync(parts)).toString("base64"));
    const col = headers.indexOf("Session");
    assert.ok(col >= 0, headers.join(", "));
    assert.equal(rows[0]![col], "a\r\nb");
  });
});

describe("buildHistoryWorkbook: Baptisms sheet", () => {
  const HOST = "stage-utility.local:8788";

  /** A finished session, with every field the export reads defaulted so a test
   *  only has to name what it is actually about. */
  async function seedSession(session: Partial<BaptismSession> & { id: string }): Promise<void> {
    await baptismStore.addSession({
      title: null,
      serviceTypeId: null,
      planId: null,
      serviceKey: null,
      people: [],
      startedAt: "2026-08-02T09:00:00.000Z",
      finishedAt: "2026-08-02T09:30:00.000Z",
      ...session,
    });
  }

  // The store persists to this file's shared TMP data dir, so a fixture left
  // over from one test would otherwise leak into the next one's row count.
  afterEach(async () => {
    for (const s of await baptismStore.listSessions()) await baptismStore.deleteSession(s.id);
  });

  test("the columns are exactly as declared, in order", async () => {
    await seedSession({ id: "bap-cols", people: [{ testimonyMs: 1000, baptizeMs: 2000 }] });
    const buf = await buildHistoryWorkbook({ include: ["baptisms"] });
    assert.deepEqual((await sheetOf(buf, "Baptisms")).headers, [
      "Date",
      "Service time",
      "Service type",
      "Session",
      "#",
      "Baptized",
      "Testimony (s)",
      "Baptism (s)",
      "Total (s)",
      "Segment (s)",
      "History",
    ]);
  });

  test("a person is Baptized only once baptizeMs is greater than zero", async () => {
    // A grouped session times every testimony first, then every baptism — a
    // person whose testimony closed before anyone was baptized has baptizeMs 0
    // and must not read as baptized just for being in the session.
    await seedSession({
      id: "bap-grouped",
      people: [
        { testimonyMs: 4000, baptizeMs: 0 },
        { testimonyMs: 3000, baptizeMs: 5000 },
      ],
    });
    const buf = await buildHistoryWorkbook({ include: ["baptisms"] });
    const { rows } = await sheetOf(buf, "Baptisms");
    assert.equal(rows[0]!["Baptized"], "No");
    assert.equal(rows[1]!["Baptized"], "Yes");
  });

  test("Segment is the session's wall-clock length in whole seconds", async () => {
    await seedSession({
      id: "bap-segment",
      startedAt: "2026-08-02T09:00:00.000Z",
      finishedAt: "2026-08-02T09:12:30.000Z",
      people: [{ testimonyMs: 1000, baptizeMs: 1000 }],
    });
    const buf = await buildHistoryWorkbook({ include: ["baptisms"] });
    const { rows } = await sheetOf(buf, "Baptisms");
    assert.equal(rows[0]!["Segment (s)"], 750);
  });

  test("Segment is blank for a session missing a finished time", async () => {
    await seedSession({
      id: "bap-unfinished",
      finishedAt: "",
      people: [{ testimonyMs: 1000, baptizeMs: 1000 }],
    });
    const buf = await buildHistoryWorkbook({ include: ["baptisms"] });
    const { rows } = await sheetOf(buf, "Baptisms");
    assert.equal(rows[0]!["Segment (s)"], null);
  });

  test("History links to the read-only page with the host and an encoded key", async () => {
    await seedSession({
      id: "bap-linked",
      serviceKey: "st1:plan1:t1",
      people: [{ testimonyMs: 1000, baptizeMs: 1000 }],
    });
    const buf = await buildHistoryWorkbook({ include: ["baptisms"], host: HOST });
    const { rows } = await sheetOf(buf, "Baptisms");
    assert.equal(rows[0]!["History"], `http://${HOST}/history?service=st1%3Aplan1%3At1`);
  });

  test("History is blank when the session has no serviceKey", async () => {
    await seedSession({
      id: "bap-unlinked",
      serviceKey: null,
      people: [{ testimonyMs: 1000, baptizeMs: 1000 }],
    });
    const buf = await buildHistoryWorkbook({ include: ["baptisms"], host: HOST });
    const { rows } = await sheetOf(buf, "Baptisms");
    assert.equal(rows[0]!["History"], null);
  });

  test("History is blank when the Host header is not a plain host", async () => {
    await seedSession({
      id: "bap-badhost",
      serviceKey: "st1:plan1:t1",
      people: [{ testimonyMs: 1000, baptizeMs: 1000 }],
    });
    // The last two are shapes a Host header can hold and no name can: a label
    // longer than DNS allows (63), and a header longer than any name (255). The
    // installer stamp refused both; this link used to write them in.
    const longLabel = `${"a".repeat(64)}.example.org`;
    const longHost = Array.from({ length: 5 }, () => "b".repeat(60)).join(".");
    for (const host of ["evil.example/path", "a b", "host:port", "\"quoted\"", longLabel, longHost]) {
      const buf = await buildHistoryWorkbook({ include: ["baptisms"], host });
      const { rows } = await sheetOf(buf, "Baptisms");
      assert.equal(rows[0]!["History"], null, `a Host of ${JSON.stringify(host)} reached the link`);
    }
    for (const host of ["192.168.1.52", "stage.local:8788", "[::1]:8788"]) {
      const buf = await buildHistoryWorkbook({ include: ["baptisms"], host });
      const { rows } = await sheetOf(buf, "Baptisms");
      assert.equal(rows[0]!["History"], `http://${host}/history?service=st1%3Aplan1%3At1`);
    }
  });

  test("History is blank when the export was built with no host", async () => {
    await seedSession({
      id: "bap-nohost",
      serviceKey: "st1:plan1:t1",
      people: [{ testimonyMs: 1000, baptizeMs: 1000 }],
    });
    const buf = await buildHistoryWorkbook({ include: ["baptisms"] });
    const { rows } = await sheetOf(buf, "Baptisms");
    assert.equal(rows[0]!["History"], null);
  });

  test("Date and the date filter follow the linked service's own zoned date, not a UTC slice of startedAt", async () => {
    // KEY's own timeline record (seeded above) is dated 2026-07-26. A session
    // stamped in the small hours UTC on the 27th is still the SAME session,
    // recorded during that service — a UTC slice of startedAt would file it a
    // day later and drop it from a "2026-07-26" export.
    await seedSession({
      id: "bap-zoned",
      serviceKey: KEY,
      startedAt: "2026-07-27T00:15:00.000Z",
      finishedAt: "2026-07-27T00:30:00.000Z",
      people: [{ testimonyMs: 1000, baptizeMs: 1000 }],
    });
    const buf = await buildHistoryWorkbook({ include: ["baptisms"], from: "2026-07-26", to: "2026-07-26" });
    const { rows } = await sheetOf(buf, "Baptisms");
    assert.equal(rows.length, 1, "a UTC-dated slice dropped the session from its own service's export range");
    assert.equal(rows[0]!["Date"], "2026-07-26");
  });

  test("Date falls back to the session's OWN zoned date when it names no service", async () => {
    // A session after 19:00 Chicago is still tonight locally but already
    // tomorrow in UTC — the case a bare slice(0, 10) always got wrong.
    setAppTimeZone("America/Chicago");
    try {
      await seedSession({
        id: "bap-unlinked-zoned",
        serviceKey: null,
        startedAt: "2026-07-27T00:30:00.000Z", // 7:30 PM CDT on the 26th
        finishedAt: "2026-07-27T00:45:00.000Z",
        people: [{ testimonyMs: 1000, baptizeMs: 1000 }],
      });
      const buf = await buildHistoryWorkbook({ include: ["baptisms"], from: "2026-07-26", to: "2026-07-26" });
      const { rows } = await sheetOf(buf, "Baptisms");
      assert.equal(rows.length, 1, "the session was filed under the UTC date and dropped from the local one");
      assert.equal(rows[0]!["Date"], "2026-07-26");
    } finally {
      setAppTimeZone(null);
    }
  });
});

describe("parseXlsx", () => {
  /** Build a one-sheet .xlsx and hand it over the way an upload arrives. */
  async function upload(data: (string | number | null)[][]): Promise<string> {
    // write-excel-file 4.1.7 overflows the stack on a sheet with no columns, so a
    // row with no cells is written as one empty cell: the workbook it makes reads
    // back as nothing either way.
    const rows = data.map((r) => (r.length === 0 ? [null] : r.map((v) => (v == null ? null : { value: v }))));
    const buf = await writeXlsxFile(rows).toBuffer();
    return buf.toString("base64");
  }

  test("the first row becomes headers and the rest become rows", async () => {
    const { headers, rows } = await parseXlsx(
      await upload([
        ["Channel", "Name", "Device"],
        [1, "Kick", "SM91"],
        [2, "Snare", "SM57"],
      ]),
    );
    assert.deepEqual(headers, ["Channel", "Name", "Device"]);
    assert.deepEqual(rows, [
      ["1", "Kick", "SM91"],
      ["2", "Snare", "SM57"],
    ]);
  });

  // No test for heading whitespace: the writer normalises it away, so a fixture
  // built here can never carry padding into the reader. `parseXlsx` still trims,
  // for files Excel itself produced.

  test("blank rows are dropped rather than imported as empty patch rows", async () => {
    const { rows } = await parseXlsx(
      await upload([
        ["Channel", "Name"],
        [1, "Kick"],
        [null, null],
        [2, "Snare"],
      ]),
    );
    assert.deepEqual(rows, [
      ["1", "Kick"],
      ["2", "Snare"],
    ]);
  });

  test("an empty workbook yields nothing rather than throwing", async () => {
    const { headers, rows } = await parseXlsx(await upload([[]]));
    assert.deepEqual(headers, []);
    assert.deepEqual(rows, []);
  });

  test("the export can be read back by the importer", async () => {
    // The two halves share a library; this is the seam between them.
    const buf = await buildHistoryWorkbook({ include: ["services"] });
    const { headers } = await parseXlsx(buf.toString("base64"));
    assert.equal(headers[0], "Stage Utility", "reads the first sheet, which is About");
  });
});

describe("historyFileName", () => {
  test("a range names both ends, so two exports are never confused", () => {
    assert.equal(historyFileName("2026-01-05", "2026-07-26"), "stage-utility-history-2026-01-05_to_2026-07-26.xlsx");
  });

  test("a single day is not written twice", () => {
    assert.equal(historyFileName("2026-07-26", "2026-07-26"), "stage-utility-history-2026-07-26.xlsx");
  });

  test("an open-ended range says which end is open", () => {
    assert.equal(historyFileName("2026-01-05", null), "stage-utility-history-from-2026-01-05.xlsx");
    assert.equal(historyFileName(null, "2026-07-26"), "stage-utility-history-through-2026-07-26.xlsx");
  });

  test("everything is named as everything, not as today", () => {
    assert.equal(historyFileName(null, null), "stage-utility-history-all-dates.xlsx");
  });

  // The name goes into a quoted Content-Disposition value in remote-server.ts,
  // so a bound that is not a date must never become part of it.
  for (const [from, to] of [['a"b', null], [null, "a\r\nb"], ["2026-02-31", null], ["", "11/27/2026"]] as const) {
    test(`refuses ${JSON.stringify([from, to])} as a 400 rather than naming a file with it`, () => {
      assert.throws(() => historyFileName(from, to), (err: unknown) => err instanceof HistoryExportRangeRefused && err.status === 400);
    });
  }
});

describe("buildHistoryWorkbook refuses a bound that is not a date", () => {
  test("before any history store is read", async (t) => {
    const read = t.mock.method(attendanceStore, "listStrict");
    await assert.rejects(buildHistoryWorkbook({ from: 'a"b', include: ["services"] }), HistoryExportRangeRefused);
    await assert.rejects(buildHistoryWorkbook({ to: "a\r\nb", include: ["services"] }), HistoryExportRangeRefused);
    assert.equal(read.mock.callCount(), 0, "a refused range still read the attendance store");
  });
});


describe("the long SPL shape", () => {
  test("one row per item per metric, so Metric is a field a pivot can drag", async () => {
    const buf = await buildHistoryWorkbook({ include: ["spl"] });
    const { rows } = await sheetOf(buf, "SPL data");
    // Two items: the song reports LAeq + LCeq, the legacy item only its own metric.
    assert.equal(rows.length, 3);
    assert.deepEqual(
      rows.map((r) => `${r["Item"]}/${r["Metric"]}`),
      ["SONG: Great Are You Lord/LAeq", "SONG: Great Are You Lord/LCeq", "Welcome/LAeq"],
    );
  });

  test("combinations with no reading are dropped — a blank row is noise in a pivot", async () => {
    const buf = await buildHistoryWorkbook({ include: ["spl"] });
    const { rows } = await sheetOf(buf, "SPL data");
    for (const r of rows) {
      assert.ok(r["Max"] != null || r["Leq"] != null, `${r["Item"]}/${r["Metric"]} has neither`);
    }
  });

  test("both shapes agree on the numbers", async () => {
    const buf = await buildHistoryWorkbook({ include: ["spl"] });
    const wide = (await sheetOf(buf, "SPL")).rows;
    const long = (await sheetOf(buf, "SPL data")).rows;
    const song = long.find((r) => r["Item"] === "SONG: Great Are You Lord" && r["Metric"] === "LAeq")!;
    assert.equal(song["Max"], wide[0]!["LAeq Max"]);
    assert.equal(song["Leq"], wide[0]!["LAeq Leq"]);
  });
});

describe("service time", () => {
  test("two services on one date are told apart", async () => {
    // Without this column the 9am and the 11am export as identical rows.
    const buf = await buildHistoryWorkbook({ include: ["spl"] });
    const { headers } = await sheetOf(buf, "SPL");
    assert.ok(headers.includes("Service time"));
  });

  test("is written in the app's zone, not the server's locale", async () => {
    // A UTC server exported a 4:00am-Chicago seed as "9:00 AM" — the column that
    // exists to tell a 9am from an 11am was naming neither. It must read the same
    // wherever the host clock happens to be set.
    setAppTimeZone("America/Chicago");
    try {
      const buf = await buildHistoryWorkbook({ include: ["spl"] });
      const { rows } = await sheetOf(buf, "SPL");
      // 09:00Z is 04:00 in Chicago (CDT, -0500).
      assert.equal(String(rows[0]!["Service time"]), "4:00 AM");
    } finally {
      setAppTimeZone(null);
    }
  });
});

// The workbook is the operator's REPORT of what happened, so it must agree with
// the History panel — which means it reads the effective times, not the raw ones.
// (The archive bundle deliberately does the opposite: it round-trips back into
// the store, so it exports raw records plus their overlays.)
describe("buildHistoryWorkbook: an item time correction", () => {
  test("the PCO items row reads the EFFECTIVE duration and end", async () => {
    const before = await serviceTimelineStore.get(KEY);
    assert.ok(before, "precondition: the seeded timeline is there");
    try {
      await serviceTimelineStore.upsert({
        ...before,
        itemTimeEdits: [
          { itemId: "i1", sequence: 1, endedAt: "2026-07-26T09:02:00.000Z", editedAt: "2026-07-26T12:00:00.000Z" },
        ],
      });

      const buf = await buildHistoryWorkbook({ include: ["items"] });
      const { rows } = await sheetOf(buf, "PCO items");
      const row = rows.find((r) => r.Item === "Countdown");
      assert.ok(row, `the Countdown row is missing: ${JSON.stringify(rows)}`);
      assert.equal(Number(row!["Actual (s)"]), 120, "the workbook exported the RECORDED 360s, not the corrected 120s");
      assert.equal(Number(row!["Delta (s)"]), -180, "and its delta followed the recorded value with it");
      assert.equal(
        String(row!.Ended).includes("09:02"),
        true,
        `Ended still reads the recorded stamp: ${String(row!.Ended)}`,
      );
    } finally {
      await serviceTimelineStore.upsert(before!);
    }
  });
});
