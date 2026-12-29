// A baptism session whose start cannot be read, and that no service names, has
// no date to give.
//
// Its date fell back to "now", so the row was dated whichever day the export was
// made: a session from months ago showed up in today's export and in no other.
// The Date cell is left blank instead, and a date-bounded export leaves the row
// out, since nothing says it falls inside the range.

import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";

import readXlsxFile from "read-excel-file/node";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-export-bapdate-", { home: true });

const { buildHistoryWorkbook } = await import("./history-export.js");
const { baptismStore } = await import("./baptism-store.js");

async function baptismRows(opts: { from?: string; to?: string }) {
  const sheets = await readXlsxFile(await buildHistoryWorkbook({ include: ["baptisms"], ...opts }));
  const [headerRow, ...rest] = sheets.find((s) => s.sheet === "Baptisms")!.data;
  const headers = headerRow.map((h) => String(h ?? ""));
  return rest.map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? null])));
}

before(async () => {
  // No startedAt at all, and two people: the sheet's sort compared the two
  // missing starts with localeCompare and threw, taking the whole export down.
  await baptismStore.addSession({
    id: "bap-missing-start",
    startedAt: undefined as unknown as string,
    finishedAt: "x",
    title: "No start",
    serviceTypeId: null,
    planId: null,
    serviceKey: null,
    people: [
      { testimonyMs: 1000, baptizeMs: 2000 },
      { testimonyMs: 1000, baptizeMs: 2000 },
    ],
  });
  await baptismStore.addSession({
    id: "bap-undated",
    startedAt: "not a time",
    finishedAt: "not a time either",
    title: "Undated",
    serviceTypeId: null,
    planId: null,
    serviceKey: null,
    people: [{ testimonyMs: 1000, baptizeMs: 2000 }],
  });
});

describe("a baptism session with an unreadable start and no linked service", () => {
  test("has a blank Date, not today's", async () => {
    const rows = await baptismRows({});
    const undated = rows.filter((r) => r["Session"] === "Undated");
    assert.equal(undated.length, 1);
    assert.equal(undated[0]["Date"], null);
  });

  test("a session with no start and two people does not crash the export", async () => {
    const rows = await baptismRows({});
    assert.equal(rows.filter((r) => r["Session"] === "No start").length, 2);
  });

  test("a ranged export says how many undated sessions it left out, on About and in the log", async (t) => {
    const said = recordConsole(t);
    const sheets = await readXlsxFile(await buildHistoryWorkbook({ include: ["baptisms"], from: "2000-01-01", to: "2999-12-31" }));
    const about = sheets.find((s) => s.sheet === "About")!;
    const left = about.data.find((r) => r[0] === "Undated baptisms left out");
    assert.equal(left?.[1], "2");
    const lines = said.text("warn");
    assert.ok(lines.some((l) => /^\[history-export\] 2 baptism session\(s\) with no readable start/.test(l)), lines.join("|"));
  });

  test("an unbounded export has no such row", async () => {
    const sheets = await readXlsxFile(await buildHistoryWorkbook({ include: ["baptisms"] }));
    assert.equal(sheets.find((s) => s.sheet === "About")!.data.some((r) => r[0] === "Undated baptisms left out"), false);
  });

  test("is left out of an export bounded to a date range, which nothing says it falls in", async () => {
    // A range wide enough to hold any date at all, today included.
    assert.deepEqual(await baptismRows({ from: "2000-01-01", to: "2999-12-31" }), []);
  });
});
