// api.ts — Backend client for the renderer.
//
// invoke<T>(channel, params?) maps logical channels to HTTP fetch calls.
// onNotification(channel, cb)  subscribes to SSE push events.
//
// The renderer is always served from the same origin as the HTTP server
// (port 8788), so all paths here are relative.

import { errorMessage } from "@main/services/errors";
import { DEPLOY_NOW_TIMEOUT_MS } from "@main/types/servicecue-deploy";
import { logToServer } from "./client-log";
import { isPublicMode } from "./public-mode";
import { startPublicLive, type PublicLiveDeps } from "./public-live";
import { readStored } from "./safe-storage";
import { monotonicNow, serverClock } from "./server-clock";
import { HYDRATED_CHANNELS, HYDRATED_SET, REMOVAL_CHANNELS, hasRemovalChannel, staleByRemoval, withRemovalChannels } from "./sse-channels";
import { SSE_HEARTBEAT_EVENT, SSE_SILENCE_MS } from "@main/types/sse";
import { createSubscribeReporter } from "./subscribe-reporter";
import { uid } from "./uid";

type Params = Record<string, unknown> | undefined;

// ── HTTP helpers ──────────────────────────────────────────────────────────────

// Hard ceiling so a request that never settles (e.g. a stalled backend route)
// surfaces as an error instead of hanging a query in its loading state forever.
const REQUEST_TIMEOUT_MS = 15000;

/** An HTTP error carrying its status and the server's machine-readable `code`. */
export interface ApiError extends Error {
  status?: number;
  code?: string;
  /** The whole answer, for a refusal that carries more than its message: a 409
   *  `screens-changed` carries the screens as they are now. */
  body?: Record<string, unknown>;
}

/** What a non-2xx answer carries: a message, a machine-readable code, and
 *  whatever else that refusal needs. */
type ErrorBody = { error?: string; code?: string; [k: string]: unknown };

/** A non-2xx answer's body, or null when it is not JSON — never fatal. */
async function errorBody(res: Response): Promise<ErrorBody | null> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** The Error a read that ran past REQUEST_TIMEOUT_MS becomes. */
function timeoutError(path: string, cause: unknown): Error {
  return new Error(`Request to ${path} timed out`, { cause });
}

/** Did this request fail by running out of time, as opposed to being answered or refused? */
export function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && err.cause instanceof DOMException && err.cause.name === "TimeoutError";
}

/** The Error a non-2xx answer becomes, from its status and parsed body. */
function httpError(status: number, statusText: string, body: ErrorBody | null): ApiError {
  const err = new Error(typeof body?.error === "string" ? body.error : statusText) as ApiError;
  err.status = status;
  if (typeof body?.code === "string") err.code = body.code;
  if (body && typeof body === "object") err.body = body;
  return err;
}

// ── Shared reads ──────────────────────────────────────────────────────────────
//
// A first read of a live snapshot joins an identical one already on its way
// instead of sending a second. Every page asked for the same snapshot more than
// once at the same moment: the context bar's stage-state store and the settings
// query each read /api/state (60 KB) at mount, 5 ms apart, and every status
// hook instance read its own copy. The Screens page was the worst of it — each
// preview is an iframe running the whole kiosk app, so it read every snapshot
// again, per preview: 82 reads for 28 distinct answers on one visit, /api/state
// nine times. On a slow link those queued behind the browser's six connections
// until some hit REQUEST_TIMEOUT_MS and failed.
//
// ONLY the paths in SHARED_READ_PATHS, and only a plain GET. Each is the
// snapshot a live channel also carries, read once to hydrate: nobody reads one
// of them again to catch a change, because the push carries the change, and
// every consumer already orders its read against pushes that overtake it (a
// rev, or "a push arrived first, drop the read"). A read that re-asks BECAUSE
// something changed must never join one sent before the change, which is why
// sharing is a list and not the default, and why any write clears every read
// on its way (asWrite) — the refetch after a save always goes out fresh.
//
// Only a read still ON ITS WAY is joined, and only one sent within
// JOIN_WINDOW_MS. A finished answer is never reused.
//
// A joined read was sent BEFORE the caller asked, and that is only safe where
// the caller can tell it from something newer. For a snapshot carrying a server
// `rev` it can: every consumer of one orders read against push by rev, through
// useStatusChannel. For one without, a consumer trusts a read because it sent it
// AFTER subscribing — so a later mount joining an earlier mount's read could
// apply an answer older than the frame it had just been replayed, and keep it
// until the next push, which on a quiet channel is hours. So for those a joined
// answer is used only if nothing newer on its channel has reached this frame
// since that read was sent; otherwise the caller sends its own, exactly as it
// would have without sharing. "Newer" is when the content arrived: a live
// frame's arrival, or for a replay the time the cache took it.
//
// A same-origin preview frame reads through its parent's copy of this, so one
// answer serves the page and every preview in it. What crosses between frames
// is the parsed body, and each caller takes its own structuredClone of it in its
// own realm: no object is shared between callers or crosses as a live reference.
// The staleness check reads the CALLER's frame's content times, which holds
// because every reader of these paths subscribes to the paired channel in its
// own frame (the hydrate-then-subscribe shape); a reader that did not would see
// no newer content, and trust a joined answer it should have re-asked.

/**
 * The reads that may be shared: the hydrate read behind each live snapshot, the
 * channel that carries the same snapshot, and whether the answer carries a
 * server `rev` its consumers order by. Checked against prod, 27 Sep 2026.
 * Sorted by path, one per line. shared-reads-table.test.ts pins the list and
 * asks the server code itself whether each `rev: true` answer carries one.
 */
export const SHARED_READ_PATHS: ReadonlyMap<string, { channel: string; rev: boolean }> = new Map([
  ["/api/attendance/history/current", { channel: "attendance:history", rev: false }],
  ["/api/baptism", { channel: "baptism:state", rev: false }],
  ["/api/displays/presence", { channel: "displays:presence", rev: true }],
  ["/api/integrations", { channel: "integrations:state-changed", rev: false }],
  ["/api/integrations/wireless/channels", { channel: "wireless:channels", rev: false }],
  ["/api/obs/status", { channel: "obs:status", rev: true }],
  ["/api/pco/live", { channel: "pco:live", rev: false }],
  ["/api/people/count", { channel: "people:count", rev: true }],
  ["/api/propresenter/instances", { channel: "propresenter:instances", rev: false }],
  ["/api/propresenter/status", { channel: "propresenter:status", rev: true }],
  ["/api/pvp/status", { channel: "pvp:status", rev: true }],
  ["/api/reaper/status", { channel: "reaper:status", rev: true }],
  ["/api/resi/status", { channel: "resi:status", rev: true }],
  ["/api/scores/status", { channel: "scores:status", rev: true }],
  ["/api/service-timeline/current", { channel: "service-timeline:history", rev: false }],
  ["/api/spl/metrics", { channel: "spl:metrics", rev: true }],
  ["/api/state", { channel: "stage:state-changed", rev: false }],
  ["/api/update/status", { channel: "update:status", rev: false }],
  ["/api/youtube/status", { channel: "youtube:status", rev: true }],
]);

/**
 * When the newest content on each channel reached THIS frame: a live frame's
 * arrival, or for a replay the time its cache took it. Only ever moves forward.
 */
const contentAt = new Map<string, number>();

function noteContent(channel: string, at: number): void {
  if (at > (contentAt.get(channel) ?? 0)) contentAt.set(channel, at);
}

/** What one shared read came back as — clone-safe data only, so it can serve a
 *  caller in another frame. */
type SharedRead =
  | { kind: "ok"; body: unknown }
  | { kind: "http"; status: number; statusText: string; body: ErrorBody | null }
  | { kind: "timeout" }
  | { kind: "failed"; name: string; message: string; cause: string | null };

/** A shared read's answer, and when that read was sent. */
interface SharedAnswer {
  sentAt: number;
  result: SharedRead;
}

/** A frame's reader, published for the frames inside it. */
interface SharedReader {
  read: (path: string) => Promise<SharedAnswer>;
  /** A write went out: nothing already on its way may be joined. */
  invalidate: () => void;
}

/** How long after it was sent a read on its way may still be joined. */
const JOIN_WINDOW_MS = 2000;
/** Where a frame publishes its reader. Versioned: a preview built from a newer
 *  bundle than its page must not call a reader with a different contract. */
const SHARED_READER_KEY = "__stageUtilitySharedReader_v1";

/** Reads on their way, by path. `fetchFn` is the fetch that sent it: a read
 *  made through a different fetch (a test's stub, replaced per case) is a
 *  different network and is never joined. */
const readsInFlight = new Map<string, { at: number; fetchFn: typeof fetch; read: Promise<SharedAnswer> }>();

function sendRead(path: string): Promise<SharedAnswer> {
  const now = Date.now();
  const fetchFn = globalThis.fetch;
  const hit = readsInFlight.get(path);
  if (hit && hit.fetchFn === fetchFn && now - hit.at <= JOIN_WINDOW_MS) return hit.read;
  const result = (async (): Promise<SharedRead> => {
    try {
      const res = await fetchFn(path, {
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) return { kind: "http", status: res.status, statusText: res.statusText, body: await errorBody(res) };
      return { kind: "ok", body: await res.json() };
    } catch (err) {
      if (err instanceof DOMException && err.name === "TimeoutError") return { kind: "timeout" };
      return {
        kind: "failed",
        name: err instanceof Error ? err.name : "Error",
        message: errorMessage(err),
        // Node says "fetch failed" and puts the real reason one level down.
        cause: err instanceof Error && err.cause !== undefined ? errorMessage(err.cause) : null,
      };
    }
  })();
  const read = result.then((r): SharedAnswer => ({ sentAt: now, result: r }));
  const entry = { at: now, fetchFn, read };
  readsInFlight.set(path, entry);
  void read.then(() => {
    if (readsInFlight.get(path) === entry) readsInFlight.delete(path);
  });
  return read;
}

/** The reader this frame uses: its same-origin parent's when there is one (a
 *  Screens preview inside the operator app), its own otherwise. */
const sharedReader: SharedReader = (() => {
  try {
    if (typeof window !== "undefined" && window.parent !== window) {
      const theirs = (window.parent as unknown as Record<string, unknown>)[SHARED_READER_KEY] as SharedReader | undefined;
      if (typeof theirs?.read === "function" && typeof theirs.invalidate === "function") return theirs;
    }
  } catch {
    /* a parent on another origin: reading its properties throws */
  }
  return { read: sendRead, invalidate: () => readsInFlight.clear() };
})();
if (typeof window !== "undefined") (window as unknown as Record<string, unknown>)[SHARED_READER_KEY] = sharedReader;

async function sharedGet<T>(path: string, share: { channel: string; rev: boolean }): Promise<T> {
  const askedAt = Date.now();
  const { sentAt, result: r } = await sharedReader.read(path);
  // Joined a read sent before this caller asked, for a snapshot its consumer
  // cannot order, and something newer has reached this frame since: the answer
  // may be older than what the consumer already holds. Ask again.
  if (!share.rev && sentAt < askedAt && (contentAt.get(share.channel) ?? 0) > sentAt) {
    return sendAsAsked<T>(path);
  }
  switch (r.kind) {
    case "ok":
      return structuredClone(r.body) as T;
    case "http":
      throw httpError(r.status, r.statusText, r.body);
    case "timeout":
      throw timeoutError(path, new DOMException("signal timed out", "TimeoutError"));
    case "failed": {
      // Rebuilt in this frame's realm, so `instanceof TypeError` holds here.
      const options = r.cause === null ? undefined : { cause: new Error(r.cause) };
      let err: Error;
      if (r.name === "TypeError") err = new TypeError(r.message, options);
      else if (r.name === "SyntaxError") err = new SyntaxError(r.message, options);
      else err = new Error(r.message, options);
      if (err.name !== r.name) err.name = r.name;
      throw err;
    }
  }
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  // A plain read of a live snapshot is shared (see "Shared reads" above).
  // Anything carrying its own options goes out as asked, and a write first
  // stops every read on its way from being joined, before AND after it lands.
  const share = init === undefined ? SHARED_READ_PATHS.get(path) : undefined;
  if (share) return sharedGet<T>(path, share);
  if (init?.method !== undefined && init.method !== "GET") return asWrite(() => sendAsAsked<T>(path, init));
  return sendAsAsked<T>(path, init);
}

/**
 * Send a write so that no read already on its way can be joined across it —
 * before it goes out, and again once it has landed, so the refetch after a
 * save is always sent after the save. EVERY write goes through here, including
 * the one that cannot use apiFetch (cues:call).
 */
async function asWrite<T>(send: () => Promise<T>): Promise<T> {
  sharedReader.invalidate();
  try {
    return await send();
  } finally {
    sharedReader.invalidate();
  }
}

// ── Leaving the page ─────────────────────────────────────────────────────────
//
// A tab close or a reload inside a debounce tears the page down before the timer
// fires, and React runs no cleanup then, so what was typed in the last moment is
// gone. Whatever holds such a value registers a flusher here; on `pagehide` the
// flushers run, and a write sent while the page is leaving goes out as a keepalive
// request, which the browser carries on after the page has gone. Both work over
// plain HTTP, and neither reads a Sec-Fetch-* header.

/** What a keepalive request's body may be. Browsers cap the bodies of all keepalive
 *  requests in flight at once at 64 KiB, and refuse the whole request above it;
 *  this stays under, for the headers and a log line that may be in flight beside it. */
const KEEPALIVE_BODY_LIMIT = 60_000;

/** True from `pagehide` until a `pageshow` says the page came back (the back/forward
 *  cache restores it with its state, so it must not keep sending keepalive requests). */
let pageLeaving = false;

const leaveFlushers = new Set<() => void>();
let leaveListenersOn: Window | null = null;

/** Bound lazily, to whichever window exists when something first registers: a module
 *  that loaded before the DOM (a test's) must not have missed its one chance. */
function listenForPageLeave(): void {
  if (typeof window === "undefined" || leaveListenersOn === window) return;
  leaveListenersOn = window;
  window.addEventListener("pagehide", () => {
    pageLeaving = true;
    // Every flusher runs even if one throws; the first failure is rethrown after,
    // so it still reaches the console and window.onerror rather than being eaten.
    let first: unknown;
    let failed = false;
    for (const flush of [...leaveFlushers]) {
      try {
        flush();
      } catch (err) {
        if (!failed) first = err;
        failed = true;
      }
    }
    if (failed) throw first;
  });
  window.addEventListener("pageshow", () => {
    pageLeaving = false;
  });
}

/**
 * Run `flush` when the page is leaving, before it is gone. `flush` sends what is
 * still waiting out a debounce, through `invoke`, which makes that a keepalive
 * request. Returns the function that unregisters it.
 */
export function flushOnPageLeave(flush: () => void): () => void {
  listenForPageLeave();
  leaveFlushers.add(flush);
  return () => {
    leaveFlushers.delete(flush);
  };
}

/** True while the page is leaving: a write that must go out now does not wait behind another. */
export function pageIsLeaving(): boolean {
  return pageLeaving;
}

/** The bytes a request body will put on the wire, or null when it is not a kind this knows. */
function bodyBytes(body: RequestInit["body"]): number | null {
  if (body === undefined || body === null) return 0;
  if (typeof body === "string") return new TextEncoder().encode(body).length;
  if (body instanceof Blob) return body.size;
  return null;
}

/** `init`, made a keepalive request when the page is leaving and the write fits one. */
function whileLeaving(path: string, init?: RequestInit): RequestInit | undefined {
  if (!pageLeaving || !init?.method || init.method === "GET" || init.keepalive !== undefined) return init;
  const size = bodyBytes(init.body);
  if (size === null) return init;
  if (size > KEEPALIVE_BODY_LIMIT) {
    // Not dropped: sent as an ordinary request, which the browser may cancel with the page.
    // Said on /log, so a note that did not survive a reload is not a mystery.
    logToServer("api", `a ${size}-byte write to ${path} was still pending as the page closed, over the ${KEEPALIVE_BODY_LIMIT}-byte keepalive limit, so it was sent as an ordinary request and may not have arrived`);
    return init;
  }
  return { ...init, keepalive: true };
}

async function sendAsAsked<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      ...whileLeaving(path, init),
      headers: { "Content-Type": "application/json", ...init?.headers },
      signal: init?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") throw timeoutError(path, err);
    throw err;
  }
  // Carry the status and any machine-readable `code` on the Error. Callers that
  // only interpolate the message are unaffected, but one that has to tell a
  // conflict from a failure (a 409 is a choice, not an error) now can.
  if (!res.ok) throw httpError(res.status, res.statusText, await errorBody(res));
  return res.json() as Promise<T>;
}

function sendJson<T>(method: "POST" | "PATCH" | "PUT", path: string, body: unknown, keepalive?: boolean): Promise<T> {
  return apiFetch<T>(path, { method, body: body !== undefined ? JSON.stringify(body) : undefined, ...(keepalive ? { keepalive } : {}) });
}

function post<T>(path: string, body?: unknown): Promise<T> {
  return sendJson<T>("POST", path, body);
}

function patch<T>(path: string, body?: unknown): Promise<T> {
  return sendJson<T>("PATCH", path, body);
}

/** `keepalive`: the request is still sent once the page has gone (a page closing). */
function put<T>(path: string, body?: unknown, { keepalive }: { keepalive?: boolean } = {}): Promise<T> {
  return sendJson<T>("PUT", path, body, keepalive);
}

/** A stage plot's kept draft. */
const draftPath = (p: Record<string, unknown>) => `/api/stageplots/plots/${encodeURIComponent(p.id as string)}/draft`;

function del<T>(path: string): Promise<T> {
  return apiFetch<T>(path, { method: "DELETE" });
}

/** How long an upload may take: a 25 MB PDF over a slow LAN, or a 12 MP photo a
 *  Raspberry Pi converts, takes longer than an ordinary request. */
const UPLOAD_TIMEOUT_MS = 120_000;

/** A POST whose body is the bytes of a file, not JSON. */
function rawUpload<T>(path: string, bytes: Blob): Promise<T> {
  return apiFetch<T>(path, {
    method: "POST",
    body: bytes,
    headers: { "Content-Type": bytes.type || "application/octet-stream" },
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
}

/** A DELETE that carries a body: deleting a board says what its screens show next. */
function delWithBody<T>(path: string, body: unknown): Promise<T> {
  return apiFetch<T>(path, { method: "DELETE", body: JSON.stringify(body) });
}

// ── Channel → HTTP mapping ────────────────────────────────────────────────────

/**
 * Every channel `invoke()` actually dispatches, as a SORTED union — one entry
 * per line, never a bare count, for the reason this repo's other exact-list
 * guards give: a count cannot tell an add plus a remove from no change, and a
 * single line is a guaranteed merge conflict between two branches each adding
 * a channel.
 *
 * Tied to the switch below in both directions, each a `tsc` failure: delete a
 * `case` and its member reaches `default:`, which is not assignable to
 * `never`; delete a member and its `case` is no longer comparable to the
 * union (TS2678). A new channel is a member here AND a case there.
 *
 * `invoke()` takes this union rather than `string`, so every channel reaching
 * it has to be a member to compile: a literal, a ternary, a typed variable
 * (baptism-operator.tsx's `primaryChannel`), or the parameter of a wrapper
 * however deeply nested. A wrapper whose channel is `string` cannot forward to
 * it at all. The ways past that are a cast, an `any`, and a METHOD-syntax
 * signature that declares `string`: TypeScript checks method parameters
 * bivariantly, so anything whose channel is IpcChannel (`invoke`, a typed
 * wrapper, a class or object-literal method) can stand in for
 * `{ send(channel: string): Promise<unknown> }`, where the property form
 * `send: (channel: string) => Promise<unknown>` rejects it. Lint requires the
 * property form throughout renderer/ (`@typescript-eslint/method-signature-style`),
 * which leaves class and object-literal methods (the latter taken as a type
 * with `typeof`) and constructors, bivariant the same way, and any signature
 * declared outside renderer/. A channel chosen at runtime is written
 * as a literal in each call that can send it, a ternary or one call per choice,
 * as use-stream-state.ts does: a table read through a key or a generic hides
 * which entry is sent.
 *
 * What a type cannot say is whether a channel still has a caller. That is
 * api-channels.test.ts, which asks the type checker which literal channels
 * actually reach invoke(), and refuses the routes past this union it can see:
 * a cast, an `any`, and invoke, a forwarder or an object holding one handed on
 * as a value.
 */
export type IpcChannel =
  | "app:getInfo"
  | "attendance:deleteHistory"
  | "attendance:getHistory"
  | "attendance:getHistoryCurrent"
  | "attendance:listSummaries"
  | "automation:addRule"
  | "automation:clearLog"
  | "automation:importPairs"
  | "automation:log"
  | "automation:plan-items"
  | "automation:propresenter-instances"
  | "automation:propresenter-macros"
  | "automation:registry"
  | "automation:removeRule"
  | "automation:rules"
  | "automation:setSettings"
  | "automation:settings"
  | "automation:runRule"
  | "automation:updateRule"
  | "automation:writeOwnedPress"
  | "backup:getSchedule"
  | "backup:runNow"
  | "backup:setSchedule"
  | "baptism:advance"
  | "baptism:baptized"
  | "baptism:deleteSession"
  | "baptism:dismissSaveError"
  | "baptism:finish"
  | "baptism:get"
  | "baptism:getTriggers"
  | "baptism:lane"
  | "baptism:next"
  | "baptism:pause"
  | "baptism:rebuild"
  | "baptism:reset"
  | "baptism:resume"
  | "baptism:sessions"
  | "baptism:setMode"
  | "baptism:setTriggers"
  | "baptism:start"
  | "baptism:startBaptisms"
  | "baptism:undo"
  | "barItems:set"
  | "boards:check"
  | "boards:clearOverride"
  | "boards:copyFrom"
  | "boards:create"
  | "boards:delete"
  | "boards:duplicate"
  | "boards:list"
  | "boards:promote"
  | "boards:saveAll"
  | "boards:targets"
  | "boards:update"
  | "calendar:getGrid"
  | "calendar:sources"
  | "captions:setChannelColor"
  | "captions:setFollowProdcomColors"
  | "checklist:clear"
  | "checklist:get"
  | "checklist:sources"
  | "checklist:tick"
  | "companion:buttons"
  | "companion:page"
  | "companion:pairs"
  | "companion:refreshButtons"
  | "config:deleteSnapshot"
  | "config:import"
  | "config:listSnapshots"
  | "config:recallSnapshot"
  | "config:saveSnapshot"
  | "cues:call"
  | "cues:homeAssistantYaml"
  | "cues:manifest"
  | "cues:mintToken"
  | "cues:revokeToken"
  | "cues:states"
  | "cues:usage"
  | "cues:tokens"
  | "devices:claim"
  | "devices:list"
  | "devices:release"
  | "devices:setEnabled"
  | "devices:requestUpdate"
  | "devices:scan"
  | "displays:getPresence"
  | "displays:refresh"
  | "history:deleteMilestone"
  | "history:editWindow"
  | "history:live"
  | "history:listMilestones"
  | "history:getTrendsPrefs"
  | "history:setTrendsPrefs"
  | "history:merge"
  | "history:rebuild"
  | "history:recalcAttendance"
  | "history:saveMilestone"
  | "history:setItemCounted"
  | "history:setItemTimes"
  | "icons:setColor"
  | "icons:setIcon"
  | "integrations:list"
  | "integrations:setConfig"
  | "integrations:setEnabled"
  | "integrations:test"
  | "layout:uploadImage"
  | "layoutGroups:delete"
  | "layoutGroups:list"
  | "layoutGroups:save"
  | "layoutTemplates:delete"
  | "layoutTemplates:list"
  | "layoutTemplates:save"
  | "layoutTemplates:update"
  | "home:getSnoozes"
  | "home:snooze"
  | "home:unsnooze"
  | "messages:clearAlert"
  | "messages:get"
  | "messages:reply"
  | "messages:send"
  | "messaging:get"
  | "messaging:set"
  | "notes:set"
  | "obs:getStatus"
  | "osc:addTarget"
  | "osc:getFeedback"
  | "osc:getFeedbackPort"
  | "osc:listTargets"
  | "osc:removeTarget"
  | "osc:send"
  | "osc:setFeedbackPort"
  | "osc:testTarget"
  | "osc:updateTarget"
  | "outputs:add"
  | "outputs:openWindow"
  | "outputs:remove"
  | "outputs:rename"
  | "outputs:reorder"
  | "outputs:setAllowHls"
  | "outputs:setGroups"
  | "outputs:setHideTopBar"
  | "outputs:setLocked"
  | "outputs:setRotation"
  | "outputs:setSlug"
  | "outputs:setTextSize"
  | "outputs:setVideoMode"
  | "outputs:setView"
  | "patch:get"
  | "patch:parseXlsx"
  | "patch:save"
  | "pco:getLive"
  | "pco:getPlanItems"
  | "pco:liveNext"
  | "pco:livePrevious"
  | "people:getCount"
  | "plans:exportPreview"
  | "plans:upcoming"
  | "presets:delete"
  | "presets:import"
  | "presets:list"
  | "presets:overwrite"
  | "presets:rename"
  | "presets:reorder"
  | "prodcom:clearTranscript"
  | "prodcom:getChannels"
  | "prodcom:getTranscript"
  | "propresenter:getInstances"
  | "propresenter:getStatus"
  | "pvp:getStatus"
  | "qsys:addPanelControls"
  | "qsys:allowControls"
  | "qsys:allowlist"
  | "qsys:bindings"
  | "qsys:catalog"
  | "qsys:checkPin"
  | "qsys:exportAllowlist"
  | "qsys:exportPanels"
  | "qsys:groups"
  | "qsys:importAllowlist"
  | "qsys:lease"
  | "qsys:panelRepairs"
  | "qsys:panelValues"
  | "qsys:pin"
  | "qsys:previewPanelImport"
  | "qsys:removeAllowEntry"
  | "qsys:setAllowlist"
  | "qsys:setGroups"
  | "qsys:setPin"
  | "qsys:status"
  | "qsys:write"
  | "reaper:getStatus"
  | "resi:getStatus"
  | "rosstalk:addTarget"
  | "rosstalk:commands"
  | "rosstalk:removeTarget"
  | "rosstalk:send"
  | "rosstalk:setSimulate"
  | "rosstalk:targets"
  | "rosstalk:test"
  | "rosstalk:updateTarget"
  | "savedColors:set"
  | "scores:getFavourites"
  | "scores:getStatus"
  | "scores:listTeams"
  | "scores:setFavourites"
  | "security:hostNames"
  | "security:setHostNames"
  | "servicecue:getConfig"
  | "servicecue:deployNow"
  | "servicecue:generateToken"
  | "servicecue:getPublish"
  | "servicecue:listLayouts"
  | "servicecue:listRoles"
  | "servicecue:noteCategories"
  | "servicecue:rundown"
  | "servicecue:saveLayouts"
  | "servicecue:saveRoles"
  | "servicecue:seedRoles"
  | "servicecue:setConfig"
  | "servicecue:setDeployCredentials"
  | "servicecue:setPublish"
  | "servicecue:testPublish"
  | "sensource:listLocations"
  | "sensource:listZones"
  | "serviceTimeline:delete"
  | "serviceTimeline:get"
  | "serviceTimeline:getCurrent"
  | "serviceTimeline:list"
  | "serviceTimeline:resetPacing"
  | "settings:setBaptismAutoStart"
  | "settings:setChecklistSources"
  | "settings:setHourCycle"
  | "settings:setReconnectSchedule"
  | "settings:setTaperWindow"
  | "settings:setTimezone"
  | "sidebar:set"
  | "spl:deleteHistory"
  | "spl:getHistory"
  | "spl:getHistoryCurrent"
  | "spl:getMetrics"
  | "spl:getSummary"
  | "spl:getVisibleMetrics"
  | "spl:listHistory"
  | "spl:series"
  | "spl:setVisibleMetrics"
  | "stage:getBrandingSource"
  | "stage:getRemoteUrl"
  | "stage:getState"
  | "stage:listAllTeamPositions"
  | "stage:listPlans"
  | "stage:listServiceTypes"
  | "stage:listTeamPositions"
  | "stage:newServerId"
  | "stage:refresh"
  | "stage:selectNextPlan"
  | "stage:setAllowedServiceTypes"
  | "stage:setBranding"
  | "stage:setKioskDiscovery"
  | "stage:setAutoUpdateMachines"
  | "stage:setNdiEnabled"
  | "stage:setOnboardingDismissed"
  | "stage:setPlan"
  | "stage:setPlanMode"
  | "stage:setPlanSwitcherMode"
  | "stage:setPublicUrl"
  | "stage:setServiceType"
  | "stage:setShowQr"
  | "stageplots:createPlot"
  | "stageplots:createVenue"
  | "stageplots:deleteBackground"
  | "stageplots:deletePlot"
  | "stageplots:deleteVenue"
  | "stageplots:discardDraft"
  | "stageplots:drafts"
  | "stageplots:duplicatePlot"
  | "stageplots:get"
  | "stageplots:keepDraft"
  | "stageplots:keepDraftOnLeave"
  | "stageplots:link"
  | "stageplots:patch"
  | "stageplots:publish"
  | "stageplots:publishNow"
  | "stageplots:regenerate"
  | "stageplots:removePending"
  | "stageplots:saveItems"
  | "stageplots:setDefault"
  | "stageplots:setListed"
  | "stageplots:setOverride"
  | "stageplots:unpublish"
  | "stageplots:updateBackground"
  | "stageplots:updatePlot"
  | "stageplots:updateVenue"
  | "stageplots:uploadImage"
  | "stageplots:uploadPdf"
  | "update:apply"
  | "update:check"
  | "update:dismissNotice"
  | "update:lock"
  | "update:notices"
  | "update:releaseNotes"
  | "update:restart"
  | "update:setAuto"
  | "update:setTrack"
  | "update:status"
  | "video:addFeed"
  | "video:feedUsage"
  | "video:ffmpeg"
  | "video:importFeeds"
  | "video:newPushPassword"
  | "video:previewImport"
  | "video:probe"
  | "video:pushAddress"
  | "video:removeFeed"
  | "video:setFfmpegPath"
  | "video:setPorts"
  | "video:state"
  | "video:updateFeed"
  | "views:add"
  | "views:duplicate"
  | "views:import"
  | "views:remove"
  | "views:rename"
  | "views:reorder"
  | "views:resolveSlots"
  | "views:setBoard"
  | "views:setCalendarFilters"
  | "views:setHideChrome"
  | "views:setQsys"
  | "views:dismissQsysInactive"
  | "views:setKind"
  | "views:setLayout"
  | "views:setServiceCueLayout"
  | "views:setShowInSidebar"
  | "views:setSlotsLayout"
  | "views:setRole"
  | "window:closeSettings"
  | "wireless:addConnection"
  | "wireless:channelStatuses"
  | "wireless:chargerBays"
  | "wireless:getMeterRate"
  | "wireless:listChannels"
  | "wireless:listConnections"
  | "wireless:listProviders"
  | "wireless:removeConnection"
  | "wireless:setMeterRate"
  | "wireless:testConnection"
  | "wireless:trustCertificate"
  | "wireless:updateConnection"
  | "youtube:connectCancel"
  | "youtube:connectDisconnect"
  | "youtube:connectStart"
  | "youtube:connectStatus"
  | "youtube:getStatus";

export async function invoke<T>(channel: IpcChannel, params?: Params): Promise<T> {
  const p = params ?? {};

  switch (channel) {
    // ── Stage state ────────────────────────────────────────────────────
    case "stage:getState":
      return apiFetch<T>("/api/state");

    case "prodcom:getTranscript":
      return apiFetch<T>("/api/prodcom/transcript");
    case "prodcom:clearTranscript":
      return post<T>("/api/prodcom/transcript/clear");
    case "prodcom:getChannels":
      return apiFetch<T>("/api/prodcom/channels");

    case "stage:listServiceTypes":
      return apiFetch<T>("/api/service-types");

    case "stage:listPlans": {
      const id = p.serviceTypeId as string;
      return apiFetch<T>(`/api/plans?serviceTypeId=${encodeURIComponent(id)}`);
    }

    case "stage:listTeamPositions": {
      // The type being EDITED, when the caller names one; the service type selected in the app otherwise.
      const id = p.serviceTypeId as string | undefined;
      return apiFetch<T>(id ? `/api/team-positions?serviceTypeId=${encodeURIComponent(id)}` : "/api/team-positions");
    }

    case "stage:listAllTeamPositions":
      return apiFetch<T>("/api/team-positions?all=1");

    // ── ServiceCue ──────────────────────────────────────────────────────
    case "servicecue:listLayouts":
      return apiFetch<T>("/api/servicecue/layouts");

    case "servicecue:saveLayouts":
      return post<T>("/api/servicecue/layouts", { layouts: p.layouts });

    case "servicecue:getConfig":
      return apiFetch<T>("/api/servicecue/config");

    case "servicecue:setConfig":
      return post<T>("/api/servicecue/config", { serviceTypeIds: p.serviceTypeIds });

    // The public link: the settings and how publishing is going, the write, and a
    // connection test. The test sends only what the form holds — see the route.
    case "servicecue:getPublish":
      return apiFetch<T>("/api/servicecue/publish");

    case "servicecue:setPublish":
      return post<T>("/api/servicecue/publish", p);

    case "servicecue:testPublish":
      return post<T>("/api/servicecue/publish/test", p);

    // Keeping the page itself up to date: the Cloudflare account and token, and "Update the page now".
    case "servicecue:setDeployCredentials":
      return post<T>("/api/servicecue/publish/deploy-credentials", p);

    case "servicecue:generateToken":
      // Waits for the secret, the page taking it (about 30 s) and the save: past the usual 15 s, so Update the page now's ceiling.
      return apiFetch<T>("/api/servicecue/publish/generate-token", { method: "POST", body: "{}", signal: AbortSignal.timeout(DEPLOY_NOW_TIMEOUT_MS) });

    case "servicecue:deployNow":
      // The answer waits for the whole deploy, which runs well past the usual 15 s.
      return apiFetch<T>("/api/servicecue/publish/deploy", {
        method: "POST",
        body: JSON.stringify(p),
        signal: AbortSignal.timeout(DEPLOY_NOW_TIMEOUT_MS),
      });

    case "servicecue:listRoles":
      return apiFetch<T>("/api/servicecue/roles");

    case "servicecue:saveRoles":
      return post<T>("/api/servicecue/roles", { roles: p.roles });

    // Adds a role for any category this service type defines that no role covers.
    // Only ever adds — never merges, never removes. Answers with every role.
    case "servicecue:seedRoles":
      return post<T>("/api/servicecue/roles/seed", { serviceTypeId: p.serviceTypeId });

    case "servicecue:noteCategories": {
      const id = p.serviceTypeId as string;
      return apiFetch<T>(`/api/servicecue/note-categories?serviceTypeId=${encodeURIComponent(id)}`);
    }

    // ── Stage patch sheet ───────────────────────────────────────────────
    case "patch:get":
      return apiFetch<T>("/api/patch");

    case "patch:save":
      return post<T>("/api/patch", { file: p.file });

    case "patch:parseXlsx":
      return post<T>("/api/patch/parse-xlsx", { xlsx: p.xlsx });

    // ── Stage plots ─────────────────────────────────────────────────────
    case "stageplots:get":
      return apiFetch<T>("/api/stageplots");

    case "stageplots:patch":
      return apiFetch<T>("/api/stageplots/patch");

    case "stageplots:createVenue":
      return post<T>("/api/stageplots/venues", p.venue);

    case "stageplots:updateVenue":
      return patch<T>(`/api/stageplots/venues/${encodeURIComponent(p.id as string)}`, p.changes);

    case "stageplots:deleteVenue":
      return del<T>(`/api/stageplots/venues/${encodeURIComponent(p.id as string)}`);

    case "stageplots:setDefault":
      return post<T>(`/api/stageplots/venues/${encodeURIComponent(p.venueId as string)}/default`, { plotId: p.plotId });

    case "stageplots:setOverride":
      return put<T>("/api/stageplots/overrides", { planId: p.planId, venueId: p.venueId, plotId: p.plotId, planDate: p.planDate });

    case "stageplots:uploadImage": {
      // The bytes are the body. A page rendered from a PDF names that PDF, kept
      // by stageplots:uploadPdf, and which of its pages this is.
      const q = new URLSearchParams({ name: String(p.name) });
      if (p.original !== undefined) {
        q.set("original", String(p.original));
        q.set("page", String(p.page));
        q.set("pages", String(p.pages));
      }
      return rawUpload<T>(`/api/stageplots/backgrounds?${q}`, p.bytes as Blob);
    }

    case "stageplots:uploadPdf":
      return rawUpload<T>(`/api/stageplots/backgrounds/pdf?${new URLSearchParams({ name: String(p.name) })}`, p.bytes as Blob);

    case "stageplots:updateBackground":
      return patch<T>(`/api/stageplots/backgrounds/${encodeURIComponent(p.id as string)}`, p.changes);

    case "stageplots:deleteBackground":
      return del<T>(`/api/stageplots/backgrounds/${encodeURIComponent(p.id as string)}`);

    case "stageplots:createPlot":
      return post<T>("/api/stageplots/plots", p.plot);

    case "stageplots:duplicatePlot":
      return post<T>(`/api/stageplots/plots/${encodeURIComponent(p.id as string)}/duplicate`);

    case "stageplots:updatePlot":
      return patch<T>(`/api/stageplots/plots/${encodeURIComponent(p.id as string)}`, p.changes);

    case "stageplots:deletePlot":
      return del<T>(`/api/stageplots/plots/${encodeURIComponent(p.id as string)}`);

    // The whole item list, against the version it was loaded at: 409 when the
    // plot changed since (the error carries status 409 and the current version).
    case "stageplots:drafts":
      return apiFetch<T>("/api/stageplots/drafts");

    case "stageplots:keepDraft":
      return put<T>(draftPath(p), { baseVersion: p.baseVersion, items: p.items });

    // The page is going: a keepalive request is still sent once it has. Browsers cap its body
    // at 64 KB, so a very large draft is refused here, and the leave guard has already asked.
    case "stageplots:keepDraftOnLeave":
      return put<T>(draftPath(p), { baseVersion: p.baseVersion, items: p.items }, { keepalive: true });

    case "stageplots:discardDraft":
      return del<T>(draftPath(p));

    case "stageplots:saveItems":
      return put<T>(`/api/stageplots/plots/${encodeURIComponent(p.id as string)}/items`, { version: p.version, items: p.items });

    // Publishing a venue behind a secret link. Each answers the venue as it now is, or rejects
    // with the sentence the card shows (409, 502, or 400 for a plot too large to publish).
    case "stageplots:publish":
      return post<T>(`/api/stageplots/venues/${encodeURIComponent(p.id as string)}/publish`);

    // The venue's public link (VenueLink): the one stage plots read that carries a secret.
    case "stageplots:link":
      return apiFetch<T>(`/api/stageplots/venues/${encodeURIComponent(p.id as string)}/link`);

    case "stageplots:regenerate":
      return post<T>(`/api/stageplots/venues/${encodeURIComponent(p.id as string)}/regenerate`);

    case "stageplots:setListed":
      return post<T>(`/api/stageplots/venues/${encodeURIComponent(p.id as string)}/listed`, { listed: p.listed });

    case "stageplots:unpublish":
      return post<T>(`/api/stageplots/venues/${encodeURIComponent(p.id as string)}/unpublish`);

    case "stageplots:publishNow":
      return post<T>(`/api/stageplots/venues/${encodeURIComponent(p.id as string)}/publish-now`);

    // Remove now: drop every old link queued against the page set up.
    case "stageplots:removePending":
      return post<T>("/api/stageplots/pending/remove");

    case "servicecue:rundown": {
      const id = p.serviceTypeId as string;
      const qs = p.planId ? `&planId=${encodeURIComponent(p.planId as string)}` : "";
      return apiFetch<T>(`/api/servicecue/rundown?serviceTypeId=${encodeURIComponent(id)}${qs}`);
    }

    case "stage:setServiceType":
      return post<T>("/api/service-type", p);

    case "stage:setPlan":
      return post<T>("/api/plan", p);

    case "stage:selectNextPlan":
      return post<T>("/api/plan/next");

    case "stage:setPlanMode":
      return post<T>("/api/plan/mode", p);

    case "stage:refresh":
      return post<T>("/api/refresh");

    case "pco:liveNext":
      return post<T>("/api/live/next");

    case "pco:livePrevious":
      return post<T>("/api/live/previous");

    case "pco:getLive":
      return apiFetch<T>("/api/pco/live");

    case "pco:getPlanItems":
      return apiFetch<T>("/api/pco/plan-items");

    // The month grid, already bucketed into days in the app time zone. The
    // browser is never given raw instants to bucket — see calendar-grid.ts.
    case "calendar:getGrid": {
      const viewId = typeof p.viewId === "string" ? p.viewId : null;
      // `month` is YYYY-MM and is omitted for the current month, which is the
      // only one the pushed channel carries.
      const month = typeof p.month === "string" ? p.month : null;
      const qs = new URLSearchParams();
      if (viewId) qs.set("viewId", viewId);
      if (month) qs.set("month", month);
      const q = qs.toString();
      return apiFetch<T>(`/api/pco/calendar${q ? `?${q}` : ""}`);
    }
    // The org's calendars and tags, for a calendar View's two pickers.
    case "calendar:sources":
      return apiFetch<T>("/api/pco/calendar-sources");

    // The pre-service checklist, read from the plan's notes in Planning Center.
    case "checklist:get":
      return apiFetch<T>("/api/pco/checklist");
    case "checklist:sources":
      return apiFetch<T>("/api/pco/checklist-sources");
    // Both writes answer with the whole list as it now stands, so the caller
    // renders what the server says rather than applying its own optimism.
    case "checklist:tick":
      return post<T>("/api/pco/checklist/tick", p);
    case "checklist:clear":
      return post<T>("/api/pco/checklist/clear");

    case "propresenter:getStatus":
      return apiFetch<T>("/api/propresenter/status");
    case "propresenter:getInstances":
      return apiFetch<T>("/api/propresenter/instances");

    case "spl:getMetrics":
      return apiFetch<T>("/api/spl/metrics");

    case "obs:getStatus":
      return apiFetch<T>("/api/obs/status");
    case "reaper:getStatus":
      return apiFetch<T>("/api/reaper/status");
    case "pvp:getStatus":
      return apiFetch<T>("/api/pvp/status");

    // Q-SYS panels. The values read is a panel's hydration (its pushes carry only
    // changes); a write is one control, checked again on the server.
    case "qsys:addPanelControls":
      return post<T>("/api/qsys/allowlist/add-panel", { panelId: p.panelId });
    case "qsys:allowControls":
      return post<T>("/api/qsys/allowlist/allow", {
        scope: p.scope,
        ...(typeof p.component === "string" ? { component: p.component } : {}),
        ...(typeof p.control === "string" ? { control: p.control } : {}),
        ...(typeof p.rev === "string" ? { rev: p.rev } : {}),
        ...(p.dryRun === true ? { dryRun: true } : {}),
      });
    case "qsys:allowlist":
      return apiFetch<T>("/api/qsys/allowlist");
    case "qsys:bindings":
      return apiFetch<T>("/api/qsys/bindings");
    case "qsys:removeAllowEntry":
      return post<T>("/api/qsys/allowlist/remove", { component: p.component, control: p.control });
    case "qsys:setAllowlist":
      return put<T>("/api/qsys/allowlist", { entries: p.entries, ...(typeof p.rev === "string" ? { rev: p.rev } : {}), ...(p.replaceInvalid === true ? { replaceInvalid: true } : {}) });
    case "qsys:catalog":
      return apiFetch<T>("/api/qsys/catalog");
    case "qsys:groups":
      return apiFetch<T>("/api/qsys/groups");
    case "qsys:setGroups":
      return put<T>("/api/qsys/groups", { groups: p.groups, ...(typeof p.rev === "string" ? { rev: p.rev } : {}) });
    case "qsys:exportPanels":
      return post<T>("/api/qsys/panels/export", { panelIds: p.panelIds });
    case "qsys:previewPanelImport":
      return post<T>("/api/qsys/panels/import-preview", p.file);
    case "qsys:exportAllowlist":
      return post<T>("/api/qsys/allowlist/export");
    // The file as read, whole; the revision it replaces rides beside it.
    case "qsys:importAllowlist":
      return post<T>("/api/qsys/allowlist/import", { ...(p.file as Record<string, unknown>), ...(typeof p.rev === "string" ? { rev: p.rev } : {}) });
    case "qsys:lease":
      return post<T>("/api/qsys/lease", p);
    case "qsys:panelRepairs":
      return apiFetch<T>("/api/qsys/panel-repairs");
    case "qsys:panelValues":
      return apiFetch<T>(`/api/qsys/values?panel=${encodeURIComponent(String(p.panel ?? ""))}`);
    // The staff PIN: whether one is set, setting it (or null to remove it), and a
    // volunteer panel's check. The server holds the hash and the lock.
    case "qsys:pin":
      return apiFetch<T>("/api/qsys/pin");
    case "qsys:setPin":
      return put<T>("/api/qsys/pin", { pin: p.pin ?? null });
    case "qsys:checkPin":
      return post<T>("/api/qsys/pin/check", { pin: p.pin });
    case "qsys:status":
      return apiFetch<T>("/api/qsys/status");
    case "qsys:write":
      return post<T>("/api/qsys/write", p);

    case "scores:getStatus":
      return apiFetch<T>("/api/scores/status");
    case "scores:getFavourites":
      return apiFetch<T>("/api/scores/favourites");
    case "scores:setFavourites":
      return post<T>("/api/scores/favourites", p);
    case "scores:listTeams":
      return apiFetch<T>(`/api/scores/teams?league=${encodeURIComponent(String(p.league))}`);

    case "resi:getStatus":
      return apiFetch<T>("/api/resi/status");
    case "youtube:getStatus":
      return apiFetch<T>("/api/youtube/status");

    case "spl:getHistoryCurrent":
      return apiFetch<T>("/api/spl/history/current");

    case "spl:listHistory":
      return apiFetch<T>("/api/spl/history");

    case "spl:getSummary":
      return apiFetch<T>("/api/spl/summary");

    case "people:getCount":
      return apiFetch<T>("/api/people/count");

    case "sensource:listLocations":
      return apiFetch<T>("/api/sensource/locations");

    case "sensource:listZones":
      return apiFetch<T>("/api/sensource/zones");

    case "spl:getHistory": {
      const key = p.serviceKey as string;
      return apiFetch<T>(`/api/spl/history/${encodeURIComponent(key)}`);
    }

    case "spl:deleteHistory": {
      const key = p.serviceKey as string;
      return del<T>(`/api/spl/history/${encodeURIComponent(key)}`);
    }

    case "attendance:getHistoryCurrent":
      return apiFetch<T>("/api/attendance/history/current");

    case "attendance:listSummaries":
      return apiFetch<T>("/api/attendance/history?summary=1");

    case "attendance:getHistory": {
      const key = p.serviceKey as string;
      return apiFetch<T>(`/api/attendance/history/${encodeURIComponent(key)}`);
    }

    case "attendance:deleteHistory": {
      const key = p.serviceKey as string;
      return del<T>(`/api/attendance/history/${encodeURIComponent(key)}`);
    }

    case "serviceTimeline:getCurrent":
      return apiFetch<T>("/api/service-timeline/current");

    case "serviceTimeline:list":
      return apiFetch<T>("/api/service-timeline");

    case "serviceTimeline:get": {
      const key = p.serviceKey as string;
      return apiFetch<T>(`/api/service-timeline/${encodeURIComponent(key)}`);
    }

    case "serviceTimeline:delete": {
      const key = p.serviceKey as string;
      return del<T>(`/api/service-timeline/${encodeURIComponent(key)}`);
    }

    case "serviceTimeline:resetPacing":
      return post<T>("/api/service-timeline/current/reset-pacing");

    case "history:live":
      return apiFetch<T>(`/api/history/live?serviceKey=${encodeURIComponent(String(p.serviceKey ?? ""))}`);

    case "history:getTrendsPrefs":
      return apiFetch<T>("/api/history/trends-prefs", { cache: "no-store" });
    case "history:setTrendsPrefs":
      return post<T>("/api/history/trends-prefs", { soundMetric: p.soundMetric });
    case "history:listMilestones":
      return apiFetch<T>("/api/history/milestones");
    case "history:saveMilestone":
      return post<T>("/api/history/milestones", p);
    case "history:deleteMilestone":
      return del<T>(`/api/history/milestones/${encodeURIComponent(String(p.id ?? ""))}`);

    case "baptism:get":
      return apiFetch<T>("/api/baptism");
    case "baptism:sessions":
      return apiFetch<T>("/api/baptism/sessions");
    case "baptism:lane":
      return apiFetch<T>(`/api/baptism/lane?serviceKey=${encodeURIComponent(String(p.serviceKey ?? ""))}`);
    case "baptism:start":
      return post<T>("/api/baptism/start");
    case "baptism:baptized":
      return post<T>("/api/baptism/baptized");
    case "baptism:startBaptisms":
      return post<T>("/api/baptism/start-baptisms");
    case "baptism:next":
      return post<T>("/api/baptism/next");
    case "baptism:advance":
      return post<T>("/api/baptism/advance");
    case "baptism:pause":
      return post<T>("/api/baptism/pause");
    case "baptism:resume":
      return post<T>("/api/baptism/resume");
    case "baptism:setMode":
      return post<T>("/api/baptism/mode", { mode: p.mode });
    case "baptism:undo":
      return post<T>("/api/baptism/undo");
    case "baptism:finish":
      return post<T>("/api/baptism/finish");
    case "baptism:reset":
      return post<T>("/api/baptism/reset");
    case "baptism:dismissSaveError":
      return post<T>("/api/baptism/dismiss-save-error");
    case "baptism:deleteSession": {
      const id = p.id as string;
      return del<T>(`/api/baptism/sessions/${encodeURIComponent(id)}`);
    }
    case "baptism:getTriggers":
      return apiFetch<T>(`/api/baptism/triggers?planId=${encodeURIComponent(String(p.planId ?? ""))}`);
    case "baptism:setTriggers":
      return post<T>("/api/baptism/triggers", {
        planId: p.planId,
        testimonyItemId: p.testimonyItemId,
        baptismItemId: p.baptismItemId,
      });
    case "baptism:rebuild":
      return post<T>("/api/baptism/rebuild", { serviceKey: p.serviceKey });

    case "spl:series":
      return apiFetch<T>(
        `/api/spl/history/${encodeURIComponent(String(p.serviceKey ?? ""))}/series`
          + `?metric=${encodeURIComponent(String(p.metric ?? ""))}`
          + `&bucketSec=${encodeURIComponent(String(p.bucketSec ?? 5))}`,
      );

    case "spl:getVisibleMetrics":
      return apiFetch<T>("/api/spl/visible-metrics");

    case "spl:setVisibleMetrics":
      return post<T>("/api/spl/visible-metrics", p);

    case "stage:setAllowedServiceTypes":
      return post<T>("/api/allowed-service-types", p);

    case "stage:setPlanSwitcherMode":
      return post<T>("/api/plan-switcher-mode", p);

    case "plans:upcoming":
      return apiFetch<T>(`/api/plans/upcoming?days=${encodeURIComponent(String(p.days ?? 60))}`);

    case "stage:setShowQr":
      return post<T>("/api/show-qr", p);

    case "stage:setOnboardingDismissed":
      return post<T>("/api/onboarding-dismissed", p);

    case "stage:setNdiEnabled":
      return post<T>("/api/ndi-enabled", p);

    case "stage:setPublicUrl":
      return post<T>("/api/public-url", p);

    case "captions:setChannelColor":
      return post<T>("/api/caption-colors", p);
    case "captions:setFollowProdcomColors":
      return post<T>("/api/caption-colors/follow-prodcom", p);

    // ── In-app self-update ───────────────────────────────────────────────
    case "update:status":
      return apiFetch<T>("/api/update/status");

    case "update:check":
      return post<T>("/api/update/check");

    // ── Host names (Settings, Advanced) ──────────────────────────────────
    case "security:hostNames":
      return apiFetch<T>("/api/security/host-names");

    case "security:setHostNames":
      return post<T>("/api/security/host-names", params);

    case "update:apply":
      return post<T>("/api/update/apply", p);

    case "update:lock":
      return apiFetch<T>("/api/update/lock");

    case "update:setAuto":
      return post<T>("/api/update/auto", p);

    case "settings:setReconnectSchedule":
      return post<T>("/api/reconnect-schedule", p);

    case "settings:setBaptismAutoStart":
      return post<T>("/api/baptism-auto-start", {
        enabled: p.enabled,
        testimonyKeyword: p.testimonyKeyword,
      });
    case "settings:setTaperWindow":
      return post<T>("/api/taper-window", p);
    case "settings:setChecklistSources":
      return post<T>("/api/checklist-sources", p);
    case "settings:setTimezone":
      return post<T>("/api/timezone", p);
    case "settings:setHourCycle":
      return post<T>("/api/hour-cycle", p);

    case "update:setTrack":
      return post<T>("/api/update/track", p);

    case "update:restart":
      return post<T>("/api/update/restart", p);

    // ── Config snapshot (backup / restore) ───────────────────────────────
    case "backup:getSchedule":
      return apiFetch<T>("/api/backup/schedule");

    case "backup:setSchedule":
      return post<T>("/api/backup/schedule", p);

    case "backup:runNow":
      return post<T>("/api/backup/run", {});

    case "config:listSnapshots":
      return apiFetch<T>("/api/config/snapshots");

    case "config:saveSnapshot":
      return post<T>("/api/config/snapshots", { name: p.name });

    case "config:recallSnapshot": {
      const id = p.id as string;
      return post<T>(`/api/config/snapshots/${encodeURIComponent(id)}/recall`, { replacesOriginal: p.replacesOriginal === true });
    }

    case "config:deleteSnapshot": {
      const id = p.id as string;
      return del<T>(`/api/config/snapshots/${encodeURIComponent(id)}`);
    }

    case "config:import":
      return post<T>("/api/config/import", { bundle: p.bundle, replacesOriginal: p.replacesOriginal === true });

    case "displays:refresh":
      return post<T>("/api/displays/refresh", p);

    // Which outputs have a browser attached right now. The "displays:presence"
    // SSE channel broadcasts only on CHANGE, so a subscriber that mounts into a
    // quiet building needs one read to know where it stands.
    case "displays:getPresence":
      return apiFetch<T>("/api/displays/presence");

    // ── Kiosk devices ─────────────────────────────────────────────────────
    case "stage:setKioskDiscovery":
      return post<T>("/api/kiosk-discovery", p);

    case "stage:newServerId":
      return post<T>("/api/server-id/new", {});

    case "devices:list":
      return apiFetch<T>("/api/devices");
    case "devices:scan":
      return post<T>("/api/devices/scan", p);
    case "devices:claim":
      return post<T>("/api/devices/claim", p);
    case "devices:release":
      return post<T>("/api/devices/release", p);
    case "devices:setEnabled":
      return post<T>("/api/devices/enabled", p);
    // Update now, or Try again, for one Mac helper or Windows kiosk.
    case "devices:requestUpdate":
      return post<T>("/api/machine-updates/request", p);
    case "stage:setAutoUpdateMachines":
      return post<T>("/api/machine-updates/auto", p);

    case "stage:setBranding":
      return post<T>("/api/branding", p);

    case "stage:getBrandingSource": {
      const target = p.target === "empty" || p.target === "avatar" || p.target === "icon" ? p.target : "app";
      return apiFetch<T>(`/api/branding/source?target=${target}`);
    }

    case "stage:getRemoteUrl": {
      const state = await apiFetch<{ remoteUrl: string | null }>("/api/state");
      return state.remoteUrl as unknown as T;
    }

    // ── Slot boards (the Mic slots page) ───────────────────────────────
    // A board is named by its own id here, never by a screen's.
    case "boards:list":
      return apiFetch<T>("/api/boards");

    case "boards:create":
      return post<T>("/api/boards", { name: p.name, from: p.from, target: p.target });

    case "boards:update":
      return patch<T>(`/api/boards/${encodeURIComponent(p.id as string)}`, {
        ...("name" in p ? { name: p.name } : {}),
        ...("columnWidthIn" in p ? { columnWidthIn: p.columnWidthIn } : {}),
      });

    case "boards:duplicate":
      return post<T>(`/api/boards/${encodeURIComponent(p.id as string)}/duplicate`, { name: p.name });

    case "boards:delete":
      return delWithBody<T>(`/api/boards/${encodeURIComponent(p.id as string)}`, { replacement: p.replacement ?? null });

    case "boards:targets":
      return apiFetch<T>(`/api/boards/${encodeURIComponent(p.id as string)}/targets${boardTargetQuery(p)}`);

    // Save all: every dirty board in one request, all or nothing.
    case "boards:saveAll":
      return post<T>("/api/boards/slots", { boards: p.boards });

    case "boards:clearOverride":
      return del<T>(`/api/boards/${encodeURIComponent(p.id as string)}/override/${encodeURIComponent(p.planId as string)}`);

    case "boards:promote":
      return post<T>(`/api/boards/${encodeURIComponent(p.id as string)}/promote`, { planId: p.planId });

    case "boards:copyFrom":
      return post<T>(`/api/boards/${encodeURIComponent(p.id as string)}/copy-from`, {
        fromBoardId: p.fromBoardId,
        fromServiceTypeId: p.fromServiceTypeId,
        fromPlanId: p.fromPlanId,
        target: p.target,
      });

    case "boards:check":
      return apiFetch<T>(`/api/boards/check${boardTargetQuery(p)}`);

    case "views:setBoard":
      return put<T>(`/api/views/${encodeURIComponent(p.id as string)}/board`, { boardId: p.boardId ?? null });

    // ── Presets ────────────────────────────────────────────────────────
    case "presets:list":
      return apiFetch<T>("/api/presets");

    case "presets:delete": {
      const id = p.id as string;
      return del<T>(`/api/presets/${encodeURIComponent(id)}`);
    }

    case "presets:import":
      return post<T>("/api/presets/import", p);

    case "presets:reorder":
      return post<T>("/api/presets/reorder", { ids: p.ids });

    case "presets:rename": {
      const id = p.id as string;
      return patch<T>(`/api/presets/${encodeURIComponent(id)}`, { name: p.name });
    }

    case "presets:overwrite": {
      const id = p.id as string;
      // Pass explicit `slots` (inline mic-slots) when present, else overwrite from a view.
      return patch<T>(`/api/presets/${encodeURIComponent(id)}`, p.slots ? { slots: p.slots, ...(p.boardId ? { boardId: p.boardId } : {}) } : { overwriteFromDisplayId: p.displayId });
    }

    // ── Video feeds ────────────────────────────────────────────────────
    case "video:state":
      return apiFetch<T>("/api/video/state");
    case "video:probe":
      return apiFetch<T>("/api/video/probe");
    case "video:addFeed":
      return post<T>("/api/video/feeds", p);
    case "video:updateFeed": {
      const id = p.id as string;
      return patch<T>(`/api/video/feeds/${encodeURIComponent(id)}`, p.patch);
    }
    case "video:removeFeed": {
      const id = p.id as string;
      return del<T>(`/api/video/feeds/${encodeURIComponent(id)}`);
    }
    case "video:feedUsage": {
      const id = p.id as string;
      return apiFetch<T>(`/api/video/feeds/${encodeURIComponent(id)}/usage`);
    }
    case "video:pushAddress": {
      const id = p.id as string;
      // `protocol`, when given, previews another protocol's address
      // with the feed's SAME stored password, without saving anything.
      const query = p.protocol ? `?protocol=${encodeURIComponent(p.protocol as string)}` : "";
      return apiFetch<T>(`/api/video/feeds/${encodeURIComponent(id)}/push${query}`);
    }
    case "video:newPushPassword": {
      const id = p.id as string;
      return post<T>(`/api/video/feeds/${encodeURIComponent(id)}/push/new-password`);
    }
    case "video:setPorts":
      return patch<T>("/api/video/ports", p);
    case "video:ffmpeg":
      return apiFetch<T>("/api/video/ffmpeg");
    case "video:setFfmpegPath":
      return patch<T>("/api/video/ffmpeg", p);
    // The video feeds file: `bundle` is the parsed file as the operator picked it.
    case "video:previewImport":
      return post<T>("/api/video/import/preview", p.bundle);
    case "video:importFeeds":
      return post<T>("/api/video/import", p);

    // ── Views (content) ──────────────────────────────────────────────────
    case "views:add":
      return post<T>("/api/views", p);

    case "views:rename": {
      const id = p.id as string;
      return patch<T>(`/api/views/${encodeURIComponent(id)}`, { name: p.name });
    }

    case "views:setKind": {
      const id = p.id as string;
      return patch<T>(`/api/views/${encodeURIComponent(id)}`, { kind: p.kind });
    }


    case "views:setLayout": {
      const id = p.id as string;
      // layoutRev omitted = save unconditionally (the explicit overwrite path).
      const body: Record<string, unknown> = { layout: p.layout };
      if (typeof p.layoutRev === "number") body.layoutRev = p.layoutRev;
      return patch<T>(`/api/views/${encodeURIComponent(id)}`, body);
    }

    case "views:setSlotsLayout": {
      const id = p.id as string;
      return patch<T>(`/api/views/${encodeURIComponent(id)}`, { slotsLayout: p.slotsLayout });
    }

    case "views:setServiceCueLayout": {
      const id = p.id as string;
      return patch<T>(`/api/views/${encodeURIComponent(id)}`, { serviceCueLayoutId: p.serviceCueLayoutId });
    }

    case "views:setShowInSidebar": {
      const id = p.id as string;
      return patch<T>(`/api/views/${encodeURIComponent(id)}`, { showInSidebar: p.showInSidebar });
    }

    case "views:setQsys": {
      const id = p.id as string;
      return patch<T>(`/api/views/${encodeURIComponent(id)}`, { qsys: p.qsys });
    }

    case "views:dismissQsysInactive": {
      const id = p.id as string;
      return post<T>(`/api/views/${encodeURIComponent(id)}/qsys-inactive/dismiss`, { entry: p.entry });
    }

    case "views:setHideChrome": {
      const id = p.id as string;
      return patch<T>(`/api/views/${encodeURIComponent(id)}`, { hideChrome: p.hideChrome });
    }

    // Both lists, always together: the server refuses one without the other,
    // because a request carrying half of them is a client that has lost state
    // rather than a partial update.
    case "views:setCalendarFilters": {
      const id = p.id as string;
      return patch<T>(`/api/views/${encodeURIComponent(id)}`, {
        calendarSources: p.calendarSources,
        calendarTags: p.calendarTags,
      });
    }

    // ── The Mic slots preview ──────────────────────────────────────────────
    case "views:resolveSlots":
      // Resolve slots against a plan's roster and this rig's device state WITHOUT
      // saving — powers the slots editor's preview. `target` names the board being
      // previewed; omitted, the server answers for the plan the screens follow.
      // Returns { slots, roster, reason? }.
      return post<T>("/api/views/resolve-slots", { slots: p.slots, target: p.target });

    case "views:duplicate": {
      const id = p.id as string;
      return post<T>(`/api/views/${encodeURIComponent(id)}/duplicate`, { name: p.name, copyBoards: p.copyBoards });
    }

    case "update:notices":
      return apiFetch<T>("/api/update/notices");
    case "update:dismissNotice":
      return post<T>("/api/update/notices/dismiss", p);
    // What's new: the running release's notes, read-only. Read on a button
    // press only, never on load; a failure is an answer ({ok: false}), not an error.
    case "update:releaseNotes":
      return apiFetch<T>("/api/update/release-notes");

    // The bundle IS the payload — a view export file, posted verbatim — unless
    // the caller also names a service type or a clash choice, which only a plan
    // file can carry. Then it is wrapped, and the server tells the two apart by
    // the `kind` a bundle always has.
    case "views:import":
      return post<T>(
        "/api/views/import",
        p.serviceTypeId || p.onClash || p.qsysKinds || p.qsysRemap
          ? { bundle: p.bundle, serviceTypeId: p.serviceTypeId, onClash: p.onClash, qsysKinds: p.qsysKinds, qsysRemap: p.qsysRemap }
          : p.bundle,
      );

    // `slots` too: the scope changes the counts, and a preview that ignored it
    // described a different file than the Download link points at.
    case "plans:exportPreview":
      return apiFetch<T>(
        `/api/plans/export/preview?serviceTypeId=${encodeURIComponent(String(p.serviceTypeId ?? ""))}`
        + `&slots=${encodeURIComponent(String(p.slots ?? "type"))}`,
      );

    case "views:reorder":
      return post<T>("/api/views/reorder", { ids: p.ids });

    case "views:remove": {
      const id = p.id as string;
      return del<T>(`/api/views/${encodeURIComponent(id)}${p.ifUnshown ? "?ifUnshown=1" : ""}`);
    }

    // ── Layout templates ──────────────────────────────────────────────────
    case "layoutTemplates:list":
      return apiFetch<T>("/api/layout-templates");

    case "layoutTemplates:save":
      return post<T>("/api/layout-templates", { name: p.name, layout: p.layout });

    case "layoutTemplates:update": {
      const id = p.id as string;
      const bodyPatch: Record<string, unknown> = {};
      if (p.name !== undefined) bodyPatch.name = p.name;
      if (p.layout !== undefined) bodyPatch.layout = p.layout;
      return patch<T>(`/api/layout-templates/${encodeURIComponent(id)}`, bodyPatch);
    }

    case "layoutTemplates:delete": {
      const id = p.id as string;
      return del<T>(`/api/layout-templates/${encodeURIComponent(id)}`);
    }

    // ── Layout groups (reusable object/container library) ──────────────────
    case "layoutGroups:list":
      return apiFetch<T>("/api/layout-groups");

    case "layoutGroups:save":
      return post<T>("/api/layout-groups", { name: p.name, object: p.object });

    case "layoutGroups:delete": {
      const id = p.id as string;
      return del<T>(`/api/layout-groups/${encodeURIComponent(id)}`);
    }

    // ── Outputs (physical screens + routing) ──────────────────────────────
    case "outputs:add":
      return post<T>("/api/outputs", p);

    case "outputs:rename": {
      const id = p.id as string;
      return patch<T>(`/api/outputs/${encodeURIComponent(id)}`, { name: p.name });
    }

    // "" clears the friendly URL. Rejections come back as a 400 with the reason
    // (reserved page, already taken, bad characters) — the caller surfaces it.
    // Icon tint for a display id or tool path; "" clears it.
    case "icons:setColor":
      return post<T>("/api/icon-color", { key: p.key, color: p.color });

    // Icon glyph for the same key; "" restores the item's built-in icon.
    case "icons:setIcon":
      return post<T>("/api/icon-glyph", { key: p.key, glyph: p.glyph });

    case "outputs:setSlug": {
      const id = p.id as string;
      return patch<T>(`/api/outputs/${encodeURIComponent(id)}`, { slug: p.slug });
    }

    case "outputs:setView": {
      const id = p.id as string;
      return patch<T>(`/api/outputs/${encodeURIComponent(id)}`, { viewId: p.viewId, expectSurface: p.expectSurface });
    }

    case "outputs:setLocked": {
      const id = p.id as string;
      return patch<T>(`/api/outputs/${encodeURIComponent(id)}`, { locked: p.locked });
    }

    case "outputs:setHideTopBar": {
      const id = p.id as string;
      return patch<T>(`/api/outputs/${encodeURIComponent(id)}`, { hideTopBar: p.hideTopBar });
    }

    case "outputs:setTextSize": {
      const id = p.id as string;
      return patch<T>(`/api/outputs/${encodeURIComponent(id)}`, { textSize: p.textSize });
    }

    case "outputs:setRotation": {
      const id = p.id as string;
      return patch<T>(`/api/outputs/${encodeURIComponent(id)}`, { rotation: p.rotation });
    }

    case "outputs:setVideoMode": {
      const id = p.id as string;
      return patch<T>(`/api/outputs/${encodeURIComponent(id)}`, { videoMode: p.videoMode });
    }

    case "outputs:setAllowHls": {
      const id = p.id as string;
      return patch<T>(`/api/outputs/${encodeURIComponent(id)}`, { allowHls: p.allowHls });
    }

    case "outputs:setGroups": {
      const id = p.id as string;
      return patch<T>(`/api/outputs/${encodeURIComponent(id)}`, { groups: p.groups });
    }

    case "history:editWindow":
      return post<T>("/api/history/window", p);

    case "history:recalcAttendance":
      return post<T>("/api/history/recalc", p);

    case "history:rebuild":
      return post<T>("/api/history/rebuild", p);

    case "history:setItemCounted":
      return post<T>("/api/history/item-counted", p);

    case "history:setItemTimes":
      return post<T>("/api/history/item-times", p);

    case "history:merge":
      return post<T>("/api/history/merge", p);

    case "layout:uploadImage":
      return post<T>("/api/layout-images", { dataUrl: p.dataUrl });

    case "outputs:remove": {
      const id = p.id as string;
      return del<T>(`/api/outputs/${encodeURIComponent(id)}`);
    }

    case "outputs:reorder":
      return post<T>("/api/outputs/reorder", { ids: p.ids });

    case "outputs:openWindow":
      // No native windows in standalone mode — no-op.
      return { ok: true } as unknown as T;

    // ── Integrations ───────────────────────────────────────────────────
    case "integrations:list":
      return apiFetch<T>("/api/integrations");

    case "integrations:setConfig": {
      const id = p.id as string;
      return post<T>(`/api/integrations/${encodeURIComponent(id)}/config`, { config: p.config });
    }

    case "integrations:setEnabled": {
      const id = p.id as string;
      return post<T>(`/api/integrations/${encodeURIComponent(id)}/enabled`, { enabled: p.enabled });
    }

    case "integrations:test": {
      const id = p.id as string;
      return post<T>(`/api/integrations/${encodeURIComponent(id)}/test`);
    }

    // ── YouTube device-flow connect ──────────────────────────────────────
    case "youtube:connectStart":
      return post<T>("/api/integrations/youtube/connect");

    case "youtube:connectStatus":
      return apiFetch<T>("/api/integrations/youtube/connect");

    case "youtube:connectCancel":
      return del<T>("/api/integrations/youtube/connect");

    case "youtube:connectDisconnect":
      return apiFetch<T>("/api/integrations/youtube/connect", {
        method: "DELETE",
        body: JSON.stringify({ disconnect: true }),
      });

    // ── Wireless ───────────────────────────────────────────────────────
    case "wireless:listProviders":
      return apiFetch<T>("/api/wireless/providers");

    case "wireless:listConnections":
      return apiFetch<T>("/api/wireless/connections");

    case "wireless:addConnection":
      return post<T>("/api/wireless/connections", p);

    case "wireless:updateConnection": {
      const id = p.id as string;
      return patch<T>(`/api/wireless/connections/${encodeURIComponent(id)}`, { patch: p.patch });
    }

    case "wireless:removeConnection": {
      const id = p.id as string;
      return del<T>(`/api/wireless/connections/${encodeURIComponent(id)}`);
    }

    case "wireless:testConnection": {
      const id = p.id as string;
      return post<T>(`/api/wireless/connections/${encodeURIComponent(id)}/test`);
    }

    case "wireless:trustCertificate": {
      const id = p.id as string;
      return post<T>(`/api/wireless/connections/${encodeURIComponent(id)}/trust-certificate`, { sha256: p.sha256 });
    }

    // The picker list (id + label, including channels that have never reported).
    case "wireless:listChannels":
      return apiFetch<T>("/api/integrations/wireless/channels");

    // Live telemetry per channel. Deliberately NOT the same call as the picker —
    // see use-wireless-channels.ts for what conflating them cost.
    case "wireless:channelStatuses":
      return apiFetch<T>("/api/integrations/wireless/statuses");

    case "wireless:chargerBays":
      return apiFetch<T>("/api/integrations/wireless/chargers");

    case "wireless:getMeterRate":
      return apiFetch<T>("/api/wireless/meter-rate");

    case "wireless:setMeterRate":
      return post<T>("/api/wireless/meter-rate", p);

    // ── OSC ──────────────────────────────────────────────────────────────
    case "osc:listTargets":
      return apiFetch<T>("/api/osc/targets");

    case "osc:addTarget":
      return post<T>("/api/osc/targets", p);

    case "osc:updateTarget": {
      const id = p.id as string;
      return patch<T>(`/api/osc/targets/${encodeURIComponent(id)}`, { patch: p.patch });
    }

    case "osc:removeTarget": {
      const id = p.id as string;
      return del<T>(`/api/osc/targets/${encodeURIComponent(id)}`);
    }

    case "osc:testTarget": {
      const id = p.id as string;
      return post<T>(`/api/osc/targets/${encodeURIComponent(id)}/test`);
    }

    case "automation:registry": return apiFetch("/api/automation/registry");
    case "automation:rules": return apiFetch("/api/automation/rules");
    case "automation:plan-items": return apiFetch("/api/automation/plan-items");
    case "automation:propresenter-instances": return apiFetch("/api/automation/propresenter-instances");
    case "automation:propresenter-macros": return apiFetch("/api/automation/propresenter-macros");
    case "automation:addRule": return post("/api/automation/rules", params);
    case "automation:updateRule": return patch(`/api/automation/rules/${encodeURIComponent((params as { id: string }).id)}`, (params as { patch: unknown }).patch);
    case "automation:writeOwnedPress": return post("/api/automation/owned-press", params);
    case "automation:removeRule": return del(`/api/automation/rules/${encodeURIComponent((params as { id: string }).id)}`);
    case "automation:runRule": {
      const { id, confirmed } = params as { id: string; confirmed?: boolean };
      return post(`/api/automation/rules/${encodeURIComponent(id)}/run`, { confirmed: confirmed === true });
    }
    case "automation:settings": return apiFetch("/api/automation/settings");
    case "automation:setSettings": return post("/api/automation/settings", params);
    case "automation:log": return apiFetch("/api/automation/log");
    case "automation:clearLog": return del("/api/automation/log");
    case "automation:importPairs": return post("/api/automation/rules/import-pairs", params);

    // Cues — a rule called by name, and the tokens that may call one.
    case "companion:buttons": return apiFetch("/api/companion/buttons");
    // One page as the picker draws it: its used extent and every key's colours and icon.
    case "companion:page": return apiFetch(`/api/companion/pages/${encodeURIComponent(String(p.page))}`);
    case "companion:refreshButtons": return post("/api/companion/buttons/refresh");
    case "companion:pairs": return apiFetch("/api/companion/pairs");
    case "cues:tokens": return apiFetch("/api/cues/tokens");
    // Read on demand and cached for five seconds server-side, so the rules list
    // polling this while it is open costs one round of Companion reads.
    case "cues:states": return apiFetch("/api/cues/states");
    // Which Buttons name each cue, read from the views on request.
    case "cues:usage": return apiFetch("/api/cues/usage");
    // The app's own cue buttons: every cue, hidden from Home Assistant or not.
    case "cues:manifest": return apiFetch("/api/cues/manifest?all=1");
    // Whatever the status, the body is the answer: 200 dispatched, 202 needs a
    // confirmation the panel cannot give, 409 refused with a reason. The button
    // reads all three; throwing on a 409 would turn "not allowed during a
    // service" into a generic failure toast. So not post(), which throws.
    case "cues:call":
      return asWrite(async () => {
        const res = await fetch(`/api/cues/${encodeURIComponent(String(p.name))}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        return { ...body, status: res.status } as T;
      });
    case "cues:mintToken": return post("/api/cues/tokens", params);
    case "cues:revokeToken": return del(`/api/cues/tokens/${encodeURIComponent(String(p.id))}`);
    // YAML, not JSON — the one text response in this file, so it cannot go
    // through apiFetch's res.json().
    case "cues:homeAssistantYaml": {
      const res = await fetch("/api/cues/home-assistant.yaml", {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`Could not build the Home Assistant config (HTTP ${res.status})`);
      return { yaml: await res.text() } as T;
    }
    case "rosstalk:targets": return apiFetch("/api/rosstalk/targets");
    case "rosstalk:addTarget": return post("/api/rosstalk/targets", params);
    case "rosstalk:updateTarget": return patch(`/api/rosstalk/targets/${encodeURIComponent((params as { id: string }).id)}`, (params as { patch: unknown }).patch);
    case "rosstalk:removeTarget": return del(`/api/rosstalk/targets/${encodeURIComponent((params as { id: string }).id)}`);
    case "rosstalk:test": return post(`/api/rosstalk/targets/${encodeURIComponent((params as { id: string }).id)}/test`);
    case "rosstalk:commands": return apiFetch("/api/rosstalk/commands");
    case "rosstalk:send": return post("/api/rosstalk/send", params);
    case "rosstalk:setSimulate": return post("/api/rosstalk/simulate", params);
    case "osc:send":
      return post<T>("/api/osc/send", p);

    case "barItems:set":
      return post<T>("/api/bar-items", p);

    case "sidebar:set":
      return post<T>("/api/sidebar", p);

    case "savedColors:set":
      return post<T>("/api/saved-colors", p);

    case "notes:set":
      return post<T>("/api/notes", p);

    case "home:getSnoozes":
      return apiFetch<T>("/api/home/snoozes", { cache: "no-store" });
    case "home:snooze":
      return post<T>("/api/home/snoozes", { key: p.key, severity: p.severity });
    case "home:unsnooze":
      return del<T>(`/api/home/snoozes/${encodeURIComponent(String(p.key))}`);
    case "messages:get":
      // no-store, as the poll transport does: this read is also a clock sample (see
      // useMessagesStatus), so it must come from the server now and not a cache.
      return apiFetch<T>("/api/messages", { cache: "no-store" });
    case "messages:send":
      return post<T>("/api/messages", { to: p.to, text: p.text, alert: p.alert, from: p.from });
    case "messages:clearAlert":
      return post<T>(`/api/messages/${encodeURIComponent(String(p.id))}/clear-alert`, { from: p.from });
    case "messages:reply":
      return post<T>(`/api/messages/${encodeURIComponent(String(p.id))}/replies`, {
        text: p.text,
        objectId: p.objectId,
        outputId: p.outputId,
      });
    case "messaging:get":
      return apiFetch<T>("/api/messaging");
    case "messaging:set":
      return put<T>("/api/messaging", p);

    // Changes the view AND every screen showing it, in one call the server undoes
    // if it fails part-way. `screens` is the ids the operator was shown; a 409
    // `screens-changed` answers when they are stale. PATCH /api/views/:id
    // { surface } is the other route, and refuses a view that screens are showing.
    case "views:setRole":
      return post<T>(`/api/views/${encodeURIComponent(String(p.id))}/surface`, { surface: p.surface, screens: p.screens });

    case "osc:getFeedback":
      return apiFetch<T>("/api/osc/feedback");

    case "osc:getFeedbackPort":
      return apiFetch<T>("/api/osc/feedback-port");

    case "osc:setFeedbackPort":
      return post<T>("/api/osc/feedback-port", p);

    // ── Window / app ───────────────────────────────────────────────────
    case "window:closeSettings":
      window.close();
      return undefined as unknown as T;

    case "app:getInfo":
      return { version: "standalone", name: "Stage Utility" } as unknown as T;

    default: {
      // If this line fails to compile, IpcChannel above lists a channel with
      // no `case` — add one, or the exhaustiveness check would otherwise be
      // silently defeated by an `any`-shaped default falling through.
      const exhaustive: never = channel;
      void exhaustive;
      throw new Error(`[api] Unknown IPC channel: "${channel}"`);
    }
  }
}

// ── SSE subscription ──────────────────────────────────────────────────────────

interface SseListener {
  channel: string;
  handler: (e: MessageEvent) => void;
}

let eventSource: EventSource | null = null;
const sseListeners: SseListener[] = [];

/**
 * Collect events by polling instead of holding an event stream open.
 *
 * Opt in per page with `?transport=poll` on any Stage Utility URL. It exists
 * for an embedded browser that cannot hold a long-lived response: the Ross
 * Ultritouch renders its Browser component in DashBoard's fallback browser
 * (its Chromium will not start on the panel's Linux), and that browser buffers
 * /api/events and releases the frames in batches up to a minute late — so the
 * panel showed a minute-old service.
 *
 * Off by default and deliberately not sticky: a held stream is cheaper and
 * immediate, and this costs one request per client every two seconds. What it
 * buys back is the only measurable round trip in the app: see the `now` handling
 * in `pollOnce`, which is what keeps the clock on a panel right.
 */
const POLL_TRANSPORT = (() => {
  try {
    // Not on the public page, whose host has no /api/events/poll.
    return !isPublicMode() && typeof location !== "undefined" && new URLSearchParams(location.search).get("transport") === "poll";
  } catch {
    return false; // no DOM (worker, test harness, SSR) — there is no URL to opt in on
  }
})();
if (POLL_TRANSPORT) console.log("[api] transport: poll every 2s (?transport=poll)");

/**
 * Channels the server pushes a snapshot of the moment a stream connects.
 *
 * That hydrate fires once, at connect — so a component that mounts later (any
 * settings tab, for instance) misses it and then only hears about *changes*. In a
 * steady state there are none, which is how the Screens page could sit on
 * "Offline" while the server knew the screen was connected.
 *
 * The last payload for each of these is kept and replayed to a late subscriber.
 * Every one is a state snapshot, so replaying it is what the subscriber would have
 * received had it been listening. Command channels (display:refresh) are
 * deliberately absent — replaying one of those would re-fire the command.
 *
 * `hydrated-channels.test.ts` reads remote-server.ts and fails if the two lists
 * drift, so a new hydrated channel cannot silently reintroduce the bug.
 */
// The canonical list moved to sse-channels.ts so the shared SSE worker can share
// it — that module imports nothing, which is what makes it safe in a worker.
// Re-exported here because this is the import path everything already uses,
// including hydrated-channels.test.ts, which pins the list against the server.
export { HYDRATED_CHANNELS };

const hydratedSet = HYDRATED_SET;
/** Last payload seen per hydrated channel, for replay to late subscribers. */
const lastPayload = new Map<string, unknown>();

/** Keep the replay cache current with one frame: a hydrated channel's frame is
 *  cached, and a removal naming the cached frame's key drops it (see
 *  REMOVAL_CHANNELS). A frame a removal can clear, newly cached, reports the
 *  channels again so the removal channel is asked for: a snapshot, or a frame
 *  that lands after its last reader left, changes no subscription that would. */
function cacheFrame(channel: string, payload: unknown): void {
  if (hydratedSet.has(channel)) {
    const fresh = !lastPayload.has(channel);
    lastPayload.set(channel, payload);
    if (fresh && hasRemovalChannel(channel)) {
      if (sseWorker) workerReport();
      else reportChannels();
    }
  }
  const stale = staleByRemoval(channel, payload, (h) => lastPayload.get(h));
  if (stale) lastPayload.delete(stale);
}

/** Forget every cached frame no reader in this tab holds, as the last
 *  reader's leaving does, when this tab is on the shared worker and such a
 *  frame cannot be kept current: the worker's stream came back (it forwards
 *  the new hello burst only for the channels this tab asked for), or the tab
 *  went back onto the worker from the direct stream, which cached every
 *  hydrated channel. The next reader is a 0 to 1 change the worker replays
 *  from its own cache. */
function dropUnreadFrames(): void {
  let dropped = false;
  for (const channel of lastPayload.keys()) {
    if (workerHandlers.has(channel)) continue;
    lastPayload.delete(channel);
    dropped = true;
  }
  if (dropped) workerReport(); // its removal channel is no longer needed
}

/**
 * Deliver one frame to every direct-path subscriber on a channel.
 *
 * Both non-worker transports end here: the EventSource listener parses its
 * `e.data` and calls this, and the poller calls it with the already-parsed
 * `data` off a poll response. That is what makes the hydrate cache and the
 * replay-on-subscribe behave identically on a panel that polls and a display
 * that streams — the alternative, a second copy of the caching rule inside the
 * poller, is the shape this repo keeps paying for.
 */
function dispatch(channel: string, payload: unknown, replayed: boolean): void {
  fanOut(channel, payload, replayed, directHandlers.get(channel));
}

type SseCallback = (payload: unknown, replayed: boolean) => void;

/**
 * Hand one parsed frame to a set of callbacks. The ONE place a frame is
 * delivered, on any of the three transports.
 *
 * This shape existed three times — here, in the shared worker's port onmessage,
 * and in the wrapper abandonWorker builds — and the three had already drifted:
 * only this one copied the callback set before iterating it, and only this one
 * wrote the hydrate cache. Neither difference had produced a reported bug (the
 * worker keeps its own replay cache, and on the direct stream ensureEventSource
 * attaches a cache listener to every hydrated channel), but three copies of a
 * delivery rule is three places the next change has to be made, and this repo's
 * most expensive recurring mistake is making it in two of them.
 *
 * The copy is not about unsubscribing: deleting the CURRENT entry of a Set
 * mid-iteration is safe, and deleting a later one is the caller saying it does
 * not want the frame. It is about SUBSCRIBING during dispatch — a Set iterator
 * visits an entry added while it is running, so a subscriber that arrived
 * half-way through would be handed a frame from before it existed, and then the
 * replayed snapshot on top of it. A handler's throw is contained so one broken
 * subscriber cannot cost the others their frame.
 */
function fanOut(
  channel: string,
  payload: unknown,
  replayed: boolean,
  callbacks: Iterable<SseCallback> | undefined,
  /** For a replay, when its cache took it. Unknown is treated as now. */
  cachedAt?: number,
): void {
  if (!replayed) livePushes.set(channel, (livePushes.get(channel) ?? 0) + 1);
  noteContent(channel, replayed && cachedAt !== undefined ? cachedAt : Date.now());
  cacheFrame(channel, payload);
  if (!callbacks) return;
  for (const cb of [...callbacks]) {
    try {
      cb(payload, replayed);
    } catch (err) {
      console.error(`[api] SSE handler error for "${channel}":`, err);
    }
  }
}

/** Direct-path callbacks by channel — one EventSource listener per CHANNEL
 *  rather than per subscriber, so dispatch can fan out without delivering a
 *  frame once per listener. */
const directHandlers = new Map<string, Set<(payload: unknown, replayed: boolean) => void>>();

/** What the public page's WebSocket needs from this module: the one dispatch
 *  every transport ends in, and the one clock every surface renders from. */
const PUBLIC_LIVE: PublicLiveDeps = {
  deliver: (channel, data) => dispatch(channel, data, false),
  observeClock: (edgeMs, rttMs) => {
    serverClock.observe(edgeMs, rttMs);
  },
};

/**
 * That one wire listener, by channel, so the LAST subscriber to leave can find
 * it.
 *
 * Held here rather than in the closure of the subscriber that created it. That
 * closure only belongs to whichever subscriber arrived FIRST, so the listener
 * came off the stream only when the first to arrive was also the last to leave
 * — and unmounting two components in the order they mounted, which is the
 * ordinary React case, left it attached with its callback set already gone. The
 * next subscriber to the channel then counted as the first again and added a
 * SECOND listener, so every frame was dispatched twice and every list rendered
 * twice, for the life of the page.
 */
const channelListeners = new Map<string, SseListener>();

/**
 * Test seam — forget the replay cache, so a case can model a COLD page.
 *
 * The cache is module-level and a test file shares one module registry across
 * every case in it, so a frame emitted by one case is replayed into the next
 * one's first subscriber. That is right in a browser and wrong in a suite: a
 * case whose premise is "the server was down at page load" would be handed a
 * state frame from the case above it, and pass or fail on test ORDER.
 *
 * Reads still in flight go with it, for the same reason: a case that holds a
 * read open must not hand it to the next case's first read of that path.
 */
export function __resetReplayCacheForTests(): void {
  lastPayload.clear();
  readsInFlight.clear();
  contentAt.clear();
}

/** "?serviceTypeId=…&planId=…" for the boards reads that take a target, or "". */
function boardTargetQuery(p: Record<string, unknown>): string {
  const q = new URLSearchParams();
  if (p.serviceTypeId) q.set("serviceTypeId", String(p.serviceTypeId));
  if (p.planId) q.set("planId", String(p.planId));
  return q.size > 0 ? `?${q}` : "";
}

// Stable per-context client id, sent on the SSE URL so the server can scope this
// stream's channel filter to us. uid() carries the plain-HTTP fallback.
const CLIENT_ID = uid("c");

// Tell the server exactly which channels this client renders so it can skip the
// rest (e.g. a mic display never gets the 4 Hz spl:metrics firehose). Debounced to
// batch the burst of subscribes when a view mounts. A failed report just means the
// server keeps sending everything — filtering is an optimization, never required.
let reportTimer: ReturnType<typeof setTimeout> | null = null;
// Derived from the CALLBACK registry, not the wire listeners: the polling
// transport registers no EventSource listener at all, so reading sseListeners
// alone reported an empty set and the server filtered every channel out for that
// client. sseListeners is still unioned in because the shared-worker fallback
// wrappers live only there.
//
// One report in flight at a time, each built when it is SENT: the debounce below
// does not help when a POST outlasts it (a slow Pi), and a stale report landing
// last would drop channels added after it. See subscribe-reporter.ts.
const subscribeReporter = createSubscribeReporter(
  () => withRemovalChannels([...directHandlers.keys(), ...sseListeners.map((l) => l.channel)], lastPayload.keys()),
  (channels) => {
    // Every waiter registered before this report started is answered by it.
    const answering = [...subscribedWaiters];
    subscribedWaiters.clear();
    return post("/api/events/subscribe", { cid: CLIENT_ID, channels }).then(
      (r) => {
        for (const w of answering) w();
        return r;
      },
      (err: unknown) => {
        // Not acknowledged: the next report answers them, or their own deadline does.
        for (const w of answering) subscribedWaiters.add(w);
        throw err;
      },
    );
  },
  (err) => console.warn("[sse] subscribe report failed", err),
);

// ── Has the server been told? ───────────────────────────────────────────────
// A channel this page subscribes to reaches the server in a report (above, or the
// shared worker's), and until that report lands a client whose stream already
// carries a filter is not sent that channel. A read meant to pair with a push
// stream (read, then follow the pushes) must start AFTER the report, or a change
// in between is in neither. That is what this answers.
const subscribedWaiters = new Set<() => void>();
/** The shared worker's stream client id, once it has said. */
let workerCid: string | null = null;

/**
 * The client id of the event stream this page is on: its own, or the shared
 * worker's. The server knows a stream by it, and ends what a page held only
 * while connected (a Q-SYS momentary) when that stream closes.
 */
export function streamClientId(): string | null {
  if (isPublicMode()) return null;
  return sharedSse && sseWorker ? workerCid : CLIENT_ID;
}
const workerAckWaiters = new Map<number, () => void>();
let nextAckToken = 1;
/** Give up waiting for an acknowledgement after this, and let the caller go on. */
const SUBSCRIBED_DEADLINE_MS = 5_000;
let subscribedDeadlineMs = SUBSCRIBED_DEADLINE_MS;
/** Test seam: a shorter deadline, so a case can prove the wait cannot hang. */
export function __setSubscribedDeadlineForTests(ms: number | null): void {
  subscribedDeadlineMs = ms ?? SUBSCRIBED_DEADLINE_MS;
}

/**
 * Resolves true once the server has acknowledged a channel report sent after
 * this call, so it includes every channel subscribed to by now. Sends that report
 * at once rather than after the usual 200 ms batching. Resolves false after
 * SUBSCRIBED_DEADLINE_MS without one (a server that cannot take the report cannot
 * serve a read either, and a caller must not wait for ever); the caller says so
 * on its own tagged line. True at once on the public page, which reports nothing.
 */
export function whenSubscribed(): Promise<boolean> {
  if (isPublicMode()) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let done = false;
    /** This wait's token with the shared worker, when it asked the worker. */
    let token: number | null = null;
    const finish = (acked: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      subscribedWaiters.delete(ack);
      if (token !== null) workerAckWaiters.delete(token);
      resolve(acked);
    };
    const ack = () => finish(true);
    const deadline = setTimeout(() => finish(false), subscribedDeadlineMs);
    if (sharedSse && sseWorker) {
      token = nextAckToken++;
      workerAckWaiters.set(token, ack);
      sseWorker.port.postMessage({ type: "subscribe", channels: [...workerHandlers.keys()], ack: token });
      return;
    }
    subscribedWaiters.add(ack);
    subscribeReporter.report();
  });
}
function reportChannels(): void {
  // The public page writes nothing to the Worker.
  if (isPublicMode()) return;
  if (reportTimer) return;
  reportTimer = setTimeout(() => {
    reportTimer = null;
    subscribeReporter.report();
  }, 200);
}

// ── Shared-worker SSE relay ─────────────────────────────────────────────────
// ON by default. One EventSource shared across all of this machine's tabs, and
// across every iframe in them. Browsers cap concurrent connections at ~6 per
// origin over HTTP/1.1 and each stream is held permanently, so without the relay
// the sixth tab could not load AT ALL: nothing was left for its /api/state, which
// then died at REQUEST_TIMEOUT_MS. The Screens page renders a live preview iframe
// per display, so a machine reaches the cap on one page — with eight displays the
// seventh onward never loaded. Measured: three tabs hold three connections direct
// and one through the worker.
//
// It was opt-in until the tab-to-WORKER gap was closed. Worker-to-SERVER breaks
// were already covered by reconnect with backoff, hydrate replay and a wake nudge,
// but `ensureWorker` built the worker once and nothing watched the port
// afterwards: when the shared stream broke, every already-open tab was orphaned
// silently — observed on an 8-tab machine through a server restart as three tabs
// sitting on a title three state-changes stale, while a reloaded tab picked up the
// next change immediately. That was worse than the per-tab path it replaces, where
// a dead stream costs one tab and self-heals. The port heartbeat below (tab pings,
// worker pongs, `abandonWorker` falls back to a direct EventSource when the pong
// stops) is what closed it and what makes defaulting this on safe.
//
//   Opt out: localStorage.setItem("stage:sharedSse", "0")  (then reload)
const SHARED_SSE_KEY = "stage:sharedSse";

// ── Is the event stream delivering? ─────────────────────────────────────────
// Whichever transport this page is on (the shared worker's stream, its own
// EventSource, or the poll transport), whether events are reaching it right now.
// A Screens-card preview reports it to the card (stage-view.tsx), so a picture
// whose stream has gone quiet is drawn as *Not live* instead of passing for live.

/** `up`: events are arriving. `downSince`: when they stopped, null if never up. */
export interface StreamStatus {
  up: boolean;
  downSince: number | null;
}
let streamStatus: StreamStatus = { up: false, downSince: null };
/** Times the stream has gone down, for {@link applyReplyUnlessPushed}. */
let streamDrops = 0;
const streamStatusListeners = new Set<() => void>();

function noteStream(up: boolean): void {
  if (streamStatus.up === up) return;
  if (!up) streamDrops++;
  streamStatus = up ? { up: true, downSince: null } : { up: false, downSince: Date.now() };
  for (const cb of streamStatusListeners) cb();
}

// This page's own EventSource is delivering while something has arrived within
// SSE_SILENCE_MS (the poll transport says so with every answer instead). The server's
// heartbeat is an event (main/types/sse.ts), so a stream that is open but has gone
// quiet, a frozen server or a connection that died without closing, reads as down
// rather than live for good. Re-armed by each arrival: there is no timer while
// nothing is connected. On the shared worker's stream the worker keeps this clock
// and says so (sse-shared-worker.ts).
//
// Reaching the deadline also reopens the stream, once: a connection that died
// without a reset (the server lost power, a switch dropped it) never errors, so
// nothing else would ever replace it. The new stream arms the deadline again only
// when it opens or hears something, so a server that stays unreachable costs one
// reopen, not one every 50 s; the browser's own retry takes it from there.
let silenceTimer: ReturnType<typeof setTimeout> | null = null;

function heardFromStream(): void {
  noteStream(true);
  stopSilenceClock();
  silenceTimer = setTimeout(() => {
    silenceTimer = null;
    noteStream(false);
    reopenStalledStream();
  }, SSE_SILENCE_MS);
}

function stopSilenceClock(): void {
  if (silenceTimer) clearTimeout(silenceTimer);
  silenceTimer = null;
}

function lostStream(): void {
  stopSilenceClock();
  noteStream(false);
}

/** Replace this page's own stream after it went silent. See the deadline above. */
function reopenStalledStream(): void {
  if (!eventSource) return;
  eventSource.close();
  eventSource = null;
  // Logs its own "(re)connecting" line, as every reconnect does.
  ensureEventSource();
}

/** The stream's state now. The same object until it changes, for useSyncExternalStore. */
export function getStreamStatus(): StreamStatus {
  return streamStatus;
}

/** Call `cb` whenever `getStreamStatus()` changes. */
export function onStreamStatusChange(cb: () => void): () => void {
  streamStatusListeners.add(cb);
  return () => {
    streamStatusListeners.delete(cb);
  };
}
/** Why this page is not on the shared stream, or null while it is. */
let sharedSseOffReason: string | null = (() => {
  // The worker exists to SHARE one EventSource across tabs. On the polling
  // transport there is no stream to share, so it would open one nobody reads, and
  // the public page's transport is public-live.ts.
  if (POLL_TRANSPORT) return "poll transport";
  if (isPublicMode()) return "public page";
  if (typeof SharedWorker === "undefined") return "no SharedWorker in this browser";
  return readStored(SHARED_SSE_KEY, (raw) => raw !== "0", false) ? null : "turned off on this browser";
})();
let sharedSse = sharedSseOffReason === null;
const sharedSseListeners = new Set<() => void>();

/** Move this page on or off the shared stream, and tell whoever is watching. */
function setSharedSse(on: boolean, offReason: string | null = null): void {
  const reason = on ? null : (offReason ?? sharedSseOffReason ?? "unknown");
  if (sharedSse === on && sharedSseOffReason === reason) return;
  sharedSse = on;
  sharedSseOffReason = reason;
  for (const cb of sharedSseListeners) cb();
}

/**
 * Whether this page's events arrive through the shared worker right now.
 *
 * The kept Screens page (kept-screens.tsx) reads it: a hidden preview costs no
 * connection while every page shares one stream, and one EventSource each when
 * they do not, which is the starvation lazy-preview.tsx exists to prevent.
 */
export function sharedStreamInUse(): boolean {
  return sharedSse;
}

/** Why the shared stream is not in use, or null while it is. */
export function sharedStreamOffReason(): string | null {
  return sharedSseOffReason;
}

/** Call `cb` whenever `sharedStreamInUse()` changes: an abandoned worker, or one recovered. */
export function onSharedStreamChange(cb: () => void): () => void {
  sharedSseListeners.add(cb);
  return () => {
    sharedSseListeners.delete(cb);
  };
}

/** Wrappers added to the direct stream while the worker is unavailable, so a
 *  recovery can remove exactly these and leave real direct listeners alone. */
const fallbackWrappers: SseListener[] = [];

/** Test seam for the worker fallback/recovery bookkeeping. */
export const __sseFallback = {
  wrapperCount: () => fallbackWrappers.length,
  listenerCount: () => sseListeners.length,
  handlerChannels: () => [...workerHandlers.keys()],
  abandon: (why: string) => abandonWorker(why),
  /** Re-enter the "worker is live" state, as a retry does just before it calls
   *  ensureWorker(). Without this a test cannot reach the failed-retry path,
   *  because abandonWorker early-returns once already abandoned. */
  simulateRetryStart: () => { setSharedSse(true); },
  /** Put this page on or off the shared stream, as a worker starting, failing or
   *  being abandoned does, and tell whoever is watching. */
  setShared: (on: boolean, offReason?: string) => setSharedSse(on, offReason ?? null),
  /** Say the stream opened or dropped, as each transport does. */
  noteStream: (up: boolean) => noteStream(up),
  /** Put a callback in the worker registry, as a tab running ON the worker
   *  would have. jsdom has no SharedWorker, so without this the registry is
   *  empty, no wrappers are ever built, and every assertion about them passes
   *  vacuously. */
  seedWorkerHandler: (channel: string) => {
    const set = workerHandlers.get(channel) ?? new Set();
    set.add(() => {});
    workerHandlers.set(channel, set);
  },
  reset: () => {
    fallbackWrappers.length = 0;
    sseListeners.length = 0;
    workerHandlers.clear();
    // The direct-path registries too: a case that left subscribers in one would
    // have the next case's frames delivered into its own handlers.
    directHandlers.clear();
    channelListeners.clear();
  },
};

/** How often a tab checks the worker is still delivering. */
const WORKER_PING_MS = 15_000;
/** How long a missed pong is tolerated before abandoning the worker. */
const WORKER_PONG_TIMEOUT_MS = 5_000;
let workerPingTimer: ReturnType<typeof setInterval> | null = null;
let workerPongTimer: ReturnType<typeof setTimeout> | null = null;
const workerHandlers = new Map<string, Set<(payload: unknown, replayed: boolean) => void>>();
let sseWorker: SharedWorker | null = null;

function ensureWorker(): boolean {
  if (sseWorker) return true;
  try {
    sseWorker = new SharedWorker(new URL("./sse-shared-worker.ts", import.meta.url), { type: "module" });
    sseWorker.port.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: string; streamOpen?: boolean; delivering?: boolean; channel?: string; data?: unknown };
      if (msg.type === "stream") {
        // Whether the worker's stream is delivering: what every tab on it sees.
        if (msg.delivering === true && !streamStatus.up) dropUnreadFrames();
        noteStream(msg.delivering === true);
        return;
      }
      if (msg.type === "cid") {
        const cid = (msg as { cid?: unknown }).cid;
        workerCid = typeof cid === "string" ? cid : null;
        return;
      }
      if (msg.type === "subscribed") {
        // The worker's report carrying this tab's channels was acknowledged.
        const token = (msg as { ack?: unknown }).ack;
        const waiter = typeof token === "number" ? workerAckWaiters.get(token) : undefined;
        if (waiter) waiter();
        return;
      }
      if (msg.type === "pong") {
        // Answered: the worker is alive. Whether its STREAM is alive is a
        // separate question, and a worker with a dead stream is the failure
        // that kept this off by default - so that counts as no answer.
        if (workerPongTimer) { clearTimeout(workerPongTimer); workerPongTimer = null; }
        if (msg.streamOpen === false) abandonWorker("its event stream is closed");
        return;
      }
      // `replay` is the worker's word for "this is the cached snapshot, not
      // something the server just sent" — the same distinction the direct path
      // draws, so a subscriber cannot tell which transport it is on.
      const { channel, data, replay, at } = msg as { channel: string; data: unknown; replay?: boolean; at?: number };
      fanOut(channel, data, replay === true, workerHandlers.get(channel), typeof at === "number" ? at : undefined);
    };
    sseWorker.port.start();
    startWorkerHeartbeat();
    addEventListener("pagehide", () => {
      try { sseWorker?.port.postMessage({ type: "bye" }); } catch { /* ignore */ }
    });
    return true;
  } catch (err) {
    console.warn("[api] SharedWorker SSE unavailable — falling back to direct EventSource", err);
    sseWorker = null;
    setSharedSse(false, "the shared worker could not start"); // permanent fallback for this session
    return false;
  }
}

/**
 * Stop trusting the worker and reconnect this tab directly.
 *
 * The whole reason the shared worker was off by default: a worker can be
 * orphaned, or keep running with a dead stream, and a tab had no way to notice.
 * Three tabs sat three state-changes stale with nothing reporting it. This is
 * the escape hatch - noisy in the console on purpose, because a machine falling
 * back to per-tab streams is worth knowing about.
 */
function abandonWorker(why: string): void {
  if (!sharedSse && !sseWorker) return;
  console.warn(`[api] shared SSE worker abandoned (${why}) — falling back to a direct stream`);
  stopWorkerHeartbeat();
  scheduleWorkerRetry();
  try { sseWorker?.port.postMessage({ type: "bye" }); } catch { /* it may already be gone */ }
  sseWorker = null;
  setSharedSse(false, `worker abandoned: ${why}`); // until a retry succeeds — see scheduleWorkerRetry
  // Re-establish everything the worker was carrying, directly.
  //
  // Only build the fallback wrappers once. A failed RETRY re-enters here while
  // the previous fallback is still wired up, and rebuilding then would leave two
  // wrappers per channel - every event handled twice, every list rendered twice.
  if (fallbackWrappers.length > 0) {
    ensureEventSource();
    reportChannels();
    return;
  }
  // workerHandlers is KEPT, not drained: it is the canonical registry of
  // parsed-payload callbacks, and a later recovery needs it intact. The two
  // transports disagree about shape — sseListeners holds MessageEvent handlers
  // while the worker delivers already-parsed data — so each callback gets a
  // wrapper, and the wrappers are remembered so recovery can unhook exactly
  // them rather than guessing.
  for (const [channel, callbacks] of workerHandlers) {
    for (const cb of callbacks) {
      const handler = (e: MessageEvent) => {
        try {
          // A frame off the wire, never a replay — this is the direct
          // EventSource path standing in for the abandoned worker. Through
          // fanOut so this frame seeds the hydrate cache like any other: a tab
          // that has fallen back is ON the direct path, where a late subscriber
          // is served from that cache.
          fanOut(channel, JSON.parse(e.data), false, [cb]);
        } catch (err) {
          // fanOut contains a handler's throw, so this is a malformed frame.
          console.error(`[api] SSE parse error for "${channel}":`, err);
        }
      };
      // ONE object in both lists: recovery finds its wrappers in sseListeners by
      // identity, and two copies left every one behind there, so the list never
      // emptied and this tab's own stream was never closed.
      const wrapper = { channel, handler };
      fallbackWrappers.push(wrapper);
      sseListeners.push(wrapper);
    }
  }
  ensureEventSource();
  for (const w of fallbackWrappers) eventSource?.addEventListener(w.channel, w.handler);
  reportChannels();
}

/**
 * Try the worker again later, and keep trying.
 *
 * Without this, "fall back to a direct stream" is a ONE-WAY door: a transient
 * hiccup — a worker restart, a laptop waking — would push a tab onto its own
 * connection permanently, and tab by tab a machine would drift back to one
 * stream per tab. That is precisely the exhaustion the shared worker exists to
 * prevent, arrived at slowly instead of immediately, which is worse because
 * nothing looks wrong until the sixth preview stops loading.
 *
 * Backs off so a genuinely broken worker is not retried every few seconds
 * forever, and caps rather than giving up: the machine may be fine again in an
 * hour and nobody is going to reload eight wall displays to find out.
 */
const WORKER_RETRY_MIN_MS = 30_000;
const WORKER_RETRY_MAX_MS = 10 * 60_000;
let workerRetryDelayMs = WORKER_RETRY_MIN_MS;
let workerRetryTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleWorkerRetry(): void {
  if (workerRetryTimer) return;
  workerRetryTimer = setTimeout(() => {
    workerRetryTimer = null;
    workerRetryDelayMs = Math.min(workerRetryDelayMs * 2, WORKER_RETRY_MAX_MS);
    if (typeof SharedWorker === "undefined") return; // nothing to go back to
    // Storage unavailable reads as not opted out: keep trying.
    if (!readStored(SHARED_SSE_KEY, (raw) => raw !== "0", true)) return;
    setSharedSse(true);
    if (!ensureWorker()) return; // ensureWorker already fell back and rescheduled
    console.log("[api] shared SSE worker recovered — moving this tab back onto it");
    // Unhook only the wrappers this fallback added. Anything else on the direct
    // stream was registered elsewhere and is not ours to remove.
    for (const w of fallbackWrappers) {
      eventSource?.removeEventListener(w.channel, w.handler);
      const i = sseListeners.indexOf(w);
      if (i >= 0) sseListeners.splice(i, 1);
    }
    fallbackWrappers.length = 0;
    // The direct stream cached every hydrated channel; the worker forwards only
    // what this tab asks for, so the rest would go stale here unread.
    dropUnreadFrames();
    // workerHandlers still holds every callback, so the worker picks up exactly
    // what it was carrying before.
    workerReport();
    // Close this tab's own stream, so the connection is actually returned rather
    // than left open and idle — which would defeat the point of going back. Its
    // silence clock goes with it: left running, it would mark the worker's healthy
    // stream down 50 s later, and the worker says only what changes. Whether the
    // stream is delivering is the worker's word from here on, sent as the new port
    // connects.
    if (eventSource && sseListeners.length === 0) {
      stopSilenceClock();
      eventSource.close();
      eventSource = null;
    }
    workerRetryDelayMs = WORKER_RETRY_MIN_MS;
  }, workerRetryDelayMs);
}

function startWorkerHeartbeat(): void {
  stopWorkerHeartbeat();
  workerPingTimer = setInterval(() => {
    if (!sseWorker) return;
    // A missed pong means the worker is gone or wedged. Only one timer is armed
    // at a time, so a slow answer does not stack up abandonments.
    if (workerPongTimer) return;
    workerPongTimer = setTimeout(() => {
      workerPongTimer = null;
      abandonWorker("no pong");
    }, WORKER_PONG_TIMEOUT_MS);
    try {
      sseWorker.port.postMessage({ type: "ping" });
    } catch {
      abandonWorker("port is dead");
    }
  }, WORKER_PING_MS);
}

function stopWorkerHeartbeat(): void {
  if (workerPingTimer) { clearInterval(workerPingTimer); workerPingTimer = null; }
  if (workerPongTimer) { clearTimeout(workerPongTimer); workerPongTimer = null; }
}

function workerReport(): void {
  // With each held channel's removal channel: the worker forwards only what a
  // port asked for, and this tab's cache must hear a removal (REMOVAL_CHANNELS).
  sseWorker?.port.postMessage({ type: "subscribe", channels: withRemovalChannels(workerHandlers.keys(), lastPayload.keys()) });
}

function ensureEventSource(): EventSource {
  if (eventSource && eventSource.readyState !== EventSource.CLOSED) {
    return eventSource;
  }

  console.log("[api] (re)connecting SSE at /api/events");
  eventSource = new EventSource(`/api/events?cid=${encodeURIComponent(CLIENT_ID)}`);

  // Capture every hydrated channel's snapshot whether or not anything is listening
  // yet — that is the whole point, since the hydrate lands before the tab that
  // wants it has mounted. These are attached directly to the EventSource and are
  // deliberately NOT in `sseListeners`, so they do not widen the channel filter
  // reported to the server. The removal channels too, which drop a cached frame
  // (REMOVAL_CHANNELS); the reporter asks for them beside the channel they clear.
  for (const channel of [...HYDRATED_CHANNELS, ...REMOVAL_CHANNELS.keys()]) {
    eventSource.addEventListener(channel, (e: MessageEvent) => {
      try {
        cacheFrame(channel, JSON.parse(e.data));
        noteContent(channel, Date.now());
      } catch {
        /* a malformed frame is the dispatcher's problem, not the cache's */
      }
    });
  }

  // The server's heartbeat: proof the stream is still delivering on a quiet day.
  eventSource.addEventListener(SSE_HEARTBEAT_EVENT, heardFromStream);

  // Re-attach all registered listeners on reconnect.
  for (const entry of sseListeners) {
    eventSource.addEventListener(entry.channel, entry.handler);
  }

  // (Re)report our channel set on every (re)connect — the server drops the filter
  // when a stream closes, so a transparent reconnect needs a fresh report.
  eventSource.onopen = () => {
    sseReconnectDelayMs = SSE_RECONNECT_MIN_MS;
    heardFromStream();
    reportChannels();
  };

  eventSource.onerror = (e) => {
    // Retrying or given up, nothing is arriving either way.
    lostStream();
    // CONNECTING means the browser is retrying on its own — leave it alone.
    // CLOSED means it has GIVEN UP, and nothing else would ever reopen the
    // stream: the page goes on rendering its last snapshot, silently receiving
    // nothing, until someone reloads it. That is what a display looks like when
    // it "stops updating" after a server restart — the browser closes the stream
    // on an error response and never comes back on its own.
    if (eventSource?.readyState === EventSource.CLOSED) {
      console.warn("[api] SSE closed — scheduling reconnect", e);
      scheduleSseReconnect();
    }
  };

  return eventSource;
}

// ── Polling transport ───────────────────────────────────────────────────────
// See POLL_TRANSPORT above. A chain of timeouts rather than an interval, so a
// failing server is backed off from instead of queued against.
const POLL_INTERVAL_MS = 2000;
/**
 * Ceiling on the backoff, and it must stay UNDER the server's 30 s poll-client
 * TTL (`POLL_CLIENT_TTL_MS` in event-poll.ts).
 *
 * At 30 s the two were equal, so a backed-off client was expired on almost
 * every cycle: the server dropped its registry entry and, with it, the channel
 * filter reported through /api/events/subscribe — and nothing re-reported one,
 * because reportChannels only fires when a subscription changes. The client
 * then quietly received every channel on the box, including the 4 Hz metrics
 * firehose, on the slowest connection it has.
 */
const POLL_MAX_INTERVAL_MS = 20_000;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let pollDelayMs = POLL_INTERVAL_MS;
/** The newest seq this client has seen. null means "send me a snapshot" — the
 *  first poll, and any poll after the server said it had rotated past us. */
let pollSince: number | null = null;
let pollFailures = 0;
let pollInFlight = false;

interface PollBody {
  /** The server's clock as it assembled the answer. Absent from a server older
   *  than the round-trip correction, which is why reading it is guarded. */
  now?: number;
  seq: number;
  resync: boolean;
  frames: Array<{ channel: string; data: unknown }>;
}

function schedulePoll(ms: number): void {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => {
    pollTimer = null;
    void pollOnce();
  }, ms);
}

/**
 * One poll, then schedule the next.
 *
 * The catch does not swallow: it is the loop's own error handler, and it
 * changes what happens next (a longer delay) as well as saying so once per
 * failure streak. There is no caller above it to hand the failure to — this is
 * the top of a background loop, and a display whose server is restarting must
 * keep trying rather than throw into nothing.
 */
async function pollOnce(): Promise<void> {
  if (pollInFlight) return; // a slow answer must not stack a second request on it
  pollInFlight = true;
  try {
    const since = pollSince === null ? "" : `&since=${pollSince}`;
    const sentAt = monotonicNow();
    const res = await fetch(`/api/events/poll?cid=${encodeURIComponent(CLIENT_ID)}${since}`, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // Read as text, stamp the arrival, THEN parse. `res.json()` reads the body
    // and parses it in one call, so the parse lands inside both the measured
    // round trip and the arrival instant — and the two do not cancel. With a
    // parse of `p`, the offset comes out `p/2` SLOW, because the arrival moves
    // by the whole `p` while the round trip contributes only half of it. On a
    // resync that parse is the whole StageState, which is exactly when it is
    // worst.
    const text = await res.text();
    const rttMs = monotonicNow() - sentAt;
    const body = JSON.parse(text) as PollBody;
    // THE round-trip correction. This transport is the reason the clock needed
    // one: a frame can sit in the server's buffer for the whole interval before
    // anyone collects it, so the timestamp inside a frame is not a reading of
    // the server's clock at all — `now` is, stamped as the answer was built.
    // See renderer/lib/server-clock.ts.
    if (typeof body.now === "number") serverClock.observe(body.now, rttMs);
    if (pollFailures > 0) {
      console.log(`[api] poll transport recovered after ${pollFailures} failed attempt(s)`);
      pollFailures = 0;
    }
    pollDelayMs = POLL_INTERVAL_MS;
    // Each answer is the proof, and a poll that hangs fails on its own timeout, so
    // this transport needs no silence deadline.
    noteStream(true);
    if (body.resync) {
      // A resync means the server handed us a fresh snapshot instead of a
      // continuation, so drop our position and ask for one again rather than
      // resuming from a seq whose predecessors we never saw.
      pollSince = null;
      // And re-report our channel set. One cause of a resync is that the server
      // expired this cid, which also discards the filter it was holding for us.
      // Nothing else would ever send it again — reportChannels fires only when
      // a subscription changes, and none has.
      reportChannels();
    } else {
      pollSince = body.seq;
    }
    for (const frame of body.frames) dispatch(frame.channel, frame.data, false);
  } catch (err) {
    pollFailures++;
    lostStream();
    // Once per streak: a display left running against a stopped server would
    // otherwise write a line every two seconds for as long as it is down.
    if (pollFailures === 1) console.warn("[api] event poll failed — backing off", err);
    pollDelayMs = Math.min(pollDelayMs * 2, POLL_MAX_INTERVAL_MS);
  } finally {
    pollInFlight = false;
    schedulePoll(pollDelayMs);
  }
}

if (POLL_TRANSPORT) void pollOnce();

let sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let sseReconnectDelayMs = 1000;
const SSE_RECONNECT_MIN_MS = 1000;
const SSE_RECONNECT_MAX_MS = 30_000;

/** Reopen a permanently-closed stream, backing off so a server that is still
 *  down is not hammered by every display in the building at once. */
function scheduleSseReconnect(): void {
  if (sseReconnectTimer) return;
  sseReconnectTimer = setTimeout(() => {
    sseReconnectTimer = null;
    sseReconnectDelayMs = Math.min(sseReconnectDelayMs * 2, SSE_RECONNECT_MAX_MS);
    ensureEventSource();
  }, sseReconnectDelayMs);
}

// A kiosk display can sit untouched for days. When its tab is shown again, make
// sure the stream is actually alive rather than trusting that it survived —
// a closed one reconnects immediately instead of waiting out the backoff.
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    // Polling path: a panel that was hidden is up to one backed-off interval
    // behind, so collect now rather than waiting the rest of it out.
    //
    // The backoff is deliberately left alone. Becoming visible says nothing
    // about whether the server came back, and a kiosk whose tab flips on a
    // screensaver would otherwise drop a 20 s backoff to 2 s on every flip —
    // hammering a server that is still down, which is what the backoff exists
    // to prevent. One immediate attempt is the right amount of optimism; if it
    // succeeds, pollOnce resets the delay itself.
    //
    // There is no `pollDelayMs = POLL_INTERVAL_MS` here even for the healthy
    // case: a successful poll already set it to exactly that, so the assignment
    // could not change anything, and a version guarded on `pollFailures === 0`
    // would not go red on removal.
    if (POLL_TRANSPORT) {
      schedulePoll(0);
      return;
    }
    // Shared path: the worker owns the stream, so ask IT to check. A machine that
    // slept may have had the stream closed underneath every tab at once.
    if (sharedSse && sseWorker) {
      try { sseWorker.port.postMessage({ type: "wake" }); } catch { /* ignore */ }
      return;
    }
    if (eventSource && eventSource.readyState === EventSource.CLOSED) {
      sseReconnectDelayMs = SSE_RECONNECT_MIN_MS;
      ensureEventSource();
    }
  });
}

/** Live frames each channel has delivered to this tab, for {@link applyReplyUnlessPushed}. */
const livePushes = new Map<string, number>();

/** How many live frames `channel` has delivered to this tab. A write that wants to know whether a push arrived while it was out compares two readings. */
export const livePushCount = (channel: string): number => livePushes.get(channel) ?? 0;

/**
 * Send a write whose reply is what the server also pushes on `channel`, and hand
 * the reply to `apply` unless a live push on that channel reached this tab while
 * the write was out. The server pushes a change before it replies to the write
 * that made it, so such a push is as new as the reply or newer, and the reply set
 * over it would put back what the push replaced: a wireless card's "connected",
 * turned back into "Connecting…" by a reply read late. Resolves to the reply
 * either way, for a caller that reads more than the list from it.
 *
 * A stream that dropped while the write was out gives the reply back its say:
 * the write's own push may have been what the drop lost, and a reconnect's hello
 * replays only some channels' state (a past service's history, for one).
 *
 * Only for a write whose change is pushed on `channel` before it is answered,
 * whatever else is pushed there: a skipped reply's change then always arrives
 * on its own push. A write that is answered but not pushed would lose its
 * change on screen whenever another push landed while it was out.
 */
export async function applyReplyUnlessPushed<T>(channel: string, write: () => Promise<T>, apply: (reply: T) => void): Promise<T> {
  const pushes = livePushCount(channel);
  const drops = streamDrops;
  const reply = await write();
  if (streamDrops !== drops || livePushCount(channel) === pushes) apply(reply);
  return reply;
}

/**
 * Subscribe to a server-sent event channel.
 * Returns an unsubscribe function.
 *
 * The handler's second argument says whether the frame is a REPLAY of the cached
 * snapshot rather than something the server just sent. The two are not
 * interchangeable, and a subscriber that has also issued a one-shot read has to
 * be able to tell them apart:
 *
 *   - a LIVE frame is newer than any read already in flight, so it wins;
 *   - a REPLAYED frame is at best connect-time and can be far older. The server
 *     filters a channel out for a client with nothing subscribed to it, so the
 *     moment the last subscriber for a channel goes away the cache stops being
 *     updated — a component that mounts, unmounts and mounts again is handed a
 *     snapshot from whenever the previous one was listening. Correcting exactly
 *     that is what the read is for, so it must not be dropped in its favour.
 *
 * Ignoring the argument is fine and is what most subscribers do — it changes
 * nothing about which frames arrive or in what order.
 */
export function onNotification(
  channel: string,
  handler: (payload: unknown, replayed: boolean) => void,
): () => void {
  // Every subscription is its own entry in the registries below, whatever
  // function it was handed. They are Sets, and the React Compiler hoists a
  // callback that captures nothing to module scope: every component using a
  // hook like useDevices hands over the IDENTICAL `() => void refresh()`, the
  // Set kept one entry for all of them, and the first component to unmount
  // unsubscribed every other. Closing a Screen settings panel, or removing a
  // screen card, stopped the Screens page hearing about devices until a reload.
  const cb = (payload: unknown, replayed: boolean) => handler(payload, replayed);
  // Replay THIS process's own cached snapshot to the new callback, on either
  // transport. `lastPayload` is written by `fanOut`, which runs for every frame
  // this tab receives regardless of whether it arrived over the worker or the
  // direct EventSource — so it is warm the instant ANY subscriber in this tab
  // has ever seen the channel, not only the one that is subscribing now.
  //
  // That "any subscriber" case is exactly the one the worker path used to miss:
  // its own replay is keyed to the TAB's reported channel SET (see workerReport
  // below), which is a union across every local callback. The context bar holds
  // a `pco:live` (and obs/reaper/scores/…) subscription open for the life of the
  // tab, so by the time Home mounts on a return visit the channel was already
  // "wanted" — nothing about the set changed, so the worker's own
  // previous-vs-wanted diff never counted Home's new callback as newly added,
  // and it got no replay at all: silence until the next live push, which on a
  // quiet channel is minutes away. Home drew nothing until its own GET answered.
  // Deferred to a microtask so a caller cannot receive it synchronously during
  // its own render, same as the direct path always has.
  const replayCached = () => {
    if (hydratedSet.has(channel) && lastPayload.has(channel)) {
      const cached = lastPayload.get(channel);
      queueMicrotask(() => cb(cached, true));
    }
  };

  // Shared-worker path: register the callback and let the worker deliver parsed
  // payloads. Falls through to the direct path if the worker can't be created.
  if (sharedSse && ensureWorker()) {
    let set = workerHandlers.get(channel);
    if (!set) {
      set = new Set();
      workerHandlers.set(channel, set);
    }
    set.add(cb);
    workerReport();
    // Whatever this tab still has cached is current: see the unsubscribe below.
    replayCached();
    return () => {
      set!.delete(cb);
      if (set!.size === 0) {
        workerHandlers.delete(channel);
        // The worker stops forwarding a channel to this port the moment nothing
        // here wants it, so from now on OUR copy would only go stale — and a
        // later subscriber handed it would render wrong-then-right once the
        // worker's own, fresher replay landed. Forget it instead. The next
        // subscriber is a 0-to-1 change the worker sees (workerReport posts
        // every change, unbatched), and it replays from its own cache.
        // Forgetting rather than asking "was it held when you joined?" also
        // covers two subscribers joining in the same render: the second would
        // have found the first holding it and been handed the stale copy.
        lastPayload.delete(channel);
      }
      workerReport();
    };
  }

  // One wire listener per CHANNEL, not per subscriber: dispatch() fans a frame
  // out to everything registered here, so a second listener on the same channel
  // would deliver every frame twice.
  let set = directHandlers.get(channel);
  const first = set === undefined;
  if (!set) {
    set = new Set();
    directHandlers.set(channel, set);
  }
  set.add(cb);

  // The wire listener, in ONE place: opening the stream and remembering the
  // listener are the same decision, and splitting them across two `if`s left a
  // state where either half alone still did nothing — so neither could be shown
  // to matter. On the polling transport there is no stream; the poller is
  // already running from module scope, which is what makes the hydrate snapshot
  // available to a subscriber that mounts later.
  //
  // The public page's one WebSocket carries every channel, so there is no
  // listener per channel to attach (see public-live.ts).
  if (isPublicMode()) {
    startPublicLive(PUBLIC_LIVE);
  } else if (first && !POLL_TRANSPORT) {
    const handler = (e: MessageEvent) => {
      try {
        dispatch(channel, JSON.parse(e.data), false);
      } catch (err) {
        console.error(`[api] SSE parse error for "${channel}":`, err);
      }
    };
    // The stream FIRST, then the registration. ensureEventSource re-attaches
    // everything in sseListeners when it builds or rebuilds the stream, so
    // registering before calling it attached this handler twice — once in that
    // loop and once below. It only bit the very first subscriber on a page,
    // because every later call finds the stream already open and re-attaches
    // nothing, which is why a channel somewhere rendered every update twice
    // while every other channel was fine.
    const es = ensureEventSource();
    const entry: SseListener = { channel, handler };
    channelListeners.set(channel, entry);
    sseListeners.push(entry);
    es.addEventListener(channel, handler);
  }

  // Replay the connect-time snapshot this subscriber was too late for.
  replayCached();

  reportChannels(); // our channel set grew — tell the server

  return () => {
    set.delete(cb);
    if (set.size === 0) {
      directHandlers.delete(channel);
      // Looked up by CHANNEL, never captured from the subscribe that created
      // it: see channelListeners.
      const entry = channelListeners.get(channel);
      if (entry) {
        channelListeners.delete(channel);
        const idx = sseListeners.indexOf(entry);
        if (idx !== -1) sseListeners.splice(idx, 1);
        eventSource?.removeEventListener(channel, entry.handler);
      }
    }
    reportChannels(); // our channel set shrank — tell the server
  };
}
