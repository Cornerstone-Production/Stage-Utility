// xlsx-crafted.ts — uploads that once cost the patch importer gigabytes, built in memory.
//
// Each is small on the wire. `lyingLocalHeader` and `unlistedEntry` lie to a reader that trusts
// the zip's central directory; `farCell` is an honest workbook whose one stray cell sits far
// past its data; `withTail` plants anything else in an ordinary sheet. Used by the importer's
// tests, which run them in a child process under a heap cap and a time limit, so a regression
// fails the test instead of taking the machine down.

import * as zlib from "node:zlib";

import { unzipSync, zipSync } from "fflate";
import writeXlsxFile from "write-excel-file/node";

const MiB = 1024 * 1024;

function localHeader(name: Buffer, method: number, flags: number, crc: number, packed: number, size: number): Buffer {
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(flags, 6);
  h.writeUInt16LE(method, 8);
  h.writeUInt32LE(crc, 14);
  h.writeUInt32LE(packed, 18);
  h.writeUInt32LE(size, 22);
  h.writeUInt16LE(name.length, 26);
  return Buffer.concat([h, name]);
}

function centralHeader(name: Buffer, method: number, crc: number, packed: number, size: number, offset: number): Buffer {
  const h = Buffer.alloc(46);
  h.writeUInt32LE(0x02014b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(20, 6);
  h.writeUInt16LE(method, 10);
  h.writeUInt32LE(crc, 16);
  h.writeUInt32LE(packed, 20);
  h.writeUInt32LE(size, 24);
  h.writeUInt16LE(name.length, 28);
  h.writeUInt32LE(offset, 42);
  return Buffer.concat([h, name]);
}

function endOfDirectory(entries: number, dirSize: number, dirOffset: number): Buffer {
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(entries, 8);
  e.writeUInt16LE(entries, 10);
  e.writeUInt32LE(dirSize, 12);
  e.writeUInt32LE(dirOffset, 16);
  return e;
}

/** One deflated entry whose directory says it inflates to 4 bytes and whose local header says `claimMiB` MiB. */
export function lyingLocalHeader(claimMiB: number): Buffer {
  const name = Buffer.from("xl/a.xml");
  const body = Buffer.from("<a/>");
  const packed = zlib.deflateRawSync(body);
  const crc = zlib.crc32(body);
  const local = Buffer.concat([localHeader(name, 8, 0, crc, packed.length, claimMiB * MiB), packed]);
  const dir = centralHeader(name, 8, crc, packed.length, body.length, 0);
  return Buffer.concat([local, dir, endOfDirectory(1, dir.length, local.length)]);
}

/**
 * A deflated entry of `inflatesMiB` MiB of zeros, its sizes after its data (flag 0x08), that the
 * directory does not list; then a 4-byte entry it does.
 */
export function unlistedEntry(inflatesMiB: number): Buffer {
  const hidden = Buffer.from("xl/hidden.xml");
  const zeros = Buffer.alloc(inflatesMiB * MiB);
  const packed = zlib.deflateRawSync(zeros, { level: 9 });
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50, 0);
  descriptor.writeUInt32LE(zlib.crc32(zeros), 4);
  descriptor.writeUInt32LE(packed.length, 8);
  descriptor.writeUInt32LE(zeros.length, 12);
  const first = Buffer.concat([localHeader(hidden, 8, 0x08, 0, 0, 0), packed, descriptor]);
  const name = Buffer.from("xl/a.xml");
  const body = Buffer.from("<a/>");
  const crc = zlib.crc32(body);
  const listed = Buffer.concat([localHeader(name, 0, 0, crc, body.length, body.length), body]);
  const dir = centralHeader(name, 0, crc, body.length, body.length, first.length);
  return Buffer.concat([first, listed, dir, endOfDirectory(1, dir.length, first.length + listed.length)]);
}

/** A patch-like workbook, as write-excel-file writes it: `rows` rows of `columns` cells. */
export async function workbook(rows: number, columns: number): Promise<Buffer> {
  const data = Array.from({ length: rows }, (_, r) => Array.from({ length: columns }, (_, c) => ({ value: r === 0 ? `Head ${c + 1}` : `r${r}c${c}` })));
  return writeXlsxFile(data).toBuffer();
}

/**
 * `book` with its first sheet's XML passed through `edit`: the way to plant a stray cell, a row
 * with no `r`, or a reference spelled oddly, in an otherwise ordinary workbook.
 */
export function editSheet(book: Buffer, edit: (xml: string) => string, part = "xl/worksheets/sheet1.xml"): Buffer {
  const parts = unzipSync(book);
  const xml = parts[part];
  if (!xml) throw new Error(`no ${part} in the workbook`);
  parts[part] = new TextEncoder().encode(edit(new TextDecoder().decode(xml)));
  return Buffer.from(zipSync(parts));
}

/** A `rows` by `columns` workbook with `tail` added to its first sheet just before `</sheetData>`. */
export async function withTail(tail: string, rows = 3, columns = 3): Promise<Buffer> {
  return editSheet(await workbook(rows, columns), (xml) => xml.replace("</sheetData>", `${tail}</sheetData>`));
}

/** A small workbook with one more cell, holding 1, at `ref` (row `row`). A few KB. */
export function farCell(ref: string, row: number): Promise<Buffer> {
  return withTail(`<row r="${row}"><c r="${ref}"><v>1</v></c></row>`);
}
