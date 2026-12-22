// patch-xlsx.ts — read an uploaded .xlsx (base64) into { headers, rows }; the renderer
// maps columns to patch fields (patch-import).
//
// The upload is anyone's on the LAN, so nothing here builds what the file merely names.
// The workbook is inflated under a count of what actually comes out (unzipToMemory). Its
// first sheet, shared strings, styles and workbook index are then read by one streaming
// XML parser (sax), and every count that holds memory is this module's, checked as the
// events arrive: attributes per tag, nesting depth, shared strings, styles, text kept,
// and how far the cells holding something reach. The sheet is kept sparse, so an empty
// row or cell far past the data costs nothing, and nothing else in the file is read.
//
// What a cell reads as (shared and inline strings, numbers, booleans, dates by their
// number format) follows read-excel-file, which this replaced, so an import reads the
// same; patch-xlsx.test.ts checks the two agree.

import { SAXParser } from "sax";

import { formatBytes } from "./bytes-format.js";
import { Refused } from "./refused.js";
import { type NumberFormat, isDateFormat } from "./xlsx-date-format.js";
import { columnName } from "./xlsx-table.js";
import { type UnzipLimits, ZipLimitError, unzipToMemory } from "./zip-bounded.js";

/** A patch sheet is a few hundred rows; the body cap alone (8 MiB of base64) would let a 6 MiB workbook through. */
export const XLSX_MAX_BYTES = 5 * 1024 * 1024;
/**
 * What the workbook's parts may inflate to, counted as they inflate. The XML parts
 * are held in memory, inflating costs about five times what comes out in short-lived
 * buffers, and parsing a full part churns the young heap, so this is the bound on a
 * request's memory: the peak resident size grew 98 to 121 MiB, measured, for a sheet
 * at the cell limit (about 6 MB of XML with its shared strings) and for the worst
 * floods a full part can hold (rich-text runs, numeric entities). The ratio is above
 * deflate's best (about 1032 to 1), so never refuses on its own: a sheet of
 * repeated cells honestly packs past 100 to 1, and the total already bounds it.
 */
export const XLSX_UNZIP_LIMITS: UnzipLimits = { total: 8 * 1024 * 1024, entry: 8 * 1024 * 1024, ratio: 2000, entries: 1000 };
/** The farthest row and column a cell holding something may sit in, and their product. */
export const XLSX_MAX_ROWS = 5_000;
export const XLSX_MAX_COLUMNS = 100;
export const XLSX_MAX_CELLS = 100_000;
/** Characters of text kept while reading, and answered: one long shared string named by every cell is a small file and an enormous reply. */
export const XLSX_MAX_TEXT = 4 * 1024 * 1024;
/** Shared strings in the workbook: each is kept until the sheet is read. */
export const XLSX_MAX_SHARED_STRINGS = 100_000;
/** Number formats and cell styles in the workbook; 64,000 is the most Excel itself allows. */
export const XLSX_MAX_STYLES = 64_000;
/** Attributes on one tag, and tags inside each other. A spreadsheet app writes about a dozen of each at most. */
export const XLSX_MAX_ATTRIBUTES = 64;
export const XLSX_MAX_DEPTH = 64;

const TRIM = "delete the empty rows and columns past your data and save it again";
const SAVE_SMALLER = "Save the patch sheet as a workbook of its own, without images or other sheets, and try again";
const SAVE_AGAIN = "Open it in your spreadsheet app and save it again as .xlsx";

/** A ZipLimitError in the importer's words. */
function zipRefusal(err: ZipLimitError): Refused {
  if (err.limit === "unlisted") {
    return new Refused(`That .xlsx holds parts its own index does not list, so it is not read. ${SAVE_AGAIN}.`);
  }
  if (err.limit === "entries") {
    return new Refused(`That .xlsx holds more than ${XLSX_UNZIP_LIMITS.entries} parts, which no patch sheet needs. ${SAVE_SMALLER}.`);
  }
  return new Refused(`That .xlsx unpacks to more than ${formatBytes(XLSX_UNZIP_LIMITS.total, { whole: true })}, which no patch sheet needs. ${SAVE_SMALLER}.`);
}

const tooMuchText = () => new Refused(`That sheet holds more than ${formatBytes(XLSX_MAX_TEXT, { whole: true })} of text, which no patch sheet does. ${SAVE_SMALLER}.`);

/** Text kept across the whole read, refused past XLSX_MAX_TEXT. */
class TextBudget {
  private used = 0;
  take(n: number): void {
    this.used += n;
    if (this.used > XLSX_MAX_TEXT) throw tooMuchText();
  }
}

/** `x:row` is `row`, `r:id` is `id`: the prefixes a workbook uses are its own choice. */
function localName(name: string): string {
  const at = name.indexOf(":");
  return at < 0 ? name : name.slice(at + 1);
}

/** A tag's attributes by their names without prefixes, looked up only when asked. */
interface Attributes {
  get(name: string): string | undefined;
}

function attribute(raw: Record<string, string>, name: string): string | undefined {
  if (Object.hasOwn(raw, name)) return raw[name];
  for (const key in raw) if (!key.startsWith("xmlns") && localName(key) === name) return raw[key];
  return undefined;
}

/** Bytes of XML handed to the parser at a time. */
const XML_SLICE = 64 * 1024;

interface XmlHandlers {
  open(name: string, attributes: Attributes): void;
  close?(name: string): void;
  text?(text: string): void;
}

/**
 * One part through sax, names without their prefixes. Its own limits refuse a tag
 * with more than XLSX_MAX_ATTRIBUTES attributes, as each arrives, and nesting past
 * XLSX_MAX_DEPTH; sax refuses any single token (a comment, an attribute value, a
 * name) over 64 KiB. Malformed XML throws, so a cut-off sheet never reads as a short one.
 */
function readXml(bytes: Uint8Array, on: XmlHandlers): void {
  const parser = new SAXParser(true, { maxTagDepth: XLSX_MAX_DEPTH });
  let attributes = 0;
  parser.onerror = (err) => {
    if (err.message.includes("Max tag depth")) throw new Refused(`That .xlsx nests its tags more than ${XLSX_MAX_DEPTH} deep, which a spreadsheet app never writes. ${SAVE_AGAIN}.`);
    throw err;
  };
  parser.onopentagstart = () => {
    attributes = 0;
  };
  parser.onattribute = () => {
    if (++attributes > XLSX_MAX_ATTRIBUTES) {
      throw new Refused(`That .xlsx has a tag with more than ${XLSX_MAX_ATTRIBUTES} attributes, which a spreadsheet app never writes. ${SAVE_AGAIN}.`);
    }
  };
  parser.onopentag = (tag) => {
    const raw = tag.attributes;
    on.open(localName(tag.name), { get: (name) => attribute(raw, name) });
  };
  if (on.close) {
    const close = on.close;
    parser.onclosetag = (name) => close(localName(name));
  }
  // Text written as CDATA is text: some generator libraries write a cell's string that way.
  if (on.text) parser.ontext = parser.oncdata = on.text;
  // A slice at a time, so the part is never one string as long as itself.
  for (let at = 0; at < bytes.length; at += XML_SLICE) parser.write(bytes.subarray(at, at + XML_SLICE));
  parser.close();
}

/** `_x000D_` and the like: how a workbook writes a character XML cannot carry. */
function unescapeXlsx(s: string): string {
  return s.includes("_x") ? s.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))) : s;
}

/** Text inside `<t>` elements, runs (`<r>`) joined and phonetic hints (`<rPh>`) skipped: a shared or inline string. */
class StringReader {
  value = "";
  private inRun = false;
  private inHint = false;
  private piece: string | null = null;
  constructor(private readonly budget: TextBudget) {}
  open(name: string): void {
    if (name === "r") this.inRun = true;
    else if (name === "rPh") this.inHint = true;
    else if (name === "t" && !this.inHint) this.piece = "";
  }
  close(name: string): void {
    if (name === "r") this.inRun = false;
    else if (name === "rPh") this.inHint = false;
    else if (name === "t" && this.piece !== null) {
      this.value = this.inRun ? this.value + this.piece : this.piece;
      this.piece = null;
    }
  }
  text(t: string): void {
    if (this.piece === null) return;
    this.budget.take(t.length);
    this.piece += t;
  }
}

const RELS = ["http://schemas.openxmlformats.org/officeDocument/2006/relationships/", "http://purl.oclc.org/ooxml/officeDocument/relationships/"];

/** A relationship's target as a part name: absolute from the package root, otherwise under `xl/`. */
const partPath = (target: string) => (target.startsWith("/") ? target.slice(1) : `xl/${target}`);

interface Workbook {
  sheet: string;
  sharedStrings: string;
  styles: string;
  epoch1904: boolean;
}

/** Where the first sheet, the shared strings and the styles are, and which epoch dates count from. */
function readWorkbook(parts: Map<string, Uint8Array>): Workbook {
  const book = parts.get("xl/workbook.xml");
  const rels = parts.get("xl/_rels/workbook.xml.rels");
  if (!book || !rels) throw new Error("not a workbook: xl/workbook.xml or its relationships are missing");
  let sheetId: string | undefined;
  let epoch1904: boolean | undefined;
  readXml(book, {
    open(name, a) {
      if (name === "workbookPr" && epoch1904 === undefined) epoch1904 = a.get("date1904") === "1" || a.get("date1904") === "true";
      else if (name === "sheet" && sheetId === undefined && a.get("name")) sheetId = a.get("id") ?? "";
    },
  });
  if (sheetId === undefined) throw new Error("the workbook lists no sheets");
  const found: Partial<Workbook> = {};
  readXml(rels, {
    open(name, a) {
      if (name !== "Relationship") return;
      const type = a.get("Type") ?? "";
      const target = a.get("Target") ?? "";
      const cut = type.lastIndexOf("/") + 1;
      const kind = RELS.includes(type.slice(0, cut)) ? type.slice(cut) : "";
      if (kind === "worksheet" && a.get("Id") === sheetId) found.sheet = partPath(target);
      else if (kind === "sharedStrings") found.sharedStrings = partPath(target);
      else if (kind === "styles") found.styles = partPath(target);
    },
  });
  if (!found.sheet) throw new Error("the workbook's first sheet has no part");
  const workbook = { sheet: found.sheet, sharedStrings: found.sharedStrings ?? "xl/sharedStrings.xml", styles: found.styles ?? "xl/styles.xml", epoch1904: epoch1904 ?? false };
  // Each part is read once: one 8 MB part named as the sheet, the text and the styles would be read three times.
  const read = ["xl/workbook.xml", "xl/_rels/workbook.xml.rels", workbook.sheet, workbook.sharedStrings, workbook.styles];
  if (new Set(read).size < read.length) throw new Refused(`That .xlsx names one part for more than one job, which a spreadsheet app never writes. ${SAVE_AGAIN}.`);
  return workbook;
}

function readSharedStrings(bytes: Uint8Array | undefined, budget: TextBudget): string[] {
  const strings: string[] = [];
  if (!bytes) return strings;
  let si: StringReader | null = null;
  readXml(bytes, {
    open(name) {
      if (name === "si") {
        if (strings.length >= XLSX_MAX_SHARED_STRINGS) {
          throw new Refused(`That workbook holds more than ${XLSX_MAX_SHARED_STRINGS.toLocaleString("en-US")} different pieces of text, which no patch sheet needs. ${SAVE_SMALLER}.`);
        }
        si = new StringReader(budget);
      } else si?.open(name);
    },
    close(name) {
      if (name === "si" && si) {
        strings.push(unescapeXlsx(si.value));
        si = null;
      } else si?.close(name);
    },
    text: (t) => si?.text(t),
  });
  return strings;
}

/** Each cell style's number format, by style index. */
function readStyles(bytes: Uint8Array | undefined): (NumberFormat | undefined)[] {
  if (!bytes) return [];
  const formats = new Map<number, NumberFormat>();
  const base: (NumberFormat | undefined)[] = [];
  const styles: { format?: NumberFormat; xfId?: number }[] = [];
  let section: "cellStyleXfs" | "cellXfs" | null = null;
  let count = 0;
  const counted = () => {
    if (++count > XLSX_MAX_STYLES) throw new Refused(`That workbook defines more than ${XLSX_MAX_STYLES.toLocaleString("en-US")} cell styles, the most Excel allows. ${SAVE_SMALLER}.`);
  };
  readXml(bytes, {
    open(name, a) {
      if (name === "numFmt") {
        counted();
        const id = Number(a.get("numFmtId"));
        formats.set(id, id >= 100 ? { id, template: unescapeXlsx(a.get("formatCode") ?? "") } : { id });
      } else if (name === "cellStyleXfs" || name === "cellXfs") {
        section = name;
      } else if (name === "xf" && section) {
        counted();
        const raw = a.get("numFmtId");
        const id = raw ? Number(raw) : undefined;
        if (section === "cellStyleXfs") base.push(id === undefined ? undefined : { id });
        else {
          const xfId = a.get("xfId");
          styles.push({ format: id === undefined ? undefined : (formats.get(id) ?? { id }), xfId: xfId ? Number(xfId) : undefined });
        }
      }
    },
    close(name) {
      if (name === section) section = null;
    },
  });
  // A cell style without a format of its own takes its base style's.
  return styles.map((s) => s.format ?? (s.xfId ? base[s.xfId] : undefined));
}

/** `CV12` as [row 12, column 100]; null for anything else. */
function cellAddress(ref: string): [number, number] | null {
  let column = 0;
  let i = 0;
  for (; i < ref.length && i < 3; i++) {
    const c = ref.charCodeAt(i);
    if (c < 65 || c > 90) break;
    column = column * 26 + c - 64;
  }
  if (i === 0 || i === ref.length || ref.length - i > 7 || ref[i] === "0") return null;
  let row = 0;
  for (; i < ref.length; i++) {
    const c = ref.charCodeAt(i);
    if (c < 48 || c > 57) return null;
    row = row * 10 + c - 48;
  }
  return [row, column];
}

/** An Excel serial date as a JS timestamp (read-excel-file's parseExcelTimestamp). */
function excelTimestamp(serial: number, epoch1904: boolean): number {
  const DAY = 24 * 60 * 60 * 1000;
  const days = serial + (epoch1904 ? 1 + 1 + 4 * 365 : 0);
  return Math.round((days - 1 - (days >= 60 ? 1 : 0) - (70 * 365 + 17)) * DAY);
}

/** A `t="d"` cell's ISO text as a Date (read-excel-file's parseDateString). */
function isoDate(text: string, epoch1904: boolean): Date {
  const time = /^(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?$/.exec(text);
  if (time) {
    const [h, m, s, frac] = [Number(time[1]), Number(time[2]), time[3] ? Number(time[3]) : 0, time[4] ? Number(time[4]) : 0];
    if (h > 23 || m > 59 || s > 59) return new Date(Infinity);
    return new Date(excelTimestamp((h * 3600 + m * 60 + s + frac) / 86400, epoch1904));
  }
  return new Date(/^\d{4}-\d{2}-\d{2}T[\d:.]+$/.test(text) ? `${text}Z` : text);
}

type CellValue = string | number | boolean | Date;

/** A `<c>` as read: its type (`n` when it names none), style, `<v>` text and inline string. */
interface CellXml {
  r?: string;
  t: string;
  s?: string;
  v?: string;
  inline?: string;
}

interface SheetContext {
  strings: string[];
  styles: (NumberFormat | undefined)[];
  epoch1904: boolean;
  dateCache: Map<number, boolean>;
}

/**
 * A cell's value, or null for an empty one, as read-excel-file reads it; a value it
 * cannot read throws, as that reader did.
 */
function cellValue({ t, s, v, inline }: CellXml, [row, col]: [number, number], ctx: SheetContext): CellValue | null {
  const invalid = (why: string) => new Error(`<c/> at row ${row}, col ${col}: ${why}`);
  const str = (x: string) => x.trim() || null;
  switch (t) {
    case "str":
      return v ? str(unescapeXlsx(v)) : null;
    case "inlineStr":
      return inline === undefined ? null : str(inline);
    case "s": {
      if (!v) return null;
      const shared = ctx.strings[Number(v)];
      if (shared === undefined) throw invalid("VALUE_INVALID");
      return str(shared);
    }
    case "b":
      if (!v) return null;
      if (v === "1" || v === "true") return true;
      if (v === "0" || v === "false") return false;
      throw invalid("VALUE_INVALID");
    case "e":
      return null;
    case "d": {
      if (!v) return null;
      const date = isoDate(v, ctx.epoch1904);
      if (isNaN(date.valueOf())) throw invalid("VALUE_INVALID");
      return date;
    }
    case "n": {
      if (!v) return null;
      if (s) {
        const index = Number(s);
        if (!Number.isInteger(index) || index < 0 || index >= ctx.styles.length) throw invalid("FORMAT_INVALID");
        if (isDateFormat(ctx.styles[index], ctx.dateCache)) {
          const serial = Number(v);
          if (isNaN(serial)) throw invalid("VALUE_INVALID");
          return new Date(excelTimestamp(serial, ctx.epoch1904));
        }
      }
      const n = Number(v);
      if (isNaN(n)) throw invalid("VALUE_INVALID");
      return n;
    }
    default:
      throw invalid("TYPE_INVALID");
  }
}

interface Sheet {
  /** Rows holding something, in order, each its cells holding something as [column, value]. */
  rows: [number, CellValue][][];
  /** The farthest column holding something. */
  width: number;
}

/**
 * The sheet's cells holding something, sparse. Positions are read as read-excel-file
 * read them: a row or cell with no `r` is the one after the last, a cell lands in the
 * row element it sits in, and rows and cells out of order throw. Each cell holding
 * something is checked against the reach limits as it closes, and counted: a row
 * element may hold cells whose own references name later rows (`<row r="1">` holding
 * A2 to A300000 reaches only row 1 and column A), so the reach alone does not bound
 * what is kept. Nothing kept passes XLSX_MAX_CELLS.
 */
function readSheet(bytes: Uint8Array, ctx: SheetContext, budget: TextBudget): Sheet {
  const rows: [number, CellValue][][] = [];
  let inData = false;
  let lastRow = 0;
  let row: [number, CellValue][] | null = null;
  let rowNumber = 0;
  let prev: [number, number] = [0, 0];
  let maxRow = 0;
  let maxCol = 0;
  let kept = 0;
  let cell: CellXml | null = null;
  let v: string | null = null;
  let inline: StringReader | null = null;

  const closeCell = () => {
    if (!cell || !row) throw new Error("a cell outside a row");
    let at: [number, number];
    if (cell.r !== undefined) {
      const parsed = cellAddress(cell.r);
      if (!parsed) throw new Refused(`That sheet has a cell reference the import cannot read ("${cell.r.slice(0, 20)}"). ${SAVE_AGAIN}.`);
      at = parsed;
    } else {
      if (!rowNumber) rowNumber = lastRow + 1;
      at = [rowNumber, prev[0] === rowNumber ? prev[1] + 1 : 1];
    }
    if (at[0] < prev[0] || (at[0] === prev[0] && at[1] <= prev[1])) throw new Error(`out-of-place cell at row ${at[0]} col ${at[1]}`);
    prev = at;
    if (!rowNumber) rowNumber = at[0];
    const value = cellValue(cell, at, ctx);
    if (value !== null) {
      maxRow = Math.max(maxRow, rowNumber);
      maxCol = Math.max(maxCol, at[1]);
      if (maxRow > XLSX_MAX_ROWS || maxCol > XLSX_MAX_COLUMNS || maxRow * maxCol > XLSX_MAX_CELLS) {
        throw new Refused(
          `The import reads at most ${XLSX_MAX_ROWS.toLocaleString("en-US")} rows, ${XLSX_MAX_COLUMNS} columns and ${XLSX_MAX_CELLS.toLocaleString("en-US")} cells, and the sheet reaches column ${columnName(maxCol)}, row ${maxRow}. If that is a stray cell past your data, ${TRIM}.`,
        );
      }
      if (++kept > XLSX_MAX_CELLS) {
        throw new Refused(`That sheet holds more than ${XLSX_MAX_CELLS.toLocaleString("en-US")} cells with something in them, the most the import reads. ${SAVE_AGAIN}.`);
      }
      row.push([at[1], value]);
    }
    cell = null;
  };

  readXml(bytes, {
    open(name, a) {
      if (name === "sheetData") inData = true;
      else if (!inData) return;
      else if (name === "row") {
        const r = a.get("r");
        if (r !== undefined) {
          const n = cellAddress(`A${r}`);
          if (!n) throw new Refused(`That sheet has a row number the import cannot read ("${r.slice(0, 20)}"). ${SAVE_AGAIN}.`);
          rowNumber = n[0];
        } else rowNumber = 0;
        row = [];
      } else if (name === "c") {
        cell = { r: a.get("r"), t: a.get("t") || "n", s: a.get("s") };
      } else if (cell) {
        if (name === "v") v = "";
        else if (name === "is") inline = new StringReader(budget);
        else inline?.open(name);
      }
    },
    close(name) {
      if (!inData) return;
      if (name === "sheetData") inData = false;
      else if (name === "row" && row) {
        if (rowNumber && rowNumber <= lastRow) throw new Error(`out-of-place row ${rowNumber} after row ${lastRow}`);
        lastRow = rowNumber || lastRow + 1;
        if (row.length) rows.push(row);
        row = null;
        rowNumber = 0;
      } else if (name === "c") closeCell();
      else if (cell && name === "v" && v !== null) {
        cell.v = v;
        v = null;
      } else if (cell && name === "is" && inline) {
        cell.inline = unescapeXlsx(inline.value);
        inline = null;
      } else inline?.close(name);
    },
    text(t) {
      if (v !== null) {
        budget.take(t.length);
        v += t;
      } else inline?.text(t);
    },
  });
  return { rows, width: maxCol };
}

/** A read cell as text. A date reads as YYYY-MM-DD rather than a locale string, since a patch sheet column is matched by text. */
function cellText(v: CellValue): string {
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v);
}

export async function parseXlsx(base64: string): Promise<{ headers: string[]; rows: string[][] }> {
  const file = Buffer.from(base64, "base64");
  if (file.length > XLSX_MAX_BYTES) {
    throw new Refused(`That .xlsx is ${formatBytes(file.length)}, over the ${formatBytes(XLSX_MAX_BYTES, { whole: true })} the import reads. ${SAVE_SMALLER}.`);
  }
  let parts: Map<string, Uint8Array>;
  try {
    // Only XML parts are kept; anything else (images, printer settings) is inflated and counted, never held.
    parts = unzipToMemory(file, XLSX_UNZIP_LIMITS, (name) => name.endsWith(".xml") || name.endsWith(".xml.rels"));
  } catch (err) {
    throw err instanceof ZipLimitError ? zipRefusal(err) : err;
  }
  const book = readWorkbook(parts);
  const budget = new TextBudget();
  const ctx: SheetContext = { strings: readSharedStrings(parts.get(book.sharedStrings), budget), styles: readStyles(parts.get(book.styles)), epoch1904: book.epoch1904, dateCache: new Map() };
  const sheetPart = parts.get(book.sheet);
  if (!sheetPart) throw new Error(`the workbook's first sheet (${book.sheet.slice(0, 80)}) is missing`);
  const sheet = readSheet(sheetPart, ctx, budget);

  // Every kept row holds something, so none is blank. The reply is counted on its own:
  // one shared string named by every cell is kept once and answered many times.
  let text = 0;
  const all = sheet.rows.map((cells) => {
    const out = Array.from({ length: sheet.width }, () => "");
    for (const [col, value] of cells) {
      const t = cellText(value);
      text += t.length;
      if (text > XLSX_MAX_TEXT) throw tooMuchText();
      out[col - 1] = t;
    }
    return out;
  });
  const headers = (all.shift() ?? []).map((h) => h.trim());
  return { headers, rows: all };
}
