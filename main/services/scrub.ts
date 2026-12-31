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

/** One slash and two, plain or as JSON may escape them (`\/`). */
const ONE_SLASH = /\\*\//y;
const TWO_SLASHES = /\\*\/\\*\//y;
/** The end of a scheme that takes a user and password, straight before its `:`. */
const NETWORK_SCHEME = /(?:^|[^a-z0-9])(?:https?|wss?|ssh|git|s?ftp|rtsps?|rtmps?|srt)$/i;

/** Where the sticky `pattern` ends when it matches at `at`, or -1. */
function endOf(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : -1;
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
  return j !== -1 && (j === text.length || AFTER_HOST.has(text[j]!) || endOf(ONE_SLASH, text, j) !== -1);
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
 * by pattern. At each `//` that opens a URL (below):
 *
 * 1. An `@` anywhere later in the word the URL starts (up to the next space), in the
 *    authority, the path, the query or the fragment: everything through the word's LAST
 *    `@` goes, so a password holding `@` and then `/` (`u:p@x/y@host`) goes whole. An
 *    `@` that is the authority's own must have a host after it, or the whole authority
 *    goes. The cost, taken on purpose: an address in a URL's path or query goes with it
 *    (`https://example.com/path?contact=ops@example.org` keeps `https://example.org`).
 *    A scrub fails closed by removing too much, never too little.
 * 2. With no `@` in its word: when a later word on the same line holds an `@` a host
 *    follows, everything from after the `//` through that `@` goes. That takes a password
 *    holding a space (`https://u:123 secret@host`) whatever its first part looks like.
 *    The cost, taken on purpose: an unrelated address later on the line takes the URL
 *    with it (`see https://example.com/x, then mail ops@example.org` keeps
 *    `see https://example.org`).
 * 3. Otherwise a host (and port) alone, or one straight followed by prose punctuation
 *    (`https://example.com, then`), stays.
 * 4. Anything else (a control character, an unbalanced bracket) goes whole: a host name
 *    lost from a log line costs less than a credential kept in it. `open` is a text cut
 *    short by a bound: a URL on its last line with no `@` found goes to the end, since
 *    the `@` that marks a credential may be past the bound.
 *
 * A `//` opens a URL after a scheme (`[a-zA-Z][a-zA-Z0-9+.-]*://`), at a word's start, or
 * anywhere an `@` comes later in its word: a tail cut right after the scheme
 * (`://u:secret@host`) is one. So does its JSON escape `\/\/`, and one slash alone after a
 * NETWORK_SCHEME (`https:/u:secret@host`, which a URL parser takes for the same address);
 * after any other word it is a path. The authority section runs to the first `/`, `?`, `#`
 * or space.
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
function userinfoCuts(text: string, open: boolean): Cut[] {
  const n = text.length;
  const lastLine = text.lastIndexOf("\n");
  const cuts: Cut[] = [];
  // The shared cursor: the first `@` at or after `qScan` that a host follows, with the
  // last line break seen before it.
  let qScan = 0;
  let qFound = -1;
  let qBreak = -1;
  let seenBreak = -1;
  const nextHostAt = (from: number): number => {
    if (qFound >= from) return qFound;
    for (let k = Math.max(from, qScan); k < n; k++) {
      const c = text[k]!;
      if (c === "\n" || c === "\r") seenBreak = k;
      else if (c === "@" && hostFollows(text, k)) {
        qScan = k + 1;
        qFound = k;
        qBreak = seenBreak;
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
    // Where the authority of a URL opened here (as above) starts, or -1.
    let s = -1;
    if (c === "/" || c === "\\") {
      s = endOf(TWO_SLASHES, text, i);
      if (s !== -1 && !opensUrlAt(text, i) && lastAtInWord(s) === -1) s = -1;
      else if (s === -1 && text[i - 1] === ":" && NETWORK_SCHEME.test(text.slice(Math.max(0, i - 8), i - 1))) s = endOf(ONE_SLASH, text, i);
    }
    if (s !== -1) {
      wordIsUrl = true;
      let bEnd = s;
      while (bEnd < n && !SPACE.has(text[bEnd]!) && !AUTHORITY_END.has(text[bEnd]!)) bEnd++;
      // The backslash of an escaped slash is the slash's, not the host's.
      if (text[bEnd] === "/") while (bEnd > s && text[bEnd - 1] === "\\") bEnd--;
      let cut = -1;
      let next = bEnd;
      const tokenAt = lastAtInWord(s);
      if (tokenAt !== -1) {
        // 1: through the word's last `@`, wherever it is; in the authority, a host must
        // follow it, or the whole authority goes.
        cut = tokenAt < bEnd && !hostFollows(text, tokenAt) ? bEnd : tokenAt + 1;
      } else if (bEnd > s) {
        // `wordEnd` is this word's end (lastAtInWord just scanned it).
        const q = nextHostAt(wordEnd);
        const h = hostAt(text, s);
        if (q !== -1 && qBreak < s) {
          // 2: a later word on the line holds an `@` a host follows: through it.
          cut = q + 1;
        } else if (open && s > lastLine) {
          // The bound cut this line: the `@` that marks a credential may be past it.
          cut = n;
        } else if (h === bEnd || (h !== -1 && h < bEnd && PROSE_END.has(text[h]!))) {
          // 3: a host (and port) alone, or straight followed by prose punctuation.
          next = h === bEnd ? bEnd : h;
        } else {
          // 4: an authority that does not parse goes whole.
          cut = bEnd;
        }
      }
      if (cut > s) {
        cuts.push({ from: s, to: cut, mark: "" });
        next = Math.max(next, cut);
      }
      i = Math.max(next, s);
      continue;
    }
    // A run of backslashes is read once, not once from each of them.
    if (c === "\\") while (text[i + 1] === "\\") i++;
    if (c === ":" && wordColon === -1) wordColon = i;
    else if (c === "@" && !wordIsUrl && wordColon !== -1 && wordColon > wordStart) {
      // scp form with a secret: `user:secret@host:path`.
      const j = hostAt(text, i + 1);
      if (j !== -1 && text[j] === ":") cuts.push({ from: wordStart, to: i + 1, mark: "" });
    }
    i++;
  }
  return cuts;
}

/** A stretch of a text to take out, and what to write there instead. */
type Cut = { from: number; to: number; mark: string };

/** A name that has one of these words says its value is a credential ... */
const CREDENTIAL_WORDS = "apikey authorization jwt passphrase passwd password pwd secret sig signature token".split(" ");
const FEED_WORDS = "credential credentials hdnea hdntl hdnts hmac loginpas".split(" ");
const ANY_WORD = new Set([...CREDENTIAL_WORDS, ...FEED_WORDS]);
/** ... or ends with one of these: `streamKey`, `wmsAuthSign`, `user_pass`, but not `auth_mode`
 *  or `key_frame`, whose last word says what the value is. Whole words, so not bypass,
 *  keyframe, passive or tokens. */
const LAST_WORD = new Set("auth key pass pw sign".split(" "));
/** What a word of LAST_WORD follows when it is a credential in text. After any other it is this
 *  app's own: `serviceKey` names a service in its requests, `highPass` a filter. */
const BEFORE_LAST = new Set("access account api auth db encryption login master pass private secret session signing stream user wms".split(" "));
/** Only in text: names run together, and those that are no feed address's. */
const TEXT_NAMES = "accesstoken apipassword apitoken authtoken clientsecret cookie devicecode idtoken pass proxyauthorization pw refreshtoken safespaceid setcookie xaccesstoken xapikey xdevicetoken xgoogapikey xstageupdatetoken".split(" ");
const TEXT_NAME = new Set([...ANY_WORD, ...TEXT_NAMES]);
/** How a credential's name can end, so any other is passed over without being split. */
const LAST_LETTERS = new Set([...TEXT_NAME, ...LAST_WORD].map((word) => word.slice(-3)));
/** A page's place in a list, and a song's time or key signature. */
const NOT_CREDENTIAL = /(?:(?:next|page|sync)token|(?:key|time)sig(?:nature)?)$/;

const plainName = (name: string): string => name.toLowerCase().replace(/[_-]/g, "");
/** `name` split on `_`, `-`, `.`, a space and a lowercase-to-uppercase step. */
const wordsOf = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[\s_.-]+/).filter(Boolean);

/**
 * THE rule for whether a name says its value is a credential. In an "address" (a feed's, what
 * redact-url.ts cleans) any word of the name may say so, and a `key` or an `auth` alone does.
 * In "text" the last word must, since `tokenExpiresAt=9` and `auth: ok` are what an operator
 * reads; in a "query" found in text, `key` and the like count alone too (`?key=...`).
 */
export function isCredentialName(name: string, where: "address" | "query" | "text"): boolean {
  if (where === "address") {
    let decoded = name;
    try {
      decoded = decodeURIComponent(name);
    } catch {
      // A malformed escape: match the name as written.
    }
    const words = wordsOf(decoded);
    return words.some((w) => ANY_WORD.has(w)) || ANY_WORD.has(words.join("")) || LAST_WORD.has(words[words.length - 1] ?? "");
  }
  const plain = plainName(name);
  if (!LAST_LETTERS.has(plain.slice(-3))) return false; // nearly every name in a log line
  if (TEXT_NAME.has(plain)) return true;
  const words = wordsOf(name);
  const last = words[words.length - 1] ?? "";
  if (LAST_WORD.has(last)) return words.length === 1 ? where === "query" : BEFORE_LAST.has(words[words.length - 2]!);
  return (ANY_WORD.has(last) || last === "cookie") && !NOT_CREDENTIAL.test(plain);
}

/** The names a bare `Name: value` is a header of, its value several words (a cookie, a Digest login). */
const LINE_NAME = /^(?:x|proxy|set)?(?:authorization|cookie)$/;
/** How far a bare `name: value` runs: a header's "word" or "line", or "none", since prose reads
 *  so (`could not read the token: ENOENT`). */
const bareReach = (plain: string): "none" | "word" | "line" => (LINE_NAME.test(plain) ? "line" : plain[0] === "x" ? "word" : "none");

/** What stands between a name and its value: `:` after the name's closing quote (1); `=`, plain,
 *  spaced or percent-encoded (2); `,` in a list of header names and values, after the closing
 *  quote (3). Then an opening quote (5) and its backslashes (4), and a login scheme (6), kept,
 *  the one word after it is not. */
const VALUE_START = /(?:(\\*["'`])?[ \t]*:[ \t]*|(=|[ \t]+=(?![=>])[ \t]*|%(?:25)*3D)|(\\*["'`])[ \t]*,[ \t]*(?=\\*["'`]))(?:(\\*)(["'`]))?((?:(?:x-)?bearer|basic)[ \t]+)?/iy;
/** What a value after `=` starts with when it is several words: a cookie and the next one, or a
 *  login scheme and a word with a digit or a `=` in it (`authorization=token rejected` is prose). */
const SEVERAL_WORDS = /(?:digest|hawk|key|negotiate|ntlm|oauth|signature|token|aws4-hmac-sha256)[ \t]+[^\s0-9=]*[0-9=]|[^\s=;&"'`]+=[^\s;&"'`]*;[ \t]/iy;
/** The rest of a query value with a space in it, which the next pair's `&name=` shows. */
const QUERY_REST = /[ \t][^&?='"`\r\n]*(?=&[A-Za-z0-9_-]+=)/y;
/** An SRT stream id's `publish:<path>:<user>:` or `read:`, before the password. */
const STREAMID_LOGIN = /=(?:publish|read)(?:(?::|%3A)[^:&;\s'"%]*){2}(?::|%3A)/iy;
/** The next item of a JSON list: one in quotes, on this line or the next, or a bare one on this. */
const LIST_ITEM = /[\s,]*(\\*)(["'`])|[ \t,]*[^\s,\]]+/y;
const LINE = /[^\r\n]*/y;
/** To a space, `&`, or a quote that closes the text the word is in; any other quote is the value's. */
const WORD = /(?:[^ \t\r\n\f\v&"'`]+|["'`](?![ \t\r\n\f\v,;:.)\]}>"'`\\]|$))*/y;
/** The same after a percent-encoded `=`, where `%26` is the `&`. */
const ENCODED_WORD = /(?:%(?!(?:25)*26)|[^ \t\r\n\f\v&"'`%]+|["'`](?![ \t\r\n\f\v,;:.)\]}>"'`\\]|$))*/y;
/** A JSON value with no quotes that is no list; `null`, `true`, `false` and an object stay. */
const BARE_JSON = /(?!null\b|true\b|false\b|\{)[^\s,}\]]+|/y;

/** Longer than any credential's name. */
const MAX_NAME = 64;

/** Where the quote opened behind `depth` backslashes closes: the next one written the same
 *  way and not itself escaped, or the end of the line. */
function closingQuote(text: string, from: number, quote: string, depth: number): number {
  let run = 0;
  let i = from;
  for (; i < text.length && text[i] !== "\n" && text[i] !== "\r"; i++) {
    if (text[i] === quote && run % (2 * depth + 2) === depth) return i - depth;
    run = text[i] === "\\" ? run + 1 : 0;
  }
  return i;
}

/** Where the JSON list that opens at `from` closes, read item by item: a `]` or a line break in
 *  or between quoted items is not its end. */
function listEnd(text: string, from: number): number {
  let to = from + 1;
  for (;;) {
    LIST_ITEM.lastIndex = to;
    const item = LIST_ITEM.exec(text);
    if (!item) return to;
    to = LIST_ITEM.lastIndex;
    if (!item[2]) continue;
    to = closingQuote(text, to, item[2], item[1]!.length);
    if (text[to] === "\\" || text[to] === item[2]) to += item[1]!.length + 1;
  }
}

/** Where a value with no quotes ends: its WORD, less the punctuation that closes it. A git
 *  login (`x-access-token:secret@host`) ends at its last `@`. */
function wordEnd(text: string, from: number, gitLogin = false, word = WORD): number {
  let to = endOf(word, text, from);
  const at = text.slice(from, to).lastIndexOf("@");
  if (gitLogin && at !== -1) return from + at;
  while (to > from && ",;:.)]}\\".includes(text[to - 1]!)) to--;
  return to;
}

/** The value of every name that says credential (isCredentialName), in a query, a form, JSON or
 *  a header, and the password of an SRT stream id. One forward pass: a value found is stepped
 *  over, and each pattern is tried at one place. A value that is one word is read for names
 *  too, since what one starts can end past it (`token={"password":"two words"}`). */
function namedCuts(text: string): Cut[] {
  const cuts: Cut[] = [];
  let inWord = 0; // where the word taken last ends
  let inEncoded = 0; // where the one after a `%3D` does
  let inJson = 0; // where the bare JSON value does
  const names = /[A-Za-z0-9_-]+/g;
  for (let m = names.exec(text); m; m = names.exec(text)) {
    if (m[0].length > MAX_NAME) continue;
    let name = m[0];
    const before = text[m.index - 1];
    let where: "query" | "text" = before === "?" || before === "&" ? "query" : "text";
    // A name can follow an escape: `\r\nAuthorization`, `\u0026token` in a JSON string, `%26token` in an address in a query.
    if ((before === "\\" || before === "%") && !TEXT_NAME.has(plainName(name))) {
      const escape = (before === "%" ? /^(?:25)*(?:26|3f|[0-9a-f]{2})/i : /^(?:u[0-9a-f]{4}|[nrt])/i).exec(name)?.[0] ?? "";
      name = name.slice(escape.length);
      if (/(?:26|3f)$/i.test(escape)) where = "query";
    }
    if (name.length === 8 && name.toLowerCase() === "streamid") {
      const from = endOf(STREAMID_LOGIN, text, names.lastIndex);
      if (from < inWord) continue; // no login (-1), or in a word already taken
      inWord = wordEnd(text, from);
      if (inWord > from) cuts.push({ from, to: inWord, mark: "<redacted>" });
      continue;
    }
    if (!isCredentialName(name, where)) continue;
    VALUE_START.lastIndex = names.lastIndex;
    const found = VALUE_START.exec(text);
    if (!found) continue;
    const from = VALUE_START.lastIndex;
    const [, nameQuote, equals, listed, slashes = "", quote, scheme] = found;
    let to = from;
    const plain = plainName(name);
    const bare = bareReach(plain);
    if (quote) to = closingQuote(text, from, quote, slashes.length);
    else if (nameQuote && text[from] === "[") to = listEnd(text, from);
    else if (nameQuote) {
      if (from >= inJson) to = inJson = endOf(BARE_JSON, text, from);
    } else if (!scheme && bare === "line" && (!equals || (from >= inWord && endOf(SEVERAL_WORDS, text, from) !== -1))) to = endOf(LINE, text, from);
    else if (equals?.[0] === "%") {
      if (from >= inEncoded) to = inEncoded = wordEnd(text, from, false, ENCODED_WORD);
    } else if (from >= inWord && (equals || bare !== "none")) {
      to = wordEnd(text, from, plain === "xaccesstoken");
      if (equals && where === "query" && to > from) to = Math.max(to, endOf(QUERY_REST, text, to));
      inWord = to;
    }
    if (listed) {
      // A list of names alone (`["authorization","content-type"]`) has no value in it.
      if (bare === "none" || (!scheme && /^[A-Za-z-]*$/.test(text.slice(from, to)))) continue;
    } else if (/^[ \t]/.test(equals ?? "") && (plain === "pass" || /unexpected $/i.test(text.slice(Math.max(0, m.index - 11), m.index)))) continue; // `pass = 3`; `Unexpected token = in JSON`
    if (to === from) continue;
    cuts.push({ from, to, mark: "<redacted>" });
    names.lastIndex = to === inWord || to === inEncoded || to === inJson ? from : to;
  }
  return cuts;
}

/** `text` less every cut: each rule reads the whole text, so neither can undo the other's. */
function cutOut(text: string, cuts: Cut[]): string {
  let out = "";
  let kept = 0;
  let last = "";
  for (const { from, to, mark } of cuts.sort((a, b) => a.from - b.from)) {
    if (to <= kept) continue;
    out += from < kept && mark === last ? "" : text.slice(kept, Math.max(kept, from)) + mark;
    kept = to;
    last = mark;
  }
  return kept === 0 ? text : out + text.slice(kept);
}

/**
 * THE credential scrub, the one every log line and every reply goes through whatever its text:
 * scrub() (the console), the /log buffer (log-buffer.ts) and every reply and result-log tail
 * (replyText): a URL's user and password (userinfoCuts) and the value of a name that says
 * credential (namedCuts) go. At most `keep` characters of `text`, never run on unbounded
 * input and never cut first, which could sever a credential from the `@` that marks it; a
 * bounded text is parsed as open (userinfoCuts, rule 4). No fast path: a bounded text whose
 * `@` was cut off, or an authority that does not parse, has no `@` to look for.
 */
export function withoutCredentials(text: string, keep = Number.POSITIVE_INFINITY): string {
  const bounded = text.length > keep;
  const read = bounded ? text.slice(0, keep) : text;
  return cutOut(read, [...userinfoCuts(read, bounded), ...namedCuts(read)]);
}

function startsInValue(line: string): boolean {
  const word = /^\S*/.exec(line)![0];
  if (word.length >= 8 && /[0-9]/.test(word) && /[A-Za-z]/.test(word) && !/^\d{4}-\d\d-\d\dT/.test(word)) return true;
  const name = /^([A-Za-z_-]*)(?:\\*["'`])?[ \t]*[:=]/.exec(line);
  if (name && [...CREDENTIAL_WORDS, ...TEXT_NAMES].some((n) => n.endsWith(plainName(name[1]!)))) return true;
  const scheme = /^([A-Za-z-]+)[ \t]/.exec(line)?.[1]?.toLowerCase();
  return scheme !== undefined && ["x-bearer", "basic"].some((s) => s.endsWith(scheme));
}

/**
 * A tail cut from a longer log (`cut`), its first line read as if it might start anywhere
 * inside a URL. An `@` before any `//` on it may be the severed end of a userinfo with
 * nothing before it to recognise (`TOKEN@example.com/...`, `er:pw ss@host`): the line
 * goes. A `//` before the `@` (a cut anywhere up to and through the scheme, `://u:pw@host`
 * included) is a URL withoutCredentials opens, since an `@` comes later in its word. What
 * an operator loses: at most that one partial first line of a log tail.
 *
 * It goes too when it may start in a named value (a first word of eight or more, letters and
 * digits mixed) or in a name or login scheme (`en=…`, `arer …`). A shorter end of a value, or
 * one all letters or all digits, reads as a word and stays.
 */
export function withoutSeveredFirstLine(text: string, cut: boolean): string {
  if (!cut) return text;
  const nl = text.indexOf("\n");
  const first = nl === -1 ? text : text.slice(0, nl);
  const at = first.indexOf("@");
  const slashes = first.indexOf("//");
  if (!startsInValue(first) && (at === -1 || (slashes !== -1 && slashes < at))) return text;
  return nl === -1 ? "" : text.slice(nl + 1);
}

/** How far past the cut a line is scrubbed before it is cut: a URL that starts before
 *  the cut and holds its `@` up to this far after it is still found whole. */
export const SCRUB_MARGIN = 4096;

/**
 * A single-line, length-bounded rendering of `value`, safe to interpolate into
 * a log message, with no credential in it (withoutCredentials).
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
  const escaped = escapeControl(withoutCredentials(text, max + SCRUB_MARGIN))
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
