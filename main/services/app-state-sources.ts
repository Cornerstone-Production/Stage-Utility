// app-state-sources.ts — state a cue pair reads from STAGE UTILITY itself,
// bound as `app:<id>`; everything without the prefix is a Companion ref.
//
// PURE: the rule editor imports this through cue-pairs.ts; readers live in
// app-state-reads.ts, and a Record over the id union there stops a source
// shipping without one.

import type { IntegrationId } from "./integration-ids.js";

/** What marks a `stateVariable` as read from this app rather than Companion. */
export const APP_STATE_PREFIX = "app:";

export const APP_STATE_SOURCE_IDS = [
  "reaper.recording",
  "obs.recording",
  "obs.streaming",
  "obs.virtualCam",
  "youtube.live",
  "resi.live",
] as const;

export type AppStateSourceId = (typeof APP_STATE_SOURCE_IDS)[number];

export interface AppStateSourceDef {
  /** What the rule editor calls it. */
  label: string;
  /** The one line the rule editor says under it. */
  hint: string;
  /** The channel a bound pair is demand on (automation-engine.ts registers it). */
  channel: string;
  /**
   * The integration this comes from, as INTEGRATION_IDS spells it. Typed: the
   * editor filters on it, and a typo would hide the source silently.
   */
  integrationId: IntegrationId;
  /** The two values this source reports. A pair bound to it is fixed to them. */
  onValue: string;
  offValue: string;
}

export const APP_STATE_SOURCES = new Map<AppStateSourceId, AppStateSourceDef>([
  [
    "reaper.recording",
    {
      label: "REAPER recording (Stage Utility)",
      hint: "Read from Stage Utility's REAPER connection. Nothing to set up.",
      channel: "reaper:status",
      integrationId: "reaper",
      onValue: "on",
      offValue: "off",
    },
  ],
  [
    "obs.recording",
    {
      label: "OBS recording (Stage Utility)",
      hint: "Read from Stage Utility's OBS connection. Nothing to set up.",
      channel: "obs:status",
      integrationId: "obs",
      onValue: "on",
      offValue: "off",
    },
  ],
  [
    "obs.streaming",
    {
      label: "OBS streaming (Stage Utility)",
      hint: "Read from Stage Utility's OBS connection. Nothing to set up.",
      channel: "obs:status",
      integrationId: "obs",
      onValue: "on",
      offValue: "off",
    },
  ],
  [
    "obs.virtualCam",
    {
      // `virtualCam` matches ObsStatusDTO's spelling.
      label: "OBS virtual camera (Stage Utility)",
      hint: "Read from Stage Utility's OBS connection. Nothing to set up.",
      channel: "obs:status",
      integrationId: "obs",
      onValue: "on",
      offValue: "off",
    },
  ],
  [
    "youtube.live",
    {
      label: "YouTube live (Stage Utility)",
      hint: "Read from Stage Utility's YouTube connection. Nothing to set up.",
      channel: "youtube:status",
      integrationId: "youtube",
      onValue: "on",
      offValue: "off",
    },
  ],
  [
    "resi.live",
    {
      label: "Resi live (Stage Utility)",
      hint: "Read from Stage Utility's Resi connection. Nothing to set up.",
      channel: "resi:status",
      integrationId: "resi",
      onValue: "on",
      offValue: "off",
    },
  ],
]);

/**
 * ── Parameterised sources ── a FAMILY plus a parameter, one per PVP layer:
 * `app:pvp.layer-hidden:<layer name>`.
 *
 * By name, not uuid, to break together with pvp-actions.ts (`LAYER_PARAM`):
 * renaming the layer stops the action and the state reads unknown.
 *
 * The param is everything after the first colon, trimmed (layer names may
 * contain colons; family ids never do).
 */
export const APP_STATE_FAMILY_IDS = ["pvp.layer-hidden", "pvp.layer-muted"] as const;

export type AppStateFamilyId = (typeof APP_STATE_FAMILY_IDS)[number];

export interface AppStateFamilyDef {
  /** What the rule editor calls one member of the family. */
  label: (param: string) => string;
  /** The one line the rule editor says under it, as AppStateSourceDef.hint. */
  hint: string;
  /** As AppStateSourceDef.channel; demand is per FAMILY (any layer polls all of PVP). */
  channel: string;
  /** As AppStateSourceDef.integrationId. */
  integrationId: IntegrationId;
  onValue: string;
  offValue: string;
}

export const APP_STATE_FAMILIES = new Map<AppStateFamilyId, AppStateFamilyDef>([
  [
    "pvp.layer-hidden",
    {
      label: (name) => `Layer ${name} hidden (Stage Utility)`,
      hint: "Read from Stage Utility's ProVideoPlayer connection. Renaming the layer in PVP stops this reading, exactly as it stops the action.",
      channel: "pvp:status",
      integrationId: "pvp",
      onValue: "on",
      offValue: "off",
    },
  ],
  [
    "pvp.layer-muted",
    {
      label: (name) => `Layer ${name} muted (Stage Utility)`,
      hint: "Read from Stage Utility's ProVideoPlayer connection. Renaming the layer in PVP stops this reading, exactly as it stops the action.",
      channel: "pvp:status",
      integrationId: "pvp",
      onValue: "on",
      offValue: "off",
    },
  ],
]);

/** The full ref for a source — what a rule stores in `stateVariable`. */
export function appStateRef(id: AppStateSourceId): string {
  return `${APP_STATE_PREFIX}${id}`;
}

/** The full ref for one member of a family — `app:pvp.layer-hidden:Lyrics`. */
export function appStateFamilyRef(family: AppStateFamilyId, param: string): string {
  return `${APP_STATE_PREFIX}${family}:${param.trim()}`;
}

/** Is this `stateVariable` an app source rather than a Companion variable? */
export function isAppStateRef(variable: string): boolean {
  return variable.trim().startsWith(APP_STATE_PREFIX);
}

/**
 * What this ref names: a fixed source, one member of a family, or nothing.
 * One parser, so the editor, the reader and the demand loop agree.
 */
export type ParsedAppStateRef =
  | { kind: "source"; id: AppStateSourceId; def: AppStateSourceDef }
  | { kind: "family"; family: AppStateFamilyId; param: string; def: AppStateFamilyDef };

export function parseAppStateRef(variable: string): ParsedAppStateRef | null {
  const trimmed = variable.trim();
  if (!isAppStateRef(trimmed)) return null;
  const rest = trimmed.slice(APP_STATE_PREFIX.length);
  const source = APP_STATE_SOURCES.get(rest as AppStateSourceId);
  if (source) return { kind: "source", id: rest as AppStateSourceId, def: source };
  // The FIRST colon is the boundary (see APP_STATE_FAMILY_IDS).
  const cut = rest.indexOf(":");
  if (cut === -1) return null;
  const family = rest.slice(0, cut) as AppStateFamilyId;
  const def = APP_STATE_FAMILIES.get(family);
  const param = rest.slice(cut + 1).trim();
  // Empty param refused: a blank layer field would read unknown forever.
  if (!def || param === "") return null;
  return { kind: "family", family, param, def };
}

/** The label, values and hint for this ref; a family member resolves against its param. */
export function appStateSourceDef(variable: string): AppStateSourceDef | null {
  const parsed = parseAppStateRef(variable);
  if (!parsed) return null;
  if (parsed.kind === "source") return parsed.def;
  const { def, param } = parsed;
  return {
    label: def.label(param),
    hint: def.hint,
    channel: def.channel,
    integrationId: def.integrationId,
    onValue: def.onValue,
    offValue: def.offValue,
  };
}

/**
 * Why this app ref cannot be saved, or null. Refused, not read as unknown
 * forever: a typo is answered with the known sources.
 */
export function appStateProblem(variable: string): string | null {
  if (parseAppStateRef(variable)) return null;
  const known = [
    ...[...APP_STATE_SOURCES.keys()].map((id) => appStateRef(id)),
    // Families show their parameter: a bare `app:pvp.layer-hidden` is the likely typo.
    ...[...APP_STATE_FAMILIES.keys()].map((family) => `${APP_STATE_PREFIX}${family}:<layer name>`),
  ].join(", ");
  return `"${variable.trim()}" is not a Stage Utility state source — ${known}`;
}
