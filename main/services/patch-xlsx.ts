// patch-xlsx.ts — parse an uploaded .xlsx (base64) into { headers, rows } with
// read-excel-file; the renderer maps columns to patch fields (patch-import).
//
// The upload is anyone's on the LAN, and read-excel-file trusts it twice over: it
// inflates each part to the size its local header claims, and it builds a dense
// array as wide and tall as the farthest cell. So the workbook is inflated here
// first, under a count of what actually comes out (unzipToMemory), each sheet's
// reach is read off its XML before anything is built, and read-excel-file is
// handed only those verified parts, re-zipped without compression.

import { zipSync } from "fflate";
import { readSheet } from "read-excel-file/node";

import { formatBytes } from "./bytes-format.js";
import { Refused } from "./refused.js";
import { columnName } from "./xlsx-table.js";
import { type UnzipLimits, ZipLimitError, unzipToMemory } from "./zip-bounded.js";

/** A patch sheet is a few hundred rows; the body cap alone (8 MiB of base64) would let a 6 MiB workbook through. */
export const XLSX_MAX_BYTES = 5 * 1024 * 1024;
/**
 * What the workbook's parts may inflate to, counted as they inflate. Everything
 * is held in memory, so this is the bound on it. The ratio is above deflate's
 * best (about 1032 to 1), so never refuses on its own: a sheet of repeated cells
 * honestly packs past 100 to 1, and the total already bounds the memory.
 */
export const XLSX_UNZIP_LIMITS: UnzipLimits = { total: 32 * 1024 * 1024, entry: 32 * 1024 * 1024, ratio: 2000, entries: 1000 };
/** The farthest row and column a cell holding something may sit in, and their product. */
export const XLSX_MAX_ROWS = 5_000;
export const XLSX_MAX_COLUMNS = 100;
export const XLSX_MAX_CELLS = 100_000;
/** `<row>` and `<c>` elements in a sheet, empty ones included: read-excel-file holds an object for each. */
export const XLSX_MAX_ELEMENTS = 200_000;
/** Characters across every cell answered: one long shared string named by every cell is a small file and an enormous reply. */
export const XLSX_MAX_TEXT = 4 * 1024 * 1024;

const TRIM = "delete the empty rows and columns past your data and save it again";
const SAVE_SMALLER = "Save the patch sheet as a workbook of its own, without images or other sheets, and try again";

/** A ZipLimitError in the importer's words. */
function zipRefusal(err: ZipLimitError): Refused {
  if (err.limit === "unlisted") {
    return new Refused("That .xlsx holds parts its own index does not list, so it is not read. Open it in your spreadsheet app and save it again as .xlsx.");
  }
  if (err.limit === "entries") {
    return new Refused(`That .xlsx holds more than ${XLSX_UNZIP_LIMITS.entries} parts, which no patch sheet needs. ${SAVE_SMALLER}.`);
  }
  return new Refused(`That .xlsx unpacks to more than ${formatBytes(XLSX_UNZIP_LIMITS.total, { whole: true })}, which no patch sheet needs. ${SAVE_SMALLER}.`);
}

/** One `<row …>`, `<c …>` (or `</c>`), `<v`, `<is` or `<f` tag, any namespace prefix, its attributes quote-aware. */
const TAG = /<(\/?)(?:[\w.-]+:)?(row|c|v|is|f)(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const R_ATTR = /(?:^|\s)r\s*=\s*(?:"([^"]*)"|'([^']*)')/;
const ROW_REF = /^[1-9]\d{0,6}$/;
const CELL_REF = /^([A-Z]{1,3})([1-9]\d{0,6})$/;

function columnNumber(letters: string): number {
  let n = 0;
  for (const ch of letters) n = n * 26 + ch.charCodeAt(0) - 64;
  return n;
}

/**
 * Refuses a sheet whose XML would make read-excel-file build more than the
 * limits allow. It reads positions the way that reader does (a row or cell with
 * no `r` is the one after the last) and refuses an `r` it cannot read strictly,
 * rather than guess. The reach is that of cells holding something (a value, an
 * inline string or a formula): read-excel-file builds nothing for an empty one,
 * which only counts toward the element limit.
 */
function checkReach(xml: string): void {
  let row = 0;
  let col = 0;
  let elements = 0;
  let maxRow = 0;
  let maxCol = 0;
  let cellRow = 0;
  let cellCol = 0;
  let inCell = false;
  let filled = false;
  const tooManyElements = () =>
    new Refused(
      `That sheet holds more than ${XLSX_MAX_ELEMENTS.toLocaleString("en-US")} rows and cells, counting empty formatted ones, and the import reads at most ${XLSX_MAX_ROWS.toLocaleString("en-US")} rows. If the sheet is formatted far past your data, ${TRIM}.`,
    );
  const unreadable = (ref: string) =>
    new Refused(`That sheet has a cell reference the import cannot read ("${ref.slice(0, 20)}"). Open it in your spreadsheet app and save it again as .xlsx.`);
  for (const m of xml.matchAll(TAG)) {
    const [, closing, name, attrs = ""] = m;
    const selfClosing = attrs.endsWith("/");
    if (name === "row" && !closing) {
      if (++elements > XLSX_MAX_ELEMENTS) throw tooManyElements();
      const r = R_ATTR.exec(attrs);
      const ref = r ? (r[1] ?? r[2] ?? "") : null;
      if (ref !== null && !ROW_REF.test(ref)) throw unreadable(ref);
      row = ref === null ? row + 1 : Number(ref);
      col = 0;
    } else if (name === "c" && !closing) {
      if (++elements > XLSX_MAX_ELEMENTS) throw tooManyElements();
      const r = R_ATTR.exec(attrs);
      const ref = r ? (r[1] ?? r[2] ?? "") : null;
      const at = ref === null ? null : CELL_REF.exec(ref);
      if (ref !== null && !at) throw unreadable(ref);
      col = at ? columnNumber(at[1]!) : col + 1;
      cellRow = at ? Number(at[2]) : row;
      cellCol = col;
      inCell = !selfClosing;
      filled = false;
    } else if (name === "c" && closing) {
      if (inCell && filled) {
        maxRow = Math.max(maxRow, cellRow);
        maxCol = Math.max(maxCol, cellCol);
      }
      inCell = false;
    } else if (inCell && !closing) {
      filled = true;
    }
  }
  const reach = `the sheet reaches column ${columnName(maxCol)}, row ${maxRow}`;
  if (maxRow > XLSX_MAX_ROWS || maxCol > XLSX_MAX_COLUMNS || maxRow * maxCol > XLSX_MAX_CELLS) {
    throw new Refused(
      `The import reads at most ${XLSX_MAX_ROWS.toLocaleString("en-US")} rows, ${XLSX_MAX_COLUMNS} columns and ${XLSX_MAX_CELLS.toLocaleString("en-US")} cells, and ${reach}. If that is a stray cell past your data, ${TRIM}.`,
    );
  }
}

/** Coerce a parsed cell to text. The reader hands back primitives, so the only
 *  case needing care is a date — rendered as YYYY-MM-DD rather than a locale
 *  string, since a patch sheet column is matched by text. */
function cellText(v: unknown): string {
  if (v == null) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v);
}

/** The parts read-excel-file reads; anything else (images, printer settings) is inflated and counted, never held. */
const isXmlPart = (name: string) => name.endsWith(".xml") || name.endsWith(".xml.rels");

export async function parseXlsx(base64: string): Promise<{ headers: string[]; rows: string[][] }> {
  const file = Buffer.from(base64, "base64");
  if (file.length > XLSX_MAX_BYTES) {
    throw new Refused(`That .xlsx is ${formatBytes(file.length)}, over the ${formatBytes(XLSX_MAX_BYTES, { whole: true })} the import reads. ${SAVE_SMALLER}.`);
  }
  let parts: Map<string, Uint8Array>;
  try {
    parts = unzipToMemory(file, XLSX_UNZIP_LIMITS, isXmlPart);
  } catch (err) {
    throw err instanceof ZipLimitError ? zipRefusal(err) : err;
  }
  const decoder = new TextDecoder();
  // Any part holding sheet data, wherever the workbook's relationships put it.
  for (const bytes of parts.values()) {
    const xml = decoder.decode(bytes);
    if (xml.includes("sheetData")) checkReach(xml);
  }
  const data = await readSheet(Buffer.from(zipSync(Object.fromEntries(parts), { level: 0 })));
  let text = 0;
  // Blank rows carry no columns to map, and a trailing one would import as an
  // empty patch row.
  const all = data
    .map((row) =>
      row.map((v) => {
        const t = cellText(v);
        text += t.length;
        if (text > XLSX_MAX_TEXT) throw new Refused(`That sheet holds more than ${formatBytes(XLSX_MAX_TEXT, { whole: true })} of text, which no patch sheet does. ${SAVE_SMALLER}.`);
        return t;
      }),
    )
    .filter((vals) => vals.some((x) => x.trim() !== ""));
  const headers = (all.shift() ?? []).map((h) => h.trim());
  return { headers, rows: all };
}
