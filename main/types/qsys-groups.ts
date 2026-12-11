// qsys-groups.ts — component groups: a name plus the start of the Code Names in it.
// Shared by the server and the pages, so a component is in the same group everywhere.

import { hasControlChars } from "../services/scrub.js";
import { isRecord } from "./is-record.js";

export interface ComponentGroup {
  name: string;
  prefix: string;
}

/** What GET /api/qsys/groups answers, and the channel that pushes the same after each save. */
export type GroupsState = { groups: ComponentGroup[]; rev: string };
export const QSYS_GROUPS_CHANNEL = "qsys:groups";

export const MAX_GROUP_NAME = 64;
/** A Code Name is at most 256 characters, so a prefix is too. */
export const MAX_GROUP_PREFIX = 256;
/** Far past any real design; a bound on what a request may store. */
export const MAX_GROUPS = 200;

/** The one case fold: matching, and what counts as a duplicate, use it alike. */
export const foldKey = (text: string): string => text.toLowerCase();

/** The group `codeName` is in: the longest prefix it starts with, ignoring case; null for none. */
export function groupOf(codeName: string, groups: readonly ComponentGroup[]): ComponentGroup | null {
  const name = foldKey(codeName);
  let best: ComponentGroup | null = null;
  let bestLength = -1;
  for (const g of groups) {
    const prefix = foldKey(g.prefix);
    if (name.startsWith(prefix) && prefix.length > bestLength) {
      best = g;
      bestLength = prefix.length;
    }
  }
  return best;
}

/** Which field of `draft` another group already has, ignoring case; null when neither. */
export function duplicateOf(groups: readonly ComponentGroup[], draft: ComponentGroup): "name" | "prefix" | null {
  if (groups.some((g) => foldKey(g.name) === foldKey(draft.name))) return "name";
  if (groups.some((g) => foldKey(g.prefix) === foldKey(draft.prefix))) return "prefix";
  return null;
}

/** What the page says for a duplicate, before anything is sent. */
export const DUPLICATE_TEXT = { name: "A group already has that name.", prefix: "A group already uses that prefix." } as const;

/** A list of groups that breaks a rule. The message names the group and the rule. */
export class GroupsRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GroupsRefused";
  }
}

function refuse(message: string): never {
  throw new GroupsRefused(message);
}

/** A field as stored: trimmed, 1 to `max` characters, on one line. */
function field(v: unknown, max: number, at: string, what: string): string {
  const text = typeof v === "string" ? v.trim() : "";
  if (text.length === 0 || text.length > max || hasControlChars(text)) refuse(`${at}: ${what} must be 1 to ${max} characters on one line`);
  return text;
}

/** Validate a whole list: every way one gets in (a save, a restore, a load). Throws GroupsRefused naming the first group at fault. */
export function parseComponentGroups(raw: unknown): ComponentGroup[] {
  if (!Array.isArray(raw)) refuse("groups must be a list");
  if (raw.length > MAX_GROUPS) refuse(`at most ${MAX_GROUPS} groups`);
  const out: ComponentGroup[] = [];
  raw.forEach((g, i) => {
    const at = `group ${i + 1}`;
    if (!isRecord(g)) refuse(`${at} must be an object`);
    const group = { name: field(g.name, MAX_GROUP_NAME, at, "name"), prefix: field(g.prefix, MAX_GROUP_PREFIX, at, "prefix") };
    const dup = duplicateOf(out, group);
    if (dup) refuse(`${at}: another group already has the ${dup} ${dup === "name" ? group.name : group.prefix}`);
    out.push(group);
  });
  return out;
}

/**
 * What adding `draft` would take, from the Code Names `names`: the components it
 * would hold, and how many more start with its prefix but stay in a group with a
 * longer one.
 */
export function previewGroup(names: readonly string[], groups: readonly ComponentGroup[], draft: ComponentGroup): { takes: string[]; stay: number } {
  const all = [...groups, draft];
  const takes: string[] = [];
  let stay = 0;
  for (const n of names) {
    if (!foldKey(n).startsWith(foldKey(draft.prefix))) continue;
    if (groupOf(n, all) === draft) takes.push(n);
    else stay++;
  }
  return { takes, stay };
}

// ── The filter chips ─────────────────────────────────────────────────────────

/**
 * Which components a view shows, as kept in a browser: "" for All, NO_GROUP for those in
 * no group, otherwise a group's name. NO_GROUP is a control character, which no name can hold.
 */
export const NO_GROUP = "\u0000";

/** A kept filter against the groups now: a group that no longer exists is All. Never written back, so groups read late do not lose it. */
export function filterOf(stored: string | null, groups: readonly ComponentGroup[]): string {
  return stored === NO_GROUP || groups.some((g) => g.name === stored) ? stored! : "";
}

/** Whether a component with this Code Name is shown under `filter`. */
export function inFilter(codeName: string, filter: string, groups: readonly ComponentGroup[]): boolean {
  return filter === "" || (groupOf(codeName, groups)?.name ?? NO_GROUP) === filter;
}

/** The chips for `names`: All, each group with how many of them it holds, then Not in a group. */
export function chipsOf(names: readonly string[], groups: readonly ComponentGroup[]): { filter: string; label: string; count: number }[] {
  const counts = new Map<string, number>([...groups.map((g): [string, number] => [g.name, 0]), [NO_GROUP, 0]]);
  for (const n of names) {
    const key = groupOf(n, groups)?.name ?? NO_GROUP;
    counts.set(key, counts.get(key)! + 1);
  }
  return [
    { filter: "", label: "All", count: names.length },
    ...groups.map((g) => ({ filter: g.name, label: g.name, count: counts.get(g.name)! })),
    { filter: NO_GROUP, label: "Not in a group", count: counts.get(NO_GROUP)! },
  ];
}
