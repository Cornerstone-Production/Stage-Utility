// One reading a minute of each watched Resi device, kept 30 days in resi-history/.
//
// A file a day, named by its UTC date, appended to as each reading is taken: the
// archive's appender and reader, so a restart carries on in the day's file and a line
// a power cut tore is dropped. A device is its id and its numbers. No name, address or
// event is kept.

import * as path from "node:path";
import type { ResiDevice, ResiHistoryDTO, ResiSample } from "../types/resi.js";
import { getUserDataPath } from "./app-paths.js";
import { readableStamp, readArchiveRows, rowsByTime, type ArchiveRow } from "./archive/archive-rows.js";
import { CsvAppender } from "./archive/csv-appender.js";
import { pruneCacheDir } from "./cache-prune.js";
import { StoreReadError } from "./data-store.js";
import { plural } from "./plural.js";
import { OutageLog } from "./repeat-log.js";
import { scrub } from "./scrub.js";
import { registerStore } from "./store-registry.js";

export const RESI_SAMPLE_MS = 60_000;
export const RESI_HISTORY_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;

const READINGS = ["mbps", "cpu", "tempC", "memUsed", "memTotal", "bufferSec", "inputPresent", "channels"] as const;
const HEADERS = ["at", "device", ...READINGS];

// Never one file, so there is no older one to find: the name is only what a backup refuses.
registerStore({ filename: "resi-history.json", classification: "runtime", kind: "directory" });

const historyDir = (): string => path.join(getUserDataPath(), "resi-history");
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export class ResiHistoryStore {
  private recording = false;
  private lastAt = 0;
  private readonly outages = new OutageLog();
  /** Every row asked for so far has landed or been said. */
  private written: Promise<unknown> = Promise.resolve();
  private file: { day: string; rows: CsvAppender } | null = null;

  /** Whether something is live or playing. */
  setRecording(on: boolean): void {
    if (on === this.recording) return;
    this.recording = on;
    console.log(on ? "[resi] history: recording, one reading a minute" : "[resi] history: recording stopped");
  }

  /** A minute has passed since the last reading kept. Either way: a clock set back does not stop the recording until it catches up. */
  due(now = Date.now()): boolean {
    return this.recording && Math.abs(now - this.lastAt) >= RESI_SAMPLE_MS;
  }

  /** How long until the next reading, for a poll that takes this one if it is due. */
  nextIn(now = Date.now()): number {
    return this.due(now) ? RESI_SAMPLE_MS : RESI_SAMPLE_MS - Math.abs(now - this.lastAt);
  }

  record(devices: readonly ResiDevice[], now: number): void {
    if (!this.due(now)) return;
    this.lastAt = now;
    const day = dayOf(now);
    if (this.file?.day !== day) this.file = { day, rows: new CsvAppender(historyDir(), day, (why) => this.lost(why), "[resi] history:") };
    const { rows } = this.file;
    for (const device of devices) {
      const cells = cellsOf(device);
      // Nothing was read: a gap, not a row of blanks.
      if (cells.some((c) => c !== null)) void rows.append(HEADERS, [new Date(now).toISOString(), device.id, ...cells]).then((saved) => saved && this.saved());
    }
    this.written = Promise.all([this.written, rows.settled()]).then(() => undefined);
  }

  private lost(why: string): void {
    this.outages.fail("save", "save", Date.now(), (note) => console.error(`[resi] history: a reading could not be saved (${scrub(why)})${note}`));
  }

  private saved(): void {
    this.outages.ok("save", Date.now(), (note) => console.log(`[resi] history: readings are being saved again${note}`));
  }

  /** The last `minutes`, oldest first. A day whose file will not read is named rather than failing the rest. */
  async read(minutes: number, now = Date.now()): Promise<ResiHistoryDTO> {
    await this.written;
    const from = now - minutes * 60_000;
    const samples = new Map<string, ResiSample[]>();
    const unreadable: string[] = [];
    for (let at = Date.parse(dayOf(from)); at <= now; at += DAY_MS) {
      let rows: ArchiveRow[];
      try {
        rows = (await readArchiveRows(historyDir(), dayOf(at))) ?? [];
      } catch (err) {
        if (!(err instanceof StoreReadError)) throw err;
        unreadable.push(dayOf(at));
        continue;
      }
      for (const row of rowsByTime(rows)) {
        const stamp = readableStamp(row.at);
        if (stamp === null || !row.device || Date.parse(stamp) < from) continue;
        const list = samples.get(row.device);
        if (list) list.push(sampleOf(stamp, row));
        else samples.set(row.device, [sampleOf(stamp, row)]);
      }
    }
    return { sampleSec: RESI_SAMPLE_MS / 1000, devices: [...samples].map(([id, list]) => ({ id, samples: list })), unreadable };
  }
}

/** A device's readings, in the order of READINGS. */
function cellsOf(d: ResiDevice): (number | null)[] {
  const channels = d.stream?.audio?.channels ?? null;
  if (d.kind === "decoder") return [d.mbps, null, null, null, null, d.bufferSec, null, channels];
  return [d.mbps, d.cpu, d.tempC, d.memUsed, d.memTotal, null, d.inputPresent === null ? null : Number(d.inputPresent), channels];
}

function sampleOf(at: string, row: ArchiveRow): ResiSample {
  const num = (key: (typeof READINGS)[number]): number | null => (row[key] && Number.isFinite(Number(row[key])) ? Number(row[key]) : null);
  const input = num("inputPresent");
  return {
    at,
    mbps: num("mbps"),
    cpu: num("cpu"),
    tempC: num("tempC"),
    memUsed: num("memUsed"),
    memTotal: num("memTotal"),
    bufferSec: num("bufferSec"),
    inputPresent: input === null ? null : input === 1,
    channels: num("channels"),
  };
}

/** A day goes once its last reading is past the limit. The daily disk-cache prune, by age alone: no size makes a day go early. */
export async function pruneResiHistory(): Promise<void> {
  const { removed } = await pruneCacheDir(historyDir(), { label: "Resi history", maxAgeMs: RESI_HISTORY_DAYS * DAY_MS, maxBytes: Infinity });
  if (removed) console.log(`[resi] history: removed ${scrub(plural(removed, "day"))} past ${RESI_HISTORY_DAYS} days old`);
}

export const resiHistory = new ResiHistoryStore();
