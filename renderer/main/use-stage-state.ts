import { useEffect, useSyncExternalStore } from "react";
import { QueryClient } from "@tanstack/react-query";
import { invoke, onNotification } from "../lib/api";
import { applyDeviceTelemetry } from "../lib/apply-device-telemetry";
import { applyAccentVar } from "../lib/apply-accent";
import { applyFavicon } from "../lib/apply-favicon";
import { setDisplayHourCycle, setDisplayTimeZone } from "../lib/clock-format";
import { currentSlug, isPreviewSlug } from "./preview-url";
import { errorMessage } from "@main/services/errors";
import { readableObjects } from "@main/services/layout-walk";
import { logReadFailure } from "../lib/client-log";
import { DOCS_CHANNEL, type DocsFrameData } from "@main/types/servicecue-publish";

interface UseStageStateResult {
  state: StageState | null;
  isLoading: boolean;
  error: string | null;
}

// ── The one StageState ────────────────────────────────────────────────────────
//
// WHY THIS IS MODULE-LEVEL, and what a per-consumer copy costs.
//
// Seventeen-odd components call this hook, and a custom layout can mount many
// more: a nine-tile producer wall is nine of them on one page. Held per
// consumer, each of those independently
//
//   - fetched the WHOLE StageState on mount, so one page load was nine hydrates
//     of a ~36 KB document, on hardware that is often a Raspberry Pi;
//   - kept its own copy and re-rendered on every `stage:state-changed` and every
//     `slots:devices` push, merging the same telemetry nine times over to
//     produce nine identical documents;
//   - opened its own SSE subscription, so the channel report to the server
//     churned once per mount and once per unmount.
//
// It also allowed TEARING: two consumers rendered in the same commit could hold
// different StageStates, because each had its own `useState` fed by its own
// fetch. `useSyncExternalStore` reads one snapshot, so every consumer in a
// commit sees the same document or none of them do.
//
// The store is started by the first subscriber and then left running for the
// life of the page. It is deliberately NOT torn down when the last consumer
// unmounts: the live subscription is what keeps the cache true, so dropping it
// would leave the next mount a choice between stale state and the refetch this
// exists to remove.

// THE STATE LIVES IN A QUERY CACHE, the page's own where it has one. The operator
// app hands its client over at startup (shareStageState), and from then on the
// document every consumer reads is the entry under STAGE_STATE_KEY in it: an
// optimistic write, a write's reply and a push are one value, so the sidebar and
// the Screens page cannot disagree about whether a console is listed. Held as a
// second copy, a write patched one and the rail read the other, and only moved
// when the push came (a refused write never showed there at all).

/** The query key the state is kept under, in whichever client holds it. */
export const STAGE_STATE_KEY = ["stage:getState"] as const;

/** The single snapshot every consumer reads. Replaced, never mutated. */
let snapshot: UseStageStateResult = { state: null, isLoading: true, error: null };
const subscribers = new Set<() => void>();

let started = false;
/** The read in flight, shared by everything that asks for one while it is out:
 *  whether the state is current once it settles. */
let hydrating: Promise<boolean> | null = null;
/** The read in flight was asked for by reloadStageState. */
let rereading = false;
/** The read reloadStageState starts once the one in flight is done. */
let rereadQueued: Promise<boolean> | null = null;
/** Set once a broadcast has landed, so a slow hydrate cannot overwrite it. */
let broadcastSinceHydrateStarted = false;
let unsubscribers: (() => void)[] = [];
/** Set while the telemetry merge writes: it moves only the slots, so the page's
 *  settings (clock, accent, tab icon) are not re-applied for a meter twitch. */
let mergingTelemetry = false;

let cache = new QueryClient();
let unwatch = watch(cache);

/**
 * Keep the state in `client`, the page's own cache, so every write to its
 * STAGE_STATE_KEY entry reaches every consumer. Call once, before anything
 * renders. Whatever the store's own cache already held moves over.
 */
export function shareStageState(client: QueryClient): void {
  if (client === cache) return;
  const held = cache.getQueryData<StageState>(STAGE_STATE_KEY);
  unwatch();
  cache = client;
  unwatch = watch(client);
  if (held && !client.getQueryData(STAGE_STATE_KEY)) keep(held);
  const now = client.getQueryData<StageState>(STAGE_STATE_KEY);
  if (now && now !== snapshot.state) adoptState(now);
}

/** Every change to the entry, whoever made it, is what the consumers see next. */
function watch(client: QueryClient): () => void {
  // Kept for the life of the page and never refetched on its own: nothing
  // observes it as a query, so without these it would be dropped five minutes
  // after the last write and read back as empty.
  client.setQueryDefaults(STAGE_STATE_KEY, { gcTime: Infinity, staleTime: Infinity });
  return client.getQueryCache().subscribe((event) => {
    // A write is an update; a removal (a test's reset, a cleared client) drops
    // what was held, which is not news to show.
    if (event.type !== "updated" || event.query.queryKey[0] !== STAGE_STATE_KEY[0]) return;
    const next = event.query.state.data as StageState | undefined;
    if (next === undefined || next === snapshot.state) return;
    if (mergingTelemetry) publish({ ...snapshot, state: next });
    else adoptState(next);
  });
}


/** Write the state where it is kept; the watch above takes it from there. */
const keep = (next: StageState): void => void cache.setQueryData(STAGE_STATE_KEY, next);

function publish(next: UseStageStateResult): void {
  snapshot = next;
  for (const notify of [...subscribers]) notify();
}

/**
 * Take a full StageState, whoever wrote it to the cache, as the truth.
 *
 * `setDisplayHourCycle` and `setDisplayTimeZone` are called HERE, before the first render that could show
 * a clock, because every surface (operator app and stage display alike) hydrates
 * through this hook: there is exactly one place to keep in sync. With the shared
 * store that is now literally one call per state rather than one per consumer,
 * and it stays in step with the state that carries it — so a toggle in Advanced
 * reaches every open surface on the same broadcast that re-renders them.
 *
 * `applyAccentVar` moved here from a per-consumer effect for the same reason,
 * and the rule it was written for still holds: it is applied ONLY from a
 * hydrated state. A null accent on a real state is the operator choosing no
 * brand colour and must clear the override; a consumer that has not loaded yet
 * must never clear it, which is what made opening a colour picker flash every
 * accent-coloured thing on the page. Reaching it only from here makes that
 * structural — there is no unhydrated state left to apply from.
 */
function adoptState(next: StageState): void {
  setDisplayHourCycle(next.hourCycle);
  setDisplayTimeZone(next);
  applyAccentVar(next.accentColor);
  // The tab icon follows the custom icon, else the uploaded logo, from a hydrated
  // state only, for the accent's reason: a consumer that has not loaded yet must
  // not reset it.
  applyFavicon(
    next.appLogo,
    next.appLogoMonochrome,
    next.appIconArt ? { art: next.appIconArt, background: next.appIconTabBackground } : null,
  );
  publish({ state: readableViews(next), isLoading: false, error: null });
}

/**
 * The state with every view's layout objects as a renderer can draw them: an
 * entry the server holds that is not a layout object (a hand-edited or restored
 * views.json: `null`, or an object with no config) is left out here, once, so
 * no surface, embed or editor meets it. The server keeps it in the file. The
 * same object back when there was nothing to leave out.
 */
export function readableViews(state: StageState): StageState {
  if (!Array.isArray(state.views)) return state;
  let changed = false;
  const views = state.views.map((v) => {
    const objects: unknown = v?.layout?.objects;
    if (!Array.isArray(objects)) return v;
    const readable = readableObjects(objects);
    if (readable === objects) return v;
    changed = true;
    return { ...v, layout: { ...v.layout!, objects: readable } };
  });
  return changed ? { ...state, views } : state;
}

/**
 * Read the whole state again. Resolves true when it is in (or a newer push kept
 * it out), false when the read failed. Never rejects. A read already out began
 * before whatever write asked for this one and may answer with the state before
 * it, so this waits for that read and then reads again; reloads asked for while
 * it waits share the one read after it. A failure
 * with a state already in hand leaves it on screen and says so on /log: a write
 * asking for a fresh copy is no reason to blank a console that has one. With
 * none, it is handed to the consumers as `error`.
 */
export function reloadStageState(): Promise<boolean> {
  // Not started: the read start() sends goes out now, after the write.
  if (!started) {
    start();
    return hydrating!;
  }
  if (!hydrating) return hydrate(true);
  return (rereadQueued ??= hydrating!.then(() => {
    rereadQueued = null;
    return hydrate(true);
  }));
}

function hydrate(reread = false): Promise<boolean> {
  if (hydrating) return hydrating;
  rereading = reread;
  broadcastSinceHydrateStarted = false;
  hydrating = invoke<StageState>("stage:getState")
    .then((s: StageState) => {
      hydrating = null;
      rereading = false;
      // A broadcast that landed while this was in flight is NEWER than what the
      // fetch is carrying. Keep it, and just retire the loading flag.
      if (broadcastSinceHydrateStarted) {
        if (snapshot.isLoading) publish({ ...snapshot, isLoading: false });
        return true;
      }
      keep(s);
      return true;
    })
    .catch((err: unknown) => {
      hydrating = null;
      const reread = rereading;
      rereading = false;
      // Same rule as the success arm, and for a worse reason. api.ts replays the
      // hello-burst frame of every hydrated channel to a late subscriber, so on a
      // normal page load a GOOD `stage:state-changed` lands while this read is
      // still in flight. If the read then rejects — apiFetch's 15s cap on a
      // loaded Pi, a transient 5xx, a wifi blip — stamping `error` over live
      // state blanks the surface: resolveScreen() checks `error` BEFORE `state`,
      // so every routed screen draws "Could not load stage state" while holding
      // the truth. And nothing clears it: the retry in `subscribe` is gated on
      // there being no state, and the channel is change-driven, so in a quiet
      // building the next frame is hours away. The broadcast is newer than what
      // this read was carrying either way — keep it, and just retire `isLoading`.
      //
      // Still reported, never swallowed — the two outcomes just log differently,
      // because they are different mornings: one is a wall that is fine and a
      // read that is not, the other is a wall with nothing on it.
      if (broadcastSinceHydrateStarted) {
        console.warn("[useStageState] hydrate failed; keeping the newer broadcast", err);
        if (snapshot.isLoading) publish({ ...snapshot, isLoading: false });
        return true;
      }
      // Handed to every consumer as `error`, and a consumer mounting later
      // retries (see `subscribe`), so a server that was down at page load does
      // not blank the wall for ever.
      if (reread && snapshot.state) {
        logReadFailure("stage", "the stage state again", err);
        return false;
      }
      console.error("[useStageState] hydrate error", err);
      publish({ state: snapshot.state, isLoading: false, error: errorMessage(err) });
      return false;
    });
  return hydrating;
}

function start(): void {
  if (started) return;
  started = true;

  unsubscribers.push(
    onNotification("stage:state-changed", (payload: unknown) => {
      broadcastSinceHydrateStarted = true;
      keep(payload as StageState);
    }),
  );

  // On the public ServiceCue page the Worker names a doc on `publish:docs` when it is removed, and the
  // state is one: read it again, so a page that was told to forget it does not go on showing the last one.
  unsubscribers.push(
    onNotification(DOCS_CHANNEL, (payload: unknown) => {
      const keys = (payload as Partial<DocsFrameData> | null)?.keys;
      if (Array.isArray(keys) && keys.includes("state")) void hydrate();
    }),
  );

  // Volatile per-slot telemetry (RF, battery, audio level) arrives on its own
  // channel so a meter twitch does not re-send the whole state document. Merged
  // back onto the slots here, where every component already looks for it — once,
  // rather than once per mounted consumer.
  unsubscribers.push(
    onNotification("slots:devices", (payload: unknown) => {
      const prev = snapshot.state;
      if (!prev) return;
      const next = applyDeviceTelemetry(prev, payload as Record<string, SlotDevice>);
      // applyDeviceTelemetry returns the same object when nothing moved, which
      // is what keeps a no-op push from re-rendering every display.
      if (next === prev) return;
      mergingTelemetry = true;
      try {
        keep(next);
      } finally {
        mergingTelemetry = false;
      }
    }),
  );

  void hydrate();
}

function subscribe(notify: () => void): () => void {
  subscribers.add(notify);
  start();
  // A hydrate that failed left every consumer with an error and no state. A new
  // consumer arriving is the cheapest honest moment to try again — at worst that
  // is the old per-mount fetch, and only while the state is still missing.
  if (!hydrating && snapshot.error && !snapshot.state) void hydrate();
  return () => {
    subscribers.delete(notify);
  };
}

const getSnapshot = (): UseStageStateResult => snapshot;

/** Test seam — drops the shared cache so cases cannot contaminate each other. */
export function __resetForTests(): void {
  for (const off of unsubscribers) off();
  unsubscribers = [];
  subscribers.clear();
  snapshot = { state: null, isLoading: true, error: null };
  started = false;
  hydrating = null;
  rereading = false;
  rereadQueued = null;
  broadcastSinceHydrateStarted = false;
  // The page's client stays the one the state is kept in, as it would for the
  // life of a page; only what it held is dropped.
  cache.removeQueries({ queryKey: STAGE_STATE_KEY });
}

/**
 * Hydrate the full StageState from the backend and keep it live.
 *
 * Fetched once for the whole page via `stage:getState`, then kept current from
 * `stage:state-changed` broadcasts. Shared by the kiosk StageView, the operator
 * shell and the display-picker landing page so all of them stay in sync — and,
 * because the cache is module-level, so that a page holding many of them pays
 * for one state rather than one each.
 *
 * `isLoading` is true only until the FIRST answer arrives, and that is a fact
 * about the page rather than about the consumer: a consumer mounting after the
 * state is in hand reads it immediately with `isLoading` false, because there is
 * nothing left to wait for. An error counts as an answer — a consumer mounting
 * while `error` is set sees the error rather than a spinner, and its arrival
 * quietly triggers one retry.
 */
export function useStageState(): UseStageStateResult {
  const { state, isLoading, error } = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // Auto-reload after an update — including for an installed Home-Screen PWA.
  // The server stamps the version the page was built at into the served HTML
  // (window.__APP_VERSION__) and reports the live version over SSE ("server:hello")
  // and at /api/version. If a page's stamped version differs from the live one it
  // is running a stale (cached) shell, so it reloads to pull the new assets — no
  // manual refresh, no re-adding to the Home Screen. Re-checked on foreground so a
  // PWA opened after a deploy self-heals on relaunch. Falls back to detecting a
  // change while open for pre-stamp shells (which have no __APP_VERSION__).
  //
  // Left PER CONSUMER, unlike the state above, because it opens by reading
  // `window.location.pathname` at mount: hoisting it into the module would
  // freeze that answer at whichever surface on the page mounted first, and
  // getting it wrong reloads the settings console out from under an operator
  // mid-edit. The duplication costs a listener per consumer and nothing else.
  useEffect(() => {
    const path = window.location.pathname;
    // The settings console (+ its live-preview iframes) must not reload out from
    // under an operator mid-edit; only the display / volunteer surfaces self-reload.
    if (isPreviewSlug(currentSlug(path)) || path.startsWith("/settings")) return;
    const own = (window as unknown as { __APP_VERSION__?: string }).__APP_VERSION__ ?? null;
    let reloading = false;
    let seen: string | null = null;
    const reload = () => {
      if (reloading) return;
      reloading = true;
      // Small random delay so a wall of displays doesn't reload in lockstep.
      setTimeout(() => window.location.reload(), 250 + Math.random() * 1000);
    };
    const check = (v: string | null) => {
      if (!v || v === "unknown") return;
      if (own) {
        if (v !== own) reload();
      } else if (seen === null) {
        seen = v;
      } else if (v !== seen) {
        reload();
      }
    };
    const off = onNotification("server:hello", (payload: unknown) => check((payload as { version?: string } | null)?.version ?? null));
    const onVisible = () => {
      if (document.visibilityState !== "visible" || !own) return;
      fetch("/api/version")
        .then((r) => r.json())
        .then((d: { version?: string }) => check(d?.version ?? null))
        .catch(() => {});
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      off();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  return { state, isLoading, error };
}

/**
 * Whether Planning Center is connected, for a screen that reads what it backs:
 * true, false, or null while the stage state is on its way.
 *
 * Not connected is a state, not a failure, so while this is false those reads
 * are not made and the screen says to connect it: without credentials the
 * service types answer 400 and the rest answer empty (STYLE_GUIDE, "Not
 * connected is a state"). A stage state that could not be read counts as
 * connected — the reads are tried and say for themselves whether they fail,
 * rather than the screen waiting for ever on a state that is not coming.
 */
export function pcoConnected(state: StageState | null, error: string | null): boolean | null {
  if (state) return !!state.pcoConfigured;
  return error ? true : null;
}
