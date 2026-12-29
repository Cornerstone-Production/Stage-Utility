// pco-live.ts — Planning Center's Live side: the live timer reading, stepping Live, and a
// plan's times with the choice of which service time is the relevant one.

import type { PcoLiveDTO, PlanItemDTO } from "../types/stage.js";
import { scheduleItems } from "./automation-item-schedule.js";
import { formatHms, formatSignedHms } from "./duration-format.js";
import { errorMessage } from "./errors.js";
import { pcoHttp, pcoUrlFrom, type PcoAccount, type PcoNode } from "./pco-http.js";
import { pcoId, pcoSegment, pcoUrl } from "./pco-path.js";
import { isServiceEndHeader, isServiceStartHeader } from "./pco-plan-markers.js";
import { HELD, pcoServicesApi } from "./pco-services-api.js";
import { projectedEndShiftSec } from "./projected-end-shift.js";
import { RepeatLog } from "./repeat-log.js";
import { scrub } from "./scrub.js";

// Which of a plan's service times is the relevant one?
//
// The answer feeds the pre-service countdown AND the `serviceTimeId` in every
// recorder's key, so getting it wrong does not just mis-target a clock: it files
// one service's recording under another's.
//
// PCO sets `ends_at` only when a plan time was given a length, and plenty are
// entered without one. The original test treated a missing end as "still
// upcoming", which never went false — so with two end-less times the ascending
// sort returned the earlier one all day, and the 11am service was recorded into
// the 9am's record.
//
// With no end time there is no direct signal that a service is over. There is an
// indirect one: a later service has begun. An end-less time is therefore finished
// once any later-starting time has started. Where ends_at IS set it is used as
// before and stays more precise — the gap between one service ending and the next
// beginning belongs to the next.

/** Just the fields this decision needs. */
export interface PickableTime {
  startsAt: string;
  endsAt?: string | null;
}

export function pickServiceTime<T extends PickableTime>(all: T[], nowMs: number = Date.now()): T | null {
  const startOf = (t: T): number => Date.parse(t.startsAt);
  // A time whose start does not parse has nothing to count down to and nothing to
  // key a recording by, and its NaN breaks the sort below, so it could come out
  // first. It is skipped, which also keeps it from ruling a real service out.
  const services = all.filter((t) => Number.isFinite(startOf(t)));

  const finished = (t: T): boolean => {
    if (t.endsAt) {
      const end = Date.parse(t.endsAt);
      if (Number.isFinite(end)) return end <= nowMs;
    }
    const start = startOf(t);
    return services.some((o) => o !== t && startOf(o) > start && startOf(o) <= nowMs);
  };

  const upcoming = services.filter((t) => !finished(t)).sort((a, b) => startOf(a) - startOf(b))[0];
  // Everything is over — the last one is the service that just happened, which is
  // what the taper and the history record still belong to.
  return upcoming ?? services.slice().sort((a, b) => startOf(b) - startOf(a))[0] ?? null;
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

/** What the countdown counts to before a service: the plan's first item, or the service time. */
export type CountdownTarget = "plan-start" | "service-time";

/** One live reading of an item's length, and the two PCO values it was made of. */
interface LiveLengthReading {
  itemId: string;
  liveStartAt: string;
  lengthSec: number | null;
  /** The rundown's Item.length. */
  planLen: number;
  /** Live's ItemTime length_offset, in seconds. */
  offset: number;
}

class PcoLive {
  private countdownTarget: CountdownTarget = "plan-start";

  setCountdownTarget(target: CountdownTarget): void {
    this.countdownTarget = target;
  }

  /** One-shot: log the Live session's available actions the first time we drive it. */
  private static loggedLiveActions = false;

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
   * Advance / rewind the PCO Services Live controller — the same "go to next /
   * previous item" actions as PCO's own live timer. Resolves the singleton live
   * controller id for the plan, then POSTs the action. Requires the connected
   * account to be a live controller (PCO returns 4xx otherwise — surfaced to the UI).
   */
  async controlLive(serviceTypeId: string, planId: string, direction: "next" | "previous", acct = pcoHttp.account()): Promise<void> {
    const json = await pcoHttp.request(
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
    if (!PcoLive.loggedLiveActions) {
      PcoLive.loggedLiveActions = true;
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
    await pcoHttp.postAction(url, acct);
  }

  /** Scheduled service start times for a plan (ISO), earliest first — the
   *  time_type=service plan_times. Anchors the ServiceCue projected clock. */
  async listPlanServiceTimes(serviceTypeId: string, planId: string, acct = pcoHttp.account()): Promise<string[]> {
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
    acct = pcoHttp.account(),
  ): Promise<{ type: string; startsAt: string; endsAt: string | null }[]> {
    const times = await this.getPlanTimes(serviceTypeId, planId, acct);
    return times
      .filter((t) => t.timeType === "service" || t.timeType === "rehearsal")
      .map((t) => ({ type: t.timeType, startsAt: t.startsAt, endsAt: t.endsAt }));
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
  async getLive(serviceTypeId: string, planId: string, acct = pcoHttp.account()): Promise<PcoLiveDTO> {
    const json = await pcoHttp.request(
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
    const serviceTime = pickServiceTime(planTimes.filter((t) => t.timeType === "service"));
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
      pcoServicesApi.listPlanItems(serviceTypeId, planId, acct),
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
      // length_offset is in MILLISECONDS, unlike every other PCO length, and PCO's
      // docs give no unit: 4:03 added in Live arrives as 243000.
      const offset =
        typeof it.attributes.length_offset === "number" ? Math.round(it.attributes.length_offset / 1000) : 0;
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
    // A failed read throws (held, see HELD), and each caller says what it does
    // without the times: the reconnect windows run their own gap check, and a rundown
    // keeps the times it last read.
    return pcoServicesApi.reads.read(`plan-times:${acct.appId}:${planId}`, async () => {
      const json = await pcoHttp.request(url, acct);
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
    }, HELD);
  }

  /** The current plan's service END time (ISO) — used by auto-mode rollover. */
  async getServiceEnd(serviceTypeId: string, planId: string, acct = pcoHttp.account()): Promise<string | null> {
    const chosen = pickServiceTime((await this.getPlanTimes(serviceTypeId, planId, acct)).filter((t) => t.timeType === "service"));
    return chosen?.endsAt ?? null;
  }
}

export const pcoLive = new PcoLive();
