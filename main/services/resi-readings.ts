// Resi's encoder, input and decoder answers, as typed readings.
//
// The API is undocumented, so nothing about a field's type is assumed: what is not
// the shape a live session was seen to receive is a null reading, never a throw.
// Only the named readings leave here. The answers also hold the unit's addresses,
// MACs and serial number, which must not reach a page, a file or a log.

import { fitOneLine, isRecord } from "../types/is-record.js";
import type { ResiDecoderDevice, ResiEncoderDevice } from "../types/resi.js";

const TEXT_MAX = 120;

const record = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown): string | null => (typeof v === "string" ? fitOneLine(v, TEXT_MAX) || null : null);
const amount = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
/** Raw tool output: a list of lines. */
const lines = (v: unknown): string[] => list(v).flatMap((l) => (typeof l === "string" ? l.split("\n") : []));

/** 60000/1001 as 59.94, 30/1 as 30. */
export function frameRate(v: string | null): number | null {
  const m = /^(\d{1,9})(?:\/(\d{1,9}))?$/.exec(v ?? "");
  const fps = m ? Number(m[1]) / Number(m[2] ?? 1) : NaN;
  return Number.isFinite(fps) && fps > 0 ? Math.round(fps * 100) / 100 : null;
}

export type ResiTelemetry = Pick<ResiEncoderDevice, "input" | "mbps" | "cpu" | "tempC" | "memUsed" | "memTotal" | "linkUp" | "version"> & {
  name: string | null;
  eventId: string | null;
};

export function readTelemetry(raw: unknown): ResiTelemetry {
  const r = record(raw);
  const memTotal = amount(r.totalMemory);
  const free = amount(r.freeMemory);
  const links = list(r.nics).map((n) => record(n).up).filter((up) => typeof up === "boolean");
  return {
    name: text(r.encoderName),
    eventId: text(r.currentEventId),
    input: text(r.videoInputSource),
    mbps: amount(r.averageBandwidth),
    cpu: cpuUse(lines(r.cpuData)),
    tempC: temperature(lines(r.sensorData)),
    memUsed: memTotal !== null && free !== null && free <= memTotal ? memTotal - free : null,
    memTotal,
    linkUp: links.length ? links.includes(true) : null,
    version: text(r.encoderVersion),
  };
}

/** 100 less the idle column of mpstat's row for all processors. The column is found from its heading: a time of day in front shifts both alike. */
function cpuUse(table: string[]): number | null {
  let idleAt = -1;
  let use: number | null = null;
  for (const line of table) {
    const cells = line.trim().split(/\s+/);
    if (cells.includes("%idle")) idleAt = cells.length - cells.indexOf("%idle");
    else if (idleAt > 0 && cells.includes("all")) {
      const idle = Number(cells[cells.length - idleAt]);
      if (idle >= 0 && idle <= 100) use = Math.round((100 - idle) * 10) / 10;
    }
  }
  return use;
}

/** The processor package where the unit has that sensor; an older one reports temp1. */
function temperature(sensors: string[]): number | null {
  for (const label of ["Package id", "temp1"]) {
    const line = sensors.find((l) => l.trimStart().startsWith(label));
    const m = /:\s{0,20}([+-]?\d{1,3}(?:\.\d{1,2})?)°C/.exec(line ?? "");
    if (m) return Number(m[1]);
  }
  return null;
}

export interface ResiInputs {
  reportedAt: string | null;
  /** False only when every card says there is nothing on it: Resi does not say which card is in use. */
  present: boolean | null;
  format: string | null;
}

export function readInputs(raw: unknown): ResiInputs {
  const r = record(raw);
  const formats = list(r.captureCardList).flatMap((card) => list(record(card).formats)).map(record);
  const live = formats.find((f) => f.available === true);
  return {
    reportedAt: text(r.lastUpdate),
    present: live ? true : formats.length && formats.every((f) => f.available === false) ? false : null,
    format: inputFormat(text(live?.description)),
  };
}

/** "1920x1080 at 60000/1001 fps (progressive)" as 1080p59.94. Anything else as Resi wrote it. */
function inputFormat(description: string | null): string | null {
  const m = /^\d{1,5}x(\d{1,5}) at ([\d/]{1,20}) fps \((progressive|interlaced)\)$/.exec(description ?? "");
  const fps = m ? frameRate(m[2]!) : null;
  return m && fps !== null ? `${m[1]}${m[3]![0]}${fps}` : description;
}

/** One row of the account's encoder list. */
export function readEncoder(raw: unknown): { id: string; name: string } | null {
  const r = record(raw);
  const id = text(r.uuid);
  return id ? { id, name: text(r.name) ?? "" } : null;
}

export type ResiDecoderReading = Omit<ResiDecoderDevice, "kind" | "name" | "site" | "stream" | "problems"> & { name: string | null };

/** One row of the venue list, or null when it names no venue. */
export function readDecoder(raw: unknown): ResiDecoderReading | null {
  const venue = record(record(raw).venue);
  const id = text(venue.uuid);
  if (!id) return null;
  const s = record(record(raw).decoderStatus);
  const reported = text(s.status);
  const positionSec = clock(s.position);
  const buffered = clock(s.buffer);
  return {
    id,
    name: text(venue.userName),
    state: reported === null ? "unknown" : reported.toLowerCase() === "playing" ? "playing" : "other",
    reported,
    event: text(s.eventName),
    positionSec,
    // The buffer is given as the point it has reached, so what is held is the distance to it.
    bufferSec: positionSec !== null && buffered !== null && buffered >= positionSec ? buffered - positionSec : null,
    mbps: amount(s.averageBandwidth),
    model: text(s.model),
    version: text(s.playerVersion),
    lanMode: typeof s.lanMode === "boolean" ? s.lanMode : null,
  };
}

/** "01:25:17" in seconds. */
function clock(v: unknown): number | null {
  const m = typeof v === "string" ? /^(\d{1,3}):([0-5]\d):([0-5]\d)(?:\.\d{1,9})?$/.exec(v) : null;
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}
