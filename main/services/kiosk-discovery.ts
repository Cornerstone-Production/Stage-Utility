// The discovery exchange, as pure functions.
//
// A device broadcasts a probe; a server decides whether to answer it and whether
// to show it. Everything that decides those two things lives here, with no
// socket in sight, because it is the part worth testing and the part that would
// otherwise be buried in a datagram handler.
//
// The wire format is JSON in a UDP datagram. It arrives on a BROADCAST port, so
// every field is untrusted: anything on the LAN can send anything. Decoding is
// therefore total — it returns null rather than throwing, and it bounds every
// string and array before they reach a Map that lives in memory.

import { DEVICE_OUTPUT_KINDS, type DeviceOutput, type DiscoveryProbe, type DiscoveryReply } from "../types/kiosk.js";
import { isRecord } from "../types/is-record.js";
import { sameJson } from "./canonical-json.js";
import { UNSAFE_TEXT } from "../types/is-record.js";

/** Marks our datagrams so we ignore whatever else is on the port. */
const MAGIC = "stageUtility";
const PROBE = "discover";
const REPLY = "server";
const VERSION = 1;

/** Bounds on untrusted input. A device that sends more than this is malformed,
 *  and truncating beats letting a broadcast decide how much memory we keep. */
export const MAX_STR = 128;
export const MAX_MACS = 8;
/** A DeckLink port reports a few dozen modes at most, and the datagram cap above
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

/**
 * The `output` a Mac output helper puts on each of its probes, or undefined.
 *
 * Dropped, not repaired, when it is not a whole one: a kind this server does not
 * know (a newer helper announcing something older code cannot name) or a missing
 * name or port. The probe itself still stands — it then reads as the plain device
 * it has always been, which is what "a probe without `output` behaves exactly as
 * today" promises.
 */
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

/** Parse a reply, or null. Used by the device agent. Never throws. */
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
 * Is this probe this machine talking to itself?
 *
 * Our own announcement bouncing back, or an agent on this machine run against
 * itself, is not a screen on the wall, so it is dropped. A probe carrying an
 * `output` is the exception: the output helper on the server's own Mac is a
 * supported setup, and what it announces are that Mac's displays and SDI ports,
 * which are screens on the wall whichever machine the server is on.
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
 * The whole policy, in one place.
 *
 * Four rules, and the first two are the ones that are easy to get wrong:
 *
 *  1. **A device bound to somebody else is ignored.** This is what makes "claim it
 *     on one server and it disappears from the others" work without the servers
 *     ever talking: the device carries its own binding and every other server
 *     leaves it alone. The exception: one that cannot reach the server that owns
 *     it is shown, never answered, so it can be recovered from a decommissioned
 *     server without SSH. Showing it is not claiming it.
 *  2. **A device bound HERE is always answered, and never listed**, scanning or
 *     not, whatever its probe says about where it belongs. Answering is how a
 *     display re-finds its server after an IP change with nobody present. Not
 *     listing it covers the probe already on the wire when it was claimed, which
 *     does not carry the binding yet: listing that would offer a screen that is
 *     already set up, and announce it as newly seen.
 *  3. **A device that names us but is not bound here is unclaimed, and answered**:
 *     released, or claimed on an install since wiped. The answer says it is not
 *     claimed here, and that is what makes the device forget us, which is what
 *     lets another server set it up. Not answering would leave it naming us for
 *     ever, and every other server ignoring it (rule 1).
 *  4. **Anything else is LISTED always, and answered only while SCANNING.**
 *     Listing costs nothing and commits nobody: it is what lets Screens, its
 *     banner and the sidebar count show a new device the moment anyone looks,
 *     with no scan to open first. Answering is the commitment. A device loads its
 *     holding screen from the first server that answers it, so a server answering
 *     every new device all the time would race any other Stage Utility for it; it
 *     answers one while a Screens page is open, which is somebody standing in
 *     front of this server to set screens up. That answer is also what puts the
 *     holding screen (id, address, MAC) on the physical screen, which is how an
 *     operator tells four identical ones apart.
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
 * Where the duplicate-id check is broadcast: each IPv4 interface's own directed
 * broadcast address, sorted, or the limited broadcast when there is none.
 *
 * Not 255.255.255.255 alone. macOS refuses a send to the limited broadcast with
 * EHOSTUNREACH on a typical setup, which is why the Mac helper and the macOS
 * agent probe each interface's directed broadcast too; a check that never leaves
 * the box finds nobody. A directed broadcast also covers a server on wired plus
 * wifi. Loopback, a host route (a /32, such as a VPN tunnel: its "broadcast" is
 * its own address) and anything that is not IPv4 are skipped.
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
 * Is this duplicate-id check (a probe with `check`) another server checking for
 * THIS server's id? Then it is answered (that is what tells the other server),
 * never listed as a screen, and is itself the evidence: two servers carry one id.
 *
 * This server's own check, heard back off the broadcast, is not: it is told apart
 * by the per-start id it carries, not by MAC, because a box that reports no MAC,
 * or a second server on the same machine, shares or lacks them. A check for any
 * other id is nothing to answer and nothing to list.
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
