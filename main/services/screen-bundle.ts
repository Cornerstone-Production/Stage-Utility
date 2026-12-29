// What a screen carries in an exported file, and what a file must hold to be one.
//
// Pure: the server builds and checks files with it, and the import review picks what
// comes in with the same functions, so the two cannot count differently.

import { isRotation, isVideoMode } from "../types/output-format.js";
import { isStorableTextSize } from "../types/text-size.js";
import { isVideoQuality } from "../types/video.js";
import { cutText, isNameList, isRecord, isStringList } from "../types/is-record.js";
import { GROUP_NAME_MAX, GROUPS_MAX } from "../types/messages.js";
import type { BundleInclude, BundleScreen, ViewBundle } from "../types/view-bundle.js";
import type { Output } from "../types/views.js";
import { SLUG_PATTERN } from "./reserved-slugs.js";
import { adoptLegacyViewFields, bundledServiceCueLayouts } from "./servicecue-legacy-names.js";
import { collectRefsFrom } from "./view-refs.js";

/** The most screens one file may hold. */
export const MAX_BUNDLE_SCREENS = 500;

/**
 * Whether each of a screen's fields travels. `blackout` is what the screen is doing now,
 * and `videoMode` is what a DeckLink port of the source machine sends. The type demands
 * an entry for every field, so a new one does not compile until it is decided here.
 */
const SCREEN_FIELDS: Record<keyof Output, "carried" | "not carried"> = {
  allowHls: "carried",
  blackout: "not carried",
  groups: "carried",
  hideTopBar: "carried",
  id: "carried",
  locked: "carried",
  name: "carried",
  rotation: "carried",
  slug: "carried",
  textSize: "carried",
  videoMode: "not carried",
  videoQuality: "carried",
  viewId: "carried",
};

/** The fields of a screen that travel, and nothing else a file or a store may hold. */
export function carriedFields<T extends Output | BundleScreen>(screen: T): T {
  return Object.fromEntries(
    Object.entries(screen).filter(([key, value]) => value !== undefined && Object.hasOwn(SCREEN_FIELDS, key) && SCREEN_FIELDS[key as keyof Output] === "carried"),
  ) as unknown as T;
}

/** A screen as a file holds it, its message groups by the name `groupNames` gives each id. */
export function toBundleScreen(output: Output, groupNames: ReadonlyMap<string, string>): BundleScreen {
  const { groups, ...rest } = carriedFields(output);
  const names = (groups ?? []).flatMap((id) => groupNames.get(id) ?? []);
  return names.length > 0 ? { ...rest, groups: names } : rest;
}

/** A friendly link as a save stores it. */
export const slugOf = (slug: string | undefined): string => (slug ?? "").trim().toLowerCase();

/** Why entry `i` of a file's screens is not one an import can make, or null. `viewIds` are
 *  the views in the same file: a screen may show one of them, or nothing. */
export function bundleScreenProblem(raw: unknown, i: number, viewIds: ReadonlySet<string>): string | null {
  if (!isRecord(raw)) return `screen ${i + 1} is not an object`;
  if (typeof raw.id !== "string" || !raw.id) return `screen ${i + 1} has no id`;
  if (typeof raw.name !== "string" || !raw.name.trim()) return `screen ${i + 1} has no name`;
  const what = `screen "${cutText(raw.name, 80)}"`;
  const problem = screenOptionProblem(raw, what);
  if (problem) return problem;
  // An export's names fit: a group's own save holds it to the same bounds. Only here, as a
  // restore keeps ids it is given.
  if (raw.groups !== undefined && !isNameList(raw.groups, GROUPS_MAX, GROUP_NAME_MAX)) {
    return `${what} may name at most ${GROUPS_MAX} message groups, each one line of at most ${GROUP_NAME_MAX} characters`;
  }
  if (raw.viewId === undefined || (raw.viewId !== null && !viewIds.has(raw.viewId as string))) {
    return `${what} shows a view that is not in the file`;
  }
  if (raw.slug !== undefined && (typeof raw.slug !== "string" || !(slugOf(raw.slug) === "" || SLUG_PATTERN.test(slugOf(raw.slug))))) {
    return `${what}'s friendly link must be lowercase letters, numbers and hyphens`;
  }
  return null;
}

/** The views a file is about, by its own ids: the rest came along because one of these embeds
 *  them. A file of one view, or from before `roots`, has only its first; one of screens with
 *  no `roots` is about them all. */
export function bundleRoots(bundle: ViewBundle): string[] {
  return bundle.roots?.length ? bundle.roots : bundle.views.slice(0, bundle.screens ? undefined : 1).map((v) => v.id);
}

/** Only the entries of `record` whose key is kept. */
function pickKeys<T>(record: Record<string, T> | undefined, keep: ReadonlySet<string>): Record<string, T> {
  return Object.fromEntries(Object.entries(record ?? {}).filter(([key]) => keep.has(key)));
}

/**
 * The file with only what `include` chose, and what that needs. A view stays while it is
 * chosen, a kept screen shows it, or a kept view embeds it; a board, note, image, target,
 * video feed or ServiceCue layout stays while a kept view uses it. The plan sections, the presets
 * and the patch variants belong to no view, so they stay as they are.
 */
export function pruneBundle(bundle: ViewBundle, include: BundleInclude): ViewBundle {
  const chosen = new Set(include.screens);
  const screens = bundle.screens?.filter((s) => chosen.has(s.id));
  const wanted = new Set([...include.views, ...(screens ?? []).flatMap((s) => s.viewId ?? [])]);
  const roots = bundle.views.map((v) => v.id).filter((id) => wanted.has(id));
  const refs = collectRefsFrom(bundle.views, roots);
  const kept = new Set([...roots, ...refs.embeddedViewIds]);
  const views = bundle.views.filter((v) => kept.has(v.id));

  const cues = new Set(adoptLegacyViewFields(views).map((v) => v.serviceCueLayoutId));
  const images = new Set(refs.imageFiles);
  const boards = new Set(refs.boardIds);
  const side = bundle.sideData;
  return {
    ...bundle,
    roots,
    views,
    ...(screens ? { screens } : {}),
    ...(bundle.feeds ? { feeds: bundle.feeds.filter((f) => refs.feedIds.includes(f.id)) } : {}),
    sideData: {
      ...side,
      slots: pickKeys(side?.slots, boards),
      ...(side?.boards ? { boards: pickKeys(side.boards, boards) } : {}),
      notes: pickKeys(side?.notes, new Set(refs.objectIds)),
      serviceCueLayouts: bundledServiceCueLayouts(side).filter((l) => cues.has(l?.id)),
    },
    targets: {
      osc: (bundle.targets?.osc ?? []).filter((t) => refs.oscTargetIds.includes(t.id)),
      rosstalk: (bundle.targets?.rosstalk ?? []).filter((t) => refs.rosstalkTargetIds.includes(t.id)),
    },
    images: pickKeys(bundle.images, images),
    ...(bundle.missingImages ? { missingImages: bundle.missingImages.filter((ref) => images.has(ref)) } : {}),
    ...(bundle.omittedImages ? { omittedImages: bundle.omittedImages.filter((ref) => images.has(ref)) } : {}),
  };
}

/**
 * Why a screen's stored settings are not ones a screen takes, or null. The one rule a
 * config restore and an imported screen are both held to; `what` names the screen.
 */
export function screenOptionProblem(o: Record<string, unknown>, what: string): string | null {
  if (o.viewId !== undefined && o.viewId !== null && typeof o.viewId !== "string") return `${what}'s view must be text or null`;
  for (const f of ["blackout", "locked", "hideTopBar", "allowHls"]) {
    if (o[f] !== undefined && typeof o[f] !== "boolean") return `${what}'s ${f} must be true or false`;
  }
  if (o.groups !== undefined && !isStringList(o.groups)) return `${what}'s message groups must be a list of text`;
  if (o.textSize !== undefined && !isStorableTextSize(o.textSize)) return `${what}'s text size is not one a screen takes`;
  if (o.rotation !== undefined && !isRotation(o.rotation)) return `${what}'s rotation is not one a screen takes`;
  if (o.videoMode !== undefined && !isVideoMode(o.videoMode)) return `${what}'s video mode is not one a screen takes`;
  if (o.videoQuality !== undefined && !isVideoQuality(o.videoQuality)) return `${what}'s video quality is not one a screen takes`;
  return null;
}
