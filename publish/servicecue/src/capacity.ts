// capacity.ts — who may hold a socket open.
//
// One network is held to a share of the slots, and a socket that has stopped pinging is
// the first to go when they run out. A pure function of the sockets held, so the root
// suite can put every case to it; the object (hub.ts) reads the sockets and acts on the
// answer.

import { PUBLISH_MAX_VIEWERS } from "../../../main/types/servicecue-publish.js";

/** An IPv4 address, each part 0 to 255 without a leading zero. */
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const HEXTET = /^[0-9a-f]{1,4}$/;

/** The eight 16-bit groups of an IPv6 address (a dotted IPv4 tail is two of them), or null for one that is not. */
function hextets(text: string): number[] | null {
  let s = text;
  const dotted = s.lastIndexOf(":") >= 0 ? s.slice(s.lastIndexOf(":") + 1) : "";
  let tail: number[] = [];
  if (dotted.includes(".")) {
    if (!IPV4.test(dotted)) return null;
    const [a, b, c, d] = dotted.split(".").map(Number) as [number, number, number, number];
    tail = [(a << 8) | b, (c << 8) | d];
    s = s.slice(0, s.length - dotted.length) + "0:0";
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const part = (h: string) => (h === "" ? [] : h.split(":"));
  const head = part(halves[0]!);
  const rest = halves.length === 2 ? part(halves[1]!) : [];
  if (![...head, ...rest].every((g) => HEXTET.test(g))) return null;
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...rest].map((g) => parseInt(g, 16));
  if (tail.length > 0) groups.splice(6, 2, ...tail);
  return groups;
}

/**
 * The network an address is held to its share by. IPv4 is the address; IPv6 is its /64,
 * since one subscriber is handed a whole /64 and can rotate through it at will; an
 * IPv4-mapped IPv6 address is the IPv4 one. A zone id is dropped. Null for no address or
 * one that does not parse, so every such socket shares one share rather than each
 * bringing its own.
 */
export function addressKey(address: string | null): string | null {
  if (address === null || address.length > 64) return null;
  const text = address.trim().toLowerCase().replace(/%.*$/, "");
  if (IPV4.test(text)) return text;
  const groups = hextets(text);
  if (!groups) return null;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6]! >> 8, groups[6]! & 255, groups[7]! >> 8, groups[7]! & 255].join(".");
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}

export interface Limits {
  /** Sockets held at once, all addresses together. */
  max: number;
  /**
   * The most one network (see addressKey) may hold. A church's network puts every phone
   * and tablet in the building behind one address, so this is generous: a volunteer team
   * on one Wi-Fi is well under it, and one script is not.
   */
  perAddress: number;
  /**
   * How long a socket may go unheard before it is idle. The page pings every 30
   * seconds, so a socket silent for three pings is one whose page has gone.
   */
  idleAfterMs: number;
}

export const DEFAULT_LIMITS: Limits = { max: PUBLISH_MAX_VIEWERS, perAddress: 25, idleAfterMs: 90_000 };

/** The names a deploy may set, as `vars` in wrangler.jsonc, to change one of the limits. */
export interface LimitVars {
  MAX_VIEWERS?: unknown;
  MAX_VIEWERS_PER_ADDRESS?: unknown;
  VIEWER_IDLE_MS?: unknown;
}

/** A variable is a whole number of at least 1, as text or a number; anything else is not set. */
function count(value: unknown, fallback: number): number {
  const n = typeof value === "string" && /^\d{1,9}$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isInteger(n) && n >= 1 ? n : fallback;
}

/** The limits a deploy runs with: the defaults, except where it sets a variable. */
export function limitsFrom(vars: LimitVars): Limits {
  return {
    max: count(vars.MAX_VIEWERS, DEFAULT_LIMITS.max),
    perAddress: count(vars.MAX_VIEWERS_PER_ADDRESS, DEFAULT_LIMITS.perAddress),
    idleAfterMs: count(vars.VIEWER_IDLE_MS, DEFAULT_LIMITS.idleAfterMs),
  };
}

/** A socket the object holds: the address it came from (CF-Connecting-IP as sent), and when it was last heard (a ping, or its arrival). */
export interface Held {
  address: string | null;
  lastHeardAt: number;
}

export type Admission =
  /** Let it in, after closing the sockets at these positions of `held`: idle ones, only ever to make room. */
  | { admit: true; evict: number[] }
  | { admit: false; why: "address" | "full" };

/**
 * May another socket from `address` be held, given these? Addresses are compared by their
 * network (addressKey). Idle sockets are only closed
 * to make room, never otherwise: first the network's own if it is at its share, then
 * anyone's if the page is full. If that is not enough, the answer is no, and nothing is
 * closed on behalf of a socket that was not let in.
 */
export function admit(held: readonly Held[], address: string | null, now: number, limits: Limits = DEFAULT_LIMITS): Admission {
  const idle = (h: Held) => now - h.lastHeardAt > limits.idleAfterMs;
  const positions = held.map((_, i) => i);
  const evict = new Set<number>();
  const remaining = (of: readonly number[]) => of.filter((i) => !evict.has(i)).length;

  const network = addressKey(address);
  const mine = positions.filter((i) => addressKey(held[i]!.address) === network);
  if (remaining(mine) >= limits.perAddress) {
    for (const i of mine) if (idle(held[i]!)) evict.add(i);
    if (remaining(mine) >= limits.perAddress) return { admit: false, why: "address" };
  }
  if (remaining(positions) >= limits.max) {
    for (const i of positions) if (idle(held[i]!)) evict.add(i);
    if (remaining(positions) >= limits.max) return { admit: false, why: "full" };
  }
  return { admit: true, evict: [...evict] };
}
