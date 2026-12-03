// The SSE channels the server re-sends on every connect, as a snapshot of
// current state ("the hello burst").
//
// Its own module because BOTH the page and the shared SSE worker need it, and the
// worker cannot import api.ts: that module touches `document` and `localStorage`
// at module scope, neither of which exists in a worker, and it also references
// the worker itself — so importing it there would be circular as well as broken.
// Its one import is of types only, so nothing from main/ is bundled with it: the
// public ServiceCue page shares api.ts and with it this module.

import type { ATTENDANCE_REMOVED_CHANNEL, TIMELINE_REMOVED_CHANNEL } from "../../main/types/history";

/**
 * Channels whose last payload is worth caching and replaying to a subscriber that
 * mounted after the burst went past.
 *
 * These are STATE, not events: "the current plan", "the current SPL", "is OBS
 * recording". A subscriber that misses one shows nothing until the value happens
 * to change, which on a quiet channel can be many minutes — a countdown that is
 * simply blank on a display someone just opened.
 */
// `update:notice` is deliberately NOT here. It is an EVENT — "a new version
// appeared" — and replaying it on every connect would toast on every page load,
// which is the hounding the once-per-version rule exists to prevent. The fact
// that survives is stored server-side as `announcedTag`, not replayed.
//
// Nor are `qsys:values` and `qsys:meters:*`. They carry changes, not a snapshot:
// a replayed frame would be one old change, shown as current. A Q-SYS panel reads
// where everything stands from GET /api/qsys/values (renderer/main/qsys/use-qsys-values.ts).
export const HYDRATED_CHANNELS = [
  "server:hello",
  "stage:state-changed",
  "pco:live",
  "propresenter:status",
  "propresenter:instances",
  "spl:metrics",
  "spl:history",
  "attendance:history",
  "service-timeline:history",
  "baptism:state",
  "obs:status",
  "reaper:status",
  // PVP broadcasts only when a layer changes, and a workspace holding one still
  // between services changes nothing for hours — so a display opened in that
  // window would show dashes indefinitely without a hydrate.
  "pvp:status",
  // Scores are STATE, not events. A display opened mid-game must show the score
  // it is already at, not sit blank until somebody happens to score again.
  "scores:status",
  "resi:status",
  "youtube:status",
  "update:status",
  "osc:feedback",
  "companion:signals",
  "people:count",
  "displays:presence",
  // The month grid. Bookings change a couple of times a week, so a display that
  // subscribed after the burst would show an empty calendar for days.
  "calendar:grid",
  // Wireless telemetry. A pack in a drawer reports the same numbers for days, so
  // "broadcast on change" leaves a late subscriber blank indefinitely — exactly
  // the case this list exists for.
  "wireless:channels",
  // Charger bays: the same reasoning, for a pack sitting in a charger.
  "wireless:chargers",
  // Feeds are STATE, and rarely change mid-service — a display or the Video
  // feeds page opened after the burst would show nothing until an operator
  // happened to edit a feed.
  "video:state",
  // Camera checks for pulled feeds: results, not events, so a page opened
  // after the last answer is served the latest one at once.
  "video:probe",
  // The day's stage messages and their groups. State, not an event: a screen
  // that connects while an alert is running must show it, and a thread that
  // changes only when somebody sends would otherwise leave it blank until then.
  "messages:state",
  // Snoozes are a decision about this week, made once and standing until a
  // service starts: a Home opened Thursday must show Tuesday's snooze as one.
  "home:snoozes",
  // The slot boards' write sequence. The Mic slots page reads it as a position,
  // not an instruction: a frame that is not the next one says a change was
  // missed, and the page re-reads every board.
  "boards:changed",
  // The metric the Trends card plots under Sound: chosen once and standing, so
  // a card opened after the last change must still show it.
  "trends:prefs",
  // The ServiceCue layouts and roles' write sequence. A page that read them reads
  // them again on a frame, so the replay is never the news: it is what a page
  // mounting into an open stream is handed, and it has just read for itself.
  "servicecue:lists",
] as const;

export const HYDRATED_SET: ReadonlySet<string> = new Set<string>(HYDRATED_CHANNELS);

/**
 * Event channels that say a record is gone, by the hydrated channel whose
 * cached frame they can make stale. Not hydrated themselves: a removal is an
 * event. But the last frame of the channel they speak for IS replayed, so a
 * cache that kept the removed record's frame would hand it to the next
 * subscriber as current, and a History page opened later would list it again.
 * Every replay cache (api.ts's and the shared worker's) drops the cached frame
 * when a removal names its key, and every tab asks for the removal channel
 * while it holds the hydrated one, so the removal reaches the cache whoever is
 * listening.
 */
// Keyed by the server's constants' types, so a misspelt channel on either side
// does not compile.
export const REMOVAL_CHANNELS: ReadonlyMap<string, (typeof HYDRATED_CHANNELS)[number]> = new Map<
  typeof ATTENDANCE_REMOVED_CHANNEL | typeof TIMELINE_REMOVED_CHANNEL,
  (typeof HYDRATED_CHANNELS)[number]
>([
  ["attendance:removed", "attendance:history"],
  ["service-timeline:removed", "service-timeline:history"],
]);

const removalOf: ReadonlyMap<string, string> = new Map([...REMOVAL_CHANNELS].map(([removal, hydrated]) => [hydrated, removal]));

/** Does a removal channel clear this channel's cached frame? */
export function hasRemovalChannel(channel: string): boolean {
  return removalOf.has(channel);
}

/**
 * The channels to ask the server for: `channels`, and the removal channel of
 * each held channel and of each `cached` one. A cached frame needs its removal
 * after its last reader goes, since it is still replayed to the next.
 */
export function withRemovalChannels(channels: Iterable<string>, cached: Iterable<string> = []): string[] {
  const out = new Set(channels);
  for (const c of [...out, ...cached]) {
    const removal = removalOf.get(c);
    if (removal) out.add(removal);
  }
  return [...out];
}

/**
 * The hydrated channel whose cached frame `payload` on `channel` removes, or
 * null: a removal naming the key of the frame `cached` returns for that
 * channel. Only that key: a removal of another record leaves the frame.
 */
export function staleByRemoval(channel: string, payload: unknown, cached: (hydrated: string) => unknown): string | null {
  const hydrated = REMOVAL_CHANNELS.get(channel);
  if (!hydrated) return null;
  const key = (payload as { serviceKey?: unknown } | null)?.serviceKey;
  if (typeof key !== "string") return null;
  return (cached(hydrated) as { serviceKey?: unknown } | null | undefined)?.serviceKey === key ? hydrated : null;
}
