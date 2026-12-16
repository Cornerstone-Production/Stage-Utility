// PVP can return 200 before it applies a command. Verify every action by reading the workspace back.

import { errorMessage } from "./errors.js";
import type { ActionDef, ActionResult } from "../types/automation.js";
import { findPvpLayer, hasContent, type PvpLayerDTO } from "../types/pvp.js";
import { pvpService } from "./pvp-service.js";
import { externKeyed } from "../types/extern-keyed.js";

const ok = (detail: string): ActionResult => ({ ok: true, detail });
const fail = (detail: string): ActionResult => ({ ok: false, detail });

/** The two things these actions touch, behind a seam. Tests replace them;
 *  nothing else should. Kept narrow on purpose — the point is to be able to
 *  assert that an action which cannot confirm its write reports a FAILURE.
 *
 *  pvp-service.test.ts exercises the REAL command() over a stubbed transport, so
 *  the method itself is not proved by this double. */
export const pvpDeps: {
  readLayers: () => Promise<PvpLayerDTO[]>;
  command: (
    path: string,
    body: unknown,
    verify: { what: string; holds: (layers: readonly PvpLayerDTO[]) => boolean },
  ) => Promise<ActionResult>;
} = {
  readLayers: () => pvpService.readLayers(),
  command: (path, body, verify) => pvpService.command(path, body, verify),
};

const LAYER_PARAM = {
  key: "layer",
  label: "Layer",
  type: "string" as const,
  help: "The layer's name in ProVideoPlayer. Renaming the layer in PVP stops the rule.",
};

const PLAYLIST_PARAM = {
  key: "playlist",
  label: "Playlist",
  type: "string" as const,
  help: "The playlist's name in ProVideoPlayer. A playlist whose name is only digits cannot be used — PVP reads an all-digits value as a position, never a name.",
};

const CUE_PARAM = {
  key: "cue",
  label: "Cue",
  type: "string" as const,
  help: "The cue's name in ProVideoPlayer, exactly as it appears there. A cue whose name is only digits cannot be used — PVP reads an all-digits value as a position, never a name.",
};

async function resolveLayer(
  params: Record<string, unknown>,
): Promise<{ layer: PvpLayerDTO } | { error: string }> {
  const name = String(params.layer ?? "");
  if (!name.trim()) return { error: "no layer name configured" };
  // Through readWorkspace, which is the same try/catch producing the same
  // message. Two copies of a read that turns a throw into an operator-facing
  // string is two places for the wording, and the recovery, to drift.
  const got = await readWorkspace();
  if ("error" in got) return got;
  const layers = got.layers;
  const found = findPvpLayer(layers, name);
  if (found.kind === "duplicate") {
    return {
      error: `${found.layers.length} layers are called "${name}" in PVP — rename one so the cue can tell them apart`,
    };
  }
  if (found.kind === "missing") {
    const known = layers.map((l) => `"${l.name}"`).join(", ") || "no layers";
    return { error: `no layer named "${name}" — PVP has ${known}` };
  }
  return { layer: found.layer };
}

const byUuid = (layers: readonly PvpLayerDTO[], uuid: string): PvpLayerDTO | undefined =>
  layers.find((l) => l.uuid === uuid);

/** PVP treats an all-digits name as an index. */
function nameSegment(raw: unknown, what: string): { value: string } | { error: string } {
  const v = String(raw ?? "").trim();
  if (!v) return { error: `no ${what} name configured` };
  if (/^\d+$/.test(v)) {
    return {
      error: `ProVideoPlayer reads an all-digits ${what} name as a position, so "${v}" cannot be addressed by name`,
    };
  }
  return { value: encodeURIComponent(v) };
}

const sameName = (a: string | null, b: string): boolean =>
  (a ?? "").trim().toLowerCase() === b.trim().toLowerCase();

/** Compare a pre-image because lastCueName can still describe an earlier trigger. */
function cueLandedSince(before: PvpLayerDTO | undefined, after: PvpLayerDTO | undefined, cue: string): boolean {
  if (!after || !sameName(after.lastCueName, cue)) return false;
  if (!before) return true;
  if (!sameName(before.lastCueName, cue)) return true;
  if (before.mediaUuid !== after.mediaUuid) return true;
  // A restart: PVP was further into the clip before the POST than after it.
  return (
    before.anchorElapsedSec != null &&
    after.anchorElapsedSec != null &&
    after.anchorElapsedSec < before.anchorElapsedSec
  );
}

/** A snapshot to compare the verify read against, keyed by layer uuid. */
const byUuidMap = (layers: readonly PvpLayerDTO[]): Map<string, PvpLayerDTO> =>
  new Map(layers.map((l) => [l.uuid, l]));

/**
 * The whole workspace, or a failure. Every trigger action needs a pre-image, and
 * a trigger that cannot take one cannot be confirmed, so it must not be sent.
 */
async function readWorkspace(): Promise<{ layers: PvpLayerDTO[] } | { error: string }> {
  try {
    return { layers: await pvpDeps.readLayers() };
  } catch (e) {
    return { error: `could not read ProVideoPlayer's layers: ${errorMessage(e)}` };
  }
}

function flagAction(
  id: string,
  label: string,
  path: "hide" | "unhide" | "mute" | "unmute",
  key: "hidden" | "muted",
  want: boolean,
  past: string,
): ActionDef {
  return {
    id,
    label,
    help: "Confirmed by reading PVP's state back — if the layer did not change, this reports a failure rather than a success.",
    params: [LAYER_PARAM],
    run: async (params, ctx) => {
      const r = await resolveLayer(params);
      if ("error" in r) return fail(r.error);
      if (ctx.simulate) return ok(`would ${path} layer ${r.layer.name}`);
      return await pvpDeps.command(`/${path}/layer/${r.layer.uuid}`, undefined, {
        what: `layer ${r.layer.name} ${past}`,
        holds: (layers) => byUuid(layers, r.layer.uuid)?.[key] === want,
      });
    },
  };
}

export const PVP_ACTIONS: Record<string, ActionDef> = externKeyed({
  "pvp.clear-layer": {
    id: "pvp.clear-layer",
    label: "Clear a ProVideoPlayer layer",
    help: "Takes whatever is on that layer off screen. Confirmed by reading PVP's state back — if the layer still holds content, this reports a failure rather than a success.",
    params: [LAYER_PARAM],
    run: async (params, ctx) => {
      const r = await resolveLayer(params);
      if ("error" in r) return fail(r.error);
      if (ctx.simulate) return ok(`would clear layer ${r.layer.name}`);
      return await pvpDeps.command(`/clear/layer/${r.layer.uuid}`, undefined, {
        what: `layer ${r.layer.name} cleared`,
        // The PRESENCE of media is the only reliable has-content signal. Not
        // isPlaying (a still reports true) and not the cue name, which is
        // residual and survives a clear on every layer we have seen — a verify
        // that asked about the cue would report a working clear as failed
        // forever.
        holds: (layers) => { const l = byUuid(layers, r.layer.uuid); return !!l && !hasContent(l); },
      });
    },
  },

  "pvp.clear-workspace": {
    id: "pvp.clear-workspace",
    label: "Clear every ProVideoPlayer layer",
    help: "Takes everything off every layer at once. Blanks every screen PVP is driving. Confirmed by reading PVP's state back.",
    params: [],
    run: async (_params, ctx) => {
      if (ctx.simulate) return ok("would clear every layer");
      return await pvpDeps.command("/clear/workspace", undefined, {
        what: "every layer cleared",
        // Require a nonempty readback because an all-clear predicate is vacuously true on an empty list.
        holds: (layers) => layers.length > 0 && !layers.some(hasContent),
      });
    },
  },

  "pvp.hide-layer": flagAction("pvp.hide-layer", "Hide a ProVideoPlayer layer", "hide", "hidden", true, "hidden"),
  "pvp.unhide-layer": flagAction("pvp.unhide-layer", "Unhide a ProVideoPlayer layer", "unhide", "hidden", false, "shown"),
  "pvp.mute-layer": flagAction("pvp.mute-layer", "Mute a ProVideoPlayer layer", "mute", "muted", true, "muted"),
  "pvp.unmute-layer": flagAction("pvp.unmute-layer", "Unmute a ProVideoPlayer layer", "unmute", "muted", false, "unmuted"),

  "pvp.set-layer-opacity": {
    id: "pvp.set-layer-opacity",
    label: "Set a ProVideoPlayer layer's opacity",
    help: "0 is invisible, 100 is fully opaque. Confirmed by reading PVP's state back.",
    params: [
      LAYER_PARAM,
      { key: "percent", label: "Opacity (%)", type: "number", min: 0, max: 100 },
    ],
    run: async (params, ctx) => {
      const raw = Number(params.percent);
      // Validate opacity because PVP silently clamps invalid values.
      if (!Number.isFinite(raw) || raw < 0 || raw > 100) {
        return fail(`opacity must be between 0 and 100, not "${String(params.percent)}"`);
      }
      const r = await resolveLayer(params);
      if ("error" in r) return fail(r.error);
      const value = raw / 100;
      if (ctx.simulate) return ok(`would set layer ${r.layer.name} to ${raw}%`);
      return await pvpDeps.command(`/opacity/layer/${r.layer.uuid}`, { value }, {
        what: `layer ${r.layer.name} set to ${raw}%`,
        // Allow for rounding through the API's float readback.
        holds: (layers) => {
          const l = byUuid(layers, r.layer.uuid);
          return !!l && Math.abs(l.opacity - value) < 0.01;
        },
      });
    },
  },

  "pvp.trigger-cue": {
    id: "pvp.trigger-cue",
    label: "Fire a ProVideoPlayer cue",
    help: "Fires a cue from a playlist. ProVideoPlayer decides which layer it lands on. Confirmed by reading PVP's state back — if no layer picks the cue up, the rule reports a failure rather than a success.",
    params: [PLAYLIST_PARAM, CUE_PARAM],
    run: async (params, ctx) => {
      const playlist = nameSegment(params.playlist, "playlist");
      if ("error" in playlist) return fail(playlist.error);
      const cue = nameSegment(params.cue, "cue");
      if ("error" in cue) return fail(cue.error);
      const cueName = String(params.cue).trim();
      if (ctx.simulate) return ok(`would fire cue "${cueName}"`);
      const pre = await readWorkspace();
      if ("error" in pre) return fail(pre.error);
      const before = byUuidMap(pre.layers);
      const stale = pre.layers.some((l) => sameName(l.lastCueName, cueName));
      return await pvpDeps.command(`/trigger/playlist/${playlist.value}/cue/${cue.value}`, undefined, {
        what: stale
          ? `cue "${cueName}" fired (it was already the last cue here, so only a restart can confirm it)`
          : `cue "${cueName}" fired`,
        // ANY layer, because this form does not say which one it will land on —
        // PVP decides that from the cue. Asking about a specific layer here would
        // report a working trigger as failed.
        holds: (layers) => layers.some((l) => cueLandedSince(before.get(l.uuid), l, cueName)),
      });
    },
  },
});
