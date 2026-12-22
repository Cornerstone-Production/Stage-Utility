// patch-shape.ts — the one reader of a patch sheet's structure.
//
// resolvePatch, /patch, the patch export and stage plots publishing all read fields off a
// sheet's variants, overrides and assignments, so a null or a list where an object belongs
// throws in every one of them. POST /api/patch refuses such a sheet (patchShapeProblem); a
// patch.json already holding one (an older build, a hand edit, a restore) is read through
// normalizePatch on load, the values that are not the right shape left out and said once
// (patch-store.ts). An endpoint's text fields and rack id, in a sheet or in an override, are read
// the same way: each is trimmed, searched or sorted as text, so a number or a list there threw in
// the export and on /patch alike. A number reads as its digits; anything else is left out. Everything else on a sheet, its devices' own fields among it, is
// kept as it is.
//
// Pure, so the renderer's stage plots picker reads a sheet by the same rules.

import type { PatchEndpoint, PatchFile, PatchSheet } from "../types/patch.js";
import { isRecord } from "../types/is-record.js";

type Overrides = Record<string, Partial<PatchEndpoint>>;
type ByPlan = PatchSheet["assignments"]["byPlan"];

/** Told each value left out, in a sentence naming where it was. */
type Dropped = (what: string) => void;

const quiet: Dropped = () => undefined;

/** A list of objects: anything else in it, or a value that is not a list, is left out and said. */
function records(v: unknown, where: string, drop: Dropped): Record<string, unknown>[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) {
    drop(`${where} is not a list`);
    return [];
  }
  return v.filter((x, i) => isRecord(x) || (drop(`${where} ${i + 1} is not an object`), false)) as Record<string, unknown>[];
}

/** An endpoint's fields every reader takes as text. */
const TEXT_FIELDS = ["consoleChannel", "label", "mic", "feedType", "notes", "owner"] as const;
/** The same and the rack id, sorted as text: an endpoint's own, or the one an override moves it to. */
const OVERRIDE_TEXT_FIELDS = [...TEXT_FIELDS, "rackId"] as const;

/**
 * `e` with each of `fields` read as text: a finite number as its digits (as stage plots reads
 * one), anything else that is not text left out and said. Unset (absent or null) is kept.
 */
function textFields(e: Record<string, unknown>, where: string, drop: Dropped, fields: readonly string[] = TEXT_FIELDS): Record<string, unknown> {
  const odd = fields.filter((f) => e[f] !== undefined && e[f] !== null && typeof e[f] !== "string");
  if (odd.length === 0) return e;
  const out = { ...e };
  for (const f of odd) {
    const v = out[f];
    if (typeof v === "number" && Number.isFinite(v)) {
      out[f] = String(v);
      continue;
    }
    drop(`${where}'s ${f} is not text`);
    delete out[f];
  }
  return out;
}

/** Endpoints: each on a rack named by text (an endpoint on no rack is left out), its text fields and rack id read by textFields. */
function readEndpoints(v: unknown, drop: Dropped, where: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  records(v, `${where}'s endpoint`, drop).forEach((e, i) => {
    const read = textFields(e, `${where}'s endpoint ${i + 1}`, drop, OVERRIDE_TEXT_FIELDS);
    if (typeof read.rackId === "string") out.push(read);
    else drop(`${where}'s endpoint ${i + 1} is on no rack`);
  });
  return out;
}

/** Overrides keyed by endpoint, each an object (resolvePatch reads fields off it). An override that is not one, a list among them, is left out and said. */
export function readOverrides(v: unknown, drop: Dropped = quiet, where = "the overrides"): Overrides {
  if (v === undefined) return {};
  if (!isRecord(v)) {
    drop(`${where} are not an object`);
    return {};
  }
  return Object.fromEntries(
    Object.entries(v)
      .filter(([k, ov]) => isRecord(ov) || (drop(`${where}: "${k}" is not an object`), false))
      .map(([k, ov]) => [k, textFields(ov as Record<string, unknown>, `${where}: "${k}"`, drop, OVERRIDE_TEXT_FIELDS)]),
  ) as Overrides;
}

/** Service type to the id of its standing variant: text only. */
function readByServiceType(v: unknown, drop: Dropped, where: string): Record<string, string> {
  if (v === undefined) return {};
  if (!isRecord(v)) {
    drop(`${where}'s service type variants are not an object`);
    return {};
  }
  return Object.fromEntries(Object.entries(v).filter(([k, id]) => typeof id === "string" || (drop(`${where}'s variant for service type "${k}" is not text`), false))) as Record<string, string>;
}

/** Plan to its entry: an object, its variantId text when present, its tweaks overrides. */
function readByPlan(v: unknown, drop: Dropped = quiet, where = "the sheet"): ByPlan {
  if (v === undefined) return {};
  if (!isRecord(v)) {
    drop(`${where}'s plan assignments are not an object`);
    return {};
  }
  const out: [string, ByPlan[string]][] = [];
  for (const [planId, entry] of Object.entries(v)) {
    if (!isRecord(entry)) {
      drop(`${where}'s assignment for plan "${planId}" is not an object`);
      continue;
    }
    const { variantId, tweaks, ...rest } = entry;
    if (variantId !== undefined && typeof variantId !== "string") drop(`${where}'s variant for plan "${planId}" is not text`);
    out.push([
      planId,
      {
        ...rest,
        ...(typeof variantId === "string" ? { variantId } : {}),
        ...(tweaks !== undefined ? { tweaks: readOverrides(tweaks, drop, `${where}'s tweaks for plan "${planId}"`) } : {}),
      } as ByPlan[string],
    ]);
  }
  return Object.fromEntries(out) as ByPlan;
}

/** One sheet with its structure read by the rules above; every other field kept as it was. */
export function readSheetShape(s: Record<string, unknown>, drop: Dropped = quiet, where = "the sheet"): PatchSheet {
  const assignments = s.assignments === undefined ? {} : s.assignments;
  if (!isRecord(assignments)) drop(`${where}'s assignments are not an object`);
  const a = isRecord(assignments) ? assignments : {};
  return {
    ...s,
    devices: records(s.devices, `${where}'s device`, drop),
    endpoints: readEndpoints(s.endpoints, drop, where),
    variants: records(s.variants, `${where}'s variant`, drop).map((v) => ({
      ...v,
      overrides: readOverrides(v.overrides, drop, `${where}'s variant "${String(v.name ?? v.id ?? "")}" overrides`),
    })),
    assignments: { ...a, byServiceType: readByServiceType(a.byServiceType, drop, where), byPlan: readByPlan(a.byPlan, drop, where) },
  } as unknown as PatchSheet;
}

/** `file` with every sheet read by readSheetShape, and what was left out. A sheet that is not an object is left out. */
export function normalizePatch(file: PatchFile): { file: PatchFile; dropped: string[] } {
  const dropped: string[] = [];
  const drop: Dropped = (what) => void dropped.push(what);
  const sheets = records((file as unknown as Record<string, unknown>).sheets, "patch sheet", drop).map((s, i) =>
    readSheetShape(s, drop, `sheet ${i + 1}${typeof s.name === "string" && s.name ? ` ("${s.name}")` : ""}`),
  );
  return { file: { ...file, sheets }, dropped };
}

/** How many sheets carry each name, trimmed. */
function nameCounts(file: PatchFile): Map<string, number> {
  const counts = new Map<string, number>();
  for (const s of file.sheets) {
    const name = typeof s.name === "string" ? s.name.trim() : "";
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

/**
 * Two sheets of one name cannot be told apart on /patch or in an export's file name. A save may not make a name more
 * repeated than the stored file has it: `introduced` is the first name it does, or null. `kept` lists names the stored
 * file already repeats and the save keeps, which an install from before the check may hold and still has to save.
 */
export function sheetNameDuplicates(next: PatchFile, stored: PatchFile): { introduced: string | null; kept: string[] } {
  const before = nameCounts(stored);
  let introduced: string | null = null;
  const kept: string[] = [];
  for (const [name, n] of nameCounts(next)) {
    if (n < 2) continue;
    if (n > Math.max(1, before.get(name) ?? 0)) introduced ??= name;
    else kept.push(name);
  }
  return { introduced, kept };
}

/** Why a patch file has a value the readers cannot take, or null: what POST /api/patch refuses. */
export function patchShapeProblem(file: unknown): string | null {
  if (!isRecord(file) || !Array.isArray(file.sheets)) return "body.file (PatchFile) required";
  return normalizePatch(file as unknown as PatchFile).dropped[0] ?? null;
}
