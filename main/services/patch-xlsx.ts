// patch-xlsx.ts — parse an uploaded .xlsx (base64) into { headers, rows } with
// read-excel-file; the renderer maps columns to patch fields (patch-import).

import { unzipSync } from "fflate";
import readXlsxFile from "read-excel-file/node";

import { Refused } from "./refused.js";

/** A patch sheet is a few hundred rows; the body cap alone (8 MiB of base64) would let a 6 MiB workbook through. */
export const XLSX_MAX_BYTES = 5 * 1024 * 1024;
/** What the workbook's own directory says its parts inflate to. A few KiB of zip can declare gigabytes. */
export const XLSX_MAX_INFLATED_BYTES = 32 * 1024 * 1024;
export const XLSX_MAX_ROWS = 5_000;
export const XLSX_MAX_COLUMNS = 100;
export const XLSX_MAX_CELLS = 100_000;

/** Refuses a workbook over the upload or inflated size, before anything is inflated: the filter reads the directory and returns false for every part. */
function checkSize(file: Buffer): void {
  if (file.length > XLSX_MAX_BYTES) throw new Refused(`That .xlsx is too large (over ${XLSX_MAX_BYTES / 1024 / 1024} MiB). Export just the patch sheet and try again.`);
  let inflated = 0;
  unzipSync(new Uint8Array(file.buffer, file.byteOffset, file.length), {
    filter: (part) => {
      inflated += part.originalSize;
      return false;
    },
  });
  if (inflated > XLSX_MAX_INFLATED_BYTES) throw new Refused(`That .xlsx expands to more than ${XLSX_MAX_INFLATED_BYTES / 1024 / 1024} MiB, which a patch sheet never does.`);
}

/** Coerce a parsed cell to text. The reader hands back primitives, so the only
 *  case needing care is a date — rendered as YYYY-MM-DD rather than a locale
 *  string, since a patch sheet column is matched by text. */
function cellText(v: unknown): string {
  if (v == null) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v);
}

export async function parseXlsx(base64: string): Promise<{ headers: string[]; rows: string[][] }> {
  const file = Buffer.from(base64, "base64");
  checkSize(file);
  const sheets = await readXlsxFile(file);
  const first = sheets[0];
  if (!first) return { headers: [], rows: [] };
  const columns = first.data.reduce((m, row) => Math.max(m, row.length), 0);
  const cells = first.data.reduce((n, row) => n + row.length, 0);
  if (first.data.length > XLSX_MAX_ROWS) throw new Refused(`That sheet has ${first.data.length} rows; the import reads at most ${XLSX_MAX_ROWS}.`);
  if (columns > XLSX_MAX_COLUMNS) throw new Refused(`That sheet has ${columns} columns; the import reads at most ${XLSX_MAX_COLUMNS}.`);
  if (cells > XLSX_MAX_CELLS) throw new Refused(`That sheet has ${cells} cells; the import reads at most ${XLSX_MAX_CELLS}.`);
  // Blank rows carry no columns to map, and a trailing one would import as an
  // empty patch row.
  const all = first.data.map((row) => row.map(cellText)).filter((vals) => vals.some((x) => x.trim() !== ""));
  const headers = (all.shift() ?? []).map((h) => h.trim());
  return { headers, rows: all };
}
