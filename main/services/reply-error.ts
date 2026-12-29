// reply-error.ts — what a failure says to the browser that asked.
//
// A reply is read by anyone on the LAN, and a failed write's own message names the
// server's disk: `ENOENT: no such file or directory, open '/home/pi/.stage-utility/
// settings.json.1234.tmp'`. A reply says what failed, in words, and never names a
// file on the server; the full error goes to the log.
//
// Not covered, on purpose: an address the operator typed (a device that refused a
// connection) stays in the reply, since the Test buttons exist to say it.

import { withoutDataDir } from "./app-paths.js";
import { errnoCode, errorMessage } from "./errors.js";
import { scrub, withoutCredentials } from "./scrub.js";

const DISK_FULL = "The server's disk is full.";
const NOT_ALLOWED = "The server is not allowed to use its data folder.";
const GENERIC = "The server could not read or write its data folder.";
const SEE_LOG = " The log page has the cause.";

/** The words for a filesystem failure, by errno code. A code not listed is not treated as one. */
const FILE_CODES: ReadonlyMap<string, string> = new Map([
  ["ENOSPC", DISK_FULL],
  ["EDQUOT", DISK_FULL],
  ["EACCES", NOT_ALLOWED],
  ["EPERM", NOT_ALLOWED],
  ["EROFS", NOT_ALLOWED],
  ...["EBUSY", "EEXIST", "EIO", "EISDIR", "ELOOP", "EMFILE", "ENAMETOOLONG", "ENFILE", "ENOENT", "ENOTDIR", "ENOTEMPTY", "EXDEV"].map(
    (code): [string, string] => [code, GENERIC],
  ),
]);

// Paths are recognised by where they start, not by shape: a URL path ("/api/views/3")
// and an OSC address ("/run/start") look like a path and must come through whole.
const ROOTS = "Users|home|var|tmp|private|opt|etc|root|mnt|srv|usr|Volumes|media|Library|Applications|nix";
const START = `(?:file:\\/\\/)?(?:\\/(?:${ROOTS})\\/|[A-Za-z]:[\\\\/])`;
/** A rooted path in prose, to the next space or closing mark. */
const ROOTED = new RegExp(`(?<![\\w.:/<-])${START}[^\\s'"\`),;\\]]*`, "g");
/** A rooted path in quotes, which is how Node writes the file in an errno message, spaces and all. */
const QUOTED = new RegExp(`(['"\`])${START}[^'"\`]*\\1`, "g");
/** One line of a stack: `    at fn (file:1:2)` or `    at file:1:2`. */
const FRAME = /^\s+at\s.+$/;
const A_FILE = "a file on the server";

/** The filesystem code an error carries, or its message opens with (`EACCES: permission denied, ...`). */
function fileCode(err: unknown): string | undefined {
  const own = errnoCode(err);
  if (own && FILE_CODES.has(own)) return own;
  const lead = /^([A-Z]+): /.exec(errorMessage(err))?.[1];
  return lead && FILE_CODES.has(lead) ? lead : undefined;
}

/** `text` with its stack frames, file paths and any credential (withoutCredentials) taken out. Unchanged when it has none. */
export function replyText(text: string): string {
  // Credentials first, whatever the text: the scrub every path shares (scrub.ts).
  const clean = withoutCredentials(text);
  // Nearly every reply has no path or frame in it: skip that work for them.
  if (!clean.includes("/") && !clean.includes("\\") && !clean.includes("\n")) return clean;
  const lines = clean.split("\n").filter((line) => !FRAME.test(line)).join("\n");
  return withoutDataDir(lines).replace(QUOTED, `'${A_FILE}'`).replace(ROOTED, A_FILE);
}

/** Say in the log what a reply was shortened from: the cause an operator will look for. */
export function logShortened(full: string, shown: string): void {
  if (shown !== full) console.warn(`[remote-server] a reply named a file on the server, so it was shortened: ${scrub(full, 400)}`);
}

/**
 * The status a thrown value answers: the one rule for the dispatcher (remote-server.ts,
 * fallback 500) and for a route's own catch (fallback 400, the body it refused).
 *
 * Some failures are the caller's situation, and a status is opt-in so a stray `status` on
 * an unrelated error cannot turn a real fault into a 2xx-ish answer: an oversized body is
 * 413, editing a service that is recording is 409, a body or record the server refuses is
 * 400, something that is not there is 404, and a store it cannot read is 503. A malformed
 * `%` escape (URIError) is 400. A failed write (a filesystem error: a full or read-only
 * disk) is 500 whatever the route would answer for a refusal. Anything else is `fallback`.
 */
export function replyStatus(err: unknown, fallback = 500): number {
  if (err instanceof URIError) return 400;
  const declared = (err as { status?: unknown } | null)?.status;
  if (typeof declared === "number") return declared === 413 || declared === 409 || declared === 404 || declared === 400 || declared === 503 ? declared : fallback;
  return fileCode(err) ? 500 : fallback;
}

/**
 * The machine-readable `code` a thrown error's response carries, alongside
 * its human sentence — ServiceIsLiveError and NoRawRowsError both declare
 * one, and a caller cannot tell one 409 refusal from a different one by
 * status code alone (the Baptisms header's own live-vs-no-raw-rows handling
 * depends on this exact line: forwarding a 500's own errno by mistake there
 * would read a plain filesystem failure as "this service is live").
 *
 * Only forwarded for a status this server actually recognises (see
 * replyStatus): an arbitrary failure that maps to the generic 500 can
 * carry a Node errno of its own (`err.code === "EACCES"`, say) that must
 * never reach the wire — a caller has no business branching on a code this
 * server never promised to mean anything.
 *
 * EXPORTED beside replyStatus for the same reason: a route test can
 * assert what a throw's own `code` becomes without writing a second copy of
 * this rule, and callRoute stops at the route, so the only alternative is a
 * test that restates the mapping and then agrees with itself.
 */
export function replyCode(err: unknown, status: number): string | undefined {
  // 503 is a data file the server could not read; its code is that errno.
  if (status === 500 || status === 503) return undefined;
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * What to tell the caller about a thrown value.
 *
 * An error that declares its own status (a 409 refusal, the 503 of an unreadable
 * store) is the app's own sentence about a situation it chose to name, so it is
 * cleaned and kept. A bare filesystem error is the disk's words, not the app's,
 * and becomes a sentence an operator can act on. `hide` is for a caller holding a
 * secret the error may quote.
 */
export function replyMessage(err: unknown, hide: (text: string) => string = (text) => text): string {
  const full = hide(errorMessage(err));
  const declared = (err as { status?: unknown } | null)?.status;
  const code = typeof declared === "number" ? undefined : fileCode(err);
  const shown = code ? `${FILE_CODES.get(code)}${SEE_LOG}` : replyText(full);
  logShortened(full, shown);
  return shown;
}
