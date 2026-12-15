// Planning Center Online client (Basic Auth: App ID + Secret).
// Flattens JSON:API responses to slim DTOs. ~30s in-memory cache.

import type { PcoAttachmentDTO, PcoItemTypeColor, PcoLiveDTO, PersonCardDTO, PlanDTO, PlanItemDTO, ServiceTypeDTO, TeamMemberDTO, TeamPositionDTO } from "../types/stage.js";
import { scheduleItems } from "./automation-item-schedule.js";
import { setAvatarGeometry } from "./avatar-geometry.js";
import { formatHms, formatSignedHms } from "./duration-format.js";
import { errorMessage, fetchFailureMessage } from "./errors.js";
import type { PlanNoteDTO } from "./plan-note-checklist.js";
import { isServiceEndHeader, isServiceStartHeader } from "./pco-plan-markers.js";
import { PcoRateLimit, describeRate, readRateHeaders, type RateStatus } from "./pco-rate-limit.js";
import { parsePrepTagName, type TaggedPeople } from "./pco-prep-tags.js";
import { pickServiceTime } from "./pick-service-time.js";
import { projectedEndShiftSec } from "./projected-end-shift.js";
import { OutageLog, RepeatLog } from "./repeat-log.js";
import { serviceWindow } from "./service-window.js";

/**
 * PCO rejected the credentials (401).
 *
 * Its own type because it is a CONFIGURATION fault, not a transient one:
 * retrying cannot fix it, so callers on a timer must stand down rather than
 * ask again every tick. Matching on the message text instead would break the
 * moment the wording changed — and the wording is operator-facing copy.
 */
/** A 404 from PCO: the thing asked for does not exist. A real answer, not a failure. */
export class PcoNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PcoNotFoundError";
  }
}

/** Planning Center did not answer within the request's limit. A plain message, because Node's
 *  "The operation was aborted due to timeout" reached the operator's toast. */
export class PcoTimeoutError extends Error {
  constructor(readonly seconds: number, cause: unknown) {
    super(`Planning Center did not answer within ${seconds} s`, { cause });
    this.name = "PcoTimeoutError";
  }
}

export class PcoAuthError extends Error {
  constructor() {
    super("PCO auth failed — check App ID/Secret in Integrations settings");
    this.name = "PcoAuthError";
  }
}

import { scrub } from "./scrub.js";
import { retryAfterMs } from "./retry-after.js";
import { secretsMatch } from "./secret-compare.js";
import { armTimeout, backoffMs } from "./timers.js";
import { PCO_BASE, PcoNotConfigured, PcoUrlRefused, isPcoId, pcoAttachmentId, pcoId, pcoSegment, pcoUrl, pcoUrlOf, type PcoUrl } from "./pco-path.js";

/** Longest reason PCO's answer may add to the message an operator reads. */
const MAX_REASON = 120;
/** How much of a refused answer's body the log keeps: enough for PCO's errors, not a gateway's whole HTML page. */
const MAX_LOGGED_BODY = 2000;

/** The short reason in a refused PCO answer: the first JSON:API error's title (else
 *  detail), otherwise the status text. The raw body can be a page of JSON and belongs in
 *  the log, not in the toast built from this message. */
function refusalReason(statusText: string, body: string): string {
  let reason = "";
  try {
    const first = (JSON.parse(body) as { errors?: { title?: unknown; detail?: unknown }[] }).errors?.[0];
    for (const field of [first?.title, first?.detail]) {
      // One line: a title or detail with a line break in it would split the message an operator reads.
      const line = typeof field === "string" ? field.replace(/\s+/g, " ").trim() : "";
      if (line) {
        reason = line;
        break;
      }
    }
  } catch {
    // Not JSON (a gateway's HTML page, say): the status text says it.
  }
  reason ||= statusText || "no reason given";
  return reason.length > MAX_REASON ? `${reason.slice(0, MAX_REASON)}…` : reason;
}

/** How much of a 200 that is not JSON the log keeps: enough to name a gateway's or a portal's page. */
const MAX_NOT_JSON_SHOWN = 120;

/** Planning Center's body as JSON, or a plain error naming neither the body nor the URL (the
 *  message reaches toasts and once-per-outage loggers, so it must not vary) with `report` handed
 *  the line that does. A 200 from a gateway or a captive portal is an HTML page, and
 *  `response.json()` would have thrown a bare SyntaxError with no [pco] line at all. */
function pcoJson<T>(url: PcoUrl, body: string, report: (line: string) => void): T {
  try {
    return JSON.parse(body) as T;
  } catch {
    const start = body.slice(0, MAX_NOT_JSON_SHOWN).replace(/\s+/g, " ").trim();
    report(`Planning Center answered ${scrub(url)} with something that is not JSON: ${scrub(start)}`);
    throw new Error("Planning Center answered with something that is not JSON");
  }
}

/** What an attempt that got no answer says on its [pco] line. */
function unanswered(err: unknown): string {
  return err instanceof PcoTimeoutError
    ? `timed out after ${err.seconds} s`
    : `failed: ${fetchFailureMessage(err, new URL(PCO_BASE).host)}`;
}

/** URLs whose 404 run is open, oldest first, so the log's memory of them stays bounded. */
const MAX_NOT_FOUND_URLS = 256;
const notFound = new OutageLog();
const notFoundUrls = new Set<string>();

/** A polled read answered 404: one line per URL per outage (the status is the kind, so a body that
 *  varies per request is not news), and a reminder every quarter hour it keeps failing. */
function logNotFound(url: PcoUrl, line: string): void {
  const key = String(url);
  if (!notFoundUrls.has(key) && notFoundUrls.size >= MAX_NOT_FOUND_URLS) {
    const oldest = notFoundUrls.values().next().value!;
    notFoundUrls.delete(oldest);
    notFound.forget(oldest);
  }
  notFoundUrls.add(key);
  const d = notFound.fail(key, "404", Date.now());
  if (d.log) console.log(`[pco] ${scrub(line)}${scrub(d.note)}`);
}

/** A URL that answered 404 and now reads: say so once, and end its outage. */
function readAfterNotFound(url: PcoUrl): void {
  const key = String(url);
  if (!notFoundUrls.has(key)) return;
  const d = notFound.ok(key, Date.now());
  if (!d.log) return;
  notFoundUrls.delete(key);
  console.log(`[pco] ${scrub(url)} reads again${scrub(d.note)}`);
}

/** A refused PCO answer's operator-facing reason, with the start of the body on a tagged
 *  log line, so the message stays readable and the evidence stays in /log. A 404 is an
 *  answer (no such person, plan or item), often expected, so it is logged as information
 *  rather than as a warning. */
function refusal(url: PcoUrl, response: Response, body: string, polled = false): string {
  const logged = (body || response.statusText).slice(0, MAX_LOGGED_BODY);
  if (response.status === 404) {
    // A followed plan deleted in Planning Center answers 404 on every live poll, so a polled read is
    // logged once per outage (logNotFound); an operator's action is logged every time.
    const line = `${scrub(response.status)} from ${scrub(url)}: ${scrub(logged)}`;
    if (polled) logNotFound(url, line);
    else console.log(`[pco] ${scrub(line)}`);
  } else console.warn(`[pco] ${scrub(response.status)} from ${scrub(url)}: ${scrub(logged)}`);
  return refusalReason(response.statusText, body);
}

/**
 * Every version Planning Center SERVICES publishes, newest first.
 *
 * THIS LIST IS PER PRODUCT AND IS NOT TRANSFERABLE. See the note on
 * `resolvePcoApiVersion` for the trap; the short version is that each PCO
 * product keeps its own, entirely independent, list of dates, and a date that is
 * current for one product is very likely to be unpublished — and therefore
 * silently downgraded — on another.
 *
 * Read from https://api.planningcenteronline.com/services/v2/documentation on
 * 2026-09-11, which serves this list as JSON without a credential.
 */
export const SERVICES_API_VERSIONS = ["2018-11-01", "2018-08-01"] as const;
export type ServicesApiVersion = (typeof SERVICES_API_VERSIONS)[number];

/**
 * The Services API version this client is written against.
 *
 * PCO versions each product by DATE, selected with an `X-PCO-API-Version:
 * YYYY-MM-DD` request header. Send no header at all and the version is whatever
 * is configured as the app's default in PCO's developer console: a setting that
 * lives outside this repository, differs between installs, and is older than
 * whatever the code was written against. Pinning here makes the contract a
 * property of the code rather than of one org's console.
 *
 * Deliberately an exact date, never a "give me the newest" sentinel. A floating
 * request would let a PCO release change field names, defaults or pagination
 * under a running install with no change in this repository.
 *
 * The TYPE is the guard. `ServicesApiVersion` is a union of the dates Services
 * actually publishes, so pasting another product's date here does not compile —
 * which is exactly how the Calendar pin went wrong for a year. pco-api-version.test.ts
 * checks the same thing at runtime, by resolving the pin the way PCO does.
 *
 * Services publishes exactly two versions: 2018-08-01, deprecated and documented
 * as "now identical to 2018-11-01", and 2018-11-01. So this is both the newest
 * and the only one with distinct behaviour. The one documented difference is that
 * 2018-11-01 makes the `/people` endpoint respect the "Can view people not on My
 * Teams" permission; this client calls no `/people` endpoint.
 *
 * To bump: read the version list at
 * https://api.planningcenteronline.com/services/v2/documentation — SERVICES's own,
 * never another product's — add the new date to SERVICES_API_VERSIONS, read its
 * `details` for field or pagination changes, then change this string.
 */
export const PCO_API_VERSION: ServicesApiVersion = "2018-11-01";

/**
 * Every version Planning Center PEOPLE publishes, newest first. People's own
 * list, never Services' (see CALENDAR_API_VERSIONS in pco-calendar-service.ts for
 * what a copied date costs). Read from
 * https://api.planningcenteronline.com/people/v2/documentation on 2026-10-22.
 */
export const PEOPLE_API_VERSIONS = [
  "2026-10-05",
  "2026-06-04",
  "2025-11-10",
  "2025-07-17",
  "2025-07-02",
  "2025-03-20",
  "2024-09-12",
  "2023-03-21",
  "2023-02-15",
  "2022-07-14",
  "2022-01-28",
  "2022-01-05",
  "2021-08-17",
  "2020-07-22",
  "2020-04-06",
  "2019-10-10",
  "2019-01-14",
  "2018-08-01",
] as const;
export type PeopleApiVersion = (typeof PEOPLE_API_VERSIONS)[number];

/**
 * The People API version the by-ID person read is written against: People's
 * newest. Its one change since 2025-11-10 (`resource_permission_flags` became
 * `selective_access`) is on an attribute getPerson does not read; it reads
 * `name`, `first_name`, `last_name` and `avatar`, present across the range.
 */
export const PEOPLE_API_VERSION: PeopleApiVersion = "2026-10-05";
const PEOPLE_BASE = "https://api.planningcenteronline.com/people/v2";

/**
 * The version PCO will actually serve for `requested`, given what `published` has.
 *
 * PCO's documented algorithm: the newest published version at or BEFORE the
 * requested date. There is no error, no warning and no header saying it happened
 * — an unpublished date is silently downgraded, and the only way to notice is to
 * compare a response against the shape you expected.
 *
 * This exists because that silence cost a year. The Calendar client was pinned to
 * `2018-11-01`, copied across from Services with a comment explaining that one app
 * should state one contract date. Calendar has never published 2018-11-01: its
 * versions are 2018-08-01, 2020-04-08, 2021-07-20, 2022-07-07 and 2026-06-22. So
 * every Calendar request resolved to 2018-08-01, the oldest version Calendar has,
 * five revisions behind current — while Services, reading the same string, landed
 * on its own newest. Nothing failed, nothing logged, and the comment telling the
 * next reader how to bump it was never acted on because the shared-date reasoning
 * looked like a reason not to.
 *
 * A version string is a fact about ONE product. The two lists above and in
 * pco-calendar-service.ts are per product for that reason, and the test asserts
 * `resolvePcoApiVersion(list, pin) === pin` for each — a pin that resolves to
 * something else is a pin that is not in force.
 *
 * @param published every date the product publishes, in any order.
 * @returns the version PCO serves, or null when `requested` predates them all
 *   (PCO answers 400 for a date before a product's first version).
 */
export function resolvePcoApiVersion(published: readonly string[], requested: string): string | null {
  // Lexicographic comparison is date order for zero-padded YYYY-MM-DD, which is
  // the only shape PCO publishes or accepts.
  let best: string | null = null;
  for (const v of published) {
    if (v <= requested && (best === null || v > best)) best = v;
  }
  return best;
}

/**
 * Is `candidate` an absolute URL on the same origin as `base`?
 *
 * Used before following a URL that arrived in a response body and will be sent
 * the operator's PCO credentials. Origin, not prefix: a string test would accept
 * `https://api.planningcenteronline.com.evil.example/`. Anything unparseable,
 * relative, or off-origin is rejected, and the caller falls back to a URL it
 * built itself.
 */
export function sameOrigin(candidate: unknown, base: string): candidate is string {
  if (typeof candidate !== "string" || !candidate) return false;
  try {
    return new URL(candidate).origin === new URL(base).origin;
  } catch {
    return false;
  }
}

/**
 * The offset of the next page, as a NUMBER.
 *
 * PCO's `links.next` is the same endpoint with `offset` advanced, so the only
 * thing worth taking from it is that integer. Everything else -- host, path,
 * every other query parameter -- we already have, because we built the request
 * that produced this response.
 *
 * Taking a number rather than a URL is what makes following a page structurally
 * safe. pcoUrlFrom rebuilt the host from a constant, which closed the hole, but
 * the path and query still came off the wire; an integer cannot carry a host, a
 * path, or anything else. There is no longer any string from a PCO response body
 * that reaches fetch().
 *
 * @returns the offset, or null when there is no next page or it is not a number.
 */
export function nextOffset(candidate: unknown): number | null {
  if (typeof candidate !== "string" || !candidate) return null;
  let raw: string | null;
  try {
    raw = new URL(candidate).searchParams.get("offset");
  } catch {
    return null;
  }
  // An EMPTY offset is not zero. Number("") is 0, which would send the loop back
  // to the first page and then round again for ever -- a hang on a live server,
  // found by the test below rather than on a Sunday.
  if (raw === null || raw.trim() === "") return null;
  const n = Number(raw);
  // Finite, non-negative, integral. Number() on anything else gives NaN, and a
  // negative or fractional offset is not something PCO produces.
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** The same URL with `offset` set. Built from OUR url, never from the response. */
export function withOffset(url: PcoUrl, offset: number): PcoUrl {
  const u = new URL(url);
  u.searchParams.set("offset", String(offset));
  return pcoUrlOf(u);
}

/** A PCO collection response, carrying the pagination link PCO puts beside it. */
export type PcoPage<T extends PcoNode = PcoNode> = PcoResponse<T> & { links?: { next?: string } };

/**
 * Walk every page of a PCO collection, handing each page to `onPage`.
 *
 * ONE loop, for every paginated reader in this app. It was three verbatim
 * copies — two here and a third in pco-calendar-service.ts — and pagination
 * that is right in one place and subtly wrong in the other two is this
 * repository's most expensive recurring mistake. The rules below are exactly the
 * kind that drift:
 *
 *  - An OFFSET, not a URL. `links.next` arrives in a response BODY and the
 *    request it would feed carries the operator's App ID and secret; it used to
 *    be handed straight back to request(), so a redirected or spoofed response
 *    could walk those credentials to another host. An integer cannot carry a
 *    host, a path or a scheme, so no string from a PCO response body reaches
 *    fetch() at all — the rest of the URL is the one we built.
 *  - STRICTLY FORWARD. A next-link that repeats or rewinds the offset would
 *    otherwise fetch the same page for ever. PCO does not do that, which is
 *    exactly why nothing would catch it if it started.
 *  - BOUNDED, and reaching the bound is LOGGED. A bound is the right defence
 *    against a runaway loop, but exiting on it is otherwise indistinguishable
 *    from having read everything, and a caller cannot tell a whole month from
 *    the first `maxPages × per_page` of it. Two of the three copies truncated in
 *    total silence; absence with no signal is the failure this guards against.
 *
 * `label` is the log tag the truncation warning carries, so an operator reading
 * /log can tell which collection came back short.
 */
export async function readPcoPages<T extends PcoNode = PcoNode>(
  firstUrl: PcoUrl,
  maxPages: number,
  label: string,
  request: (url: PcoUrl) => Promise<PcoPage<T>>,
  onPage: (page: PcoPage<T>) => void,
): Promise<void> {
  // Highest offset already asked for, so a next-link that does not move forward
  // ends the loop instead of fetching one page for ever.
  let seenOffset = -1;
  let url: PcoUrl | null = firstUrl;
  let rows = 0;

  for (let page = 0; url && page < maxPages; page++) {
    const json: PcoPage<T> = await request(url);
    rows += Array.isArray(json.data) ? json.data.length : 1;
    onPage(json);
    const offset = nextOffset(json.links?.next);
    url = offset === null || offset <= seenOffset ? null : withOffset(url, offset);
    seenOffset = offset ?? seenOffset;
  }

  // `url` still set means the bound stopped us, not PCO. `label` is a caller's
  // constant today, but the house rule for this file is that EVERY value
  // interpolated into a log line goes through scrub — a rule with one exception
  // is a rule the next tag gets added to as a second exception.
  if (url) {
    console.warn(
      `[${scrub(label)}] page limit reached after ${scrub(rows)} row(s); the rest of this collection was not read`,
    );
  }
}

/**
 * A URL that arrived in a PCO response body, REBUILT on our own origin.
 *
 * sameOrigin() checks and then hands the original string on. That is correct --
 * a string whose origin equals PCO's cannot point anywhere else -- but the value
 * reaching fetch() is still the one that came off the wire, and every request it
 * makes carries the operator's App ID and secret in an Authorization header.
 *
 * This returns a URL whose HOST comes from the constant, and only the path and
 * query from the candidate. So the host is not checked-and-trusted, it is never
 * taken from the response at all: there is no string an upstream could return
 * that sends the credentials somewhere else, including through a redirect chain
 * or a URL parser disagreement.
 *
 * That sentence was FALSE for two years, and the guard written to prove it did
 * not notice. The path and query used to be spliced back together as a STRING
 * and handed to `new URL(path, origin)` -- and a path beginning `//` is not a
 * path to that constructor, it is a PROTOCOL-RELATIVE URL. So
 * `https://api.planningcenteronline.com//attacker.test/x` passed sameOrigin
 * honestly (the origin really does match), produced the pathname
 * `//attacker.test/x`, and re-resolved to `https://attacker.test/x` -- with the
 * operator's App ID and secret attached. `\\attacker.test` reached the same
 * place, because WHATWG folds a backslash to a slash for a special scheme, so no
 * check on the RAW string would have caught it either.
 *
 * The fix is to stop round-tripping through a string. Assigning `.pathname` on a
 * URL object sets a component; it cannot reach the origin, where the two-argument
 * constructor can. Latent rather than live when found -- nothing was passing a
 * response-body string in -- but the boundary is the entire justification for
 * `requestProduct` being public, so it has to be true rather than nearly true.
 *
 * It also gives static analysis something it can see. CodeQL reads a
 * user-defined type predicate as an ordinary boolean, so the guarded string
 * stayed tainted and js/request-forgery fired at critical on the release PR;
 * building on a hardcoded base is the documented remediation for that query.
 *
 * @returns the rebuilt URL, or null when the candidate is not PCO's.
 */
export function pcoUrlFrom(candidate: unknown): PcoUrl | null {
  if (!sameOrigin(candidate, PCO_BASE)) return null;
  try {
    return pcoUrlOf(new URL(candidate));
  } catch {
    return null;
  }
}

/**
 * The one URL that reaches `fetch`, forced onto PCO's own origin.
 *
 * Defence in depth rather than a second opinion: every caller already builds on
 * PCO_BASE, so for correct callers this returns the same string it was given.
 * It exists so that "the host cannot be moved" is enforced at the point the
 * credentials are attached, instead of being a property every call site has to
 * remember. A caller that hands over something off-origin gets PCO's host and
 * that caller's path, never the other host.
 *
 * Throwing is deliberate: an unparseable URL here means a caller built one
 * wrong, and a request that quietly went somewhere else with the operator's app
 * id and secret on it is not a failure to swallow.
 */
export function pinnedToPco(url: string): PcoUrl {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PcoUrlRefused(`pcoFetch was handed a URL it cannot parse: ${scrub(url)}`);
  }
  // A service type or plan id is spliced into the path, and
  // `.../service_types/1/../../../people/v2/people?x=` is what a caller's id can
  // turn into. fetch resolves the dot segments, so the credentials would go to
  // another PCO product's endpoint than the one this URL was built for, and the
  // parse above cannot see it: it only sees the resolved path. Checked on the
  // string as it was handed over (a backslash counts as a slash, as the URL
  // parser reads it). Real ids are numbers; nothing legitimate has a `..` segment.
  if (/[/\\](?:\.|%2e){2}(?:[/\\]|$)/i.test(url.split(/[?#]/, 1)[0])) {
    throw new PcoUrlRefused(`pcoFetch was handed a URL that climbs out of its path: ${scrub(url)}`);
  }
  // The same rebuild pcoUrlFrom uses. The two differ only in what they do with a
  // candidate that is not PCO's — reject, or force — never in how the URL is put
  // back together, which is where the protocol-relative bug lived.
  return pcoUrlOf(parsed);
}

// Tiered cache TTLs. Slow-changing metadata used to share a single 30s TTL with
// everything, which re-pulled it constantly (the live timer polls every 1–4s and
// the auto-advance check reads plan times every tick). Split by volatility:
//   LONG   — effectively static within a service day (service types, note
//            categories, team positions, plan service times).
//   MEDIUM — plan content that can still be edited up to service time (plan list,
//            plan items, team members, attachments). Context-dependent: shorter
//            inside a service window, see mediumTtlMs.
//   getLive() stays UNCACHED — it's the live timer and must be real-time.
const CACHE_TTL_MS = 30_000; // default / fallback
const TTL_LONG_MS = 15 * 60_000;
const TTL_MEDIUM_MS = 3 * 60_000;
/**
 * The MEDIUM tier while a service window is open.
 *
 * Three minutes is right for the 95% of the week that is not a service: plan
 * content barely moves and every re-pull is a request against a rate-limited
 * cloud API. It is wrong for the hours either side of a service, which is
 * precisely when someone is editing the plan and a stage display is showing the
 * result. 45s is short enough that an edit lands before the next thing happens on
 * stage and long enough that the live timer's ~1 Hz reads still coalesce onto one
 * request.
 */
const TTL_MEDIUM_WINDOW_MS = 45_000;

/**
 * The MEDIUM TTL for right now — read when an entry is READ, not when it is
 * written (see `cacheGet`).
 *
 * Evaluating at write time would stamp an absolute expiry onto the entry and
 * freeze the decision: an entry written three minutes before a window opens would
 * live out its full three minutes inside the window, and the tightening would not
 * take effect until the entry it was meant to shorten had already expired on its
 * own. Read-time evaluation means an entry that is READ inside a window is judged
 * by the window's TTL however long ago it was written. (An entry written inside a
 * window and not read until after it closed gets the full three minutes — correct,
 * and asserted in pco-window-ttl.test.ts.)
 *
 * "In a window" is `serviceWindow`'s definition — PCO plan times plus the
 * operator's configured lead and tail — and not a second one. It compares instants
 * against plan times, so there is no calendar-date or hour-of-day question here
 * and nothing that could disagree with the app time zone.
 *
 * Note this ignores `reconnectSchedule.enabled`, which switches the integration
 * reconnect back-off, not the freshness of PCO data. See the roster tick, which
 * reads the window the same way.
 */
function mediumTtlMs(): number {
  return serviceWindow.isActive() ? TTL_MEDIUM_WINDOW_MS : TTL_MEDIUM_MS;
}

// A request that FAILED is cached for this long, and no longer. Not caching a
// failure at all was the other half of the mistake: getLive() calls getPlanTimes
// on every live tick (~1/s during a service), and its only rate limiter is this
// cache, so a PCO incident turned into ~1 req/s of retries per failing endpoint
// and the app rate-limited itself out of PCO's quota. Long enough to throttle a
// retry storm, short enough that a blip does not blank the countdown for the
// fifteen minutes a success is held for.
const TTL_FAILED_MS = 30_000;
/** Short-lived cache for attachment `open` signed URLs. PCO documents ~1h links,
 *  but measured against a live plan on 2026-09-03 one worked at +1, +2 and +3
 *  minutes and was rejected with HTTP 403 at +4 — a real lifetime between 3 and 4
 *  minutes. This TTL is only a first line; the real guard is pco-attachment-cache
 *  re-opening on a 401/403. */
const ATTACH_OPEN_TTL_MS = 2 * 60_000;
/** Retry budget for transient PCO failures (429 / 5xx / network). */
/** Pagination ceiling for /services/v2 collections. 100 × 6 is far past the
 *  longest plan or attachment list this has to draw, and a bound is what stops a
 *  malformed next-link becoming an infinite loop. Reaching it warns; see
 *  readPcoPages. */
const MAX_PAGES = 6;

const MAX_RETRIES = 3;
/**
 * Concurrent in-flight PCO requests when there is headroom.
 *
 * NOT a budget calculation. PCO's limit is dynamic and per-endpoint — its own
 * documentation says applications "should never hard-code rate limit values", and
 * its staff say on the record to rely on the response headers; one report saw a
 * limit of 10 where the default is 100. The comment that stood here reasoned in
 * prose about "roughly 100 per 20s", which is exactly the hard-coded value the
 * docs warn against.
 *
 * So this is a fan-out ceiling — what stops a refresh across every service type
 * becoming one burst — and the REAL limiter is `rateLimit`, which reads what PCO
 * says on every response and drops the ceiling to TIGHT_CONCURRENT before PCO
 * has to refuse anything.
 */
const MAX_CONCURRENT = 4;
/** The ceiling while consumption is past the high-water mark. One in flight is
 *  still forward progress; it just stops the app spending its remaining headroom
 *  four requests at a time. */
const TIGHT_CONCURRENT = 1;
/**
 * Fraction of the observed limit at which the app starts holding back, and the
 * fraction it must fall back below to be clear again.
 *
 * Two thresholds, not one: a single line at 0.75 flaps on every request that
 * crosses it, and each crossing is a log line and a cadence change. The gap is
 * what makes "tight" and "recovered" each happen once per real episode.
 */
const RATE_TIGHT_AT = 0.75;
const RATE_CLEAR_AT = 0.5;
/**
 * How long an observation is trusted.
 *
 * The headers describe a window that has moved on. Past two periods there is no
 * reason to believe the count, and holding back on a stale one would throttle the
 * app for an episode that ended. Falls back to a generous default when PCO sends
 * no period.
 */
const RATE_STALE_PERIODS = 2;
const RATE_DEFAULT_PERIOD_S = 20;
// Per-request PCO logging (~2 lines per uncached /live, ~1 Hz during a service) is
// off unless STAGE_UTILITY_DEBUG=1 — keeps an unrotated stdout log from ballooning.
const DEBUG_PCO = process.env.STAGE_UTILITY_DEBUG === "1";

/** One place, so the roster reader and the targeted invalidator cannot drift. */
function teamMembersCacheKey(appId: string, serviceTypeId: string, planId: string): string {
  return `team:${appId}:${serviceTypeId}:${planId}`;
}

/** True for PCO's auto-generated "initials" placeholder avatar (served at
 *  …/uploads/initials/AB.png when a person has no uploaded photo). Real photos
 *  live under …/uploads/person/…, so this reliably flags "no real photo". */
function isInitialsAvatar(url: string): boolean {
  return /\/uploads\/initials\//i.test(url);
}

/**
 * A person's photo from PCO attributes, tried in order: the first attribute set
 * with any photo field wins. PCO's auto-generated initials placeholder counts as
 * no photo, so the kiosk shows its own default avatar; a real photo is upgraded
 * from the 224px default to a near-native crop.
 */
function personPhoto(...attrSets: Array<Record<string, unknown> | undefined>): string | null {
  let url: string | null = null;
  for (const a of attrSets) {
    if (!a) continue;
    url =
      (a.photo_thumbnail_url != null && String(a.photo_thumbnail_url)) ||
      (a.photo_url != null && String(a.photo_url)) ||
      (a.avatar != null && String(a.avatar)) ||
      (a.photo_thumbnail != null && String(a.photo_thumbnail)) ||
      null;
    if (url) break;
  }
  if (!url || isInitialsAvatar(url)) return null;
  return highResAvatar(url);
}

/** Near-native size to request from PCO. Source originals are ~1000px square, so
 *  this is the practical ceiling — bigger just upscales. PCO returns a 224×224
 *  thumbnail by default, far too small for the large kiosk cards. */
const AVATAR_PX = 1000;

/** Upgrade a PCO avatar URL to high resolution. PCO's `?g=WxH#` param controls
 *  geometry (# = centered crop); rewrite an existing geometry or append one. */
function highResAvatar(url: string): string {
  return setAvatarGeometry(url, `${AVATAR_PX}x${AVATAR_PX}%23`);
}

/** One PCO plan row → PlanDTO. Shared by the future and past listings. */
function toPlanDTO(item: PcoNode): PlanDTO {
  return {
    id: item.id,
    title: String(item.attributes.title ?? item.attributes.series_title ?? item.attributes.dates ?? "Untitled"),
    seriesTitle:
      item.attributes.series_title != null && String(item.attributes.series_title) !== ""
        ? String(item.attributes.series_title)
        : null,
    sortDate: item.attributes.sort_date != null ? String(item.attributes.sort_date) : null,
    dates: item.attributes.dates != null ? String(item.attributes.dates) : null,
  };
}

/**
 * A cached value and how long it lives.
 *
 * `ttl` may be a function, which is resolved on every READ rather than stamped
 * into an absolute expiry at write time. That is what lets the MEDIUM tier
 * shorten the moment a service window opens, including for entries already
 * sitting in the cache.
 */
interface CacheEntry<T> {
  value: T;
  writtenAt: number;
  ttl: number | (() => number);
}

/** A plan's "service" plan_time — one per service occurrence (e.g. 9am, 11am). */
interface ServiceTime {
  id: string;
  startsAt: string;
  endsAt: string | null;
}

/** Any of a plan's times: service occurrences, rehearsal, call times, and the
 *  named ones a church adds for its own cues. Named times are the only exact
 *  clock PCO offers for a point inside a plan — Items carry no time at all. */
interface PlanTime extends ServiceTime {
  name: string | null;
  timeType: string;
}

/**
 * Current + next item titles from the PLAN order (the authoritative rundown),
 * given the live item id. "next" skips header rows; with no live item yet it's the
 * first non-header item. Drives the Current/Next display blocks from PCO, so an
 * off-plan ProPresenter playlist can't leak an item that isn't in today's plan.
 */
export function resolvePlanCurrentNext(
  items: PlanItemDTO[],
  currentItemId: string | null,
): { currentItemTitle: string | null; nextItemTitle: string | null } {
  if (items.length === 0) return { currentItemTitle: null, nextItemTitle: null };
  const idx = currentItemId ? items.findIndex((i) => i.id === currentItemId) : -1;
  const current = idx >= 0 ? items[idx] : null;
  let next: PlanItemDTO | null = null;
  for (let i = idx + 1; i < items.length; i++) {
    if (items[i].itemType !== "header") {
      next = items[i];
      break;
    }
  }
  return { currentItemTitle: current?.title ?? null, nextItemTitle: next?.title ?? null };
}

// Generic JSON:API node from PCO. Exported because every PCO product speaks the
// same JSON:API dialect, so a client for another one (Calendar) parses the same
// shape rather than declaring its own copy of it.
export interface PcoNode {
  id: string;
  type?: string;
  attributes: Record<string, unknown>;
  relationships?: Record<string, { data: { id: string; type: string } | null | { id: string; type: string }[] }>;
}

export interface PcoResponse<T extends PcoNode = PcoNode> {
  data: T | T[];
  included?: PcoNode[];
}

/** Normalise PCO's item-type arrays. Anything without a usable name + #rrggbb is
 *  dropped rather than guessed at. */
function toItemColors(raw: unknown, custom: boolean): PcoItemTypeColor[] {
  if (!Array.isArray(raw)) return [];
  const out: PcoItemTypeColor[] = [];
  for (const e of raw) {
    const name = typeof e?.name === "string" ? e.name.trim() : "";
    const color = typeof e?.color === "string" ? e.color.trim().toLowerCase() : "";
    if (!name || !/^#[0-9a-f]{6}$/.test(color)) continue;
    out.push({ name, color, custom });
  }
  return out;
}

/** The Planning Center account a request is made with. */
export interface PcoAccount {
  readonly appId: string;
  readonly secret: string;
}

/** What the countdown counts to before a service: the plan's first item, or the service time. */
export type CountdownTarget = "plan-start" | "service-time";

/** One live reading of an item's length, and the two PCO values it was made of. */
interface LiveLengthReading {
  itemId: string;
  liveStartAt: string;
  lengthSec: number | null;
  /** The rundown's Item.length. */
  planLen: number;
  /** Live's ItemTime length_offset. */
  offset: number;
}

class PcoService {
  // The account every read is made with, set by the integration manager from the saved
  // credentials. Each read takes it once, as its last parameter (the account in use by
  // default), makes all its requests with it and keys its cache entries by its App ID, so
  // a read never answers one account with another's data. A caller making several reads
  // takes it once too and passes it to each.
  private appId: string | null = null;
  private secret: string | null = null;
  private countdownTarget: CountdownTarget = "plan-start";
  private readonly configureListeners: ((changed: boolean) => void)[] = [];

  get configured(): boolean {
    return !!(this.appId && this.secret);
  }

  /** Use these credentials from now on (null for none). `changed` tells each listener
   *  whether they differ from the last. */
  configure(appId: string | null, secret: string | null): void {
    const changed = appId !== this.appId || !secretsMatch(secret ?? "", this.secret ?? "");
    this.appId = appId;
    this.secret = secret;
    for (const listener of this.configureListeners) listener(changed);
  }

  setCountdownTarget(target: CountdownTarget): void {
    this.countdownTarget = target;
  }

  onConfigure(listener: (changed: boolean) => void): void {
    this.configureListeners.push(listener);
  }

  /** How many service types these credentials can see: credentials that may not be the
   *  ones in use, checked through this client's gate, rate limit and cache, without
   *  changing the account the app reads with. */
  async checkCredentials(appId: string, secret: string): Promise<number> {
    return (await this.listServiceTypes({ appId, secret })).length;
  }

  /** Whether `acct` is still the account in use: for a read that ran across a configure. */
  inUse(acct: PcoAccount): boolean {
    return acct.appId === this.appId && secretsMatch(acct.secret, this.secret ?? "");
  }

  /** The account in use, for one read to make all its requests with. */
  account(): PcoAccount {
    if (!this.appId || !this.secret) throw new PcoNotConfigured();
    return { appId: this.appId, secret: this.secret };
  }

  /** One-shot: log the Live session's available actions the first time we drive it. */
  private static loggedLiveActions = false;
  private inFlight = 0;
  private pending: (() => void)[] = [];
  /**
   * How long one attempt may take, headers and body, before it is abandoned.
   *
   * Without a limit a stalled connection held its request slot for undici's
   * defaults, minutes, and four of them queued every Planning Center read behind
   * them, the 1 Hz live reading included, with nothing logged. Every caller is a
   * JSON:API read or an operator's POST of at most one page (per_page=100), so a
   * plain read gets 15 s. The plan's items get twice that: the one compound read
   * carrying every song's arrangement (lyrics and chord charts) beside its notes,
   * and the rundown cannot draw without it. Neither number is measured; both are
   * far past a healthy answer and far short of undici's. Each retry gets a fresh
   * limit, so a read that stalls on every attempt holds its slot about 4 x 15 s
   * plus 7 s of backoff, roughly 67 s, and a plan's items about 4 x 30 s + 7 s,
   * roughly 127 s. A POST is not retried. On the instance so a test can shrink them.
   */
  private timeoutMs = { read: 15_000, planItems: 30_000 };
  /**
   * Planning Center not answering at all: a timeout, a refused or reset
   * connection, a 200 that is not JSON. One key, because it is one outage
   * whichever URL found it, so a stall under the 1 Hz live reading is one line
   * and a recovery, never a line per request.
   */
  private readonly unreachable = new OutageLog();
  /**
   * A failing rundown read, collapsed to one line per outage.
   *
   * getLive() reads the rundown on every live tick — 1 Hz while an item is live —
   * and since `include=items` was dropped the rundown is where the live item's
   * title and length come from, so its failure is worth saying out loud. Once,
   * not 3,600 times an hour.
   */
  private readonly rundownErrors = new RepeatLog("[pco] plan rundown unavailable:");
  /** The live reading's plan times: without them the service time (the countdown
   *  target, and which of the day's services a recorder files under) is unknown. */
  private readonly liveTimesErrors = new RepeatLog("[pco] plan times unavailable to the live reading; the service time is unknown until they read:");
  /**
   * The live item's length as last read, per plan, with the two PCO values it is
   * made of: a change while the same airing runs (an operator editing the item's
   * length in Live) is logged once, naming which of the two moved.
   * Per plan because getLive also reads plans other than the followed one.
   */
  private readonly liveLengths = new Map<string, LiveLengthReading>();
  /**
   * What PCO last said about our quota. Read from the three rate headers on
   * EVERY response, including failures — see pco-rate-limit.ts for why a constant
   * cannot stand in for them.
   */
  private readonly rateLimit = new PcoRateLimit(
    RATE_STALE_PERIODS,
    RATE_DEFAULT_PERIOD_S,
    RATE_TIGHT_AT,
    RATE_CLEAR_AT,
  );

  private cache = new Map<string, CacheEntry<unknown>>();

  private cacheGet<T>(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    // Resolved HERE, not at write time, so a tier whose TTL depends on context
    // (MEDIUM, which tightens inside a service window) applies to entries that
    // were already in the cache when the context changed.
    const ttlMs = typeof entry.ttl === "function" ? entry.ttl() : entry.ttl;
    if (Date.now() - entry.writtenAt > ttlMs) {
      this.cache.delete(key);
      return null;
    }
    return entry.value as T;
  }

  private cacheSet<T>(key: string, value: T, ttl: number | (() => number) = CACHE_TTL_MS): void {
    // Bound cache to 200 entries to avoid unbounded growth.
    if (this.cache.size >= 200) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey !== undefined) this.cache.delete(firstKey);
    }
    this.cache.set(key, { value, writtenAt: Date.now(), ttl });
  }

  /**
   * A read whose answer is cached for `ttl` and whose FAILURE is held for
   * TTL_FAILED_MS: inside that, the same error is thrown again without asking.
   *
   * For a read that throws its failure to the caller rather than parsing it to an
   * empty answer. Caching nothing on a failure is the other half of the mistake
   * TTL_FAILED_MS describes: a page polling every minute, on every screen, through
   * a 429 episode keeps the episode going. The failure is held under its own key,
   * so a held failure can never be read back as data.
   */
  private async heldRead<T>(cacheKey: string, ttl: number | (() => number), read: () => Promise<T>): Promise<T> {
    // Wrapped, so an answer that IS null (an organization with no time zone set) is
    // held like any other rather than read back as a miss and asked for every time.
    const cached = this.cacheGet<{ value: T }>(cacheKey);
    if (cached) return cached.value;
    const held = this.cacheGet<{ error: unknown }>(`failed:${cacheKey}`);
    if (held) throw held.error;
    try {
      const value = await read();
      this.cacheSet(cacheKey, { value }, ttl);
      return value;
    } catch (err) {
      this.cacheSet(`failed:${cacheKey}`, { error: err }, TTL_FAILED_MS);
      throw err;
    }
  }

  /** Invalidate every cache entry scoped to one plan (its items, team, service
   *  times, attachments). Used for targeted refresh instead of nuking the lot. */
  clearPlanCache(planId: string): void {
    for (const key of [...this.cache.keys()]) {
      if (key.includes(`:${planId}`) || key.endsWith(planId)) this.cache.delete(key);
    }
  }

  /**
   * Drop just one plan's ROSTER, so the next read is a real request.
   *
   * Narrower than clearPlanCache on purpose. The in-window roster tick runs every
   * minute for hours, and clearing the plan's items, notes, attachments and times
   * alongside it would turn one request a minute into a handful.
   *
   * Must build the same key `listTeamMembers` writes.
   */
  clearTeamMembersCache(serviceTypeId: string, planId: string): void {
    if (this.appId) this.cache.delete(teamMembersCacheKey(this.appId, serviceTypeId, planId));
  }

  clearCache(): void {
    this.cache.clear();
  }

  /**
   * Log a change to the live item's length within one airing, once per change.
   * Both raw values are printed — the rundown's Item.length and Live's
   * length_offset — because which of them a Live edit moves is what the reading
   * of the length depends on.
   */
  private noteLiveLength(key: string, title: string, next: LiveLengthReading, nowMs: number): void {
    const last = this.liveLengths.get(key);
    this.liveLengths.delete(key);
    this.liveLengths.set(key, next);
    if (this.liveLengths.size > 16) this.liveLengths.delete(this.liveLengths.keys().next().value!);
    if (!last || last.itemId !== next.itemId || last.liveStartAt !== next.liveStartAt) return;
    if (last.planLen === next.planLen && last.offset === next.offset) return;
    const len = (s: number | null) => (s == null ? "none" : formatHms(s, { negative: "minus" }));
    // "a -> b" for a value that moved, the value alone for one that did not.
    const moved = (from: string, to: string) => (from === to ? to : `${from} -> ${to}`);
    const over = next.lengthSec != null && next.lengthSec <= 0 ? "; no length left, the timer reads as over" : "";
    // The shift only: the drift itself is the recorded timeline's, not this reading's.
    let pacing = "";
    const elapsedSec = (nowMs - Date.parse(next.liveStartAt)) / 1000;
    if (last.lengthSec != null && next.lengthSec != null && Number.isFinite(elapsedSec)) {
      const shift = projectedEndShiftSec(elapsedSec, last.lengthSec, next.lengthSec);
      pacing = `; pacing ${formatSignedHms(shift, { zero: "±0:00" })}`;
    }
    console.log(
      `[pco] live item "${scrub(title)}" length ${scrub(len(last.lengthSec))} -> ${scrub(len(next.lengthSec))} ` +
        `(Item.length ${scrub(moved(len(last.planLen), len(next.planLen)))}, ` +
        `Live offset ${scrub(moved(formatSignedHms(last.offset), formatSignedHms(next.offset)))})${scrub(pacing)}${scrub(over)}`,
    );
  }

  /**
   * Every header a PCO request carries.
   *
   * One builder rather than three copies of the same object literal: the GET, the
   * Live control POST and the attachment-open POST had drifted into three
   * hand-written copies of the auth header, and a version pin is only a pin if it
   * is on all of them.
   */
  private pcoHeaders(acct: PcoAccount, apiVersion: string = PCO_API_VERSION): Record<string, string> {
    const creds = Buffer.from(`${acct.appId}:${acct.secret}`).toString("base64");
    return {
      Authorization: `Basic ${creds}`,
      "Content-Type": "application/json",
      // Defaulted, never optional. Services is the overwhelming majority of the
      // traffic and pins to PCO_API_VERSION; a caller reaching ANOTHER PCO
      // product states its own version, because PCO versions each product on its
      // own date line and the Services date means nothing to Calendar. Sending
      // no header at all is what this pin exists to stop, so the parameter
      // cannot express it.
      "X-PCO-API-Version": apiVersion,
    };
  }

  /**
   * THE call to `fetch` for the PCO API. There should never be a second one.
   *
   * Three hand-written header literals is how the version pin could have been
   * added to one site and missed on two, which is this repository's most expensive
   * recurring mistake. Rather than fix it in three places and test all three, the
   * headers are now unskippable: a new endpoint gets them by construction, because
   * there is no other way to reach the network from here.
   *
   * `url` is always one this client BUILT (see pcoUrlFrom / withOffset) — no string
   * from a PCO response body reaches here. This function no longer TRUSTS that:
   * it re-pins the origin itself, so the promise holds even if a future caller
   * forgets it. The credentials go out as headers on this request; anything that
   * moved the host would take them along.
   *
   * Written as an assignment onto the constant's URL, never `new URL(path, base)`
   * — that constructor re-parses its first argument and reads a leading `//` as
   * an authority, which is the exact bug fixed one commit ago.
   */
  private async pcoFetch(
    url: PcoUrl,
    acct: PcoAccount,
    init: RequestInit = {},
    apiVersion?: string,
    timeoutMs = this.timeoutMs.read,
  ): Promise<Response> {
    const response = await fetch(pinnedToPco(url), {
      ...init,
      headers: this.pcoHeaders(acct, apiVersion),
      // A fresh limit per attempt; it also bounds reading the body, which undici
      // aborts with the same TimeoutError when the signal fires mid-stream.
      signal: AbortSignal.timeout(timeoutMs),
    });
    // EVERY response, including 401s, 429s and POSTs — PCO puts the three rate
    // headers on all of them, and a failed request has still been counted
    // against the window. Reading them here rather than in requestInner is what
    // makes that true by construction: this is the only call to fetch in the file.
    this.noteRateHeaders(response);
    return response;
  }

  /**
   * One exchange with Planning Center, headers and body, inside one time limit.
   *
   * Every caller goes through here, so none can read a body outside the limit or
   * hand an operator Node's wording for a timeout: a TimeoutError, whether the
   * headers or the body stalled, leaves as a PcoTimeoutError.
   */
  private async pcoSend(
    url: PcoUrl,
    acct: PcoAccount,
    init: RequestInit = {},
    apiVersion?: string,
    timeoutMs = this.timeoutMs.read,
  ): Promise<{ response: Response; body: string }> {
    try {
      const response = await this.pcoFetch(url, acct, init, apiVersion, timeoutMs);
      return { response, body: await response.text() };
    } catch (err) {
      if ((err as Error | null)?.name === "TimeoutError") throw new PcoTimeoutError(timeoutMs / 1000, err);
      throw err;
    }
  }

  /**
   * Record what PCO just said about the quota, and say so ONCE per episode.
   *
   * Two lines per episode, not two per request: `observe` returns a transition
   * only on the response that crosses a threshold, and the thresholds have a gap
   * between them so a request straddling one cannot flap.
   */
  private noteRateHeaders(response: Response): void {
    const now = Date.now();
    const transition = this.rateLimit.observe(readRateHeaders(response.headers, now), now);
    if (!transition) return;
    const status = this.rateLimit.status(now);
    if (!status) return;
    if (transition === "tight") {
      console.warn(
        `[pco] rate-limit headroom is tight — ${scrub(describeRate(status))}; ` +
          `holding concurrency at ${scrub(TIGHT_CONCURRENT)} and slowing the live poll until it clears`,
      );
    } else {
      console.log(`[pco] rate-limit headroom recovered — ${scrub(describeRate(status))}`);
    }
  }

  /**
   * What PCO last said about the quota, for a surface an operator reads.
   *
   * Null until PCO has answered once — an unconfigured or never-used integration
   * has no headroom to report, and inventing "100%" for it would be a made-up
   * number on a diagnostics page.
   */
  rateLimitStatus(): RateStatus | null {
    return this.rateLimit.status(Date.now());
  }

  /**
   * Is the app holding back right now?
   *
   * Read by the live poller, which is the single largest consumer — at 1 Hz it is
   * about 20 requests per 20-second window on its own — so slowing it is the
   * change that actually returns headroom. The gate above only stops a burst.
   */
  rateLimitTight(): boolean {
    return this.rateLimit.tight(Date.now());
  }

  /** Forget what PCO said about the quota. For tests, and for a credential
   *  change — one app's window says nothing about another's. */
  resetRateLimit(): void {
    this.rateLimit.reset();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => armTimeout(r, ms));
  }

  /** Backoff for a transient failure on attempt N (0-based). Honors PCO's
   *  Retry-After header when present, else exponential (1s, 2s, 4s) + jitter. */
  private backoffMs(attempt: number, retryAfter: string | null): number {
    // A Retry-After of 0 is no instruction here: the exponential backoff still applies.
    const ra = retryAfterMs(retryAfter, Date.now(), 15_000);
    if (ra !== null && ra > 0) return ra;
    return backoffMs(attempt + 1, 1000, 8000) + Math.floor(Math.random() * 250);
  }

  private async request<T extends PcoNode = PcoNode>(
    url: PcoUrl,
    acct: PcoAccount,
    apiVersion?: string,
    timeoutMs?: number,
  ): Promise<PcoResponse<T>> {
    // Every PCO call queues here. Retrying a 429 does not help if the burst that
    // caused it is still in flight, so the cap is what actually prevents one —
    // any fan-out over plans or service types is throttled rather than trusted to
    // be small.
    const release = await this.acquireSlot();
    try {
      return await this.requestInner<T>(url, acct, apiVersion, timeoutMs);
    } finally {
      release();
    }
  }

  /**
   * A GET against ANOTHER Planning Center product's API — Calendar, today —
   * carried by this client's transport.
   *
   * PCO's rate limit is per APP, not per product, so a second client with its own
   * concurrency gate would not be a second budget: it would be the same budget
   * spent twice as fast, and the cap that exists to prevent a 429 would stop
   * capping anything. Sharing the transport is the only way the ceiling stays a
   * ceiling. The retry budget, the backoff, the auth header and the scrubbed
   * logging come along for the same reason — none of them is worth a second copy.
   *
   * `apiVersion` is REQUIRED here, unlike on the internal `request`. PCO versions
   * each product by date and resolves the header to the newest published version
   * at or before it; send nothing and you get whatever is configured as the app's
   * default in a developer console outside this repository. A caller reaching a
   * new product must therefore state which contract it was written against.
   *
   * `url` is REBUILT on the constant's origin before it is used, exactly as
   * pcoUrlFrom does for a link out of a response body. Every request from here
   * carries the operator's App ID and secret, and this is the first PUBLIC way
   * into the credentialed fetch — until now the invariant "no outside string
   * reaches it" held because `request` was private and every URL was built in
   * this file. A docstring asking callers to behave would have traded that for a
   * rule someone has to remember; rebuilding the host from the constant keeps it
   * a property of the code, and is the documented remediation for the
   * js/request-forgery alerts this file has already collected once.
   *
   * @throws when `url` is not on PCO's origin, rather than sending credentials.
   */
  async requestProduct<T extends PcoNode = PcoNode>(
    url: string,
    acct: PcoAccount,
    apiVersion: string,
  ): Promise<PcoResponse<T>> {
    // The origin is the CONSTANT's; only the path and query come from the
    // caller. There is no string it can pass that sends the credentials
    // elsewhere, including through a parser disagreement.
    const safe = pcoUrlFrom(url);
    if (!safe) throw new Error(`[pco] refusing to send credentials to ${scrub(url)}`);
    return this.request<T>(safe, acct, apiVersion);
  }

  /**
   * How many requests may be in flight right now.
   *
   * Read on every grant rather than captured once, so crossing the high-water
   * mark takes effect immediately — including for requests already queued behind
   * a full pool.
   */
  private maxConcurrent(): number {
    return this.rateLimit.tight(Date.now()) ? TIGHT_CONCURRENT : MAX_CONCURRENT;
  }

  /** Wait for a free request slot; resolves with the function that frees it. */
  private acquireSlot(): Promise<() => void> {
    return new Promise((resolve) => {
      const grant = () => {
        this.inFlight++;
        let released = false;
        resolve(() => {
          if (released) return; // a double release would over-grant the pool
          released = true;
          this.inFlight--;
          this.drain();
        });
      };
      if (this.inFlight < this.maxConcurrent()) grant();
      else this.pending.push(grant);
    });
  }

  /**
   * Grant queued slots up to the CURRENT ceiling.
   *
   * A release used to hand the slot straight to the next waiter, which kept
   * `inFlight` at whatever it already was — so dropping the ceiling to
   * TIGHT_CONCURRENT while four were in flight would have throttled nothing until
   * the pool happened to drain on its own. Re-checking here is what makes the
   * tighter ceiling take effect on the next completion.
   */
  private drain(): void {
    while (this.pending.length > 0 && this.inFlight < this.maxConcurrent()) {
      this.pending.shift()?.();
    }
  }

  private async requestInner<T extends PcoNode = PcoNode>(
    url: PcoUrl,
    acct: PcoAccount,
    apiVersion?: string,
    timeoutMs?: number,
  ): Promise<PcoResponse<T>> {
    if (DEBUG_PCO) console.log(`[pco] GET ${scrub(url)}`);
    // Retry transient failures (429 rate-limit, 5xx, network) with backoff. A
    // burst (many displays + a refresh) can 429, which previously threw and
    // dropped data. 401/other-4xx fail fast.
    //
    // This is the LAST resort, not the first. Reacting only to a refusal means a
    // display has already missed a tick by the time anything slows down; the
    // first resort is the rate headers pcoFetch reads on every response, which
    // tighten the gate and the live cadence before PCO has to refuse anything.
    // Deliberately no hard-coded budget here any more — PCO's limit is dynamic
    // and per-endpoint, and its docs say never to hard-code one.
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      let body: string;
      try {
        // The body is read inside the limit: one that stalls after its headers is the same outage.
        ({ response, body } = await this.pcoSend(url, acct, {}, apiVersion, timeoutMs));
      } catch (err) {
        // A URL the fetch refuses to send is the same refusal on every attempt.
        if (err instanceof PcoUrlRefused) throw err;
        this.noteUnreachableLine(
          err instanceof PcoTimeoutError ? "timeout" : "network",
          `Planning Center unreachable: ${scrub(url)} ${unanswered(err)}`,
        );
        if (attempt >= MAX_RETRIES) throw err;
        await this.sleep(this.backoffMs(attempt, null));
        continue;
      }

      if (response.status === 401) {
        throw new PcoAuthError();
      }
      if ((response.status === 429 || response.status >= 500) && attempt < MAX_RETRIES) {
        const wait = this.backoffMs(attempt, response.headers.get("Retry-After"));
        console.warn(`[pco] ${scrub(response.status)} on ${scrub(url)} — retrying in ${scrub(wait)}ms (attempt ${scrub(attempt + 1)}/${scrub(MAX_RETRIES)})`);
        await this.sleep(wait);
        continue;
      }
      if (!response.ok) {
        if (response.status === 404) throw new PcoNotFoundError(`PCO API error 404: ${refusal(url, response, body, true)}`);
        throw new Error(`PCO API error ${response.status}: ${refusal(url, response, body, true)}`);
      }

      // Not retried: a gateway's or a captive portal's page does not turn into Planning Center
      // within the few seconds of backoff, and retrying would hold the slot for nothing.
      const json = pcoJson<PcoResponse<T>>(url, body, (line) => this.noteUnreachableLine("not JSON", line));
      readAfterNotFound(url);
      const recovered = this.unreachable.ok("pco", Date.now());
      if (recovered.log) console.log(`[pco] Planning Center reads again${scrub(recovered.note)}`);
      if (DEBUG_PCO) console.log(`[pco] OK ${scrub(url)} (${scrub(Array.isArray(json.data) ? (json.data as T[]).length : 1)} items)`);
      return json;
    }
  }

  /** An attempt that got no usable answer, as the one transport outage. */
  private noteUnreachableLine(kind: string, line: string): void {
    const d = this.unreachable.fail("pco", kind, Date.now());
    if (d.log) console.warn(`[pco] ${scrub(line)}${scrub(d.note)}`);
  }

  // POST a Services Live controller action (no JSON body; PCO returns the updated
  // live object or 204). Surfaces PCO's error text so the UI can toast it.
  private async postAction(url: PcoUrl, acct: PcoAccount): Promise<void> {
    console.log(`[pco] POST ${scrub(url)}`);
    let response: Response;
    let body: string;
    try {
      ({ response, body } = await this.pcoSend(url, acct, { method: "POST" }));
    } catch (err) {
      // Not retried: the action may have been applied, and a second POST would step twice.
      console.warn(`[pco] POST ${scrub(url)} ${scrub(unanswered(err))}`);
      if (err instanceof PcoTimeoutError) {
        throw new Error(`${err.message}; the Live change may already have gone through, so check Planning Center before trying again`, { cause: err });
      }
      throw err;
    }
    if (response.status === 401) {
      throw new PcoAuthError();
    }
    if (response.status === 403) {
      // Almost always: no Live session is actually running for this plan, or the
      // connected Planning Center account isn't a permitted Live controller.
      throw new Error(
        "Can't control PCO Live — start a Live session for this plan in Planning Center, and make sure the connected account can control Live for this service type.",
      );
    }
    if (!response.ok) {
      throw new Error(`PCO live control failed (${response.status}). ${refusal(url, response, body)}`);
    }
  }

  /**
   * Advance / rewind the PCO Services Live controller — the same "go to next /
   * previous item" actions as PCO's own live timer. Resolves the singleton live
   * controller id for the plan, then POSTs the action. Requires the connected
   * account to be a live controller (PCO returns 4xx otherwise — surfaced to the UI).
   */
  async controlLive(serviceTypeId: string, planId: string, direction: "next" | "previous", acct = this.account()): Promise<void> {
    const json = await this.request(
      pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans/${pcoId("planId", planId)}/live`,
      acct,
    );
    const live = (Array.isArray(json.data) ? json.data[0] : json.data) as PcoNode | undefined;
    if (!live) throw new Error("No PCO live session for this plan");
    const action = direction === "next" ? "go_to_next_item" : "go_to_previous_item";
    // PCO exposes the action URL in the live resource's `links` — use it. The
    // Live resource is a singleton, so the path has NO live id (the fallback
    // `.../live/{action}` matches; an id in the path 404s).
    const links = (live as unknown as { links?: Record<string, string> }).links ?? {};
    // Log every action PCO offers on this Live session, once per run. We only
    // consume next/previous, so whether PCO can jump straight to an item has been
    // an open question - and the answer is in this object rather than in the
    // documentation. Automating "fire the Doors item" is materially safer with a
    // direct jump than by stepping through (and firing) everything in between.
    if (!PcoService.loggedLiveActions) {
      PcoService.loggedLiveActions = true;
      console.log(`[pco] live actions offered: ${scrub(Object.keys(links).sort().join(", ") || "(none)")}`);
    }
    // BUILT, never followed.
    //
    // This URL is POSTed to with the operator's App ID and secret in an
    // Authorization header, so a host from a response body would be handed the
    // credentials. It used to take PCO's own link when that link's origin
    // checked out, and fall back to this constructed URL otherwise -- which
    // means the constructed URL was already the trusted answer.
    //
    // So it is the only answer now. No string from the body reaches fetch(), and
    // there is nothing left to check. `links` still says which actions PCO is
    // offering, which is what it is read for above.
    //
    // If PCO ever moves the endpoint, this says so rather than silently posting
    // to the wrong place -- the one case where the old code would have differed.
    const linkUrl = links[action];
    const url = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans/${pcoId("planId", planId)}/live/${pcoSegment("action", action)}`;
    const offered = pcoUrlFrom(linkUrl);
    if (offered && new URL(offered).pathname !== new URL(url).pathname) {
      console.warn(
        `[pco] live "${scrub(action)}" link points somewhere unexpected; using the documented endpoint`,
      );
    }
    await this.postAction(url, acct);
  }

  // POST that parses + returns the JSON body (the Live controls' postAction
  // discards it). Used by attachment `open`, which returns a temporary link.
  private async postJson<T extends PcoNode = PcoNode>(url: PcoUrl, acct: PcoAccount): Promise<PcoResponse<T>> {
    console.log(`[pco] POST ${scrub(url)}`);
    // An operator's action: its failure is logged every time, not as an outage.
    let response: Response;
    let body: string;
    try {
      ({ response, body } = await this.pcoSend(url, acct, { method: "POST" }));
    } catch (err) {
      console.warn(`[pco] POST ${scrub(url)} ${scrub(unanswered(err))}`);
      throw err;
    }
    if (response.status === 401) {
      throw new PcoAuthError();
    }
    if (!response.ok) {
      throw new Error(`PCO API error ${response.status}: ${refusal(url, response, body)}`);
    }
    return pcoJson<PcoResponse<T>>(url, body, (line) => console.warn(`[pco] ${scrub(line)}`));
  }

  /** Human label for where a file is attached (so the picker can disambiguate). */
  private attachableLabel(item: PcoNode): string | null {
    const rel = item.relationships?.attachable?.data;
    const t = rel && !Array.isArray(rel) ? rel.type : null;
    switch (t) {
      case "Plan": return "Plan file";
      case "ServiceType": return "Service type";
      case "Arrangement": return "Song chart";
      case "Song": return "Song";
      case "Item": return "Item";
      case "Media": return "Media";
      default: return t ?? null;
    }
  }

  private mapAttachment(item: PcoNode): PcoAttachmentDTO {
    const a = item.attributes;
    const pageOrderRaw = a.page_order;
    return {
      id: item.id,
      filename: String(a.filename ?? a.name ?? "file"),
      contentType: a.content_type != null && String(a.content_type) !== "" ? String(a.content_type) : null,
      fileSizeBytes: typeof a.file_size === "number" ? a.file_size : null,
      updatedAt: typeof a.updated_at === "string" && a.updated_at !== "" ? a.updated_at : null,
      thumbnailUrl: a.thumbnail_url != null && String(a.thumbnail_url) !== "" ? String(a.thumbnail_url) : null,
      pageOrder:
        typeof pageOrderRaw === "number"
          ? pageOrderRaw
          : pageOrderRaw != null && Number.isFinite(Number(pageOrderRaw))
            ? Number(pageOrderRaw)
            : null,
      sourceLabel: this.attachableLabel(item),
    };
  }

  /**
   * Every file associated with a plan via the `all_attachments` endpoint — plan
   * Files (e.g. the stage plot), service-type files, and item/song/arrangement
   * charts in a single paginated call. (The plain `/attachments` endpoint only
   * returns directly-attached plan files and can report 0 even when the plan has
   * a stage plot, so `all_attachments` is the correct source.) Cached ~30s.
   */
  async listPlanAttachments(serviceTypeId: string, planId: string, acct = this.account()): Promise<PcoAttachmentDTO[]> {
    const cacheKey = `attachments:${acct.appId}:${planId}`;
    const cached = this.cacheGet<PcoAttachmentDTO[]>(cacheKey);
    if (cached) return cached;

    const out: PcoAttachmentDTO[] = [];
    const seen = new Set<string>();

    // Follow pagination (bounded) so big plans don't truncate, without runaway
    // loops. The offset rules live in readPcoPages, once, for all three readers.
    await readPcoPages(
      pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans/${pcoId("planId", planId)}/all_attachments?per_page=100`,
      MAX_PAGES,
      "pco",
      (url) => this.request(url, acct),
      (json) => {
        for (const n of Array.isArray(json.data) ? json.data : [json.data]) {
          if (!seen.has(n.id)) {
            seen.add(n.id);
            out.push(this.mapAttachment(n));
          }
        }
      },
    );

    this.cacheSet(cacheKey, out, mediumTtlMs);
    return out;
  }

  /**
   * Request a temporary download link for a plan attachment. PCO hands out
   * short-lived S3 URLs via the `open` action, so callers should download promptly
   * (we cache the bytes by attachment id and version, see pco-attachment-cache).
   * Pass `{ fresh: true }` to bypass the signed-URL cache after a link is rejected.
   * `version` is the file's version (see attachmentVersion): the signed link is
   * cached per id AND version, so a file replaced under the same id is not
   * answered with the old file's link.
   */
  async openAttachment(
    serviceTypeId: string,
    planId: string,
    attachmentId: string,
    opts?: { fresh?: boolean; version?: string },
    acct = this.account(),
  ): Promise<{ url: string; contentType: string | null }> {
    // Cache the signed URL briefly so N kiosks showing the same plan file don't
    // each POST an `open`. A caller that just saw the link rejected asks for a
    // fresh one, which must not be answered from that cache.
    const cacheKey = `attach-open:${acct.appId}:${attachmentId}:${opts?.version ?? ""}`;
    if (!opts?.fresh) {
      const cached = this.cacheGet<{ url: string; contentType: string | null }>(cacheKey);
      if (cached) return cached;
    }

    // `all_attachments/{id}/open` is the uniform open action for every attachable
    // type (plan file, service-type file, item/arrangement chart).
    const url = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans/${pcoId("planId", planId)}/all_attachments/${pcoAttachmentId("attachmentId", attachmentId)}/open`;
    const json = await this.postJson(url, acct);
    const node = (Array.isArray(json.data) ? json.data[0] : json.data) as PcoNode | undefined;
    const a = node?.attributes ?? {};
    const dl = a.attachment_url ?? a.url;
    if (typeof dl !== "string" || !dl) {
      throw new Error("PCO did not return a download URL for this attachment");
    }
    const ct = a.content_type;
    const result = { url: dl, contentType: typeof ct === "string" && ct ? ct : null };
    this.cacheSet(cacheKey, result, ATTACH_OPEN_TTL_MS);
    return result;
  }

  async listServiceTypes(acct = this.account()): Promise<ServiceTypeDTO[]> {
    const url = pcoUrl`/service_types?per_page=100`;
    // A failure held like the other long reads (heldRead): every rundown, the plan scan
    // and the reconnect windows read this, and a 429 episode must not be asked again by each.
    return this.heldRead(`service-types:${acct.appId}`, TTL_LONG_MS, async () => {
      const json = await this.request(url, acct);
      const items = Array.isArray(json.data) ? json.data : [json.data];
      return items.map((item) => ({
        id: item.id,
        name: String(item.attributes.name ?? "Unknown"),
        // Free: this resource already carries the colors, we just stopped throwing
        // them away. `index` is PCO's palette slot and is not useful to us.
        itemTypeColors: [
          ...toItemColors(item.attributes.standard_item_types, false),
          ...toItemColors(item.attributes.custom_item_types, true),
        ],
      }));
    });
  }

  async listUpcomingPlans(serviceTypeId: string, acct = this.account()): Promise<PlanDTO[]> {
    const cacheKey = `plans:${acct.appId}:${serviceTypeId}`;
    const cached = this.cacheGet<PlanDTO[]>(cacheKey);
    if (cached) return cached;

    const url = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans?filter=future&order=sort_date&per_page=25`;
    const json = await this.request(url, acct);
    const items = Array.isArray(json.data) ? json.data : [json.data];

    const result: PlanDTO[] = items.map(toPlanDTO);

    this.cacheSet(cacheKey, result, mediumTtlMs);
    return result;
  }

  /**
   * Recently-past plans, newest first — for the manual picker only.
   *
   * Auto plan selection and the reconnect windows deliberately keep using
   * `listUpcomingPlans`: a past plan must never be auto-selected, and a window
   * derived from one would already have closed.
   */
  async listRecentPlans(serviceTypeId: string, acct = this.account(), days = 30): Promise<PlanDTO[]> {
    const cacheKey = `plans:past:${acct.appId}:${serviceTypeId}:${days}`;
    const cached = this.cacheGet<PlanDTO[]>(cacheKey);
    if (cached) return cached;

    // PCO orders `past` oldest-first, so ask in reverse to get the most recent
    // page rather than the oldest plans this service type ever had.
    const url = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans?filter=past&order=-sort_date&per_page=25`;
    const json = await this.request(url, acct);
    const items = Array.isArray(json.data) ? json.data : [json.data];

    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const result = items
      .map(toPlanDTO)
      .filter((p) => {
        const t = p.sortDate ? Date.parse(p.sortDate) : NaN;
        return Number.isFinite(t) && t >= cutoff;
      });

    this.cacheSet(cacheKey, result, mediumTtlMs);
    return result;
  }

  /** Ordered note-category names for a service type (the script columns). Cached. */
  async listItemNoteCategories(serviceTypeId: string, acct = this.account()): Promise<string[]> {
    return this.noteCategoryNames(serviceTypeId, "item_note_categories", acct);
  }

  /**
   * Ordered names from a `*_note_categories` collection on a service type.
   *
   * Shared by the item-note columns and the plan-note categories, which are two
   * different endpoints returning the same shape. Written once because this
   * repository's most expensive recurring mistake is fixing one copy of a thing
   * that exists in several — the pagination, the sequence sort and the
   * held-failure rule would all have had to be got right twice.
   */
  private async noteCategoryNames(
    serviceTypeId: string,
    collection: "item_note_categories" | "plan_note_categories",
    acct: PcoAccount,
  ): Promise<string[]> {
    const url = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/${pcoSegment("collection", collection)}?per_page=100`;
    // A failed read throws to the caller, which names it ([pco] on the route) and answers 502,
    // never an empty list: Planning Center being down must not read as "this service type has
    // no note categories". The failure is held, never as an empty list: see heldRead.
    return this.heldRead(`${collection}:${acct.appId}:${serviceTypeId}`, TTL_LONG_MS, async () => {
      const json = await this.request(url, acct);
      const items = Array.isArray(json.data) ? json.data : [];
      return items
        .map((n) => ({
          name: typeof n.attributes.name === "string" ? n.attributes.name : "",
          sequence: typeof n.attributes.sequence === "number" ? n.attributes.sequence : 0,
        }))
        .filter((c) => c.name)
        .sort((a, b) => a.sequence - b.sequence)
        .map((c) => c.name);
    });
  }

  /** The plan-note categories a service type offers, for the checklist picker. */
  async listPlanNoteCategories(serviceTypeId: string, acct = this.account()): Promise<string[]> {
    return this.noteCategoryNames(serviceTypeId, "plan_note_categories", acct);
  }

  /**
   * Every team name on a service type, for the checklist picker.
   *
   * Its own request rather than deriving from listTeamPositions, which already
   * has the teams cached: a team with no positions defined does not appear
   * there, and a picker that silently omits an option somebody uses is worse
   * than one extra request every fifteen minutes.
   */
  async listTeamNames(serviceTypeId: string, acct = this.account()): Promise<string[]> {
    const url = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/teams?per_page=100`;
    // A failed read throws (held, see heldRead), so the checklist picker says Planning
    // Center could not be read rather than offering no teams.
    return this.heldRead(`team-names:${acct.appId}:${serviceTypeId}`, TTL_LONG_MS, async () => {
      const json = await this.request(url, acct);
      const items = Array.isArray(json.data) ? json.data : [];
      return [
        ...new Set(
          items
            .map((n) => (typeof n.attributes.name === "string" ? n.attributes.name : ""))
            .filter(Boolean),
        ),
      ].sort((a, b) => a.localeCompare(b));
    });
  }

  /**
   * A plan's NOTES — the ones written at the top of the plan for a team, not the
   * per-item notes that fill the rundown columns above.
   *
   * These are what a production lead already writes each week ("Assigned Teams"
   * in PCO), so pulling them is what lets one checklist live in one place
   * instead of being copied into this app and going stale.
   *
   * `category_name` rides on the note's own attributes, so grouping by category
   * costs no second request. Team names do need `include=teams`.
   */
  async listPlanNotes(serviceTypeId: string, planId: string, acct = this.account()): Promise<PlanNoteDTO[]> {
    const cacheKey = `plan-notes:${acct.appId}:${planId}`;
    const cached = this.cacheGet<PlanNoteDTO[]>(cacheKey);
    if (cached) return cached;

    const url = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans/${pcoId("planId", planId)}/notes?include=teams&per_page=100`;
    const json = await this.request(url, acct);
    const nodes = Array.isArray(json.data) ? json.data : [json.data];

    const teamById = new Map<string, string>();
    for (const n of json.included ?? []) {
      if (n.type === "Team" && typeof n.attributes.name === "string" && n.attributes.name) {
        teamById.set(n.id, n.attributes.name);
      }
    }

    const out: PlanNoteDTO[] = [];
    for (const node of nodes) {
      if (!node) continue;
      const content = typeof node.attributes.content === "string" ? node.attributes.content : "";
      if (!content.trim()) continue; // an empty note is not a note
      // PCO documents `teams` as to_one, but the plan editor lets a note be
      // assigned to SEVERAL teams and then sends an array. Reading only one
      // shape would drop every team on a multi-team note — silently, and only
      // for the churches that use the feature the most.
      const rel = node.relationships?.teams?.data;
      const refs = Array.isArray(rel) ? rel : rel ? [rel] : [];
      out.push({
        id: node.id,
        categoryName: typeof node.attributes.category_name === "string" ? node.attributes.category_name : "",
        content,
        teamNames: refs.map((r) => teamById.get(r.id)).filter((n): n is string => !!n),
      });
    }

    // One page only, on purpose: a plan carries a handful of notes, not
    // hundreds. Said out loud rather than truncated in silence, so a church that
    // somehow passes 100 leaves a trace instead of losing rows off the bottom.
    if (nodes.length >= 100) {
      console.warn(`[pco] plan ${scrub(planId)} returned a full page of notes; any beyond 100 are not shown`);
    }

    this.cacheSet(cacheKey, out, mediumTtlMs);
    return out;
  }

  /**
   * The full ordered rundown of a plan's items, with each item's notes grouped by
   * note-category name (the Audio/Band/MD/Vocals columns). `item_type === "header"`
   * marks a section row. Paginated + cached ~30s.
   */
  async listPlanItems(serviceTypeId: string, planId: string, acct = this.account()): Promise<PlanItemDTO[]> {
    const cacheKey = `plan-items:${acct.appId}:${planId}`;
    const cached = this.cacheGet<PlanItemDTO[]>(cacheKey);
    if (cached) return cached;

    const out: PlanItemDTO[] = [];

    await readPcoPages(
      pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans/${pcoId("planId", planId)}/items?include=item_notes,arrangement&per_page=100`,
      MAX_PAGES,
      "pco",
      (url) => this.request(url, acct, undefined, this.timeoutMs.planItems),
      (json) => {
        const items = Array.isArray(json.data) ? json.data : [json.data];

        // Index included ItemNote nodes by id (carry content + category_name).
        const notesById = new Map<string, { category: string; content: string }>();
        // Index included Arrangement nodes by id (carry bpm, meter + arrangement name).
        const arrById = new Map<string, { bpm: number | null; meter: string | null; name: string | null }>();
        for (const n of json.included ?? []) {
          if (n.type === "ItemNote") {
            const category = typeof n.attributes.category_name === "string" ? n.attributes.category_name : "";
            const content = typeof n.attributes.content === "string" ? n.attributes.content : "";
            if (category && content) notesById.set(n.id, { category, content });
          } else if (n.type === "Arrangement") {
            arrById.set(n.id, {
              bpm: typeof n.attributes.bpm === "number" ? n.attributes.bpm : null,
              meter: typeof n.attributes.meter === "string" && n.attributes.meter ? n.attributes.meter : null,
              name: typeof n.attributes.name === "string" && n.attributes.name ? n.attributes.name : null,
            });
          }
        }

        for (const item of items) {
          const a = item.attributes;
          const noteRefs = item.relationships?.item_notes?.data;
          const notesByCategory: Record<string, string> = {};
          if (Array.isArray(noteRefs)) {
            for (const ref of noteRefs) {
              const note = notesById.get(ref.id);
              if (note) notesByCategory[note.category] = note.content;
            }
          }
          const arrRef = item.relationships?.arrangement?.data;
          const arr = arrRef && !Array.isArray(arrRef) ? arrById.get(arrRef.id) : undefined;
          out.push({
            id: item.id,
            title: String(a.title ?? a.description ?? "Untitled"),
            itemType: typeof a.item_type === "string" ? a.item_type : "item",
            lengthSec: typeof a.length === "number" ? a.length : 0,
            sequence: typeof a.sequence === "number" ? a.sequence : out.length,
            notesByCategory,
            description: typeof a.description === "string" && a.description ? a.description : null,
            songKey: typeof a.key_name === "string" && a.key_name ? a.key_name : null,
            bpm: arr?.bpm ?? null,
            meter: arr?.meter ?? null,
            arrangementName: arr?.name ?? null,
            servicePosition: typeof a.service_position === "string" ? a.service_position : null,
          });
        }
      },
    );

    out.sort((a, b) => a.sequence - b.sequence);
    this.cacheSet(cacheKey, out, mediumTtlMs);
    return out;
  }

  /** Scheduled service start times for a plan (ISO), earliest first — the
   *  time_type=service plan_times. Anchors the ServiceCue projected clock. */
  async listPlanServiceTimes(serviceTypeId: string, planId: string, acct = this.account()): Promise<string[]> {
    const times = await this.getPlanTimes(serviceTypeId, planId, acct);
    return times
      .filter((t) => t.timeType === "service")
      .map((t) => t.startsAt)
      .sort((a, b) => Date.parse(a) - Date.parse(b));
  }

  /** All rehearsal + service times for a plan (ISO starts/ends). Drives the
   *  time-aware reconnect scheduler (rehearsal = when gear comes on). */
  async listPlanTimes(
    serviceTypeId: string,
    planId: string,
    acct = this.account(),
  ): Promise<{ type: string; startsAt: string; endsAt: string | null }[]> {
    const times = await this.getPlanTimes(serviceTypeId, planId, acct);
    return times
      .filter((t) => t.timeType === "service" || t.timeType === "rehearsal")
      .map((t) => ({ type: t.timeType, startsAt: t.startsAt, endsAt: t.endsAt }));
  }

  /** The organization's IANA time zone (e.g. "America/Chicago"), used to render
   *  projected clock times in the plan's local time rather than the viewer's. */
  async listOrgTimeZone(acct = this.account()): Promise<string | null> {
    // A failed read throws (held, see heldRead); null means the organization has no zone
    // set, and that answer is held too, so a rundown does not ask again.
    return this.heldRead(`org-tz:${acct.appId}`, TTL_LONG_MS, async () => {
      const json = await this.request(pcoUrl``, acct);
      const data = !Array.isArray(json.data) ? json.data : null;
      return data && typeof data.attributes.time_zone === "string" ? data.attributes.time_zone : null;
    });
  }

  /**
   * One person by Planning Center ID, for a by-person slot whose person is not
   * scheduled on the plan. Null when PCO has no such person (a 404); any other
   * failure throws. Cached long: a name and photo rarely change.
   */
  async getPerson(personId: string, acct = this.account()): Promise<PersonCardDTO | null> {
    // Typed into the slot editor, so it can be anything. A value that is not a PCO id
    // is nobody, which is what the 404 it used to cost a request said.
    if (!isPcoId(personId)) return null;
    const cacheKey = `person:${acct.appId}:${personId}`;
    const cached = this.cacheGet<PersonCardDTO>(cacheKey);
    if (cached) return cached;
    // Services only knows people added to Services ("A person added to Planning
    // Center Services"), so someone who is in the church's People database but has
    // never been on a Services team is a 404 here. The slot's person ID is the
    // account-wide one, so ask People next before calling them nobody.
    let node = await this.readPersonNode(() =>
      this.request(pcoUrl`/people/${pcoId("personId", personId)}`, acct),
    );
    if (!node) {
      try {
        node = await this.readPersonNode(() =>
          this.requestProduct(`${PEOPLE_BASE}/people/${pcoId("personId", personId).value}`, acct, PEOPLE_API_VERSION),
        );
      } catch (err) {
        // Say which of the two reads failed: a People 403 (the credentials have no
        // People access) must not read as a Services failure on /log. The error
        // keeps its own class, so a PcoAuthError is still one to its caller.
        if (err instanceof Error) {
          err.message = `People API: ${err.message}`;
          throw err;
        }
        throw new Error(`People API: ${errorMessage(err)}`, { cause: err });
      }
    }
    if (!node) return null;
    const a = node.attributes;
    const joined = [a.first_name, a.last_name].filter((v) => v != null && String(v) !== "").join(" ");
    const card: PersonCardDTO = {
      name: (a.full_name != null && String(a.full_name)) || (a.name != null && String(a.name)) || joined || "Unknown",
      photoUrl: personPhoto(a),
    };
    this.cacheSet(cacheKey, card, TTL_LONG_MS);
    return card;
  }

  /** One person record from either product, or null when that product has no such person. */
  private async readPersonNode(read: () => Promise<PcoResponse>): Promise<PcoNode | null> {
    let json: PcoResponse;
    try {
      json = await read();
    } catch (err) {
      if (err instanceof PcoNotFoundError) return null;
      throw err;
    }
    return (Array.isArray(json.data) ? json.data[0] : json.data) ?? null;
  }

  /**
   * Every person carrying a prep tag ("Capsule: ...", "IEMs: ..."), read tag-first.
   *
   * 1 request for the tag groups, plus one per PERSON group for its tags, plus one
   * per tag whose name matches the prep pattern for its people (each paginated) --
   * a cost that does not grow with the plan. Reading the other way round is not
   * possible: `include=person.tags` on team members and `where[]` filters on
   * /people are both silently ignored by Planning Center (checked live).
   *
   * Cached on the LONG tier. A failure throws and is NOT cached; PrepTagBook owns
   * the retry floor and the log line.
   */
  async listPersonPrepTags(acct = this.account()): Promise<TaggedPeople[]> {
    const cacheKey = `prep-tags:${acct.appId}`;
    const cached = this.cacheGet<TaggedPeople[]>(cacheKey);
    if (cached) return cached;

    const read = (url: PcoUrl) => this.request(url, acct);
    const rows = (page: PcoPage): PcoNode[] => (Array.isArray(page.data) ? page.data : [page.data]);

    const groupIds: string[] = [];
    await readPcoPages(pcoUrl`/tag_groups?per_page=100`, MAX_PAGES, "pco-tags", read, (page) => {
      for (const g of rows(page)) if (g.attributes?.tags_for === "person") groupIds.push(g.id);
    });

    const prepTags: { id: string; groupId: string; name: string }[] = [];
    for (const groupId of groupIds) {
      await readPcoPages(
        pcoUrl`/tag_groups/${pcoId("tagGroupId", groupId)}/tags?per_page=100`,
        MAX_PAGES,
        "pco-tags",
        read,
        (page) => {
          for (const t of rows(page)) {
            const name = String(t.attributes?.name ?? "");
            if (parsePrepTagName(name)) prepTags.push({ id: t.id, groupId, name });
          }
        },
      );
    }

    const out: TaggedPeople[] = [];
    for (const tag of prepTags) {
      const personIds: string[] = [];
      await readPcoPages(
        pcoUrl`/tag_groups/${pcoId("tagGroupId", tag.groupId)}/tags/${pcoId("tagId", tag.id)}/people?per_page=100`,
        MAX_PAGES,
        "pco-tags",
        read,
        (page) => {
          for (const p of rows(page)) personIds.push(p.id);
        },
      );
      out.push({ tagName: tag.name, personIds });
    }

    this.cacheSet(cacheKey, out, TTL_LONG_MS);
    return out;
  }

  async listTeamMembers(serviceTypeId: string, planId: string, acct = this.account()): Promise<TeamMemberDTO[]> {
    const cacheKey = teamMembersCacheKey(acct.appId, serviceTypeId, planId);
    const cached = this.cacheGet<TeamMemberDTO[]>(cacheKey);
    if (cached) return cached;

    const url =
      pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans/${pcoId("planId", planId)}/team_members?include=person,team&per_page=100`;
    const json = await this.request(url, acct);
    const items = Array.isArray(json.data) ? json.data : [json.data];

    // Included nodes are keyed by type and id: ids are unique per type, so a Person
    // and a Team can share one.
    const includedByTypeId = new Map<string, PcoNode>();
    for (const node of json.included ?? []) {
      includedByTypeId.set(`${node.type}:${node.id}`, node);
    }

    const result: TeamMemberDTO[] = items.map((item) => {
      const personRel = item.relationships?.person?.data;
      const teamRel = item.relationships?.team?.data;

      let personId: string | null = null;
      let photoUrl: string | null = null;
      let teamName: string | null = null;

      if (personRel && !Array.isArray(personRel)) {
        personId = personRel.id;
        // The included Person first, then the photo fields on the team_member row.
        photoUrl = personPhoto(includedByTypeId.get(`Person:${personRel.id}`)?.attributes, item.attributes);
      }

      if (teamRel && !Array.isArray(teamRel)) {
        const teamNode = includedByTypeId.get(`Team:${teamRel.id}`);
        if (teamNode) {
          teamName = teamNode.attributes.name != null ? String(teamNode.attributes.name) : null;
        }
      }

      return {
        id: item.id,
        name: String(item.attributes.name ?? "Unknown"),
        personId,
        photoUrl,
        teamPositionName:
          item.attributes.team_position_name != null
            ? String(item.attributes.team_position_name)
            : null,
        teamName,
        status: String(item.attributes.status ?? "U"),
        notes:
          item.attributes.notes != null && String(item.attributes.notes) !== ""
            ? String(item.attributes.notes)
            : null,
      };
    });

    // Exclude declined team members — they're not serving this plan, so a slot
    // must never resolve to them. PCO `status` is "C" (confirmed), "U"
    // (unconfirmed), or "D" (declined); match leniently in case the API returns
    // the word form.
    const attending = result.filter((m) => {
      const s = m.status.trim().toUpperCase();
      return s !== "D" && s !== "DECLINED";
    });

    this.cacheSet(cacheKey, attending, mediumTtlMs);
    return attending;
  }

  async listTeamPositions(serviceTypeId: string, acct = this.account()): Promise<TeamPositionDTO[]> {
    const cacheKey = `team-positions:${acct.appId}:${serviceTypeId}`;
    const cached = this.cacheGet<TeamPositionDTO[]>(cacheKey);
    if (cached) return cached;

    // One compound request: teams + their positions via `include=team_positions`
    // (was 1 + N: a teams call, then a positions call PER team). Falls back to the
    // per-team loop if this PCO endpoint doesn't honor the include.
    const teamsUrl = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/teams?include=team_positions&per_page=100`;
    const teamsJson = await this.request(teamsUrl, acct);
    const teams = Array.isArray(teamsJson.data) ? teamsJson.data : [teamsJson.data];

    const positionsById = new Map<string, PcoNode>();
    for (const n of teamsJson.included ?? []) {
      if (n.type === "TeamPosition") positionsById.set(n.id, n);
    }

    const allPositions: TeamPositionDTO[] = [];
    if (positionsById.size > 0) {
      for (const team of teams) {
        const teamName = String(team.attributes.name ?? "Unknown");
        const rel = team.relationships?.team_positions?.data;
        const refs = Array.isArray(rel) ? rel : rel ? [rel] : [];
        for (const ref of refs) {
          const pos = positionsById.get(ref.id);
          if (pos) {
            allPositions.push({ teamId: team.id, teamName, positionName: String(pos.attributes.name ?? "Unknown") });
          }
        }
      }
    } else {
      // Fallback: include not honored — fetch positions per team in parallel.
      await Promise.all(
        teams.map(async (team) => {
          const posUrl = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/teams/${pcoId("teamId", team.id)}/team_positions?per_page=100`;
          const posJson = await this.request(posUrl, acct);
          const positions = Array.isArray(posJson.data) ? posJson.data : [posJson.data];
          for (const pos of positions) {
            allPositions.push({
              teamId: team.id,
              teamName: String(team.attributes.name ?? "Unknown"),
              positionName: String(pos.attributes.name ?? "Unknown"),
            });
          }
        }),
      );
    }

    this.cacheSet(cacheKey, allPositions, TTL_LONG_MS);
    return allPositions;
  }

  /**
   * One of getLive's side reads: a failure answers `fallback` and is reported once
   * per outage, and any successful read, an empty answer included, closes the
   * outage with its recovery line. Not rethrown: the live reading is what the
   * caller asked for, and it is not failed for a read it can do without.
   */
  private async readOrDegrade<T>(read: Promise<T>, errors: RepeatLog, fallback: T): Promise<T> {
    try {
      const value = await read;
      const recovered = errors.ok(Date.now());
      if (recovered.line) console.log(scrub(recovered.line));
      return value;
    } catch (err) {
      const decision = errors.fail(errorMessage(err), Date.now());
      if (decision.line) console.warn(scrub(decision.line));
      return fallback;
    }
  }

  /**
   * Mirror PCO's green timer, which always counts DOWN. While a plan item is live
   * → that item's planned length from when it went live ("item" mode). Otherwise
   * → the time until the service starts ("preservice" mode, e.g. PCO's "6 days").
   * "none" when neither is available. One /live request (+ a cached plan_times
   * lookup for the service start). NOT cached for the live part — polled live.
   *
   * `include=items` is deliberately NOT asked for. This request runs once a
   * second while an item is live, and the whole `items` include existed to
   * supply two values — the current item's title and its length. The rundown
   * from listPlanItems is already fetched on the next line, already cached, and
   * already carries both under the same names. Dropping the include takes a
   * whole plan's items off the wire 20 times per 20-second window.
   *
   * It also removes a disagreement. `label` came from the include (fresh every
   * second) while `currentItemTitle` came from the cache (up to 45s old), so
   * renaming an item mid-service made two fields describing the same item
   * contradict each other until the cache turned over. Both now come from the
   * one source.
   *
   * `current_item_time` stays: it carries `live_start_at` and `length_offset`,
   * which exist nowhere else, and the `item` relationship whose id is how the
   * live item is found in the rundown.
   */
  async getLive(serviceTypeId: string, planId: string, acct = this.account()): Promise<PcoLiveDTO> {
    const json = await this.request(
      pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans/${pcoId("planId", planId)}/live?include=current_item_time`,
      acct,
    );
    const live = (Array.isArray(json.data) ? json.data[0] : json.data) as PcoNode | undefined;
    const included = json.included ?? [];

    // The chosen "service" plan_time occurrence (e.g. 9am vs 11am). Resolved in
    // EVERY mode (cached LONG) so it can (a) supply the pre-service countdown target
    // and (b) let SPL history separate back-to-back services that share one plan.
    // Times that cannot be read leave the service time unknown, as no times did: the
    // live reading itself is what this answers, and it is not failed for them.
    // The line says once per outage what is lost, as the rundown's below does.
    const planTimes = await this.readOrDegrade(
      this.getPlanTimes(serviceTypeId, planId, acct),
      this.liveTimesErrors,
      [] as PlanTime[],
    );
    const serviceTime = this.pickServiceTime(planTimes.filter((t) => t.timeType === "service"));
    const serviceTimeId = serviceTime?.id ?? null;
    const serviceTimeStartsAt = serviceTime?.startsAt ?? null;

    // ── "item" mode: a plan item is currently live. ──
    // (current_item_time must resolve to one of THIS plan's items — its item id
    // has to appear in this plan's rundown. A session whose item isn't ours, or
    // no session at all, falls through to the preservice countdown below.)
    const currentRef = live?.relationships?.["current_item_time"]?.data;
    const currentId = currentRef && !Array.isArray(currentRef) ? currentRef.id : null;
    const it = currentId ? included.find((n) => n.type === "ItemTime" && n.id === currentId) : null;
    const liveStartAt = it?.attributes?.live_start_at;
    const itemRef = it?.relationships?.["item"]?.data;
    const itemId = itemRef && !Array.isArray(itemRef) ? itemRef.id : null;

    // Current/next item titles follow the PCO PLAN order (authoritative), not the
    // ProPresenter playlist — so an off-plan presentation can't leak a wrong "next".
    // listPlanItems is cached, so this is essentially free on most live ticks.
    //
    // The catch is no longer cosmetic and no longer silent. With `include=items`
    // gone this rundown is the ONLY source of the live item's title and length,
    // so a failed read drops the countdown out of item mode rather than merely
    // blanking "next". Reported once per outage and once on recovery — a live
    // tick runs at 1 Hz, so a line per attempt would evict the log in minutes.
    // Not rethrown: a rundown blip must not blank a running countdown, and the
    // caller (live-poller) has no better answer than "carry the last state",
    // which is what falling through already does.
    const planItems = await this.readOrDegrade(
      this.listPlanItems(serviceTypeId, planId, acct),
      this.rundownErrors,
      [] as PlanItemDTO[],
    );
    // The live item, from the cached rundown. Both `title` and `lengthSec` used
    // to come off the `include=items` payload on this same request; they are the
    // same two PCO attributes (`title`, `length`) under listPlanItems' names.
    // Finding it here is also the "is this item ours?" check the include used to
    // perform by its presence.
    const planItem = itemId ? planItems.find((p) => p.id === itemId) ?? null : null;
    const { currentItemTitle, nextItemTitle } = resolvePlanCurrentNext(planItems, itemId);
    // Item clock for the automation engine (PCO puts no time on an Item). Built
    // from the already-cached rundown and plan times, so it costs no extra request.
    // A plan_time named after an item pins that item exactly; the rest are derived.
    const itemSchedule = scheduleItems(
      planItems,
      serviceTimeStartsAt,
      planTimes.flatMap((t) => (t.name ? [{ name: t.name, startsAt: t.startsAt }] : [])),
    );
    // Rehearsal + service times for the time-relative automation triggers. Carried
    // in every mode below: "an hour before rehearsal" has to fire when nothing is
    // live, which is most of the week.
    const planTimesDto = planTimes
      .filter((t) => t.timeType === "service" || t.timeType === "rehearsal")
      .map((t) => ({ id: t.id, name: t.name, timeType: t.timeType, startsAt: t.startsAt }));

    // Stamped when the answer is built: clients measure their clock offset from it, so
    // taken before the reads it would arrive as old as they were slow.
    const serverNow = new Date().toISOString();

    if (it && typeof liveStartAt === "string" && liveStartAt && planItem) {
      // "Full Item Length" = the *plan item's* length (ItemTime.length is often 0)
      // plus any live length_offset the operator set. `lengthSec` is PCO's
      // `length` on the Item, which is the attribute the dropped include carried.
      const planLen = planItem.lengthSec;
      const offset =
        typeof it.attributes.length_offset === "number" ? it.attributes.length_offset : 0;
      const adjLen = planLen + offset;
      const lengthSec = planLen > 0 || offset !== 0 ? adjLen : null;
      this.noteLiveLength(`${serviceTypeId}/${planId}`, planItem.title, { itemId: planItem.id, liveStartAt, lengthSec, planLen, offset }, Date.now());
      // Service-ended: the church marks the end with a "SERVICE END" header; once the
      // live controller reaches/passes it (operators park on a trailing buffer item
      // like "Stream Buffer"/"End of Service"), the service is over. Only trip on an
      // explicit end header — plans without one keep the normal "left item mode" end.
      const endIdx = planItems.findIndex((p) => p.itemType === "header" && isServiceEndHeader(p.title));
      const startIdx = planItems.findIndex((p) => p.itemType === "header" && isServiceStartHeader(p.title));
      const curIdx = planItems.findIndex((p) => p.id === itemId);
      const serviceEnded = endIdx >= 0 && curIdx >= 0 && curIdx >= endIdx;
      // Position-based (not time-based): items above the SERVICE START header are
      // pre-service (doors, pre-roll) — robust against early/late/storm-delayed starts.
      const beforeServiceStart = startIdx >= 0 && curIdx >= 0 && curIdx < startIdx;
      return {
        mode: "item",
        currentItemId: itemId,
        label: planItem.title,
        lengthSec,
        liveStartAt,
        targetAt: null,
        serverNow,
        currentItemTitle,
        nextItemTitle,
        itemType: planItem.itemType,
        serviceTimeId,
        serviceTimeStartsAt,
        itemSchedule,
        planTimes: planTimesDto,
        serviceEnded,
        beforeServiceStart,
      };
    }

    // ── "preservice" mode: count down like PCO's green timer. ──
    // PCO's timer counts to the TOP of the plan (the first item), not the service
    // time — the "service time" is anchored at the service-start item, so pre-service
    // items above it (doors, pre-roll, …) run BEFORE it. When countdownTarget is
    // "plan-start" (default) we find a "service start"-type header and shift the
    // target earlier by the length of items above it, matching PCO. If there's no
    // such header (or countdownTarget is "service-time"), we count to the service
    // time. PCO's API exposes no per-item scheduled time or explicit anchor, so a
    // marker header is the only in-plan signal for where the service begins.
    if (serviceTimeStartsAt) {
      let targetAt = serviceTimeStartsAt;
      if (this.countdownTarget === "plan-start") {
        const startIdx = planItems.findIndex((p) => p.itemType === "header" && isServiceStartHeader(p.title));
        if (startIdx > 0) {
          const preSec = planItems.slice(0, startIdx).reduce((sum, p) => sum + (p.lengthSec || 0), 0);
          if (preSec > 0) targetAt = new Date(Date.parse(serviceTimeStartsAt) - preSec * 1000).toISOString();
        }
      }
      return {
        mode: "preservice",
        currentItemId: null,
        label: "Service starts",
        lengthSec: null,
        liveStartAt: null,
        targetAt,
        serverNow,
        currentItemTitle,
        nextItemTitle,
        serviceTimeId,
        serviceTimeStartsAt,
        itemSchedule,
        planTimes: planTimesDto,
      };
    }

    return {
      mode: "none",
      currentItemId: null,
      label: null,
      lengthSec: null,
      liveStartAt: null,
      targetAt: null,
      serverNow,
      currentItemTitle,
      nextItemTitle,
      serviceTimeId,
      serviceTimeStartsAt,
      itemSchedule,
      planTimes: planTimesDto,
    };
  }

  /**
   * Fetch + cache a plan's plan_times ONCE, for everything that needs them.
   *
   * The start countdown, the auto-rollover end, the derived item clock, the
   * ServiceCue projected clock and the reconnect scheduler all read this one
   * list, fetched whole and filtered by the caller.
   *
   * "Once" was aspirational until this was the only fetch: three copies of the
   * same request lived here, under three cache keys, so a plan's times were
   * pulled three times over — and two of them asked for per_page=50 while the
   * comment on this one explains why 50 is not enough. A plan routinely carries
   * rehearsal, call, review and several service times, so the short page quietly
   * clipped the tail of the two lists that fed the ServiceCue clock and the
   * reconnect scheduler.
   *
   * Cached LONG — plan times are effectively static day-of. The key carries the
   * appId as well as the plan: two orgs' credentials must not share an entry.
   */
  private async getPlanTimes(serviceTypeId: string, planId: string, acct: PcoAccount): Promise<PlanTime[]> {
    const url = pcoUrl`/service_types/${pcoId("serviceTypeId", serviceTypeId)}/plans/${pcoId("planId", planId)}/plan_times?per_page=100`;
    // A failed read throws (held, see heldRead), and each caller says what it does
    // without the times: the reconnect windows run their own gap check, and a rundown
    // keeps the times it last read.
    return this.heldRead(`plan-times:${acct.appId}:${planId}`, TTL_LONG_MS, async () => {
      const json = await this.request(url, acct);
      const raw = Array.isArray(json.data) ? json.data : [];
      return raw
        .map((t) => ({
          id: t.id,
          name: typeof t.attributes.name === "string" ? t.attributes.name : null,
          timeType: typeof t.attributes.time_type === "string" ? t.attributes.time_type : "",
          startsAt: typeof t.attributes.starts_at === "string" ? t.attributes.starts_at : null,
          endsAt: typeof t.attributes.ends_at === "string" ? t.attributes.ends_at : null,
        }))
        .filter((t): t is PlanTime => !!t.startsAt);
    });
  }

  /** Just the "service" occurrences (e.g. 9am vs 11am). */
  private async getServiceTimes(serviceTypeId: string, planId: string, acct: PcoAccount): Promise<ServiceTime[]> {
    const times = await this.getPlanTimes(serviceTypeId, planId, acct);
    return times.filter((t) => t.timeType === "service");
  }

  /**
   * Choose the relevant "service" time: the soonest that has not finished, else
   * the latest. (Same selection start + end always shared.)
   *
   * PCO only sets `ends_at` when a plan time was given a length, and plenty are
   * entered without one. The old test treated a missing end as "still upcoming",
   * which never went false — so on a Sunday with two end-less times the ascending
   * sort returned the 9am one all day. serviceTimeId feeds the
   * `${serviceTypeId}:${planId}:${serviceTimeId}` key in all three recorders, so
   * the 11am was recorded into the 9am's record: one merged curve, a peak spanning
   * both, and an attendance baseline never re-taken. That is precisely the
   * separation this field exists to provide.
   *
   * With no end time there is no direct signal that a service is over, but there
   * is an indirect one: a later service has begun. So an end-less time is finished
   * once any later-starting time has started. Where ends_at IS set it is used as
   * before, which stays more precise — the gap between one service ending and the
   * next beginning belongs to the next.
   */
  private pickServiceTime(services: ServiceTime[]): ServiceTime | null {
    return pickServiceTime(services);
  }

  /** The current plan's service END time (ISO) — used by auto-mode rollover. */
  async getServiceEnd(serviceTypeId: string, planId: string, acct = this.account()): Promise<string | null> {
    const chosen = this.pickServiceTime(await this.getServiceTimes(serviceTypeId, planId, acct));
    return chosen?.endsAt ?? null;
  }
}

export const pcoService = new PcoService();
