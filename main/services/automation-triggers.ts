// automation-triggers.ts — the trigger registry.
//
// PURE: no I/O, no wall-clock reads beyond the `now` passed in. Every entry turns a
// pair of state SNAPSHOTS into a yes/no "did this fire", which is what converts the
// broadcaster's constantly-repeated state into edges.
//
// THE CONTRACT: didFire returns false when `prev` is null. On startup the engine
// has no previous snapshot; treating that as a transition would fire every rule at
// once after an update or crash mid-service, unattended. `def` enforces it for every
// entry below, so a didFire here may assume `prev` is a real snapshot; asserted for
// every trigger in automation-triggers.test.ts.

import type { ResiDevice, ResiDevicesDTO, ResiProblem } from "../types/resi.js";
import type { ParamDef, TriggerDef } from "../types/automation.js";
import { findItemByTitle } from "./automation-pco-items.js";
import { PREFERRED_METRICS } from "./spl-recorder.js";
import { dueInWindow, planTimeDueIn } from "./automation-plan-times.js";
import type { PlanTimeDTO } from "../types/stage.js";
import { asPcoLive, serviceStarted, serviceStopped } from "./live-service-gate.js";
import { externKeyed } from "../types/extern-keyed.js";
import { findPvpLayer } from "../types/pvp.js";

type Live = {
  mode?: string;
  currentItemTitle?: string | null;
  serviceTimeStartsAt?: string | null;
  serverNow?: string;
  itemSchedule?: { title: string; dueAt: string }[];
};
type People = { total?: { attendance?: number | null; occupancy?: number | null } | null };
type Rec = { connected?: boolean; recording?: boolean };

const asLive = (v: unknown): Live => (v && typeof v === "object" ? (v as Live) : {});
const asRec = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const metricOf = (v: unknown, metric: string): number | null => {
  const t = (v && typeof v === "object" ? (v as People).total : null) ?? null;
  const n = t ? (metric === "occupancy" ? t.occupancy : t.attendance) : null;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

const METRIC: ParamDef = {
  key: "metric",
  label: "Metric",
  type: "enum",
  options: [
    { value: "attendance", label: "Attendance (entered)" },
    { value: "occupancy", label: "Occupancy (in room)" },
  ],
};

/**
 * A trigger with the restart guard applied: whatever its own `didFire` says, it
 * does not fire without a previous snapshot. Written here once, so a trigger
 * cannot forget it, and so none has to repeat it (it was spelled out 28 times).
 */
function def(t: TriggerDef): TriggerDef {
  return { ...t, didFire: (prev, next, params, now) => prev !== null && t.didFire(prev, next, params, now) };
}

/**
 * Did a reading CROSS a threshold between two snapshots?
 *
 * NO BASELINE, NO CROSSING: a null on either side means the value could not be
 * read, and an unreadable value has not crossed anything. That refusal is why
 * this is one function — it was written out at five call sites (SPL both ways,
 * people count both ways, service overrun, and now inbound OSC), each of them a
 * place where forgetting it turns "the meter came back online" into "the room
 * got loud". A non-finite threshold is the same answer for the same reason.
 */
function crossed(a: number | null, b: number | null, th: number, dir: "above" | "below"): boolean {
  if (a === null || b === null) return false;
  if (!Number.isFinite(th)) return false;
  return dir === "above" ? a <= th && b > th : a >= th && b < th;
}

// ── ProVideoPlayer ──────────────────────────────────────────────────────────
//
// Structurally typed against PvpLayerDTO rather than importing it, and NOT
// because the payload crossed a socket — it did not; the broadcaster hands
// listeners the same in-process object pvp-service constructed. The registry is
// deliberately decoupled from the DTOs so a shape change cannot silently alter
// what a saved rule fires on, and the same defensive reads (asObs, asLive,
// asRec) are how every other integration in this file is written.

type PvpLayer = {
  uuid?: string;
  name?: string;
  state?: string;
  mediaUuid?: string | null;
  hidden?: boolean;
  muted?: boolean;
  playbackRate?: number;
};
type PvpSnap = { connected?: boolean; layers?: unknown };

const asPvp = (v: unknown): PvpLayer[] => {
  const raw = (v && typeof v === "object" ? (v as PvpSnap).layers : null) ?? null;
  return Array.isArray(raw) ? raw.filter((l): l is PvpLayer => !!l && typeof l === "object") : [];
};

/** PVP is reachable in this snapshot. A dropped connection reports an empty
 *  workspace, and every "it stopped" trigger below refuses to read that as an
 *  event — unreachable is unknown, not stopped. */
const pvpUp = (v: unknown): boolean => (v && typeof v === "object" ? (v as PvpSnap).connected !== false : false);

/** Which of these layers the rule's `layer` param names. Blank matches ANY layer,
 *  so an unconfigured rule fires rather than silently never firing. Matched on
 *  the NAME, through findPvpLayer like every other reader of a layer name: a
 *  uuid is opaque in a rule editor and changes when a workspace is rebuilt from
 *  a template, and a name two layers share names neither of them. */
const pvpNamed = (layers: readonly PvpLayer[], want: unknown): ((l: PvpLayer) => boolean) => {
  const name = String(want ?? "");
  if (!name.trim()) return () => true;
  const got = findPvpLayer(layers, name);
  if (got.kind !== "found") return () => false;
  const named = got.layer;
  return (l) => l === named;
};

/** Pairs of (before, after) for layers present in BOTH snapshots, matched on
 *  uuid. A layer in only one is skipped: a layer that has appeared or vanished is
 *  unknown, not an edge, and reading a vanished layer as "cleared" would fire an
 *  end-of-cue rule because PVP restarted. On uuid rather than position, so an
 *  operator reordering layers does not read as every layer changing at once. */
function pvpPairs(prev: unknown, next: unknown): { before: PvpLayer; after: PvpLayer }[] {
  const before = new Map(asPvp(prev).map((l) => [l.uuid, l]));
  const out: { before: PvpLayer; after: PvpLayer }[] = [];
  for (const after of asPvp(next)) {
    const b = after.uuid != null ? before.get(after.uuid) : undefined;
    if (b) out.push({ before: b, after });
  }
  return out;
}

const PVP_LAYER_PARAM: ParamDef = {
  key: "layer",
  label: "Layer",
  type: "string",
  optional: true,
  help: "The layer's name in ProVideoPlayer. Leave blank for any layer. Renaming the layer in PVP stops the rule.",
};

/**
 * An edge on one ProVideoPlayer layer: everything every PVP trigger needs, with
 * only the edge itself left to write.
 *
 * The preamble is not boilerplate, it is two separate guards, and each of them
 * fails silently on its own:
 *
 *  - `!pvpUp(next)` is what stops PVP going UNREACHABLE reading as every layer
 *    clearing and stopping at the same instant. Unknown is not empty.
 *  - `pvpNamed` applies the optional layer param, whose blank value means "any"
 *    and which, naming two layers, names neither.
 *
 * Written out per trigger it was five triggers deep and a sixth could forget
 * one — which is why pvpFlagTriggers already had this shape internally. This is
 * the same factory, lifted so the other three share it.
 */
function pvpEdgeTrigger(
  id: string,
  label: string,
  help: string,
  edge: (before: PvpLayer, after: PvpLayer) => boolean,
): TriggerDef {
  return def({
    id,
    label,
    channel: "pvp:status",
    params: [PVP_LAYER_PARAM],
    help,
    didFire: (prev, next, params) => {
      if (!pvpUp(next)) return false;
      const named = pvpNamed(asPvp(next), params.layer);
      return pvpPairs(prev, next).some(({ before, after }) => named(after) && edge(before, after));
    },
  });
}

/**
 * A boolean layer flag flipping one way. Generated rather than written out four
 * times over, because hidden and muted are mechanically identical and only the
 * words differ.
 */
function pvpFlagTriggers(
  key: "hidden" | "muted",
  on: { slug: string; label: string },
  off: { slug: string; label: string },
): Record<string, TriggerDef> {
  const make = (id: string, label: string, want: boolean): TriggerDef =>
    pvpEdgeTrigger(
      id,
      label,
      `The layer's ${key === "hidden" ? "hidden" : "mute"} flag turns ${want ? "on" : "off"}.`,
      (before, after) => before[key] !== want && after[key] === want,
    );
  // The slug and the words are SEPARATE arguments, the way obsOutputTriggers
  // already keeps them, because the slug is a persisted rule id: a saved rule
  // stores `pvp.layer-hidden`, so deriving the id from the label would mean that
  // rewording the sentence an operator reads silently stops resolving every rule
  // they had already built on it.
  return {
    [`pvp.layer-${on.slug}`]: make(`pvp.layer-${on.slug}`, on.label, true),
    [`pvp.layer-${off.slug}`]: make(`pvp.layer-${off.slug}`, off.label, false),
  };
}

/** Live states arrive as an array on "integrations:state-changed". */
type IntState = { id?: string; connection?: string };
const asStates = (v: unknown): IntState[] => (Array.isArray(v) ? (v as IntState[]) : []);
const connOf = (v: unknown, id: string): string | null =>
  asStates(v).find((s) => s.id === id)?.connection ?? null;

/** One label per integration, so a rule reads "OBS connects" rather than an id.
 *  Exported so the conditions read the same list and the two cannot diverge. */
export const INTEGRATIONS: { id: string; label: string }[] = [
  { id: "companion", label: "Companion" },
  { id: "obs", label: "OBS" },
  { id: "osc", label: "OSC" },
  { id: "planning-center", label: "Planning Center" },
  { id: "prodcom", label: "ProdCom" },
  { id: "propresenter", label: "ProPresenter" },
  { id: "pvp", label: "ProVideoPlayer" },
  { id: "reaper", label: "REAPER" },
  { id: "resi", label: "Resi" },
  { id: "ross-tsl", label: "Ross TSL" },
  { id: "rosstalk", label: "RossTalk" },
  { id: "scores", label: "Live scores" },
  { id: "sensource", label: "SenSource" },
  { id: "smaart", label: "Smaart" },
  { id: "video", label: "Video relay" },
  { id: "youtube", label: "YouTube" },
  { id: "wireless", label: "Wireless" },
];

/** Connect/disconnect pair for one integration. Generated rather than written out
 *  once per integration, because the entries are mechanically identical — only the
 *  label differs, and that comes from the list above. */
function connectionTriggers(id: string, label: string): Record<string, TriggerDef> {
  return {
    [`${id}.connected`]: def({
      id: `${id}.connected`,
      label: `${label} connects`,
      channel: "integrations:state-changed",
      params: [],
      help: "Fires when the link comes up.",
      didFire: (prev, next) => {
        return connOf(prev, id) !== "connected" && connOf(next, id) === "connected";
      },
    }),
    [`${id}.disconnected`]: def({
      id: `${id}.disconnected`,
      label: `${label} disconnects`,
      channel: "integrations:state-changed",
      params: [],
      help: "Fires when the link drops, including into an error state.",
      didFire: (prev, next) => {
        const after = connOf(next, id);
        // A missing entry is UNKNOWN, not disconnected — an integration that
        // vanished from the payload must not read as a device going down.
        if (after === null) return false;
        return connOf(prev, id) === "connected" && after !== "connected";
      },
    }),
  };
}

type Obs = { connected?: boolean; recording?: boolean; streaming?: boolean; virtualCam?: boolean };
const asObs = (v: unknown): Obs => (v && typeof v === "object" ? (v as Obs) : {});

/**
 * Start/stop pair for one boolean output on one device — OBS's stream, its
 * virtual camera, and each recorder's transport.
 *
 * ONE generator rather than the shape written out per output. It was written out
 * twice (obs streaming, obs virtual cam) and then a third time by hand for the
 * recording pair, and the hand-written copy is the one that had no `help` on its
 * stop half. Adding REAPER would have made it four.
 *
 * The ids are passed in rather than derived, because the recording pair's are
 * `recording.started`/`recording.stopped` — no `obs.` prefix, since they predate
 * there being a second recorder. A saved rule names its trigger by id, so those
 * two cannot be renamed to match the others without every existing recording
 * rule silently never firing again.
 *
 * The stop half deliberately refuses to fire when the device has gone
 * unreachable: a dropped connection reports every output as false, and treating
 * that as "stopped" would fire a stop rule because a machine went offline.
 * Unknown is not a value.
 */
function outputTriggers(spec: {
  channel: string;
  /** Reads the flag out of that channel's snapshot. */
  read: (snap: unknown) => boolean | undefined;
  /**
   * Is the device reachable in this snapshot? A field, not a hardcoded
   * `.connected` read inside the stop half: every channel this serves today
   * happens to name it `connected`, and the next one that does not would
   * silently lose its offline guard rather than fail to compile.
   */
  reachable: (snap: unknown) => boolean;
  /** The device's name, for the "unreachable is unknown" help. */
  device: string;
  started: { id: string; label: string; help: string };
  stopped: { id: string; label: string };
}): Record<string, TriggerDef> {
  const { channel, read, reachable, device, started, stopped } = spec;
  return {
    [started.id]: def({
      id: started.id,
      label: started.label,
      channel,
      params: [],
      help: started.help,
      didFire: (prev, next) => {
        // Both halves refuse an unreachable side. A drop publishes every output
        // as false, so the first poll after the reconnect reads false -> true
        // with nothing having started: that is unknown becoming known, not an edge.
        if (!reachable(prev) || !reachable(next)) return false;
        return read(prev) !== true && read(next) === true;
      },
    }),
    [stopped.id]: def({
      id: stopped.id,
      label: stopped.label,
      channel,
      params: [],
      help: `Does not fire when ${device} simply goes offline — unreachable is unknown, not stopped.`,
      didFire: (prev, next) => {
        if (!reachable(next)) return false;
        return read(prev) === true && read(next) === false;
      },
    }),
  };
}

/** Start/stop pair for one boolean OBS output (streaming, virtual cam). */
function obsOutputTriggers(
  key: "streaming" | "virtualCam",
  slug: string,
  label: string,
): Record<string, TriggerDef> {
  return outputTriggers({
    channel: "obs:status",
    read: (snap) => asObs(snap)[key],
    reachable: (snap) => asObs(snap).connected !== false,
    device: "OBS",
    started: { id: `obs.${slug}-started`, label: `OBS starts ${label}`, help: `OBS's ${label} output starts.` },
    stopped: { id: `obs.${slug}-stopped`, label: `OBS stops ${label}` },
  });
}

/**
 * Start/stop pair for one recorder's transport.
 *
 * TWO RECORDERS, TWO PAIRS, NAMED FOR THEIR MACHINE. `recording.started` was
 * labelled "Recording starts" while being bound to `obs:status` alone, so the
 * one generic-sounding entry in the list was the OBS-only one and REAPER had
 * none at all. A second pair labelled just as generically would leave an
 * operator picking blind, and a `source` param covering both is not expressible:
 * a trigger watches ONE channel, the two recorders publish two, and "either
 * recorder" has no single edge — OBS starting while REAPER already rolls is not
 * the moment recording began.
 *
 * So the OBS pair keeps its ids and gains OBS in its label, and REAPER gets its
 * own. Ids are untouched: a saved rule names its trigger by id, and the engine
 * skips a rule whose id is not in this registry — silently.
 */
function recorderTriggers(
  channel: string,
  device: string,
  ids: { started: string; stopped: string },
): Record<string, TriggerDef> {
  return outputTriggers({
    channel,
    read: (snap) => asRec(snap).recording,
    reachable: (snap) => asRec(snap).connected !== false,
    device,
    started: { id: ids.started, label: `${device} starts recording`, help: `${device} begins recording.` },
    stopped: { id: ids.stopped, label: `${device} stops recording` },
  });
}

/**
 * Went-live / went-offline for one streaming platform: the same pair as an OBS
 * output, reading `live`. A platform that has gone unreachable reports
 * `live: false`, so neither edge may be read across a drop.
 */
function streamTriggers(platform: string, channel: string, label: string): Record<string, TriggerDef> {
  return outputTriggers({
    channel,
    read: (snap) => (snap as { live?: boolean } | null | undefined)?.live,
    reachable: (snap) => (snap as { connected?: boolean } | null | undefined)?.connected !== false,
    device: label,
    started: { id: `${platform}.went-live`, label: `${label} goes live`, help: `${label} reports the stream is live.` },
    stopped: { id: `${platform}.went-offline`, label: `${label} stops streaming` },
  });
}

// ── Inbound OSC ─────────────────────────────────────────────────────────────
//
// `osc:feedback` carries the whole feedback map — every address every target
// has sent — re-broadcast whenever any one of them changes. So the edge is
// always "did the value at MY key change", never "is it this value now": a
// level test would fire on somebody else's fader.
//
// Keys are `targetId::address` for the first argument and `targetId::address#N`
// for the rest, plus a `*::` copy of each. See osc-manager.ts.

/** The values map out of an `osc:feedback` payload, defensively. */
const asOscValues = (v: unknown): Record<string, unknown> => {
  const raw = v && typeof v === "object" ? (v as { values?: unknown }).values : null;
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
};

/** One key's value, or undefined when this snapshot has never carried it.
 *
 *  `hasOwn` is not load-bearing and no test guards it: feedback values are
 *  `number | string | boolean`, never undefined, so a bare read is
 *  observationally identical and the key is always `target::/address`, which
 *  cannot name a prototype property. It is here because "is this key present"
 *  is the question, and asking it directly is one call. */
function oscValueAt(snapshot: unknown, key: string): unknown {
  const values = asOscValues(snapshot);
  return Object.hasOwn(values, key) ? values[key] : undefined;
}

/** The feedback key a rule's params name, or null when it names no address. */
function oscKeyOf(params: Record<string, unknown>): string | null {
  const address = String(params.address ?? "").trim();
  if (!address.startsWith("/")) return null;
  const target = String(params.target ?? "").trim() || "*";
  const index = Math.trunc(Number(params.argument ?? 0));
  const suffix = Number.isFinite(index) && index > 0 ? `#${index}` : "";
  return `${target}::${address}${suffix}`;
}

/** A received value as a number, for the crossing matches. Booleans count as
 *  1 and 0 — plenty of gear answers an on/off with OSC's `T`/`F` rather than a
 *  float, and "crossed above 0.5" should still mean something there. */
function oscNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Does a received value equal what the rule was told to watch for?
 *
 * The rule's side is always text — an OSC argument can arrive as an int, a
 * float, a string or a bare `T`/`F`, and the operator typing the field does not
 * know which their console picked. So: numeric when both read as numbers (`1`
 * matches a float `1.0` and the string `"1"`), `true`/`false`/`1`/`0` for a
 * boolean, and otherwise a trimmed case-insensitive string compare, because
 * gear sends "ON" and "on" for the same thing.
 *
 * A blank rule value matches NOTHING rather than everything — an unfinished
 * rule must not fire on every message the address ever carries.
 */
function oscEquals(value: unknown, want: unknown): boolean {
  const w = String(want ?? "").trim();
  if (w === "") return false;
  if (typeof value === "boolean") {
    const t = w.toLowerCase();
    return value ? t === "true" || t === "1" : t === "false" || t === "0";
  }
  const b = Number(w);
  if (typeof value === "number") return Number.isFinite(b) && value === b;
  if (typeof value !== "string") return false;
  const a = Number(value);
  if (value.trim() !== "" && Number.isFinite(a) && Number.isFinite(b)) return a === b;
  return value.trim().toLowerCase() === w.toLowerCase();
}

type Line = { id?: string; text?: string; channelName?: string | null };
const asLines = (v: unknown): Line[] => (Array.isArray(v) ? (v as Line[]) : []);

type Baptism = { phase?: string };
const asBaptism = (v: unknown): Baptism => (v && typeof v === "object" ? (v as Baptism) : {});

const asConnected = (v: unknown): string[] => {
  const c = v && typeof v === "object" ? (v as { connected?: unknown }).connected : null;
  return Array.isArray(c) ? (c as string[]) : [];
};

/**
 * One meter's current level, or null when absent.
 *
 * `spl:metrics` keys meters "device::channel" and each carries a `metrics` map
 * named exactly as Smaart names them — there is no single "level" field, so a
 * rule either names the metric or gets the same preference order the recorder
 * uses when it picks one for a recording.
 */
function splLevel(v: unknown, meter: string, metric: string): number | null {
  const meters = (v && typeof v === "object" ? (v as { meters?: unknown }).meters : null) ?? null;
  if (!meters || typeof meters !== "object") return null;
  const m = (meters as Record<string, { metrics?: unknown }>)[meter];
  const values = m?.metrics;
  if (!values || typeof values !== "object") return null;
  const map = values as Record<string, unknown>;
  const key = metric || PREFERRED_METRICS.find((k) => k in map) || Object.keys(map)[0];
  const n = key ? map[key] : undefined;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

/** Threshold crossing in one direction, sharing the "no baseline, no crossing" rule. */
function splCrossed(
  prev: unknown,
  next: unknown,
  params: Record<string, unknown>,
  dir: "above" | "below",
): boolean {
  const meter = String(params.meter ?? "").trim();
  const metric = String(params.metric ?? "").trim();
  return crossed(splLevel(prev, meter, metric), splLevel(next, meter, metric), Number(params.threshold), dir);
}

/** slots:devices broadcasts Record<slotId, SlotDevice> (stage-controller's
 *  broadcastDevices). `name` is the bound device's own name, `battery` is a
 *  percentage and `rf` is 0-5 bars; each is null when the pack is offline. */
type Dev = { name?: string | null; battery?: unknown; rf?: unknown };
const asDevices = (v: unknown): [string, Dev][] =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.entries(v as Record<string, Dev>) : [];

/** Readings by slot id for the watched device (every device when `name` is blank).
 *  Paired by slot id so two slots sharing a device are each their own baseline.
 *  A pack with no reading is omitted entirely: unknown is not a low value. */
function deviceReadings(v: unknown, name: string, field: "battery" | "rf"): Map<string, number> {
  const out = new Map<string, number>();
  for (const [slotId, d] of asDevices(v)) {
    const deviceName = (typeof d?.name === "string" ? d.name : "").trim();
    if (!deviceName) continue;
    if (name && deviceName !== name) continue;
    const n = d[field];
    if (typeof n === "number" && Number.isFinite(n)) out.set(slotId, n);
  }
  return out;
}

/** Crossed downward for any watched pack present on BOTH sides. */
function deviceCrossedBelow(
  prev: unknown,
  next: unknown,
  name: string,
  field: "battery" | "rf",
  th: number,
): boolean {
  const before = deviceReadings(prev, name, field);
  for (const [slotId, b] of deviceReadings(next, name, field)) {
    if (crossed(before.get(slotId) ?? null, b, th, "below")) return true; // no baseline: false
  }
  return false;
}

/**
 * Cumulative minutes over plan across FINISHED counted items.
 *
 * The timeline record carries no pre-computed drift, so this derives it the way
 * the History tab does: only items that have ended contribute, and pre-service
 * padding is excluded (a per-item `counted` override wins, else `preService`).
 */
function overrunMinutes(v: unknown): number | null {
  const items = (v && typeof v === "object" ? (v as { items?: unknown }).items : null) ?? null;
  if (!Array.isArray(items)) return null;
  let sec = 0;
  for (const raw of items as Record<string, unknown>[]) {
    const counted = typeof raw.counted === "boolean" ? raw.counted : raw.preService !== true;
    if (!counted) continue;
    if (raw.endedAt == null) continue; // still running — not yet a known overrun
    const actual = raw.actualDurationSec;
    const planned = raw.plannedLengthSec;
    if (typeof actual !== "number" || !Number.isFinite(actual)) continue;
    // An item PCO gave no planned length reads as neutral rather than as overrun.
    if (typeof planned !== "number" || !Number.isFinite(planned)) continue;
    sec += actual - planned;
  }
  return sec / 60;
}

/**
 * Are two `service-timeline:history` payloads the same service occurrence?
 *
 * The channel is not per-service: it carries whichever record was last
 * broadcast, and an operator correcting a recording in Settings pushes a
 * HISTORICAL record down the same pipe the live one uses. Comparing a live
 * `prev` against an edited historical `next` compares two different services,
 * and the difference between them is not drift — it is two services. Every
 * trigger on this channel has to establish it is looking at one service twice
 * before it reads anything else.
 *
 * A record with no serviceKey on either side is not comparable and answers
 * false, which is the safe direction: a trigger that does not fire is a missed
 * cue, and a trigger that fires off a desk edit is a cue in the middle of
 * somebody else's service.
 */
function sameService(prev: unknown, next: unknown): boolean {
  const key = (v: unknown) =>
    v && typeof v === "object" ? (v as { serviceKey?: unknown }).serviceKey : null;
  const a = key(prev);
  const b = key(next);
  return typeof a === "string" && a.length > 0 && a === b;
}

/** The plan's rehearsal + service times off a live payload. */
function planTimesOf(v: unknown): PlanTimeDTO[] {
  const p = v && typeof v === "object" ? (v as { planTimes?: unknown }).planTimes : null;
  return Array.isArray(p) ? (p as PlanTimeDTO[]) : [];
}

const DISPLAY_NAME: ParamDef = {
  key: "name",
  label: "Display",
  type: "string",
  optional: true,
  optionsFrom: "displays",
  help: "Leave blank for any.",
};

/**
 * An encoder's problem started. `since` names the occurrence, so one that outlasts
 * an outage does not fire again, and one that began during it does. A snapshot with
 * no devices is the first since a restart, or since anything read them, and an encoder
 * may have been unwatched until now: a problem already there then was not seen to start.
 */
function resiProblemTrigger(id: string, label: string, problem: ResiProblem["kind"], help: string): TriggerDef {
  return def({
    id,
    label,
    channel: "resi:devices",
    help,
    params: [{ key: "encoder", label: "Encoder", type: "string", optional: true, optionsFrom: "resi-encoders", help: "Leave blank for any." }],
    didFire: (prev, next, p) => {
      const before = (prev as ResiDevicesDTO).devices;
      if (!before) return false;
      const sinceIn = (d: ResiDevice) => d.problems.find((x) => x.kind === problem)?.since;
      return ((next as ResiDevicesDTO).devices ?? []).some((d) => {
        if (d.kind !== "encoder" || (p.encoder && p.encoder !== d.id)) return false;
        const old = before.find((x) => x.kind === "encoder" && x.id === d.id);
        const since = sinceIn(d);
        return old !== undefined && since !== undefined && since !== sinceIn(old);
      });
    },
  });
}

/**
 * The channel of a trigger that only ever fires because somebody CALLED it.
 *
 * Nothing broadcasts this, and nothing may. A rule triggered by `call.by-name`
 * runs when `POST /api/cues/<name>` arrives and at no other moment — a cue that
 * could also fire itself off a state change would be a light switch that
 * sometimes flips on its own, in a room with a service running in it.
 *
 * Enforced in three places rather than trusted to one:
 *  - `didFire` below returns false unconditionally,
 *  - automation-engine skips any rule whose trigger declares this channel
 *    before it evaluates anything,
 *  - the demand loop does not register a source for it, so nothing starts
 *    producing on a channel that has no producer.
 *
 * automation-coverage.test.ts exempts it from "every trigger watches a channel
 * something broadcasts", and asserts it is NOT in that set — adding it there
 * would make the exemption a lie the moment somebody broadcast on it.
 */
export const CALL_CHANNEL = "cue:call";

/** Snake_case, so the name survives being said out loud and pasted into YAML. */
const CUE_NAME_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;

/** Is this a usable cue name? Exported so the rules route can answer 400. */
export function isValidCueName(name: string): boolean {
  return CUE_NAME_RE.test(name);
}

export const AUTOMATION_TRIGGERS: Record<string, TriggerDef> = externKeyed({
  ...Object.assign({}, ...INTEGRATIONS.map((i) => connectionTriggers(i.id, i.label))),

  "call.by-name": def({
    id: "call.by-name",
    label: "Called by name (voice or HTTP)",
    channel: CALL_CHANNEL,
    help:
      "Runs only when something calls POST /api/cues/<name> with a token — a voice assistant, " +
      "a script, Home Assistant. It never fires on its own, whatever happens in the building.",
    params: [
      {
        key: "name",
        label: "Command name",
        type: "string",
        help: "lower_snake_case, unique across rules. This is the URL: /api/cues/<name>.",
      },
      {
        key: "aliases",
        label: "Former names",
        type: "string",
        optional: true,
        help:
          "Names this command also answers to, comma-separated. Written when a Companion button is " +
          "relabelled and the command is renamed to match, so an already-pasted Home Assistant " +
          "config keeps working. Remove one and that URL stops resolving.",
      },
      {
        key: "says",
        label: "Spoken as",
        type: "string",
        optional: true,
        help: "What you say to the assistant. Becomes the friendly name in the generated Home Assistant config.",
      },
      {
        key: "room",
        label: "Room",
        type: "string",
        optional: true,
        help: "Where the thing this command drives is. Shown in the log; not used to route anything.",
      },
      // The state binding, on the `_on` half of a pair. Declared here so the
      // registry documents it and the rules route validates it, but rendered by
      // its own editor rather than by the generic loop — three text fields on
      // every cue, most of which cannot use them, would read as three settings
      // that do nothing. See cue-pairs.ts.
      {
        key: "stateVariable",
        label: "State variable",
        type: "string",
        optional: true,
        help:
          "A Companion custom variable your ON/OFF buttons set. Set it on the _on half of a pair and " +
          "the generated Home Assistant switch reports what the device is actually doing instead of " +
          "what it was asked to do. Blank leaves the switch optimistic.",
      },
      {
        key: "stateOnValue",
        label: "Value meaning on",
        type: "string",
        optional: true,
        help: 'What the variable holds when the thing is on. Blank means "on".',
      },
      {
        key: "stateOffValue",
        label: "Value meaning off",
        type: "string",
        optional: true,
        help:
          'What the variable holds when the thing is off. Blank means "off", and "*" means ' +
          "anything else — any value that is not the on value, which is what a status variable " +
          "with several answers needs. Only the off value may be \"*\".",
      },
    ],
    // Never. A called cue has no edge to read, and the engine refuses to
    // evaluate it at all — this is the second of the three guards described on
    // CALL_CHANNEL above, not the only one.
    didFire: () => false,
  }),

  ...obsOutputTriggers("streaming", "streaming", "streaming"),
  ...obsOutputTriggers("virtualCam", "virtualcam", "the virtual camera"),

  // The two recorders, beside each other and beside OBS's other outputs, because
  // this list is a <select> in registry order and "which recorder is this one?"
  // is the question an operator asks here.
  ...recorderTriggers("obs:status", "OBS", { started: "recording.started", stopped: "recording.stopped" }),
  ...recorderTriggers("reaper:status", "REAPER", {
    started: "reaper.recording-started",
    stopped: "reaper.recording-stopped",
  }),

  ...streamTriggers("resi", "resi:status", "Resi"),
  "resi.input-lost": resiProblemTrigger(
    "resi.input-lost",
    "Resi loses its input",
    "no-input",
    "Fires when an encoder that is live has no input signal. Resi being out of reach does not count.",
  ),
  "resi.audio-lost": resiProblemTrigger(
    "resi.audio-lost",
    "Resi loses audio channels",
    "missing-audio",
    "Fires when a live stream carries fewer audio channels than it did earlier in the same broadcast. Silence on a channel does not count.",
  ),
  ...streamTriggers("youtube", "youtube:status", "YouTube"),

  /**
   * Anything on the network that can send a UDP packet.
   *
   * The app has received OSC since the integration was written and did nothing
   * with it but tint a layout button. This is the same feedback map, read as an
   * edge: one address, one argument of it, and one of three comparisons.
   *
   * ONE trigger with a `match` param rather than three triggers, because the
   * address, target and argument fields would be identical in all three and a
   * picker with three near-identical rows is the naming trap this file already
   * has one of.
   *
   * TWO THINGS IT CANNOT DO, both consequences of the channel being a throttled
   * snapshot rather than an event stream, and both in the help text because an
   * operator will otherwise build a rule that quietly never fires:
   *
   *  - A BANG (a message with no arguments) is stored as `true` and stays
   *    `true`, so it is an edge at most once — and ZERO times when it is the
   *    first thing to arrive on the channel after a restart, because the engine
   *    seeds `prev` on the first snapshot and never evaluates it. The feedback
   *    map is in memory only, so for a sender nobody else shares the port with,
   *    "the first thing after a restart" is every time.
   *  - Two changes inside the 200 ms throttle window collapse into one
   *    broadcast. `/x 1` then `/x 0` inside that window is one snapshot showing
   *    `0`, and the `1` never existed as far as any rule is concerned.
   */
  "osc.value": def({
    id: "osc.value",
    label: "An OSC message arrives",
    channel: "osc:feedback",
    help:
      "Fires when the value at this address CHANGES to match. A message repeating a value it " +
      "already had is not a change, so an address that only ever sends one thing may never fire " +
      "at all — pick one that carries a value. Two changes inside 200ms collapse into one.",
    params: [
      {
        key: "address",
        label: "OSC address",
        type: "string",
        help: "Exactly as the device sends it, starting with a slash — /record, /ch/01/mix/on.",
      },
      {
        key: "target",
        label: "From target",
        type: "enum",
        optionsFrom: "osc-targets",
        optional: true,
        help:
          "Leave blank for any sender. A named target must be configured with the address it " +
          "sends FROM, or by a hostname that resolves to it.",
      },
      {
        key: "argument",
        label: "Argument",
        type: "number",
        integer: true,
        min: 0,
        max: 7,
        optional: true,
        help: "0 is the first argument. Use 1 for the value in a channel-and-value reply.",
      },
      {
        key: "match",
        label: "Match",
        type: "enum",
        options: [
          { value: "equals", label: "equals" },
          { value: "above", label: "crossed above" },
          { value: "below", label: "crossed below" },
        ],
      },
      {
        key: "value",
        label: "Value",
        type: "string",
        help:
          "What to compare against — the value for equals, the threshold for a crossing. " +
          "1 matches a float 1.0; true/false match an OSC T/F.",
      },
    ],
    didFire: (prev, next, params) => {
      const key = oscKeyOf(params);
      if (key === null) return false;
      const before = oscValueAt(prev, key);
      const after = oscValueAt(next, key);
      // Absent means this snapshot has never carried the address. Nothing to
      // compare, and a device that has gone quiet has not sent a zero.
      if (after === undefined) return false;
      // EQUALS unless a crossing is asked for by name. `?? "equals"` covered
      // null and undefined but not "", which is what the editor stores when an
      // operator picks a Match and then re-picks "Pick one…" — a saved rule
      // whose behaviour was decided by a fall-through rather than by anyone.
      const match = params.match === "above" || params.match === "below" ? params.match : "equals";
      if (match === "above" || match === "below") {
        // BLANK IS NOT ZERO, and this is the only threshold in the registry
        // that can be blank — every other one is a `number` param the editor
        // renders through NumberInput, which cannot store "". `Number("")` is 0
        // AND finite, so without this a rule saved with "crossed above" and
        // nothing typed in Value would arm itself on zero and fire the moment
        // the address went positive. The equals branch below refuses a blank
        // for the same reason.
        const raw = String(params.value ?? "").trim();
        if (raw === "") return false;
        return crossed(oscNumber(before), oscNumber(after), Number(raw), match);
      }
      // EQUALS is an edge too: the value must have CHANGED into a match. The
      // channel re-sends every address whenever any one of them moves, so a
      // level test would fire this rule every time somebody touched a fader
      // somewhere else on the desk. "Changed into" is judged by the rule's own
      // comparison, not by identity: 1 becoming "1.0" or true, or "ON" becoming
      // "on", was already a match and is no edge. An absent `before` matches
      // nothing, so the first time an address appears with the value fires.
      return !oscEquals(before, params.value) && oscEquals(after, params.value);
    },
  }),

  ...pvpFlagTriggers(
    "hidden",
    { slug: "hidden", label: "A ProVideoPlayer layer is hidden" },
    { slug: "unhidden", label: "A ProVideoPlayer layer is unhidden" },
  ),
  ...pvpFlagTriggers(
    "muted",
    { slug: "muted", label: "A ProVideoPlayer layer is muted" },
    { slug: "unmuted", label: "A ProVideoPlayer layer is unmuted" },
  ),

  "pvp.cue-started": pvpEdgeTrigger(
    "pvp.cue-started",
    "A cue starts on a ProVideoPlayer layer",
    "Fires when a layer starts showing DIFFERENT media. The same clip looping round is not a new cue and does not fire.",
    // The media UUID, not the name: the observed workspace had seven files whose
    // names differed only by a trailing digit, and two cues in different
    // playlists can point at the same file.
    //
    // The `!== null` on the AFTER side is what stops a CLEAR reading as a new
    // cue: going from media to nothing changes the uuid too.
    (before, after) =>
      (after.mediaUuid ?? null) !== null &&
      (before.mediaUuid ?? null) !== (after.mediaUuid ?? null),
  ),

  "pvp.layer-cleared": pvpEdgeTrigger(
    "pvp.layer-cleared",
    "A ProVideoPlayer layer clears",
    "A layer that was showing something now holds nothing. PVP going unreachable does not count — that is unknown, not empty.",
    // Not the hasContent helper: these are the loosely-typed PvpLayer above, not
    // PvpLayerDTO, because the registry is deliberately decoupled from the DTOs.
    // Same rule, stated against the same field.
    (before, after) => before.state !== "empty" && after.state === "empty",
  ),

  // Why this and not "the clip reached its end": timeElapsed and timeRemaining
  // move on every poll, so they are deliberately excluded from the broadcast —
  // otherwise a 1 Hz poll would be a 1 Hz SSE frame to every display. The engine
  // only ever sees broadcast frames, so it cannot watch a countdown cross zero.
  // "Stops rolling" is the same moment on the wall and it IS observable on a
  // frame this design sends.
  "pvp.playback-stopped": pvpEdgeTrigger(
    "pvp.playback-stopped",
    "A ProVideoPlayer clip stops rolling",
    "A clip that was playing has stopped, ended or been paused. PVP going unreachable does not count.",
    (before, after) => (before.playbackRate ?? 0) > 0 && (after.playbackRate ?? 0) === 0,
  ),

  "pco.before-plan-time": def({
    id: "pco.before-plan-time",
    label: "Before a rehearsal or service",
    channel: "pco:live",
    params: [
      {
        key: "minutes",
        label: "Minutes before",
        type: "number",
        integer: true,
        min: 1,
        max: 1440,
        help: "Keep this inside the reconnect lead time (Advanced) or the gear may still be off.",
      },
      {
        key: "timeTypes",
        label: "Applies to",
        type: "multi-enum",
        // Blank is both: didFire() reads it that way.
        optional: true,
        options: [
          { value: "rehearsal", label: "Rehearsal" },
          { value: "service", label: "Service" },
        ],
      },
    ],
    help:
      "Fires before EVERY matching time on the plan, so a roster change after rehearsal still takes effect before the service.",
    didFire: (prev, next, params) => {
      const from = Date.parse(asLive(prev).serverNow ?? "");
      const to = Date.parse(asLive(next).serverNow ?? "");
      const raw = String(params.timeTypes ?? "").trim();
      // Unconfigured means both, matching how the other multi-enum params read.
      const types = raw ? raw.split(",").map((t) => t.trim()) : ["rehearsal", "service"];
      return planTimeDueIn(planTimesOf(next), from, to, Number(params.minutes), types) !== null;
    },
  }),

  "prodcom.phrase-said": def({
    id: "prodcom.phrase-said",
    label: "A phrase is said on ProdCom",
    help: "Your text newly appears in a transcript line.",
    channel: "prodcom:transcript",
    params: [
      { key: "phrase", label: "Phrase", type: "string", help: "Case-insensitive, matches part of a line." },
      { key: "channel", label: "On channel", type: "string", optional: true, help: "Leave blank for any channel." },
    ],
    didFire: (prev, next, params) => {
      const want = String(params.phrase ?? "").trim().toLowerCase();
      if (!want) return false; // an empty phrase would match every line
      const onlyChannel = String(params.channel ?? "").trim().toLowerCase();

      // Keyed by id, not "is this id new": ProdCom revises ONE id from an
      // utterance's first partial through to its final, so a phrase said
      // anywhere but that first partial would never see a new id to match. A
      // phrase newly present in a line's text — whether the id is brand new or
      // this is a later partial/final revising text already seen — fires once;
      // a revision that already contained the phrase does not fire again.
      const prevById = new Map(asLines(prev).map((l) => [l.id, l] as const));
      return asLines(next).some((l) => {
        if (onlyChannel && (l.channelName ?? "").trim().toLowerCase() !== onlyChannel) return false;
        const has = (t: string | undefined) => (t ?? "").toLowerCase().includes(want);
        if (!has(l.text)) return false;
        return !has(prevById.get(l.id)?.text);
      });
    },
  }),

  "baptism.started": def({
    id: "baptism.started",
    label: "Baptism timer starts",
    help: "The baptism timer leaves idle.",
    channel: "baptism:state",
    params: [],
    didFire: (prev, next) => {
      return asBaptism(prev).phase === "idle" && asBaptism(next).phase !== "idle";
    },
  }),

  "baptism.phase-changed": def({
    id: "baptism.phase-changed",
    label: "Baptism moves to another phase",
    help: "Testimony to baptism, or either back to idle.",
    channel: "baptism:state",
    params: [],
    didFire: (prev, next) => {
      const a = asBaptism(prev).phase;
      const b = asBaptism(next).phase;
      return a !== undefined && b !== undefined && a !== b;
    },
  }),

  "baptism.finished": def({
    id: "baptism.finished",
    label: "Baptism timer finishes",
    help: "The baptism timer returns to idle.",
    channel: "baptism:state",
    params: [],
    didFire: (prev, next) => {
      return asBaptism(prev).phase !== "idle" && asBaptism(next).phase === "idle";
    },
  }),

  "display.connected": def({
    id: "display.connected",
    label: "A display connects",
    help: "A display arrives, or the one you name.",
    channel: "displays:presence",
    params: [DISPLAY_NAME],
    didFire: (prev, next, params) => {
      const want = String(params.name ?? "").trim();
      const before = new Set(asConnected(prev));
      const arrived = asConnected(next).filter((d) => !before.has(d));
      return want ? arrived.includes(want) : arrived.length > 0;
    },
  }),

  "display.disconnected": def({
    id: "display.disconnected",
    label: "A display disconnects",
    help: "A display goes, or the one you name.",
    channel: "displays:presence",
    params: [DISPLAY_NAME],
    didFire: (prev, next, params) => {
      const want = String(params.name ?? "").trim();
      const after = new Set(asConnected(next));
      const left = asConnected(prev).filter((d) => !after.has(d));
      return want ? left.includes(want) : left.length > 0;
    },
  }),

  "spl.crossed-above": def({
    id: "spl.crossed-above",
    label: "SPL rises above",
    help: "A Smaart meter crosses a level upward.",
    channel: "spl:metrics",
    params: [
      { key: "meter", label: "Meter", type: "string", help: 'The Smaart meter key, "device::channel".' },
      { key: "threshold", label: "Threshold (dB)", type: "number", min: 0, max: 140 },
      { key: "metric", label: "Metric", type: "string", optional: true, help: 'e.g. "SPL A Slow". Blank picks the usual one.' },
    ],
    didFire: (prev, next, params) => {
      return splCrossed(prev, next, params, "above");
    },
  }),

  "spl.crossed-below": def({
    id: "spl.crossed-below",
    label: "SPL falls below",
    help: "A Smaart meter crosses a level downward.",
    channel: "spl:metrics",
    params: [
      { key: "meter", label: "Meter", type: "string", help: 'The Smaart meter key, "device::channel".' },
      { key: "threshold", label: "Threshold (dB)", type: "number", min: 0, max: 140 },
      { key: "metric", label: "Metric", type: "string", optional: true, help: 'e.g. "SPL A Slow". Blank picks the usual one.' },
    ],
    didFire: (prev, next, params) => {
      return splCrossed(prev, next, params, "below");
    },
  }),

  "wireless.battery-below": def({
    id: "wireless.battery-below",
    label: "A pack's battery falls below",
    channel: "slots:devices",
    params: [
      { key: "threshold", label: "Battery (%)", type: "number", integer: true, min: 0, max: 100 },
      { key: "slot", label: "Mic", type: "string", optional: true, help: "The device's name, as its receiver channel names it. Leave blank for any." },
    ],
    help: "A pack going offline does not fire this — a missing reading is unknown, not low.",
    didFire: (prev, next, params) => {
      return deviceCrossedBelow(prev, next, String(params.slot ?? "").trim(), "battery", Number(params.threshold));
    },
  }),

  "wireless.rf-below": def({
    id: "wireless.rf-below",
    label: "A pack's RF falls below",
    channel: "slots:devices",
    params: [
      { key: "threshold", label: "RF bars", type: "number", integer: true, min: 0, max: 5 },
      { key: "slot", label: "Mic", type: "string", optional: true, help: "The device's name, as its receiver channel names it. Leave blank for any." },
    ],
    help: "A pack going offline does not fire this — a missing reading is unknown, not low.",
    didFire: (prev, next, params) => {
      return deviceCrossedBelow(prev, next, String(params.slot ?? "").trim(), "rf", Number(params.threshold));
    },
  }),

  "service.running-over": def({
    id: "service.running-over",
    label: "The service runs over plan by",
    channel: "service-timeline:history",
    params: [{ key: "minutes", label: "Minutes over", type: "number", integer: true, min: 1, max: 120 }],
    help: "Measured across finished items, so it is checked as each item ends. Only ever measured within one service.",
    didFire: (prev, next, params) => {
      // Both readings must be the SAME occurrence. This channel carries any
      // record that is broadcast, including a historical one an operator has
      // just corrected in Settings — and the step from a live service's drift to
      // a finished one's is not drift, it is two services.
      if (!sameService(prev, next)) return false;
      return crossed(overrunMinutes(prev), overrunMinutes(next), Number(params.minutes), "above");
    },
  }),

  "update.available": def({
    id: "update.available",
    label: "An update becomes available",
    help: "A new release appears. Not repeatedly while one waits.",
    channel: "update:status",
    params: [],
    didFire: (prev, next) => {
      const n = (v: unknown) => {
        const x = v && typeof v === "object" ? (v as { releasesBehind?: unknown }).releasesBehind : null;
        return typeof x === "number" && Number.isFinite(x) ? x : 0;
      };
      return n(prev) === 0 && n(next) > 0;
    },
  }),

  "display.none-connected": def({
    id: "display.none-connected",
    label: "Every display has disconnected",
    channel: "displays:presence",
    params: [],
    help: "Fires once when the last display drops off, not repeatedly while none are connected.",
    didFire: (prev, next) => {
      return asConnected(prev).length > 0 && asConnected(next).length === 0;
    },
  }),

  "pco.service-started": def({
    id: "pco.service-started",
    label: "Service goes live",
    channel: "pco:live",
    params: [],
    help: "Fires the moment PCO Live moves from pre-service into the plan. Not when Live steps back above SERVICE END, so not when it goes straight from one service parked past SERVICE END to the next on the same plan either: stop Live between the two.",
    // The gate's edge (live-service-gate.ts serviceStarted), shared with Home's snoozes.
    didFire: (prev, next) => serviceStarted(asPcoLive(prev), asPcoLive(next)),
  }),

  "pco.service-ended": def({
    id: "pco.service-ended",
    label: "Service ends",
    help: "The plan reaches its SERVICE END header, or Live leaves the plan while it runs. Each time Live passes SERVICE END; use Once per service to fire it once.",
    channel: "pco:live",
    params: [],
    // The recorders close at the same moment (live-service-gate.ts serviceStopped).
    didFire: (prev, next) => serviceStopped(asPcoLive(prev), asPcoLive(next)),
  }),

  "pco.item-reached": def({
    id: "pco.item-reached",
    label: "Plan reaches an item",
    help: "The live item's title starts matching your text.",
    channel: "pco:live",
    params: [{ key: "title", label: "Item title contains", type: "string", help: "Case-insensitive, matches part of the title" }],
    didFire: (prev, next, params) => {
      const want = String(params.title ?? "").trim().toLowerCase();
      if (!want) return false;
      const before = (asLive(prev).currentItemTitle ?? "").toLowerCase();
      const after = (asLive(next).currentItemTitle ?? "").toLowerCase();
      // Fire on the transition INTO a matching item, not while sitting on it.
      return !before.includes(want) && after.includes(want);
    },
  }),

  "pco.item-due": def({
    id: "pco.item-due",
    label: "Plan item is due",
    channel: "pco:live",
    params: [
      {
        key: "title",
        label: "Item",
        type: "string",
        optionsFrom: "plan-items",
        help: "Case-insensitive, matches part of the title. Renaming the item in PCO stops the rule.",
      },
      {
        key: "anchor",
        label: "Relative to",
        type: "enum",
        options: [
          { value: "item", label: "The item's own time" },
          { value: "service-start", label: "The service start" },
        ],
      },
      {
        key: "offsetMinutes",
        label: "Offset (minutes)",
        type: "number",
        integer: true,
        min: -720,
        max: 720,
        help: "Negative fires before, positive after.",
      },
    ],
    help:
      "Fires once, when the chosen moment passes. An item is exact if a plan time is named after it; otherwise its time is estimated from item lengths and drifts if the service runs long.",
    didFire: (prev, next, params) => {
      const before = asLive(prev);
      const after = asLive(next);

      // THE EDGE IS IN TIME, not in the payload — nothing about the live state
      // changes when an item falls due. serverNow is the clock the payload was
      // built against, and consecutive snapshots' windows are contiguous by
      // construction, so the due moment lands in exactly one of them: fires once,
      // and never twice, with no state kept here. Using the engine's own `now` as
      // the upper bound instead would overlap successive windows and double-fire.
      const from = Date.parse(before.serverNow ?? "");
      const to = Date.parse(after.serverNow ?? "");

      const item = findItemByTitle(after.itemSchedule ?? [], String(params.title ?? ""));
      if (!item) return false; // unknown item: never guess at a moment to fire

      // An unreadable time parses to NaN, which dueInWindow refuses; falling back to
      // the other anchor would fire at the wrong moment.
      const iso = params.anchor === "service-start" ? after.serviceTimeStartsAt : item.dueAt;
      const due = Date.parse(iso ?? "") + (Number(params.offsetMinutes) || 0) * 60_000;
      return dueInWindow(due, from, to);
    },
  }),

  "occupancy.crossed-above": def({
    id: "occupancy.crossed-above",
    label: "People count rises above",
    help: "Attendance or occupancy crosses a threshold upward.",
    channel: "people:count",
    params: [{ key: "threshold", label: "Threshold", type: "number", min: 0, max: 100000 }, METRIC],
    didFire: (prev, next, params) => {
      const metric = String(params.metric ?? "attendance");
      return crossed(metricOf(prev, metric), metricOf(next, metric), Number(params.threshold), "above");
    },
  }),

  "occupancy.crossed-below": def({
    id: "occupancy.crossed-below",
    label: "People count falls below",
    help: "Attendance or occupancy crosses a threshold downward.",
    channel: "people:count",
    params: [{ key: "threshold", label: "Threshold", type: "number", min: 0, max: 100000 }, METRIC],
    didFire: (prev, next, params) => {
      const metric = String(params.metric ?? "attendance");
      return crossed(metricOf(prev, metric), metricOf(next, metric), Number(params.threshold), "below");
    },
  }),
});

export function triggersForChannel(channel: string): TriggerDef[] {
  return Object.values(AUTOMATION_TRIGGERS).filter((t) => t.channel === channel);
}
