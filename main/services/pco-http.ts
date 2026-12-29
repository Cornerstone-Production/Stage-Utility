// pco-http.ts — the one transport every Planning Center client reads and writes through.
// Services, Live, the People person read and the Calendar all share its gate, rate limit,
// retry and headers: PCO's limit is per app, so a second path would spend one budget twice.

import { fetchFailureMessage } from "./errors.js";
import { PCO_BASE, PcoNotConfigured, PcoUrlRefused, pcoUrlOf, type PcoUrl } from "./pco-path.js";
import { PcoRateLimit, describeRate, readRateHeaders, type RateStatus } from "./pco-rate-limit.js";
import { OutageLog } from "./repeat-log.js";
import { retryAfterMs } from "./retry-after.js";
import { scrub } from "./scrub.js";
import { secretsMatch } from "./secret-compare.js";
import { armTimeout, backoffMs } from "./timers.js";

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

/**
 * PCO rejected the credentials (401).
 *
 * Its own type because it is a CONFIGURATION fault, not a transient one:
 * retrying cannot fix it, so callers on a timer must stand down rather than
 * ask again every tick. Matching on the message text instead would break the
 * moment the wording changed — and the wording is operator-facing copy.
 */
export class PcoAuthError extends Error {
  constructor() {
    super("PCO auth failed — check App ID/Secret in Integrations settings");
    this.name = "PcoAuthError";
  }
}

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

/** Worth asking again in a moment: rate-limited, or Planning Center's own failure. */
const busy = (response: Response): boolean => response.status === 429 || response.status >= 500;

/** URLs whose run of 404s or 403s is open, oldest first, so the log's memory of them stays bounded. */
const MAX_REFUSED_URLS = 256;
const refused = new OutageLog();
const refusedUrls = new Set<string>();

/** A polled read answered 404 or 403: one line per URL per outage (the status is the kind, so a body
 *  that varies per request is not news), and a reminder every quarter hour it keeps failing. */
function logRefused(url: PcoUrl, status: 403 | 404, line: string): void {
  const key = String(url);
  if (!refusedUrls.has(key) && refusedUrls.size >= MAX_REFUSED_URLS) {
    const oldest = refusedUrls.values().next().value!;
    refusedUrls.delete(oldest);
    refused.forget(oldest);
  }
  refusedUrls.add(key);
  const d = refused.fail(key, String(status), Date.now());
  if (!d.log) return;
  if (status === 404) console.log(`[pco] ${scrub(line, Infinity)}${scrub(d.note)}`);
  else console.warn(`[pco] ${scrub(line, Infinity)}; the connected Planning Center account may not read it${scrub(d.note)}`);
}

/** A URL that answered 404 or 403 and now reads: say so once, and end its outage. */
function readAfterRefused(url: PcoUrl): void {
  const key = String(url);
  if (!refusedUrls.has(key)) return;
  const d = refused.ok(key, Date.now());
  if (!d.log) return;
  refusedUrls.delete(key);
  console.log(`[pco] ${scrub(url)} reads again${scrub(d.note)}`);
}

/** Endpoints answering 429 or 5xx, a path with its ids left out, each with the path its line
 *  named and when one last failed. */
const overloaded = new OutageLog();
const overloadedAt = new Map<string, { path: string; failedAt: number }>();
/** Longer than the hourly scan, so a type that fails in each one is one outage. */
const OVERLOAD_GONE_MS = 90 * 60_000;
const endpointOf = (path: string): string => path.replace(/\/\d+(?=\/|$)/g, "/:id");

/** A read answered 429 or 5xx, on any attempt: one line per endpoint and status per outage. A
 *  scan asks the same of every service type, four times each, and would fill /log within hours. */
function logOverloaded(url: PcoUrl, response: Response, body: string): void {
  const path = new URL(url).pathname;
  const endpoint = endpointOf(path);
  const now = Date.now();
  const last = overloadedAt.get(endpoint);
  if (last && now - last.failedAt >= OVERLOAD_GONE_MS) overloaded.forget(endpoint);
  overloadedAt.set(endpoint, { path: last && overloaded.failing(endpoint) ? last.path : path, failedAt: now });
  const d = overloaded.fail(endpoint, String(response.status), now);
  if (d.log) console.warn(`[pco] ${scrub(response.status)} from ${scrub(url)}: ${scrub(loggedBody(response, body))}${scrub(d.note)}; said once until it reads again`);
}

/** Ends an endpoint's outage when the path its line named reads again. Another id's answer
 *  says nothing about that one, which may never be asked again (last week's plan): it ends
 *  the outage only once nothing has failed for longer than a scan. */
function readAfterOverload(url: PcoUrl): void {
  const path = new URL(url).pathname;
  const endpoint = endpointOf(path);
  const last = overloadedAt.get(endpoint);
  if (!last || (last.path !== path && Date.now() - last.failedAt < OVERLOAD_GONE_MS)) return;
  const d = overloaded.ok(endpoint, Date.now());
  if (!d.log) return;
  overloadedAt.delete(endpoint);
  if (last.path === path) console.log(`[pco] ${scrub(url)} reads again${scrub(d.note)}`);
  else console.log(`[pco] reads like ${scrub(last.path)} have not failed for 90 min`);
}

const loggedBody = (response: Response, body: string): string => (body || response.statusText).slice(0, MAX_LOGGED_BODY);

/** A refused PCO answer's operator-facing reason, with the start of the body on a tagged
 *  log line, so the message stays readable and the evidence stays in /log. A 404 is an
 *  answer (no such person, plan or item), often expected, so it is logged as information
 *  rather than as a warning. */
function refusal(url: PcoUrl, response: Response, body: string, polled = false): string {
  const logged = loggedBody(response, body);
  // Each part is cut to its own length here, so the whole is not cut again below.
  const line = `${response.status} from ${scrub(url)}: ${scrub(logged)}`;
  // A followed plan deleted in Planning Center answers 404 on every live poll, and a service type this
  // account may not read answers 403 to every scan, so a polled read is logged once per outage; an
  // operator's action is logged every time.
  if (polled && (response.status === 404 || response.status === 403)) logRefused(url, response.status, line);
  else if (response.status === 404) console.log(`[pco] ${scrub(line, Infinity)}`);
  else if (!polled || !busy(response)) console.warn(`[pco] ${scrub(line, Infinity)}`);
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
export const PEOPLE_BASE = "https://api.planningcenteronline.com/people/v2";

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
  // ends the loop instead of fetching one page for ever. Starts at the first
  // URL's own offset (page one has none, so 0): a next-link back to it is a
  // rewind, not a page we have yet to read.
  let seenOffset = nextOffset(firstUrl) ?? 0;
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
 * `get` being public, so it has to be true rather than nearly true.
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

/** The Planning Center account a request is made with. */
export interface PcoAccount {
  readonly appId: string;
  readonly secret: string;
}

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

export class PcoHttp {
  // The account every read is made with, set by the integration manager from the saved
  // credentials. Each read takes it once, as its last parameter (the account in use by
  // default), makes all its requests with it and keys its cache entries by its App ID, so
  // a read never answers one account with another's data. A caller making several reads
  // takes it once too and passes it to each.
  private appId: string | null = null;
  private secret: string | null = null;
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
    if (changed) {
      overloaded.forget();
      overloadedAt.clear();
    }
    for (const listener of this.configureListeners) listener(changed);
  }

  onConfigure(listener: (changed: boolean) => void): void {
    this.configureListeners.push(listener);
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
  timeoutMs = { read: 15_000, planItems: 30_000 };
  /**
   * Planning Center not answering at all: a timeout, a refused or reset
   * connection, a 200 that is not JSON. One key, because it is one outage
   * whichever URL found it, so a stall under the 1 Hz live reading is one line
   * and a recovery, never a line per request.
   */
  private readonly unreachable = new OutageLog();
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
      // Every request here is a JSON API call to one fixed host and PCO answers it
      // in place; a redirect would carry the Authorization header to wherever it
      // points. (Attachment `open` is a POST that returns the temporary link in
      // its body, so nothing legitimate redirects.) A 3xx is a failure, not a hop.
      redirect: "error",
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

  async request<T extends PcoNode = PcoNode>(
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
  async get<T extends PcoNode = PcoNode>(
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
      if (busy(response)) {
        logOverloaded(url, response, body);
        if (attempt < MAX_RETRIES) {
          await this.sleep(this.backoffMs(attempt, response.headers.get("Retry-After")));
          continue;
        }
      }
      if (!response.ok) {
        if (response.status === 404) throw new PcoNotFoundError(`PCO API error 404: ${refusal(url, response, body, true)}`);
        throw new Error(`PCO API error ${response.status}: ${refusal(url, response, body, true)}`);
      }

      // Not retried: a gateway's or a captive portal's page does not turn into Planning Center
      // within the few seconds of backoff, and retrying would hold the slot for nothing.
      const json = pcoJson<PcoResponse<T>>(url, body, (line) => this.noteUnreachableLine("not JSON", line));
      readAfterRefused(url);
      readAfterOverload(url);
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
  async postAction(url: PcoUrl, acct: PcoAccount): Promise<void> {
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

  // POST that parses + returns the JSON body (the Live controls' postAction
  // discards it). Used by attachment `open`, which returns a temporary link.
  async postJson<T extends PcoNode = PcoNode>(url: PcoUrl, acct: PcoAccount): Promise<PcoResponse<T>> {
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
}

export const pcoHttp = new PcoHttp();
