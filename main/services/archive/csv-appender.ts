// csv-appender.ts — append-only writer for one source within one service.
//
// Three rules: every write chains onto the last (appendFile does not serialise
// concurrent appends, and a spliced line is a corrupt row); a changed column set
// rolls to `base.N.csv` rather than widening a file in place, and every file goes
// in the manifest; a file that cannot be read or appended is passed over to the
// next roll and left untouched. Never rejects: the recorders run on the live tick.

import { errnoCode, errorMessage, isNotFound } from "../errors.js";
import { scrub, scrubCause } from "../scrub.js";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { completeRowsEnd, encodeRow, parseRows } from "../csv.js";

/** Guard against an unbounded scan if a directory somehow fills with rolled files. */
export const MAX_ROLL = 1000;

/** A write out this long is said: a slow card answers in seconds. */
const UNANSWERED_MS = 30_000;

export class CsvAppender {
  private chain: Promise<void> = Promise.resolve();
  private activeHeaders: string[] | null = null;
  private activeFile: string | null = null;
  /** Files this appender could not read or append to. Not tried again until
   *  the server restarts: one that fails on every row would log on every row. */
  private passedOver = new Set<string>();
  /** The file the write under way is about, which is not `activeFile` while one is being opened. */
  private touching: string;
  /** The file whose write has been out for UNANSWERED_MS and is still out; null when there is none. */
  unanswered: string | null = null;

  constructor(
    private readonly dir: string,
    private readonly base: string,
    /** Says a row was lost, and why, already scrubbed. For a caller whose log lines carry another tag. */
    private readonly lost: (why: string) => void = (why) => console.error(`[archive] ${base}: ${why}`),
    /** What the lines about an unanswered write start with. */
    private readonly tag = `[archive] ${path.basename(dir)}:`,
  ) {
    this.touching = `${base}.csv`;
  }

  /**
   * Queue a row. Resolves true once it has landed, false when it could not be
   * written (said here); never rejects. The way out counts a row as written
   * only on true (sample-archive.ts settleForExit).
   */
  append(headers: string[], row: (string | number | null)[]): Promise<boolean> {
    const landed = this.chain
      .then(() => this.timedWrite(headers, row))
      .then(
        () => true,
        (err: unknown) => {
          this.lost(scrubCause(errorMessage(err)));
          return false;
        },
      );
    this.chain = landed.then(() => undefined);
    return landed;
  }

  /** Resolves when every queued append has landed. */
  settled(): Promise<void> {
    return this.chain;
  }

  /**
   * One row's write, said once if it is out for UNANSWERED_MS and once more when
   * it answers. Only said: nothing here gives up on it, so the rows behind it
   * wait and no second write reaches its file. Timed from when it is handed to
   * the disk, so a long queue on a slow disk that answers is not taken for one.
   */
  private async timedWrite(headers: string[], row: (string | number | null)[]): Promise<void> {
    const since = Date.now();
    const timer = setTimeout(() => {
      this.unanswered = this.touching;
      console.warn(
        `${scrub(this.tag)} a write to ${scrub(this.unanswered)} has not answered for ${UNANSWERED_MS / 1000} s. ` +
          "Its rows wait in memory; nothing else writes that file. Check the disk, and do not restart the server until it answers: a restart waits on the same file.",
      );
    }, UNANSWERED_MS);
    timer.unref();
    try {
      await this.write(headers, row);
    } finally {
      clearTimeout(timer);
      if (this.unanswered) {
        console.log(`${scrub(this.tag)} the write to ${scrub(this.unanswered)} answered after ${scrub(Math.round((Date.now() - since) / 1000))} s.`);
        this.unanswered = null;
      }
    }
  }

  private async write(headers: string[], row: (string | number | null)[]): Promise<void> {
    if (!this.activeHeaders || !sameColumns(this.activeHeaders, headers)) await this.open(headers);
    const file = this.activeFile as string;
    this.touching = file;
    try {
      await fs.appendFile(path.join(this.dir, file), encodeRow(row), "utf8");
    } catch (err) {
      // The file this service has been appending to stopped taking rows. The
      // same row goes into the next file rather than every row after it being
      // lost; if that fails too, the chain logs it. Not for a failure of the
      // machine rather than the file: that row is lost, and the next tries
      // this file again.
      if (notAboutTheFile(err)) throw err;
      this.passOver(file, err, "could not be appended to");
      await this.open(headers);
      await fs.appendFile(path.join(this.dir, this.activeFile as string), encodeRow(row), "utf8");
    }
  }

  private passOver(name: string, err: unknown, what: string): void {
    this.passedOver.add(name);
    this.activeHeaders = null;
    this.activeFile = null;
    console.error(
      `[archive] ${path.basename(this.dir)}/${name} ${what} (${scrub(errnoCode(err) ?? errorMessage(err))}). ` +
        `Recording ${this.base} into the next file beside it, and leaving this one as it is.`,
    );
  }

  /**
   * Cut an interrupted write's partial line off the end of a file about to be
   * appended to. Left there, the next row is glued onto it: a torn first write
   * `at,d` took the header to make `at,dat,db,…`, a header that matches no
   * column set, and a torn row took the next row's cells. parseRows already
   * reads past the partial, so nothing a reader saw is lost.
   */
  private async dropTornLine(file: string, name: string, head: FileHead): Promise<void> {
    await fs.truncate(file, head.completeBytes);
    console.warn(
      `[archive] ${scrub(`${path.basename(this.dir)}/${name}`)}: dropped ${scrub(head.tornBytes)} byte(s) of a line ` +
        "an interrupted write left incomplete, before appending to it.",
    );
  }

  /**
   * Point at the file these headers belong in.
   *
   * Walks `spl.csv`, `spl.2.csv`, … and takes the first that either does not exist
   * (creating it with the header) or already carries exactly this header. That one
   * rule covers a fresh start, a restart mid-service resuming its file, and a
   * restart after a roll resuming the rolled file rather than making another.
   */
  private async open(headers: string[]): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    for (let i = 1; i <= MAX_ROLL; i++) {
      const name = i === 1 ? `${this.base}.csv` : `${this.base}.${i}.csv`;
      if (this.passedOver.has(name)) continue;
      this.touching = name;
      const file = path.join(this.dir, name);
      let existing: FileHead | null;
      try {
        existing = await readHead(file);
      } catch (err) {
        // Passed over only when the file is there and the failure is about it.
        // Passing over a name with no file walked every name to the roll limit
        // on a folder-wide failure, ending the archive until a restart; one
        // for a machine failure (EMFILE) rolled the file on every blip.
        if (notAboutTheFile(err) || !(await isThere(file))) throw err;
        this.passOver(name, err, "could not be read");
        continue;
      }
      if (existing?.header && !sameColumns(existing.header, headers)) continue; // a different column set lives here — try the next
      if (existing && existing.tornBytes > 0) await this.dropTornLine(file, name, existing);
      if (!existing?.header) await fs.appendFile(file, encodeRow(headers), "utf8");
      this.activeHeaders = headers;
      this.activeFile = name;
      return;
    }
    throw new Error(`${this.base}: more than ${MAX_ROLL} rolled files`);
  }
}

/** A failure of the machine rather than of one file: out of file handles,
 *  memory or space. Rolling to another file does not help, and passing a file
 *  over for one would roll it on every blip. */
function notAboutTheFile(err: unknown): boolean {
  return ["EMFILE", "ENFILE", "ENOMEM", "ENOSPC", "EAGAIN"].includes(errnoCode(err) ?? "");
}

/** Whether something is at this path. False when that cannot be told either. */
async function isThere(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch {
    return false;
  }
}

function sameColumns(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** What open() needs from a file already there. */
interface FileHead {
  /** The first complete row, or null when there is none yet: an empty file, or
   *  one holding only a partial first write. */
  header: string[] | null;
  /** Bytes up to the end of the last complete row. */
  completeBytes: number;
  /** Bytes after it: a line an interrupted write left without its terminator. */
  tornBytes: number;
}

/** The head of an existing file, or null when there is no file. Throws for a
 *  file that is there and cannot be read. */
async function readHead(file: string): Promise<FileHead | null> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
  const end = completeRowsEnd(text);
  const completeBytes = Buffer.byteLength(text.slice(0, end), "utf8");
  return {
    header: parseRows(text.slice(0, end))[0] ?? null,
    completeBytes,
    tornBytes: Buffer.byteLength(text, "utf8") - completeBytes,
  };
}
