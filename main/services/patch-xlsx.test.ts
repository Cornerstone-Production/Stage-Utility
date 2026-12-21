// An imported .xlsx is bounded: its size, what it inflates to, and the rows, columns and cells
// it parses to. Each over-limit file is refused with the reason (a Refused, which the route answers
// as 400) before it can cost the server memory.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { zipSync } from "fflate";
import writeXlsxFile from "write-excel-file/node";

import { Refused } from "./refused.js";
import { XLSX_MAX_BYTES, XLSX_MAX_CELLS, XLSX_MAX_COLUMNS, XLSX_MAX_INFLATED_BYTES, XLSX_MAX_ROWS, parseXlsx } from "./patch-xlsx.js";

async function upload(rows: number, columns: number): Promise<string> {
  const data = Array.from({ length: rows }, (_, r) => Array.from({ length: columns }, (_, c) => ({ value: `r${r}c${c}` })));
  return (await writeXlsxFile(data).toBuffer()).toString("base64");
}

const refusedWith = (re: RegExp) => (err: unknown) => err instanceof Refused && re.test(err.message) && err.status === 400;

describe("parseXlsx limits", () => {
  it("reads a sheet at the row and column limits", async () => {
    const { headers, rows } = await parseXlsx(await upload(XLSX_MAX_ROWS / 50, XLSX_MAX_COLUMNS));
    assert.equal(headers.length, XLSX_MAX_COLUMNS);
    assert.equal(rows.length, XLSX_MAX_ROWS / 50 - 1);
  });

  it("refuses more rows than the limit, naming both", async () => {
    await assert.rejects(parseXlsx(await upload(XLSX_MAX_ROWS + 1, 2)), refusedWith(new RegExp(`${XLSX_MAX_ROWS + 1} rows.*at most ${XLSX_MAX_ROWS}`)));
  });

  it("refuses more columns than the limit", async () => {
    await assert.rejects(parseXlsx(await upload(2, XLSX_MAX_COLUMNS + 1)), refusedWith(new RegExp(`${XLSX_MAX_COLUMNS + 1} columns`)));
  });

  it("refuses more cells than the limit when rows and columns are each within theirs", async () => {
    const columns = XLSX_MAX_COLUMNS;
    const rows = Math.floor(XLSX_MAX_CELLS / columns) + 1;
    assert.ok(rows <= XLSX_MAX_ROWS && columns <= XLSX_MAX_COLUMNS);
    await assert.rejects(parseXlsx(await upload(rows, columns)), refusedWith(/cells/));
  });

  it("refuses an upload over the size limit without opening it", async () => {
    const big = Buffer.alloc(XLSX_MAX_BYTES + 1, 1).toString("base64");
    await assert.rejects(parseXlsx(big), refusedWith(/too large/));
  });

  it("refuses a small archive that declares an enormous inflated size, before inflating it", async () => {
    const bomb = zipSync({ "xl/worksheets/sheet1.xml": new Uint8Array(XLSX_MAX_INFLATED_BYTES + 1) });
    assert.ok(bomb.length < XLSX_MAX_BYTES, "the archive itself is under the upload limit");
    await assert.rejects(parseXlsx(Buffer.from(bomb).toString("base64")), refusedWith(/expands to more than/));
  });
});
