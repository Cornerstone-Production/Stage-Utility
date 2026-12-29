// Which encoders and decoders the operator watches, and what they call them.

import { fitOneLine, isRecord } from "../types/is-record.js";
import type { ResiDeviceKind, ResiWatch, ResiWatchEntry } from "../types/resi.js";

/** The longest name or site label, as the settings fields take them. */
export const RESI_LABEL_MAX = 60;

export const WATCH_ALL: ResiWatch = { encoderMode: "all", devices: [] };

const label = (v: unknown): string => (typeof v === "string" ? fitOneLine(v, RESI_LABEL_MAX) : "");

function fromIds(ids: unknown): Record<string, unknown> {
  const devices = String(ids ?? "").split(/[\s,]+/).filter(Boolean).map((id) => ({ kind: "encoder", id }));
  return { encoderMode: devices.length ? "selected" : "all", devices };
}

/**
 * The saved list. An install that has not saved one is read from the text field it
 * had before: encoder ids separated by commas or spaces, blank meaning all of them.
 */
export function parseWatch(config: Record<string, unknown>): ResiWatch {
  const saved = isRecord(config.devices) ? config.devices : fromIds(config.encoderIds);
  const devices = new Map<string, ResiWatchEntry>();
  for (const d of Array.isArray(saved.devices) ? saved.devices : []) {
    if (!isRecord(d) || (d.kind !== "encoder" && d.kind !== "decoder") || typeof d.id !== "string" || !d.id) continue;
    const key = `${d.kind}:${d.id}`;
    if (!devices.has(key)) devices.set(key, { kind: d.kind, id: d.id, name: label(d.name), site: label(d.site) });
  }
  return { encoderMode: saved.encoderMode === "selected" ? "selected" : "all", devices: [...devices.values()] };
}

export const entriesOf = (watch: ResiWatch, kind: ResiDeviceKind): ResiWatchEntry[] => watch.devices.filter((d) => d.kind === kind);

/**
 * The encoders to report on, each with Resi's row for it or null when Resi does not
 * list it. A selection is in the order it was saved. With all of them watched the
 * entries only name encoders, so one that has gone is not kept.
 */
export function watchedEncoders<T extends { uuid: string }>(rows: readonly T[], watch: ResiWatch): (ResiWatchEntry & { row: T | null })[] {
  const entries = entriesOf(watch, "encoder");
  if (watch.encoderMode === "selected") return entries.map((e) => ({ ...e, row: rows.find((r) => r.uuid === e.id) ?? null }));
  return rows.map((row) => ({ ...(entries.find((e) => e.id === row.uuid) ?? { kind: "encoder", id: row.uuid, name: "", site: "" }), row }));
}
