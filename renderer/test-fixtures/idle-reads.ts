// idle-reads.ts — quiet answers to the app's live reads: nothing connected, nothing listed.
// For a test whose page opens many of them and is about none. They have the server's shapes, not
// what a new install says: that one lists its integrations and has default quick messages.
//
//   fakeNetwork({ ...layoutEditorReads(), "GET /api/state": DEFAULT_STAGE_STATE, … });
//   fakeNetwork({ ...idleReads("GET /api/pvp/status", "GET /api/osc/targets"), … });
//
// A test names the reads its page makes, no more: a read declared here for all would
// hide one that should not be happening. One it is about, it answers itself, after these.

import type { PresenceSnapshot } from "@main/services/display-presence";
import type { HostNamesView } from "@main/services/host-names";
import type { IntegrationDescriptor, IntegrationState } from "@main/types/integrations";
import type { ObsStatusDTO, PeopleCountDTO, ProPresenterStatusDTO, PropInstancesDTO, ReaperStatusDTO, SplMetricsDTO, StreamStatusDTO, YouTubeStatusDTO } from "@main/types/live";
import type { MessagesState } from "@main/types/messages";
import type { OscFeedbackDTO } from "@main/types/osc";
import type { PlanItemsDTO } from "@main/types/pco";
import { PVP_OFFLINE } from "@main/types/pvp";
import { SCORES_OFFLINE } from "@main/types/scores";
import type { UpdateStatus } from "@main/types/state";

import { baptismState } from "./baptism-state.js";

const answers = () => ({
  "GET /api/attendance/history/current": null,
  "GET /api/baptism": baptismState(),
  "GET /api/displays/presence": { connected: [], rev: 0, lastSeen: [] } satisfies PresenceSnapshot,
  "GET /api/integrations": { descriptors: [], states: [] } satisfies { descriptors: IntegrationDescriptor[]; states: IntegrationState[] },
  "GET /api/integrations/wireless/channels": [],
  "GET /api/integrations/wireless/chargers": [],
  "GET /api/integrations/wireless/statuses": [],
  "GET /api/layout-templates": [],
  // The clock is this machine's: a page takes its own from it, and 0 would put it in 1970.
  "GET /api/messages": { rev: 0, serverNow: Date.now(), groups: [], quickMessages: [], quickReplies: [], messages: [], alerts: [] } satisfies MessagesState,
  "GET /api/obs/status": { connected: false, recording: false, recordPaused: false, streaming: false, virtualCam: false, recordAnchorMs: null, recordSampledAt: null } satisfies ObsStatusDTO,
  "GET /api/osc/feedback": { values: {} } satisfies OscFeedbackDTO,
  "GET /api/osc/targets": [],
  "GET /api/pco/live": null,
  "GET /api/pco/plan-items": { planId: null, items: [], noteCategories: [] } satisfies PlanItemsDTO,
  "GET /api/people/count": { connected: false, updatedAt: null, total: { attendance: null, occupancy: null }, zones: [], rev: 0 } satisfies PeopleCountDTO,
  "GET /api/presets": [],
  "GET /api/prodcom/transcript": [],
  "GET /api/propresenter/instances": { list: [], status: {}, conn: {} } satisfies PropInstancesDTO,
  "GET /api/propresenter/status": {
    connected: false, currentItem: null, nextItem: null, slideIndex: null, slideCount: null, slidesRemaining: null,
    currentSlideText: null, nextSlideText: null, currentNotes: null, nextNotes: null, currentSection: null, nextSection: null,
    nextArrangementSection: null, nextGroupText: null, playOrderGroups: [], playOrderGroupIndex: null,
    currentServiceItem: null, nextServiceItem: null, timers: [], slidePreviewKey: null,
  } satisfies ProPresenterStatusDTO,
  "GET /api/pvp/status": PVP_OFFLINE,
  "GET /api/reaper/status": { connected: false, recording: false, recordPaused: false, playing: false, positionSeconds: null, positionString: null } satisfies ReaperStatusDTO,
  "GET /api/resi/status": { connected: false, live: false, startedAt: null, detail: null } satisfies StreamStatusDTO,
  "GET /api/scores/status": SCORES_OFFLINE,
  "GET /api/security/host-names": { enforce: false, automatic: [], accepted: [], waiting: [], dismissed: [] } satisfies HostNamesView,
  "GET /api/service-timeline/current": null,
  "GET /api/spl/metrics": { connected: false, apiVersion: null, meters: {}, rev: 0 } satisfies SplMetricsDTO,
  "GET /api/update/status": {
    isGitRepo: false, branch: null, tracks: [], version: "0.0.0", currentSha: null, currentDate: null, behind: 0,
    latestSha: null, latestDate: null, changelog: [], lastCheckedAt: null, phase: "idle", step: null, restartPending: false, lastResult: null, error: null,
  } satisfies UpdateStatus,
  "GET /api/youtube/status": { connected: false, live: false, startedAt: null, detail: null, viewers: null, scheduledStartAt: null } satisfies YouTubeStatusDTO,
});

type Answers = ReturnType<typeof answers>;

/** The idle answers to these reads, for `fakeNetwork`. */
export function idleReads<K extends keyof Answers>(...reads: K[]): Pick<Answers, K> {
  const all = answers();
  return Object.fromEntries(reads.map((r) => [r, all[r]])) as Pick<Answers, K>;
}

/** Every integration's read the layout editor opens as it mounts, whatever is on the layout. */
export const layoutEditorReads = () =>
  idleReads(
    "GET /api/attendance/history/current",
    "GET /api/baptism",
    "GET /api/displays/presence",
    "GET /api/integrations",
    "GET /api/integrations/wireless/statuses",
    "GET /api/messages",
    "GET /api/obs/status",
    "GET /api/osc/feedback",
    "GET /api/pco/live",
    "GET /api/pco/plan-items",
    "GET /api/people/count",
    "GET /api/prodcom/transcript",
    "GET /api/propresenter/instances",
    "GET /api/propresenter/status",
    "GET /api/pvp/status",
    "GET /api/reaper/status",
    "GET /api/resi/status",
    "GET /api/scores/status",
    "GET /api/service-timeline/current",
    "GET /api/spl/metrics",
    "GET /api/youtube/status",
  );

/** What `useStageSettings` reads as it mounts, beside the stage state. */
export const settingsHookReads = () =>
  idleReads("GET /api/integrations/wireless/channels", "GET /api/layout-templates", "GET /api/presets", "GET /api/update/status");
