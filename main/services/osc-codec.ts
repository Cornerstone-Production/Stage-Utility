// osc-codec.ts — Open Sound Control 1.0 wire format (encode + decode).
//
// OSC is a compact binary format: an address pattern, a type-tag string, then
// the arguments, each section padded to a 4-byte boundary. We encode the common
// argument types (int32 `i`, float32 `f`, string `s`, booleans `T`/`F`) and
// decode those plus a few more we might receive back from gear (float64 `d`,
// int64 `h`, null `N`, impulse `I`, blob `b`). Bundles (`#bundle`) are unpacked
// recursively. Pure functions — no sockets — so they're trivially unit-testable.

import type { OscArg } from "../types/osc.js";
import { isRecord } from "../types/is-record.js";
import { scrub } from "./scrub.js";

/** A decoded OSC message: address + primitive argument values. */
export interface OscMessage {
  address: string;
  args: (number | string | boolean | null)[];
}

function padLen(len: number): number {
  return (4 - (len % 4)) % 4;
}

/** Encode an OSC-string: UTF-8 bytes + at least one NUL, padded to 4 bytes. */
function encodeString(s: string): Buffer {
  const raw = Buffer.from(s, "utf8");
  const total = raw.length + 1 + padLen(raw.length + 1);
  const out = Buffer.alloc(total); // alloc zero-fills → NUL terminator + padding
  raw.copy(out, 0);
  return out;
}

const INT32_MIN = -(2 ** 31);
const INT32_MAX = 2 ** 31 - 1;
const FLOAT32_MAX = 3.4028234663852886e38;

/**
 * The number an `i` or `f` argument carries, or a throw saying why not.
 *
 * `| 0` wrapped 2147483648 to -2147483648 and `|| 0` turned NaN into 0, so a
 * device was sent a value nobody configured. A missing value (undefined, null,
 * blank text) is refused for the same reason `Number("")` is 0. A fractional `i`
 * is refused too: truncating it sends a different number than the one asked for.
 */
function numberArg(arg: OscArg, index: number, { integer }: { integer: boolean }): number {
  const given: unknown = arg.value;
  const blank = given === undefined || given === null || (typeof given === "string" && given.trim() === "");
  const n = blank || typeof given === "boolean" ? NaN : Number(given);
  const where = `OSC argument ${index + 1} (${arg.type})`;
  if (!Number.isFinite(n)) throw new Error(`${where} needs a number, not ${blank ? "nothing" : `"${scrub(given, 40)}"`}`);
  if (integer) {
    if (!Number.isInteger(n)) throw new Error(`${where} must be a whole number, not ${n}`);
    if (n < INT32_MIN || n > INT32_MAX) throw new Error(`${where} must be from ${INT32_MIN} to ${INT32_MAX}, not ${n}`);
  } else if (Math.abs(n) > FLOAT32_MAX) {
    throw new Error(`${where} is too large for a 32-bit float: ${n}`);
  }
  return n;
}

/** The most arguments one message is built with, and the longest address: far past
 *  what a console takes, so a request cannot make a datagram of its own size. */
export const MAX_OSC_ARGS = 32;
export const MAX_OSC_ADDRESS = 256;
/** The largest UDP payload over IPv4. */
const MAX_DATAGRAM = 65_507;

/** Throws when an address is past what encodeMessage builds. The one copy of the rule:
 *  oscManager.checkSend calls it too, so a simulated send is refused where the live one is. */
export function checkAddressLength(address: string): void {
  if (address.length > MAX_OSC_ADDRESS) throw new Error(`OSC address is at most ${MAX_OSC_ADDRESS} characters`);
}

/** Encode one OSC message to a Buffer ready to send over UDP. Throws on an argument that cannot be sent as given. */
export function encodeMessage(address: string, args: OscArg[] = []): Buffer {
  checkAddressLength(address);
  if (args.length > MAX_OSC_ARGS) throw new Error(`an OSC message takes at most ${MAX_OSC_ARGS} arguments (this has ${args.length})`);
  let tags = ",";
  const argBufs: Buffer[] = [];
  for (const [index, arg] of args.entries()) {
    // Off the wire: not an OSC argument at all, or a type the codec has no encoding for, which
    // would otherwise be left out and the message sent without it, answered as sent.
    if (!isRecord(arg)) throw new Error(`OSC argument ${index + 1} must be an object { type, value? }`);
    switch (arg.type) {
      case "i": {
        tags += "i";
        const b = Buffer.alloc(4);
        b.writeInt32BE(numberArg(arg, index, { integer: true }), 0);
        argBufs.push(b);
        break;
      }
      case "f": {
        tags += "f";
        const b = Buffer.alloc(4);
        b.writeFloatBE(numberArg(arg, index, { integer: false }), 0);
        argBufs.push(b);
        break;
      }
      case "s": {
        tags += "s";
        argBufs.push(encodeString(String(arg.value ?? "")));
        break;
      }
      case "T":
        tags += "T";
        break;
      case "F":
        tags += "F";
        break;
      default:
        throw new Error(`OSC argument ${index + 1} has type ${scrub(arg.type, 20)}; it must be i, f, s, T or F`);
    }
  }
  const out = Buffer.concat([encodeString(address), encodeString(tags), ...argBufs]);
  if (out.length > MAX_DATAGRAM) throw new Error(`the OSC message is ${out.length} bytes, past the ${MAX_DATAGRAM} one datagram holds`);
  return out;
}

/** Read an OSC-string starting at `off`; returns the value + next offset. */
function readString(buf: Buffer, off: number): { value: string; next: number } {
  let end = off;
  while (end < buf.length && buf[end] !== 0) end++;
  const value = buf.toString("utf8", off, end);
  // Advance past the NUL and the 4-byte alignment padding.
  const consumed = end - off + 1;
  return { value, next: off + consumed + padLen(consumed) };
}

const BUNDLE_PREFIX = Buffer.from("#bundle\0", "ascii");

/**
 * Decode an OSC packet (a single message OR a #bundle) into a flat list of
 * messages. Malformed input yields an empty list rather than throwing; the
 * caller that knows who sent it passes `onError` to hear why.
 */
export function decodePacket(buf: Buffer, onError?: (err: unknown) => void): OscMessage[] {
  try {
    if (buf.length >= 8 && buf.subarray(0, 8).equals(BUNDLE_PREFIX)) {
      const out: OscMessage[] = [];
      let p = 16; // skip "#bundle\0" (8) + timetag (8)
      while (p + 4 <= buf.length) {
        const size = buf.readInt32BE(p);
        p += 4;
        if (size <= 0 || p + size > buf.length) break;
        out.push(...decodePacket(buf.subarray(p, p + size), onError));
        p += size;
      }
      return out;
    }
    return [decodeMessage(buf)].filter((m): m is OscMessage => m !== null);
  } catch (err) {
    onError?.(err);
    return [];
  }
}

function decodeMessage(buf: Buffer): OscMessage | null {
  const addr = readString(buf, 0);
  if (!addr.value.startsWith("/")) return null;
  const tagsRead = readString(buf, addr.next);
  if (!tagsRead.value.startsWith(",")) return { address: addr.value, args: [] };
  const tags = tagsRead.value.slice(1);
  let p = tagsRead.next;
  const args: (number | string | boolean | null)[] = [];
  for (const tag of tags) {
    switch (tag) {
      case "i":
        args.push(buf.readInt32BE(p));
        p += 4;
        break;
      case "f":
        args.push(buf.readFloatBE(p));
        p += 4;
        break;
      case "d":
        args.push(buf.readDoubleBE(p));
        p += 8;
        break;
      case "h":
        args.push(Number(buf.readBigInt64BE(p)));
        p += 8;
        break;
      case "s":
      case "S": {
        const r = readString(buf, p);
        args.push(r.value);
        p = r.next;
        break;
      }
      case "b": {
        const size = buf.readInt32BE(p);
        p += 4 + size + padLen(size);
        args.push(null); // blob contents not surfaced
        break;
      }
      case "T":
        args.push(true);
        break;
      case "F":
        args.push(false);
        break;
      case "N":
        args.push(null);
        break;
      case "I":
        args.push(true); // impulse/bang → treat as truthy
        break;
      default:
        // Unknown tag — stop parsing args to avoid misalignment.
        return { address: addr.value, args };
    }
  }
  return { address: addr.value, args };
}
