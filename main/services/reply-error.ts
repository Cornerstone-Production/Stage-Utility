// reply-error.ts — what a failure says to the browser that asked.
//
// A reply is read by anyone on the LAN, and a failed write's own message names the
// server's disk: `ENOENT: no such file or directory, open '/home/pi/.stage-utility/
// settings.json.1234.tmp'`. A reply says what failed, in words, and never names a
// file on the server; the full error goes to the log.
//
// Two jobs:
//  - replyMessage(err): a thrown value. A filesystem error (EACCES, ENOSPC, ...) is
//    replaced by an authored sentence; anything else is the app's own message,
//    cleaned by replyText. Logs the full text when it changed anything.
//  - replyText(text): a message already in hand, whoever wrote it. Stack frames and
//    file paths come out of it; a message that names none comes back unchanged.
//    `error()` in routes/context.ts runs every reply through it, so a route that
//    wraps a filesystem failure into its own sentence ("could not convert the
//    background: EACCES ... '/path'") is covered whatever it calls.
//
// Not covered, on purpose: an address the operator typed (a device that refused a
// connection) stays in the reply, since the Test buttons exist to say it.

import { withoutDataDir } from "./app-paths.js";
import { errnoCode, errorMessage } from "./errors.js";
import { scrub } from "./scrub.js";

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

/** `text` with its stack frames and file paths taken out. Unchanged when it has none. */
export function replyText(text: string): string {
  // Nearly every reply has none of these characters: skip the work for them.
  if (!text.includes("/") && !text.includes("\\") && !text.includes("\n")) return text;
  const lines = text.split("\n").filter((line) => !FRAME.test(line)).join("\n");
  const shown = withoutDataDir(lines).replace(QUOTED, `'${A_FILE}'`).replace(ROOTED, A_FILE);
  return shown;
}

/** Say in the log what a reply was shortened from: the cause an operator will look for. */
export function logShortened(full: string, shown: string): void {
  if (shown !== full) console.warn(`[remote-server] a reply named a file on the server, so it was shortened: ${scrub(full, 400)}`);
}

/**
 * The status a caught value answers, for a catch that would otherwise answer
 * `fallback` (the 400 of a body the route refused) for everything it caught.
 *
 * A failed write is not the caller's mistake: a filesystem error (a full or
 * read-only disk) is a 500, and an error that declares 503 (a store whose file
 * could not be read) keeps it. Anything else is the route's own refusal and keeps
 * `fallback`. A status another error declares (409, 413) is left to the route that
 * knows it: rethrow it to the dispatcher (remote-server.ts handlerErrorStatus).
 */
export function replyStatus(err: unknown, fallback = 400): number {
  const declared = (err as { status?: unknown } | null)?.status;
  if (typeof declared === "number") return declared === 503 ? 503 : fallback;
  return fileCode(err) ? 500 : fallback;
}

/**
 * What to tell the caller about a thrown value.
 *
 * An error that declares its own status (a 409 refusal, the 503 of an unreadable
 * store) is the app's own sentence about a situation it chose to name, so it is
 * cleaned and kept. A bare filesystem error is the disk's words, not the app's,
 * and becomes a sentence an operator can act on.
 */
export function replyMessage(err: unknown): string {
  const full = errorMessage(err);
  const declared = (err as { status?: unknown } | null)?.status;
  const code = typeof declared === "number" ? undefined : fileCode(err);
  const shown = code ? `${FILE_CODES.get(code)}${SEE_LOG}` : replyText(full);
  logShortened(full, shown);
  return shown;
}
