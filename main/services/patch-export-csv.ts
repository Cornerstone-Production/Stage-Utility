// patch-export-csv.ts — the patch sheet as CSV.
//
// Quoting lives in csv.ts.

import { encodeRows } from "./csv.js";
import { EXPORT_HEADERS, rowCells, type ExportRow } from "./patch-export.js";

export function toCsv(rows: ExportRow[]): string {
  // Every row terminated, the last too: importers read a missing final newline as truncation.
  return encodeRows([[...EXPORT_HEADERS], ...rows.map(rowCells)]);
}
