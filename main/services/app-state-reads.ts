// app-state-reads.ts — what each `app:` state source currently says.
//
// The registry is pure (app-state-sources.ts, imported by the rule editor via
// cue-pairs.ts); this half touches the services and is server-only.
//
// One reader per source in a Record over the id union, so a source without a
// reader does not compile. A reader never throws and never guesses: the
// operator sees the `reason` on the cue state.
//
// Unreachable reads unknown, never off: a switch must not report "not recording"
// when nobody knows.

import {
  APP_STATE_FAMILIES,
  APP_STATE_SOURCES,
  parseAppStateRef,
  type AppStateFamilyId,
  type AppStateSourceId,
} from "./app-state-sources.js";
import type { VariableResult } from "./companion-api.js";
import { obsService } from "./obs-service.js";
import { pvpService } from "./pvp-service.js";
import { reaperService } from "./reaper-service.js";
import { resiService } from "./resi-service.js";
import { youtubeService } from "./youtube-service.js";
import { findPvpLayer, type PvpLayerDTO } from "../types/pvp.js";

/** A source's answer: a value, or why nobody can say. */
export interface AppStateValue {
  value: string | null;
  /** Present exactly when `value` is null. */
  reason?: string;
}

const REAPER = APP_STATE_SOURCES.get("reaper.recording")!;
const OBS_RECORDING = APP_STATE_SOURCES.get("obs.recording")!;
const OBS_STREAMING = APP_STATE_SOURCES.get("obs.streaming")!;
const OBS_VIRTUAL_CAM = APP_STATE_SOURCES.get("obs.virtualCam")!;
const YOUTUBE_LIVE = APP_STATE_SOURCES.get("youtube.live")!;
const RESI_LIVE = APP_STATE_SOURCES.get("resi.live")!;

const READS: Record<AppStateSourceId, () => AppStateValue> = {
  "reaper.recording": () => {
    const status = reaperService.getLatest();
    if (!status.connected) return { value: null, reason: "REAPER is not connected" };
    return { value: status.recording ? REAPER.onValue : REAPER.offValue };
  },
  // OBS pushes its state, so the snapshot is what OBS said, not a stale poll.
  "obs.recording": () => {
    const status = obsService.getLatest();
    // A PAUSED recording is still a recording; `recording` already says so.
    if (!status.connected) return { value: null, reason: "OBS is not connected" };
    return { value: status.recording ? OBS_RECORDING.onValue : OBS_RECORDING.offValue };
  },
  "obs.streaming": () => {
    const status = obsService.getLatest();
    if (!status.connected) return { value: null, reason: "OBS is not connected" };
    return { value: status.streaming ? OBS_STREAMING.onValue : OBS_STREAMING.offValue };
  },
  "obs.virtualCam": () => {
    const status = obsService.getLatest();
    if (!status.connected) return { value: null, reason: "OBS is not connected" };
    return { value: status.virtualCam ? OBS_VIRTUAL_CAM.onValue : OBS_VIRTUAL_CAM.offValue };
  },
  // `connected` (the API link) and `live` (broadcasting) are different problems
  // (see StreamStatusDTO); no action here can start or stop either platform.
  "youtube.live": () => {
    const status = youtubeService.getLatest();
    if (!status.connected) return { value: null, reason: "YouTube is not connected" };
    return { value: status.live ? YOUTUBE_LIVE.onValue : YOUTUBE_LIVE.offValue };
  },
  "resi.live": () => {
    const status = resiService.getLatest();
    if (!status.connected) return { value: null, reason: "Resi is not connected" };
    return { value: status.live ? RESI_LIVE.onValue : RESI_LIVE.offValue };
  },
};

const PVP_HIDDEN = APP_STATE_FAMILIES.get("pvp.layer-hidden")!;
const PVP_MUTED = APP_STATE_FAMILIES.get("pvp.layer-muted")!;

/**
 * The one PVP layer this ref names, or why nobody can say.
 *
 * Through findPvpLayer, as pvp-actions.ts's `resolveLayer` is, so the switch and
 * the action find the same layer. Two layers of the same name is unknown.
 */
function pvpLayer(name: string): { layer: PvpLayerDTO } | { reason: string } {
  const status = pvpService.getLatest();
  if (!status.connected) return { reason: "ProVideoPlayer is not connected" };
  const got = findPvpLayer(status.layers, name);
  if (got.kind === "duplicate") return { reason: `Two or more PVP layers are called "${name}"` };
  if (got.kind === "missing") return { reason: `No PVP layer called "${name}"` };
  return { layer: got.layer };
}

const flag = (
  name: string,
  read: (layer: PvpLayerDTO) => boolean,
  def: { onValue: string; offValue: string },
): AppStateValue => {
  const got = pvpLayer(name);
  if ("reason" in got) return { value: null, reason: got.reason };
  return { value: read(got.layer) ? def.onValue : def.offValue };
};

/** One reader per FAMILY, taking the parameter; exhaustive like READS. */
const FAMILY_READS: Record<AppStateFamilyId, (param: string) => AppStateValue> = {
  "pvp.layer-hidden": (name) => flag(name, (l) => l.hidden, PVP_HIDDEN),
  "pvp.layer-muted": (name) => flag(name, (l) => l.muted, PVP_MUTED),
};

/** Read one `app:` ref, in the shape `companionApi.readVariable` answers in. */
export function readAppState(variable: string): VariableResult {
  const parsed = parseAppStateRef(variable);
  if (!parsed) return { error: `no Stage Utility state source called "${variable.trim()}"` };
  const answer =
    parsed.kind === "source" ? READS[parsed.id]() : FAMILY_READS[parsed.family](parsed.param);
  return answer.value === null ? { error: answer.reason ?? "cannot be read" } : { value: answer.value };
}
