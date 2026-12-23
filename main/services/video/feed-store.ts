// main/services/video/feed-store.ts — the operator's feeds. Config: backed up.

import { DataStore, keepUnreadableEntriesIn } from "../data-store.js";
import { isRecord } from "../../types/is-record.js";
import { asArray, asObject, checked, refuse, restoreKept, restoredAround } from "../restore-check.js";
import { DEFAULT_VIDEO_PORTS, type VideoFeedsFile } from "../../types/video.js";
import { audioFieldsOf } from "./audio-input.js";
import { FEED_ID_PATTERN } from "./feed-id.js";
import { feedUrlOf, MAX_FEEDS, MAX_URL_LENGTH, OFFERED_KINDS, parseFeedInput } from "./feed-input.js";
import { parsePorts } from "./ports.js";
import { urlWithoutCredentials } from "./redact-url.js";
import { idProblem } from "../kept-entries.js";

/** Why a stored feed is not one a reader can use, or null: a feed is found by its
 *  id and read by its source's kind, and the page's player is built from an
 *  embed's player and reference (a Resi one an address) and an external feed's
 *  address (video-service play()); its store keeps one without them aside. */
function feedProblem(f: unknown): string | null {
  const noId = idProblem(f);
  if (noId !== null) return noId;
  const s = (f as Record<string, unknown>).source;
  if (!isRecord(s)) return "no source";
  if (s.kind === "embed" && (typeof s.player !== "string" || typeof s.ref !== "string" || (s.player === "resi" && !URL.canParse(s.ref)))) return "an embed with no usable player or reference";
  if (s.kind === "external" && (typeof s.url !== "string" || !URL.canParse(s.url))) return "an external feed with no usable address";
  return null;
}

/**
 * A restored video-feeds.json, held to what adding or editing a feed takes:
 * every feed through parseFeedInput, the same call the feed routes make, with
 * an id of the pattern feed ids have and no id twice; the relay ports through
 * parsePorts, after the defaulting loadFeedsFile applies. A password is never
 * in this file (it lives in the secrets store, which a restore cannot write),
 * so one found here is dropped.
 */
const restoreCheck = checked((raw, _leaveOut, kept) => {
  const file = asObject(raw, "the video feeds");
  const seen = new Set<string>();
  // A feed the store keeps aside (feedProblem) is restored as it is: see restoreKept.
  const feeds = restoreKept(asArray(file.feeds ?? [], "the video feeds"), "video-feeds.json's feeds", "video", feedProblem, kept, (entry, i) => {
    const feed = asObject(entry, `video feed ${i + 1}`);
    const id = feed.id;
    if (typeof id !== "string" || !FEED_ID_PATTERN.test(id)) refuse(`video feed ${i + 1} has an id this server cannot use`);
    if (seen.has(id)) refuse(`the video feed id "${id}" is listed twice`);
    seen.add(id);
    const { password: _password, ...stored } = feed;
    // An address past MAX_URL_LENGTH is not a reason to refuse the backup: kept, and said,
    // after the parse has refused credentials in it and with any left stripped.
    const url = feedUrlOf(stored.source);
    const parsed = parseFeedInput(stored, OFFERED_KINDS, undefined, url);
    if (!parsed.ok) refuse(`video feed "${id}": ${parsed.error}`);
    if (url !== undefined && url.length > MAX_URL_LENGTH) restoredAround("video", `video feed "${id}"'s address`, urlWithoutCredentials(url), `over ${MAX_URL_LENGTH} characters; kept as it is`);
    // The audio fields as parseFeedInput normalised them (trimmed, defaults and a
    // kind that takes none left out): the address becomes part of a command line.
    const { audioConversion: _conversion, audioSourceUrl: _audioUrl, ...rest } = stored;
    return { ...rest, name: parsed.name, source: parsed.source, ...audioFieldsOf(parsed) };
  }, (entry) => {
    // A kept feed with its password dropped, as a valid one's is: never in the file.
    if (!isRecord(entry)) return entry;
    const { password: _password, ...rest } = entry;
    return rest;
  });
  if (feeds.length > MAX_FEEDS) restoredAround("video", "the video feeds", `${feeds.length} feeds`, `more than ${MAX_FEEDS}; all kept, and no feed can be added until some are removed`);
  if (file.ports === undefined) return { ...file, feeds };
  const ports = parsePorts({ ...DEFAULT_VIDEO_PORTS, ...asObject(file.ports, "the relay ports") });
  if (!ports.ok) refuse(`the relay ports: ${ports.error}`);
  return { ...file, feeds, ports: ports.ports };
});

export const videoFeedsStore = new DataStore<VideoFeedsFile>(
  "video-feeds.json",
  { feeds: [], ports: DEFAULT_VIDEO_PORTS },
  "config",
  {
    restoreCheck,
    // A feed is found by its id and read by its source's kind unguarded: a null
    // one made every boot exit.
    keep: keepUnreadableEntriesIn("video-feeds.json", "video", { feeds: feedProblem }),
  },
);

/** The file with every missing field defaulted. A file written by an older build
 *  (or restored from one) has no `ports`, or only some; each gets its default. */
export async function loadFeedsFile(): Promise<VideoFeedsFile> {
  const raw = (await videoFeedsStore.load()) as Partial<VideoFeedsFile> | null;
  return {
    feeds: Array.isArray(raw?.feeds) ? raw.feeds : [],
    ports: { ...DEFAULT_VIDEO_PORTS, ...(raw?.ports ?? {}) },
  };
}
