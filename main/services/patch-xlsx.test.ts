// An imported .xlsx is read without building anything it merely names: its size, what its parts
// actually inflate to (not what its headers say), how far its sheet reaches, and every count that
// holds memory while it streams. Each over-limit file is refused with the limit it hit and what to
// do (a Refused, which the route answers as 400). What it reads from a real sheet is what
// read-excel-file, which it replaced, read from the same file.
//
// The uploads crafted to cost memory or time run through the route in a child process under a
// 512 MB heap cap, each built here and handed over as a file, and each must answer within
// PROBE_MS with the peak resident size grown by less than PROBE_MIB. Against the importer before
// this reader (faa84661b), the far cell hidden by a comment, a processing instruction or a decoy r
// ran out of heap, 3 KB of open tags blocked for 18.8 s, a far empty row grew 570 MiB and the
// floods up to 377 MiB; the far cell in plain sight, the lying header and the unlisted entry were
// already refused there.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { unzipSync, zipSync } from "fflate";
import { readSheet } from "read-excel-file/node";
import writeXlsxFile from "write-excel-file/node";

import { editSheet, farCell, lyingLocalHeader, unlistedEntry, withTail, workbook } from "./fixtures/xlsx-crafted.js";
import { toXlsx } from "./patch-export-xlsx.js";
import { exportRows } from "./patch-export.js";
import { Refused } from "./refused.js";
import {
  XLSX_MAX_ATTRIBUTES,
  XLSX_MAX_BYTES,
  XLSX_MAX_CELLS,
  XLSX_MAX_COLUMNS,
  XLSX_MAX_DEPTH,
  XLSX_MAX_ROWS,
  XLSX_MAX_SHARED_STRINGS,
  XLSX_MAX_STYLES,
  XLSX_UNZIP_LIMITS,
  parseXlsx,
} from "./patch-xlsx.js";
import type { PatchSheet } from "../types/patch.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TSX = path.resolve(HERE, "..", "..", "node_modules", "tsx", "dist", "loader.mjs");

const b64 = (buf: Uint8Array) => Buffer.from(buf).toString("base64");
const refusedWith = (re: RegExp) => (err: unknown) => err instanceof Refused && re.test(err.message) && err.status === 400;

/** What the importer answered with read-excel-file: its first sheet, each cell as text, blank rows dropped, the first row the headers. */
async function readExcelFile(book: Buffer): Promise<{ headers: string[]; rows: string[][] }> {
  const text = (v: unknown) => (v == null ? "" : v instanceof Date ? v.toISOString().slice(0, 10) : String(v));
  const all = (await readSheet(book)).map((row) => row.map(text)).filter((vals) => vals.some((x) => x.trim() !== ""));
  return { headers: (all.shift() ?? []).map((h) => h.trim()), rows: all };
}

/** Both readers agree on `book`, and it is not empty. */
async function readsAsBefore(book: Buffer) {
  const read = await parseXlsx(b64(book));
  assert.deepEqual(read, await readExcelFile(book));
  assert.ok(read.headers.length > 0);
  return read;
}

const patchSheet = {
  id: "s1",
  name: "FOH",
  devices: [{ id: "r1", name: "Stage rack", kind: "rack", inputs: 32, outputs: 16 }],
  endpoints: Array.from({ length: 48 }, (_, i) => ({ rackId: "r1", dir: i < 32 ? "in" : "out", index: (i % 32) + 1, consoleChannel: String(i + 1), label: `Channel ${i + 1}`, mic: "SM58", owner: "FOH" })),
  variants: [],
  assignments: { byServiceType: {}, byPlan: {} },
} as unknown as PatchSheet;

describe("parseXlsx reads a real sheet as read-excel-file did", () => {
  it("reads the app's own patch export back", async () => {
    const { headers, rows } = await readsAsBefore(await toXlsx(exportRows(patchSheet)));
    assert.deepEqual(headers, ["Rack ch", "Console", "Dir", "Source / Name", "Mic / Feed", "48V", "Rack", "Path", "Owner", "Notes"]);
    assert.equal(rows.length, 48);
    assert.ok(rows.some((r) => r.includes("Channel 48")));
  });

  it("reads the app's own export back with its line ends exactly, carriage returns included", async () => {
    const labels = ["crlf\r\nx", "lone\rcr", "lf\nonly", "both\r\n\r\nends", "_x000D_ typed", "cr\r_x000D_"];
    const sheet = { ...patchSheet, endpoints: patchSheet.endpoints.map((e, i) => ({ ...e, label: labels[i] ?? e.label })) } as PatchSheet;
    const { rows } = await readsAsBefore(await toXlsx(exportRows(sheet)));
    assert.deepEqual(rows.slice(0, labels.length).map((r) => r[3]), labels);
  });

  it("reads numbers, booleans, dates, blanks and padded text", async () => {
    const book = await writeXlsxFile([
      [{ value: "Ch" }, { value: "Name" }, { value: "Live" }, { value: "Since" }, { value: "Gain" }, { value: "Note" }],
      [{ value: 1 }, { value: "  Kick  " }, { value: true }, { value: new Date(Date.UTC(2026, 11, 6)), format: "mm/dd/yyyy" }, { value: -3.5 }, null],
      [{ value: 2 }, null, { value: false }, { value: new Date(Date.UTC(2024, 1, 29)), format: "d mmm yyyy" }, { value: 0 }, { value: "   " }],
      [null, null, null, null, null, null],
      [{ value: 3 }, { value: "Snare" }, null, { value: 45000, format: "0.00" }, { value: 1e21 }, { value: "x" }],
    ]).toBuffer();
    const { rows } = await readsAsBefore(book);
    assert.deepEqual(rows[0], ["1", "Kick", "true", "2026-12-06", "-3.5", ""]);
  });

  it("reads inline strings, runs, phonetic hints, escapes, formulas, errors, ISO dates and rows and cells with no r", async () => {
    const tail = [
      `<row r="4"><c r="A4" t="inlineStr"><is><r><t>Lead </t></r><r><t>vox</t></r><rPh><t>x</t></rPh></is></c><c r="B4" t="str"><f>A4</f><v>Line_x000D_feed</v></c><c r="C4" t="e"><v>#N/A</v></c></row>`,
      `<row><c t="d"><v>2026-12-06T10:00:00</v></c><c><v>7</v></c><c r="E5" t="inlineStr"><is><t>&amp; &lt;b&gt;</t></is></c></row>`,
      `<x:row r="7"><x:c r="B7"><x:v>9</x:v></x:c></x:row>`,
    ].join("");
    const book = editSheet(await withTail(tail), (x) => x.replace("<worksheet ", `<worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" `));
    const { rows } = await readsAsBefore(book);
    assert.deepEqual(rows.slice(2), [
      ["Lead vox", "Line\rfeed", "", "", ""],
      ["2026-12-06", "7", "", "", "& <b>"],
      ["", "9", "", "", ""],
    ]);
  });

  it("reads a value written as CDATA, in an inline string, a shared string and a <v>", async () => {
    const tail = `<row r="4"><c r="A4" t="inlineStr"><is><t><![CDATA[Hello <CDATA> & more]]></t></is></c><c r="B4" t="inlineStr"><is><t>a<![CDATA[b]]>c</t></is></c><c r="C4"><v><![CDATA[12345]]></v></c></row>`;
    const book = editSheet(await withTail(tail), (x) => x.replace(/<si><t>Head 2<\/t><\/si>/, "<si><t><![CDATA[Head 2]]></t></si>"), "xl/sharedStrings.xml");
    const { headers, rows } = await readsAsBefore(book);
    assert.equal(headers[1], "Head 2");
    assert.deepEqual(rows.at(-1), ["Hello <CDATA> & more", "abc", "12345"]);
  });

  it("reads rich shared strings and a workbook dated from 1904", async () => {
    let book = editSheet(await workbook(3, 3), (x) => x.replace(/<si><t>Head 2<\/t><\/si>/, "<si><r><t>Head</t></r><r><t xml:space=\"preserve\"> 2b</t></r></si>"), "xl/sharedStrings.xml");
    book = editSheet(book, (x) => x.replace("<workbookPr/>", `<workbookPr date1904="1"/>`), "xl/workbook.xml");
    book = editSheet(book, (x) => x.replace("</sheetData>", `<row r="4"><c r="A4" s="1"><v>1</v></c></row></sheetData>`));
    book = editSheet(book, (x) => x.replace(/<cellXfs count="(\d+)">/, (_, n: string) => `<cellXfs count="${Number(n) + 1}">`).replace("</cellXfs>", `<xf numFmtId="14"/></cellXfs>`), "xl/styles.xml");
    const { headers } = await readsAsBefore(book);
    assert.equal(headers[1], "Head 2b");
  });

  it("reads text that is not ASCII, and entities, across the parser's read boundary", async () => {
    const tail = Array.from({ length: 2_000 }, (_, i) => `<row r="${i + 4}"><c r="A${i + 4}" t="inlineStr"><is><t>é &amp; 日本 &#x1F3A4; ${i}</t></is></c></row>`).join("");
    const { rows } = await readsAsBefore(await withTail(tail));
    assert.equal(rows.at(-1)![0], "é & 日本 \u{1F3A4} 1999");
  });

  it("reads a sheet at the column limit", async () => {
    const { headers, rows } = await readsAsBefore(await workbook(100, XLSX_MAX_COLUMNS));
    assert.equal(headers.length, XLSX_MAX_COLUMNS);
    assert.equal(rows.length, 99);
  });

  it("reads a workbook whose parts are stored, not deflated", async () => {
    await readsAsBefore(Buffer.from(zipSync(unzipSync(await workbook(3, 3)), { level: 0 })));
  });

  it("reads only the first sheet: a far cell in another one is never read", async () => {
    const book = await writeXlsxFile([
      { data: [[{ value: "a" }], [{ value: "b" }]], sheet: "One" },
      { data: [[{ value: "c" }]], sheet: "Two" },
    ]).toBuffer();
    const far = editSheet(book, (x) => x.replace("</sheetData>", `<row r="200000"><c r="XFD200000"><v>1</v></c></row></sheetData>`), "xl/worksheets/sheet2.xml");
    assert.deepEqual(await parseXlsx(b64(far)), { headers: ["a"], rows: [["b"]] });
  });
});

// Every reach below is only just past a limit; the far reaches of the reports run in the child below.
/** `parts`' workbook relationships with the first sheet, shared strings and styles at these targets. */
function relsTargeting(parts: Record<string, Uint8Array>, sheet: string, sharedStrings: string, styles: string): Record<string, Uint8Array> {
  const target = { worksheet: sheet, sharedStrings, styles };
  const xml = new TextDecoder().decode(parts["xl/_rels/workbook.xml.rels"]);
  let edits = 0;
  const edited = xml.replace(/(Type="[^"]*\/(worksheet|sharedStrings|styles)" Target=")[^"]*"/g, (_, head: string, kind: keyof typeof target) => (edits++, `${head}${target[kind]}"`));
  assert.equal(edits, 3, xml);
  return { "xl/_rels/workbook.xml.rels": new TextEncoder().encode(edited) };
}

describe("parseXlsx refuses past its limits, saying which and what to do", () => {
  it("refuses an upload over the size limit without opening it", async () => {
    await assert.rejects(parseXlsx(Buffer.alloc(XLSX_MAX_BYTES + 1, 1).toString("base64")), refusedWith(/over the 5 MB the import reads\. Save the patch sheet/));
  });

  it("refuses a small archive whose parts unpack past the limit, one part or several", async () => {
    const bomb = zipSync({ "xl/worksheets/sheet1.xml": new Uint8Array(XLSX_UNZIP_LIMITS.entry + 1) });
    assert.ok(bomb.length < XLSX_MAX_BYTES, "the archive itself is under the upload limit");
    await assert.rejects(parseXlsx(b64(bomb)), refusedWith(/unpacks to more than 8 MB.*Save the patch sheet/));
    const half = new Uint8Array(XLSX_UNZIP_LIMITS.total / 2);
    await assert.rejects(parseXlsx(b64(zipSync({ "xl/a.xml": half, "xl/b.xml": half, "xl/c.xml": half }))), refusedWith(/unpacks to more than 8 MB.*Save the patch sheet/));
  });

  it("refuses more rows than the limit", async () => {
    const r = XLSX_MAX_ROWS + 1;
    await assert.rejects(parseXlsx(b64(await withTail(`<row r="${r}"><c r="A${r}"><v>1</v></c></row>`))), refusedWith(new RegExp(`column C, row ${r}\\. If that is a stray cell past your data, delete the empty rows`)));
  });

  it("refuses more columns than the limit, counting cells with no r as the next column", async () => {
    await assert.rejects(parseXlsx(b64(await withTail(`<row r="4">${"<c><v>1</v></c>".repeat(XLSX_MAX_COLUMNS + 1)}</row>`))), refusedWith(/column CW, row 4/));
  });

  it("refuses more cells than the limit when rows and columns are each within theirs", async () => {
    const rows = Math.floor(XLSX_MAX_CELLS / XLSX_MAX_COLUMNS) + 1;
    assert.ok(rows <= XLSX_MAX_ROWS);
    await assert.rejects(parseXlsx(b64(await withTail(`<row r="${rows}"><c r="CV${rows}"><v>1</v></c></row>`))), refusedWith(new RegExp(`column CV, row ${rows}`)));
  });

  it("reads a single-quoted r, a namespace prefix and a quoted > as XML does", async () => {
    await assert.rejects(parseXlsx(b64(await withTail(`<row r='4'><c r='CW4'><v>1</v></c></row>`))), refusedWith(/column CW, row 4/));
    await assert.rejects(parseXlsx(b64(await withTail(`<x:row r="4"><x:c r="CW4"><x:v>1</x:v></x:c></x:row>`))), refusedWith(/column CW, row 4/));
    await assert.rejects(parseXlsx(b64(await withTail(`<row r="4"><c x=">" r="CW4"><v>1</v></c></row>`))), refusedWith(/column CW, row 4/));
    await assert.rejects(parseXlsx(b64(await withTail(`<row r="4"><c r="&#67;W4"><v>1</v></c></row>`))), refusedWith(/column CW, row 4/));
  });

  it("refuses a cell or row reference it cannot read, rather than guess", async () => {
    await assert.rejects(parseXlsx(b64(await withTail(`<row r="4"><c r="4A"><v>1</v></c></row>`))), refusedWith(/cell reference the import cannot read \("4A"\)/));
    await assert.rejects(parseXlsx(b64(await withTail(`<row r="1e9"><c><v>1</v></c></row>`))), refusedWith(/row number the import cannot read \("1e9"\)/));
  });

  it("refuses one long shared string named by many cells, before the reply repeats it", async () => {
    const book = await withTail(`<row r="4">${Array.from({ length: 10 }, (_, i) => `<c r="${String.fromCharCode(65 + i)}4" t="s"><v>0</v></c>`).join("")}</row>`);
    const huge = editSheet(book, (x) => x.replace(/<si><t>Head 1<\/t><\/si>/, `<si><t>${"x".repeat(1024 * 1024)}</t></si>`), "xl/sharedStrings.xml");
    await assert.rejects(parseXlsx(b64(huge)), refusedWith(/more than 4 MB of text/));
  });

  it("refuses more text than the limit while it reads, before the sheet", async () => {
    const huge = editSheet(await workbook(3, 3), (x) => x.replace("</sst>", `${`<si><t>${"x".repeat(60_000)}</t></si>`.repeat(80)}</sst>`), "xl/sharedStrings.xml");
    await assert.rejects(parseXlsx(b64(huge)), refusedWith(/more than 4 MB of text/));
  });

  it("refuses more shared strings than the limit", async () => {
    const many = editSheet(await workbook(3, 3), (x) => x.replace("</sst>", `${"<si><t>a</t></si>".repeat(XLSX_MAX_SHARED_STRINGS)}</sst>`), "xl/sharedStrings.xml");
    await assert.rejects(parseXlsx(b64(many)), refusedWith(/more than 100,000 different pieces of text/));
  });

  it("refuses more cell styles than the limit", async () => {
    const many = editSheet(await workbook(3, 3), (x) => x.replace("</cellXfs>", `${"<xf numFmtId=\"0\"/>".repeat(XLSX_MAX_STYLES)}</cellXfs>`), "xl/styles.xml");
    await assert.rejects(parseXlsx(b64(many)), refusedWith(/more than 64,000 cell styles/));
  });

  it("refuses a tag with more attributes, or tags nested deeper, than a spreadsheet app writes", async () => {
    const attrs = Array.from({ length: XLSX_MAX_ATTRIBUTES + 1 }, (_, i) => ` a${i}="1"`).join("");
    await assert.rejects(parseXlsx(b64(await withTail(`<row r="4"><c r="A4"${attrs}><v>1</v></c></row>`))), refusedWith(/more than 64 attributes/));
    await assert.rejects(parseXlsx(b64(await withTail(`${"<a>".repeat(XLSX_MAX_DEPTH)}${"</a>".repeat(XLSX_MAX_DEPTH)}`))), refusedWith(/nests its tags more than 64 deep/));
  });

  it("refuses a workbook that names one part for two jobs, through a relationship or the default name", async () => {
    const parts = unzipSync(await workbook(3, 3));
    for (const [sheet, sharedStrings, styles] of [
      ["worksheets/sheet1.xml", "worksheets/sheet1.xml", "styles.xml"],
      ["worksheets/sheet1.xml", "sharedStrings.xml", "worksheets/sheet1.xml"],
      ["workbook.xml", "sharedStrings.xml", "styles.xml"],
    ]) {
      await assert.rejects(parseXlsx(b64(zipSync({ ...parts, ...relsTargeting(parts, sheet!, sharedStrings!, styles!) }))), refusedWith(/names one part for more than one job/), `${sheet} ${sharedStrings} ${styles}`);
    }
    // No shared strings relationship: the sheet at the name the strings are read from by default.
    const rels = new TextDecoder().decode(parts["xl/_rels/workbook.xml.rels"]).replace(/<Relationship [^>]*\/sharedStrings"[^>]*\/>/, "").replace("worksheets/sheet1.xml", "sharedStrings.xml");
    await assert.rejects(parseXlsx(b64(zipSync({ ...parts, "xl/_rels/workbook.xml.rels": new TextEncoder().encode(rels) }))), refusedWith(/names one part for more than one job/));
  });

  it("throws, rather than reading a short sheet, on a sheet cut off mid-way", async () => {
    const cut = editSheet(await workbook(3, 3), (x) => x.slice(0, x.indexOf("</sheetData>") - 10));
    await assert.rejects(parseXlsx(b64(cut)), (err: unknown) => err instanceof Error && !(err instanceof Refused));
  });
});

/** The upload, the status it must answer, and what the reply must say. */
interface Probe {
  build: () => Promise<Buffer> | Buffer;
  status: 200 | 400;
  says?: RegExp;
}

const REACH = /the sheet reaches column XFD, row 200000\. If that is a stray cell past your data, delete the empty rows and columns past your data and save it again/;
const xfdTail = (inner: string) => withTail(`<row r="200000"><c r="XFD200000">${inner}<v>1</v></c></row>`);
/** `unit` repeated to fill a part nearly to the largest the import inflates. */
const fill = (unit: string) => unit.repeat(Math.floor((XLSX_UNZIP_LIMITS.entry - 16 * 1024) / unit.length));
/** As many distinct attributes as fill a part. */
const manyAttributes = () => {
  const out: string[] = [];
  for (let i = 0, size = 0; size < XLSX_UNZIP_LIMITS.entry - 16 * 1024; i++) size += out[out.push(` a${i}="1"`) - 1]!.length;
  return out.join("");
};

const PROBES: Record<string, Probe> = {
  // A zip that lies about its sizes, or hides an entry from its directory.
  "lying-header": { build: () => lyingLocalHeader(300), status: 400 },
  "unlisted-entry": { build: () => unlistedEntry(1), status: 400, says: /parts its own index does not list/ },
  // One filled cell far past the data, plain and hidden from a scanner that tokenised XML by regex.
  "far-cell": { build: () => farCell("XFD200000", 200_000), status: 400, says: REACH },
  "comment-in-cell": { build: () => xfdTail("<!-- </c> -->"), status: 400, says: REACH },
  "pi-in-cell": { build: () => xfdTail("<?x </c> ?>"), status: 400, says: REACH },
  "comment-swallows-cell": { build: () => withTail(`<!-- <c r="A9" x=' --><row r="200000"><c r="XFD200000"><v>1</v></c></row><!-- ' > -->`), status: 400, says: REACH },
  "decoy-r": { build: () => withTail(`<row r="200000"><c x=" r='A1'" r="XFD200000"><v>1</v></c></row>`), status: 400, says: REACH },
  // Open tags with no closing `>`, which made the old scanner's regex quadratic: 3 KB on the wire, then a full part.
  "open-tags-3kb": { build: async () => editSheet(await workbook(3, 3), (x) => x + "<c ".repeat(80_000)), status: 400 },
  "open-tags-full-part": { build: async () => editSheet(await workbook(3, 3), (x) => x.replace("</sheetData>", `${fill("<c ")}</sheetData>`)), status: 400 },
  // Empty rows and cells far past the data: the reader once built a row for every gap.
  "far-empty-row": { build: () => withTail(`<row r="9999999"/>`), status: 200 },
  "far-empty-cell": { build: () => withTail(`<row><c r="A9999999" s="0"/></row>`), status: 200 },
  "far-empty-styled-cell": { build: () => withTail(`<row r="200000"><c r="XFD200000" s="0"/></row>`), status: 200 },
  "many-empty-rows": { build: () => withTail(fill("<row/>")), status: 200 },
  // One row element holding cells whose own references run down column A: the reach is row 4, column A.
  "one-row-many-cells": {
    build: () => withTail(`<row r="4">${Array.from({ length: XLSX_MAX_CELLS + 50_000 }, (_, i) => `<c r="A${i + 5}"><v>1</v></c>`).join("")}</row>`),
    status: 400,
    says: /more than 100,000 cells with something in them/,
  },
  // Floods of what is kept while reading, and of what is not.
  "shared-strings-flood": { build: async () => editSheet(await workbook(3, 3), (x) => x.replace("</sst>", `${fill("<si><t>a</t></si>")}</sst>`), "xl/sharedStrings.xml"), status: 400, says: /different pieces of text/ },
  "styles-flood": { build: async () => editSheet(await workbook(3, 3), (x) => x.replace("</cellXfs>", `${fill("<xf/>")}</cellXfs>`), "xl/styles.xml"), status: 400, says: /cell styles/ },
  "styles-flood-unread": { build: async () => editSheet(await workbook(3, 3), (x) => x.replace("</styleSheet>", `<x>${fill("<xf/>")}</x></styleSheet>`), "xl/styles.xml"), status: 200 },
  "attribute-flood": { build: () => withTail(`<row r="4"><c r="A4"${manyAttributes()}><v>1</v></c></row>`), status: 400, says: /attributes/ },
  "deep-nesting": { build: () => withTail(fill("<a>")), status: 400, says: /nests its tags/ },
  "long-comment": { build: () => withTail(`<!--${fill("x")}-->`), status: 400 },
  "parts-past-the-total": { build: async () => editSheet(await withTail(fill("<row/>")), (x) => x.replace("</styleSheet>", `<x>${fill("<xf/>")}</x></styleSheet>`), "xl/styles.xml"), status: 400, says: /unpacks to more than 8 MB/ },
  // The sheet, the shared strings and the styles all one 8 MB part, which was read three times.
  "one-part-three-roles": {
    build: async () => {
      const parts = unzipSync(await workbook(3, 3));
      parts["xl/q.xml"] = new TextEncoder().encode(`<x>${fill("<q/>")}</x>`);
      return Buffer.from(zipSync({ ...parts, ...relsTargeting(parts, "q.xml", "q.xml", "q.xml") }));
    },
    status: 400,
    says: /names one part for more than one job/,
  },
  "parts-never-read": {
    build: async () => {
      const parts = unzipSync(await workbook(3, 3));
      const half = new TextEncoder().encode("<a/>".repeat(Math.floor((XLSX_UNZIP_LIMITS.total - 64 * 1024) / 8)));
      return Buffer.from(zipSync({ ...parts, "xl/a.xml": half, "xl/b.xml": half }));
    },
    status: 200,
  },
  // What the verifier's reader-versus-scanner cases became: a second r, a CDATA value, Excel's last row.
  "duplicate-r": { build: () => withTail(`<row r="200000"><c r="A1" r="XFD200000"><v>1</v></c></row>`), status: 400 },
  "same-name-attribute-flood": { build: () => withTail(`<row r="4"><c r="A4"${fill(' a="1"')}><v>1</v></c></row>`), status: 400 },
  "cdata-in-far-cell": { build: () => withTail(`<row r="200000"><c r="XFD200000" t="inlineStr"><is><t><![CDATA[x]]></t></is></c></row>`), status: 400, says: REACH },
  "cdata-flood": { build: () => withTail(`<row r="4"><c r="A4" t="inlineStr"><is><t>${fill("<![CDATA[x]]>")}</t></is></c></row>`), status: 200 },
  "excel-last-row": { build: () => withTail(`<row r="1048576"/>`), status: 200 },
  // Entities a DOCTYPE declares, nested to expand a billion-fold, in text and in an attribute.
  "entity-expansion": {
    build: async () => {
      const decl = `<!DOCTYPE x [<!ENTITY a "aaaaaaaaaa">${["b", "c", "d", "e"].map((n, i) => `<!ENTITY ${n} "${`&${"abcd"[i]};`.repeat(10)}">`).join("")}]>`;
      return editSheet(await withTail(`<row r="4"><c r="A4" t="inlineStr" x="&e;"><is><t>&e;&e;</t></is></c><c r="B4"><v>&e;</v></c></row>`), (x) => x.replace("?>", `?>${decl}`));
    },
    status: 400,
  },
  // What an accepted upload costs at most: a sheet at the cell limit, and the floods that cost the most per byte.
  "sheet-at-the-cell-limit": { build: () => workbook(XLSX_MAX_CELLS / 20, 20), status: 200 },
  "rich-text-runs": { build: async () => editSheet(await workbook(3, 3), (x) => x.replace(/<si><t>Head 1<\/t><\/si>/, `<si>${fill("<r><t>a</t></r>")}</si>`), "xl/sharedStrings.xml"), status: 200 },
  "numeric-entities": { build: () => withTail(`<x>${fill("&#65;")}</x>`), status: 200 },
  "long-text": { build: () => withTail(`<row r="4"><c r="A4" t="inlineStr"><is><t>${fill("x")}</t></is></c></row>`), status: 400, says: /more than 4 MB of text/ },
};

/** How long a probe's request may take. A full part reads in well under a second. */
const PROBE_MS = 5_000;
/**
 * How far the peak resident size may grow. Reading a part filled to the 8 MB cap is the cost of an
 * accepted upload, and a legitimate one costs the same: the sheet at the cell limit measured 98 to
 * 103 MiB and the worst flood (rich-text runs) 116 to 122 MiB, over three runs each on a Mac running other suites.
 * What this guards against measured 300 MiB to out of heap.
 */
const PROBE_MIB = 144;

describe("POST /api/patch/parse-xlsx with an upload crafted to cost memory or time", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stage-xlsx-probes-"));
  after(() => rmSync(dir, { recursive: true, force: true }));

  for (const [kind, probe] of Object.entries(PROBES)) {
    it(`${kind}: answers ${probe.status} within ${PROBE_MS / 1000} s, and the process stays up with its memory barely moved`, async () => {
      const file = path.join(dir, `${kind}.xlsx`);
      const upload = await probe.build();
      assert.ok(upload.length < XLSX_MAX_BYTES, `the upload is ${upload.length} bytes`);
      writeFileSync(file, upload);
      const run = spawnSync(process.execPath, ["--max-old-space-size=512", "--import", TSX, path.join(HERE, "fixtures", "xlsx-probe.ts"), file], {
        encoding: "utf8",
        // The kill switch: startup under load is not the request, which is timed inside.
        timeout: PROBE_MS + 25_000,
        env: { ...process.env, NODE_OPTIONS: "" },
      });
      assert.equal(run.status, 0, `the probe died: ${run.signal ?? ""} ${run.stderr.slice(-600)}`);
      const out = JSON.parse(run.stdout.trim().split("\n").pop()!) as { status: number; body: string; lines: string[]; grewMiB: number; ms: number };
      assert.equal(out.status, probe.status, out.body);
      assert.ok(out.ms < PROBE_MS, `the request took ${out.ms} ms`);
      assert.ok(out.grewMiB < PROBE_MIB, `peak resident size grew ${out.grewMiB} MiB`);
      if (probe.says) assert.match(out.body, probe.says);
      assert.equal(out.lines.filter((l) => l.startsWith("[patch] .xlsx import ")).length, probe.status === 400 ? 1 : 0, JSON.stringify(out.lines));
    });
  }
});
