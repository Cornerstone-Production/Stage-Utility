// Which kiosk devices are shouting on the network right now.
//
// RUNTIME, deliberately: in memory, TTL'd, gone on restart, never written to
// disk. That is not an optimisation — it is the behaviour. An unclaimed device
// exists only while it is actually probing, so powering a Pi off before pairing
// it makes it vanish from every server's list with nothing to clean up. The
// bindings that DO survive live in kiosk-devices-store.ts.
//
// Modelled on display-presence.ts, which does the same job for kiosk pages.

import { broadcast } from "./broadcaster.js";
import { sameOutput } from "./kiosk-discovery.js";
import { mergeScreen, sameScreen } from "./kiosk-screen-size.js";
import { scrub } from "./scrub.js";
import { displaySignature, FRESH_TREND, HEALTH_TTL_MS, judge, type HealthTrend } from "./output-health.js";
import type { DeviceOutputKind, SeenDevice } from "../types/kiosk.js";
import type { OutputHealth, OutputHealthReport } from "../types/output-health.js";
import { clearedInterval } from "./timers.js";

/** Longest gap before a device is considered gone. The agent probes every 2s and
 *  backs off to 30s once it has been ignored a while, so this must clear the
 *  slow end plus jitter or a quiet device would flap in and out of the list. */
const TTL_MS = 90_000;
const SWEEP_MS = 15_000;

/** The most devices listed at once. Every unclaimed device the server hears is
 *  listed whether or not a page is open, and a broadcast port takes datagrams from
 *  anything on the LAN, so what a sender can make this Map hold has to be bounded.
 *  A site's real screens and helper outputs are tens, not hundreds. */
export const MAX_SEEN = 256;
/** Whether the full-list warning has been said since the list last had room, so
 *  a flood is one log line rather than one per datagram. */
let fullWarned = false;

/** How long a scan stays open when somebody presses the button. Long enough to
 *  walk to a screen and back, short enough that leaving it on is not a habit. */
export const SCAN_WINDOW_MS = 60_000;

const seen = new Map<string, SeenDevice>();

/**
 * Device secrets, kept OUT of the device record on purpose.
 *
 * A secret used to be a field on SeenDevice, and SeenDevice is what
 * `kiosk:devices` broadcasts — so every device secret went out over an SSE that
 * anything on the LAN can open, which is the one thing separating a claimed
 * display from any other machine. `/api/devices` stripped it and the broadcast
 * did not; a field that must be removed on the way out is a field in the wrong
 * place. Here it cannot be shipped by forgetting to strip it.
 *
 * A secret arriving for an unknown device also must not conjure a row on the
 * Screens page — /enroll is a GET, reachable by anything on the network — so it
 * is remembered without recording a sighting.
 */
const secrets = new Map<string, string>();
/** Whether the full-secrets warning has been said since the Map last had room. */
let secretsFullWarned = false;

/**
 * Bound helper outputs that showed /enroll a secret other than the one pinned, so
 * the line saying so is written once, not on every reload of the holding screen.
 * Cleared by the routes only (a match, a release, a claim), never by forgetSeen:
 * the responder calls that on every probe from a bound device.
 * An output whose token was replaced on its Mac (`--new-token`) lands here until it
 * is released and set up again. Only ids this server holds a binding for are added
 * (the route checks), so it is no bigger than the bindings.
 */
const mismatched = new Set<string>();

/** Devices already told this server no longer claims them, so the line is logged
 *  once per release and not once per probe from an agent that cannot act on it.
 *  Cleared by forgetSeen, which a claim and a probe from a device bound here both
 *  call. Bounded at the seen list's size, oldest dropped. */
const toldReleased = new Set<string>();

/**
 * The last health each output helper device reported. RUNTIME, like everything
 * here: a reading of how an output is doing now, gone on restart and aged out
 * when the reports stop. Keyed by device id, which has been through authorise()
 * before it gets here, so it can only be the id of a binding this server holds.
 */
const health = new Map<string, { latest: OutputHealth; trend: HealthTrend }>();
let sweepTimer: ReturnType<typeof setInterval> | null = null;
let lastSig = "";

/** Open scans, by holder. A page holds one while it is on screen; the button
 *  opens one that expires. Scanning is "any of these is still live". */
const scans = new Map<string, number>();

/** Is a scan open right now?
 *
 *  A pure read — it does NOT prune expired holders. It used to, and that made a
 *  predicate mutate: any caller passing a timestamp other than the wall clock
 *  (a test, or a sweep reasoning about a moment) silently deleted live scans.
 *  Pruning belongs to the sweep. */
export function scanning(now = Date.now()): boolean {
  for (const until of scans.values()) if (until > now) return true;
  return false;
}

/** Open a scan window. `holder` lets the Screens page hold one open for as long
 *  as it is mounted without fighting the button's fixed-length window. */
export function startScan(holder = "manual", ms = SCAN_WINDOW_MS, now = Date.now()): void {
  scans.set(holder, now + ms);
  ensureSweep();
  announce(now);
}

/** Close a scan early — the button's Stop, or the page unmounting. */
export function stopScan(holder = "manual"): void {
  if (scans.delete(holder)) announce();
}

/**
 * Record a device we just heard from that is not bound here. A bound one is never
 * recorded (see the responder), so it does not list, announce or log "output seen"
 * for as long as it runs; an unbound one is listed the moment it is heard, and a
 * released output is back on the list at its next probe.
 */
export function recordSeen(
  d: Omit<SeenDevice, "firstSeen" | "lastSeen">,
  now = Date.now(),
): void {
  let existing = seen.get(d.id);
  // Heard again after it had aged out: a new sighting, not a refresh. Treated as
  // a refresh it would come back into the list with no announcement, because
  // nothing a person reads would differ from the record kept for it.
  if (existing && existing.lastSeen < now - TTL_MS) {
    seen.delete(d.id);
    existing = undefined;
  }
  if (!existing) {
    pruneExpired(now);
    if (seen.size >= MAX_SEEN) {
      if (!fullWarned) {
        fullWarned = true;
        console.warn(
          `[kiosk-presence] ${scrub(MAX_SEEN)} devices are already listed, so ${scrub(d.id)} and any others heard until some age out are not`,
        );
      }
      return;
    }
    fullWarned = false;
    seen.set(d.id, { ...d, firstSeen: now, lastSeen: now });
    // One line per device appearing, not per probe: this branch runs once per
    // sighting, which is the operator's evidence that the screen was heard. A
    // helper with six outputs is six lines saying what the Mac offered.
    // Devices are listed with no scan open, so this line is also the only record
    // of one that was heard and never set up.
    if (d.output) {
      console.log(
        `[output-helper] output seen: ${scrub(d.id)} (${scrub(d.output.kind)} "${scrub(d.output.name)}") on ${scrub(d.hostname ?? d.ip)}`,
      );
    } else {
      console.log(
        `[kiosk-presence] device seen: ${scrub(d.id)} (${scrub(d.os ?? "unknown OS")}) on ${scrub(d.hostname ?? d.ip)}`,
      );
    }
    ensureSweep();
    announce(now);
    return;
  }
  // Known device: refresh cheaply. Only announce when something a person would
  // notice changed — a probe every two seconds must not become an SSE every two
  // seconds, per the house rule about change-driven broadcasts.
  // Merge the screen rather than replace it — the probe only ever carries the
  // DRM mode and the holding screen only ever reports CSS pixels.
  const screen = mergeScreen(existing.screen, d.screen);
  const changed =
    existing.ip !== d.ip ||
    existing.boundTo !== d.boundTo ||
    !!existing.unreachable !== !!d.unreachable ||
    existing.hostname !== d.hostname ||
    // A card reporting new modes, or an output renamed, is a change a person
    // reads on the row.
    !sameOutput(existing.output, d.output) ||
    !sameScreen(existing.screen, screen);
  seen.set(d.id, { ...existing, ...d, screen, lastSeen: now });
  if (changed) announce(now);
}

/**
 * Take in one authorised health report.
 *
 * Announces only when what a person reads changed (see displaySignature), so a
 * healthy output reporting every ten seconds is not an SSE every ten seconds.
 * Logs the verdict changing, never the reports themselves.
 */
export function recordHealth(
  deviceId: string,
  report: OutputHealthReport,
  kind: DeviceOutputKind | undefined,
  now = Date.now(),
): OutputHealth {
  const before = health.get(deviceId);
  const trend = judge(before?.trend ?? FRESH_TREND, report, kind);
  const latest: OutputHealth = { ...report, deviceId, receivedAt: now, struggling: trend.struggling };
  health.set(deviceId, { latest, trend });
  // An output switched off is not a recovery: its figures are gone, not good.
  if (report.enabled !== false && trend.struggling !== (before?.trend.struggling ?? false)) {
    // The word is chosen first so there is one template to scrub, not two.
    const verdict = trend.struggling ? "is struggling" : "has recovered";
    console.log(
      `[output-helper] ${scrub(deviceId)} ${scrub(verdict)}: ${scrub(report.dropped)} frames dropped so far, ${scrub(report.repeated)}% repeated, ${scrub(report.fps)} fps`,
    );
  }
  ensureSweep();
  announce(now);
  return latest;
}

/** Health posts in a row that did not say what Screens asked for, by device id.
 *  RUNTIME: it only exists to say so once in the log. */
const unansweredSwitch = new Map<string, number>();

/** The last change a Mac reported making to its own switch, by device id. RUNTIME:
 *  it only has to outlast a retry. */
const lastChange = new Map<string, string>();

/** Is this change one the server has not taken yet? Remembers it, so the same id
 *  sent again (a retry after a lost reply, or a replay) answers false. */
export function takeChange(deviceId: string, changeId: string): boolean {
  if (lastChange.get(deviceId) === changeId) return false;
  lastChange.set(deviceId, changeId);
  return true;
}

/** Give a change back, so a retry of it is taken: the caller took it, then could
 *  not write it. Only the change still held is given back. */
export function forgetChange(deviceId: string, changeId: string): void {
  if (lastChange.get(deviceId) === changeId) lastChange.delete(deviceId);
}

/** How many posts may pass before a switch is called unanswered: two, at the
 *  helper's ten seconds. */
export const SWITCH_POSTS_BEFORE_WARNING = 2;

/**
 * Compare what a helper says it holds with what Screens asked for.
 *
 * Says in the log, once, when a change has still not arrived after two posts, so
 * a switch that did nothing leaves a line to read. A helper older than the switch
 * never says, and gets the same one line; a post that agrees clears it.
 */
export function noteSwitchAnswer(deviceId: string, wanted: boolean, reported: boolean | undefined): void {
  if (reported === wanted) {
    unansweredSwitch.delete(deviceId);
    return;
  }
  const n = (unansweredSwitch.get(deviceId) ?? 0) + 1;
  unansweredSwitch.set(deviceId, n);
  if (n === SWITCH_POSTS_BEFORE_WARNING) {
    // The words are chosen first so there is one template to scrub.
    const want = wanted ? "on" : "off";
    const heard = reported === undefined ? "its helper does not report it (older than the switch)" : `it still says ${reported ? "on" : "off"}`;
    console.warn(`[output-helper] ${scrub(deviceId)} is set ${scrub(want)} in Screens and ${scrub(heard)} after ${scrub(SWITCH_POSTS_BEFORE_WARNING)} health posts`);
  }
}

/** Plain code-unit order, not locale order: the same list on every box. */
function byDeviceId(a: OutputHealth, b: OutputHealth): number {
  if (a.deviceId < b.deviceId) return -1;
  return a.deviceId > b.deviceId ? 1 : 0;
}

/** Health that is still a reading, by device id. */
export function healthList(now = Date.now()): OutputHealth[] {
  const cutoff = now - HEALTH_TTL_MS;
  return [...health.values()]
    .map((h) => h.latest)
    .filter((h) => h.receivedAt > cutoff)
    .sort(byDeviceId);
}

/** Drop what was reported for a device: it was released, or taken over. */
export function forgetHealth(deviceId: string): void {
  unansweredSwitch.delete(deviceId);
  lastChange.delete(deviceId);
  if (health.delete(deviceId)) announce();
}

/** Drop what has not been heard within the TTL. seenDevices() already hides it;
 *  this is what lets the Map itself stop growing. */
function pruneExpired(now: number): void {
  const cutoff = now - TTL_MS;
  for (const [id, d] of seen) if (d.lastSeen < cutoff) seen.delete(id);
}

/** Everything currently heard, freshest first. */
export function seenDevices(now = Date.now()): SeenDevice[] {
  const cutoff = now - TTL_MS;
  return [...seen.values()].filter((d) => d.lastSeen >= cutoff).sort((a, b) => b.lastSeen - a.lastSeen);
}

/** Record the secret a device presented over HTTP. Never comes from a probe —
 *  a broadcast secret is not a secret. */
export function rememberSecret(id: string, secret: string): void {
  // /enroll is an open GET, so the ids arriving here are whatever a LAN client
  // makes up: bounded like the seen list, oldest out. A real device whose secret
  // is pushed out still claims, and its next enrolment pins the secret then.
  // Deleted first so a re-enrolment counts as the newest; one already held
  // neither makes room nor takes it.
  const held = secrets.delete(id);
  if (!held && secrets.size >= MAX_SEEN) {
    secrets.delete(secrets.keys().next().value!);
    if (!secretsFullWarned) {
      secretsFullWarned = true;
      console.warn(`[kiosk-presence] ${scrub(MAX_SEEN)} device secrets are already held, so the oldest are being dropped`);
    }
  } else if (!held) secretsFullWarned = false;
  secrets.set(id, secret);
}

/** Forget the secret a device presented: its binding was released, and what it
 *  showed before then (perhaps a leaked token, shown by someone else) must not be
 *  what the next claim pins. */
export function forgetSecret(id: string): void {
  secrets.delete(id);
}

/** The secret a device presented, for pinning at claim. */
export function secretFor(id: string): string | undefined {
  return secrets.get(id);
}

/** A binding's device showed a secret that does not match its pin. True the first
 *  time only, until it matches again or the binding is released or claimed. */
export function firstSecretMismatch(id: string): boolean {
  if (mismatched.has(id)) return false;
  mismatched.add(id);
  return true;
}

/** The device matched its pin again, or its binding went: a mismatch after this is
 *  news again. */
export function forgetSecretMismatch(id: string): void {
  mismatched.delete(id);
}

/** Record the size a device reported over HTTP from its holding screen. Merged
 *  rather than replaced, so it does not wipe the physical mode the probe carried.
 *  A device that has not been heard from over UDP yet is not invented here — an
 *  unsolicited size for an unknown id would put a row on the page that no probe
 *  ever backed. */
export function rememberScreen(id: string, size: { w: number; h: number; dpr?: number }): void {
  const d = seen.get(id);
  if (!d) return;
  const next = mergeScreen(d.screen, size);
  if (sameScreen(d.screen, next)) return;
  seen.set(id, { ...d, screen: next });
  announce();
}

/** Forget a device immediately — it was just claimed, so it stops being a
 *  candidate the moment the binding exists rather than a minute and a half later.
 *  A later release is then announced again (noteReleased). */
export function forgetSeen(id: string): void {
  secrets.delete(id);
  toldReleased.delete(id);
  if (seen.delete(id)) announce();
}

/**
 * A device that still names this server, but is not set up here, is being told so.
 * That answer is what makes it forget this server, so another can set it up.
 */
export function noteReleased(id: string): void {
  if (toldReleased.has(id)) return;
  if (toldReleased.size >= MAX_SEEN) toldReleased.delete(toldReleased.values().next().value!);
  toldReleased.add(id);
  console.log(`[kiosk-responder] ${scrub(id)} still names this server but is not set up here; told it so`);
}

/**
 * What a subscriber is shown — and, being the same value, what "did anything
 * change" is decided on.
 *
 * The signature used to be a hand-written list of fields, and it had fallen
 * behind the payload: a device's ip, hostname and screen size all set the
 * change flag and were then swallowed here, so a size reported while somebody
 * had Screens open never reached the page. A dedupe key derived from anything
 * other than the payload drifts from it; this one cannot.
 *
 * `lastSeen` is excluded deliberately — it changes on every probe, and including
 * it would turn a two-second heartbeat into a two-second broadcast.
 */
function payload(now: number): { scanning: boolean; seen: SeenDevice[]; health: OutputHealth[] } {
  return { scanning: scanning(now), seen: seenDevices(now), health: healthList(now) };
}

/**
 * Force a `kiosk:devices` frame regardless of the dedupe.
 *
 * For changes this module cannot see — a claim, a release, a bound device's size
 * — which live in the persisted store. Screens refetches the whole listing on
 * this channel, so one channel serves both halves of the page rather than the
 * renderer having to subscribe to two.
 */
export function announceDevices(): void {
  lastSig = "";
  announce();
}

function announce(now = Date.now()): void {
  const next = payload(now);
  const sig = JSON.stringify({
    scanning: next.scanning,
    seen: next.seen.map(({ lastSeen: _l, firstSeen: _f, ...rest }) => rest),
    // What a person reads of it, not the raw figures: see displaySignature.
    health: next.health.map((h) => [h.deviceId, displaySignature(h)]),
  });
  if (sig === lastSig) return;
  lastSig = sig;
  broadcast("kiosk:devices", next);
}

function ensureSweep(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    // The sweep is what prunes expired scans — see scanning().
    const now = Date.now();
    for (const [holder, until] of scans) if (until <= now) scans.delete(holder);
    pruneExpired(now);
    // An output that stopped reporting is a failure worth a line: its picture may
    // have frozen, or the helper quit, and a stale reading must not stand in.
    for (const [id, h] of health) {
      if (h.latest.receivedAt > now - HEALTH_TTL_MS) continue;
      health.delete(id);
      console.log(`[output-helper] ${scrub(id)} stopped reporting health`);
    }
    announce(now);
    if (seen.size === 0 && scans.size === 0 && health.size === 0) {
      sweepTimer = clearedInterval(sweepTimer);
    }
  }, SWEEP_MS);
  // Never hold the process open for a sweep alone.
  sweepTimer.unref?.();
}

/** Tests only: drop all state so cases cannot leak into each other. */
export function resetKioskPresence(): void {
  secrets.clear();
  mismatched.clear();
  health.clear();
  unansweredSwitch.clear();
  lastChange.clear();
  seen.clear();
  toldReleased.clear();
  scans.clear();
  fullWarned = false;
  secretsFullWarned = false;
  lastSig = "";
  sweepTimer = clearedInterval(sweepTimer);
}
