// redact-url.ts — the one place a relay URL's credentials are stripped out of
// text before it reaches a log line, an Error message, or a supervisor's own
// exit reason.
//
// Shared by mediamtx-relay.ts (an API error's own message) and relay-log.ts
// (the relay's stdout/stderr, which the supervisor turns into its exit
// reason). A real v1.21.1 binary given a malformed pull source echoed the
// whole credentialed URL back, garbled by its own Go formatting, in both.

/** A query parameter's name is split into words (on `_`, `-`, `.` and a
 *  lowercase-to-uppercase step, after percent-decoding), and its value is a
 *  credential when any word is one of these (or the name run together is one,
 *  as `PassWord` is) ... */
const ANY_WORD = new Set([
  "password", "passwd", "pwd", "passphrase", "secret", "token", "signature", "sig", "apikey", "authorization",
  "credential", "credentials",
]);
/** ... or when the LAST word is one of these: `streamKey`, `wmsAuthSign`,
 *  `user_pass`, but not `auth_mode` or `key_frame`, whose last word says what
 *  the value is. Whole words only, so bypass, keyframe, author, passive,
 *  sigma and tokens are left alone. */
const LAST_WORD = new Set(["key", "auth", "pass", "sign"]);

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
}

const patterns = (value: string, userinfo: RegExp): Patterns => ({
  userinfo,
  query: new RegExp(`([?&;#])([^=&;#\\s]+)=(${value})`, "g"),
  streamid: new RegExp(`(streamid=(?:publish|read)(?::|%3A)[^:&;\\s'"%]*(?::|%3A)[^:&;\\s'"%]*(?::|%3A))${value}`, "gi"),
});

const FREE_TEXT = patterns(FREE_TEXT_VALUE, FREE_TEXT_USERINFO);
const WHOLE_URL = patterns(WHOLE_URL_VALUE, WHOLE_URL_USERINFO);

const strip = (text: string, p: Patterns): string =>
  text.replace(p.userinfo, "://").replace(p.query, (m, sep: string, name: string) => (isCredentialName(name) ? `${sep}${name}=<redacted>` : m)).replace(p.streamid, "$1<redacted>");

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

/**
 * A feed's address with the login taken out and the rest left as an address that works:
 * for a file somebody carries to another server. No user name or password before the
 * host, no parameter whose name says credential, no password in an SRT streamid. Where
 * urlWithoutCredentials() takes too much on purpose, this parses, so an `@` in a path
 * stays. An address with none of those is answered exactly as it was given.
 */
export function addressWithoutLogin(address: string): string {
  if (!URL.canParse(address)) return urlWithoutCredentials(address);
  const url = new URL(address);
  const before = url.href;
  url.username = "";
  url.password = "";
  for (const [name, value] of [...url.searchParams]) {
    if (isCredentialName(name)) url.searchParams.delete(name);
    else if (name.toLowerCase() === "streamid") {
      const [action, path, user, password] = value.split(":");
      if (user !== undefined || password !== undefined) url.searchParams.set(name, `${action}:${path}`);
    }
  }
  return url.href === before ? address : url.href;
}
