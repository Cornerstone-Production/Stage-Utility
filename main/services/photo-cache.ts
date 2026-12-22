// Fetches PCO photo URLs and caches them to disk under userData/cache/photos/.
// Returns the local file path so the stage-photo:// protocol can serve it.

import { formatBytes } from "./bytes-format.js";
import * as crypto from "crypto";
import * as fs from "fs/promises";
import * as path from "path";

import { MAX_IMAGE_BYTES } from "../types/limits.js";
import { getUserDataPath } from "./app-paths.js";
import { downscaleAvatarUrl, photoGeometry } from "./avatar-geometry.js";
import { pruneCacheDir } from "./cache-prune.js";
import { readCapped } from "./capped-download.js";
import { OutageLog } from "./repeat-log.js";
import { scrub, scrubCause, scrubError } from "./scrub.js";
import { WriteQueue } from "./serial-queue.js";
import { atomicWrite } from "./write-queue.js";
import { armTimeout } from "./timers.js";

// Photos are small; keep ~90 days of them, capped at 250 MB and 5,000 files.
const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_BYTES = 250 * 1024 * 1024;
/**
 * Files kept at once. A sized avatar is tens of KB, and a church's photos at
 * every size the ladder offers come to a few thousand files. The byte cap alone
 * would let a flood of tiny answers fill the directory with entries.
 */
const MAX_FILES = 5000;
/**
 * A write that would pass a cap prunes the oldest files down to this share of
 * it, so a run of new photos reads the directory once per tenth of the cap
 * rather than once per photo.
 */
const LOW_WATER = 0.9;

/** The caps a write is held to. Tests shrink them through __setPhotoCacheLimitsForTests. */
let limits = { maxBytes: MAX_BYTES, maxFiles: MAX_FILES };

/**
 * Hosts this proxy will fetch from. `/photos?u=` is unauthenticated from the LAN, so
 * without this it is an open proxy onto internal hosts. PCO serves avatars from one domain.
 */
const ALLOWED_HOSTS = ["planningcenteronline.com"];

/** Is this a URL we are willing to fetch on a caller's behalf? */
export function isAllowedPhotoUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  // https only: PCO serves avatars over TLS, and plain http would additionally
  // permit a downgrade to an internal host that happens to answer on port 80.
  if (u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  return ALLOWED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/**
 * The one form of a photo URL this cache fetches and files: `https`, the host in
 * lower case without a trailing dot, the path, and PCO's geometry if it carries
 * one this app would ask for (see photoGeometry). No port, no user info, no other
 * query parameter, no fragment: PCO picks the image by path and sizes it by `g`,
 * so anything else a caller adds would only name a new cache file for the same
 * bytes. Null for a URL this proxy will not fetch at all.
 *
 * What PCO hands the app (avatar.N.png?g=WxH%23) comes back unchanged, so the
 * files already on disk keep their names.
 */
export function canonicalPhotoUrl(raw: string): string | null {
  if (!isAllowedPhotoUrl(raw)) return null;
  const u = new URL(raw);
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  // From the raw text: the parser makes a bare trailing `#` (a crop flag that was
  // decoded once too often) an empty hash, indistinguishable from none.
  const q = raw.indexOf("?");
  const g = photoGeometry(q < 0 ? "" : raw.slice(q));
  return `https://${host}${u.pathname}${g ? `?g=${g}` : ""}`;
}

let cacheDir: string | null = null;

async function getCacheDir(): Promise<string> {
  if (!cacheDir) {
    const userDataPath = getUserDataPath();
    cacheDir = path.join(userDataPath, "cache", "photos");
    await fs.mkdir(cacheDir, { recursive: true });
  }
  return cacheDir;
}

function urlToFilename(url: string): string {
  const hash = crypto.createHash("sha256").update(url).digest("hex");
  // Try to preserve the extension from the URL for MIME type inference.
  const match = url.match(/\.(\w{2,5})(?:\?|$)/);
  const ext = match ? `.${match[1]}` : ".jpg";
  return `${hash}${ext}`;
}

/** Where `photoUrl` is on disk, or null when it has not been fetched yet. */
async function cachedPhotoPath(photoUrl: string): Promise<string | null> {
  const filePath = path.join(await getCacheDir(), urlToFilename(photoUrl));
  try {
    await fs.access(filePath);
    return filePath;
  } catch {
    return null;
  }
}

/** One fetch per upstream URL, so a reader never sees a half-written file. */
const inflight = new Map<string, Promise<string | null>>();

/** The photo at `photoUrl` on disk, fetched first if it is not there. Null when it is refused or cannot be had. */
export function getPhotoPath(photoUrl: string): Promise<string | null> {
  const url = canonicalPhotoUrl(photoUrl);
  if (url === null) {
    console.warn(`[photo-cache] refused to fetch a photo from outside PCO: ${scrub(photoUrl)}`);
    return Promise.resolve(null);
  }
  const running = inflight.get(url);
  if (running) return running;
  const p = loadPhoto(url).finally(() => inflight.delete(url));
  inflight.set(url, p);
  return p;
}

/** `photoUrl` is canonical: getPhotoPath has checked and rewritten it. */
async function loadPhoto(photoUrl: string): Promise<string | null> {
  try {
    const cached = await cachedPhotoPath(photoUrl);
    if (cached) return cached;

    // Failures are not cached: the next request re-attempts.
    const buffer = await fetchPhoto(photoUrl);
    if (!buffer) return null;
    const filePath = path.join(await getCacheDir(), urlToFilename(photoUrl));
    await storePhoto(filePath, buffer);
    return filePath;
  } catch (err) {
    console.error("[photo-cache] Error caching photo:", scrubError(err));
    return null;
  }
}

/** Files and bytes in the cache directory: what the last prune left, plus every write since. Null until a write or a prune has read the directory, and after a prune that could not delete something. */
let held: { files: number; bytes: number } | null = null;
/** Every write to the directory and every prune of it, one at a time, so two writes cannot both see room for one. */
const cacheWrites = new WriteQueue();
/** One line when the cache reaches a cap, not one per photo that makes room. */
const overflow = new OutageLog();

/** Prune to these caps (and by age), and hold what is left. */
async function pruneTo(maxBytes: number, maxFiles: number): ReturnType<typeof pruneCacheDir> {
  const r = await pruneCacheDir(await getCacheDir(), { label: "photos", maxAgeMs: MAX_AGE_MS, maxBytes, maxFiles });
  held = r.failed > 0 ? null : { files: r.keptFiles, bytes: r.keptBytes };
  return r;
}

/**
 * Write a fetched photo, keeping the directory under both caps at the moment of
 * writing. `/photos?u=` is unauthenticated and every distinct allowed URL is a new
 * file, so a cap enforced only by the daily prune would let the disk fill between
 * prunes. Throws, writing nothing, when the oldest files cannot be removed to make
 * room: pruneCacheDir has said why.
 */
function storePhoto(filePath: string, buffer: Buffer): Promise<void> {
  return cacheWrites.enqueue(async () => {
    const { maxBytes, maxFiles } = limits;
    const fits = (h: { files: number; bytes: number } | null): h is { files: number; bytes: number } =>
      h !== null && h.files + 1 <= maxFiles && h.bytes + buffer.length <= maxBytes;
    // The first write of a run reads the directory, through the same prune the day's sweep runs.
    if (held === null) await pruneTo(maxBytes, maxFiles);
    if (!fits(held)) {
      const r = await pruneTo(Math.floor(maxBytes * LOW_WATER) - buffer.length, Math.floor(maxFiles * LOW_WATER) - 1);
      const said = overflow.fail("photos", "full", Date.now());
      if (said.log) {
        console.warn(
          `[photo-cache] ${scrub(`the photo cache reached its cap of ${maxFiles} files or ${formatBytes(maxBytes)}; removed the ${r.removed} oldest to make room${said.note}. Many new photo URLs at once can mean something is asking /photos for made-up ones`)}`,
        );
      }
      if (!fits(held)) throw new Error("the photo cache is full and its oldest photos could not be removed");
    } else {
      const said = overflow.ok("photos", Date.now());
      if (said.log) console.log(`[photo-cache] ${scrub(`the photo cache is back under its cap${said.note}`)}`);
    }
    // Atomic: the file is served immutable, so a torn one would be kept for a year.
    await atomicWrite(filePath, buffer);
    held.files++;
    held.bytes += buffer.length;
  });
}

/** Tests only: hold the cache to smaller caps, or back to the real ones with no argument. */
export function __setPhotoCacheLimitsForTests(next?: { maxBytes: number; maxFiles: number }): void {
  limits = next ?? { maxBytes: MAX_BYTES, maxFiles: MAX_FILES };
}

/** A cached photo, and whether it is the size that was asked for. */
export interface SizedPhoto {
  path: string;
  /** True when this is the photo at its own geometry: the right image at the wrong size, so the caller must not cache it as the sized answer. */
  fellBack: boolean;
}

/** How long a smaller copy PCO failed to give is not asked for again. */
const SIZED_RETRY_MS = 5 * 60 * 1000;
/** How long a request waits on PCO for the small copy before the original on disk stands in. */
const SIZED_WAIT_MS = 1500;

/** `p`, or null if it has not settled within `ms`. `p` carries on regardless. */
function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = armTimeout(() => resolve(null), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
/** Failed sized URLs remembered at once. The URL comes from the request, so the
 *  memory is bounded rather than trusting callers to send few distinct ones. */
const MAX_FAILED_SIZED = 500;
/** Sized URL -> when PCO last failed it. */
const failedSized = new Map<string, number>();

function sizedRecentlyFailed(sizedUrl: string): boolean {
  const at = failedSized.get(sizedUrl);
  if (at === undefined) return false;
  if (Date.now() - at < SIZED_RETRY_MS) return true;
  failedSized.delete(sizedUrl);
  return false;
}

/** Remember a failed sized URL. True when this is news: nothing live recorded it. */
function recordSizedFailure(sizedUrl: string): boolean {
  const news = !sizedRecentlyFailed(sizedUrl);
  failedSized.delete(sizedUrl);
  failedSized.set(sizedUrl, Date.now());
  if (failedSized.size > MAX_FAILED_SIZED) {
    const oldest = failedSized.keys().next().value;
    if (oldest !== undefined) failedSized.delete(oldest);
  }
  return news;
}

/** Fetch the smaller copy, remembering a failure. Only the first of the shared waiters logs it. */
async function fetchSized(photoUrl: string, sizedUrl: string, size: number): Promise<string | null> {
  const got = await getPhotoPath(sizedUrl);
  if (!got && recordSizedFailure(sizedUrl)) {
    console.warn(
      `[photo-cache] PCO did not give a ${scrub(size)}px copy of ${scrub(photoUrl)}; serving it at its own geometry where it can be, retrying in ${scrub(SIZED_RETRY_MS / 60000)} min`,
    );
  }
  return got;
}

/** The first of `ps` to resolve to something, or null once all have resolved null. */
function firstFound<T>(ps: Promise<T | null>[]): Promise<T | null> {
  return new Promise((resolve) => {
    let pending = ps.length;
    for (const p of ps) {
      void p.then((v) => {
        if (v !== null) resolve(v);
        else if (--pending === 0) resolve(null);
      });
    }
  });
}

/**
 * The photo at `photoUrl`, at most `size` device pixels on its longest side; null
 * `size` means the geometry the URL already carries.
 *
 * The small copy comes from PCO's own resizer (avatar-geometry.ts), keyed on the
 * sized upstream URL, so an older full-size file is never handed out as the small one.
 *
 * PCO gets SIZED_WAIT_MS for it; after that the photo at its own geometry stands in
 * (`fellBack`), from disk or fetched alongside, whichever arrives first. The small
 * copy's fetch carries on. One failure costs one fetch and one line per SIZED_RETRY_MS.
 * Null only when neither copy can be had.
 */
export async function getSizedPhotoPath(rawUrl: string, size: number | null): Promise<SizedPhoto | null> {
  const photoUrl = canonicalPhotoUrl(rawUrl);
  if (photoUrl === null) return getPhotoPath(rawUrl).then(() => null); // refused, and said so
  // Canonical too: downscaleAvatarUrl only rewrites or appends `g`.
  const sizedUrl = size === null ? photoUrl : downscaleAvatarUrl(photoUrl, size);
  if (size === null || sizedUrl === photoUrl) {
    const hit = await getPhotoPath(photoUrl);
    return hit ? { path: hit, fellBack: false } : null;
  }

  const sizedHit = await cachedPhotoPath(sizedUrl);
  if (sizedHit) return { path: sizedHit, fellBack: false };

  // Neither of these rejects: getPhotoPath logs its own failure and returns null.
  const fetching = sizedRecentlyFailed(sizedUrl) ? null : fetchSized(photoUrl, sizedUrl, size);
  if (fetching) {
    const quick = await within(fetching, SIZED_WAIT_MS);
    if (quick) return { path: quick, fellBack: false };
  }
  const original = getPhotoPath(photoUrl).then((p) => (p ? { path: p, fellBack: true } : null));
  const sized = fetching?.then((p) => (p ? { path: p, fellBack: false } : null));
  return firstFound(sized ? [sized, original] : [original]);
}

/** Tests only: forget which small copies PCO has failed. */
export function __resetSizedFailuresForTests(): void {
  failedSized.clear();
}

/** Tests only: wait for every photo fetch in flight, including background ones. */
export async function __settlePhotoFetchesForTests(): Promise<void> {
  while (inflight.size > 0) await Promise.all(inflight.values());
}

/** Evict stale/oversized cached photos. Safe — pruned photos re-fetch on demand. */
export async function prunePhotoCache(): Promise<void> {
  const r = await cacheWrites.enqueue(() => pruneTo(limits.maxBytes, limits.maxFiles));
  if (r.removed > 0) {
    console.log(`[photo-cache] pruned ${scrub(r.removed)} file(s), freed ${scrub(formatBytes(r.freedBytes))}`);
  }
}

async function fetchPhoto(photoUrl: string): Promise<Buffer | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // redirect "manual" is load-bearing: only the first URL is checked against the
      // allowlist, so one redirect on any allowed host would reach the LAN. Real avatars
      // answer 200.
      const response = await fetch(photoUrl, {
        signal: AbortSignal.timeout(8000),
        redirect: "manual",
      });
      if (response.status >= 300 && response.status < 400) {
        console.warn(
          `[photo-cache] refused a redirect from ${scrub(photoUrl)} to ${scrub(response.headers.get("location") ?? "?")}`,
        );
        return null;
      }
      if (!response.ok) {
        console.error(`[photo-cache] Failed to fetch ${scrub(photoUrl)}: ${scrub(response.status)}`);
        if (response.status >= 400 && response.status < 500) return null; // don't retry client errors
        continue;
      }
      // A 200 that is a web page (captive portal) must not be kept: it is served immutable.
      // A denylist, not "must be image/*": a CDN that serves avatars as
      // binary/octet-stream is still serving avatars.
      const contentType = response.headers.get("content-type") ?? "";
      if (/^(text\/|application\/(json|xml))/i.test(contentType)) {
        console.error(`[photo-cache] refused a ${scrub(contentType)} body from ${scrub(photoUrl)}: not an image`);
        return null;
      }
      // The declared length is a fast path; readCapped is the guard (chunked responses declare none).
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
        console.error(`[photo-cache] refused ${scrub(declared)} declared bytes from ${scrub(photoUrl)} (over cap)`);
        return null;
      }
      const buf = await readCapped(response, MAX_IMAGE_BYTES);
      if (!buf) {
        console.error(`[photo-cache] refused an over-cap body from ${scrub(photoUrl)}`);
        return null;
      }
      return buf;
    } catch (err) {
      // One template, no trailing arguments: a `%s` in the URL then has nothing to eat.
      console.error(`[photo-cache] fetch attempt ${scrub(attempt + 1)} failed for ${scrub(photoUrl)}: ${scrubCause(err)}`);
    }
  }
  return null;
}
