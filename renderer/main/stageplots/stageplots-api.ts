// stageplots-api.ts — the /api/stageplots calls, typed, in one place.
//
// Every structural change saves at once and the server broadcasts the whole
// document on stageplots:updated, so callers do not patch local state from
// these answers: useStagePlots refetches on the broadcast.

import { errorMessage } from "@main/services/errors";
import type { PatchFile } from "@main/types/patch";
import type { BackgroundView, DraftKnown, Plot, PlotDraft, PlotItem, StagePlotsView, VenueKind, VenueLink, VenueView } from "@main/types/stageplots";

import { invoke } from "../../lib/api";
import { logToServer } from "../../lib/client-log";

export interface VenueInput {
  name: string;
  kind: VenueKind;
  notes?: string;
}

export interface PlotChanges {
  name?: string;
  backgroundId?: string | null;
  bgFade?: number;
}

/** The page of a PDF a raster was rendered from, as stageplots:uploadPdf kept it. */
export interface PdfPage {
  original: string;
  page: number;
  pages: number;
}

/** A publish action's answer: the venue as it now is, and anything the operator should know beside it. */
export type PublishAnswer = VenueView & { notice?: string };

/** On an answer that deleted or moved a plot's kept draft: what the drafts file could not take. The change itself landed. */
export interface DraftNotice {
  draftNotice?: string;
}

export const stageplotsApi = {
  get: () => invoke<StagePlotsView>("stageplots:get"),
  /** The patch, for linked connection points. Rejects (503) when it cannot be read, rather than answering the seed sheets. */
  patch: () => invoke<PatchFile>("stageplots:patch"),
  createVenue: (venue: VenueInput) => invoke<VenueView>("stageplots:createVenue", { venue }),
  /** `slug`: a new address, the old one kept as an alias. `oldSlugs`: the aliases to keep, some of them left out. */
  updateVenue: (id: string, changes: Partial<VenueInput> & { slug?: string; oldSlugs?: string[] }) => invoke<VenueView>("stageplots:updateVenue", { id, changes }),
  /** A venue's plots in a new tab order: each of its plot ids exactly once. */
  reorderPlots: (venueId: string, plotIds: string[]) => invoke<VenueView>("stageplots:updateVenue", { id: venueId, changes: { plotIds } }),
  /** `notice`: the venue was published and its link could not be removed yet (it is queued). */
  deleteVenue: (id: string) => invoke<{ ok: true; notice?: string } & DraftNotice>("stageplots:deleteVenue", { id }),
  setDefault: (venueId: string, plotId: string) => invoke<VenueView>("stageplots:setDefault", { venueId, plotId }),
  /** Give one plan its own plot for this venue, or hand it back to the default
   *  (`plotId` null). `planDate` is the plan's sort date, kept to name it by. */
  setOverride: (planId: string, venueId: string, plotId: string | null, planDate: string | null) =>
    invoke<StagePlotsView>("stageplots:setOverride", { planId, venueId, plotId, planDate }),
  uploadImage: (name: string, bytes: Blob, from?: PdfPage) =>
    invoke<BackgroundView>("stageplots:uploadImage", { name, bytes, ...(from ?? {}) }),
  uploadPdf: (name: string, bytes: Blob) => invoke<{ originalHash: string; bytes: number }>("stageplots:uploadPdf", { name, bytes }),
  updateBackground: (id: string, changes: { name?: string; cleanup?: boolean }) =>
    invoke<BackgroundView>("stageplots:updateBackground", { id, changes }),
  deleteBackground: (id: string) => invoke<{ ok: true }>("stageplots:deleteBackground", { id }),
  createPlot: (plot: { venueId: string; name: string; backgroundId?: string | null }) => invoke<Plot>("stageplots:createPlot", { plot }),
  duplicatePlot: (id: string) => invoke<Plot>("stageplots:duplicatePlot", { id }),
  updatePlot: (id: string, changes: PlotChanges) => invoke<Plot & DraftNotice>("stageplots:updatePlot", { id, changes }),
  /** `clearedPlans`: the plans whose override named the plot, cleared with it.
   *  `defaultPlotId`: the venue's default after the delete (deleting the default makes the first
   *  plot left in tab order the default); null only when no plot is left. */
  deletePlot: (id: string) => invoke<{ ok: true; clearedPlans: string[]; defaultPlotId: string | null } & DraftNotice>("stageplots:deletePlot", { id }),
  /** The editor's kept drafts, every plot's. */
  drafts: () => invoke<{ drafts: PlotDraft[] }>("stageplots:drafts"),
  /** Keep a plot's unsaved items as its draft: never the plot, never published. Rejects with `status` 409 and the stored `draft` when another desk kept one `known` does not name. */
  keepDraft: (id: string, baseVersion: number, items: PlotItem[], known: DraftKnown) =>
    invoke<{ plotId: string; baseVersion: number; savedAt: string }>("stageplots:keepDraft", { id, baseVersion, items, ...known }),
  /** keepDraft as the page goes: a keepalive request, sent and not waited for. Says on the client log if it could not go. */
  keepDraftOnLeave: (id: string, baseVersion: number, items: PlotItem[], known: DraftKnown): void => {
    invoke("stageplots:keepDraftOnLeave", { id, baseVersion, items, ...known }).catch((err: unknown) =>
      logToServer("stageplots", `could not keep the unsaved draft of plot ${id} as the page closed: ${errorMessage(err)}`),
    );
  },
  /** Delete the draft `known` names: Discard, or a Reload after the plot was saved elsewhere. Another desk's stays. */
  discardDraft: (id: string, known: DraftKnown) => invoke<{ ok: true }>("stageplots:discardDraft", { id, ...known }),
  /** Save a plot's markup, and delete the draft `known` names. Rejects with `status` 409 when the plot changed since `version`. */
  saveItems: (id: string, version: number, items: PlotItem[], known: DraftKnown) => invoke<{ plot: Plot } & DraftNotice>("stageplots:saveItems", { id, version, items, ...known }),
  /** A venue's public link, or null while it is not published. No other read carries the secret. */
  link: (id: string) => invoke<VenueLink>("stageplots:link", { id }),
  /** Put a venue on the public page behind a new secret link. */
  publish: (id: string) => invoke<PublishAnswer>("stageplots:publish", { id }),
  /** Move a published venue to a new link; the old one stops working once the new one is up. */
  regenerate: (id: string) => invoke<PublishAnswer>("stageplots:regenerate", { id }),
  /** Take a venue off the public page; its link stops working. */
  unpublish: (id: string) => invoke<PublishAnswer>("stageplots:unpublish", { id }),
  /** Send a published venue again, the backgrounds not yet published included. */
  publishNow: (id: string) => invoke<PublishAnswer>("stageplots:publishNow", { id }),
  /** Show a published venue on its page's landing page, or take it off. `notice`: the page could not take the list (an older Worker). */
  setListed: (id: string, listed: boolean) => invoke<PublishAnswer>("stageplots:setListed", { id, listed }),
  /** Remove now: drop every old link queued against the page set up. */
  removePending: () => invoke<{ removed: number; left: number; waiting: number }>("stageplots:removePending"),
};
