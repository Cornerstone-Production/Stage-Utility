// companion-api.ts — the OUTBOUND half of the Companion integration.
//
// Companion has always dialled us: its module opens an SSE stream to this server
// and that is what the integration row counts. This is the other direction — this
// app talking to Companion's own HTTP API, so a rule can press a named button.
//
// Two endpoints, and nothing else:
//
//   POST /api/location/<page>/<row>/<col>/press      presses a button
//   GET  /int/export/full?format=json                the whole configuration
//   GET  /api/custom-variable/<name>/value           one custom variable's value
//   GET  /api/variable/<label>/<name>/value          one module variable's value
//   GET  /api/connections                            every connection and its status
//
// Companion answers the press with 200 and the body `ok` when the coordinate
// exists. An INVALID coordinate answers 204 and presses nothing — so 2xx alone is
// not success, and `press` treats anything that is not 200 as a failure. That
// distinction is the whole reason a press reports "dispatched" rather than "on":
// Companion confirms it delivered the press to a control, never that the
// projector came up.
//
// The export is large (4 MB on a real install) and changes when somebody edits
// Companion, which is rarely and never mid-service. It is cached for five
// minutes; the picker's Refresh button busts it.

import { fetchFailureMessage } from "./errors.js";
import { scrub, scrubCause } from "./scrub.js";
import { OutageLog } from "./repeat-log.js";
import {
  type ConnectionHealth,
  type ConnectionsResult,
  connectionSentence,
  parseConnections,
  summariseConnections,
} from "./companion-connections.js";
import {
  type CompanionButton,
  type CompanionPageSummary,
  type CompanionPageView,
  type CompanionPair,
  customVariableNames,
  exportBuild,
  findPairs,
  isCompanionVariableName,
  isCompanionVariableRef,
  parseButtons,
  parsePages,
  parseVariableRef,
  substituteVariables,
} from "./companion-export.js";
import { armTimeout } from "./timers.js";
import { parseJsonResponse } from "./parse-json.js";

/** Companion's default HTTP/web port. */
export const DEFAULT_COMPANION_PORT = 8000;

const REQUEST_TIMEOUT_MS = 8000;
/**
 * A custom variable read, which a Home Assistant sensor is waiting on.
 *
 * Shorter than a press on purpose: `GET /api/cues/states` reads every bound
 * pair before it answers, and Home Assistant polls it on a schedule. Three
 * seconds is long enough for a Companion on the same LAN and short enough that
 * an unplugged one reports unknown rather than holding the request open.
 */
export const VARIABLE_TIMEOUT_MS = 3000;
/** The export is 4 MB on a real install; give it longer than a press. */
const EXPORT_TIMEOUT_MS = 20_000;
const EXPORT_CACHE_MS = 5 * 60 * 1000;
/**
 * How long a connection list is reused.
 *
 * Short, and not the export's five minutes: this is a live status and an
 * operator who just plugged the projector back in should see it on the next
 * pass. Long enough for one purpose only — pressing Test runs the reconcile,
 * and both of them want the health, so a minute is what stops one button press
 * asking Companion for the same list twice.
 *
 * It does NOT save a request on the cue picker's Refresh, which calls
 * `invalidate()` first by design. Refresh means read Companion again.
 */
const CONNECTIONS_CACHE_MS = 60_000;
/**
 * A connection-list read.
 *
 * The same three seconds as a variable read, and for a measured reason rather
 * than by analogy: the live install's list is 84 entries and about 10 KB, which
 * came back instantly, and a Companion that has not produced 10 KB in three
 * seconds is not about to. Nothing waits on this — a timeout leaves the row's
 * last sentence in place and writes nothing — so the cost of being wrong short
 * is one missing hourly line, and the cost of being wrong long is an hourly
 * sweep held open.
 *
 * Exported so its own guard can pin it by elapsed time. A guard that only
 * checked a signal was PRESENT stayed green against a signal that never fires,
 * which is the whole bug.
 */
export const CONNECTIONS_TIMEOUT_MS = 3000;

/** How long a variable read for a drawn page is reused: paging back and forth must not re-read. */
const PAGE_VARIABLE_CACHE_MS = 5000;
/** Variable reads in flight at once for drawn pages, across all of them. Companion is a small box on the same LAN. */
const PAGE_VARIABLE_CONCURRENCY = 4;
/** A page of keys names at most this many distinct variables; the rest stay as written. */
const MAX_PAGE_VARIABLES = 100;
/** A substituted value longer than this is cut and ends in an ellipsis: one huge variable must not bloat the page. */
const MAX_PAGE_VALUE_CHARS = 200;

function capValue(value: string): string {
  const chars = Array.from(value);
  return chars.length <= MAX_PAGE_VALUE_CHARS ? value : `${chars.slice(0, MAX_PAGE_VALUE_CHARS).join("")}\u2026`;
}

/**
 * The seams for a drawn page's variable reads. `deadlineMs` is how long the page waits for
 * all of them together; a test shortens it, because the real one is the variable timeout.
 */
export const pageVariableDeps = { deadlineMs: VARIABLE_TIMEOUT_MS };

export interface CompanionTarget {
  host: string;
  port: number;
}

/**
 * The seams. Tests replace `fetch` with a stub and `getTarget` with a fixed
 * host, which is what lets the press path be covered without a Companion —
 * and without pressing anything on the real one.
 *
 * `getTarget` reaches the integration manager through a DYNAMIC import rather
 * than a top-level one: integration-manager imports the services it drives, so a
 * static import here would close a cycle through it.
 */
export const companionDeps: {
  fetch: typeof fetch;
  getTarget: () => Promise<CompanionTarget | null>;
} = {
  fetch: (input, init) => fetch(input, init),
  getTarget: async () => {
    const { integrationManager } = await import("./integration-manager.js");
    return integrationManager.getCompanionTarget();
  },
};

export interface PressLocation {
  page: number;
  row: number;
  col: number;
}

/**
 * Why a location cannot be a Companion coordinate, or null when it can: whole
 * numbers, none negative. One check for the automation action and for press(),
 * so the two cannot come to accept different shapes.
 */
export function coordinateProblem(loc: PressLocation): string | null {
  if ([loc.page, loc.row, loc.col].every((n) => Number.isInteger(n) && n >= 0)) return null;
  return `p${loc.page} r${loc.row} c${loc.col} is not a Companion coordinate — whole numbers, none negative`;
}

export interface PressResult {
  ok: boolean;
  /** HTTP status, or null when the request never got an answer. */
  status: number | null;
  detail: string;
}

/** The parsed export plus when it was read. */
interface ExportCache {
  at: number;
  buttons: CompanionButton[];
  pairs: CompanionPair[];
  build: string | null;
  /** The names of Companion's custom variables — what a pair's state can bind to. */
  customVariables: string[];
  /** The page list, and every page as the picker draws it (icons included). */
  pages: CompanionPageSummary[];
  pageViews: CompanionPageView[];
}

export type ExportResult =
  | {
      ok: true;
      buttons: CompanionButton[];
      pairs: CompanionPair[];
      build: string | null;
      customVariables: string[];
      pages: CompanionPageSummary[];
      pageViews: CompanionPageView[];
      cachedAt: number;
    }
  | { ok: false; reason: string };

/**
 * One custom variable read: the value, or why there is not one.
 *
 * A failure is RETURNED, never thrown and never flattened into "": a variable
 * holding "" and a Companion that could not be reached are the same screen
 * otherwise, and the whole point of reading state is to stop showing a state
 * nobody confirmed.
 */
export type VariableResult = { value: string } | { error: string };

export type { ConnectionsResult };

class CompanionApi {
  private cache: ExportCache | null = null;
  /** In-flight fetch, so a page of pickers opening at once reads one export. */
  private inFlight: Promise<ExportResult> | null = null;
  /** The last connection list read, and when. See CONNECTIONS_CACHE_MS. */
  private connections: { at: number; health: ConnectionHealth } | null = null;
  /** Values (null: unreadable) of the variables a drawn page names, for PAGE_VARIABLE_CACHE_MS. */
  private pageVariables = new Map<string, { at: number; value: string | null }>();
  /** Reads out at Companion for a drawn page, by variable: every call joins one rather than starting its own. */
  private pageReads = new Map<string, Promise<string | null>>();
  /** Page reads in flight, across every call, and the ones waiting for a slot. See PAGE_VARIABLE_CONCURRENCY. */
  private pageSlotsUsed = 0;
  private pageSlotWaiters: Array<() => void> = [];
  /** Bumped by invalidate(), so a read of the old host cannot write the cache of the new one. */
  private pageGeneration = 0;
  /** One run per variable, so a variable that is gone is one line, not one per page view. */
  private variableOutages = new OutageLog();

  private async baseUrl(): Promise<string | null> {
    const target = await companionDeps.getTarget();
    if (!target) return null;
    return `http://${target.host}:${target.port}`;
  }

  /**
   * Press one button.
   *
   * NEVER throws — the automation action calls this and an action provider that
   * throws stops the engine. Every failure comes back as `{ ok: false, detail }`.
   */
  async press(loc: PressLocation): Promise<PressResult> {
    // Each coordinate becomes a path segment of the press URL. A fractional one
    // is a button that cannot exist; a negative or non-numeric one would be
    // pasted into the path. Refused here as well as in the automation action,
    // because this is what every caller reaches Companion through.
    const problem = coordinateProblem(loc);
    if (problem) return { ok: false, status: null, detail: problem };
    const where = `p${loc.page} r${loc.row} c${loc.col}`;
    // Inside the try, like the other two: getTarget reaches the config store,
    // and a rejection out of a method the engine calls stops the engine.
    let base = "";
    try {
      const resolved = await this.baseUrl();
      if (!resolved) {
        return { ok: false, status: null, detail: "Companion host is not configured" };
      }
      base = resolved;
      const url = `${base}/api/location/${loc.page}/${loc.row}/${loc.col}/press`;
      const res = await companionDeps.fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      console.log(`[companion] press ${where} -> HTTP ${res.status}`);
      // 204 is Companion's answer for a coordinate that holds no control: the
      // request succeeded and NOTHING was pressed. Reporting that as ok is how a
      // cue for a button somebody moved reads as working forever.
      if (res.status === 204) {
        return { ok: false, status: 204, detail: `no button at ${where} (Companion answered 204)` };
      }
      if (!res.ok) {
        return { ok: false, status: res.status, detail: `Companion answered HTTP ${res.status}` };
      }
      return { ok: true, status: res.status, detail: where };
    } catch (e) {
      // `base` is "" when getTarget itself failed, and "17/2/6 at " reads as a
      // truncated sentence — the coordinate alone is what is left to say.
      const detail = fetchFailureMessage(e, base ? `${loc.page}/${loc.row}/${loc.col} at ${base}` : where);
      console.warn(`[companion] press ${where} failed: ${scrubCause(detail)}`);
      return { ok: false, status: null, detail };
    }
  }

  /**
   * The parsed configuration export, cached for five minutes.
   *
   * Returns the failure rather than throwing or falling back to an empty list: a
   * picker that shows "no buttons" when Companion is unreachable is the same
   * screen as a Companion with no buttons, and the operator needs to know which.
   */
  async fetchExport(opts: { force?: boolean } = {}): Promise<ExportResult> {
    const now = Date.now();
    if (!opts.force && this.cache && now - this.cache.at < EXPORT_CACHE_MS) {
      const c = this.cache;
      return {
        ok: true,
        buttons: c.buttons,
        pairs: c.pairs,
        build: c.build,
        customVariables: c.customVariables,
        pages: c.pages,
        pageViews: c.pageViews,
        cachedAt: c.at,
      };
    }
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.fetchExportOnce().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async fetchExportOnce(): Promise<ExportResult> {
    // Inside the try, like the other two: getTarget reaches the config store,
    // and a rejection here would reject the shared in-flight promise for every
    // picker waiting on it.
    let base = "";
    try {
      const resolved = await this.baseUrl();
      if (!resolved) {
        const reason = "Companion host is not configured";
        console.warn(`[companion] export unavailable: ${reason}`);
        return { ok: false, reason };
      }
      base = resolved;
      const res = await companionDeps.fetch(`${base}/int/export/full?format=json`, {
        signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
      });
      if (!res.ok) {
        // 401/403 is the one worth naming: Companion's export is open unless the
        // admin set a password, and "HTTP 401" alone sends people to the network.
        const reason =
          res.status === 401 || res.status === 403
            ? `Companion refused the export (HTTP ${res.status}) — its admin password is set`
            : `Companion answered HTTP ${res.status}`;
        console.warn(`[companion] export unavailable: ${scrub(reason)}`);
        return { ok: false, reason };
      }
      const raw = await parseJsonResponse(res, "Companion's export");
      const buttons = parseButtons(raw);
      const pairs = findPairs(buttons);
      const build = exportBuild(raw);
      const customVariables = customVariableNames(raw);
      const { summaries: pages, views: pageViews } = parsePages(raw);
      console.log(
        `[companion] export fetched: ${pages.length} pages (${pages.filter((p) => p.labelled > 0).length} with buttons), ` +
          `${buttons.length} buttons, ${customVariables.length} custom variables`,
      );
      this.cache = { at: Date.now(), buttons, pairs, build, customVariables, pages, pageViews };
      return { ok: true, buttons, pairs, build, customVariables, pages, pageViews, cachedAt: this.cache.at };
    } catch (e) {
      const reason = fetchFailureMessage(e, base);
      console.warn(`[companion] export unavailable: ${scrubCause(reason)}`);
      return { ok: false, reason };
    }
  }

  /**
   * Read one custom variable's current value.
   *
   * NEVER throws, and never caches: this is what `GET /api/cues/states` calls,
   * and the value is the one thing in Companion that changes every time somebody
   * presses a button. The five-second cache is over the whole ANSWER, one level
   * up in cue-states.ts, so a Home Assistant sensor polling every ten seconds
   * costs one round of reads and a burst of pollers costs the same.
   *
   * A 404 is Companion's answer for a variable that does not exist, which is the
   * ordinary case when somebody binds a cue before creating the variable — so it
   * comes back as its own sentence rather than as "HTTP 404".
   */
  async readCustomVariable(name: string): Promise<VariableResult> {
    const variable = name.trim();
    // Refused rather than sent: the name goes into a URL path, and a name
    // Companion could not have is a request that cannot succeed.
    if (!isCompanionVariableName(variable)) {
      return { error: `"${variable}" is not a Companion variable name` };
    }
    return this.readValueAt(
      `/api/custom-variable/${encodeURIComponent(variable)}/value`,
      "no such custom variable in Companion",
    );
  }

  /**
   * Read one variable a MODULE publishes for a connection.
   *
   * `/api/variable/<connection label>/<name>/value`, which is the other half of
   * what `$(Booth-Overhead-Light:power_state)` means inside Companion. Same
   * contract as readCustomVariable in every respect — never throws, never
   * caches, three second timeout — because cue-states.ts batches the two
   * together and a binding must not behave differently for having named a
   * connection.
   */
  async readModuleVariable(label: string, name: string): Promise<VariableResult> {
    const ref = `${label.trim()}:${name.trim()}`;
    if (!isCompanionVariableRef(ref)) {
      return { error: `"${ref}" is not a Companion variable name` };
    }
    return this.readValueAt(
      `/api/variable/${encodeURIComponent(label.trim())}/${encodeURIComponent(name.trim())}/value`,
      `no such variable ${ref} in Companion`,
    );
  }

  /**
   * Read whichever variable a binding names — `custom:<name>`, a bare `<name>`
   * (custom, as every binding written before this meant), or
   * `<connection label>:<name>`.
   *
   * ONE entry point, so cue-states.ts and anything else reading a binding
   * dispatch in one place rather than each deciding what a string means.
   */
  async readVariable(ref: string): Promise<VariableResult> {
    const parsed = parseVariableRef(ref);
    if (!parsed) return { error: `"${ref.trim()}" is not a Companion variable name` };
    return parsed.kind === "custom"
      ? this.readCustomVariable(parsed.name)
      : this.readModuleVariable(parsed.label, parsed.name);
  }

  /**
   * GET one value off Companion, said as a VariableResult.
   *
   * The shared body of the two reads above: one timeout, one 404 sentence, one
   * trim, one catch. Two copies of this is how the module read would come to
   * hold the request open for eight seconds while the custom one did not.
   */
  private async readValueAt(path: string, missing: string): Promise<VariableResult> {
    // `baseUrl()` is INSIDE the try. It awaits getTarget, which reaches the
    // integration manager and its config store, and a rejection there escaped a
    // method documented as never throwing — which under the caller's batch read
    // was every other pair's state gone as well. See cue-states.ts.
    let base = "";
    try {
      const resolved = await this.baseUrl();
      if (!resolved) return { error: "Companion host is not configured" };
      base = resolved;
      const res = await companionDeps.fetch(`${base}${path}`, {
        signal: AbortSignal.timeout(VARIABLE_TIMEOUT_MS),
      });
      if (res.status === 404) return { error: missing };
      if (!res.ok) return { error: `Companion answered HTTP ${res.status}` };
      // Companion answers with the value as text. Trimmed, because a variable an
      // operator set from a button expression can carry a trailing newline and
      // "on\n" matching neither value would read as unknown.
      return { value: (await res.text()).trim() };
    } catch (e) {
      // `base` is "" when getTarget itself failed. `why` appends the target only
      // when the message does not already name it, and every message contains
      // "", so an unknown host reads as the failure alone rather than as
      // "... ()".
      return { error: fetchFailureMessage(e, base) };
    }
  }

  /**
   * Read every connection Companion has, and what each one's status is.
   *
   * NEVER throws, like every other read here — the reconcile calls it on a timer
   * and the Test button calls it while an operator waits. A failure comes back
   * as `{ ok: false, reason }`, and a 404 comes back as
   * `{ ok: false, unsupported: true }` because a Companion older than 5.x simply
   * does not have this endpoint.
   *
   * Nothing is logged here. The two callers each have something different to say
   * about the answer, and a line written at this level would appear twice for
   * one Test.
   *
   * No in-flight dedupe, unlike fetchExport, and that is a decision rather than
   * an omission: the export is 4 MB and a page of pickers can open at once,
   * while this is a small list with exactly two callers — a Test somebody
   * pressed, and an hourly sweep. The only way to overlap them is to press Test
   * on the hour, and the cost of that is one extra small GET.
   */
  async readConnections(opts: { force?: boolean } = {}): Promise<ConnectionsResult> {
    const now = Date.now();
    if (!opts.force && this.connections && now - this.connections.at < CONNECTIONS_CACHE_MS) {
      return { ok: true, health: this.connections.health, cachedAt: this.connections.at };
    }
    // Inside the try, like every other read: getTarget reaches the integration
    // manager and its config store, and a rejection there escaped a method
    // documented as never throwing.
    let base = "";
    try {
      const resolved = await this.baseUrl();
      if (!resolved) {
        return { ok: false, unsupported: false, reason: "Companion host is not configured" };
      }
      base = resolved;
      const res = await companionDeps.fetch(`${base}/api/connections`, {
        signal: AbortSignal.timeout(CONNECTIONS_TIMEOUT_MS),
      });
      if (res.status === 404) {
        return {
          ok: false,
          unsupported: true,
          reason: "this Companion does not report connection status (5.x and later do)",
        };
      }
      if (!res.ok) {
        return { ok: false, unsupported: false, reason: `Companion answered HTTP ${res.status}` };
      }
      const health = summariseConnections(parseConnections(await parseJsonResponse(res, "Companion's connection list")));
      this.connections = { at: Date.now(), health };
      return { ok: true, health, cachedAt: this.connections.at };
    } catch (e) {
      return { ok: false, unsupported: false, reason: fetchFailureMessage(e, base) };
    }
  }

  /**
   * A page with the variables in its keys' text replaced by their live values, as Companion
   * draws them. Only THIS page's variables are read, in parallel with a small cap, and
   * together they get no longer than the variable timeout: whatever has not answered by
   * then, and whatever fails or does not exist, stays as the `$(...)` text it was.
   *
   * NEVER throws: every read returns its failure, and a failure is a key drawn with its raw
   * text, not a page that does not draw. Returns a new view; the cached export is not touched.
   */
  async withLiveText(view: CompanionPageView): Promise<CompanionPageView> {
    const wanted = [...new Set(view.keys.flatMap((k) => k.vars))].slice(0, MAX_PAGE_VARIABLES);
    if (wanted.length === 0) return view;
    const values = await this.readPageVariables(wanted);
    if (values.size === 0) return view;
    return {
      ...view,
      keys: view.keys.map((k) => {
        if (k.vars.length === 0) return k;
        const own = new Map(k.vars.flatMap((ref) => (values.has(ref) ? [[ref, capValue(values.get(ref)!)] as const] : [])));
        return own.size === 0 ? k : { ...k, text: substituteVariables(k.text, own) };
      }),
    };
  }

  /** The values that could be read, by variable as written. Never throws. */
  private async readPageVariables(refs: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const now = Date.now();
    const todo: string[] = [];
    for (const ref of refs) {
      const hit = this.pageVariables.get(ref);
      if (hit && now - hit.at < PAGE_VARIABLE_CACHE_MS) {
        if (hit.value !== null) out.set(ref, hit.value);
      } else {
        todo.push(ref);
      }
    }
    if (todo.length === 0) return out;

    const queue = [...todo];
    // This call's own clock. Once it is set no worker of this call starts another read, so a
    // page left behind by a hung Companion leaves at most the reads already out, never the rest.
    const call = { over: false };
    const worker = async (): Promise<void> => {
      for (let ref = queue.shift(); ref !== undefined && !call.over; ref = queue.shift()) {
        const value = await this.pageRead(ref, call);
        if (value !== null) out.set(ref, value);
      }
    };
    // The page waits for the deadline, not for the slowest read: a read that is still out
    // when it passes finishes into the cache on its own timeout and is used on the next view.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = armTimeout(() => {
        call.over = true;
        resolve();
      }, pageVariableDeps.deadlineMs);
    });
    try {
      await Promise.race([Promise.all(Array.from({ length: Math.min(PAGE_VARIABLE_CONCURRENCY, queue.length) }, worker)), deadline]);
    } finally {
      call.over = true;
      clearTimeout(timer);
    }
    // A snapshot: a read that lands after the deadline must not change a reply already built.
    return new Map(out);
  }

  /**
   * One variable's value for a drawn page, or null. A read already out for this variable is
   * joined rather than repeated, and a new one waits for one of the PAGE_VARIABLE_CONCURRENCY
   * slots that every call shares, so no mix of pages and views puts more reads than that in
   * flight at Companion. Never throws.
   */
  private async pageRead(ref: string, call: { over: boolean }): Promise<string | null> {
    const joined = this.pageReads.get(ref);
    if (joined) return joined;
    await this.takePageSlot();
    // Waiting can outlast the call, and another call can have started this very read meanwhile.
    const again = this.pageReads.get(ref);
    if (call.over || again) {
      this.freePageSlot();
      return again ?? null;
    }
    const generation = this.pageGeneration;
    let read: Promise<string | null> | undefined;
    read = (async (): Promise<string | null> => {
      try {
        const result = await this.readVariable(ref);
        const value = "value" in result ? result.value : null;
        // invalidate() ran while this was out: the answer belongs to the old host.
        if (generation === this.pageGeneration) this.pageVariables.set(ref, { at: Date.now(), value });
        if (value !== null) {
          const back = this.variableOutages.ok(ref, Date.now());
          if (back.log) console.log(`[companion] page variable $(${ref}) readable again${back.note}`);
        } else {
          const error = "error" in result ? result.error : "";
          const d = this.variableOutages.fail(ref, error, Date.now());
          if (d.log) console.warn(`[companion] page variable $(${ref}) not read, drawn as written: ${scrubCause(error)}${d.note}`);
        }
        return value;
      } finally {
        if (this.pageReads.get(ref) === read) this.pageReads.delete(ref);
        this.freePageSlot();
      }
    })();
    this.pageReads.set(ref, read);
    return read;
  }

  private async takePageSlot(): Promise<void> {
    if (this.pageSlotsUsed < PAGE_VARIABLE_CONCURRENCY) {
      this.pageSlotsUsed++;
      return;
    }
    // The slot is handed over still counted, so a newcomer cannot slip in between.
    await new Promise<void>((resolve) => this.pageSlotWaiters.push(resolve));
  }

  private freePageSlot(): void {
    const next = this.pageSlotWaiters.shift();
    if (next) next();
    else this.pageSlotsUsed--;
  }

  /** Drop the cache, so the next read goes to Companion. */
  invalidate(): void {
    this.cache = null;
    this.connections = null;
    this.pageVariables.clear();
    this.pageReads.clear();
    this.pageGeneration++;
  }

  /**
   * The integration card's Test button.
   *
   * Reads the export rather than pressing anything — a Test that pressed a button
   * would be a Test nobody dares use. Forced past the cache, because "Test" has
   * to mean "reach it now".
   *
   * The connection health goes in the same sentence. Companion answering at all
   * is not the question an operator presses Test to settle — "why does that
   * switch say unknown" is, and twelve connections in error is the answer.
   * `ok` still tracks whether COMPANION could be reached: gear behind it being
   * down is a fact about the building, not a failed test.
   */
  async testConnection(): Promise<{ ok: boolean; message: string }> {
    const target = await companionDeps.getTarget();
    if (!target) {
      return { ok: false, message: "Host is required" };
    }
    const result = await this.fetchExport({ force: true });
    if (!result.ok) {
      return { ok: false, message: result.reason };
    }
    const version = result.build ? `Companion ${result.build}` : "Companion";
    // Forced for the same reason the export is: Test means "now".
    const connections = await this.readConnections({ force: true });
    // A build with no such endpoint says nothing — there is no fact to report and
    // "unavailable" on every 4.x install reads as a fault. Any OTHER failure is
    // said out loud rather than dropped: the export just succeeded, so a
    // connection list that did not is something the operator has not been told.
    let health = "";
    if (connections.ok) health = `, ${connectionSentence(connections.health)}`;
    else if (!connections.unsupported) health = `, connection status unavailable: ${connections.reason}`;
    return {
      ok: true,
      message:
        `${version} — ${result.buttons.length} button(s), ` +
        `${result.pairs.length} on/off pair(s)${health}`,
    };
  }
}

export const companionApi = new CompanionApi();
