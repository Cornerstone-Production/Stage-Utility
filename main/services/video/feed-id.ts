// main/services/video/feed-id.ts — a feed's permanent id, from its first name.

import { firstFree, truncatingJoin } from "../first-free.js";
import { slugText } from "../slug.js";

export const FEED_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const MAX_ID_LENGTH = 40;

/** A feed's `<id>-listen` relay path carries its converted audio (audio-listen.ts),
 *  so no feed may have an id of that shape: "Cam" and "Cam Listen" would both
 *  claim `cam-listen`. */
export const LISTEN_SUFFIX = "-listen";
export const isReservedFeedId = (id: string): boolean => id.endsWith(LISTEN_SUFFIX);

/** The relay path of a feed's 720p address. `_` is in no feed id, so no feed can
 *  claim one and nothing needs reserving. */
const SUBSTREAM_SUFFIX = "_720p";
export const substreamPathName = (id: string): string => `${id}${SUBSTREAM_SUFFIX}`;
export const isSubstreamPath = (path: string): boolean => path.endsWith(SUBSTREAM_SUFFIX);

/** The feed a relay path serves: the owner of a `-listen` or `_720p` path, else the
 *  path itself. Whether that feed exists is for the caller to check. */
export function feedOwnerOf(path: string): string {
  const suffix = [LISTEN_SUFFIX, SUBSTREAM_SUFFIX].find((s) => path.endsWith(s));
  return suffix === undefined ? path : path.slice(0, -suffix.length);
}

/** The secrets-store slot holding a feed's one password: a pull feed's camera
 *  password or a push feed's publish password. Here rather than in
 *  video-service.ts so a config restore can name it without loading the service. */
export const feedSecretSlot = (feedId: string): string => `video:${feedId}`;

export function feedIdFor(name: string, taken: ReadonlySet<string>): string {
  const base = slugText(name, { fold: "marks", max: 36, fallback: "feed" });
  return firstFree(
    base,
    (s) => taken.has(s) || (s === base && isReservedFeedId(s)),
    // The base gives up characters to the suffix, so the id still fits.
    truncatingJoin(MAX_ID_LENGTH),
  );
}
