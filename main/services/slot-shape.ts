// slot-shape.ts — what a slot must look like on the way in, and what a reader
// skips on the way out.
//
// Two tiers of one check:
//
//   write  every route and import that takes slots from outside: types, enums,
//          text lengths, one-line text, bounded lists. A wrong shape is a 400.
//   read   every reader of a STORED slot (the resolver, boot, preset apply, the
//          editor's targets): types and enums only. A slot saved before the
//          bounds existed keeps working; a slot whose types are wrong (a
//          numeric personId, a null entry) is skipped for resolution and left
//          in the file exactly as it is, with one [slots] line saying so.
//
// The tiers differ only in the bounds, so a slot that passes the write check
// always passes the read check. A leaf module: the resolver and the store both
// import it.

import type { Slot, SlotLink, SlotPreset } from "../types/stage.js";
import { isRecord } from "../types/is-record.js";
import { isOneLine, UNSAFE_TEXT } from "../types/is-record.js";
import { scrub } from "./scrub.js";

/** Most slots one list may hold. A wall of chargers is a few dozen. */
export const MAX_SLOTS = 500;
/** Most positions one slot's range may list. */
export const MAX_POSITIONS = 50;
/** Longest id, label or position name a slot may hold. */
export const MAX_SLOT_TEXT = 200;
/** Widest column, in inches, a board or a slot may be: wider is not a charger. */
export const MAX_COLUMN_WIDTH_IN = 48;
/** Longest name a slot board may have, as long as the app's own name. */
export const MAX_BOARD_NAME = 80;

/**
 * A board name carried in from a file (a restore, an imported bundle) made to
 * fit what a save would take: one line, at most `max` characters. Never refused:
 * the file was written by a build, or a hand, that did not hold it to these.
 * Returns the fitted name, "" when nothing printable is left.
 */
export function fitBoardName(name: string, max = MAX_BOARD_NAME): string {
  return name.replace(new RegExp(UNSAFE_TEXT.source, "g"), " ").replace(/\s+/g, " ").trim().slice(0, max).trim();
}

/** A carried-in column width held to MAX_COLUMN_WIDTH_IN. Anything else as it is. */
export function fitColumnWidth<T>(w: T): T | number {
  return typeof w === "number" && w > MAX_COLUMN_WIDTH_IN ? MAX_COLUMN_WIDTH_IN : w;
}

type Tier = "write" | "read";

/** A 400 for a slot list the server will not store. */
export class SlotShapeError extends Error {
  readonly status = 400;
}

interface TextRule {
  optional?: boolean;
  nullable?: boolean;
}

function textProblem(v: unknown, what: string, tier: Tier, rule: TextRule = {}): string | null {
  if (v === undefined && rule.optional) return null;
  if (v === null && rule.nullable) return null;
  if (typeof v !== "string") return `${what} must be text`;
  if (tier === "read") return null;
  return isOneLine(v, MAX_SLOT_TEXT) ? null : `${what} must be one line of at most ${MAX_SLOT_TEXT} characters`;
}

function bindingProblem(v: unknown, what: string, tier: Tier): string | null {
  if (v === undefined || v === null) return null;
  if (!isRecord(v)) return `${what} must be an object or null`;
  return textProblem(v.providerId, `${what}.providerId`, tier) ?? textProblem(v.channelId, `${what}.channelId`, tier);
}

/** The single-position link from before ranges: `{ teamPositionName,
 *  notesStartsWith }` with no `positions` list. The phone control page still
 *  sends it, and slots.json migrates it on load (see migrateSlotLink). */
function isLegacyPositionLink(l: Record<string, unknown>): boolean {
  return l.kind === "pco" && l.matchBy === "position" && l.positions === undefined;
}

function linkProblem(l: unknown, tier: Tier): string | null {
  if (!isRecord(l)) return "link must be an object";
  if (l.kind === "empty" || l.kind === "spacer") return null;
  if (l.kind === "static") {
    return textProblem(l.label, "link.label", tier) ?? textProblem(l.color, "link.color", tier, { optional: true });
  }
  if (l.kind !== "pco") return 'link.kind must be "pco", "static", "empty" or "spacer"';
  if (l.matchBy === "person") return textProblem(l.personId, "link.personId", tier);
  if (l.matchBy !== "position") return 'link.matchBy must be "person" or "position"';
  if (isLegacyPositionLink(l)) {
    return (
      textProblem(l.teamPositionName, "link.teamPositionName", tier, { optional: true, nullable: true }) ??
      textProblem(l.notesStartsWith, "link.notesStartsWith", tier, { optional: true, nullable: true })
    );
  }
  if (!Array.isArray(l.positions)) return "link.positions must be a list";
  if (tier === "write" && l.positions.length > MAX_POSITIONS) return `link.positions lists more than ${MAX_POSITIONS} positions`;
  for (const [i, p] of l.positions.entries()) {
    const what = `link.positions[${i}]`;
    if (!isRecord(p)) return `${what} must be an object`;
    const problem =
      textProblem(p.name, `${what}.name`, tier, { optional: true, nullable: true }) ??
      textProblem(p.notesStartsWith, `${what}.notesStartsWith`, tier, { optional: true, nullable: true });
    if (problem) return problem;
  }
  return null;
}

function flagProblem(v: unknown, what: string): string | null {
  return v === undefined || v === null || typeof v === "boolean" ? null : `${what} must be true or false`;
}

function slotShapeProblem(v: unknown, tier: Tier): string | null {
  if (!isRecord(v)) return "is not an object";
  const order = v.order;
  const width = v.widthIn;
  const problem =
    textProblem(v.id, "id", tier) ??
    (tier === "write" && typeof v.id === "string" && !v.id ? "id is blank" : null) ??
    textProblem(v.channel, "channel", tier, { optional: true }) ??
    // null is what the phone control page sends for an order it could not read
    (order === undefined || order === null || (typeof order === "number" && Number.isFinite(order)) ? null : "order must be a number") ??
    linkProblem(v.link, tier) ??
    bindingProblem(v.deviceBinding, "deviceBinding", tier) ??
    bindingProblem(v.iemBinding, "iemBinding", tier) ??
    (v.chargeSource === undefined || v.chargeSource === null || v.chargeSource === "mic" || v.chargeSource === "charger" || v.chargeSource === "off"
      ? null
      : 'chargeSource must be "mic", "charger" or "off"') ??
    textProblem(v.chargeBayId, "chargeBayId", tier, { optional: true, nullable: true }) ??
    textProblem(v.deviceLabel, "deviceLabel", tier, { optional: true, nullable: true }) ??
    textProblem(v.iemLabel, "iemLabel", tier, { optional: true, nullable: true }) ??
    flagProblem(v.hideRf, "hideRf") ??
    flagProblem(v.stackWithPrevious, "stackWithPrevious") ??
    (width === undefined || width === null || (typeof width === "number" && Number.isFinite(width)) ? null : "widthIn must be a number");
  if (problem) return problem;
  if (tier === "write" && typeof width === "number" && !(width > 0 && width <= MAX_COLUMN_WIDTH_IN)) {
    return `widthIn must be more than 0 and at most ${MAX_COLUMN_WIDTH_IN} inches`;
  }
  return null;
}

/** What is wrong with a slot sent to be stored, or null. Unknown keys are kept,
 *  and the fields the resolver fills in (device, displayName, photoUrl, prep)
 *  are not checked: every write strips them. */
export function slotProblem(v: unknown): string | null {
  return slotShapeProblem(v, "write");
}

/** What would stop a reader using a stored slot, or null. */
export function slotReadProblem(v: unknown): string | null {
  return slotShapeProblem(v, "read");
}

/** What is wrong with a list of slots sent to be stored, or null. */
export function slotListProblem(v: unknown): string | null {
  if (!Array.isArray(v)) return "must be a list of slots";
  if (v.length > MAX_SLOTS) return `holds more than ${MAX_SLOTS} slots`;
  for (const [i, s] of v.entries()) {
    const problem = slotProblem(s);
    if (problem) return `slot ${i + 1} ${problem.startsWith("is ") ? problem : `has a bad field: ${problem}`}`;
  }
  return null;
}

/** A list of slots sent to be stored, or a SlotShapeError (400) naming the
 *  first bad slot. `what` names the list in the message. */
export function assertSlotList(v: unknown, what: string): Slot[] {
  const problem = slotListProblem(v);
  if (problem) throw new SlotShapeError(`${what} ${problem}`);
  return v as Slot[];
}

/**
 * v2 -> v3: a single `teamPositionName` + `notesStartsWith` becomes a
 * `positions` range. Anything that is not that legacy shape comes back as it
 * is: a link the read check refuses is skipped by its reader, never rewritten
 * into something else and saved over the operator's slot.
 */
export function migrateSlotLink(link: unknown): SlotLink {
  if (!isRecord(link) || !isLegacyPositionLink(link)) return link as SlotLink;
  const name = typeof link.teamPositionName === "string" ? link.teamPositionName.trim() : "";
  const note = typeof link.notesStartsWith === "string" ? link.notesStartsWith.trim() : "";
  if (!name) return { kind: "pco", matchBy: "position", positions: [] };
  return { kind: "pco", matchBy: "position", positions: [note ? { name, notesStartsWith: note } : { name }] };
}

// A stored bad slot is read on every recompute, and recomputeResolved has dozens
// of callers: say so once per slot and problem, not once per read. Bounded so a
// file full of junk cannot grow it without limit.
const MAX_LOGGED = 1000;
const logged = new Set<string>();

/**
 * The stored slots a reader may use: a new list holding every readable slot
 * (a legacy position link migrated on the copy), skipping the rest with one
 * tagged line each. Never changes `stored` or anything in it, so the
 * operator's file is left exactly as it is. A value that is not a list at all
 * reads as no slots.
 */
export function readableSlots(stored: unknown, where: string): Slot[] {
  if (!Array.isArray(stored)) {
    if (stored !== undefined && stored !== null && firstTime(`${where}|list`)) {
      console.warn(`[slots] ${scrub(where)}: the slot list is not a list, so it reads as empty; it stays saved as it is`);
    }
    return [];
  }
  const out: Slot[] = [];
  for (const [i, s] of stored.entries()) {
    const slot = asRead(s);
    const problem = slotReadProblem(slot);
    if (!problem) {
      out.push(slot as Slot);
      continue;
    }
    if (firstTime(`${where}|${i}|${problem}`)) {
      console.warn(`[slots] ${scrub(where)}: slot ${scrub(i + 1)} cannot be read and is skipped (${scrub(problem)}); it stays saved as it is`);
    }
  }
  return out;
}

/** A stored slot as a reader takes it: a legacy position link migrated, on a copy. */
function asRead(s: unknown): unknown {
  return isRecord(s) && isRecord(s.link) && isLegacyPositionLink(s.link) ? { ...s, link: migrateSlotLink(s.link) } : s;
}

/** Whether readableSlots would skip this stored slot. */
export function isUnreadableSlot(s: unknown): boolean {
  return slotReadProblem(asRead(s)) !== null;
}

/** True the first time `key` is seen (since the set last filled): a [slots]
 *  line about a stored shape is said once, not on every read of it. */
export function firstTime(key: string): boolean {
  if (logged.has(key)) return false;
  if (logged.size >= MAX_LOGGED) logged.clear();
  logged.add(key);
  return true;
}

/** Forget which bad slots have been logged. For tests. */
export function resetSkippedSlotLog(): void {
  logged.clear();
}

/** Saved layouts as a reader may use them: each one's slots readable (see
 *  readableSlots), and an entry that is not a saved layout left out. What the
 *  bank's replies and exports carry; presets.json is not changed. */
export function readablePresets(presets: readonly SlotPreset[]): SlotPreset[] {
  return presets.flatMap((p) => {
    if (!isRecord(p)) return [];
    const stored: unknown = p.slots;
    const slots = readableSlots(stored, `saved layout "${String(p.name)}"`);
    // The Mic slots page recalls a saved layout from this list, in the browser,
    // so this is the line that says the recall places fewer slots than it holds.
    const skipped = Array.isArray(stored) ? stored.length - slots.length : 0;
    if (skipped > 0 && firstTime(`preset|${String(p.id)}|${skipped}`)) {
      console.warn(`[slots] saved layout "${scrub(String(p.name))}": ${scrub(skipped)} slot(s) cannot be read and are left out when it is recalled; it stays saved as it is`);
    }
    return [{ ...p, slots }];
  });
}
