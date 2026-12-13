// Category roles — editable alias sets that let one layout work across service types
// that name the same department differently.

import type { CategoryRole } from "../types/servicecue-roles.js";
import { DataStore } from "./data-store.js";
import { firstFree } from "./first-free.js";
import { slugText } from "./slug.js";
import { asArray, checked } from "./restore-check.js";
import { isRecord } from "../types/is-record.js";
import { SERVICECUE_LOG_TAG } from "./servicecue-legacy-names.js";
import { announceServiceCueListsSaved } from "./servicecue-lists-changed.js";

const store = new DataStore<CategoryRole[]>("servicecue-roles.json", [], "config", {
  renamedFrom: { filename: "scriptview-roles.json", logTag: SERVICECUE_LOG_TAG },
  restoreCheck: checked((raw) => cleanRoles(asArray(raw, "the roles"))),
});

store.onSaved(announceServiceCueListsSaved);

/** At most this many roles, members in a role, and characters in a role's id, name or member. */
export const MAX_ROLES = 500;
export const MAX_ROLE_MEMBERS = 200;
export const MAX_ROLE_TEXT = 200;

const roleText = (v: unknown): v is string => typeof v === "string" && v.length <= MAX_ROLE_TEXT;

/**
 * Why POST /api/servicecue/roles refuses this list, or null: at most MAX_ROLES roles, each
 * with a text id and name and a list of text members, within the bounds above. A field a role
 * does not have is not a refusal; cleanRoles drops it.
 */
export function rolesRefusal(raw: unknown): string | null {
  if (!Array.isArray(raw)) return "body.roles (array) required";
  if (raw.length > MAX_ROLES) return `At most ${MAX_ROLES} roles.`;
  for (const [i, r] of raw.entries()) {
    const which = `Role ${i + 1}`;
    if (!isRecord(r) || !roleText(r.id) || !roleText(r.name)) return `${which} needs an id and a name of at most ${MAX_ROLE_TEXT} characters.`;
    if (r.members === undefined) continue;
    if (!Array.isArray(r.members) || r.members.length > MAX_ROLE_MEMBERS || !r.members.every(roleText)) {
      return `${which}'s members must be a list of at most ${MAX_ROLE_MEMBERS} category names, each at most ${MAX_ROLE_TEXT} characters.`;
    }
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
  const base = `role-${slugText(name)}`;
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
  async save(roles: CategoryRole[]): Promise<void> {
    await store.save(roles);
  },
  /** Why saves to the roles are refused: see DataStore.refusingSaves(). */
  refusingSaves() {
    return store.refusingSaves();
  },
};
