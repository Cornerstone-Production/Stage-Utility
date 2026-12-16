// Which physical machine shows which display.
//
// STORED, declared "config": a binding is the operator's work and must survive a
// restore. Unclaimed devices live in memory only (kiosk-presence.ts). The
// mutations are pure functions over the array, testable without a filesystem.

import { sameOutput } from "./kiosk-discovery.js";
import { announceDevices } from "./kiosk-presence.js";
import { mergeScreen, sameScreen, screenFrom } from "./kiosk-screen-size.js";
import type { BoundDevice, DeviceOutput, ScreenSize } from "../types/kiosk.js";
import { DataStore } from "./data-store.js";
import { isSafeKey } from "./safe-key.js";
import { secretsMatch } from "./secret-compare.js";
import { asArray, asObject, checked, refuse } from "./restore-check.js";
import { toError } from "./errors.js";
import { isOneLine } from "../types/is-record.js";

/** The longest device id /enroll and a claim take, as the probe datagram bounds it. */
export const MAX_DEVICE_ID = 128;
/** The longest label a claim takes: as long as the hostname it defaults to. */
export const MAX_LABEL = 128;

/**
 * A restored binding, held to what the claim route takes. The token is the
 * server's to issue (pinSecret), so a restore lands it empty (unpinned).
 */
const restoreCheck = checked((raw) => {
  // A claim keeps device ids unique and one device per screen; the first of a repeat is kept.
  const firstWithId = new Map<string, number>();
  const firstOnScreen = new Map<string, number>();
  return asArray(raw, "the bound devices").flatMap((entry, i) => {
    const d = asObject(entry, `bound device ${i + 1}`);
    if (typeof d.id !== "string" || d.id === "") refuse(`bound device ${i + 1} has no device id`);
    // A binding no claim could have made is dropped, not the whole restore.
    if (d.id.length > MAX_DEVICE_ID) {
      console.warn(`[config-snapshot] restore: bound device ${i + 1}'s device id is longer than ${MAX_DEVICE_ID} characters, so that binding was not restored; set the device up again from Screens`);
      return [];
    }
    if (!isSafeKey(d.id)) refuse(`bound device ${i + 1}'s device id is not allowed`);
    // The claim route refuses a claim that names no screen.
    if (typeof d.outputId !== "string" || d.outputId === "") refuse(`bound device ${i + 1} names no screen`);
    const idOwner = firstWithId.get(d.id);
    const screenOwner = firstOnScreen.get(d.outputId);
    if (idOwner !== undefined || screenOwner !== undefined) {
      const clash = screenOwner !== undefined
        ? `shows a screen bound device ${screenOwner} already shows`
        : `has the same device id as bound device ${idOwner}`;
      console.warn(`[config-snapshot] restore: bound device ${i + 1} ${clash}, so that binding was not restored; set the device up again from Screens`);
      return [];
    }
    firstWithId.set(d.id, i + 1);
    firstOnScreen.set(d.outputId, i + 1);
    const { label, enabled, ...rest } = d;
    if (label !== undefined && !isOneLine(label, MAX_LABEL)) {
      console.warn(`[config-snapshot] restore: bound device ${i + 1}'s label is not one line of at most ${MAX_LABEL} characters, so it restores without one`);
    }
    return [{
      ...rest,
      // Only false is ever stored; anything else restores as the default, on.
      ...(enabled === false ? { enabled: false as const } : {}),
      // A label the claim route would refuse is dropped, not the whole restore.
      ...(isOneLine(label, MAX_LABEL) ? { label } : {}),
      // matchByMac and touch() read this on every probe; unknown hints are an empty list.
      macs: Array.isArray(d.macs) ? d.macs.filter((m) => typeof m === "string") : [],
      token: "",
    }];
  });
});

export const kioskDevicesStore = new DataStore<BoundDevice[]>("kiosk-devices.json", [], "config", { restoreCheck });

export const findById = (devices: readonly BoundDevice[], id: string): BoundDevice | undefined =>
  devices.find((d) => d.id === id);

export const findByOutput = (devices: readonly BoundDevice[], outputId: string): BoundDevice | undefined =>
  devices.find((d) => d.outputId === outputId);

/**
 * Is this enrolment allowed to be served the display it claims? A device id is
 * self-asserted, so a wrong or missing secret is a different device: it gets the
 * holding screen, not a claimed screen's content. THE SECRET IS THE DEVICE'S: the
 * installer generates it and we pin what the device showed at claim time, since
 * the agent has no channel back from a claim made in someone else's browser.
 */
export function authorise(
  devices: readonly BoundDevice[],
  id: string,
  secret: string | undefined,
): BoundDevice | null {
  const device = findById(devices, id);
  if (!device || !secret) return null;
  // Unpinned: claimed before it ever enrolled, so trust and pin the first secret presented.
  if (device.token === "") return device;
  return secretsMatch(secret, device.token) ? device : null;
}

/** Pin the secret a device presented, if it has none yet. Returns the SAME array when nothing to pin. */
export function pinSecret(devices: readonly BoundDevice[], id: string, secret: string): BoundDevice[] {
  const i = devices.findIndex((d) => d.id === id && d.token === "");
  if (i === -1) return devices as BoundDevice[];
  const next = [...devices];
  next[i] = { ...next[i], token: secret };
  return next;
}

export interface ClaimDetails {
  /** The secret the device presented when it last enrolled. Absent: left unpinned, takes the first it shows. */
  secret?: string;
  macs?: string[];
  hostname?: string;
  os?: string;
  ip?: string;
  /** The size the device reported while unclaimed, so the card is not blank until its next heartbeat. */
  screen?: ScreenSize;
  /** Which output of a helper Mac this is, so a bound screen can say. */
  output?: DeviceOutput;
  label?: string;
  now?: number;
}

/** A probe that reports no MACs (an agent that cannot read them) sends an
 *  empty list, which says nothing about the hardware: keep what is stored. */
const macsOr = (reported: string[] | undefined, stored: string[] | undefined): string[] =>
  reported?.length ? reported : (stored ?? []);

/**
 * Bind a device to an EXISTING output, so a replacement Pi inherits the slot, its
 * view, slug and QR codes. An output holds one device: claiming a held output
 * MOVES the binding, and the displaced device becomes unclaimed.
 */
export function claim(
  devices: readonly BoundDevice[],
  id: string,
  outputId: string,
  details: ClaimDetails = {},
): { devices: BoundDevice[]; token: string; displaced: BoundDevice | null } {
  const displaced = devices.find((d) => d.outputId === outputId && d.id !== id) ?? null;
  const existing = findById(devices, id);
  // A re-claim keeps the pinned token so the serving agent is not locked out.
  const token = existing?.token || details.secret || "";
  const device: BoundDevice = {
    ...existing,
    id,
    token,
    outputId,
    label: details.label ?? existing?.label ?? details.hostname,
    macs: macsOr(details.macs, existing?.macs),
    hostname: details.hostname ?? existing?.hostname,
    os: details.os ?? existing?.os,
    ip: details.ip ?? existing?.ip,
    screen: details.screen ?? existing?.screen,
    output: details.output ?? existing?.output,
    lastSeen: details.now ?? existing?.lastSeen,
  };
  const kept = devices.filter((d) => d.id !== id && d.id !== displaced?.id);
  return { devices: [...kept, device], token, displaced };
}

/** Switch a device's output on or off; only a Mac helper's output can be. Returns the SAME array when unchanged or none is bound. */
export function setEnabled(devices: readonly BoundDevice[], id: string, enabled: boolean): BoundDevice[] {
  const i = devices.findIndex((d) => d.id === id);
  if (i === -1 || !devices[i].output || (devices[i].enabled !== false) === enabled) return devices as BoundDevice[];
  const next = [...devices];
  const { enabled: _was, ...rest } = next[i];
  next[i] = enabled ? rest : { ...rest, enabled: false };
  return next;
}

/** Unbind a device; the output keeps its view and slug. Returns the SAME array when none is bound. */
export function release(devices: readonly BoundDevice[], id: string): BoundDevice[] {
  return devices.some((d) => d.id === id) ? devices.filter((d) => d.id !== id) : (devices as BoundDevice[]);
}

/** Record the size a bound device reports. Keyed by OUTPUT: the display heartbeat knows its display, not its machine. Returns the SAME array when unchanged. */
export function recordScreen(
  devices: readonly BoundDevice[],
  outputId: string,
  screen: { w: number; h: number; dpr?: number },
): BoundDevice[] {
  const i = devices.findIndex((d) => d.outputId === outputId);
  if (i === -1) return devices as BoundDevice[];
  const merged = mergeScreen(devices[i].screen, screen);
  if (sameScreen(devices[i].screen, merged)) return devices as BoundDevice[];
  const next = [...devices];
  next[i] = { ...next[i], screen: merged };
  return next;
}

/** Record what a probe told us about known hardware. Returns the SAME array when nothing changed (a probe every two seconds is not a write). */
export function touch(
  devices: readonly BoundDevice[],
  id: string,
  seen: { macs?: string[]; hostname?: string; os?: string; ip?: string; mode?: string; output?: DeviceOutput; now: number },
): BoundDevice[] {
  const i = devices.findIndex((d) => d.id === id);
  if (i === -1) return devices as BoundDevice[];
  const d = devices[i];
  const macs = macsOr(seen.macs, d.macs);
  const changed =
    (seen.mode !== undefined && seen.mode !== d.screen?.mode) ||
    d.hostname !== (seen.hostname ?? d.hostname) ||
    d.os !== (seen.os ?? d.os) ||
    d.ip !== (seen.ip ?? d.ip) ||
    // A probe without `output` leaves the stored one alone.
    (seen.output !== undefined && !sameOutput(seen.output, d.output)) ||
    macs.length !== d.macs.length ||
    macs.some((m, k) => m !== d.macs[k]);
  // lastSeen alone is not a reason to write: it changes constantly.
  if (!changed) return devices as BoundDevice[];
  const next = [...devices];
  next[i] = {
    ...d, macs,
    hostname: seen.hostname ?? d.hostname,
    os: seen.os ?? d.os,
    ip: seen.ip ?? d.ip,
    output: seen.output ?? d.output,
    screen: mergeScreen(d.screen, seen.mode === undefined ? undefined : { mode: seen.mode }),
    lastSeen: seen.now,
  };
  return next;
}

/** A bound device without its token. The token is all that separates a claimed display from the LAN and reads are open, so a listing must never return it. */
export type PublicDevice = Omit<BoundDevice, "token">;

export function withoutTokens(devices: readonly BoundDevice[]): PublicDevice[] {
  return devices.map(({ token: _secret, ...rest }) => rest);
}

/** Pauses held by restores landing: while any is, no write reaches the bindings. */
let bindingWritesPaused = 0;

/** A write to the bindings refused because a config restore is landing. */
export class BindingsRestoring extends Error {
  readonly status = 503;
  constructor() {
    super("A config restore is landing; screen bindings are not changed until it has. Try again in a moment.");
    this.name = "BindingsRestoring";
  }
}

/** Whether a restore holds the bindings; a refresh-only write skips rather than fails. */
export function bindingWritesHeld(): boolean {
  return bindingWritesPaused > 0;
}

/**
 * Hold every write to the bindings while a config restore lands, once any write in
 * flight has finished. Returns the release. A restore writes the file itself while
 * this store's cache keeps the old bindings, so a probe or heartbeat would write
 * them straight back over the restored file.
 */
export async function pauseBindingWrites(): Promise<() => void> {
  bindingWritesPaused++;
  // Queued behind any write in flight and writes nothing itself, so when it
  // resolves nothing is mid-write. A failed wait takes its hold back.
  try {
    await kioskDevicesStore.update((current) => current);
  } catch (err) {
    bindingWritesPaused--;
    throw err;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    bindingWritesPaused--;
  };
}

/**
 * Write to the bound-device store and tell anybody watching. Every mutator
 * returns the SAME array when nothing changed, which both skips the disk write
 * and is the change signal the broadcast rides on.
 */
export async function updateDevices(
  mutate: (current: readonly BoundDevice[]) => BoundDevice[],
): Promise<boolean> {
  if (bindingWritesPaused > 0) throw new BindingsRestoring();
  let changed = false;
  await kioskDevicesStore.update((current) => {
    const next = mutate(current);
    changed = next !== current;
    return next;
  });
  if (changed) announceDevices();
  return changed;
}

/**
 * Record what a bound display says its screen is, from its heartbeat. Owns the
 * parse (the body is off the LAN) via `screenFrom`. Returns the failure rather
 * than swallowing it; the route decides whether to discard it.
 */
export async function recordDisplayScreen(
  outputId: string,
  deviceId: unknown,
  reported: unknown,
): Promise<Error | null> {
  // Only the bound device may say how big its screen is: a phone opening a display URL would record 390 x 844 and the two would fight.
  if (typeof deviceId !== "string" || !deviceId) return null;
  // The next heartbeat says it again; nothing is lost by not writing it over a restore.
  if (bindingWritesHeld()) return null;
  const r = reported as { w?: unknown; h?: unknown; dpr?: unknown } | undefined;
  const screen = r ? screenFrom(r.w, r.h, r.dpr) : null;
  if (!screen) return null;
  try {
    // recordScreen returns the SAME array when unchanged, so a heartbeat is not a write.
    await updateDevices((cur) =>
      cur.some((d) => d.id === deviceId && d.outputId === outputId)
        ? recordScreen(cur, outputId, screen)
        : (cur as BoundDevice[]),
    );
    return null;
  } catch (err) {
    return toError(err);
  }
}

/**
 * Devices that look like the same hardware coming back (the OS-reinstall case: new
 * id, same box). Never binds: MACs randomise per network and VMs clone them, so
 * this suggests and the id does the binding.
 */
export function matchByMac(devices: readonly BoundDevice[], macs: readonly string[]): BoundDevice[] {
  if (macs.length === 0) return [];
  const want = new Set(macs.map((m) => m.toLowerCase()));
  return devices.filter((d) => d.macs.some((m) => want.has(m.toLowerCase())));
}
