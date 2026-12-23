import type { UpdateStatus } from "../../types/stage.js";
import { GITHUB_API_REPO, rateLimitMessage } from "../github-repo.js";
import { compareTags, latestOnTrack, newerThan, releaseTagOf, type ParsedTag } from "../release-tags.js";
import { parseReleaseIntro, parseReleaseSections, mergeReleaseSections, type ReleaseSection } from "./release-notes.js";
import { parseJson } from "../parse-json.js";
import { readCapped } from "../capped-download.js";
import { errorMessage } from "../errors.js";

const RELEASES_URL = `${GITHUB_API_REPO}/releases?per_page=30`;
// Merge in /releases/latest because betas can crowd the newest stable off the first page.
const LATEST_URL = `${GITHUB_API_REPO}/releases/latest`;

export interface ReleaseInfo {
  tag: string;
  name: string | null;
  publishedAt: string | null;
  /** Releases publish before their assets finish uploading. */
  assets: string[];
  body: string | null;
}

/** Skip drafts because their assets are unavailable for download. */
export function parseReleases(json: unknown): ReleaseInfo[] {
  if (!Array.isArray(json)) return [];
  const out: ReleaseInfo[] = [];
  for (const r of json) {
    if (typeof r !== "object" || r === null) continue;
    const rec = r as { tag_name?: unknown; name?: unknown; draft?: unknown; published_at?: unknown };
    if (typeof rec.tag_name !== "string" || rec.draft === true) continue;
    out.push({
      tag: rec.tag_name,
      name: typeof rec.name === "string" ? rec.name : null,
      publishedAt: typeof rec.published_at === "string" ? rec.published_at : null,
      assets: Array.isArray((rec as { assets?: unknown }).assets)
        ? ((rec as { assets: unknown[] }).assets
            .map((a) => (a && typeof a === "object" ? (a as { name?: unknown }).name : null))
            .filter((n): n is string => typeof n === "string"))
        : [],
      body: typeof (rec as { body?: unknown }).body === "string" ? (rec as { body: string }).body : null,
    });
  }
  return out;
}

/** Packaged installs report release distance in the commit-count fields too. */
export type PackagedAvailability = Required<
  Pick<
    UpdateStatus,
  | "tagBased"
  | "currentTag"
  | "targetTag"
  | "releasesBehind"
  | "behind"
  | "behindUserFacing"
  | "unreleasedCommits"
  | "latestSha"
    | "latestDate"
    | "changelog"
    | "changelogSections"
    | "changelogIntro"
    | "awaitingPackage"
  >
>;

/** One cap for every "What's new" list — updater.ts imports this, so the git
 *  and packaged paths cannot drift apart. */
export const CHANGELOG_CAP = 20;

/** The dialog after an update is read once, not glanced at, so it is allowed
 *  more than the status panel's twenty lines. */
export const NOTES_CAP = 60;

export function changeLinesFrom(body: string | null): string[] {
  return parseReleaseSections(body, CHANGELOG_CAP).flatMap((s) => s.lines);
}

/** Availability for a packaged install: current version vs the published releases. */
export function packagedUpdateStatus(
  releases: ReleaseInfo[],
  track: string,
  currentVersion: string,
  /** Assume a release is installable when the caller has no package availability check. */
  installable: (r: ReleaseInfo) => boolean = () => true,
): PackagedAvailability {
  const tags = releases.map((r) => r.tag);
  const target = latestOnTrack(releases.filter(installable).map((r) => r.tag), track);
  const newest = latestOnTrack(tags, track);
  const awaitingPackage =
    newest && (!target || compareTags(newest, target) > 0) ? newest.tag : null;

  // Treat an unreadable version as behind so the next update can repair it.
  const currentTag = releaseTagOf(currentVersion);

  const installableTags = releases.filter(installable).map((r) => r.tag);
  let newer: ParsedTag[];
  if (currentTag) newer = newerThan(installableTags, track, currentTag);
  else if (target) newer = [target];
  else newer = [];

  const byTag = new Map(releases.map((r) => [r.tag, r]));
  const changelog: string[] = [];
  const sectionLists: ReleaseSection[][] = [];
  // Every release is read: the flat list below stops growing at its cap, but the
  // sections do not, or a Breaking note in an older release is dropped for the
  // Fixed lines of a newer one. mergeReleaseSections spends its own cap Breaking-first.
  for (const t of newer) {
    const rel = byTag.get(t.tag);
    const sections = parseReleaseSections(rel?.body ?? null, NOTES_CAP);
    if (sections.length) sectionLists.push(sections);
    if (changelog.length >= CHANGELOG_CAP) continue;
    const lines = changeLinesFrom(rel?.body ?? null);
    if (lines.length) changelog.push(...lines);
    else changelog.push(rel?.name && rel.name !== t.tag ? `${t.tag} — ${rel.name}` : t.tag);
  }
  changelog.length = Math.min(changelog.length, CHANGELOG_CAP);

  return {
    tagBased: true,
    changelogSections: mergeReleaseSections(sectionLists, NOTES_CAP),
    changelogIntro: parseReleaseIntro(byTag.get(newer[0]?.tag ?? "")?.body ?? null),
    currentTag,
    targetTag: target?.tag ?? null,
    releasesBehind: newer.length,
    behind: newer.length,
    behindUserFacing: newer.length,
    unreleasedCommits: 0,
    awaitingPackage,
    latestSha: null,
    latestDate: (target && byTag.get(target.tag)?.publishedAt) ?? null,
    changelog,
  };
}

/** The fetch signature this module needs — injectable so tests can serve
 *  canned responses without touching the network. */
export type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal; redirect: "error" },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
  /** Present on a real Response: read through readCapped so an oversized answer
   *  stops being read. Canned test answers go through text() and the same cap. */
  body?: ReadableStream<Uint8Array> | null;
  /** Optional so the canned responses in tests need not grow a header bag. */
  headers?: { get(name: string): string | null };
}>;

/** Keep the ETag cache in memory because 304s cost no quota and a cold cache costs one request per URL. */
const conditional = new Map<string, { etag: string; body: unknown }>();

/** For tests. */
export function clearReleaseCache(): void {
  conditional.clear();
}

/** The most a GitHub API answer may weigh. The releases page, notes and all,
 *  is about 0.7 MB; this leaves room for it to grow without reading without end. */
export const GITHUB_ANSWER_MAX_BYTES = 4 * 1024 * 1024;

/**
 * One GitHub API request. Redirects are refused: api.github.com answers these
 * URLs directly, and a redirect is somewhere else answering for it. The thrown
 * message says so, and every caller logs it on [updater].
 */
async function getJson(url: string, doFetch: FetchLike) {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "stage-utility-updater",
  };
  // Only when we have something to compare against. A 304 costs no quota.
  const known = conditional.get(url);
  if (known) headers["If-None-Match"] = known.etag;
  try {
    return await doFetch(url, { headers, signal: AbortSignal.timeout(15_000), redirect: "error" });
  } catch (err) {
    if (/redirect/i.test(errorMessage((err as { cause?: unknown }).cause ?? err))) {
      throw new Error(`GitHub answered ${url} with a redirect, which is refused`, { cause: err });
    }
    throw err;
  }
}

/** The answer's text, or a throw once it passes GITHUB_ANSWER_MAX_BYTES. */
async function cappedText(url: string, res: Parameters<typeof bodyOf>[1]): Promise<string> {
  const over = () => new Error(`GitHub's answer for ${url} is over ${GITHUB_ANSWER_MAX_BYTES / (1024 * 1024)} MB; not read`);
  if (res.body) {
    const buf = await readCapped(res as unknown as Response, GITHUB_ANSWER_MAX_BYTES);
    if (!buf) throw over();
    return buf.toString("utf8");
  }
  const text = await res.text();
  if (Buffer.byteLength(text) > GITHUB_ANSWER_MAX_BYTES) throw over();
  return text;
}

/**
 * The body for a URL, using the cache when GitHub says nothing changed.
 *
 * @returns the parsed body, or null when the response was not usable.
 */
async function bodyOf(
  url: string,
  res: {
    ok: boolean;
    status: number;
    text(): Promise<string>;
    body?: ReadableStream<Uint8Array> | null;
    headers?: { get(n: string): string | null };
  },
): Promise<unknown | null> {
  if (res.status === 304) {
    const known = conditional.get(url);
    // 304 without a cached body should not happen -- we only send If-None-Match
    // when we have one -- but treating it as "no data" beats throwing.
    return known ? known.body : null;
  }
  if (!res.ok) return null;
  const body = parseJson(await cappedText(url, res), "GitHub's answer");
  const etag = res.headers?.get("etag");
  if (etag) conditional.set(url, { etag, body });
  return body;
}

/** Why a GitHub read failed, as the update panel words it (UpdateStatus.checkIncomplete). */
export type GitHubReadCause = "no-answer" | "error" | "rate-limit" | "unreadable";

/** A GitHub read that failed for a reason this module can name. */
export class GitHubReadError extends Error {
  constructor(
    message: string,
    readonly why: GitHubReadCause,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** A non-success answer as the failure a read throws: a rate limit (a 403 saying
 *  the hourly quota is used up; a 429; a 403 with Retry-After, GitHub's secondary
 *  rate limit) or an error with its status. Read from the headers, never the text. */
function refusedAnswer(res: { status: number; headers?: { get(n: string): string | null } }, prefix: string, what = ""): GitHubReadError {
  const quota = res.status === 403 ? rateLimitMessage(res) : null;
  if (quota) return new GitHubReadError(`${prefix}: ${quota}`, "rate-limit");
  const retryAfter = res.headers?.get("retry-after");
  if (res.status === 429 || (res.status === 403 && retryAfter)) {
    return new GitHubReadError(`${prefix}: GitHub answered ${res.status}${what}, a rate limit${retryAfter ? ` (retry after ${Number.parseInt(retryAfter, 10) || "?"} s)` : ""}`, "rate-limit");
  }
  return new GitHubReadError(`${prefix}: GitHub answered ${res.status}${what}`, "error", res.status);
}

/**
 * Why a read failed, never its text: what it refused (an error status, a rate
 * limit, an answer that is not what was asked for), no answer at all (a timeout,
 * or a connection that failed: fetch throws a TypeError), or an answer that could
 * not be read (one that does not parse, is over the cap, or redirects).
 */
export function readFailureOf(err: unknown): { cause: GitHubReadCause; status?: number } {
  if (err instanceof GitHubReadError) return err.status === undefined ? { cause: err.why } : { cause: err.why, status: err.status };
  const name = (err as { name?: unknown } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError" || err instanceof TypeError) return { cause: "no-answer" };
  return { cause: "unreadable" };
}

/** A 404 from /releases/latest means the repository has no stable release yet. */
export async function fetchReleases(doFetch: FetchLike = fetch): Promise<ReleaseInfo[]> {
  const page = await getJson(RELEASES_URL, doFetch);
  if (!page.ok && page.status !== 304) {
    throw refusedAnswer(page, "Release check failed");
  }
  const body = await bodyOf(RELEASES_URL, page);
  // Reject a non-array response so it cannot overwrite "update available" with "up to date".
  if (!Array.isArray(body)) {
    const msg = (body as { message?: unknown } | null)?.message;
    throw new GitHubReadError(
      `Release check failed: unexpected response${typeof msg === "string" ? ` — ${msg}` : ""}`,
      "unreadable",
    );
  }
  const releases = parseReleases(body);

  const latest = await getJson(LATEST_URL, doFetch);
  if (latest.ok || latest.status === 304) {
    const newest = await bodyOf(LATEST_URL, latest);
    if (newest) {
      for (const r of parseReleases([newest])) {
        if (!releases.some((have) => have.tag === r.tag)) releases.push(r);
      }
    }
  } else if (latest.status !== 404) {
    throw refusedAnswer(latest, "Release check failed", " for the newest stable");
  }
  return releases;
}

/** Fetch by tag when the running release is absent from the list. A 404 returns null. */
export async function fetchReleaseByTag(tag: string, doFetch: FetchLike = fetch): Promise<ReleaseInfo | null> {
  const url = `${GITHUB_API_REPO}/releases/tags/${encodeURIComponent(tag)}`;
  const res = await getJson(url, doFetch);
  if (res.status === 404) return null;
  if (!res.ok && res.status !== 304) {
    throw refusedAnswer(res, "Release read failed");
  }
  const [release] = parseReleases([await bodyOf(url, res)]);
  if (release?.tag !== tag) throw new GitHubReadError(`Release read failed: GitHub's answer is not the release ${tag}`, "unreadable");
  return release;
}

const SHA = /^[0-9a-f]{40}$/;

/**
 * The commit GitHub names for a release tag, for the update script to check the
 * tag it fetched against.
 *
 * The releases API does not carry it: `target_commitish` is the branch the
 * release was cut from ("main"), not a commit. The tag's ref does. A lightweight
 * tag points straight at its commit; an annotated one points at a tag object,
 * read once more to reach the commit. Two requests at most, each under the same
 * timeout and conditional cache as the list.
 *
 * Throws when GitHub has no such tag, answers anything else, or names something
 * that is not a commit.
 */
export async function fetchTagCommit(tag: string, doFetch: FetchLike = fetch): Promise<string> {
  let url = `${GITHUB_API_REPO}/git/ref/tags/${encodeURIComponent(tag)}`;
  for (let hop = 0; hop < 2; hop++) {
    const res = await getJson(url, doFetch);
    if (!res.ok && res.status !== 304) {
      throw refusedAnswer(res, "Tag read failed", ` for ${tag}`);
    }
    const object = ((await bodyOf(url, res)) as { object?: { sha?: unknown; type?: unknown } } | null)?.object;
    const sha = typeof object?.sha === "string" && SHA.test(object.sha) ? object.sha : null;
    if (!sha) throw new Error(`Tag read failed: GitHub's answer for ${tag} names no commit`);
    if (object?.type === "commit") return sha;
    if (object?.type !== "tag") break;
    url = `${GITHUB_API_REPO}/git/tags/${sha}`;
  }
  throw new Error(`Tag read failed: GitHub's answer for ${tag} names no commit`);
}
