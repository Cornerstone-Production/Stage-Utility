// Turn a view into a file.
//
// Reuses the config snapshot's envelope — kind, version, appVersion, createdAt
// and a `<dir>/<file>` base64 image map — so there is one bundle shape in this
// codebase rather than two.
//
// What travels is decided in view-refs.ts. What does NOT travel is the
// building's rig: wireless connections, integration configs, ProPresenter
// instances, SenSource zones and Smaart meters. A mobile deployment runs a
// duplicate SET of gear, so shipping the source's connection definitions would
// aim it at receivers that are not in the room — worse than an unbound object,
// because it looks configured.

import { collectRefsFrom } from "./view-refs.js";
import { viewsStore } from "./views-store.js";
import { slotsStore } from "./slots-store.js";
import { notesStore } from "./notes-store.js";
import { serviceCueLayoutsStore } from "./servicecue-layouts-store.js";
import { oscStore } from "./osc-store.js";
import { rosstalkTargets } from "./rosstalk-store.js";
import { settingsStore } from "./settings-store.js";
import { readLayoutImage } from "./layout-image-store.js";
import { pkgVersion } from "./app-version.js";
import { MAX_CONFIG_BODY_BYTES } from "./routes/context.js";
import { scrub } from "./scrub.js";
import { withoutHost } from "./target-list.js";
import { HOME_VIEW_ID } from "./home-view.js";
import { messagingStore } from "./messaging-store.js";
import { Refused } from "./refused.js";
import { toBundleScreen } from "./screen-bundle.js";
import { secretsStore } from "./secrets.js";
import { stageController } from "./stage-controller.js";
import { toBundleFeed } from "./video/bundle-feeds.js";
import { feedSecretSlot } from "./video/feed-id.js";
import { loadFeedsFile } from "./video/feed-store.js";
import { buildVideoBundle } from "./video/feed-transfer.js";
import type { BundleFeed, ViewBundle } from "../types/view-bundle.js";
import type { View } from "../types/views.js";
import type { ViewRefs } from "../types/view-bundle.js";
import type { Slot, SlotBoardMeta } from "../types/stage.js";

/**
 * Everything a bundle carries that is derived from a set of ROOT views.
 *
 * Factored out because a plan export is the same body over several roots at
 * once. buildViewBundle and buildPlanBundle both call this; they differ only in
 * which roots they start from, which slot boards they keep, and the two
 * plan-only sections.
 */
export interface ViewBundleParts {
  /** Roots first, in the order asked for, then everything they embed. */
  views: View[];
  refs: ViewRefs;
  notes: Record<string, unknown>;
  serviceCueLayouts: ViewBundle["sideData"]["serviceCueLayouts"];
  targets: ViewBundle["targets"];
  images: Record<string, string>;
  missingImages: string[];
}

/** Root ids that name no view here, so a caller can refuse rather than ship a
 *  bundle that is quietly short a layout. */
export function unknownRoots(all: readonly View[], rootIds: readonly string[]): string[] {
  const have = new Set(all.map((v) => v.id));
  return rootIds.filter((id) => !have.has(id));
}

export async function collectBundleParts(
  all: readonly View[],
  rootIds: readonly string[],
): Promise<ViewBundleParts> {
  const refs = collectRefsFrom(all, rootIds);
  const byId = new Map(all.map((v) => [v.id, v]));
  const views = [
    ...rootIds.map((id) => byId.get(id)).filter((v) => !!v),
    ...refs.embeddedViewIds.map((id) => byId.get(id)).filter((v) => !!v),
  ];

  const stored = new Map(Object.entries(await notesStore.current()));
  const notes: Record<string, unknown> = {};
  for (const id of refs.objectIds) {
    const n = stored.get(id);
    if (n && Object.keys(n).length) notes[id] = n;
  }

  const wanted = new Set(views.map((v) => v.serviceCueLayoutId).filter((id) => !!id));
  const serviceCueLayouts = wanted.size
    ? (await serviceCueLayoutsStore.load()).filter((l) => wanted.has(l.id))
    : [];

  // Without their hosts: an address is the source's rig (see withoutHost).
  const osc = (await oscStore.load()).filter((t) => refs.oscTargetIds.includes(t.id)).map(withoutHost);
  const rosstalk = (await rosstalkTargets.load()).filter((t) => refs.rosstalkTargetIds.includes(t.id)).map(withoutHost);

  // A missing image does not refuse the export — one deleted logo should not
  // block the other twenty objects — but it IS named, so the import can tell
  // somebody. An export is a plain download with no report of its own.
  const images: Record<string, string> = {};
  const missingImages: string[] = [];
  for (const ref of refs.imageFiles) {
    const img = await readLayoutImage(ref.slice("layout-images/".length));
    if (img) images[ref] = img.data.toString("base64");
    else missingImages.push(ref);
  }

  return { views, refs, notes, serviceCueLayouts, targets: { osc, rosstalk }, images, missingImages };
}

/**
 * The layouts of the boards these views show.
 *
 * `onlyServiceTypeId` null keeps EVERY service type, which is what a view export
 * does: the destination may run different ones, and dropping them loses real
 * work. A plan export scoped to one type passes that type's id.
 *
 * DEFAULTS only, in both cases. A per-plan override is one week's exception,
 * keyed by a Planning Center plan id that means nothing on the far end.
 */
export function pickSlots(
  allDefaults: Record<string, Record<string, Slot[]>>,
  parts: ViewBundleParts,
  onlyServiceTypeId: string | null,
): ViewBundle["sideData"]["slots"] {
  const slots: ViewBundle["sideData"]["slots"] = {};
  for (const key of parts.refs.boardIds) {
    if (!Object.hasOwn(allDefaults, key)) continue;
    const byType = allDefaults[key];
    if (!byType) continue;
    if (onlyServiceTypeId === null) {
      slots[key] = byType;
      continue;
    }
    if (Object.hasOwn(byType, onlyServiceTypeId)) {
      slots[key] = { [onlyServiceTypeId]: byType[onlyServiceTypeId]! };
    }
  }
  return slots;
}

/**
 * The name and column width of every board these views show. A board shown with
 * no layout at all still travels: the views point at it, and an empty board is
 * what they should find on the far end rather than a pointer to nothing.
 */
export function pickBoards(
  boards: ReadonlyMap<string, SlotBoardMeta>,
  parts: ViewBundleParts,
): NonNullable<ViewBundle["sideData"]["boards"]> {
  const out: NonNullable<ViewBundle["sideData"]["boards"]> = {};
  for (const id of parts.refs.boardIds) {
    const b = boards.get(id);
    if (b) out[id] = { name: b.name, columnWidthIn: b.columnWidthIn };
  }
  return out;
}

/** kind / version / stamps / who exported it — the same for every export; a file with
 *  screens in it sets its own kind. */
export async function bundleEnvelope(): Promise<Pick<ViewBundle, "kind" | "version" | "appVersion" | "createdAt" | "source">> {
  const settings = await settingsStore.load();
  return {
    kind: "stage-utility-view",
    version: 1,
    appVersion: pkgVersion(),
    createdAt: new Date().toISOString(),
    source: { server: settings.appName || "Stage Utility" },
  };
}

/** The most a file may be: what POST /api/views/import reads, less what its wrapper adds. */
export const BUNDLE_BYTES_MAX = MAX_CONFIG_BODY_BYTES - 1024 * 1024;

/**
 * `bundle` made to fit BUNDLE_BYTES_MAX, so every export can be imported: the
 * images that would take it past are left out, largest first, and named in
 * `omittedImages` (and on a [view-export] line), for the import to say which
 * pictures did not travel. Not downscaled: an image is stored by the hash of its
 * bytes, and a resized one is a different file that no layout points at.
 */
export function withinImportLimit(bundle: ViewBundle, limit = BUNDLE_BYTES_MAX): ViewBundle {
  const bare = Buffer.byteLength(JSON.stringify({ ...bundle, images: {} }, null, 2));
  // Indent, quotes, the colon and space, the comma and newline around the entry.
  const cost = (ref: string, data: string) => Buffer.byteLength(JSON.stringify(ref)) + data.length + 12;
  const keep = new Set<string>();
  let total = bare;
  for (const [ref, data] of Object.entries(bundle.images).sort((a, b) => a[1].length - b[1].length)) {
    if (total + cost(ref, data) <= limit) {
      keep.add(ref);
      total += cost(ref, data);
    }
  }
  const omitted = Object.keys(bundle.images).filter((ref) => !keep.has(ref));
  if (omitted.length === 0) return bundle;
  console.warn(`[view-export] ${scrub(`left ${omitted.length} image(s) out of the file, which would pass the ${limit}-byte limit an import reads: ${omitted.join(", ")}`)}`);
  return {
    ...bundle,
    images: Object.fromEntries(Object.entries(bundle.images).filter(([ref]) => keep.has(ref))),
    omittedImages: omitted,
  };
}

/** The sections every export of whole views holds: all but the envelope and its kind. */
async function viewSections(parts: ViewBundleParts): Promise<Pick<ViewBundle, "views" | "sideData" | "targets" | "images" | "missingImages">> {
  const slots = pickSlots(await slotsStore.allDefaults(), parts, null);
  const boards = pickBoards(await slotsStore.listBoards(), parts);
  return {
    views: parts.views,
    sideData: { slots, boards, notes: parts.notes, serviceCueLayouts: parts.serviceCueLayouts },
    targets: parts.targets,
    images: parts.images,
    ...(parts.missingImages.length ? { missingImages: parts.missingImages } : {}),
  };
}

export async function buildViewBundle(rootId: string): Promise<ViewBundle> {
  const all = await viewsStore.load();
  // Loudly, not an empty bundle: a file that downloads and does nothing at the
  // far end is the worst outcome here.
  if (unknownRoots(all, [rootId]).length) throw new Error(`export — unknown view ${rootId}`);

  const parts = await collectBundleParts(all, [rootId]);
  return withinImportLimit({ ...(await bundleEnvelope()), ...(await viewSections(parts)) });
}

/** The feeds these views play, as the feeds' own export writes them. A password is only ever
 *  asked after, for `needsPassword`: none is read into the file. While saved passwords cannot
 *  be read a pull feed that has one looks like one with none, so its export is refused. */
async function bundleFeeds(feedIds: string[]): Promise<BundleFeed[]> {
  if (feedIds.length === 0) return [];
  const { feeds } = await buildVideoBundle(await loadFeedsFile(), { feeds: feedIds, ports: false, passwords: false }, async () => undefined);
  const notNow = feeds.some((f) => f.source.kind === "pull") ? await secretsStore.notNow() : null;
  if (notNow !== null) {
    console.warn(`[view-export] refused: which video feeds have a password cannot be read: ${scrub(notNow, 600)}`);
    throw Object.assign(new Error(`export — which video feeds have a password cannot be read. ${notNow}`), { status: 503 });
  }
  return Promise.all(feeds.map(async (f) => toBundleFeed(f, Boolean((await secretsStore.getSecrets(feedSecretSlot(f.id))).password))));
}

/**
 * Any mix of screens and views as one file: each screen with the view it shows, each view
 * with what it embeds, the video feeds they play, everything carried once. With no screens it is a view file with
 * `roots`, which a release that cannot import screens still reads.
 */
export async function buildSelectionBundle(screenIds: string[], viewIds: string[]): Promise<ViewBundle> {
  if (screenIds.length + viewIds.length === 0) throw new Refused("export — pick at least one screen or view");
  // Home is the operator's front page, with no geometry to put on a screen.
  if (viewIds.includes(HOME_VIEW_ID)) throw new Refused("export — Home is the operator's front page, not a view that can be moved");
  const all = await viewsStore.load();
  const have = new Set(all.map((v) => v.id));
  const outputs = new Map(stageController.getOutputs().map((o) => [o.id, o]));
  for (const id of screenIds) if (!outputs.has(id)) throw new Refused(`export — unknown screen ${id}`, 404);
  const [unknown] = unknownRoots(all, viewIds);
  if (unknown !== undefined) throw new Refused(`export — unknown view ${unknown}`, 404);

  await messagingStore.init();
  const groupNames = new Map(messagingStore.get().groups.map((g) => [g.id, g.name]));
  const screens = [...new Set(screenIds)].map((id) => {
    const screen = toBundleScreen(outputs.get(id)!, groupNames);
    // A screen routed to a view that is gone shows nothing, here and there.
    return screen.viewId !== null && have.has(screen.viewId) ? screen : { ...screen, viewId: null };
  });
  const roots = [...new Set([...screens.flatMap((s) => s.viewId ?? []), ...viewIds])];
  const parts = await collectBundleParts(all, roots);
  const feeds = await bundleFeeds(parts.refs.feedIds);
  return withinImportLimit({
    ...(await bundleEnvelope()),
    ...(screens.length > 0 ? { kind: "stage-utility-screens", screens } : {}),
    roots,
    ...(await viewSections(parts)),
    ...(feeds.length > 0 ? { feeds } : {}),
  });
}
