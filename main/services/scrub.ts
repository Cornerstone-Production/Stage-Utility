// scrub.ts — make a value safe to put in a log line.
//
// `/log` is a LAN-visible page showing the server's console output, one record
// per line. Plenty of what gets logged arrives from outside: a display name, a
// plan title, a device's reply, an error from an integration.
//
// A newline in any of those forges a log entry. A display named
//
//   Stage\n[stage-controller] plan switched to 12345
//
// produces a line indistinguishable from one the server wrote — a problem
// precisely when the log matters most, with an operator reading it to work out
// what went wrong mid-service. Terminal escapes are worse: someone tailing the
// log can have their screen cleared or repainted.
//
// Escaped rather than stripped, so the value stays legible and it is visible
// that something contained a newline rather than the character silently
// vanishing.

import { cutText, UNSAFE_TEXT } from "../types/is-record.js";

/**
 * What is escaped: everything UNSAFE_TEXT refuses in a name (C0 controls, DEL,
 * the C1 range, the two Unicode line separators, and the bidirectional marks,
 * overrides and isolates that make a line read as something it does not hold),
 * and half a surrogate pair, which a cut elsewhere can leave and which a log
 * reader shows as garbage.
 *
 * A whole pair is matched first and kept by the replacer, so what is left to
 * match a lone surrogate is only ever half of one. No lookbehind: this module
 * reaches the stage display's bundle, and an old panel browser cannot parse one
 * (scripts/check-display-bundle.ts).
 */
const CONTROL = new RegExp(`${UNSAFE_TEXT.source}|[\\ud800-\\udbff][\\udc00-\\udfff]|[\\ud800-\\udfff]`, "g");

const NAMED: Record<string, string> = {
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

/** How much of one interpolated value can reach a log line. */
const MAX = 200;

function escapeChar(c: string): string {
  const named = NAMED[c];
  if (named) return named;
  const code = c.charCodeAt(0);
  return code <= 0xff
    ? `\\x${code.toString(16).padStart(2, "0")}`
    : `\\u${code.toString(16).padStart(4, "0")}`;
}

/**
 * `text` with every character CONTROL matches written as a visible escape (`\n`,
 * `\x1b`), and nothing else changed: no cut, and a backslash stays a backslash,
 * so text already escaped passes through as it is. log-buffer runs every record
 * through this, so no console call can forge a second line.
 */
export function escapeControl(text: string): string {
  return text.replace(CONTROL, (c) => (c.length === 2 ? c : escapeChar(c)));
}

/** Where a URL's authority ends: the path, the query, the fragment, or a space. */
const AUTHORITY_END = new Set(["/", "?", "#", " ", "\t", "\n", "\r", "\f", "\v"]);

/**
 * `text` with the user and password taken out of every URL in it: after each `//`, up
 * to the last `@` before the authority ends (`/`, `?`, `#` or a space), so a password
 * holding `@`, a quote or brackets goes whole, a token as `x-access-token:…@`
 * included; `scheme://host` stays. git's own `git@host:` form has no `//` and stays. A
 * failed `git fetch` prints its remote's URL, credential and all, and that text
 * reaches replies (replyText), the console (scrub) and /log (log-buffer.ts).
 *
 * One forward pass, no regular expression: outside text reaches this unbounded (a
 * request's path and Host header are logged), and a word boundary before a repeated
 * class made the regex this replaced quadratic, ten seconds for 200 KB. Each
 * character is looked at at most twice. No lookbehind either: this module reaches the
 * stage display's bundle, which old panel browsers must parse.
 */
export function withoutUserinfo(text: string): string {
  let at = text.indexOf("//");
  if (at === -1) return text;
  let out = "";
  let kept = 0;
  while (at !== -1) {
    const start = at + 2;
    let end = start;
    let lastAt = -1;
    for (; end < text.length && !AUTHORITY_END.has(text[end]!); end++) if (text[end] === "@") lastAt = end;
    if (lastAt !== -1) {
      out += text.slice(kept, start);
      kept = lastAt + 1;
    }
    at = text.indexOf("//", end);
  }
  return kept === 0 ? text : out + text.slice(kept);
}

/**
 * A tail cut from a longer log (`cut`) with its first line dropped when that line may
 * be the severed end of a URL's userinfo, the end of a credential with nothing before
 * it to recognise (`TOKEN@example.com/...`): its first word holds an `@` and no `//`
 * (a cut through the scheme leaves the `//`, which withoutUserinfo finds). What an
 * operator loses: at most that one partial first line of a log tail.
 */
export function withoutSeveredFirstLine(text: string, cut: boolean): string {
  if (!cut) return text;
  const nl = text.indexOf("\n");
  const first = nl === -1 ? text : text.slice(0, nl);
  let wordEnd = 0;
  while (wordEnd < first.length && first[wordEnd] !== " " && first[wordEnd] !== "\t") wordEnd++;
  const word = first.slice(0, wordEnd);
  if (!word.includes("@") || word.includes("//")) return text;
  return nl === -1 ? "" : text.slice(nl + 1);
}

/** How far past the cut a line is scrubbed before it is cut: a URL that starts before
 *  the cut and holds its `@` up to this far after it is still found whole. */
export const SCRUB_MARGIN = 4096;

/**
 * A single-line, length-bounded rendering of `value`, safe to interpolate into
 * a log message, with no credential in a URL (withoutUserinfo).
 *
 * Non-strings are stringified here, so this cannot be bypassed by passing an
 * object whose own `toString` carries a newline.
 */
export function scrub(value: unknown, max = MAX): string {
  let text: string;
  if (typeof value === "string") text = value;
  else if (value === null || value === undefined) text = String(value);
  else if (value instanceof Error) text = value.message;
  else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      text = "[unserialisable]";
    }
  }

  // Scrubbed on a bounded prefix, then cut: never on unbounded input, and never cut
  // first, which could sever a credential from the `@` that marks it.
  const escaped = escapeControl(withoutUserinfo(text.length > max + SCRUB_MARGIN ? text.slice(0, max + SCRUB_MARGIN) : text))
    // A no-op at runtime: the pass above has already turned every newline into
    // the two characters backslash-n, so there is nothing left for this to
    // remove. It is here because static analysis recognises exactly this shape
    // — a replace of /\n/ with the empty string — as a log-injection barrier,
    // and cannot reason about a replacement *function*. Verified against the
    // CodeQL CLI: without this line every call site stays flagged however
    // thoroughly it is sanitised.
    .replace(/\n/g, "");

  return escaped.length > max ? `${cutText(escaped, max)}…` : escaped;
}

/** How much of a stack trace, or of a failure's cause, can reach a log line. */
const MAX_ERROR = 2_000;

/**
 * `scrub` for what failed and why: an error's message, a failure's detail. The
 * cause is what the line is for and routinely opens with paths (a failed rename
 * names two), so the 200-character cut for values like names and titles would
 * land before the reason.
 */
export function scrubCause(value: unknown): string {
  return scrub(value, MAX_ERROR);
}

/**
 * An error rendered for a log line: its stack, cut to MAX_ERROR, when it has
 * one, otherwise whatever `scrub` makes of it. `scrub(err)` keeps only
 * `err.message`; this keeps where the failure came from.
 */
export function scrubError(value: unknown, max = MAX_ERROR): string {
  if (value instanceof Error && typeof value.stack === "string") return scrub(value.stack, max);
  return scrub(value, max);
}

/** An IPv4 address, an IPv6 address written with `::` or in brackets, or a
 *  `.local`, `.lan` or `.home.arpa` host name, each with any port after it, tried
 *  in that order at each position. The IPv6 form only counts where the character
 *  before it is not a word character or a colon, so `10:00:00` and `a::b` inside a
 *  longer word are left alone. That test is made in code, not with a lookbehind,
 *  which the stage display's old panel browsers cannot parse. */
const ADDRESS_FORMS = [
  /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b|\[[0-9a-f:.]+\](?::\d{1,5})?/iy,
  /[0-9a-f]{0,4}(?::[0-9a-f]{0,4})*::[0-9a-f:.]*(?::\d{1,5})?/iy,
  /\b[\w-]+(?:\.[\w-]+)*\.(?:local|lan|home\.arpa)\b(?::\d{1,5})?/iy,
];
const IPV6 = ADDRESS_FORMS[1];

/** The length of the address that starts at `at`, or 0. */
function addressAt(text: string, at: number): number {
  for (const form of ADDRESS_FORMS) {
    if (form === IPV6 && at > 0 && /[\w:]/.test(text[at - 1]!)) continue;
    form.lastIndex = at;
    const length = form.exec(text)?.[0].length ?? 0;
    if (length > 0) return length;
  }
  return 0;
}

/**
 * `text` with every network address in it replaced by `<address>`: for what a
 * device said back (`connect ECONNREFUSED 10.0.0.5:8000`) where it is kept
 * somewhere that outlives the moment, such as the automation activity log and
 * the service archives it is mirrored into. The server log keeps the address.
 */
export function hideAddresses(text: string): string {
  let out = "";
  let kept = 0;
  for (let at = 0; at < text.length; ) {
    const length = addressAt(text, at);
    if (length === 0) {
      at++;
      continue;
    }
    out += `${text.slice(kept, at)}<address>`;
    at += length;
    kept = at;
  }
  return out + text.slice(kept);
}
