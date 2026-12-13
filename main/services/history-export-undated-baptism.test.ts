// A baptism session whose start cannot be read, and that no service names, has
// no date to give.
//
// Its date fell back to "now", so the row was dated whichever day the export was
// made: a session from months ago showed up in today's export and in no other.
// The Date cell is left blank instead, and a date-bounded export leaves the row
// out, since nothing says it falls inside the range.

import assert from "node:assert/strict";
import { before, describe, test } from "node:test";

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
    assert.equal(rows.length, 1);
    assert.equal(rows[0]["Session"], "Undated");
    assert.equal(rows[0]["Date"], null);
  });

  test("is left out of an export bounded to a date range, which nothing says it falls in", async () => {
    // A range wide enough to hold any date at all, today included.
    assert.deepEqual(await baptismRows({ from: "2000-01-01", to: "2999-12-31" }), []);
  });
});
