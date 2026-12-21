// patch-export-csv.ts — the patch sheet as CSV.
//
// Quoting, and keeping a cell from running as a formula, live in csv.ts.

import { encodeForSpreadsheet } from "./csv.js";
import { EXPORT_HEADERS, rowCells, type ExportRow } from "./patch-export.js";

export function toCsv(rows: ExportRow[]): string {
  return encodeForSpreadsheet([[...EXPORT_HEADERS], ...rows.map(rowCells)]);
}
