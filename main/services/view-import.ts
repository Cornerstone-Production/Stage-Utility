// Merge a bundle into this install.
//
// The substantive difference from a config snapshot restore: that REPLACES whole
// files, this merges into files that already hold the operator's other views. So
// every write here is additive, and nothing local is ever overwritten — not a
// view, not a name, not a target definition.

import { randomUUID } from "node:crypto";
import { errorMessage } from "./errors.js";
import { replyText } from "./reply-error.js";
import { freeName } from "./first-free.js";

import { remapBundle, rewriteFeedIds } from "./view-remap.js";
import { planBundleFeeds, type BundleFeedPlan } from "./video/bundle-feeds.js";
import { MAX_FEEDS } from "./video/feed-input.js";
import { loadFeedsFile } from "./video/feed-store.js";
import { assertVideoBundle, VIDEO_FEEDS_BUNDLE_KIND } from "./video/feed-transfer.js";
import { videoService } from "./video/video-service.js";
import { collectRefsFrom } from "./view-refs.js";
import { runActionButtonMigration } from "./action-button-migration.js";
import { bundleScreenProblem, carriedFields, MAX_BUNDLE_SCREENS, pruneBundle, slugOf } from "./screen-bundle.js";
import { messagingStore } from "./messaging-store.js";
import { plural } from "./plural.js";
import { checkViewFields, viewsStore } from "./views-store.js";
import { stageController } from "./stage-controller.js";
import { settingsStore } from "./settings-store.js";
import { slotsStore, type NewBoard } from "./slots-store.js";
import { stripResolvedFields } from "./slot-resolver.js";
import { fitColumnWidth, isSavedLayout, MAX_BOARD_NAME, MAX_COLUMN_WIDTH_IN, slotListProblem } from "./slot-shape.js";
import { PatchLinksNotUpdated, patchStore } from "./patch-store.js";
import { presetsStore } from "./presets-store.js";
import { scrub, scrubCause } from "./scrub.js";
import { holdStoredNumber } from "./settings-rules.js";
import { notesStore } from "./notes-store.js";
import { adoptLegacyViewFields, bundledServiceCueLayouts } from "./servicecue-legacy-names.js";
import { serviceCueLayoutsStore } from "./servicecue-layouts-store.js";
import { layoutProblem } from "./servicecue-layout-shape.js";
import { oscManager } from "./osc-manager.js";
import { logSwitchedOn, readAsSwitchedOn } from "./osc-store.js";
import { rosstalkManager } from "./rosstalk-manager.js";
import { OSC_CONFIG_RULES, OSC_SUBSCRIBE_SEC, ROSSTALK_CONFIG_RULES, fitTargetEntry, parseTargetPatch, withoutHost, type ConfigFieldRule } from "./target-list.js";
import { saveLayoutImageBytes } from "./layout-image-store.js";
import { isSafeKey } from "./safe-key.js";
import { cutText, fitOneLine, isOneLine, isRecord } from "../types/is-record.js";
import { hasLegacyGridFields, migrateBoards, withFreshIds } from "./slot-boards.js";
import { walkLayoutObjects } from "./layout-walk.js";
import { MAX_VIEW_NAME } from "../types/views.js";
import type { PatchFile, Slot } from "../types/stage.js";
import { clampTextSize } from "../types/text-size.js";
import type { BundleInclude, BundleScreen, ImportReport, UnresolvableRef, ViewBundle } from "../types/view-bundle.js";
import type { Output, View } from "../types/views.js";
import { readNotes } from "../types/notes.js";
import { DEFAULT_VIDEO_PORTS } from "../types/video.js";

/**
 * Everything checked BEFORE anything is written.
 *
 * A throw partway through leaves views on disk that the controller does not know
 * about, and the next thing to save the view list would erase them. So the file
 * is either good enough to apply whole or refused whole, and the shapes the app
 * would otherwise reject on its own write path are rejected here too.
 */
function assertBundle(b: unknown): asserts b is ViewBundle {
  if (!isRecord(b)) throw new Error("import — not a JSON object");
  const o = b;
  if (o.kind !== "stage-utility-view" && o.kind !== "stage-utility-screens") {
    // Named, because picking the config snapshot by mistake is the likely error
    // and "invalid file" would teach nobody anything.
    throw new Error(`import — this is a "${String(o.kind)}" file, not a view export`);
  }
  if (o.version !== 1) throw new Error(`import — unsupported version ${String(o.version)}`);
  const withScreens = o.kind === "stage-utility-screens";
  // A file of screens that show nothing has no views to carry.
  if (!Array.isArray(o.views) || (o.views.length === 0 && !withScreens)) throw new Error("import — no views in the file");

  const seenIds = new Set<string>();
  for (const raw of o.views as unknown[]) {
    const v = raw as Record<string, unknown> | null;
    if (!v || typeof v !== "object") throw new Error("import — a view in the file is not an object");
    if (typeof v.id !== "string" || !v.id) throw new Error("import — a view in the file has no id");
    if (typeof v.name !== "string" || !v.name) throw new Error(`import — view ${v.id} has no name`);
    if (typeof v.kind !== "string" || !v.kind) throw new Error(`import — view ${v.id} has no kind`);
    // Two views sharing an id would collapse to one minted id, so both would be
    // stored under it and deleting either would remove both.
    if (seenIds.has(v.id)) throw new Error(`import — the file has two views with id ${v.id}`);
    seenIds.add(v.id);
    // Every field, by the check a restore applies to views.json: a view stored
    // with a field a save would refuse is one a restore has to clean or leave out.
    // Read through the legacy-field adoption the import itself applies below.
    const [adopted] = adoptLegacyViewFields([v]);
    checkViewFields(adopted as Record<string, unknown>, (field, value, problem) => {
      throw new Error(`import — view "${cutText(v.name as string, 80)}": its ${field} ${problem} (it is ${cutText(JSON.stringify(value) ?? String(value), 80)})`);
    });
  }

  if (withScreens) assertScreens(o.screens, seenIds);
  else if (o.screens !== undefined) throw new Error('import — a "stage-utility-view" file holds no screens, and this one lists some');

  if (o.feeds !== undefined) assertFeeds(o.feeds);

  const sd = o.sideData as Record<string, unknown> | undefined;
  if (sd != null && typeof sd !== "object") throw new Error("import — sideData is not an object");
  // Read after the views are written, so a wrong shape here threw with them
  // already stored, and a retry stored them twice.
  if (sd?.notes != null && !isRecord(sd.notes)) throw new Error("import — notes is not an object");
  if (o.images != null && !isRecord(o.images)) throw new Error("import — images is not an object");
  if (o.missingImages != null && !(Array.isArray(o.missingImages) && o.missingImages.every((m) => typeof m === "string"))) {
    throw new Error("import — missingImages is not a list of image names");
  }
  if (o.omittedImages != null && !(Array.isArray(o.omittedImages) && o.omittedImages.every((m) => typeof m === "string"))) {
    throw new Error("import — omittedImages is not a list of image names");
  }
  for (const [key, byServiceType] of Object.entries((sd?.slots ?? {}) as Record<string, unknown>)) {
    for (const [st, rows] of Object.entries((byServiceType ?? {}) as Record<string, unknown>)) {
      const problem = slotListProblem(rows);
      if (problem) throw new Error(`import — the slot rows for ${key}/${st}: ${problem}`);
    }
  }
  if (sd?.boards != null) {
    if (typeof sd.boards !== "object" || Array.isArray(sd.boards)) throw new Error("import — boards is not an object");
    for (const [id, raw] of Object.entries(sd.boards as Record<string, unknown>)) {
      const b = raw as Record<string, unknown> | null;
      if (!b || typeof b !== "object" || typeof b.name !== "string" || !b.name.trim()) {
        throw new Error(`import — board ${id} has no name`);
      }
      const w = b.columnWidthIn;
      if (w != null && !(typeof w === "number" && Number.isFinite(w) && w > 0)) {
        throw new Error(`import — board "${b.name}" has a column width that is not a positive number`);
      }
    }
  }

  // The plan-export sections. All optional — a view export has none of them, and
  // an older file is read exactly as it always was. Present and the wrong shape
  // refuses the WHOLE file, like everything above: half a plan landed is worse
  // than none, because the operator is told it worked.
  const plan = o.plan as Record<string, unknown> | undefined;
  if (plan != null) {
    if (typeof plan !== "object" || Array.isArray(plan)) throw new Error("import — plan is not an object");
    if (typeof plan.serviceTypeId !== "string" || !plan.serviceTypeId) {
      throw new Error("import — the plan section has no service type id");
    }
    if (typeof plan.serviceTypeName !== "string") throw new Error("import — the plan section has no service type name");
    if (plan.slotsScope !== "type" && plan.slotsScope !== "all") {
      throw new Error(`import — the plan section has an unknown slots scope "${String(plan.slotsScope)}"`);
    }
  }

  if (o.targets != null) {
    const targets = o.targets;
    if (!isRecord(targets)) throw new Error("import — targets is not an object");
    if (Array.isArray(targets.osc)) targets.osc = targets.osc.map(holdSubscribeInterval).map((t) => fitImportedTarget(t, "OSC", OSC_CONFIG_RULES));
    if (Array.isArray(targets.rosstalk)) targets.rosstalk = targets.rosstalk.map((t) => fitImportedTarget(t, "RossTalk", ROSSTALK_CONFIG_RULES));
    assertTargetList(targets.osc, "osc", "OSC", OSC_CONFIG_RULES);
    assertTargetList(targets.rosstalk, "rosstalk", "RossTalk", ROSSTALK_CONFIG_RULES);
  }

  if (o.roots != null) {
    if (!Array.isArray(o.roots) || o.roots.some((r) => typeof r !== "string" || !r)) {
      throw new Error("import — roots is not a list of view ids");
    }
    // A root naming no view in the file is refused whole, like everything else
    // here. Filtered out instead, it emptied the walk the rebind list is built
    // from: the operator was told there was no hardware to re-point, on a file
    // whose roots the importer could not find at all.
    for (const r of o.roots as string[]) {
      if (!seenIds.has(r)) throw new Error(`import — roots names a view that is not in the file: ${r}`);
    }
  }

  if (sd?.patchVariants != null) {
    if (!Array.isArray(sd.patchVariants)) throw new Error("import — patchVariants is not a list");
    for (const raw of sd.patchVariants as unknown[]) {
      const e = raw as Record<string, unknown> | null;
      if (!e || typeof e !== "object") throw new Error("import — a patch variant entry is not an object");
      if (typeof e.sheetId !== "string" || typeof e.sheetName !== "string") {
        throw new Error("import — a patch variant entry does not name its sheet");
      }
      const v = e.variant;
      if (!isRecord(v)) {
        throw new Error(`import — the patch variant for "${e.sheetName}" is not an object`);
      }
      if (typeof v.id !== "string" || !v.id || typeof v.name !== "string") {
        throw new Error(`import — the patch variant for "${e.sheetName}" has no id or name`);
      }
      // An `overrides` that is not a record would be written straight onto the
      // operator's sheet and read back by the patch editor as the endpoint map.
      if (v.overrides == null || typeof v.overrides !== "object" || Array.isArray(v.overrides)) {
        throw new Error(`import — the patch variant "${v.name}" has no override map`);
      }
    }
  }

  if (sd?.presets != null) {
    if (!Array.isArray(sd.presets)) throw new Error("import — presets is not a list");
    for (const raw of sd.presets as unknown[]) {
      const p = raw as Record<string, unknown> | null;
      if (!p || typeof p !== "object") throw new Error("import — a preset is not an object");
      if (typeof p.id !== "string" || !p.id || typeof p.name !== "string") {
        throw new Error("import — a preset has no id or name");
      }
      const problem = slotListProblem(p.slots);
      if (problem) throw new Error(`import — preset "${p.name}": its slots ${problem}`);
    }
  }
}

/** A file's screens, each held to what a config restore takes and showing a view in `viewIds`. */
function assertScreens(list: unknown, viewIds: ReadonlySet<string>): void {
  if (!Array.isArray(list) || list.length === 0) throw new Error("import — no screens in the file");
  if (list.length > MAX_BUNDLE_SCREENS) throw new Error(`import — the file holds ${list.length} screens; one import takes at most ${MAX_BUNDLE_SCREENS}`);
  const seen = new Set<string>();
  for (const [i, raw] of list.entries()) {
    const problem = bundleScreenProblem(raw, i, viewIds);
    if (problem) throw new Error(`import — ${problem}`);
    const { id } = raw as BundleScreen;
    if (seen.has(id)) throw new Error(`import — the file has two screens with id ${cutText(id, 80)}`);
    seen.add(id);
  }
}

/**
 * A file's video feeds, held to the rules of the feeds' own import. A password refuses the
 * file: an export never writes one, so it came from somewhere that would expect it kept. A
 * feed whose own content this server cannot take is not refused here: planBundleFeeds says
 * why, and that one feed is left out, as the feeds' own import does.
 */
function assertFeeds(list: unknown): void {
  try {
    assertVideoBundle({ kind: VIDEO_FEEDS_BUNDLE_KIND, version: 1, feeds: list }, DEFAULT_VIDEO_PORTS);
  } catch (err) {
    throw new Error(`import — the video feeds: ${errorMessage(err)}`, { cause: err });
  }
  for (const feed of list as Record<string, unknown>[]) {
    const id = String(feed.id);
    if (typeof feed.name !== "string" || !isRecord(feed.source)) throw new Error(`import — video feed ${id} has no name or source`);
    if (Object.hasOwn(feed, "password") || Object.hasOwn(feed.source, "password")) {
      throw new Error(`import — video feed ${id} has a password in it, which this file may not carry; take it out, and type it in on Video feeds after the import`);
    }
    if (feed.needsPassword !== undefined && feed.needsPassword !== true) throw new Error(`import — video feed ${id}'s needsPassword must be true, or left out`);
  }
}

/** Refuse, before anything is written, an import whose new feeds would pass the most a server keeps. */
function assertRoomForFeeds(plan: readonly BundleFeedPlan[], here: number): void {
  const adding = plan.filter((p) => p.outcome === "add").length;
  if (adding > 0 && here + adding > MAX_FEEDS) {
    throw new Error(`import — this server keeps at most ${MAX_FEEDS} video feeds and has ${here}; the file would add ${adding}. Turn the video feeds switch off to import without them`);
  }
}

/** Add the file's feeds that `plan` says are new, all of them or none, and none is a throw. */
async function addFeeds(bundle: ViewBundle, plan: readonly BundleFeedPlan[]): Promise<{ feeds: ImportReport["feeds"]; skipped: string[] }> {
  const byId = new Map((bundle.feeds ?? []).map((f) => [f.id, f]));
  const adding = plan.flatMap((p) => {
    const feed = byId.get(p.from);
    return p.outcome === "add" && p.to !== null && feed ? [{ ...feed, id: p.to, name: p.as ?? feed.name, fileName: feed.name }] : [];
  });
  const result = await videoService.importFeeds({
    bundle: {
      kind: VIDEO_FEEDS_BUNDLE_KIND,
      version: 1,
      source: bundle.source,
      feeds: adding.map(({ needsPassword: _needs, fileName: _name, ...feed }) => feed),
    },
    // "" is the review of a feed that was not here: one added under the same id since is left as it is.
    expect: Object.fromEntries(adding.map((f) => [f.id, ""])),
  });
  if (!result.ok) throw new Error(result.error);
  const landed = new Set(result.report.addedIds);
  const added = adding.filter((f) => landed.has(f.id));
  return {
    feeds: {
      added: added.map(({ id, name, fileName }) => ({ id, name, ...(name === fileName ? {} : { renamedFrom: cutText(fileName, 200) }) })),
      used: [],
      needPassword: added.filter((f) => f.needsPassword).map(({ id, name }) => ({ id, name })),
      newPushPasswords: result.report.newPushPasswords,
    },
    skipped: result.report.skipped.map((k) => `video feed "${k.name}" — ${k.reason}`),
  };
}

/** The file cut down to what the review chose (pruneBundle). An id the file does not hold
 *  is a caller asking for something it would not get, so it refuses. */
function chosenFrom(bundle: ViewBundle, include: BundleInclude): ViewBundle {
  for (const [what, wanted, held] of [["screen", include.screens, bundle.screens ?? []], ["view", include.views, bundle.views]] as const) {
    const ids = new Set(held.map((x) => x.id));
    const unknown = wanted.find((id) => !ids.has(id));
    if (unknown !== undefined) throw new Error(`import — include names a ${what} that is not in the file: ${cutText(unknown, 80)}`);
  }
  const kept = pruneBundle(bundle, include);
  if (kept.views.length + (kept.screens?.length ?? 0) === 0) throw new Error("import — nothing in the file was chosen");
  return kept;
}

/**
 * Make the file's screens under the ids already given to them, each showing the view its
 * own became. One write: all of them or none, and none is a throw.
 */
async function landScreens(
  screens: readonly BundleScreen[],
  outputIdMap: ReadonlyMap<string, string>,
  viewIdMap: ReadonlyMap<string, string>,
): Promise<Pick<ImportReport, "screens" | "linksLeftOff" | "groupsMissing">> {
  await messagingStore.init();
  const groups = messagingStore.get().groups;
  const known = new Set(groups.map((g) => g.name));
  const names = new Set(stageController.getOutputs().map((o) => o.name));
  const groupsMissing: ImportReport["groupsMissing"] = [];
  const fileNames = new Map<string, string>();
  const list = screens.map((screen): Output => {
    const { id: fileId, name: fileName, slug, viewId, textSize, groups: inGroups = [], ...options } = carriedFields(screen);
    const id = outputIdMap.get(fileId)!;
    const name = freeName(isOneLine(fileName, MAX_VIEW_NAME) ? fileName : fitOneLine(fileName, MAX_VIEW_NAME - 16) || id, names, MAX_VIEW_NAME);
    names.add(name);
    fileNames.set(id, fileName);
    for (const group of inGroups) if (!known.has(group)) groupsMissing.push({ screen: name, group });
    const joined = groups.filter((g) => inGroups.includes(g.name)).map((g) => g.id);
    return {
      ...options,
      id,
      name,
      viewId: viewId === null ? null : viewIdMap.get(viewId)!,
      ...(slugOf(slug) ? { slug: slugOf(slug) } : {}),
      ...(textSize === undefined ? {} : { textSize: clampTextSize(textSize) }),
      ...(joined.length > 0 ? { groups: joined } : {}),
    };
  });
  const { added, slugsLeftOff } = await stageController.addImportedOutputs(list);
  const nameOf = new Map(added.map((o) => [o.id, o.name]));
  return {
    screens: added.map(({ id, name, slug }) => {
      const from = fileNames.get(id)!;
      return { id, name, ...(slug ? { slug } : {}), ...(from === name ? {} : { renamedFrom: cutText(from, 200) }) };
    }),
    linksLeftOff: slugsLeftOff.map(({ id, slug }) => ({ id, name: nameOf.get(id)!, slug })),
    groupsMissing,
  };
}

/**
 * An OSC target's subscribe interval held to OSC_SUBSCRIBE_SEC rather than
 * refused: a file exported before the range existed can hold any number, and
 * refusing it refused the whole view. A number is rounded and clamped; anything
 * else is left out, so the target runs at the default. One line says which.
 */
function holdSubscribeInterval(entry: unknown): unknown {
  if (!isRecord(entry) || !isRecord(entry.config) || !Object.hasOwn(entry.config, "subscribeIntervalSec")) return entry;
  const v = entry.config.subscribeIntervalSec;
  const held = holdStoredNumber(v, OSC_SUBSCRIBE_SEC);
  const config = { ...entry.config };
  const who = `OSC target "${String(entry.name ?? entry.id)}"`;
  if (held.kind === "left-out") {
    delete config.subscribeIntervalSec;
    console.log(`[view-import] ${scrub(who)}: subscribe interval ${scrub(JSON.stringify(v) ?? String(v))} is not a number; imported unset, so it runs at 9 s`);
  } else {
    config.subscribeIntervalSec = held.value;
    if (held.changed) {
      console.log(
        `[view-import] ${scrub(who)}: subscribe interval ${scrub(JSON.stringify(v))} s is not a whole number of seconds from ${scrub(OSC_SUBSCRIBE_SEC.min)} to ${scrub(OSC_SUBSCRIBE_SEC.max)}; imported as ${scrub(held.value)}`,
      );
    }
  }
  return { ...entry, config };
}

/** A bundle's target made to fit what a target's own route takes (fitTargetEntry), one line saying each change. */
function fitImportedTarget(entry: unknown, label: string, rules: Record<string, ConfigFieldRule>): unknown {
  if (!isRecord(entry)) return entry;
  return fitTargetEntry(entry, rules, (what, value, outcome) => {
    console.log(`[view-import] ${scrub(`${label} ${what} was ${cutText(JSON.stringify(value) ?? "", 60)}; ${outcome}`)}`);
  });
}

/**
 * One list of a bundle's targets, held to what the target's own route holds a
 * PATCH to (parseTargetPatch), plus the id, name and config a stored target
 * cannot be without. An id-less entry would be saved and never found again.
 */
function assertTargetList(list: unknown, field: string, label: string, configRules: Record<string, ConfigFieldRule>): void {
  if (list == null) return;
  if (!Array.isArray(list)) throw new Error(`import — targets.${field} is not a list`);
  list.forEach((entry: unknown, i) => {
    const at = `import — ${label} target ${i + 1}`;
    if (!isRecord(entry)) throw new Error(`${at} is not an object`);
    if (typeof entry.id !== "string" || !entry.id) throw new Error(`${at} has no id`);
    if (entry.name === undefined) throw new Error(`${at} has no name`);
    if (entry.config === undefined) throw new Error(`${at} has no config`);
    try {
      parseTargetPatch(entry, { configRules });
    } catch (err) {
      throw new Error(`${at}: ${errorMessage(err)}`, { cause: err });
    }
  });
}

export interface ImportOptions {
  /** Which service type on THIS machine the plan's boards and patch assignment
   *  land under. Ignored when the file is not a plan export — a view export
   *  carries every type's boards and re-keying them would be a guess. */
  serviceTypeId?: string;
  /** What to do where the file and this machine both have something: the patch
   *  variant and its assignment, and a preset of the same id. Nothing else in a
   *  bundle can clash. Defaults to keeping what is here. */
  onClash?: "keep" | "replace";
  /** Which of the file's screens and views to bring in. Absent brings everything. */
  include?: BundleInclude;
  /** Add the file's video feeds that are not here. Off, the widgets play what is here. */
  feeds?: boolean;
}

/** Whether any view in a bundle is still in the shape from before boards: a
 *  slots view with no board pointer, or a slots widget with the old fields. */
function hasPreBoardViews(views: readonly View[]): boolean {
  return views.some((v) => {
    if (v.kind === "slots" && v.boardId === undefined) return true;
    let legacy = false;
    if (v.layout) {
      walkLayoutObjects(v.layout.objects, (o) => {
        if (o.config.type === "slots-grid" && hasLegacyGridFields(o.config)) legacy = true;
      });
    }
    return legacy;
  });
}

/**
 * A bundle with slot boards. One whose views already point at boards is
 * returned as it is; one with views from before boards has its views and slot
 * keys migrated by the same function a boot uses, with a line for each merge or
 * unused board it decides on.
 *
 * Decided by the VIEWS, not by `sideData.boards` being there: a file can carry
 * an empty `boards` beside views that point at nothing, and taking that as
 * "already migrated" imported every screen blank while reporting success.
 */
function boardsBundle(bundle: ViewBundle): ViewBundle {
  if (!hasPreBoardViews(bundle.views)) return bundle;
  const defaults = new Map<string, Map<string, Slot[]>>();
  for (const [key, byType] of Object.entries(bundle.sideData?.slots ?? {})) {
    defaults.set(key, new Map(Object.entries(byType ?? {})));
  }
  // Boards the file does carry are kept as they are, so the migration only adds.
  const carried = Object.entries(bundle.sideData?.boards ?? {});
  const now = new Date().toISOString();
  const result = migrateBoards(
    bundle.views,
    carried.length > 0
      ? {
          version: 4,
          boards: new Map(carried.map(([id, b]) => [id, { name: b.name, columnWidthIn: b.columnWidthIn ?? null, createdAt: now }])),
          defaults,
          overrides: new Map(),
        }
      : { version: 3, boards: new Map(), defaults, overrides: new Map() },
    now,
  );
  for (const line of result.log) console.log(`[view-import] ${scrub(line)}`);
  return {
    ...bundle,
    views: result.views,
    sideData: {
      ...bundle.sideData,
      slots: Object.fromEntries([...result.file.defaults].map(([id, byType]) => [id, Object.fromEntries(byType)])),
      boards: Object.fromEntries([...result.file.boards].map(([id, b]) => [id, { name: b.name, columnWidthIn: b.columnWidthIn }])),
    },
  };
}

export async function applyViewBundle(raw: unknown, opts: ImportOptions = {}): Promise<ImportReport> {
  assertBundle(raw);
  // A file exported before ServiceCue was renamed carries the old field on its
  // views and the old sideData key for its presets (read below); the views are
  // brought forward here, before anything is remapped or stored.
  //
  // A file exported before slot boards is moved onto them the way a boot moves
  // slots.json: one board per key, named after its view or widget, every slots
  // view and widget pointed at one. After this every file is read the same way.
  const whole: ViewBundle = boardsBundle({ ...raw, views: adoptLegacyViewFields(raw.views) });
  const bundle = opts.include ? chosenFrom(whole, opts.include) : whole;

  // Retyping. Only a plan export names a service type, so only a plan export can
  // be landed under a different one; for a view export the choice has no
  // meaning and is ignored rather than half-applied.
  const planned = bundle.plan;
  const targetType = planned ? (opts.serviceTypeId || planned.serviceTypeId) : null;
  const retypedFrom = planned && targetType && targetType !== planned.serviceTypeId
    ? planned.serviceTypeId
    : undefined;
  const onClash = opts.onClash ?? "keep";
  if (planned && retypedFrom) {
    // scrub() on all three: every one of them comes out of the uploaded FILE or
    // the request body, and /log is one record per line — a newline in any of
    // them forges an entry the operator cannot tell from one the server wrote.
    console.log(
      `[view-import] plan ${scrub(planned.serviceTypeName)} retyped from ${scrub(retypedFrom)} to ${scrub(targetType)}`,
    );
  }

  const existing = await viewsStore.load();

  // Which feed each Video widget ends on is settled before the views are written with it.
  const feedsHere = (await loadFeedsFile()).feeds;
  const feedPlan = planBundleFeeds(bundle.feeds ?? [], feedsHere, opts.feeds ?? false);
  assertRoomForFeeds(feedPlan, feedsHere.length);

  // The screens' ids first: a view that embeds one of them is written pointing at it.
  const incomingScreens = bundle.screens ?? [];
  const screenIds = incomingScreens.length > 0 ? await stageController.allocateOutputIds(incomingScreens.length) : [];
  const outputIdMap = new Map(incomingScreens.map((s, i) => [s.id, screenIds[i]!]));

  // The same permanence rule createView follows, and the third place this
  // allocation lived. Scanning the live ids alone only avoided COLLISIONS: it
  // happily handed an imported view the id of one the operator had deleted,
  // which slots.json, bookmarks and QR codes all still point at.
  //
  // The whole remap runs inside the settings write queue so the floor is read,
  // advanced once per imported view and written as a single step. remapBundle is
  // synchronous CPU work, which is what makes that safe to do in there.
  const { views: remapped, viewIdMap, objectIdMap } = await settingsStore.allocateIds("view", (next) => {
    const usedIds = new Set(existing.map((v) => v.id));
    return remapBundle(bundle.views as View[], () => {
      const id = next([...usedIds]);
      usedIds.add(id);
      return id;
    }, outputIdMap);
  });
  const views = rewriteFeedIds(remapped, new Map(feedPlan.flatMap((p) => (p.to === null ? [] : [[p.from, p.to]]))));

  // Boards get ids of their own here, like views and objects: a board id from
  // the source means nothing on this machine, and may name somebody's board.
  const skipped: string[] = [];
  const incomingBoards = bundle.sideData?.boards ?? {};
  const boardIdMap = new Map<string, string>();
  for (const id of new Set([...Object.keys(incomingBoards), ...Object.keys(bundle.sideData?.slots ?? {})])) {
    boardIdMap.set(id, `b-${randomUUID()}`);
  }
  // A pointer at a board the file does not carry is cleared and named: kept, it
  // could name a board that happens to exist here under the same id.
  const pointAt = (boardId: string | null | undefined, what: string): string | null => {
    if (typeof boardId !== "string" || !boardId) return null;
    const mapped = boardIdMap.get(boardId);
    if (!mapped) skipped.push(`${what} pointed at a slot board that is not in the file; it now shows none`);
    return mapped ?? null;
  };

  const takenNames = new Set(existing.map((v) => v.name));
  const reportViews: ImportReport["views"] = [];
  const named = views.map((v) => {
    // Fitted to what a rename takes, as a board's name is: the file may come from
    // a build that held names to nothing. A cut is reported as a rename.
    const name = freeName(isOneLine(v.name, MAX_VIEW_NAME) ? v.name : fitOneLine(v.name, MAX_VIEW_NAME - 16) || v.id, takenNames, MAX_VIEW_NAME);
    takenNames.add(name);
    reportViews.push(name === v.name ? { id: v.id, name } : { id: v.id, name, renamedFrom: cutText(v.name, 200) });
    let next: View = { ...v, name };
    if (v.kind === "slots") {
      if (v.boardId !== undefined) next = { ...next, boardId: pointAt(v.boardId, `"${name}"`) };
    } else if (v.boardId !== undefined) {
      // A pointer kept from an earlier life as a slots screen. Nothing shows it,
      // and export ships no board for it, so missing from the file is the usual
      // case and no loss: kept when its board did travel, dropped quietly when not.
      const { boardId: dormant, ...rest } = next;
      const mapped = typeof dormant === "string" ? boardIdMap.get(dormant) : undefined;
      next = mapped ? { ...rest, boardId: mapped } : rest;
    }
    if (next.layout) {
      const objects = structuredClone(next.layout.objects);
      walkLayoutObjects(objects, (o) => {
        if (o.config.type === "slots-grid") o.config = { ...o.config, boardId: pointAt(o.config.boardId, `a slots widget on "${name}"`) };
      });
      next = { ...next, layout: { ...next.layout, objects } };
    }
    return next;
  });

  // Keyed by the board that ends up on disk — (board, service type) — and
  // holding the row count of whatever wrote it LAST. Counting writes instead
  // double counted the retyped "all"-scope case, where the file's own board for
  // the chosen type and the retyped source board land on the same key and only
  // the second survives: the report claimed two boards and the rows of both.
  const landedBoards = new Map<string, number>();
  const boardNames = new Set([...(await slotsStore.listBoards()).values()].map((b) => b.name));
  const createdAt = new Date().toISOString();
  const newBoards: NewBoard[] = [];
  for (const [oldId, newId] of boardIdMap) {
    const defaults = new Map<string, Slot[]>();
    // The source type LAST, so that on a retyped "all"-scope plan its board is
    // the one that survives under the chosen type: two entries in the file can
    // land on the same type here, and the board the operator chose to export is
    // the one they meant.
    const entries = Object.entries(Object.hasOwn(bundle.sideData?.slots ?? {}, oldId) ? bundle.sideData.slots[oldId] ?? {} : {})
      .sort((a, b) => Number(a[0] === retypedFrom) - Number(b[0] === retypedFrom));
    for (const [serviceTypeId, rows] of entries) {
      // Retyping moves ONLY the board the file's plan was exported for. Another
      // type's board (scope "all") belongs to that type on both machines.
      const landing = retypedFrom && serviceTypeId === retypedFrom ? targetType! : serviceTypeId;
      // A service type id is a KEY in the file, so it is whatever the file says.
      // slotsStore refuses a prototype-reaching key by throwing, which would
      // refuse the whole import over one row list. Dropped and named instead,
      // which is what safe-key.ts prescribes for a bundle.
      if (!isSafeKey(landing)) {
        skipped.push(`slot rows for service type "${landing}": that id cannot be stored`);
        continue;
      }
      // Fresh slot ids: two boards must never share a slot row identity.
      defaults.set(landing, withFreshIds(rows, randomUUID));
    }
    const meta = Object.hasOwn(incomingBoards, oldId) ? incomingBoards[oldId] : undefined;
    // Fitted to what a save takes rather than refused: the bundle may come from
    // a build that held names and widths to nothing.
    const carriedName = meta?.name ?? "Imported board";
    const fittedName = fitOneLine(carriedName, MAX_BOARD_NAME) || "Imported board";
    const name = freeName(fittedName, boardNames, MAX_BOARD_NAME);
    boardNames.add(name);
    if (fittedName !== carriedName) skipped.push(`a board's name was cut to "${fittedName}": a board name is one line of at most ${MAX_BOARD_NAME} characters`);
    const columnWidthIn = fitColumnWidth(meta?.columnWidthIn ?? null);
    if (columnWidthIn !== (meta?.columnWidthIn ?? null)) skipped.push(`board "${fittedName}"'s column width was set to ${MAX_COLUMN_WIDTH_IN} inches, the widest a board may be`);
    // The bundle carries defaults only (see view-export), so this is where they
    // land — an imported board starts on its defaults, with no per-plan
    // exception to inherit.
    //
    // NO CLASH BRANCH HERE, deliberately. `newId` was just minted, so every
    // board written here is one nothing on this machine has ever used. There is
    // nothing of the operator's to overwrite, and the Keep/Replace choice on the
    // import screen says as much.
    newBoards.push({ boardId: newId, meta: { name, columnWidthIn, createdAt }, layouts: { defaults } });
    for (const [type, rows] of defaults) landedBoards.set(`${newId}\u0000${type}`, rows.length);
  }
  // The boards BEFORE the views that show them, in one write, the order
  // createViewRecord keeps: a failure here refuses the import with nothing
  // written, where views saved first were left pointing at boards that never
  // landed, and the operator's retry imported every view a second time. A
  // failure after this leaves boards nothing shows, listed as unused.
  await slotsStore.createBoards(newBoards);

  // A Run an action Button in the file ignores Simulate and Disarm, so it is made a
  // cue Button with a rule of its own, as the start-up pass does. The rules are
  // written first and the views after, so a crash between them leaves rules whose
  // Buttons never landed (kept, and listed as such) and never Buttons bound to nothing.
  const actions = await runActionButtonMigration(named, { onImport: true });
  if (actions.failure) {
    console.error(scrub(actions.failure));
    skipped.push("Run an action buttons were imported unconverted: their commands could not be made, so they show Needs converting and do nothing (see the log)");
  }
  try {
    await stageController.addViews(actions.views);
  } catch (err) {
    // The boards and rules are already on disk and the views will not land: the
    // import is refused (rethrown, the save's reason intact) and the operator is
    // told what is left behind — boards the Mic slots page lists as unused, and
    // cues the Automation page shows as ownerless.
    if (newBoards.length > 0) {
      console.error(
        `[view-import] import refused after its boards were made; ${scrub(newBoards.length)} board(s) are left unused, delete them from Mic slots: ${scrub(newBoards.map((b) => b.meta.name).join(", "))}`,
      );
    }
    if (actions.cuesWritten.length > 0) {
      console.error(
        `[automation] import refused after its cues were written; kept ${scrub(actions.cuesWritten.join(", "))} with no Button, delete them from Automation`,
      );
    }
    throw err;
  }
  // After the save: a conversion whose import was refused is not one to announce.
  if (actions.line) console.log(scrub(actions.line));

  // From here the views are stored. A write that fails is returned in `skipped`
  // and logged, never thrown: thrown, the import read as failed with its views
  // already here, and the operator's retry stored every view a second time.
  const afterViews = async <T>(what: string, write: () => Promise<T>): Promise<T | null> => {
    try {
      return await write();
    } catch (err) {
      const msg = errorMessage(err);
      skipped.push(`${what} — could not be saved: ${replyText(msg)}`);
      console.error(`[view-import] ${scrubCause(`could not save (${msg}): ${what}`)}`);
      return null;
    }
  };

  const used = new Set(feedPlan.filter((p) => p.outcome === "same" || p.outcome === "here").map((p) => p.to));
  let feeds: ImportReport["feeds"] = { added: [], used: [], needPassword: [], newPushPasswords: [] };
  const feedsLeftOut: string[] = [];
  const feedNames = new Map((bundle.feeds ?? []).map((f) => [f.id, cutText(f.name, 80)]));
  if (feedPlan.some((p) => p.outcome === "add")) {
    const names = feedPlan.flatMap((p) => (p.outcome === "add" ? [`"${p.as ?? feedNames.get(p.from)}"`] : []));
    const landed = await afterViews(`${names.length === 1 ? "the video feed" : "the video feeds"} ${names.join(", ")}`, () => addFeeds(bundle, feedPlan));
    if (landed) {
      feeds = landed.feeds;
      feedsLeftOut.push(...landed.skipped);
    }
  }
  feeds.used = feedsHere.filter((f) => used.has(f.id)).map(({ id, name }) => ({ id, name }));
  if (opts.feeds) {
    for (const p of feedPlan) if (p.problem) feedsLeftOut.push(`video feed "${feedNames.get(p.from)}" — left out: ${p.problem}`);
  }
  for (const line of feedsLeftOut) console.warn(`[view-import] ${scrubCause(line)}`);
  skipped.push(...feedsLeftOut);

  const screens = incomingScreens.length > 0
    ? await afterViews(
      `${incomingScreens.length === 1 ? "the screen" : "the screens"} ${incomingScreens.map((s) => `"${cutText(s.name, 80)}"`).join(", ")}`,
      () => landScreens(incomingScreens, outputIdMap, viewIdMap),
    )
    : null;

  // Every board this import made, rows or none: a screen the file carried with
  // an empty board is still a board the operator now has.
  const slotBoards = boardIdMap.size;
  let slotRows = 0;
  for (const n of landedBoards.values()) slotRows += n;

  // Named by the view that holds the object, as the report names it: an object
  // id means nothing to the operator reading the report.
  const viewOfObject = new Map<string, string>();
  for (const v of named) {
    if (v.layout) walkLayoutObjects(v.layout.objects, (o) => viewOfObject.set(o.id, v.name));
  }
  for (const [oldId, content] of Object.entries(bundle.sideData?.notes ?? {})) {
    const newId = objectIdMap.get(oldId);
    if (!newId) continue;
    const notes = readNotes(content);
    const where = `the notes in "${viewOfObject.get(newId) ?? "an imported view"}"`;
    if (notes.dropped.length > 0) skipped.push(`${where}: ${notes.dropped.join(" and ")} could not be read, and were left out`);
    await afterViews(where, () => notesStore.set(newId, notes.content));
  }

  const svIncoming = bundledServiceCueLayouts(bundle.sideData);
  const svAfter = await serviceCueLayoutsStore.load();
  // A stored layout the reader skips still holds its id: an imported one must not take it.
  const svHave = new Set([...svAfter.map((l) => l.id), ...(await serviceCueLayoutsStore.unreadableIds())]);
  if (svIncoming.length) {
    // One pass, in the same shape as SavedList.addMissing: `svHave` has to grow
    // as we go. Filtering the add-list up front instead let two incoming presets
    // sharing an id both pass the check and both get appended, leaving a
    // duplicate id in the store.
    const add: typeof svIncoming = [];
    for (const l of svIncoming) {
      if (!isRecord(l) || typeof l.id !== "string" || typeof l.name !== "string") {
        skipped.push("a ServiceCue layout with no id or name");
        continue;
      }
      // A field of the wrong type would be stored and then skipped by every read: say so here instead.
      const problem = layoutProblem(l, `Layout "${l.name}"`);
      if (problem) {
        skipped.push(`ServiceCue layout "${l.name}": a field is not valid`);
        console.warn(`[view-import] skipped ServiceCue layout "${scrub(l.name)}": ${scrub(problem)}`);
        continue;
      }
      // A local preset of the same id wins, like a target does — but say so,
      // because the imported view then renders with the LOCAL columns.
      if (svHave.has(l.id)) skipped.push(`ServiceCue layout "${l.name}" — kept the one already here`);
      else { svHave.add(l.id); add.push(l); }
    }
    // Through the store's own rules for a name and an address, which rename rather than
    // refuse: a throw here would come after the views were written.
    const none = { renamed: [], cut: [] };
    const imported = add.length ? await afterViews("ServiceCue layouts", () => serviceCueLayoutsStore.importLayouts(add)) : none;
    // Not stored, so not here for a view to point at: named below.
    if (!imported) for (const l of add) svHave.delete(l.id);
    const { renamed, cut } = imported ?? none;
    // Past a limit a save is held to: cut to fit, or left out, and then not here for a view to point at.
    for (const c of cut) {
      if (c.dropped) svHave.delete(c.id);
      skipped.push(`ServiceCue layout "${c.name}" — ${c.dropped ? `left out: ${c.what}` : c.what}`);
    }
    for (const r of renamed) {
      const why = r.from.trim() ? "that name was taken here" : "it had no name";
      skipped.push(`ServiceCue layout "${r.from}" — imported as "${r.to}", ${why}`);
      console.log(`[view-import] ServiceCue layout "${scrub(r.from)}" imported as "${scrub(r.to)}": ${scrub(why)}`);
    }
  }

  // A view can point at a preset that was already missing at the source: export
  // ships only presets it can find. An unknown id renders as ALL columns, which
  // looks like a working display showing the wrong thing — the same reason
  // setViewServiceCueLayout refuses one.
  for (const v of named) {
    if (v.serviceCueLayoutId && !svHave.has(v.serviceCueLayoutId)) {
      skipped.push(`"${v.name}" points at a ServiceCue layout that is not in the file or here`);
    }
  }

  // Targets: add what is missing, never touch what is here. A local definition
  // is the operator's, and an import is not a reason to lose it. What is added has
  // no host: an address in a file is the source's rig, never dialled from here.
  const targetsAdded: ImportReport["targetsAdded"] = [];
  const targetsKept: ImportReport["targetsKept"] = [];

  // Through each manager's save queue, so an edit in flight and the import
  // cannot each write the file without the other.
  const note = (kind: "osc" | "rosstalk", r: { added: { id: string; name: string }[]; kept: { id: string; name: string }[] }) => {
    for (const t of r.added) targetsAdded.push({ kind, id: t.id, name: t.name });
    for (const t of r.kept) targetsKept.push({ kind, id: t.id, name: t.name });
  };
  // Read as the store reads its file: an export from an earlier release carries
  // targets it saved off, which would go silent here. Named only once added.
  if (bundle.targets?.osc?.length) {
    const { list, switchedOn } = readAsSwitchedOn(bundle.targets.osc);
    const r = await afterViews("OSC targets", () => oscManager.importTargets(list.map(withoutHost)));
    if (r) {
      note("osc", r);
      const added = new Set(r.added.map((t) => t.id));
      logSwitchedOn("view import", switchedOn.filter((t) => added.has(t.id)));
    }
  }
  if (bundle.targets?.rosstalk?.length) {
    const r = await afterViews("RossTalk targets", () => rosstalkManager.importTargets(bundle.targets!.rosstalk.map(withoutHost)));
    if (r) note("rosstalk", r);
  }

  // Images. Content-addressed, so a logo already here collapses to the same file
  // rather than duplicating.
  const images = { written: 0, shared: 0, failed: [] as string[] };
  for (const [ref, b64] of Object.entries(bundle.images ?? {})) {
    if (!ref.startsWith("layout-images/")) {
      images.failed.push(`${ref}: not a layout image`);
      continue;
    }
    try {
      const fresh = await saveLayoutImageBytes(
        ref.slice("layout-images/".length),
        Buffer.from(b64, "base64"),
      );
      if (fresh) images.written++;
      else images.shared++;
    } catch (err) {
      // Recorded and RETURNED, never swallowed. Nothing is rolled back either: a
      // layout missing one image is more useful than no layout, and the operator
      // is told which.
      images.failed.push(`${ref}: ${errorMessage(err)}`);
    }
  }

  for (const ref of bundle.missingImages ?? []) {
    skipped.push(`${ref} — the layout points at it, but it was missing when exported`);
  }
  for (const ref of bundle.omittedImages ?? []) {
    skipped.push(`${ref} — the layout points at it, but it was left out of the file to keep it small enough to import`);
  }

  // ── Patch variants ────────────────────────────────────────────────────────
  //
  // The variant only, never the rig. A sheet's devices and endpoints are the
  // building's; a variant is an overlay of overrides on top of whatever this
  // machine's own patch says.
  const patchOutcomes: ImportReport["patchVariants"] = [];
  const incomingPatch = bundle.sideData?.patchVariants ?? [];
  if (incomingPatch.length && targetType) {
    // Merged inside patchStore.update, onto the file committed when it runs, so a
    // patch saved meanwhile is built on rather than replaced. One write for the
    // whole file.
    const merge = (file: PatchFile): PatchFile | null => {
      let changed = false;
      for (const entry of incomingPatch) {
        // By id, then by name: a destination that built its own "Analog" sheet has
        // a different id for the same surface, and refusing on that alone would
        // make the section useless on every machine but a clone.
        const sheet = file.sheets.find((s) => s.id === entry.sheetId)
          ?? file.sheets.find((s) => s.name === entry.sheetName);
        const names = { sheetName: sheet?.name ?? entry.sheetName, variantName: entry.variant.name };
        // The whole row, not just the word: "reassigned" carries the variant the
        // assignment came off, and the log line says it too — an operator reading
        // /log on a Sunday needs to know which of their variants stopped being
        // used, not only that something was.
        // Logged once the write has landed, below: a row claimed here may yet be
        // taken back by a failed save.
        const say = (row: ImportReport["patchVariants"][number]): void => {
          patchOutcomes.push(row);
        };
        if (!sheet) {
          // Reported, not fatal: the views and boards are already correct, and a
          // refusal here would throw them away over one sheet.
          say({ ...names, outcome: "no-such-sheet" });
          continue;
        }
        if (!isSafeKey(targetType)) {
          skipped.push(`the patch assignment for service type "${targetType}": that id cannot be stored`);
          continue;
        }
        sheet.assignments ??= { byServiceType: {}, byPlan: {} };
        const assignedNow = Object.hasOwn(sheet.assignments.byServiceType, targetType)
          ? sheet.assignments.byServiceType[targetType]
          : undefined;
        const clash = !!assignedNow && assignedNow !== entry.variant.id;
        if (clash && onClash === "keep") {
          // Nothing written at all — not even the variant. A variant nothing
          // points at is clutter in the patch editor, not a useful spare.
          say({ ...names, outcome: "kept" });
          continue;
        }
        // Read BEFORE the variants array is touched, and only meaningful on a
        // clash — the assignment is about to move off this one.
        const previousVariantName = clash
          ? sheet.variants.find((v) => v.id === assignedNow)?.name ?? assignedNow!
          : undefined;
        const at = sheet.variants.findIndex((v) => v.id === entry.variant.id);
        let outcome: "added" | "assigned" | "kept" | "replaced";
        if (at === -1) {
          sheet.variants.push(entry.variant);
          outcome = "added";
        } else if (onClash === "replace") {
          sheet.variants[at] = entry.variant;
          outcome = "replaced";
        } else {
          outcome = assignedNow === entry.variant.id ? "kept" : "assigned";
        }
        // Rebuilt through Object.fromEntries rather than written with a computed
        // property: the key is request-derived, and defining own properties from
        // an entries list is not a property write on an object somebody else
        // names. Same shape as slots-store.ts; the on-disk record is unchanged.
        sheet.assignments.byServiceType = Object.fromEntries([
          ...Object.entries(sheet.assignments.byServiceType).filter(([k]) => k !== targetType),
          [targetType, entry.variant.id],
        ]);
        changed = true;
        // A clash reaching here is Replace — Keep returned above. Whether the
        // file's variant was new or overwritten, what the operator has to be told
        // is that THEIR assignment moved; "added" said nothing about it.
        say(previousVariantName !== undefined
          ? { ...names, outcome: "reassigned", previousVariantName }
          : { ...names, outcome });
      }
      return changed ? file : null;
    };
    // A throw here used to fail the WHOLE import, which by this point has
    // already committed the views, the boards, the notes, the images and the
    // targets. The failure is returned in `skipped` instead, and the outcomes
    // that claimed a write are dropped: a report saying "added" for a variant
    // that is not on disk is worse than one that says nothing landed.
    try {
      await patchStore.update(merge);
    } catch (err) {
      if (err instanceof PatchLinksNotUpdated) {
        // Stored and announced: every outcome stands. Only the stage plot points did not follow.
        skipped.push("patch variants — saved, but the stage plot connection points could not be updated to follow the patch; saving the patch again retries it");
        console.error(`[view-import] patch variants saved, stage plot points not updated: ${scrubCause(errorMessage(err.cause))}`);
      } else {
        const msg = errorMessage(err);
        skipped.push(`patch variants — could not be saved: ${replyText(msg)}`);
        console.error(`[view-import] patch variants failed: ${scrubCause(msg)}`);
        // "kept" and "no-such-sheet" wrote nothing either way, so they are still
        // true. Everything else described a write that did not happen.
        const survived = patchOutcomes.filter(
          (o) => o.outcome === "kept" || o.outcome === "no-such-sheet",
        );
        patchOutcomes.length = 0;
        patchOutcomes.push(...survived);
      }
    }
    for (const row of patchOutcomes) {
      const off = row.outcome === "reassigned" ? ` (was "${row.previousVariantName}")` : "";
      console.log(
        `[view-import] patch variant "${scrub(row.variantName)}" ` +
        `on ${scrub(row.sheetName)}: ${scrub(row.outcome)}${scrub(off)}`,
      );
    }
  }

  // ── Presets ───────────────────────────────────────────────────────────────
  //
  // Global, matched by id. The slot ids INSIDE a preset stay as they are: a
  // preset is a template that mints fresh rows when it is applied, not a board,
  // so nothing on any screen shares an identity with them.
  const presets = { added: 0, kept: 0, replaced: 0 };
  const incomingPresets = bundle.sideData?.presets ?? [];
  if (incomingPresets.length) {
    const mergePresets = (current: typeof incomingPresets) => {
      presets.added = presets.kept = presets.replaced = 0;
      // An entry here that is not a saved layout is kept where it is.
      const notLayouts = current.flatMap((p, i, all) => (isSavedLayout(p, i, all) ? [] : [{ at: i, p }]));
      const byId = new Map(current.filter(isSavedLayout).map((p) => [p.id, p]));
      for (const incoming of incomingPresets) {
        // A bundle from an older build can carry resolved names and readings.
        // The board it is recalled into is the source's id, which names nothing
        // here or somebody else's board: this install's copy when that board
        // travelled, none when it did not.
        const { boardId: srcBoard, ...rest } = incoming;
        const boardId = typeof srcBoard === "string" ? boardIdMap.get(srcBoard) : undefined;
        const p = {
          ...rest,
          ...(Array.isArray(incoming.slots) ? { slots: stripResolvedFields(incoming.slots) } : {}),
          ...(boardId ? { boardId } : {}),
        };
        if (!byId.has(p.id)) {
          byId.set(p.id, p);
          presets.added++;
        } else if (onClash === "replace") {
          byId.set(p.id, p);
          presets.replaced++;
        } else {
          presets.kept++;
        }
      }
      const merged = [...byId.values()];
      for (const { at, p } of notLayouts) merged.splice(at, 0, p);
      return merged;
    };
    try {
      await presetsStore.update(mergePresets);
      // Scrubbed as one string: see the note on the same shape in plan-export.
      const tally = `${presets.added} added, ${presets.kept} kept, ${presets.replaced} replaced`;
      console.log(`[view-import] presets: ${scrub(tally)}`);
    } catch (err) {
      // Same rule as the patch save above: returned to the caller, and the
      // writes struck from the tally rather than reporting presets that are not
      // on disk. `kept` stays — a kept preset was never touched and is exactly
      // where it was.
      const msg = errorMessage(err);
      skipped.push(`presets — could not be saved: ${replyText(msg)}`);
      console.error(`[view-import] presets failed: ${scrubCause(msg)}`);
      presets.added = 0;
      presets.replaced = 0;
    }
  }

  // The rebind list, from the same walk — and computed the same way the review
  // sheet computes it, so what was promised and what landed cannot disagree.
  //
  // EVERY root, not just the first. A view export has one root and `views[0]` is
  // it; a plan export has as many roots as the type has boards on, and walking
  // only the first under-reported every other root's hardware bindings — the
  // operator would find them on a Sunday instead of in the report.
  //
  // No filter over the mapped ids: assertBundle has already refused a file whose
  // roots name a view it does not contain, so every id here maps to one that
  // landed. Filtering instead is what silently emptied this list.
  const rootIds = (bundle.roots?.length ? bundle.roots : bundle.views.slice(0, bundle.screens ? undefined : 1).map((v) => v.id))
    .map((id) => viewIdMap.get(id) ?? id);
  // A widget whose screen or feed is here now plays, so it is not work.
  const here = new Map<UnresolvableRef["kind"], Set<string>>([
    ["output", new Set(stageController.getOutputs().map((o) => o.id))],
    ["video-feed", new Set((await loadFeedsFile()).feeds.map((f) => f.id))],
  ]);
  const rebind = collectRefsFrom(named, rootIds).unresolvable.filter((u) => !here.get(u.kind)?.has(u.value));

  const added = [plural(screens?.screens.length ?? 0, "screen"), plural(reportViews.length, "view"), plural(feeds.added.length, "feed")].join(", ");
  const leftOff = screens?.linksLeftOff.length ? `; left off ${screens.linksLeftOff.map((l) => `/${l.slug}`).join(", ")}` : "";
  // Scrubbed as one string: the server's name and the links come out of the file. At the longer
  // cut, so a file with many links left off still says how much was skipped.
  console.log(`[view-import] ${scrubCause(`${bundle.source?.server ?? "a file"} (${bundle.kind}): ${added} added${leftOff}; skipped ${skipped.length}`)}`);

  return {
    views: reportViews,
    screens: screens?.screens ?? [],
    linksLeftOff: screens?.linksLeftOff ?? [],
    groupsMissing: screens?.groupsMissing ?? [],
    feeds,
    targetsAdded,
    targetsKept,
    images,
    rebind,
    skipped,
    ...(planned
      ? { plan: { serviceTypeId: targetType!, serviceTypeName: planned.serviceTypeName, ...(retypedFrom ? { retypedFrom } : {}) } }
      : {}),
    slotBoards,
    slotRows,
    patchVariants: patchOutcomes,
    presets,
  };
}
