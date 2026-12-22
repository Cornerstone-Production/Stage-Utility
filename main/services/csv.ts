// csv.ts — CSV rows, encoded and parsed, with no I/O.
//
// One implementation for the archive and the patch sheet.
//
// Two callers genuinely need different things at the END of a file, and that is
// the one difference kept rather than smoothed away:
//
//   `parseRows` DROPS an incomplete final row. It reads append-only archive
//   files that a power cut can truncate mid-line, and a short row silently
//   misaligns against the header for the rest of the file.
//
//   `parseTable` KEEPS it. It reads files a spreadsheet wrote, and Excel puts no
//   trailing newline on the last line — dropping it would lose the last channel
//   of every imported patch sheet.
//
// A file a spreadsheet opens is written with `encodeForSpreadsheet`, which keeps a
// cell from running as a formula; `parseTable` reads that back to the value. The
// archive's own files are written with `encodeRow` and read with `parseRows`,
// untouched: the app reads them back as data, and an apostrophe added there
// would change what an older archive's rows read as. They do reach a person in
// the Data archive download (a zip of the raw CSVs), unescaped.
//
// Shared with the renderer through the `@main` alias, which Vite derives from
// tsconfig. Nothing here touches Node, so it bundles.

/** RFC 4180 quoting: only when the value contains a comma, quote or newline. */
function encodeCell(v: string | number | null | undefined): string {
  if (v == null) return "";
  const s = String(v);
  if (!/[",\n\r]/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

/** One CSV line, terminated. The terminator is what makes a row complete. */
export function encodeRow(values: (string | number | null | undefined)[]): string {
  return values.map(encodeCell).join(",") + "\n";
}

/**
 * A text cell a spreadsheet would run as a formula: one starting with `=`, `+`,
 * `-`, `@`, a tab or a carriage return (OWASP's list). Apostrophes before one
 * count too, so a cell that already starts with the escape keeps it on the way
 * back (see `parseTable`).
 */
const FORMULA_START = /^'*[=+\-@\t\r]/;

/**
 * A whole document for a person to open in Excel or Sheets. Every row
 * terminated, the last too: importers read a missing final newline as truncation.
 *
 * A Planning Center label like `=HYPERLINK(...)` would otherwise run as a formula
 * on the machine that opens the export. A text cell that starts like one goes out
 * with a leading `'`, which a spreadsheet takes as "this is text". Numbers are
 * left alone: a negative number is not a formula. Stored data never changes; this
 * is only what the file says.
 */
export function encodeForSpreadsheet(rows: (string | number | null | undefined)[][]): string {
  return rows
    .map((row) => encodeRow(row.map((v) => (typeof v === "string" && FORMULA_START.test(v) ? `'${v}` : v))))
    .join("");
}

/**
 * The tokeniser both parsers share.
 *
 * `partial` is the final row when the text did not end on a terminator — the one
 * thing the two callers answer differently. Inside quotes every character is
 * taken verbatim, including CR and LF, so a cell holding a line break survives
 * exactly as written.
 */
function scan(text: string): { rows: string[][]; partial: string[] | null; end: number } {
  const rows: string[][] = [];
  /** Where the last complete row ends: everything after it is the partial. */
  let end = 0;
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  /** Anything at all on the current line — including an empty cell before a comma. */
  let started = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
      continue;
    }
    if (c === '"') {
      quoted = true;
      started = true;
    } else if (c === ",") {
      row.push(cell);
      cell = "";
      started = true;
    } else if (c === "\n" || c === "\r") {
      // CRLF is one terminator.
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      started = false;
      end = i + 1;
    } else {
      cell += c;
      started = true;
    }
  }
  return { rows, partial: started || row.length > 0 ? [...row, cell] : null, end };
}

/**
 * Parse complete rows, discarding an unterminated final line.
 *
 * A row is committed only on an unquoted newline, so anything still buffered
 * when the text runs out was a partial write — including a line cut off inside
 * a quoted cell, which never sees its closing quote.
 */
export function parseRows(text: string): string[][] {
  return scan(text).rows;
}

/**
 * How much of `text` is complete rows: the index just past the last row's
 * terminator, so `text.slice(end)` is the line parseRows drops. Equal to the
 * length when the text ends on a terminator.
 */
/**
 * A row's cells fitted to its header: short rows padded with "", long ones cut
 * to the header's width. The one reading of a row under a header, so a reader
 * and a merge key agree on what a torn or glued row holds.
 */
export function cellsUnder(header: readonly string[], row: readonly string[]): string[] {
  return header.map((_, i) => row[i] ?? "");
}

export function completeRowsEnd(text: string): number {
  return scan(text).end;
}

/** Is every cell in this row blank? A file's trailing blank lines are not data. */
function isBlank(row: string[]): boolean {
  return !row.some((c) => c.trim() !== "");
}

/**
 * Parse a headed table, keeping an unterminated final row.
 *
 * Headers are trimmed — a stray space around a column name should still
 * auto-map — but the data is not, because a leading space in a channel label is
 * the operator's and not ours to remove.
 *
 * The `'` that `encodeForSpreadsheet` puts before a formula-like cell is taken
 * off again, so an exported sheet re-imports as the values it was made from.
 */
export function parseTable(text: string): { headers: string[]; rows: string[][] } {
  const { rows, partial } = scan(text);
  const all = (partial ? [...rows, partial] : rows)
    .filter((r) => !isBlank(r))
    .map((r) => r.map((c) => (c.startsWith("'") && FORMULA_START.test(c) ? c.slice(1) : c)));
  const headers = (all.shift() ?? []).map((h) => h.trim());
  return { headers, rows: all };
}
