// redact-url.ts — the one place a relay URL's credentials are stripped out of
// text before it reaches a log line, an Error message, or a supervisor's own
// exit reason.
//
// Shared by mediamtx-relay.ts (an API error's own message) and relay-log.ts
// (the relay's stdout/stderr, which the supervisor turns into its exit
// reason). A real v1.21.1 binary given a malformed pull source echoed the
// whole credentialed URL back, garbled by its own Go formatting, in both.

/** One word of a query parameter's name that marks its value a credential.
 *  Whole words only: a name is split on `_`, `-` and `.`, so `access_token`,
 *  `x-api-key` and `client_secret` match, while bypass=, compass=, keyframe=
 *  and author= (which merely contain one) are left alone. */
const CREDENTIAL_WORD =
  "pass|password|passwd|pwd|passphrase|secret|token|auth|authorization|key|apikey|sig|signature";
const CREDENTIAL_NAME = `(?:[\\w.-]*[_.-])?(?:${CREDENTIAL_WORD})(?:[_.-][\\w.-]*)?`;

/** How far a credential's value runs. Inside free text (an error line) a space
 *  or quote ends it, because the words after it are not part of it. In a string
 *  that is known to be one address, only `&` or `#` ends it, so a passphrase or
 *  password with a space in it is taken whole. */
const FREE_TEXT_VALUE = "[^&#\\s'\"]+";
const WHOLE_URL_VALUE = "[^&#]+";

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
  /** A query parameter with a credential's name, through the end of its value. */
  query: RegExp;
  /** The password segment of an SRT streamid, `publish:<path>:<user>:<pass>`
   *  or `read:...`, with its colons literal or percent-encoded. */
  streamid: RegExp;
}

const patterns = (value: string, userinfo: RegExp): Patterns => ({
  userinfo,
  query: new RegExp(`([?&]${CREDENTIAL_NAME}=)${value}`, "gi"),
  streamid: new RegExp(`(streamid=(?:publish|read)(?::|%3A)[^:&\\s'"%]*(?::|%3A)[^:&\\s'"%]*(?::|%3A))${value}`, "gi"),
});

const FREE_TEXT = patterns(FREE_TEXT_VALUE, FREE_TEXT_USERINFO);
const WHOLE_URL = patterns(WHOLE_URL_VALUE, WHOLE_URL_USERINFO);

const strip = (text: string, p: Patterns): string =>
  text.replace(p.userinfo, "://").replace(p.query, "$1<redacted>").replace(p.streamid, "$1<redacted>");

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
