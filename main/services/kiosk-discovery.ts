// The discovery exchange, as pure functions: whether to answer a probe and
// whether to show it. No socket.
//
// The wire is JSON in a UDP datagram on a BROADCAST port, so every field is
// untrusted. Decoding is total (null, never a throw) and bounds every string and
// array before it reaches a Map.

import { DEVICE_OUTPUT_KINDS, type DeviceOutput, type DiscoveryProbe, type DiscoveryReply } from "../types/kiosk.js";
import { isRecord } from "../types/is-record.js";
import { sameJson } from "./canonical-json.js";
import { UNSAFE_TEXT } from "../types/is-record.js";

/** Marks our datagrams so we ignore whatever else is on the port. */
const MAGIC = "stageUtility";
const PROBE = "discover";
const REPLY = "server";
const VERSION = 1;

/** Bounds on untrusted input: truncating beats letting a broadcast decide our memory. */
export const MAX_STR = 128;
export const MAX_MACS = 8;
/** A DeckLink port reports a few dozen modes at most, and the datagram cap below
 *  would refuse a probe long before this many fit. Bounded anyway: the Map this
 *  lands in lives for as long as the device is heard. */
export const MAX_MODES = 24;
export const MAX_MODE_LEN = 32;
/** A datagram larger than this is not ours. Keeps a flood cheap to reject. */
export const MAX_DATAGRAM = 2048;
/** The longest address a reply carries; the helper refuses a longer one rather than cut it. */
export const MAX_URL = 512;

const str = (v: unknown, max = MAX_STR): string | undefined =>
  typeof v === "string" && v.length > 0 ? v.slice(0, max) : undefined;

const oneLine = (v: string | undefined): string | undefined => (v === undefined || UNSAFE_TEXT.test(v) ? undefined : v);

/** A list off the wire: each entry a bounded string, blanks dropped, at most
 *  `maxItems` kept. Anything that is not an array is an empty list. */
const strList = (v: unknown, maxItems: number, maxLen = MAX_STR): string[] =>
  Array.isArray(v) ? v.map((m) => str(m, maxLen)).filter((m): m is string => !!m).slice(0, maxItems) : [];

export function encodeProbe(p: DiscoveryProbe): string {
  return JSON.stringify({
    [MAGIC]: PROBE,
    v: VERSION,
    id: p.id,
    macs: p.macs,
    hostname: p.hostname,
    os: p.os,
    boundTo: p.boundTo,
    unreachable: p.unreachable || undefined,
    mode: p.mode,
    output: p.output,
    check: p.check || undefined,
  });
}

/** The `output` a Mac output helper puts on its probes, or undefined. Dropped, not repaired, when not whole (unknown kind, missing name or port); the probe then reads as a plain device. */
function decodeOutput(v: unknown): DeviceOutput | undefined {
  if (!isRecord(v)) return undefined;
  const o = v;
  const kind = DEVICE_OUTPUT_KINDS.find((k) => k === o.kind);
  const name = str(o.name);
  const port = str(o.port);
  if (!kind || !name || !port) return undefined;
  const modes = strList(o.modes, MAX_MODES, MAX_MODE_LEN);
  return modes.length > 0 ? { kind, name, port, modes } : { kind, name, port };
}

/** Do two reports describe the same output? */
export function sameOutput(a: DeviceOutput | undefined, b: DeviceOutput | undefined): boolean {
  return sameJson(a, b);
}

/** Parse a probe, or null when the datagram is not one. Never throws. */
export function decodeProbe(buf: Buffer | string): DiscoveryProbe | null {
  if (buf.length > MAX_DATAGRAM) return null;
  let o: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(buf.toString());
    if (!isRecord(parsed)) return null;
    o = parsed;
  } catch {
    // Anything at all can land on a broadcast port. Not ours, not an error.
    return null;
  }
  if (o[MAGIC] !== PROBE || o.v !== VERSION) return null;
  const id = str(o.id);
  if (!id) return null;
  const output = decodeOutput(o.output);
  return {
    id,
    macs: strList(o.macs, MAX_MACS),
    // Shown on the Screens page, and the label and name a claim defaults to, so one line.
    hostname: oneLine(str(o.hostname)),
    os: str(o.os),
    boundTo: str(o.boundTo),
    unreachable: o.unreachable === true,
    // "1920x1080" — bounded like everything else off the wire.
    mode: str(o.mode, MAX_MODE_LEN),
    ...(output && { output }),
    // Only a literal true, and absent otherwise, so a plain probe decodes exactly
    // as it did before the field existed.
    ...(o.check === true && { check: true }),
  };
}

export function encodeReply(r: DiscoveryReply): string {
  return JSON.stringify({ [MAGIC]: REPLY, v: VERSION, serverId: r.serverId, name: r.name, url: r.url, claimed: r.claimed });
}

/** Parse a reply, or null. The server's own responder uses it to hear another server's answer to its duplicate-id check. Never throws. */
export function decodeReply(buf: Buffer | string): DiscoveryReply | null {
  if (buf.length > MAX_DATAGRAM) return null;
  let o: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(buf.toString());
    if (!isRecord(parsed)) return null;
    o = parsed;
  } catch {
    return null;
  }
  if (o[MAGIC] !== REPLY || o.v !== VERSION) return null;
  const serverId = str(o.serverId);
  const url = str(o.url, MAX_URL);
  if (!serverId || !url) return null;
  return {
    serverId,
    name: str(o.name) ?? serverId,
    url,
    // Kept only when it is a real boolean; absent from a server older than the field.
    ...(typeof o.claimed === "boolean" && { claimed: o.claimed }),
  };
}

/**
 * Is this probe this machine talking to itself? Our own announcement bouncing
 * back is dropped. A probe carrying an `output` is the exception: the Mac helper's
 * displays and SDI ports are screens on the wall whichever machine the server is on.
 */
export function isFromThisMachine(probe: DiscoveryProbe, ownMacs: ReadonlySet<string>): boolean {
  if (probe.output) return false;
  return probe.macs.some((m) => ownMacs.has(m.toLowerCase()));
}

/**
 * What this server does about a probe it just heard.
 *
 * `answer` — reply with our address, so the device can load its display.
 * `list`   — what, if anything, Devices should show for it.
 */
export interface ProbeDecision {
  answer: boolean;
  list: "unclaimed" | "mine" | "elsewhere" | "none";
}

/**
 * The whole policy. Four rules, the first two easy to get wrong:
 *
 *  1. **A device bound to somebody else is ignored**, so a claim on one server
 *     hides it from the others with no server-to-server talk. Exception: one that
 *     cannot reach its server is shown, never answered, so it can be recovered.
 *  2. **A device bound HERE is always answered, never listed.** Answering is how a
 *     display re-finds its server after an IP change. Not listing covers the probe
 *     already on the wire when it was claimed, which lacks the binding yet.
 *  3. **A device that names us but is not bound here is unclaimed, and answered**
 *     (released, or claimed on a wiped install): the answer makes it forget us,
 *     which lets another server set it up.
 *  4. **Anything else is LISTED always, answered only while SCANNING.** Listing
 *     commits nobody; answering is the commitment, since a device loads its
 *     holding screen from the first server that answers. Scanning means a Screens
 *     page is open, so someone is setting screens up.
 */
export function decideProbe(
  probe: DiscoveryProbe,
  serverId: string,
  opts: { scanning: boolean; bound: boolean },
): ProbeDecision {
  if (probe.boundTo && probe.boundTo !== serverId) {
    return probe.unreachable ? { answer: false, list: "elsewhere" } : { answer: false, list: "none" };
  }
  if (opts.bound) return { answer: true, list: "mine" };
  if (probe.boundTo === serverId) return { answer: true, list: "unclaimed" };
  return { answer: opts.scanning, list: "unclaimed" };
}

/** One interface as os.networkInterfaces() reports it, as far as this reads. */
export interface InterfaceAddress {
  address: string;
  netmask: string;
  family: string | number;
  internal: boolean;
}

const ipv4ToInt = (a: string): number | null => {
  const parts = a.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
};
const intToIpv4 = (n: number): string => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");

/**
 * Where the duplicate-id check is broadcast: each IPv4 interface's directed
 * broadcast address, sorted, or the limited broadcast when there is none.
 * macOS refuses the limited broadcast with EHOSTUNREACH on a typical setup.
 * Loopback, host routes (/32) and non-IPv4 are skipped.
 */
export function broadcastAddresses(interfaces: Record<string, readonly InterfaceAddress[] | undefined>): string[] {
  const out = new Set<string>();
  for (const list of Object.values(interfaces)) {
    for (const n of list ?? []) {
      if (n.internal || (n.family !== "IPv4" && n.family !== 4)) continue;
      const address = ipv4ToInt(n.address);
      const mask = ipv4ToInt(n.netmask);
      if (address === null || mask === null || mask === 0xffffffff) continue;
      out.add(intToIpv4((address | ~mask) >>> 0));
    }
  }
  return out.size > 0 ? [...out].sort() : ["255.255.255.255"];
}

/**
 * Is this a duplicate-id check (a probe with `check`) from another server looking
 * for THIS server's id? It is answered, never listed, and is itself the evidence.
 * Our own check heard back is told apart by its per-start id, not by MAC, which a
 * box may lack or share with a second server on the machine.
 */
export function isDuplicateCheck(probe: DiscoveryProbe, serverId: string, ownCheckId: string): boolean {
  return probe.id !== ownCheckId && probe.boundTo === serverId;
}

/**
 * The binding a listed device is shown with: only one to ANOTHER server.
 *
 * A released device still names this server until it hears the answer that says
 * otherwise, and an agent older than the reply's `claimed` field remembers
 * whichever server answered it, claimed or not. Shown as bound, either read "Set
 * up on another server, which it cannot reach" under a device that can reach this
 * one fine.
 */
export function listedBoundTo(probe: Pick<DiscoveryProbe, "boundTo">, serverId: string): string | undefined {
  return probe.boundTo === serverId ? undefined : probe.boundTo;
}
