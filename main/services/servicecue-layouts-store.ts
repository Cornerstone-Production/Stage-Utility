// Persists ServiceCue layouts — named sets of columns for the rundown pages. A flat
// list shared across every service type; columns reference category ROLES so one
// layout resolves correctly whatever a given service type calls a department (see
// servicecue-roles-store.ts).

import type { ServiceCueLayout } from "../types/stage.js";
import { DataStore } from "./data-store.js";
import { asArray, checked, namedEntries, optional, refuse } from "./restore-check.js";
import { SERVICECUE_LOG_TAG } from "./servicecue-legacy-names.js";
import { announceServiceCueListsSaved } from "./servicecue-lists-changed.js";
import { serviceCueRolesStore } from "./servicecue-roles-store.js";
import { migrateLayouts } from "./servicecue-layout-migration.js";
import { assignSlugs, isSlug, prepareLayoutsImport, prepareLayoutsSave } from "./servicecue-slug.js";

// No starter layouts. They used to hardcode category names — "Audio", "Stage Manager",
// "MD + Playback Tech" — which only exist in some churches, and in this org only in some
// service types, so a fresh install got layouts whose columns rendered empty. A layout
// is cheap to add; a wrong one that looks broken is not.
const store = new DataStore<ServiceCueLayout[]>("servicecue-layouts.json", [], "config", {
  renamedFrom: { filename: "scriptview-layouts.json", logTag: SERVICECUE_LOG_TAG },
  // POST /api/servicecue/layouts takes a list; each layout an id, a name and
  // its columns, the shape migrateLayouts reads on load. A slug is the address a
  // screen is pinned to, so a malformed one is refused here rather than replaced on load.
  restoreCheck: checked((raw) => {
    namedEntries(raw, "the ServiceCue layouts").forEach((l, i) => {
      for (const k of ["columns", "columnRoles"] as const) {
        if (l[k] !== undefined) asArray(l[k], `ServiceCue layout ${i + 1}'s ${k}`);
      }
      if (l.slug !== undefined && !isSlug(l.slug)) {
        refuse(`ServiceCue layout ${i + 1}'s slug must be lower-case letters, digits and single hyphens`);
      }
      optional(l.autoNamed, "boolean", `ServiceCue layout ${i + 1}'s autoNamed`);
    });
    return raw;
  }),
});

store.onSaved(announceServiceCueListsSaved);

async function load(): Promise<ServiceCueLayout[]> {
  const raw = await store.load();
  const list = Array.isArray(raw) ? raw : [];
  const roles = await serviceCueRolesStore.load();
  // Migrated against roles served as the defaults, the layouts would be saved
  // pointing at roles the real file does not hold. And once either file has
  // failed a read, its save is refused, so the migration would stop half-way.
  // Slugs are only added to what is returned, never written, for the same reason.
  if (store.refusingSaves() || serviceCueRolesStore.refusingSaves()) return assignSlugs(list);
  const migrated = migrateLayouts(list, roles);
  const out = { layouts: assignSlugs(migrated.layouts), roles: migrated.roles };
  // Runs on every load rather than behind a version stamp, so it must be idempotent —
  // only persist when it actually changed something.
  if (JSON.stringify(out.layouts) === JSON.stringify(list)) return out.layouts;
  // Roles first, migrated against the roles committed when that write runs; then
  // the layouts, only if still what was read (a save since was built by the newer
  // code) and only if every role they name is still stored at that moment. A
  // layout with columnRoles reads as migrated and is never repaired, so a roles
  // save landing between the two writes means migrating again, not writing.
  for (let attempt = 0; attempt < 3; attempt++) {
    let layouts = out.layouts;
    await serviceCueRolesStore.update((current) => {
      const now = migrateLayouts(list, current);
      layouts = assignSlugs(now.layouts);
      return now.roles;
    });
    let outcome: "wrote" | "changed" | "roles moved" = "wrote";
    await store.update((current) => {
      if (JSON.stringify(current) !== JSON.stringify(raw)) {
        outcome = "changed";
        return current;
      }
      const stored = new Set((serviceCueRolesStore.peek() ?? []).map((r) => r.id));
      const named = layouts.flatMap((l) => [...(l.columnRoles ?? []), ...(l.accentRole ? [l.accentRole] : [])]);
      if (named.some((id) => !stored.has(id))) {
        outcome = "roles moved";
        return current;
      }
      return layouts;
    });
    if (outcome === "wrote") {
      console.log("[servicecue-layouts] migrated saved layouts (category names to roles, URL slugs)");
      return layouts;
    }
    if (outcome === "changed") {
      const now = await store.load();
      return assignSlugs(Array.isArray(now) ? now : []);
    }
  }
  console.warn("[servicecue-layouts] the roles kept changing during the layouts migration; it runs again on the next read");
  return assignSlugs(list);
}

export const serviceCueLayoutsStore = {
  load,

  /** Saves the list and returns it as stored, with the slugs the server decided (see
   *  prepareLayoutsSave). Throws LayoutNameRefused, having written nothing, for a name
   *  the rules refuse. */
  async save(layouts: ServiceCueLayout[]): Promise<ServiceCueLayout[]> {
    await load(); // migrates what is stored first, if it needs it
    return store.update((current) => prepareLayoutsSave(layouts, assignSlugs(Array.isArray(current) ? current : [])));
  },

  /** Appends layouts from an export file, whose ids the caller has checked are new. Never
   *  refuses: a name already here is changed to a free one, and `renamed` says which (see
   *  prepareLayoutsImport). */
  async importLayouts(incoming: ServiceCueLayout[]): Promise<{ from: string; to: string }[]> {
    await load(); // migrates what is stored first, if it needs it
    let renamed: { from: string; to: string }[] = [];
    await store.update((current) => {
      const out = prepareLayoutsImport(incoming, assignSlugs(Array.isArray(current) ? current : []));
      renamed = out.renamed;
      return out.layouts;
    });
    return renamed;
  },
};
