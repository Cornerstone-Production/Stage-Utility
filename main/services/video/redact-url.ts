// redact-url.ts — the one place a relay URL's credentials are stripped out of
// text before it reaches a log line, an Error message, or a supervisor's own
// exit reason.
//
// Shared by mediamtx-relay.ts (an API error's own message) and relay-log.ts
// (the relay's stdout/stderr, which the supervisor turns into its exit
// reason). A real v1.21.1 binary given a malformed pull source echoed the
// whole credentialed URL back, garbled by its own Go formatting, in both.

import { hasUserinfo } from "../http-origin.js";

/** A query parameter's name is split into words (on `_`, `-`, `.` and a
 *  lowercase-to-uppercase step, after percent-decoding), and its value is a
 *  credential when any word is one of these (or the name run together is one,
 *  as `PassWord` is) ... */
const ANY_WORD = new Set([
  "password", "passwd", "pwd", "passphrase", "secret", "token", "signature", "sig", "apikey", "authorization",
  "credential", "credentials", "hdnea", "hdntl", "hdnts", "hmac", "jwt", "loginpas",
]);
/** ... or when the LAST word is one of these: `streamKey`, `wmsAuthSign`,
 *  `user_pass`, but not `auth_mode` or `key_frame`, whose last word says what
 *  the value is. Whole words only, so bypass, keyframe, author, passive,
 *  sigma and tokens are left alone. */
const LAST_WORD = new Set(["key", "auth", "pass", "pw", "sign"]);

function isCredentialName(raw: string): boolean {
  let name = raw;
  try {
    name = decodeURIComponent(raw);
  } catch {
    // A malformed escape: match the name as written.
  }
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[\s_.-]+/).filter(Boolean).map((w) => w.toLowerCase());
  const last = words[words.length - 1];
  return words.some((w) => ANY_WORD.has(w)) || ANY_WORD.has(words.join("")) || (last !== undefined && LAST_WORD.has(last));
}

/** How far a credential's value runs: to the next `&`, `;`, `#`, or, in free
 *  text, a quote or the end of the line. Not to the next space, since a value
 *  may hold one and the words after it cannot be told apart; taking the rest
 *  of a log line is the safe side. */
const FREE_TEXT_VALUE = "[^&;#'\"\\r\\n]+";
const WHOLE_URL_VALUE = "[^&;#]+";

/** `://` through the LAST `@` before whitespace. A password may hold a raw `@`,
 *  `?`, `#` or `/` (earlier patterns stopped at the first `?`, `#`, then `/`, and
 *  left the rest of such a password in the text), so none of them ends the
 *  userinfo: a redactor errs toward taking too much. Not a URL parser: this runs
 *  over free text with no address boundaries, and a password with a raw `/`
 *  does not parse anyway. The cost is a URL with no userinfo that has an `@`
 *  later in the same word, `http://host?contact=a@b`, losing the text from `://`
 *  to that `@`. A log line missing a few characters is the right price against
 *  a password left in it. A whole address has no neighbours to protect, so its
 *  userinfo may also hold a space. */
const FREE_TEXT_USERINFO = /:\/\/\S*@/g;
const WHOLE_URL_USERINFO = /:\/\/[^\r\n]*@/g;

interface Patterns {
  userinfo: RegExp;
  /** A query parameter, `<sep><name>=<value>`; redacted when its name says credential. */
  query: RegExp;
  /** The password segment of an SRT streamid, `publish:<path>:<user>:<pass>`
   *  or `read:...`, with its colons literal or percent-encoded. */
  streamid: RegExp;
  /** The `s=` of a keyed SRT streamid, `#!::r=<path>,u=<user>,s=<pass>`, where a relay can look for a password. */
  keyed: RegExp;
}

/** What a keyed stream id opens with, as it is or percent-encoded. */
const KEYED = "(?:!|%21)(?::|%3A){2}";

/** `stop`: what else ends a part of a stream id before its password: in free text a space or a quote, in a whole address nothing. */
const patterns = (value: string, userinfo: RegExp, stop: string): Patterns => ({
  userinfo,
  query: new RegExp(`([?&;#])([^=&;#\\s]+)=(${value})`, "g"),
  streamid: new RegExp(`(streamid=(?:publish|read)(?::|%3A)(?:(?:(?!%3A)[^:&;${stop}])*(?::|%3A)){2})${value}`, "gi"),
  keyed: new RegExp(`(${KEYED}(?:[^&\\r\\n]*?(?:,|%2C)\\s*)?s(?:=|%3D))${value}`, "gi"),
});

const FREE_TEXT = patterns(FREE_TEXT_VALUE, FREE_TEXT_USERINFO, "\\s'\"");
const WHOLE_URL = patterns(WHOLE_URL_VALUE, WHOLE_URL_USERINFO, "");

const strip = (text: string, p: Patterns): string =>
  text.replace(p.userinfo, "://").replace(p.query, (m, sep: string, name: string) => (isCredentialName(name) ? `${sep}${name}=<redacted>` : m)).replace(p.streamid, "$1<redacted>").replace(p.keyed, "$1<redacted>");

/** Strips every credential a relay URL can carry out of `text`: a
 *  `://user:pass@` userinfo segment is removed outright, and a query value
 *  named like a credential (password, passphrase, pass, pwd, secret, token,
 *  auth, key, sig and their variants) or a streamid's password becomes
 *  `<redacted>`. Applied to every relay error and log line, not only ones this
 *  app expects to carry a URL. A value ends at the first space in free text;
 *  where the whole string is one address, use urlWithoutCredentials(). */
export function withoutCredentials(text: string): string {
  return strip(text, FREE_TEXT);
}

/** The same, for a string that is exactly one feed address (a stored pull
 *  URL): a credential value runs to the next `&` or `#` whatever it holds, so
 *  a passphrase with a space in it leaves no tail behind. */
export function urlWithoutCredentials(url: string): string {
  return strip(url, WHOLE_URL);
}

/** What stands between two pairs in an address: `&` and `;`, and the `,`, `:`, `_` and
 *  `~` some cameras, SRT stream ids and signed links use. */
const PAIR_SEP = "(?:[&;,:_~]|%26|%3B|%2C|%3A|%5F|%7E)";
/** The next pair's name and `=`, which may itself hold a `_` (`access_token`). */
const NEXT_PAIR = new RegExp(`(${PAIR_SEP})((?:(?!%26|%3B|%2C|%3A|%3D|%7E)[^&;,:=~])+)(?:=|%3D)`, "i");
const FIRST_PAIR = new RegExp(NEXT_PAIR.source.replace(PAIR_SEP, "^"), "i");
/** Where a credential's value ends: at a name with no `_` in it, so a `_` or a `:` in the
 *  value goes with it rather than being left behind. */
const VALUE_END = /(?:[&;,_~]|%26|%3B|%2C|%5F|%7E)[a-z][a-z0-9-]*(?:=|%3D)/i;

/**
 * `part` of an address without its `name=value` pairs whose name says credential. With
 * `whole`, a part that starts with one goes entirely: between two `&` of a query there is
 * nothing but that value, whatever is in it.
 */
function withoutCredentialPairs(part: string, whole: boolean): string {
  let out = "";
  let rest = part;
  for (let pair = FIRST_PAIR.exec(rest) ?? NEXT_PAIR.exec(rest); pair; pair = NEXT_PAIR.exec(rest)) {
    const after = rest.slice(pair.index + pair[0].length);
    if (!isCredentialName(pair[2]!)) {
      out += rest.slice(0, rest.length - after.length);
      rest = after;
      continue;
    }
    const end = whole && pair[1] === "" ? -1 : after.search(VALUE_END);
    out += rest.slice(0, pair.index);
    rest = end === -1 ? "" : after.slice(end);
    if (out === "") rest = rest.replace(new RegExp(`^${PAIR_SEP}`, "i"), "");
  }
  return out + rest;
}

/** The user and password of a `publish:<path>:<user>:<password>` or `read:` stream id. */
const STREAMID_LOGIN = /^(streamid=(?:publish|read)(?::|%3A)(?:(?!%3A)[^:])*)(?::|%3A)(?:(?!%3A)[^:])*(?::|%3A).+/i;

/** The `u=` and `s=` of a keyed stream id: a user and password to some relays, though neither name says so. */
const KEYED_ID = new RegExp(`^(?:streamid=)?(?:#|%23)?${KEYED}`, "i");
/** Each runs to the next `<name>=`, so a comma in a password takes the rest of it along. */
const KEYED_LOGIN = /(?:^|,|%2C)\s*[us](?:=|%3D)(?:(?!(?:,|%2C)\s*[a-z]\w*(?:=|%3D)).)*/gis;
function withoutKeyedLogin(part: string): string {
  const head = KEYED_ID.exec(part)?.[0] ?? "";
  const keys = part.slice(head.length);
  const left = head === "" ? keys : keys.replace(KEYED_LOGIN, "");
  return left === keys ? part : head + left.replace(/^(?:,|%2C)/i, "");
}

/** The parts of `text` between `sep`, each without its credentials, those left empty by it dropped. */
const cleanParts = (text: string, sep: string, clean: (part: string) => string): string =>
  text.split(sep).flatMap((part) => clean(part) || (part === "" ? [""] : [])).join(sep);

/**
 * A feed's address with the login this recognises taken out, and the rest left as it was
 * typed: for a file somebody carries to another server. Taken out: a user name and password
 * before the host, a `name=value` in the path, query, fragment or an SRT stream id whose
 * name says credential (isCredentialName), and the login of a publish, read or keyed stream id. A
 * secret under any other name, or under none, cannot be told from the rest and stays. Where
 * urlWithoutCredentials() takes too much on purpose, this leaves an `@` in a path. An
 * address with none of those is answered exactly as it was given.
 */
export function addressWithoutLogin(address: string): string {
  const parts = /^([a-z][a-z0-9+.-]*:[/\\]*[^/\\?#]*)([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/is.exec(address);
  if (!parts) return urlWithoutCredentials(address);
  const [, origin = "", path = "", query, hash] = parts;
  const user = origin.lastIndexOf("@");
  const host = user === -1 ? origin : origin.replace(/^([^:]*:[/\\]*).*$/s, "$1") + origin.slice(user + 1);
  const pairs = (text: string): string => cleanParts(text, "&", (part) => withoutCredentialPairs(withoutKeyedLogin(part.replace(STREAMID_LOGIN, "$1")), true));
  const kept = [["", cleanParts(path, "/", (part) => withoutCredentialPairs(part, false)), path], ["?", query && pairs(query), query], ["#", hash && pairs(hash), hash]] as const;
  // A `?` or `#` goes only with what was after it: one that had nothing after it stays.
  const out = host + kept.map(([mark, clean, given]) => (given === undefined || (given !== "" && clean === "") ? "" : mark + clean)).join("");
  // Not an address, or one whose login holds a `\` this did not read as the parser does.
  return URL.canParse(out) && !hasUserinfo(new URL(out)) ? out : urlWithoutCredentials(address);
}
