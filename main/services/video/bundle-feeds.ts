// main/services/video/bundle-feeds.ts — the video feeds a file of screens and views holds.
//
// Pure: what an export writes for a feed, and what an import does with each one. The
// server and the import review both ask planBundleFeeds, so what the review says about a
// feed is what happens to it. The writes are view-import.ts's, through
// videoService.importFeeds.

import type { VideoFeed, VideoSource } from "../../types/video.js";
import type { BundleFeed } from "../../types/view-bundle.js";
import { cutText } from "../../types/is-record.js";
import { freeName } from "../first-free.js";
import { feedIdFor } from "./feed-id.js";
import { feedUrlOf, MAX_NAME_LENGTH, OFFERED_KINDS, parseFeedInput } from "./feed-input.js";
import { addressWithoutLogin } from "./redact-url.js";

/** What a feed plays, to tell whether two are the same one: null for a push feed, which
 *  has no address, and for a source this build does not know. */
export function feedAddress(source: VideoSource): string | null {
  if (source?.kind === "embed") return `${source.player}:${source.ref}`;
  if (source?.kind === "resi") return `resi-${source.device}:${source.id}`;
  return feedUrlOf(source) ?? null;
}

/**
 * `feed` as a file may hold it. Every address in it (the 720p and audio ones too) goes
 * without the login addressWithoutLogin finds: a save refuses a user name and password
 * before the host, and takes one written as `?password=` or `/user=a&password=b`. So does
 * a Resi player's address, whose `id`, which says which stream it is, stays. A feed that lost
 * something needs it typed in again, as one with a stored password does.
 */
export function toBundleFeed(feed: BundleFeed, hasPassword: boolean): BundleFeed {
  let lost = false;
  const clean = (address: string): string => {
    const out = addressWithoutLogin(address);
    lost ||= out !== address;
    return out;
  };
  let source = feed.source;
  if (source.kind === "external") source = { ...source, url: clean(source.url) };
  else if (source.kind === "embed" && source.player === "resi") source = { ...source, ref: clean(source.ref) };
  else if (source.kind === "pull") {
    const { substreamUrl, ...main } = source;
    const url = clean(main.url);
    const small = substreamUrl === undefined ? undefined : clean(substreamUrl);
    // Two addresses that differed only by their login are one without it, which an import refuses.
    source = { ...main, url, ...(small === undefined || small === url ? {} : { substreamUrl: small }) };
  }
  const audio = feed.audioSourceUrl === undefined ? {} : { audioSourceUrl: clean(feed.audioSourceUrl) };
  return { ...feed, source, ...audio, ...(lost || (hasPassword && source.kind === "pull") ? { needsPassword: true } : {}) };
}

/** What becomes of one of the file's feeds. */
export interface BundleFeedPlan {
  /** Its id in the file. */
  from: string;
  /** The feed the widgets that named it end on, or null when there is none. */
  to: string | null;
  /** "same": that feed is here already, or comes in under another of the file's feeds.
   *  "add": it is added. "here": a different feed of the same id is here, and is played.
   *  "needs": nothing here can play it. */
  outcome: "same" | "here" | "add" | "needs";
  /** With "add", the name it lands under when that is not the file's. */
  as?: string;
  /** Why this server cannot add it. */
  problem?: string;
}

/** The feed in `list` that `feed` is, the one of the same id first. A push feed has no
 *  address, so it is the feed of its id and protocol. */
function sameFeedIn(list: readonly VideoFeed[], feed: BundleFeed): VideoFeed | undefined {
  const at = feedAddress(feed.source);
  const twin = list.find((f) => f.id === feed.id);
  if (at === null) {
    return feed.source?.kind === "push" && twin?.source.kind === "push" && twin.source.protocol === feed.source.protocol ? twin : undefined;
  }
  // The file's address has no login in it, so the feed it came from is compared without its own.
  if (twin && [twin, toBundleFeed(twin, false)].some((f) => feedAddress(f.source) === at)) return twin;
  return list.find((f) => feedAddress(f.source) === at);
}

/**
 * What an import does with each feed in the file. `here` is every feed on this server and
 * `bring` the review's switch. A feed already here at the same address is used, whatever
 * its id. Otherwise, brought in, it is added (under a free id and name when its own are
 * taken, nothing here changed); not brought in, or not one this server can add, its
 * widgets play the feed here of the same id, or need one.
 */
export function planBundleFeeds(file: readonly BundleFeed[], here: readonly VideoFeed[], bring: boolean): BundleFeedPlan[] {
  const localIds = new Set(here.map((f) => f.id));
  // The file's own ids too: one made here must not be the id of a feed further down.
  const takenIds = new Set([...localIds, ...file.map((f) => f.id)]);
  const names = new Set(here.map((f) => f.name));
  const adding: VideoFeed[] = [];
  return file.map((feed): BundleFeedPlan => {
    const from = feed.id;
    const same = sameFeedIn(here, feed);
    if (same) return { from, to: same.id, outcome: "same" };
    const parsed = parseFeedInput(feed, OFFERED_KINDS);
    if (bring && parsed.ok) {
      const twin = sameFeedIn(adding, feed);
      if (twin) return { from, to: twin.id, outcome: "same" };
      const id = localIds.has(from) ? feedIdFor(from, takenIds) : from;
      const name = freeName(parsed.name, names, MAX_NAME_LENGTH);
      takenIds.add(id);
      names.add(name);
      adding.push({ id, name, source: parsed.source });
      return { from, to: id, outcome: "add", ...(name === feed.name ? {} : { as: name }) };
    }
    const problem = parsed.ok ? {} : { problem: cutText(parsed.error, 200) };
    return localIds.has(from) ? { from, to: from, outcome: "here", ...problem } : { from, to: null, outcome: "needs", ...problem };
  });
}
