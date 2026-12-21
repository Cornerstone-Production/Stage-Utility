// An imported .xlsx is bounded before read-excel-file sees it: its size, what its parts actually
// inflate to (not what its headers say), and how far its sheet reaches. Each over-limit file is
// refused with the limit it hit and what to do (a Refused, which the route answers as 400).
//
// The three uploads that once cost gigabytes (xlsx-crafted.ts) run through the route in a child
// process under a 512 MB heap cap and a timeout, so a regression fails here rather than taking the
// test runner or the machine down. Each is red with the importer before this check: the lying
// header and the unlisted entry each grew the peak resident size by about 600 MB, and the far cell
// ran the child out of heap.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { unzipSync, zipSync } from "fflate";
import writeXlsxFile from "write-excel-file/node";

import { editSheet, workbook } from "./fixtures/xlsx-crafted.js";
import { toXlsx } from "./patch-export-xlsx.js";
import { exportRows } from "./patch-export.js";
import { Refused } from "./refused.js";
import { XLSX_MAX_BYTES, XLSX_MAX_CELLS, XLSX_MAX_COLUMNS, XLSX_MAX_ELEMENTS, XLSX_MAX_ROWS, XLSX_UNZIP_LIMITS, parseXlsx } from "./patch-xlsx.js";
import type { PatchSheet } from "../types/patch.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TSX = path.resolve(HERE, "..", "..", "node_modules", "tsx", "dist", "loader.mjs");

const b64 = (buf: Uint8Array) => Buffer.from(buf).toString("base64");
const refusedWith = (re: RegExp) => (err: unknown) => err instanceof Refused && re.test(err.message) && err.status === 400;
/** The first sheet with `tail` added before </sheetData>. */
const withTail = async (tail: string, rows = 3, columns = 3) => b64(editSheet(await workbook(rows, columns), (x) => x.replace("</sheetData>", `${tail}</sheetData>`)));

describe("parseXlsx reads a real patch sheet", () => {
  it("reads the app's own patch export back", async () => {
    const sheet = {
      id: "s1",
      name: "FOH",
      devices: [{ id: "r1", name: "Stage rack", kind: "rack", inputs: 32, outputs: 16 }],
      endpoints: Array.from({ length: 48 }, (_, i) => ({ rackId: "r1", dir: i < 32 ? "in" : "out", index: (i % 32) + 1, consoleChannel: String(i + 1), label: `Channel ${i + 1}`, mic: "SM58", owner: "FOH" })),
      variants: [],
      assignments: { byServiceType: {}, byPlan: {} },
    } as unknown as PatchSheet;
    const rows = exportRows(sheet);
    const { headers, rows: read } = await parseXlsx(b64(await toXlsx(rows)));
    assert.deepEqual(headers, ["Rack ch", "Console", "Dir", "Source / Name", "Mic / Feed", "48V", "Rack", "Path", "Owner", "Notes"]);
    assert.equal(read.length, 48);
    assert.ok(read.some((r) => r.includes("Channel 48")));
  });

  it("reads a sheet at the column limit", async () => {
    const { headers, rows } = await parseXlsx(b64(await workbook(100, XLSX_MAX_COLUMNS)));
    assert.equal(headers.length, XLSX_MAX_COLUMNS);
    assert.equal(rows.length, 99);
  });

  it("reads a workbook whose parts are stored, not deflated", async () => {
    const stored = zipSync(unzipSync(await workbook(3, 3)), { level: 0 });
    assert.deepEqual((await parseXlsx(b64(stored))).headers, ["Head 1", "Head 2", "Head 3"]);
  });

  it("reads a sheet with an empty formatted cell far past its data: the reader builds nothing for it", async () => {
    const { rows } = await parseXlsx(await withTail(`<row r="200000"><c r="XFD200000" s="0"/></row>`));
    assert.equal(rows.length, 2);
  });

  it("reads a sheet with far rows that hold no cells", async () => {
    const { rows } = await parseXlsx(await withTail(`<row r="900000" ht="20" customHeight="1"/>`));
    assert.equal(rows.length, 2);
  });
});

// Every reach below is only just past a limit, so a regression here builds a sheet of a few
// hundred thousand cells rather than billions. The far cell of the report runs in the child below.
describe("parseXlsx refuses past its limits, saying which and what to do", () => {
  it("refuses an upload over the size limit without opening it", async () => {
    await assert.rejects(parseXlsx(Buffer.alloc(XLSX_MAX_BYTES + 1, 1).toString("base64")), refusedWith(/over the 5 MB the import reads\. Save the patch sheet/));
  });

  it("refuses a small archive that declares an enormous inflated size, before inflating it", async () => {
    const bomb = zipSync({ "xl/worksheets/sheet1.xml": new Uint8Array(XLSX_UNZIP_LIMITS.total + 1) });
    assert.ok(bomb.length < XLSX_MAX_BYTES, "the archive itself is under the upload limit");
    await assert.rejects(parseXlsx(b64(bomb)), refusedWith(/unpacks to more than 32 MB.*Save the patch sheet/));
  });

  it("refuses more rows than the limit", async () => {
    await assert.rejects(parseXlsx(await withTail(`<row r="${XLSX_MAX_ROWS + 1}"><c r="A${XLSX_MAX_ROWS + 1}"><v>1</v></c></row>`)), refusedWith(new RegExp(`row ${XLSX_MAX_ROWS + 1}`)));
  });

  it("refuses more columns than the limit, counting cells with no r as the next column", async () => {
    await assert.rejects(parseXlsx(await withTail(`<row r="4">${"<c><v>1</v></c>".repeat(XLSX_MAX_COLUMNS + 1)}</row>`)), refusedWith(/column CW, row 4/));
  });

  it("refuses more cells than the limit when rows and columns are each within theirs", async () => {
    const rows = Math.floor(XLSX_MAX_CELLS / XLSX_MAX_COLUMNS) + 1;
    assert.ok(rows <= XLSX_MAX_ROWS);
    await assert.rejects(parseXlsx(await withTail(`<row r="${rows}"><c r="CV${rows}"><v>1</v></c></row>`)), refusedWith(new RegExp(`column CV, row ${rows}`)));
  });

  it("refuses a far cell in a sheet other than the first", async () => {
    const book = await writeXlsxFile([
      { data: [[{ value: "a" }]], sheet: "One" },
      { data: [[{ value: "b" }]], sheet: "Two" },
    ]).toBuffer();
    const far = editSheet(book, (x) => x.replace("</sheetData>", `<row r="5"><c r="CW5"><v>1</v></c></row></sheetData>`), "xl/worksheets/sheet2.xml");
    await assert.rejects(parseXlsx(b64(far)), refusedWith(/column CW, row 5/));
  });

  it("reads a single-quoted r and a namespace prefix as the reader does", async () => {
    await assert.rejects(parseXlsx(await withTail(`<row r='4'><c r='CW4'><v>1</v></c></row>`)), refusedWith(/column CW, row 4/));
    await assert.rejects(parseXlsx(await withTail(`<x:row r="4"><x:c r="CW4"><x:v>1</x:v></x:c></x:row>`)), refusedWith(/column CW, row 4/));
  });

  it("does not let a quoted > hide the r after it", async () => {
    await assert.rejects(parseXlsx(await withTail(`<row r="4"><c x=">" r="CW4"><v>1</v></c></row>`)), refusedWith(/column CW, row 4/));
  });

  it("refuses an r it cannot read strictly, rather than guess", async () => {
    await assert.rejects(parseXlsx(await withTail(`<row r="4"><c r="&#88;FD4"><v>1</v></c></row>`)), refusedWith(/cannot read/));
  });

  it("refuses a sheet of more empty rows than the element limit", async () => {
    await assert.rejects(parseXlsx(await withTail("<row/>".repeat(XLSX_MAX_ELEMENTS + 1))), refusedWith(/more than 200,000 rows and cells, counting empty formatted ones/));
  });

  it("refuses one long shared string named by many cells, before the reply repeats it", async () => {
    const book = editSheet(await workbook(3, 3), (x) => x.replace("</sheetData>", `<row r="4">${Array.from({ length: 10 }, (_, i) => `<c r="${String.fromCharCode(65 + i)}4" t="s"><v>0</v></c>`).join("")}</row></sheetData>`));
    const huge = editSheet(book, (x) => x.replace(/<si><t>Head 1<\/t><\/si>/, `<si><t>${"x".repeat(1024 * 1024)}</t></si>`), "xl/sharedStrings.xml");
    await assert.rejects(parseXlsx(b64(huge)), refusedWith(/more than 4 MB of text/));
  });
});

describe("POST /api/patch/parse-xlsx with an upload crafted to cost memory", () => {
  for (const kind of ["lying-header", "unlisted-entry", "far-cell"]) {
    it(`${kind}: answers 400 at once, the process stays up and its memory barely moves`, () => {
      const run = spawnSync(process.execPath, ["--max-old-space-size=512", "--import", TSX, path.join(HERE, "fixtures", "xlsx-probe.ts"), kind], {
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, NODE_OPTIONS: "" },
      });
      assert.equal(run.status, 0, `the probe died: ${run.signal ?? ""} ${run.stderr.slice(-600)}`);
      const out = JSON.parse(run.stdout.trim().split("\n").pop()!) as { status: number; body: string; lines: string[]; grewMiB: number; ms: number };
      assert.equal(out.status, 400, out.body);
      assert.ok(out.grewMiB < 64, `peak resident size grew ${out.grewMiB} MiB`);
      assert.equal(out.lines.filter((l) => l.startsWith("[patch] .xlsx import ")).length, 1, JSON.stringify(out.lines));
      if (kind === "far-cell") {
        assert.match(out.body, /the sheet reaches column XFD, row 200000\. If that is a stray cell past your data, delete the empty rows and columns past your data and save it again/);
      }
    });
  }
});
