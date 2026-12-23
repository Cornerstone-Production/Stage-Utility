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

const SPACE = new Set([" ", "\t", "\n", "\r", "\f", "\v"]);
/** Where a URL's authority section ends, besides a space: the path, the query, the fragment. */
const AUTHORITY_END = new Set(["/", "?", "#"]);
/** What may follow a host: the authority's end, a port's or a scp path's `:`, or the
 *  quote, bracket or punctuation around a URL in prose. */
const AFTER_HOST = new Set([...SPACE, ...AUTHORITY_END, ":", "'", '"', "`", ")", "]", ">", ",", ";"]);
/** Punctuation that ends a URL in prose straight after its host (`https://example.com,`). */
const PROSE_END = new Set(["'", '"', "`", ")", "]", ">", ",", ";"]);

function isHostChar(c: string): boolean {
  const code = c.charCodeAt(0);
  // ASCII letters, digits, `-`, `.`, `_`, `~`, and any non-ASCII letter of an IDN. No
  // control character: an authority holding one is not parsed, and goes whole.
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || c === "-" || c === "." || c === "_" || c === "~" || (code > 0x9f && !SPACE.has(c));
}
function isIpv6Char(c: string): boolean {
  const code = c.charCodeAt(0);
  return (code >= 48 && code <= 58) || (code >= 97 && code <= 102) || (code >= 65 && code <= 70) || c === "." || c === "%" || isHostChar(c);
}

/** Where a host (a name, an IPv4 address, or an IPv6 literal in brackets) and an optional
 *  `:port` that start at `i` end; -1 when none starts there. Reads only host characters,
 *  so never past an `@`. */
function hostAt(text: string, i: number): number {
  let j = i;
  if (text[j] === "[") {
    j++;
    while (j < text.length && text[j] !== "]" && isIpv6Char(text[j]!)) j++;
    if (text[j] !== "]" || j === i + 1) return -1;
    j++;
  } else {
    while (j < text.length && isHostChar(text[j]!)) j++;
    if (j === i) return -1;
  }
  if (text[j] === ":" && text[j + 1]! >= "0" && text[j + 1]! <= "9") {
    j++;
    while (j < text.length && text[j]! >= "0" && text[j]! <= "9") j++;
  }
  return j;
}

/** Whether an `@` at `at` is followed by a host and then what may follow one. */
function hostFollows(text: string, at: number): boolean {
  const j = hostAt(text, at + 1);
  return j !== -1 && (j === text.length || AFTER_HOST.has(text[j]!));
}

function isSchemeChar(c: string): boolean {
  const code = c.charCodeAt(0);
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || c === "+" || c === "." || c === "-";
}

/** Whether the `//` at `at` starts a URL's authority: after `scheme:`, or a bare `//`
 *  starting a word (what a cut through the scheme leaves). */
function opensUrlAt(text: string, at: number): boolean {
  if (at === 0 || SPACE.has(text[at - 1]!) || PROSE_END.has(text[at - 1]!) || text[at - 1] === "(" || text[at - 1] === "=") return true;
  if (text[at - 1] !== ":") return false;
  let k = at - 2;
  while (k >= 0 && isSchemeChar(text[k]!)) k--;
  const first = text[k + 1];
  return k + 1 < at - 1 && first !== undefined && ((first >= "a" && first <= "z") || (first >= "A" && first <= "Z"));
}

/**
 * `text` with the user and password taken out of every URL in it, found by parsing, not
 * by pattern. At a scheme's `//` (`[a-zA-Z][a-zA-Z0-9+.-]*://`, or a bare `//` starting
 * a word), the authority section runs to the first `/`, `?`, `#` or space:
 *
 * 1. An `@` anywhere later in the word the URL starts (up to the next space), in the
 *    authority, the path, the query or the fragment: everything through the word's LAST
 *    `@` goes, so a password holding `@` and then `/` (`u:p@x/y@host`) goes whole. An
 *    `@` that is the authority's own must have a host after it, or the whole authority
 *    goes. The cost, taken on purpose: an address in a URL's path or query goes with it
 *    (`https://example.com/path?contact=ops@example.org` keeps `https://example.org`).
 *    A scrub fails closed by removing too much, never too little.
 * 2. A host and port alone: nothing goes, unless it ends at a space and, later on that
 *    line, a `:` and then an `@` followed by a host come (`https://us er:pw@host`, a user
 *    name holding a space): then up to that `@`.
 * 3. With no `@` in the word, a host straight followed by prose punctuation
 *    (`https://example.com, then`) ends the URL there.
 * 4. Anything else (a password holding a space, `/`, `?` or `#`, a control character, an
 *    unbalanced bracket): up to the first `@` later on that line that a host follows;
 *    with none, the authority goes whole. Fail closed: a host name lost from a log line
 *    costs less than a credential kept in it. `open` is a text cut short by a bound: an
 *    authority with no such `@` on its last line goes to the end, the `@` may be past it.
 *
 * Outside a URL, a word in scp form that carries a secret (`user:secret@host:path`) loses
 * everything up to its `@`; `git@host:path`, `mailto:a@b` and an address in prose stay.
 * A failed `git fetch` prints its remote's URL, credential and all, and that text
 * reaches replies (replyText), the console (scrub) and /log (log-buffer.ts).
 *
 * One forward pass, no regular expression: outside text reaches this unbounded (a
 * request's path and Host header are logged), and a regex with a word boundary before a
 * repeated class went quadratic, ten seconds for 200 KB. The search for a later `@`
 * that a host follows is one cursor shared by every URL in the text, and a host is read
 * only up to the next character that cannot be in one, so each character is looked at
 * a bounded number of times. No lookbehind: this module reaches the stage display's
 * bundle, which old panel browsers must parse.
 */
export function withoutUserinfo(text: string, open = false): string {
  const n = text.length;
  const lastLine = text.lastIndexOf("\n");
  let out = "";
  let kept = 0;
  // The shared cursor: the first `@` at or after `qScan` that a host follows, with the
  // last line break and `:` seen before it.
  let qScan = 0;
  let qFound = -1;
  let qBreak = -1;
  let qColon = -1;
  let seenBreak = -1;
  let seenColon = -1;
  const nextHostAt = (from: number): number => {
    if (qFound >= from) return qFound;
    for (let k = Math.max(from, qScan); k < n; k++) {
      const c = text[k]!;
      if (c === "\n" || c === "\r") seenBreak = k;
      else if (c === ":") seenColon = k;
      else if (c === "@" && hostFollows(text, k)) {
        qScan = k + 1;
        qFound = k;
        qBreak = seenBreak;
        qColon = seenColon;
        return k;
      }
    }
    qScan = n;
    qFound = -1;
    return -1;
  };

  // The last `@` of the word (up to the next space) a URL starts in, scanned once per word.
  let wordEnd = -1;
  let wordLastAt = -1;
  const lastAtInWord = (from: number): number => {
    if (from >= wordEnd) {
      wordLastAt = -1;
      let k = from;
      for (; k < n && !SPACE.has(text[k]!); k++) if (text[k] === "@") wordLastAt = k;
      wordEnd = k;
    }
    return wordLastAt >= from ? wordLastAt : -1;
  };

  let wordStart = 0;
  let wordColon = -1;
  let wordIsUrl = false;
  let i = 0;
  while (i < n) {
    const c = text[i]!;
    if (SPACE.has(c)) {
      wordStart = i + 1;
      wordColon = -1;
      wordIsUrl = false;
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/" && opensUrlAt(text, i)) {
      wordIsUrl = true;
      const s = i + 2;
      let bEnd = s;
      while (bEnd < n && !SPACE.has(text[bEnd]!) && !AUTHORITY_END.has(text[bEnd]!)) bEnd++;
      let cut = -1;
      let next = bEnd;
      const tokenAt = lastAtInWord(s);
      if (tokenAt !== -1) {
        // 1: through the word's last `@`, wherever it is; in the authority, a host must
        // follow it, or the whole authority goes.
        cut = tokenAt < bEnd && !hostFollows(text, tokenAt) ? bEnd : tokenAt + 1;
      } else if (bEnd > s) {
        const h = hostAt(text, s);
        if (h === bEnd) {
          // 2: a host alone, or a user name with a space in it before its `:`.
          if (bEnd < n && text[bEnd] !== "\n" && text[bEnd] !== "\r" && SPACE.has(text[bEnd]!)) {
            const q = nextHostAt(bEnd);
            if (q !== -1 && qBreak < bEnd && qColon > bEnd) cut = q + 1;
          }
        } else if (h !== -1 && h < bEnd && PROSE_END.has(text[h]!)) {
          // 3: the URL ends at the punctuation; what follows is prose.
          next = h;
        } else {
          // 4
          const q = nextHostAt(bEnd);
          cut = q !== -1 && qBreak < s ? q + 1 : open && s > lastLine ? n : bEnd;
        }
      }
      if (cut > s) {
        out += text.slice(kept, s);
        kept = cut;
        next = Math.max(next, cut);
      }
      i = Math.max(next, s);
      continue;
    }
    if (c === ":" && wordColon === -1) wordColon = i;
    else if (c === "@" && !wordIsUrl && wordColon !== -1 && wordColon > wordStart) {
      // scp form with a secret: `user:secret@host:path`.
      const j = hostAt(text, i + 1);
      if (j !== -1 && text[j] === ":") {
        out += text.slice(kept, wordStart);
        kept = i + 1;
      }
    }
    i++;
  }
  return kept === 0 ? text : out + text.slice(kept);
}

/**
 * withoutUserinfo of at most `keep` characters of `text`: never run on unbounded input,
 * and never cut first, which could sever a credential from the `@` that marks it. A text
 * that was bounded is parsed as open (withoutUserinfo, rule 4): an authority on its last
 * line whose `@` is past the bound goes to the end.
 */
export function withoutUserinfoBounded(text: string, keep: number): string {
  return text.length <= keep ? withoutUserinfo(text) : withoutUserinfo(text.slice(0, keep), true);
}

/**
 * A tail cut from a longer log (`cut`) with its first line dropped when that line may
 * hold the severed end of a URL's userinfo, the end of a credential with nothing before
 * it to recognise (`TOKEN@example.com/...`, `er:pw ss@host`): it holds an `@` before any
 * `//` (a cut through the scheme leaves the `//`, which withoutUserinfo finds). What an
 * operator loses: at most that one partial first line of a log tail.
 */
export function withoutSeveredFirstLine(text: string, cut: boolean): string {
  if (!cut) return text;
  const nl = text.indexOf("\n");
  const first = nl === -1 ? text : text.slice(0, nl);
  const at = first.indexOf("@");
  const slashes = first.indexOf("//");
  if (at === -1 || (slashes !== -1 && slashes < at)) return text;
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
