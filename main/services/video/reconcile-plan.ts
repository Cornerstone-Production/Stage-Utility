// main/services/video/reconcile-plan.ts — what the relay's paths and publish
// users should become. Pure; mediamtx-relay.ts makes the HTTP calls.

import { listenPathName } from "./audio-listen.js";
import { apiUser, listenPublisherUser, READER_USER, type RelayUser } from "./mediamtx-config.js";
import { LISTEN_START_TIMEOUT_MS } from "../../types/video.js";
import type { RelayFeed } from "./relay.js";

/** The subset of a MediaMTX path's config this app sets. */
export interface PathConf {
  source: string;
  sourceOnDemand?: boolean;
  sourceOnDemandStartTimeout?: string;
  sourceOnDemandCloseAfter?: string;
  overridePublisher?: boolean;
  runOnDemand?: string;
  runOnDemandRestart?: boolean;
  runOnDemandStartTimeout?: string;
  runOnDemandCloseAfter?: string;
}

/** MediaMTX's built-in catch-all path; never in `desired`, must not be deleted. */
const ALL_OTHERS = "all_others";

/** A literal `%` survives the URL userinfo setters unescaped, so it is pre-escaped; `searchParams.set` encodes it itself. */
function encodePercent(s: string): string {
  return s.replace(/%/g, "%25");
}

/** A pull feed's address with its credentials folded in. Never logs: the result carries a password.
 *  srt has no userinfo: the password goes in the query as `passphrase`, with no username. */
export function pullSource(url: string, username: string, password: string | undefined): string {
  const parsed = new URL(url);

  if (parsed.protocol === "srt:") {
    if (!password) return url;
    parsed.searchParams.set("passphrase", password);
    return parsed.toString();
  }

  if (username === "" && !password) return url;

  // The URL setters below silently no-op when the URL "cannot have a
  // username/password" — true only when its host is empty (per the WHATWG
  // URL spec; not actually scheme-specific for any of the four schemes
  // this ever sees). Every rtsp/rtsps/http/https URL a feed can carry has
  // already been through `new URL()` in feed-input.ts, which requires a
  // host to parse at all — so this is a defensive fallback, not a reachable
  // one, and the scheme is left with no credentials rather than silently
  // dropping a password nobody can see was dropped.
  if (parsed.host === "") return url;

  parsed.username = encodePercent(username);
  if (password !== undefined) parsed.password = encodePercent(password);
  return parsed.toString();
}

/** How long the relay dials an on-demand pull source before giving up on
 *  that request. */
export const PULL_START_TIMEOUT_MS = 10_000;

/** The config MediaMTX needs for one feed's path. */
export function pathConf(feed: RelayFeed): PathConf {
  if (feed.kind === "pull") {
    return {
      source: feed.source,
      sourceOnDemand: true,
      sourceOnDemandStartTimeout: `${PULL_START_TIMEOUT_MS / 1000}s`,
      sourceOnDemandCloseAfter: "10s",
    };
  }
  return { source: "publisher", overridePublisher: false };
}

/** How long after the last reader leaves the converter keeps running: long enough
 *  that switching Listen off and on reuses it, short enough to cost little CPU. */
export const LISTEN_CLOSE_AFTER_MS = 10_000;

/** The config of a feed's `<id>-listen` path. MediaMTX runs `command` when the
 *  first reader arrives (one process, whoever else joins), restarts it while
 *  readers remain, and stops it LISTEN_CLOSE_AFTER_MS after the last leaves. The
 *  path itself is fed by that process publishing to it over RTSP. */
export function listenPathConf(command: string): PathConf {
  return {
    source: "publisher",
    overridePublisher: false,
    runOnDemand: command,
    runOnDemandRestart: true,
    runOnDemandStartTimeout: `${LISTEN_START_TIMEOUT_MS / 1000}s`,
    runOnDemandCloseAfter: `${LISTEN_CLOSE_AFTER_MS / 1000}s`,
  };
}

/** Every relay path the feeds ask for: each feed's own, then the `-listen`
 *  sibling of each that has a command. */
export function desiredPaths(feeds: RelayFeed[]): [string, PathConf][] {
  const out: [string, PathConf][] = [];
  for (const feed of feeds) {
    out.push([feed.id, pathConf(feed)]);
    if (feed.listenCommand !== undefined) out.push([listenPathName(feed.id), listenPathConf(feed.listenCommand)]);
  }
  return out;
}

/** The relay's whole publish-user list: the fixed reader user, then one
 *  `video` user per push feed, sorted by path so the list (and the
 *  before/after comparison `MediaMtxRelay.reconcile` makes against it) is
 *  stable regardless of feed order. */
export function publishUsers(feeds: RelayFeed[]): RelayUser[] {
  const pushUsers = feeds
    .filter((feed): feed is Extract<RelayFeed, { kind: "push" }> => feed.kind === "push")
    .map((feed) => ({
      user: "video",
      pass: feed.password,
      ips: [] as string[],
      permissions: [{ action: "publish" as const, path: feed.id }],
    }))
    .sort((a, b) => a.permissions[0].path.localeCompare(b.permissions[0].path));
  const listenPaths = feeds
    .filter((feed) => feed.listenCommand !== undefined)
    .map((feed) => listenPathName(feed.id))
    .sort();
  return [READER_USER, ...(listenPaths.length > 0 ? [listenPublisherUser(listenPaths)] : []), ...pushUsers];
}

/** Every user the relay holds: publishUsers(), then the API's own user.
 *  One list for the config file a relay starts from and for every
 *  reconcile's users patch alike — a patch without the API user would lock
 *  this server out of the relay it just configured. */
export function relayUsers(feeds: RelayFeed[], apiPassword: string): RelayUser[] {
  return [...publishUsers(feeds), apiUser(apiPassword)];
}

/** True when `current` already carries every key `wanted` sets, at the same
 *  value. Every value `pathConf` produces is a string or boolean, so `===`
 *  is the whole comparison — there is nothing here to recurse into. */
function matchesWanted(current: Record<string, unknown>, wanted: PathConf): boolean {
  return (Object.keys(wanted) as (keyof PathConf)[]).every((key) => current[key] === wanted[key]);
}

/** What to add, replace and remove so the relay's paths match `desired`
 *  exactly. A path already there is replaced only when it differs from
 *  what `pathConf` wants; one whose conf matches, key for key, is left
 *  alone even though the relay reports far more keys than that. */
export function planReconcile(
  desired: RelayFeed[],
  current: { name: string; conf: Record<string, unknown> }[],
): { add: [string, PathConf][]; replace: [string, PathConf][]; remove: string[] } {
  const currentByName = new Map(current.map((path) => [path.name, path.conf]));
  const wantedPaths = desiredPaths(desired);
  const desiredNames = new Set(wantedPaths.map(([name]) => name));

  const add: [string, PathConf][] = [];
  const replace: [string, PathConf][] = [];
  for (const [name, wanted] of wantedPaths) {
    const existing = currentByName.get(name);
    if (existing === undefined) {
      add.push([name, wanted]);
    } else if (!matchesWanted(existing, wanted)) {
      replace.push([name, wanted]);
    }
  }

  const remove = current.map((path) => path.name).filter((name) => name !== ALL_OTHERS && !desiredNames.has(name));

  return { add, replace, remove };
}
