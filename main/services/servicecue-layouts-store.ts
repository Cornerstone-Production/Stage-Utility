// Persists ServiceCue layouts — named sets of columns for the rundown pages. A flat
// list shared across every service type; columns reference category ROLES so one
// layout resolves correctly whatever a given service type calls a department (see
// servicecue-roles-store.ts).

import type { ServiceCueLayout } from "../types/stage.js";
import { DataStore } from "./data-store.js";
import { asArray, checked, restoredAround, restoredEntry } from "./restore-check.js";
import { whichEntry } from "./kept-entries.js";
import { isRecord } from "../types/is-record.js";
import { RepeatLog } from "./repeat-log.js";
import { scrub } from "./scrub.js";
import { fitLayoutsImport, type ImportCut, knownFields, layoutProblem, layoutsSizeRefusal, MAX_LAYOUTS, reservedBy, splitStored, withKnownFields } from "./servicecue-layout-shape.js";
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
        restoredEntry("servicecue-layouts", whichEntry("servicecue-layouts.json", i, entry), "not an object; kept as it is, for the reader to skip");
        return entry;
      }
      let l: Record<string, unknown> = entry;
      if (l.slug !== undefined && !isSlug(l.slug)) {
        restoredAround("servicecue-layouts", `${what}'s slug`, l.slug, "dropped; the layout is given an address from its name");
        const { slug: _slug, ...rest } = l;
        l = rest;
      }
      if (l.autoNamed !== undefined && typeof l.autoNamed !== "boolean") {
        restoredAround("servicecue-layouts", `${what}'s autoNamed`, l.autoNamed, "dropped");
        const { autoNamed: _flag, ...rest } = l;
        l = rest;
      }
      const problem = layoutProblem(l, what);
      if (problem) restoredEntry("servicecue-layouts", whichEntry("servicecue-layouts.json", i, l), `${problem} Kept as it is, for the reader to skip`);
      return l;
    }),
  ),
});

store.onSaved(announceServiceCueListsSaved);

/** Said once per distinct set of unreadable layouts, not on every read: load() runs on every GET and publish cycle. */
const unreadableLog = new RepeatLog("[servicecue-layouts] skipped stored layouts no reader takes, kept on disk:");

/** A stored list split as the reader takes it (splitStored), and what the entries no
 *  reader takes reserve. Pure, so the writes below can do it inside update(). */
function splitList(raw: unknown): { readable: Record<string, unknown>[]; unreadable: unknown[]; problems: string[]; reserved: Reserved } {
  const { readable, unreadable, problems } = splitStored(Array.isArray(raw) ? raw : []);
  return { readable, unreadable, problems, reserved: reservedBy(unreadable) };
}

/** The readable layouts of a stored list as the reader returns them: slugged around the
 *  reserved ones, and only the fields a layout has. Pure. */
function storedLayouts(readable: Record<string, unknown>[], reserved: Reserved): ServiceCueLayout[] {
  return assignSlugs(readable as unknown as ServiceCueLayout[], reserved.slugs).map((l) => knownFields(l as unknown as Record<string, unknown>));
}

/**
 * The layouts that can be read, and the stored entries that cannot (splitStored). Every
 * write below puts the unreadable ones back after the rest, untouched: the reader leaves
 * them out, and nothing deletes them.
 */
async function read(): Promise<{ layouts: ServiceCueLayout[]; unreadable: unknown[]; reserved: Reserved }> {
  const raw: unknown = await store.load();
  const { readable, unreadable, problems, reserved } = splitList(raw);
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
  // only persist when the migration or the slugs actually changed something. Compared
  // before knownFields: a field a layout does not have is left out of what is
  // returned, not written away on a read; the next save drops it, and says so
  // (withKnownFields).
  if (JSON.stringify(slugged) === JSON.stringify(readable)) {
    return { layouts: slugged.map((l) => knownFields(l as unknown as Record<string, unknown>)), unreadable, reserved };
  }
  // Roles first, migrated against the roles committed when that write runs; then
  // the layouts, only if still what was read (a save since was built by the newer
  // code) and only if every role they name is still stored at that moment. A
  // layout with columnRoles reads as migrated and is never repaired, so a roles
  // save landing between the two writes means migrating again, not writing. The
  // unreadable entries go back untouched after the rest.
  for (let attempt = 0; attempt < 3; attempt++) {
    let layouts = slugged;
    await serviceCueRolesStore.update((current) => {
      const now = migrateLayouts(readable as unknown as ServiceCueLayout[], current);
      layouts = assignSlugs(now.layouts, reserved.slugs);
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
      return [...layouts, ...(unreadable as ServiceCueLayout[])];
    });
    if (outcome === "wrote") {
      console.log("[servicecue-layouts] migrated saved layouts (category names to roles, URL slugs)");
      return { layouts: layouts.map((l) => knownFields(l as unknown as Record<string, unknown>)), unreadable, reserved };
    }
    if (outcome === "changed") {
      const now = splitList(await store.load());
      return { layouts: storedLayouts(now.readable, now.reserved), unreadable: now.unreadable, reserved: now.reserved };
    }
  }
  console.warn("[servicecue-layouts] the roles kept changing during the layouts migration; it runs again on the next read");
  return { layouts: assignSlugs(readable.map(knownFields), reserved.slugs), unreadable, reserved };
}

/** How many layouts a log line names by name; the rest are counted. */
const CUT_SHOWN = 10;

/** What an import cut, for one log line: each layout left out or cut, the first few by name. */
function cutLine(cut: readonly ImportCut[]): string {
  const part = (dropped: boolean, verb: string) => {
    const these = cut.filter((c) => c.dropped === dropped);
    if (!these.length) return [];
    const shown = these.slice(0, CUT_SHOWN).map((c) => `"${c.name}" (${c.what})`).join(", ");
    return [`${verb} ${these.length}: ${shown}${these.length > CUT_SHOWN ? ` and ${these.length - CUT_SHOWN} more` : ""}`];
  };
  return `held its layouts to the limits a save is held to: ${[...part(true, "left out"), ...part(false, "cut to fit")].join("; ")}`;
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
   *  the rules refuse or a list too big. Built inside the store's queue on the list
   *  committed then, the unreadable entries put back after it untouched. */
  async save(layouts: ServiceCueLayout[]): Promise<ServiceCueLayout[]> {
    await read(); // migrates what is stored first, if it needs it
    const incoming = withKnownFields(layouts as unknown as Record<string, unknown>[], "a layout save");
    let out: ServiceCueLayout[] = [];
    await store.update((current) => {
      const { readable, unreadable, reserved } = splitList(current);
      const stored = storedLayouts(readable, reserved);
      const tooBig = layoutsSizeRefusal(incoming, stored);
      if (tooBig) throw new LayoutNameRefused(tooBig);
      out = prepareLayoutsSave(incoming, stored, reserved);
      return [...out, ...(unreadable as ServiceCueLayout[])];
    });
    return out;
  },

  /** Appends layouts from an export file, whose ids the caller has checked are new. Never
   *  refuses: what is past a limit a save is held to is cut to fit or left out, and `cut`
   *  says which (fitLayoutsImport), and a name already here is changed to a free one, and
   *  `renamed` says which (prepareLayoutsImport). Built inside the store's queue, as save() is. */
  async importLayouts(incoming: ServiceCueLayout[]): Promise<{ renamed: { from: string; to: string }[]; cut: ImportCut[] }> {
    await read(); // migrates what is stored first, if it needs it
    const known = withKnownFields(incoming as unknown as Record<string, unknown>[], "a layout import");
    let renamed: { from: string; to: string }[] = [];
    let cut: ImportCut[] = [];
    await store.update((current) => {
      const { readable, unreadable, reserved } = splitList(current);
      const stored = storedLayouts(readable, reserved);
      const fitted = fitLayoutsImport(known, MAX_LAYOUTS - stored.length);
      const out = prepareLayoutsImport(fitted.layouts, stored, reserved);
      renamed = out.renamed;
      cut = fitted.cut;
      return [...out.layouts, ...(unreadable as ServiceCueLayout[])];
    });
    if (cut.length) console.warn(scrub(`[servicecue] a layout import ${cutLine(cut)}`));
    return { renamed, cut };
  },
};
