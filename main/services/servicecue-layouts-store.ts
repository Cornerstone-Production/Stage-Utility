// Persists ServiceCue layouts — named sets of columns for the rundown pages. A flat
// list shared across every service type; columns reference category ROLES so one
// layout resolves correctly whatever a given service type calls a department (see
// servicecue-roles-store.ts).

import type { ServiceCueLayout } from "../types/stage.js";
import { DataStore } from "./data-store.js";
import { asArray, checked, restoredAround } from "./restore-check.js";
import { isRecord } from "../types/is-record.js";
import { RepeatLog } from "./repeat-log.js";
import { scrub } from "./scrub.js";
import { knownFields, layoutProblem, layoutsSizeRefusal, reservedBy, splitStored, withKnownFields } from "./servicecue-layout-shape.js";
import { SERVICECUE_LOG_TAG } from "./servicecue-legacy-names.js";
import { announceServiceCueListsSaved } from "./servicecue-lists-changed.js";
import { serviceCueRolesStore } from "./servicecue-roles-store.js";
import { migrateLayouts } from "./servicecue-layout-migration.js";
import { assignSlugs, isSlug, LayoutNameRefused, prepareLayoutsImport, prepareLayoutsSave, type Reserved } from "./servicecue-slug.js";

// No starter layouts. They used to hardcode category names — "Audio", "Stage Manager",
// "MD + Playback Tech" — which only exist in some churches, and in this org only in some
// service types, so a fresh install got layouts whose columns rendered empty. A layout
// is cheap to add; a wrong one that looks broken is not.
const store = new DataStore<ServiceCueLayout[]>("servicecue-layouts.json", [], "config", {
  renamedFrom: { filename: "scriptview-layouts.json", logTag: SERVICECUE_LOG_TAG },
  // One bad field never refuses the backup: a malformed slug or autoNamed is dropped (a
  // slug is then given again from the name, as for a layout that never had one), and an
  // entry the reader cannot take is restored as it is, for the reader to skip and keep
  // (splitStored). Each is said on a [config-snapshot] line. Only a file that is not a
  // list is refused.
  restoreCheck: checked((raw) =>
    asArray(raw, "the ServiceCue layouts").map((entry, i) => {
      const what = `servicecue-layouts.json layout ${i + 1}`;
      if (!isRecord(entry)) {
        restoredAround(what, entry, "kept as it is, for the reader to skip");
        return entry;
      }
      let l: Record<string, unknown> = entry;
      if (l.slug !== undefined && !isSlug(l.slug)) {
        restoredAround(`${what}'s slug`, l.slug, "dropped; the layout is given an address from its name");
        const { slug: _slug, ...rest } = l;
        l = rest;
      }
      if (l.autoNamed !== undefined && typeof l.autoNamed !== "boolean") {
        restoredAround(`${what}'s autoNamed`, l.autoNamed, "dropped");
        const { autoNamed: _flag, ...rest } = l;
        l = rest;
      }
      const problem = layoutProblem(l, what);
      if (problem) restoredAround(what, problem, "kept as it is, for the reader to skip");
      return l;
    }),
  ),
});

store.onSaved(announceServiceCueListsSaved);

/** Said once per distinct set of unreadable layouts, not on every read: load() runs on every GET and publish cycle. */
const unreadableLog = new RepeatLog("[servicecue-layouts] skipped stored layouts no reader takes, kept on disk:");

/**
 * The layouts that can be read, and the stored entries that cannot (splitStored). Every
 * write below puts the unreadable ones back after the rest, untouched: the reader leaves
 * them out, and nothing deletes them.
 */
async function read(): Promise<{ layouts: ServiceCueLayout[]; unreadable: unknown[]; reserved: Reserved }> {
  const raw: unknown = await store.load();
  const list: unknown[] = Array.isArray(raw) ? raw : [];
  const { readable, unreadable, problems } = splitStored(list);
  const reserved = reservedBy(unreadable);
  const said = problems.length ? unreadableLog.fail(problems.join(" "), Date.now()) : unreadableLog.ok(Date.now());
  if (said.line) console.warn(scrub(said.line));
  const roles = await serviceCueRolesStore.load();
  // Migrated against roles served as the defaults, the layouts would be saved
  // pointing at roles the real file does not hold. And once either file has
  // failed a read, its save is refused, so the migration would stop half-way.
  // Slugs are only added to what is returned, never written, for the same reason.
  if (store.refusingSaves() || serviceCueRolesStore.refusingSaves()) {
    return { layouts: assignSlugs(readable.map(knownFields), reserved.slugs), unreadable, reserved };
  }
  const migrated = migrateLayouts(readable as unknown as ServiceCueLayout[], roles);
  const slugged = assignSlugs(migrated.layouts, reserved.slugs);
  // Runs on every load rather than behind a version stamp, so it must be idempotent —
  // only persist when the migration or the slugs actually changed something. A field a
  // layout does not have is left out of what is returned, not written away on a read:
  // the next save drops it, and says so (withKnownFields).
  if (JSON.stringify(slugged) !== JSON.stringify(readable)) {
    await store.save([...slugged, ...(unreadable as ServiceCueLayout[])]);
    await serviceCueRolesStore.save(migrated.roles);
    console.log("[servicecue-layouts] migrated saved layouts (category names to roles, URL slugs)");
  }
  const layouts = slugged.map((l) => knownFields(l as unknown as Record<string, unknown>));
  return { layouts, unreadable, reserved };
}

async function load(): Promise<ServiceCueLayout[]> {
  return (await read()).layouts;
}

export const serviceCueLayoutsStore = {
  load,

  /** The ids of stored entries the reader leaves out (splitStored). A view pinned to one
   *  keeps its pin: the layout is still on disk, waiting to be repaired. */
  async unreadableIds(): Promise<string[]> {
    return [...(await read()).reserved.ids];
  },

  /** Saves the list and returns it as stored, with the slugs the server decided (see
   *  prepareLayoutsSave). Throws LayoutNameRefused, having written nothing, for a name
   *  the rules refuse. */
  async save(layouts: ServiceCueLayout[]): Promise<ServiceCueLayout[]> {
    const { layouts: stored, unreadable, reserved } = await read();
    const incoming = withKnownFields(layouts as unknown as Record<string, unknown>[], "a layout save");
    const tooBig = layoutsSizeRefusal(incoming, stored);
    if (tooBig) throw new LayoutNameRefused(tooBig);
    const out = prepareLayoutsSave(incoming, stored, reserved);
    await store.save([...out, ...(unreadable as ServiceCueLayout[])]);
    return out;
  },

  /** Appends layouts from an export file, whose ids the caller has checked are new. Never
   *  refuses: a name already here is changed to a free one, and `renamed` says which (see
   *  prepareLayoutsImport). */
  async importLayouts(incoming: ServiceCueLayout[]): Promise<{ from: string; to: string }[]> {
    const { layouts: stored, unreadable, reserved } = await read();
    const { layouts, renamed } = prepareLayoutsImport(withKnownFields(incoming as unknown as Record<string, unknown>[], "a layout import"), stored, reserved);
    await store.save([...layouts, ...(unreadable as ServiceCueLayout[])]);
    return renamed;
  },
};
