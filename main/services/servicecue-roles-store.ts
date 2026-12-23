// Category roles — editable alias sets that let one layout work across service types
// that name the same department differently.

import { Refused } from "./refused.js";
import type { CategoryRole } from "../types/servicecue-roles.js";
import { DataStore } from "./data-store.js";
import { firstFree } from "./first-free.js";
import { addedRepeat } from "./repeated-id.js";
import { slugText } from "./slug.js";
import { asArray, checked, restoredAround, restoredEntry } from "./restore-check.js";
import { whichEntry } from "./kept-entries.js";
import { isRecord } from "../types/is-record.js";
import { SERVICECUE_LOG_TAG } from "./servicecue-legacy-names.js";
import { announceServiceCueListsSaved } from "./servicecue-lists-changed.js";

const store = new DataStore<CategoryRole[]>("servicecue-roles.json", [], "config", {
  renamedFrom: { filename: "scriptview-roles.json", logTag: SERVICECUE_LOG_TAG },
  // One bad role or member never refuses the backup: cleanRoles keeps what a save keeps, and
  // anything it leaves out is said on a [config-snapshot] line. Only a file that is not a
  // list is refused.
  restoreCheck: checked((raw) => {
    // Each entry judged by itself, so a dropped role is said even when a kept one has its id.
    return asArray(raw, "the roles").flatMap((r, i) => {
      const what = `servicecue-roles.json role ${i + 1}`;
      const kept = cleanRoles([r]);
      if (!kept.length) {
        restoredEntry("servicecue", whichEntry("servicecue-roles.json", i, r), "dropped: a role needs a text id and a name");
        return [];
      }
      const members = (r as Record<string, unknown>).members;
      if (members !== undefined && !Array.isArray(members)) restoredAround("servicecue", `${what}'s members`, members, "restored as none, as they are not a list");
      else if (Array.isArray(members) && members.some((m) => typeof m !== "string")) {
        restoredAround("servicecue", `${what}'s members`, members.filter((m) => typeof m !== "string"), "dropped, as they are not text");
      }
      return kept;
    });
  }),
});

store.onSaved(announceServiceCueListsSaved);

/** At most this many roles in a save that adds to the list, and members in a role. */
export const MAX_ROLES = 500;
export const MAX_ROLE_MEMBERS = 200;
/** At most this many characters in a role's id. Opaque, and made from a name cut to fit (idFor). */
export const MAX_ROLE_ID = 200;
/** At most this many characters in a role's name or a member. Past any Planning Center
 *  category name: a member is matched to a category whole, so it is never cut. */
export const MAX_ROLE_TEXT = 500;

const isText = (v: unknown): v is string => typeof v === "string";

/** A roles save refused by rolesRefusal, thrown from inside the store's queue so the
 *  check reads the roles committed when the save runs. Nothing is written. */
export class RolesRefused extends Refused {}

/**
 * Why POST /api/servicecue/roles refuses this list, or null.
 *
 * Its shape always: a list of roles, each with a text id and name and, when it has members,
 * a list of text. Its sizes (MAX_* above) only for what the save changes: a role `stored`
 * already holds as it is saves back, so nothing an older build stored or seeded is refused
 * for its length. A field a role does not have is not a refusal; cleanRoles drops it.
 */
export function rolesRefusal(raw: unknown, stored: readonly CategoryRole[]): string | null {
  if (!Array.isArray(raw)) return "body.roles (array) required";
  if (raw.length > MAX_ROLES && raw.length > stored.length) return `At most ${MAX_ROLES} roles.`;
  const before = new Map(stored.map((r) => [r.id, r]));
  // Layouts name a role by id: two roles with one id would be one column, whichever is found first.
  const repeat = addedRepeat(raw.flatMap((r) => (isRecord(r) && isText(r.id) ? [r.id] : [])), stored.map((r) => r.id));
  if (repeat !== undefined) return `Two roles have the id "${repeat.slice(0, 60)}". Role ids must differ.`;
  for (const [i, r] of raw.entries()) {
    const which = `Role ${i + 1}`;
    if (!isRecord(r) || !isText(r.id) || r.id === "" || !isText(r.name)) return `${which} needs an id and a name.`;
    if (r.members !== undefined && (!Array.isArray(r.members) || !r.members.every(isText))) return `${which}'s members must be a list of category names.`;
    const prev = before.get(r.id);
    if (!prev && r.id.length > MAX_ROLE_ID) return `${which}'s id is longer than ${MAX_ROLE_ID} characters.`;
    if (r.name.length > MAX_ROLE_TEXT && r.name !== prev?.name) return `${which}'s name is longer than ${MAX_ROLE_TEXT} characters.`;
    const members = (r.members ?? []) as string[];
    const had = new Set(prev?.members ?? []);
    if (members.length > MAX_ROLE_MEMBERS && members.length > had.size) return `${which} has more than ${MAX_ROLE_MEMBERS} members.`;
    if (members.some((m) => m.length > MAX_ROLE_TEXT && !had.has(m))) return `${which} has a member longer than ${MAX_ROLE_TEXT} characters.`;
  }
  return null;
}

/**
 * What POST /api/servicecue/roles saves of a list: roles with a text id and a
 * name that is not blank, the name trimmed, text members trimmed and deduplicated.
 * Shared by that route and a config restore.
 */
export function cleanRoles(roles: readonly unknown[]): CategoryRole[] {
  return (roles as Partial<CategoryRole>[])
    .filter((r): r is CategoryRole => !!r && typeof r.id === "string" && typeof r.name === "string" && !!r.name.trim())
    .map((r) => ({
      id: r.id,
      name: r.name.trim(),
      members: [...new Set((Array.isArray(r.members) ? r.members : []).filter((m): m is string => typeof m === "string").map((m) => m.trim()).filter(Boolean))],
    }));
}

/** Stable id from a category name, so re-seeding does not churn ids, made unique
 *  against `taken` with a numeric suffix. A role keeps its id when it is renamed or
 *  loses its category, and two names can reduce to one id ("A&V", "A V"), so the bare
 *  id may already belong to another role. */
export function idFor(name: string, taken: Set<string>): string {
  // Cut so that the id, with "role-" and a numeric suffix, is within MAX_ROLE_ID. The name and
  // its member are kept whole: they are what matches a Planning Center category.
  const base = `role-${slugText(name, { max: 190 })}`;
  const id = firstFree(base, (s) => taken.has(s));
  taken.add(id);
  return id;
}

/**
 * One role per category, named after it, containing only itself.
 *
 * Deliberately does NOT merge look-alike names. Keyword matching guesses badly — in
 * measurement "Stage Manager" matched a band keyword through "man(ag)er", and a "band"
 * rule swallowed nine categories in one service type. A wrong automatic merge hides a
 * department's notes with no visible cause, so merging is always the operator's action.
 */
export function seedRoles(categories: string[], existingIds: Iterable<string> = []): CategoryRole[] {
  const taken = new Set(existingIds);
  const seen = new Set<string>();
  const out: CategoryRole[] = [];
  for (const raw of categories) {
    const name = raw.trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({ id: idFor(name, taken), name, members: [name] });
  }
  return out;
}

export const serviceCueRolesStore = {
  async load(): Promise<CategoryRole[]> {
    const raw = await store.load();
    return Array.isArray(raw) ? raw : [];
  },
  /** Replace the whole list: the settings page's save, which sends all of it. */
  async save(roles: CategoryRole[]): Promise<void> {
    await store.save(roles);
  },
  /** Change the list from the one committed when `change` runs. */
  async update(change: (roles: CategoryRole[]) => CategoryRole[]): Promise<CategoryRole[]> {
    return store.update((raw) => change(Array.isArray(raw) ? raw : []));
  },
  /** The committed roles now, or null before the first read: see DataStore.peek(). */
  peek(): CategoryRole[] | null {
    const raw = store.peek();
    return raw === null ? null : Array.isArray(raw) ? raw : [];
  },
  /** Why saves to the roles are refused: see DataStore.refusingSaves(). */
  refusingSaves() {
    return store.refusingSaves();
  },
};
