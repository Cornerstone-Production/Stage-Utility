// xlsx-date-format.ts — whether a cell's number format shows a date.
//
// A workbook stores a date as a plain number and marks it a date only through the cell's
// number format. This is read-excel-file's detection (MIT, github.com/catamphetamine/read-excel-file,
// modules/xlsx/isDateFormatStyle.js and isDateFormat.js), carried over so the patch importer
// reads dates exactly as it did when it used that library.

/** Built-in format ids that show a date: locale-independent, Chinese and Taiwanese, Japanese and Korean, Thai. */
const BUILT_IN_DATE_FORMAT_IDS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81,
]);

const DATE_TOKENS = new Set([
  "s", "ss", "m", "mm", "h", "hh", "am", "pm", "a", "p", "d", "dd", "ddd", "dddd", "aaa", "aaaa", "aaaaa", "mmm", "mmmm", "mmmmm",
  "y", "yy", "yyyy", "e", "ee", "eeee", "g", "gg", "ggg", "b", "bb", "bbbb",
]);

/**
 * Excel caps a format code at 255 characters. A longer one is not a date, and is never handed
 * to the patterns below: `\[[^\]]*\]` is quadratic over a run of unclosed `[`.
 */
const MAX_TEMPLATE = 255;

function isDateSubTemplate(part: string): boolean {
  const cleaned = part
    .replace(/"[^"]*"/g, " ")
    .replace(/(\[([smh])\2*\]|[smh]{1,2})[.,]00?0?/g, "$1")
    .replace(/\[([smh])\1*\]/g, "$1")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/g(?=e)/g, "g ");
  const tokens = cleaned.split(/[^a-z0#?%]+/).filter(Boolean);
  return tokens.length > 0 && tokens.every((t) => DATE_TOKENS.has(t));
}

export function isDateTemplate(template: string): boolean {
  if (template.length > MAX_TEMPLATE) return false;
  const t = template
    .toLowerCase()
    .replace(/;@$/, "")
    .replace(/\\./g, " ");
  return t.split(";").some(isDateSubTemplate);
}

/** A cell style's number format: its id, and its code when the workbook defines it (id 100 and up). */
export interface NumberFormat {
  id: number;
  template?: string;
}

/** Whether a cell in `format` holds a date. `cache` remembers each custom format's answer by id. */
export function isDateFormat(format: NumberFormat | undefined, cache: Map<number, boolean>): boolean {
  if (!format) return false;
  if (BUILT_IN_DATE_FORMAT_IDS.has(format.id)) return true;
  if (!format.template) return false;
  let known = cache.get(format.id);
  if (known === undefined) cache.set(format.id, (known = isDateTemplate(format.template)));
  return known;
}
