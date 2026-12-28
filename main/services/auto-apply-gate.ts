// A scheduled update held for a service window or a live service stays owed and
// applies at the first clear check. Outside a window, a Planning Center outage
// alone cannot hold it indefinitely. The operator's Update now uses its own gate.

import type { AutoUpdateSettings } from "../types/stage.js";
import type { AutoApplyBlocked } from "../types/state.js";
import { isUpdateMode } from "../types/state.js";
import { addZonedDays, zonedParts, type TimeZone, type ZonedParts } from "./app-timezone.js";

export interface AutoApplyInput {
  cfg: AutoUpdateSettings;
  behind: number;
  updating: boolean;
  /** A service is under way, or its state is not known (service-activity.ts restartLock). */
  serviceLive: boolean;
  /** When the cached service window open now closes, or null outside one. */
  windowUntil: number | null;
  /** An earlier scheduled hour was declined for a window or a service under way, and nothing has applied since. */
  owed: boolean;
  /** Why the schedule may not apply the release on offer (UpdateStatus.autoApplyBlocked,
   *  decided by Updater.autoApplyRefusal), or null when it may. */
  blocked: AutoApplyBlocked | null;
  /** `now` in the app's time zone. */
  now: Pick<ZonedParts, "weekday" | "hour">;
}

/** "window": the scheduled hour, or an owed update, fell inside a service window.
 *  "held": the updater cannot positively read that the release has not failed or been
 *  left unfinished here (`blocked` says why). Those two and "live" are the declines
 *  worth a log line; the rest are the schedule doing its job. `late`: an owed update
 *  applying outside its scheduled hour. */
export type AutoApplyDecision =
  | { apply: true; late?: true }
  | { apply: false; why: "off" | "schedule" | "live" | "window" }
  | { apply: false; why: "held"; blocked: AutoApplyBlocked };

export function autoApplyDecision(input: AutoApplyInput): AutoApplyDecision {
  const { cfg, now } = input;
  if (cfg.mode === "manual" || input.behind <= 0 || input.updating) return { apply: false, why: "off" };
  const scheduled = (cfg.dayOfWeek == null || now.weekday === cfg.dayOfWeek) && now.hour === cfg.hour;
  if (!scheduled && !input.owed) return { apply: false, why: "schedule" };
  // The auto-apply invariant (Updater.autoApplyRefusal): only what is positively known
  // not to have failed or been left unfinished here is applied.
  if (input.blocked) return { apply: false, why: "held", blocked: input.blocked };
  if (input.serviceLive) return { apply: false, why: "live" };
  if (input.windowUntil !== null) return { apply: false, why: "window" };
  return scheduled ? { apply: true } : { apply: true, late: true };
}

/**
 * The scheduled hours from `fromMs` up to `toMs`: each instant that is the top of
 * `cfg.hour`, on `cfg.dayOfWeek` (or any day), in `tz`. Stepped by fifteen minutes,
 * so a zone a half or three quarters of an hour off UTC lands on its own hour.
 */
export function scheduledTimes(cfg: AutoUpdateSettings, fromMs: number, toMs: number, tz?: TimeZone): number[] {
  const step = 15 * 60_000;
  const out: number[] = [];
  for (let t = Math.ceil(fromMs / step) * step; t < toMs; t += step) {
    const p = zonedParts(t, tz);
    if (p.minute === 0 && p.hour === cfg.hour && (cfg.dayOfWeek == null || p.weekday === cfg.dayOfWeek)) out.push(t);
  }
  return out;
}

/**
 * The scheduled hours in the coming week: from `nowMs` up to the same clock time
 * seven civil days on, in `tz`. A weekly schedule is set in the app zone, so its
 * week is the zone's: 168 hours is an hour short across a fall-back change, and
 * for the hour after each scheduled time next week's fell off the end.
 */
export function scheduledTimesThisWeek(cfg: AutoUpdateSettings, nowMs: number, tz?: TimeZone): number[] {
  return scheduledTimes(cfg, nowMs, addZonedDays(nowMs, 7, tz), tz);
}

/**
 * Read the persisted auto-update settings, migrating the pre-mode boolean.
 * `enabled: true` meant "apply and restart in the window", which is auto-full;
 * `false`/absent meant nothing automatic at all, which is manual.
 * Where the restart cannot be held, auto-install reads as auto-full: the install
 * restarts the server there, so that is what it does.
 */
export function migrateAutoUpdate(saved: unknown, canDeferRestart = true): AutoUpdateSettings {
  const o = (saved ?? {}) as Partial<AutoUpdateSettings> & { enabled?: boolean };
  const mode: AutoUpdateSettings["mode"] =
    isUpdateMode(o.mode)
      ? o.mode
      : o.enabled === true
        ? "auto-full"
        : "manual";
  return {
    mode: mode === "auto-install" && !canDeferRestart ? "auto-full" : mode,
    dayOfWeek: typeof o.dayOfWeek === "number" ? o.dayOfWeek : null,
    hour: typeof o.hour === "number" ? o.hour : 3,
  };
}
