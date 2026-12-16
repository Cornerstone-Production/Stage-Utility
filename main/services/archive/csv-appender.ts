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

import { encodeRow, parseRows } from "../csv.js";

/** Guard against an unbounded scan if a directory somehow fills with rolled files. */
export const MAX_ROLL = 1000;

export class CsvAppender {
  private chain: Promise<void> = Promise.resolve();
  private activeHeaders: string[] | null = null;
  private activeFile: string | null = null;
  /** Files this appender could not read or append to. Not tried again until
   *  the server restarts: one that fails on every row would log on every row. */
  private passedOver = new Set<string>();

  constructor(
    private readonly dir: string,
    private readonly base: string,
  ) {}

  /** Queue a row. Resolves when it has landed; never rejects. */
  append(headers: string[], row: (string | number | null)[]): Promise<void> {
    this.chain = this.chain.then(() => this.write(headers, row)).catch((err: unknown) => {
      console.error(`[archive] ${this.base}: ${scrubCause(errorMessage(err))}`);
    });
    return this.chain;
  }

  /** Resolves when every queued append has landed. */
  settled(): Promise<void> {
    return this.chain;
  }

  private async write(headers: string[], row: (string | number | null)[]): Promise<void> {
    if (!this.activeHeaders || !sameColumns(this.activeHeaders, headers)) await this.open(headers);
    const file = this.activeFile as string;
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
      let existing: string[] | null;
      try {
        existing = await readHeader(path.join(this.dir, name));
      } catch (err) {
        // Passed over only when the file is there and the failure is about it.
        // Passing over a name with no file walked every name to the roll limit
        // on a folder-wide failure, ending the archive until a restart; one
        // for a machine failure (EMFILE) rolled the file on every blip.
        if (notAboutTheFile(err) || !(await isThere(path.join(this.dir, name)))) throw err;
        this.passOver(name, err, "could not be read");
        continue;
      }
      if (existing == null) {
        await fs.appendFile(path.join(this.dir, name), encodeRow(headers), "utf8");
      } else if (!sameColumns(existing, headers)) {
        continue; // a different column set lives here — try the next
      }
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

/** The header row of an existing file, or null when it does not exist or is empty
 *  (a file holding only a partial first write has no complete row yet). Throws
 *  for a file that is there and cannot be read. */
async function readHeader(file: string): Promise<string[] | null> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
  return parseRows(text)[0] ?? null;
}
