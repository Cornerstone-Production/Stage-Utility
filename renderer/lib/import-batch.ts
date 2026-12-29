// Several picked files as one import: which can be read, what is ticked in each, what each
// video feed and friendly link will become, sending them one at a time, and one report.
//
// Pure but for reading and sending. What is left of a file (pruneBundle) and what happens to
// its feeds (planBundleFeeds) are the server's own functions, so the review cannot promise
// something the import does not do.

import { errorMessage } from "@main/services/errors";
import { validateSlug } from "@main/services/reserved-slugs";
import { bundleRoots, bundleScreenProblem, pruneBundle, slugOf } from "@main/services/screen-bundle";
import { collectRefsFrom } from "@main/services/view-refs";
import { feedAddress, planBundleFeeds, type BundleFeedPlan } from "@main/services/video/bundle-feeds";
import { isRecord } from "@main/types/is-record";
import type { VideoFeed } from "@main/types/video";
import type { BundleFeed, BundleScreen, ImportReport, UnresolvableRef, ViewBundle } from "@main/types/view-bundle";
import type { Output } from "@main/types/views";

import type { ApiError } from "./api";
import type { BundleSelection } from "./bundle-selection";
import { readBundleFile } from "./read-bundle-file";

export type OpenFile = { name: string; bundle: ViewBundle; include: BundleSelection };
export type RefusedFile = { name: string; refused: string };
export type BatchFile = OpenFile | RefusedFile;

export const isOpen = (file: BatchFile): file is OpenFile => "bundle" in file;

const KINDS = ["stage-utility-screens", "stage-utility-view"];
const INSTEAD = new Map([
  ["stage-utility-config", "This is a config snapshot, not a screens or view file. Restore it in Settings, Advanced, Data."],
]);
const PLAN_IN_BATCH = "This is a plan file. Import it on its own, so you can choose its service type.";

const isNamed = (v: unknown): v is { id: string; name: string } =>
  isRecord(v) && typeof v.id === "string" && typeof v.name === "string";

/** Why the review cannot show this file, or null. The import checks the rest of it. */
function problemIn(bundle: ViewBundle): string | null {
  const withScreens = bundle.kind === "stage-utility-screens";
  if (!Array.isArray(bundle.views) || (bundle.views.length === 0 && !withScreens)) return "That file has no views in it.";
  if (!bundle.views.every(isNamed)) return "A view in that file has no id or name.";
  if (withScreens) {
    if (!Array.isArray(bundle.screens)) return "That file has no screens in it.";
    const ids = new Set(bundle.views.map((v) => v.id));
    for (const [i, raw] of bundle.screens.entries()) {
      const problem = bundleScreenProblem(raw, i, ids);
      if (problem) return `That file cannot be used: ${problem}.`;
    }
  }
  if (bundle.feeds !== undefined && !(Array.isArray(bundle.feeds) && bundle.feeds.every((f) => isNamed(f) && isRecord(f.source)))) {
    return "A video feed in that file has no id, name or source.";
  }
  const variants: unknown = bundle.sideData?.patchVariants ?? [];
  if (!(Array.isArray(variants) && variants.every((v) => isRecord(v) && typeof v.sheetName === "string" && isNamed(v.variant)))) {
    return "A patch variant in that file has no sheet, id or name.";
  }
  return null;
}

async function openFile(file: File, alone: boolean): Promise<OpenFile> {
  const bundle = await readBundleFile<ViewBundle>(file, KINDS, "a screens or view file", INSTEAD);
  const problem = problemIn(bundle);
  if (problem) throw new Error(problem);
  if (bundle.plan && !alone) throw new Error(PLAN_IN_BATCH);
  const opened: OpenFile = {
    name: file.name,
    bundle,
    include: { screens: new Set(bundle.screens?.map((s) => s.id)), views: new Set(bundleRoots(bundle)) },
  };
  // Walked once here, whole, so a file no walk can get through is refused and not drawn.
  const kept = keptOf(opened);
  planBundleFeeds(kept.feeds ?? [], [], true);
  contentsOf(kept);
  return opened;
}

/** The picked files in order, everything in each ticked. One that cannot be used says why,
 *  and does not stop the rest. */
export async function openFiles(files: readonly File[]): Promise<BatchFile[]> {
  const out: BatchFile[] = [];
  for (const file of files) {
    out.push(await openFile(file, files.length === 1).catch((err: unknown) => ({ name: file.name, refused: errorMessage(err) })));
  }
  return out;
}

const includeOf = ({ include }: OpenFile) => ({ screens: [...include.screens], views: [...include.views] });

/** What is left of the file with only what is ticked, as the import cuts it. */
export const keptOf = (file: OpenFile): ViewBundle => pruneBundle(file.bundle, includeOf(file));

/** How much of each kind a file holds besides its screens, views and feeds. */
export function contentsOf(bundle: ViewBundle) {
  const boards = Object.values(bundle.sideData?.slots ?? {}).map((byType) => Object.values(byType ?? {}));
  const layouts = boards.flat();
  return {
    slotSets: boards.length,
    layouts: layouts.length,
    rows: layouts.reduce((n, rows) => n + (rows?.length ?? 0), 0),
    notes: Object.keys(bundle.sideData?.notes ?? {}).length,
    images: Object.keys(bundle.images ?? {}).length,
    targets: (bundle.targets?.osc?.length ?? 0) + (bundle.targets?.rosstalk?.length ?? 0),
  };
}

/** What the review says about a feed; `warn` when it leaves something to do. */
export interface FeedOutcome {
  feed: BundleFeed;
  text: string;
  warn: boolean;
}

/**
 * What the import will do with each feed of `bundles`, which are files already cut to what is
 * ticked. They are sent in order, so a feed the first adds is here for the second.
 */
export function feedOutcomes(bundles: readonly ViewBundle[], here: readonly VideoFeed[], bring: boolean): FeedOutcome[] {
  const now = [...here];
  const wasHere = new Set(here.map((f) => f.id));
  return bundles.flatMap((bundle) => {
    const feeds = bundle.feeds ?? [];
    const plan = planBundleFeeds(feeds, now, bring);
    plan.forEach((p, i) => {
      if (p.outcome === "add" && p.to !== null) now.push({ id: p.to, name: p.as ?? feeds[i]!.name, source: feeds[i]!.source });
    });
    return plan.map((p, i) => ({ feed: feeds[i]!, ...outcomeText(p, feeds[i]!, now.find((f) => f.id === p.to), wasHere, bring) }));
  });
}

function outcomeText(p: BundleFeedPlan, feed: BundleFeed, played: VideoFeed | undefined, wasHere: ReadonlySet<string>, bring: boolean): { text: string; warn: boolean } {
  if (p.outcome === "same") {
    if (!wasHere.has(p.to!)) return { text: `The same feed as ${played?.name}, so it comes in once`, warn: false };
    const at = feedAddress(feed.source) === null ? "" : " at this address";
    return { text: `Already here${at}${bring ? ", so that one is used" : ""}`, warn: false };
  }
  if (p.outcome === "add") {
    const arrives = p.as === undefined ? "New" : `A different ${feed.name} is here, so this one arrives as ${p.as}`;
    const needs = feed.needsPassword ? ". Needs its password or address typed in" : "";
    return { text: arrives + needs, warn: p.as !== undefined || needs !== "" };
  }
  const instead = p.outcome === "here" ? `Its widgets will play the ${played?.name} that is here` : "Its widgets will need a feed";
  if (bring) return { text: `This server cannot take it: ${(p.problem ?? "").replace(/\.$/, "")}. ${instead}`, warn: true };
  return p.outcome === "here" ? { text: instead, warn: false } : { text: `Not here. ${instead}`, warn: true };
}

/**
 * The objects of `bundles`, files already cut to what is ticked, that are bound to something
 * this server does not have: hardware, a screen that is not in the same file either, or a
 * video feed the file says nothing about (feedOutcomes says what becomes of one it holds).
 * `feeds` is null until the feeds here are known, and then no Video widget is listed.
 */
export function needsHere(bundles: readonly ViewBundle[], outputs: readonly Pick<Output, "id">[], feeds: readonly VideoFeed[] | null): UnresolvableRef[] {
  return bundles.flatMap((bundle) => {
    const has = (kind: UnresolvableRef["kind"], id: string): boolean => {
      if (kind === "output") return [...outputs, ...(bundle.screens ?? [])].some((s) => s.id === id);
      return kind === "video-feed" && (feeds === null || [...feeds, ...(bundle.feeds ?? [])].some((f) => f.id === id));
    };
    return collectRefsFrom(bundle.views, bundleRoots(bundle)).unresolvable.filter((u) => !has(u.kind, u.value));
  });
}

/** The ticked screens that will come in without their friendly link: null when it is in use
 *  here, else the name of the screen before it that has it. */
export function linksLeftOff(files: readonly OpenFile[], here: readonly Pick<Output, "id" | "slug">[]): Map<BundleScreen, string | null> {
  const taken = here.flatMap((o) => [o.id, ...(o.slug ? [o.slug] : [])]);
  const claimed = new Map<string, string>();
  const out = new Map<BundleScreen, string | null>();
  for (const file of files) {
    for (const screen of file.bundle.screens ?? []) {
      const slug = slugOf(screen.slug);
      if (!slug || !file.include.screens.has(screen.id)) continue;
      const first = claimed.get(slug);
      if (!validateSlug(slug, taken).ok) out.set(screen, null);
      else if (first !== undefined) out.set(screen, first);
      else claimed.set(slug, screen.name);
    }
  }
  return out;
}

/** `unsure`: the server did not answer, so the file may have come in all the same. */
export type FileResult = { name: string; report: ImportReport } | { name: string; error: string; unsure?: true };

/** What one file's import is sent with: a plan file's own choices, or what is ticked. */
export type ImportRequest = { bundle: ViewBundle } & Record<string, unknown>;

/**
 * Import the files one at a time, in order: the server holds one at a time, and a failed one
 * does not stop the next. One with no answer does: the server may still be on it, and the
 * files after it are not sent. One the operator left nothing ticked in is not sent, and is
 * not in the results; one that could not be read is there with its reason.
 */
export async function sendFiles(
  files: readonly BatchFile[],
  feeds: boolean,
  send: (request: ImportRequest) => Promise<ImportReport>,
): Promise<FileResult[]> {
  const out: FileResult[] = [];
  let unanswered = "";
  for (const file of files) {
    const { name } = file;
    if (!isOpen(file)) {
      out.push({ name, error: file.refused });
      continue;
    }
    const include = includeOf(file);
    if (include.screens.length + include.views.length === 0) continue;
    if (unanswered) {
      out.push({ name, error: `Not sent, because the server did not answer about ${unanswered}.` });
      continue;
    }
    try {
      out.push({ name, report: await send({ bundle: file.bundle, include, feeds }) });
    } catch (err) {
      // An answer carries its status. Out of time or cut off, the server may have finished it.
      const unsure = (err as ApiError).status === undefined;
      if (unsure) unanswered = name;
      out.push({ name, error: errorMessage(err), ...(unsure ? { unsure } : {}) });
    }
  }
  return out;
}

/** One report over every file of an import. */
export interface BatchReport extends Omit<ImportReport, "skipped" | "feeds"> {
  /** Files the server did not answer about, which may have come in. */
  unsure: string[];
  /** Files nothing came in from, and why. */
  notImported: { name: string; why: string }[];
  /** `file` is set when there were several. */
  skipped: { text: string; file?: string }[];
  feeds: Omit<ImportReport["feeds"], "used">;
}

export function mergeReports(results: readonly FileResult[]): BatchReport {
  const done = results.flatMap((r) => ("report" in r ? [r] : []));
  const reports = done.map((r) => r.report);
  const all = <T>(list: (r: ImportReport) => readonly T[]): T[] => reports.flatMap(list);
  const sum = (n: (r: ImportReport) => number): number => reports.reduce((total, r) => total + n(r), 0);
  const added = all((r) => r.feeds.added);
  const targetsAdded = all((r) => r.targetsAdded);
  const feedsAdded = new Set(added.map((f) => f.id));
  // Two files with one target: the first adds it, and the second then keeps "the one here".
  const targets = new Set(targetsAdded.map((t) => t.id));
  const plan = reports.find((r) => r.plan)?.plan;
  return {
    unsure: results.flatMap((r) => ("error" in r && r.unsure ? [r.name] : [])),
    notImported: results.flatMap((r) => ("error" in r && !r.unsure ? [{ name: r.name, why: r.error }] : [])),
    views: all((r) => r.views),
    screens: all((r) => r.screens),
    linksLeftOff: all((r) => r.linksLeftOff),
    groupsMissing: all((r) => r.groupsMissing),
    feeds: {
      added,
      needPassword: all((r) => r.feeds.needPassword),
      newPushPasswords: all((r) => r.feeds.newPushPasswords),
    },
    targetsAdded,
    targetsKept: [...new Map(all((r) => r.targetsKept).map((t) => [t.id, t])).values()].filter((t) => !targets.has(t.id)),
    images: {
      written: sum((r) => r.images.written),
      shared: sum((r) => r.images.shared),
      failed: [...new Set(all((r) => r.images.failed))],
    },
    skipped: done.flatMap(({ name, report }) => report.skipped.map((text) => ({ text, ...(results.length > 1 ? { file: name } : {}) }))),
    // A widget of an earlier file whose feed a later one brought plays by now.
    rebind: all((r) => r.rebind).filter((u) => !(u.kind === "video-feed" && feedsAdded.has(u.value))),
    ...(plan ? { plan } : {}),
    slotBoards: sum((r) => r.slotBoards),
    slotRows: sum((r) => r.slotRows),
    patchVariants: all((r) => r.patchVariants),
    presets: {
      added: sum((r) => r.presets.added),
      kept: sum((r) => r.presets.kept),
      replaced: sum((r) => r.presets.replaced),
    },
  };
}
