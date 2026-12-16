// pinned-origin.ts — the one way a credentialed request URL is put back on its
// vendor's origin.
//
// Built by ASSIGNMENT onto the origin's URL, never `new URL(path, origin)`: a
// pathname beginning `//` is read as a protocol-relative authority, so
// `https://vendor.example//evil.example/x` would rebuild as https://evil.example/x
// with the credential attached. The setters write one component each.

import { hasUserinfo } from "./http-origin.js";
import { scrub } from "./scrub.js";

/**
 * `candidate`'s path and query on `origin` (`https://host[:port]`, nothing after
 * it). Throws when `candidate` does not parse. When the rebuild MOVES the request
 * (another origin, or credentials in the URL) the builder has a bug: logged on
 * `tag`'s line by origin only, because the path may carry a credential. The
 * pinned URL is still the one sent.
 */
export function pinToOrigin(origin: string, candidate: string, tag: string): string {
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`[${tag}] a request URL could not be parsed, so it was not sent`);
  }
  const rebuilt = new URL(origin);
  rebuilt.pathname = parsed.pathname;
  rebuilt.search = parsed.search;
  if (parsed.origin !== rebuilt.origin || hasUserinfo(parsed)) {
    console.error(
      `[${scrub(tag, 20)}] BUG: a request URL for ${scrub(parsed.origin, 80)} was sent to ${scrub(rebuilt.origin, 80)} instead. ` +
        "Whatever built that URL is wrong; the credential stayed on the configured origin.",
    );
  }
  return rebuilt.toString();
}
