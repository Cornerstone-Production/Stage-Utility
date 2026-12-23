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
const SPACE = new Set([" ", "\t", "\n", "\r", "\f", "\v"]);
/** What may follow a host: the end of the authority, or the quote or bracket around a URL. */
const AFTER_HOST = new Set([...AUTHORITY_END, "'", '"', ")", ">", "]", ",", ";"]);

/** A user name's characters (RFC 3986 unreserved, and %-escapes): a word that holds
 *  anything else before its `:` or `@` (`,`, `=`, `/`, `?`) is not a user name. */
function isUserChar(c: string): boolean {
  return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c === "-" || c === "." || c === "_" || c === "~" || c === "%";
}
function isHostChar(c: string): boolean {
  return isUserChar(c) && c !== "%";
}

/** Whether a host (a name, or an IPv6 literal in brackets), an optional port and then
 *  the end of the authority start at `i`. Where it stopped, negated when it is not one. */
function hostAt(text: string, i: number): number {
  let j = i;
  if (text[j] === "[") {
    while (j < text.length && text[j] !== "]" && text[j] !== "@" && !SPACE.has(text[j]!)) j++;
    if (text[j] !== "]") return -j - 1;
    j++;
  } else {
    while (j < text.length && isHostChar(text[j]!)) j++;
    if (j === i) return -j - 1;
  }
  if (text[j] === ":") {
    const port = ++j;
    while (j < text.length && text[j]! >= "0" && text[j]! <= "9") j++;
    if (j === port) return -j - 1;
  }
  return j === text.length || AFTER_HOST.has(text[j]!) ? j : -j - 1;
}

/**
 * `text` with the user and password taken out of every URL in it. After each `//`:
 *
 * - the user name runs to the first `:` or `@`, and holds only unreserved characters
 *   (`https://example.com,contact=ops@example.org` names no user, and stays whole);
 * - an `@` before the authority ends (`/`, `?`, `#` or a space) ends the userinfo at the
 *   last such `@`, so a password holding `@`, a quote or brackets goes whole;
 * - with none there, a password holding a raw `/`, `?` or `#` (`https://u:p?ss@host/`)
 *   runs on to the last `@` before a space that a host follows, when what comes after
 *   the user's `:` is not a port. That `@` can be one in the query instead
 *   (`https://u:p?x@h/?q=a@b` loses `h/?q=a@` too): more is taken, never less.
 *
 * What it cannot find: a password holding a space (the part after the space reads as
 * an address), a user name holding a character outside the unreserved set, and a
 * password of digits followed by a raw `/`, `?` or `#` (it reads as a port). git's own
 * `git@host:` form has no `//` and stays. A failed `git fetch` prints its remote's URL,
 * credential and all, and that text reaches replies (replyText), the console (scrub)
 * and /log (log-buffer.ts).
 *
 * One forward pass, no regular expression: outside text reaches this unbounded (a
 * request's path and Host header are logged), and a word boundary before a repeated
 * class made the regex this replaced quadratic, ten seconds for 200 KB. A host is read
 * after each `@` only up to the next character that cannot be in one, an `@` included,
 * so each character is looked at a bounded number of times. No lookbehind either: this
 * module reaches the stage display's bundle, which old panel browsers must parse.
 */
export function withoutUserinfo(text: string): string {
  let at = text.indexOf("//");
  if (at === -1) return text;
  let out = "";
  let kept = 0;
  while (at !== -1) {
    const start = at + 2;
    let i = start;
    while (i < text.length && isUserChar(text[i]!)) i++;
    let next = i;
    const named = i > start && (text[i] === ":" || text[i] === "@");
    let ends = -1;
    if (named) {
      // The last `@` before the authority ends.
      let end = i;
      for (; end < text.length && !AUTHORITY_END.has(text[end]!); end++) if (text[end] === "@") ends = end;
      next = end;
      // None: a raw `/`, `?` or `#` in a password, unless what follows the `:` is a port.
      if (ends === -1 && text[i] === ":" && end < text.length && !SPACE.has(text[end]!)) {
        let digits = i + 1;
        while (digits < end && text[digits]! >= "0" && text[digits]! <= "9") digits++;
        if (digits < end) {
          for (let k = end; k < text.length && !SPACE.has(text[k]!); ) {
            if (text[k] !== "@") {
              k++;
              continue;
            }
            const host = hostAt(text, k + 1);
            if (host >= 0) ends = k;
            k = host >= 0 ? host : -host - 1;
            next = k;
          }
        }
      }
    }
    if (ends !== -1) {
      out += text.slice(kept, start);
      kept = ends + 1;
      next = Math.max(next, ends + 1);
    }
    at = text.indexOf("//", Math.max(next, start));
  }
  return kept === 0 ? text : out + text.slice(kept);
}

/**
 * withoutUserinfo of at most `keep` characters of `text`: never run on unbounded input,
 * and never cut first, which could sever a credential from the `@` that marks it. A URL
 * whose userinfo runs past the bound has its `@` cut off with the rest, so when the text
 * was bounded, a URL still open at its end loses what follows its `//`.
 */
export function withoutUserinfoBounded(text: string, keep: number): string {
  if (text.length <= keep) return withoutUserinfo(text);
  const scrubbed = withoutUserinfo(text.slice(0, keep));
  const open = scrubbed.lastIndexOf("//");
  if (open === -1) return scrubbed;
  for (let i = open + 2; i < scrubbed.length; i++) if (SPACE.has(scrubbed[i]!)) return scrubbed;
  return scrubbed.slice(0, open + 2);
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
  const escaped = escapeControl(withoutUserinfoBounded(text, max + SCRUB_MARGIN))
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
