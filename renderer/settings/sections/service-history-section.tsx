import { errorMessage } from "@main/services/errors";
import type { MERGE_STOPPED_PART_WAY as MergeStoppedPartWayCode, RebuildOutcome } from "@main/services/history-edit";
import { ATTENDANCE_REMOVED_CHANNEL, TIMELINE_REMOVED_CHANNEL, type HistoryRecordRemoved } from "@main/types/history";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "@tanstack/react-router";
import { linkBaptisms, baptismStats } from "../../lib/link-baptisms";
import { cn } from "../../lib/cn";
import { Checkbox } from "../../components/ui/checkbox";
import { Tooltip } from "../../components/ui/tooltip";
import { useResyncOn } from "@renderer/lib/use-resync-on";
import { useStageState } from "../../main/use-stage-state";
import { ClockIcon, ChevronRightIcon, DownloadIcon, DropletIcon } from "lucide-react";

import { applyReplyUnlessPushed, invoke, onNotification, type ApiError } from "../../lib/api";
import { logReadFailure, logToServer } from "../../lib/client-log";
import { logFailure, reportEditFailure } from "../../lib/report-failure";
import { useFailedReads } from "../../lib/use-failed-reads";
import { ATTENDANCE_CHANNELS, SPL_CHANNELS, TIMELINE_CHANNELS, upsertByServiceKey, useHistoryLists, useLiveList, type LiveList } from "../../lib/use-history-lists";
import { useLatestRef } from "../../lib/use-latest-ref";
import { useStreamReturn } from "../../lib/use-stream-return";
import { useServerNow } from "@renderer/lib/server-clock";
import { Popover as PopoverPrimitive } from "radix-ui";

import { confirm, EmptyState, ErrorNote, Skeleton, SkeletonRows, Button, toast, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui";
import { copyReport } from "../../lib/copy-report";
import { prefersReducedMotion } from "../../lib/reduced-motion";
import { HistoryCalendar } from "../../components/history-calendar";
import { AppLink } from "../../app/app-link";
import { AttendanceDetail, averageOccupancy } from "./attendance-history-section";
import { SplDetail, usePlot } from "./spl-history-section";
import { usePlotPrefs, type PlotPrefs } from "./sound-plot";
import { effectiveSoundMetric, peakOn, soundMetricOptions } from "./history-trends/sound-metric";
import { useTrendsPrefs } from "./history-trends/use-trends-prefs";
import { AllServicesLink, RecordingDot, RecordingPill, ServiceHeader, SERVICE_SECTIONS, markSoundUnavailable, overrunStats, recordingName, serviceRowFigures } from "./history-service-header";
import { mergeStoppedSentence } from "@main/services/merge-stopped-words";
import { StatStrip, type StatFigure } from "./history-chart";
import { HistorySessionChart } from "./baptisms/session-chart";
import { sessionWindow, clipToSession, planLaneItems } from "./baptisms/session-lane";
import { reloadOnBaptismChange } from "./baptisms/reload-on-baptism-change";
import { TrendsCard } from "./history-trends/trends-card";
import { useHistoryShown, type RowSpl } from "./history-shown";
import { dayStartMs, trendClock, type TrendClock, type TrendRecording } from "./history-trends/trends";
import { appZoneOf } from "../../lib/app-zone";
import { fromZonedTimeInput, toZonedTimeInput } from "../../lib/zoned-time-input";
import { hostTimeZone, type TimeZone } from "@main/services/app-timezone";
import {
  summarize,
  fmtDur,
  fmtDelta,
  fmtTime,

  isCountedItem,
} from "./overview-data";
import { plural } from "@main/services/plural";
import { QUIET_LINK } from "../../lib/link-classes";
import { formatDate } from "../../lib/clock-format";

/** The `code` of a merge that stopped part-way (history-edit.ts); typed from it, so a rename there breaks this. */
const MERGE_STOPPED_PART_WAY: typeof MergeStoppedPartWayCode = "merge-stopped-part-way";

/** When a recording was planned to start, as the merge picker shows it beside its name. */
function startsAt(tl: Pick<ServiceTimeline, "serviceTimeStartsAt" | "startedAt">): string {
  return fmtTime(tl.serviceTimeStartsAt ?? tl.startedAt);
}

/** One item's corrected times as they are sent: absent keeps what the server holds, null puts the recorded time back. */
interface ItemTimesSent {
  startedAt?: string | null;
  endedAt?: string | null;
}

const isKindList = (v: unknown): v is string[] => Array.isArray(v) && v.every((k) => typeof k === "string");

/**
 * A merge stopped part-way, told with the names this page shows for the two
 * recordings (the merge picker's, its time added when both have one name), in
 * the server's own words (mergeStoppedSentence), then the reply's cause. The
 * server's sentence, keys and all, when either recording is not in `list` or
 * the reply is not one this page can read.
 */
export function mergeStoppedNotice(err: ApiError, list: readonly ServiceTimeline[] | null, from: string, into: string): string {
  const body = err.body ?? {};
  const [a, t] = [from, into].map((key) => list?.find((s) => s.serviceKey === key));
  const { moved, inBoth, notMoved, cause } = body;
  if (!a || !t || !isKindList(moved) || !isKindList(inBoth) || !isKindList(notMoved) || typeof cause !== "string") return errorMessage(err);
  let [aName, tName] = [recordingName(a), recordingName(t)];
  if (aName === tName && startsAt(a) && startsAt(t)) [aName, tName] = [`${aName} · ${startsAt(a)}`, `${tName} · ${startsAt(t)}`];
  const said = mergeStoppedSentence(aName, tName, { moved, inBoth, notMoved });
  return said ? `${said} ${cause}` : errorMessage(err);
}

/** An instant's date, on the app's calendar: it sits beside fmtTime's reading of the same instant. */
function fmtDate(iso: string): string {
  return formatDate(iso, { weekday: "short", month: "short", day: "numeric", year: "numeric" }) || iso;
}
function fmtDay(day: string): string {
  const d = new Date(`${day}T00:00:00`);
  if (Number.isNaN(d.getTime())) return day;
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
}

/**
 * A row's surface, now that the list is a CARD.
 *
 * Recessed, not another `su-card`. Inside a card, a card inside a card flattens the nesting instead, and the
 * recessed fill is what the Stat tiles and the time editor already use for the
 * same reason. Both row shapes — the normal one and the arrival-only one — read
 * it, so they cannot drift apart.
 *
 * ROW_SHELL is the part that takes up room: the border and the right padding.
 * The heading row wears it too, invisibly, so its grid is exactly as wide as a
 * row's; without it every heading sat 7px right of its figures.
 */
const ROW_SHELL = "flex items-center gap-1 border pr-1.5";
const ROW_SURFACE = `${ROW_SHELL} rounded-lg border-line bg-fill/40 transition-colors hover:bg-fill`;

/**
 * The grid every row in the Recorded services list shares WITH ITS HEADER.
 *
 * One string, used by both, because the header only means anything if it sits
 * over the columns it names. Two declarations of the same track list is how a
 * heading ends up one column left of its figures.
 *
 * Keyed to the LIST CARD's width (`@container` on it), not the viewport's. The
 * card shares the page with the rail and the calendar, so a window well past
 * any viewport breakpoint can still leave it too narrow for seven tracks: the
 * fixed ones then ran off the card and scrolled the page sideways, and SERVICE
 * resolved to nothing. The full grid needs 46rem of card; narrower, a row wraps
 * — WHEN, SERVICE and the chevron on one line, the four figures on the next,
 * each with its caption under it, top-aligned so a caption that wraps does not
 * drop its value below the others — and the heading row, which only means
 * anything over the full grid, is hidden. ROW_PLACE carries the placement.
 */
const ROW_GRID =
  "grid grid-cols-[repeat(4,minmax(0,1fr))_16px] items-start gap-x-3 gap-y-2 "
  + "@min-[46rem]:grid-cols-[104px_minmax(0,1fr)_repeat(4,84px)_20px] @min-[46rem]:items-center @min-[46rem]:gap-y-0";

/** Where the SERVICE cell and the chevron sit in the wrapped row, undone for
 *  the full grid. Auto-placement does the rest: WHEN takes the first cell and
 *  the figures fill the second line. */
const ROW_PLACE = {
  service: "col-span-3 @min-[46rem]:col-span-1",
  chevron: "col-start-5 row-start-1 @min-[46rem]:col-start-auto @min-[46rem]:row-start-auto",
};

/**
 * The four figure columns, in order, with the heading each one carries.
 *
 * Keyed, not positional. `serviceRowFigures` drops `vs plan` on a live
 * recording and whenever the plan total is unknown, so taking the figures in
 * order slid Peak dB under the "VS PLAN" heading on exactly the rows an
 * operator is most likely to be looking at.
 *
 * `caption` is what goes UNDER the value when the figure has no `sub` of its
 * own. For the level it is the METRIC — "LAeq", "SPL A Fast" — because which
 * meter reading this is matters more on a row than repeating the heading above
 * it; `serviceRowFigures` labels it "Peak <metric>" (the metric alone when it
 * already says peak), and the heading has
 * already said "peak".
 */
const ROW_COLUMNS: {
  key: string;
  heading: string;
  color?: string;
  caption: (label?: string) => string;
}[] = [
  // IN ROOM, both times, because the app tracks two attendance numbers and
  // "Peak / peak" named neither of them. The value is `peakOccupancy` — the most
  // people in the room at once — and the other is `peakAttendance`, the
  // cumulative door count, which double-counts anyone who steps out and back.
  // The service page's header has had them the wrong way round once already and
  // its `attendance` KPI carries the note about it; this is the same number that
  // KPI shows, said in the words that tell it apart.
  { key: "attendance", heading: "In room", color: "var(--color-green-9)", caption: () => "peak in room" },
  { key: "actual", heading: "Ran", caption: (label) => label ?? "ran" },
  { key: "vs-plan", heading: "vs plan", caption: () => "vs plan" },
  { key: "level", heading: "Peak dB", caption: (label) => label?.replace(/^Peak\s+/i, "") ?? "dB" },
];

/** The column heading row, drawn once per day group. 10px uppercase, over the
 *  same tracks the rows use — see ROW_GRID. */
function ServiceRowHeader() {
  return (
    <div aria-hidden className={cn(ROW_SHELL, "border-transparent @max-[46rem]:hidden")}>
      <div
        data-row-header
        className={cn(ROW_GRID, "min-w-0 flex-1 px-3 pb-0.5 text-[10px] uppercase tracking-wider text-fg-subtle")}
      >
        <span>When</span>
        <span>Service</span>
        {ROW_COLUMNS.map((c) => (
          <span key={c.key}>{c.heading}</span>
        ))}
        <span />
      </div>
    </div>
  );
}

/** "September 2026" from a `YYYY-MM`. The list's header names the month the
 *  calendar beside it is showing, in the same words the calendar uses. */
function fmtMonth(ym: string | null): string {
  if (!ym) return "all dates";
  const d = new Date(`${ym}-01T00:00:00`);
  if (Number.isNaN(d.getTime())) return ym;
  return d.toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

/** The anchor a calendar day scrolls to. One definition, read by the element
 *  that carries the id and by the scroll that looks it up — two spellings is
 *  how a control that "works" scrolls to nothing. */
function dayGroupId(day: string): string {
  return `history-day-${day}`;
}

/** Half a day, in ms: where an End field's anchor sits after the start, so the
 *  end resolves to the first reading of that time after the service began. */
const HALF_DAY_MS = 12 * 3_600_000;

/** A row's identity in the edit-times form. An item can run twice in one record,
 *  so the id alone would stack two rows' fields on top of each other. */
function rowKey(it: ServiceTimelineItem): string {
  return `${it.itemId}:${it.sequence}`;
}

/** "recorded 11:22, edited to 2:00" — the durations, which is what the operator
 *  changed. Falls back to the stamps when either side is still open and there is
 *  no duration to compare.
 *
 *  Exported so a test can assert the string: a Radix tooltip's text is in the
 *  DOM only while it is open, and opening one needs a pointer jsdom has not got. */
export function editedTooltip(it: ServiceTimelineItem): string {
  const was = it.editedFrom;
  if (!was) return "";
  if (was.actualDurationSec != null && it.actualDurationSec != null) {
    return `recorded ${fmtDur(was.actualDurationSec)}, edited to ${fmtDur(it.actualDurationSec)}`;
  }
  const span = (start: string, end: string | null) => `${fmtTime(start)}–${end ? fmtTime(end) : "still running"}`;
  return `recorded ${span(was.startedAt, was.endedAt)}, edited to ${span(it.startedAt, it.endedAt)}`;
}

/** The keys of RebuildOutcome that are REPLACE-style legs (each a
 *  RebuiltRecord, reported by the generic done/left split below) —
 *  `failed` is a list, not a leg; `baptismDetail` is baptism's own extra
 *  detail, not a fifth leg; and `baptism` itself is reported SEPARATELY (see
 *  describeRebuild), because unlike the other three it is a MERGE, never a
 *  replace, with its own six-way split of what happened to each session;
 *  `gapRepair` is what the boot repair's rule did afterwards, said on its own. */
type RebuildLegName = Exclude<keyof RebuildOutcome, "failed" | "baptismDetail" | "baptism" | "gapRepair" | "itemTimeEditsRemoved">;

/**
 * The noun each REPLACE-style leg counts, in the order they are reported.
 *
 * Keyed by the REAL RebuildOutcome (imported from history-edit.ts, not
 * hand-mirrored — a second copy of this shape is exactly how it drifted
 * before: this file kept its own RebuiltRecord/RebuildOutcome interfaces with
 * a comment saying they mirrored the server's, and nothing enforced that they
 * still did). A `Record` over every leg means one added on the server and not
 * given a noun here is a missing-property error, not a runtime gap;
 * `Object.entries` preserves the object's own insertion order, so the order
 * below is also the order describeRebuild reports them in.
 */
const REBUILD_LEG_NOUNS: Record<RebuildLegName, string> = {
  timeline: "item timings",
  spl: "SPL items",
  attendance: "attendance samples",
};
const REBUILD_LEGS = Object.entries(REBUILD_LEG_NOUNS) as [RebuildLegName, string][];

/** The parenthetical naming WHY each of baptism's own left-alone sessions is
 *  left alone — a session left alone can be left alone for four different
 *  reasons (never matched, a store correction newer than the rows, a
 *  disagreement with the rows, or an unreadable finish time), and the
 *  operator needs to be able to tell them apart, not just see a bare "left
 *  alone: baptism sessions". Empty when nothing about baptism was left
 *  alone at all. */
function baptismLeftAloneBreakdown(d: NonNullable<RebuildOutcome["baptismDetail"]>): { total: number; text: string } {
  const parts: string[] = [];
  if (d.newer > 0) parts.push(`${d.newer} newer in the store`);
  if (d.disagreeing > 0) parts.push(`${d.disagreeing} disagreeing with the rows`);
  if (d.invalid > 0) parts.push(`${d.invalid} unreadable`);
  if (d.kept > 0) parts.push(`${d.kept} not in the raw rows`);
  return { total: d.newer + d.disagreeing + d.invalid + d.kept, text: parts.join(", ") };
}

/**
 * What a rebuild actually did, in a sentence.
 *
 * Says what was LEFT ALONE, not only what was derived. A bare count read as an
 * achievement even for a record the raw layer had nothing for — which is how a
 * rebuild that changed nothing once reported "Rebuilt: 12 items".
 *
 * Baptism is never folded into the generic done/left split above — it is a
 * MERGE, not a replace, with its own split of what happened to each session
 * — but its own leftovers (unlike the other three legs, which are only ever
 * ENTIRELY rebuilt or ENTIRELY left alone) can exist ALONGSIDE something it
 * DID write, in the same rebuild. Both halves still go through the SAME two
 * lists the other legs use — written sessions into `done`, left-alone ones
 * into the SAME outer `left` array normal legs push their own bare noun
 * into — so the sentence's own "left alone: ..." clause is built once, not
 * assembled from two different mechanisms that can each produce their own.
 * `full` is neither written nor left
 * alone — those new sessions were never added at all, so it gets its own
 * clause, mentioned only when it is nonzero.
 */
export function describeRebuild(out: RebuildOutcome): string {
  const done = REBUILD_LEGS.filter(([k]) => out[k].rebuilt).map(([k, noun]) => `${out[k].items} ${noun}`);
  const left = REBUILD_LEGS.filter(([k]) => !out[k].rebuilt && !out[k].missing).map(([, noun]) => noun);
  if (!out.baptism.missing && out.baptismDetail) {
    const d = out.baptismDetail;
    const { total: leftTotal, text: leftText } = baptismLeftAloneBreakdown(d);
    if (out.baptism.rebuilt) {
      const written: string[] = [];
      if (d.added > 0) written.push(`${d.added} added`);
      if (d.updated > 0) written.push(`${d.updated} updated`);
      done.push(`${out.baptism.items} baptism sessions` + (written.length ? `: ${written.join(", ")}` : ""));
      // Whatever this same leg did NOT write goes into the outer left-alone
      // list too, numbered (unlike its bare-noun siblings) since this is a
      // PARTIAL leftover alongside something the same rebuild DID write, not
      // the whole leg sitting untouched.
      if (leftTotal > 0) left.push(`${leftTotal} baptism sessions (${leftText})`);
    } else {
      left.push(leftTotal > 0 ? `baptism sessions (${leftText})` : "baptism sessions");
    }
  }
  const parts = [done.length ? `Rebuilt: ${done.join(", ")}` : "Nothing was rebuilt"];
  if (left.length) parts.push(`left alone: ${left.join(", ")}`);
  // A rebuild never evicts an existing session to make room (see
  // baptismStore.mergeRebuilt) — at the MAX_SESSIONS cap it simply stops
  // adding new baptism sessions, and says so, rather than silently
  // discarding them.
  if (out.baptismDetail && out.baptismDetail.full > 0) {
    parts.push(`the store is full, so ${out.baptismDetail.full} baptism sessions were not added`);
  }
  if (out.failed.length) parts.push(`could not save: ${out.failed.join(", ")}`);
  const gap = GAP_REPAIR_CLAUSE[out.gapRepair ?? "none"];
  if (gap) parts.push(gap);
  // A correction the rebuilt runs no longer take: how many, and where its times are.
  const removed = out.itemTimeEditsRemoved?.length ?? 0;
  if (removed > 0) {
    parts.push(
      `${removed} time correction${removed === 1 ? "" : "s"} no longer ${removed === 1 ? "fits" : "fit"} the rebuilt recording and ` +
        `${removed === 1 ? "was" : "were"} removed; ${removed === 1 ? "its" : "their"} times are in the server log`,
    );
  }
  return parts.join(" · ");
}

/** What the boot repair's rule did to an item length a boot-time close left
 *  out (see repairBootCloseGaps on the server), when it did anything. */
const GAP_REPAIR_CLAUSE: Record<NonNullable<RebuildOutcome["gapRepair"]>, string | null> = {
  none: null,
  repaired: "filled in the length a crash left out",
  left: "a length a crash left out stays unknown",
  waiting: "a length a crash left out is filled in at the next start, once the attendance records can be read",
  failed: "could not fill in the length a crash left out; tried again at the next start (see the log)",
};

/** A plain-text service report combining timing + attendance + audio + baptisms (shareable). */
export function buildReport(tl: ServiceTimeline, att: ServiceAttendance | null, spl: ServiceSplHistory | null, baptisms: BaptismSession[] = []): string {
  const sum = summarize(tl);
  const o = overrunStats(tl);
  const L: string[] = [];
  L.push(tl.planTitle ?? tl.serviceKey);
  const meta = [tl.seriesTitle, fmtDate(tl.startedAt), fmtTime(tl.serviceTimeStartsAt ?? tl.startedAt)].filter(Boolean).join(" · ");
  if (meta) L.push(meta);
  L.push("", "TIMING");
  L.push(`Started ${fmtTime(sum.firstStart)}${sum.lateStartSec != null ? ` (${fmtDelta(sum.lateStartSec)} ${sum.lateStartSec >= 0 ? "late" : "early"})` : ""}`);
  L.push(`Planned ${fmtDur(sum.planned)} · Actual ${fmtDur(sum.actual)}${sum.planned != null ? ` (${fmtDelta(sum.actual - sum.planned)})` : ""}`);
  if (o.avg != null) L.push(`Avg item overrun ${fmtDelta(o.avg)} (${o.over} of ${o.total} over)`);
  L.push("", "RUNDOWN");
  tl.items.forEach((it, i) => {
    const d = it.plannedLengthSec != null && it.actualDurationSec != null ? it.actualDurationSec - it.plannedLengthSec : null;
    L.push(`${i + 1}. ${it.title || "—"}  plan ${fmtDur(it.plannedLengthSec)}  actual ${it.endedAt == null ? "(live)" : fmtDur(it.actualDurationSec)}${d != null ? `  ${fmtDelta(d)}` : ""}`);
  });
  if (att) {
    // `averageOccupancy`, the SAME derivation the Attendance card's Average
    // figure uses. This averaged every sample instead, which is the bug that
    // function was written to fix — the arrival ramp and the emptying-room
    // taper are both long and both near-empty, so the mean lands BELOW the
    // recorded low. On one recorded service the pasted report said "Avg in-room
    // 781" for a service whose Lowest was 933, under a card reading 1,164.
    const avgOcc = averageOccupancy(att);
    L.push("", "ATTENDANCE");
    // Attendance is people in the room; entries is how many came in during the
    // service. This had them swapped — a pasted report said "Peak attendance
    // 2,061 · Peak in-room 1,196" for a service that recorded a peak of 1,196
    // in the room and 1,727 through the doors. Both are the recorder's own
    // stored fields, so the report and the screen cannot disagree.
    L.push(`Peak attendance ${att.peakOccupancy.toLocaleString()} · Entries ${att.peakAttendance.toLocaleString()}${avgOcc != null ? ` · Avg in-room ${avgOcc.toLocaleString()}` : ""}`);
  }
  if (spl && spl.items.length) {
    L.push("", "AUDIO — peak SPL (dB)");
    spl.items.forEach((it, i) => {
      if (it.maxSpl != null) L.push(`${i + 1}. ${it.title || "—"}  ${it.maxSpl.toFixed(1)}`);
    });
  }
  if (baptisms.length) {
    // The same figures the section shows, so a pasted report and the screen agree.
    const t = baptismStats(baptisms);
    L.push("", "BAPTISMS");
    L.push(`${t.people} baptized · total ${fmtDur(t.totalSec)}`);
    // fmtDur(0) prints "0:00" — true for a genuinely instant testimony/baptism,
    // false for one that never happened yet (a grouped Finish during the
    // testimonies has real testimony time but nobody baptized). null reads as
    // "—", the same call the Past sessions card and the header's own stat
    // strip (figures.ts) make for the identical shape.
    L.push(`testimony ${fmtDur(t.testimonySec)} (avg ${fmtDur(t.testified ? t.avgTestimonySec : null)})`);
    L.push(`baptism ${fmtDur(t.baptismSec)} (avg ${fmtDur(t.people ? t.avgBaptismSec : null)})`);
  }
  return L.join("\n");
}

/**
 * Service history — the ACTUAL recorded rundown for past services: when each item
 * went live and how long it ran vs its planned length, plus whether the service
 * started late and total over/under. One record per PCO service-time occurrence
 * (same scheme as SPL History / Attendance), grouped by day.
 */
/**
 * One row in the day list — a service occurrence with EITHER (or both) of its
 * two possible records. A timeline record starts when the first PCO item goes
 * live; the attendance recorder opens its own record an hour earlier, at the
 * start of the pre-service arrival ramp (see attendance-recorder.ts), so a
 * service that hasn't gone live yet has attendance but no timeline. Union'd on
 * `serviceKey` so that service is still one row, not a missing one.
 */
/** The loads the page opens with. Named so a failure can be attributed to one
 *  of them rather than to "history". `baptisms` is loaded for the whole page
 *  (the All-services list needs it too — see the effect below), not per
 *  selection, but it is the same kind of failure the other three are. */
type HistoryLoad = "timeline" | "attendance" | "spl" | "baptisms";

/** The reads behind one service's own page — HistoryLoad's distinction one
 *  level down: a read that failed is not a record that says nothing happened. */
type DetailRead = "record" | "attendance" | "spl";

/** The open service's own reads are never behind the server's recorder, so a frame
 *  kept from before the page was mounted has nothing to add to them. */
const OPEN_TIMELINE = { ...TIMELINE_CHANNELS, skipReplay: true } as const;
const OPEN_ATTENDANCE = { ...ATTENDANCE_CHANNELS, skipReplay: true } as const;

interface HistoryRow {
  serviceKey: string;
  serviceDate: string;
  serviceTypeId: string | null;
  serviceTypeName?: string | null;
  planTitle: string | null;
  startsAt: string | null;
  timeline: ServiceTimeline | null;
  attendance: ServiceAttendanceSummary | null;
}

const EXPORT_SHEETS: { id: string; label: string; hint: string }[] = [
  { id: "services", label: "Services summary", hint: "one row per service" },
  { id: "attendance", label: "Attendance polls", hint: "every poll sample" },
  { id: "items", label: "PCO item timings", hint: "planned vs actual per item" },
  { id: "spl", label: "SPL", hint: "max + Leq per item; a second sheet for pivots" },
  { id: "baptisms", label: "Baptisms", hint: "testimony + baptism splits, per person" },
];

/**
 * The operator's History page — see destinations.tsx. Not the shared
 * read-only `/history`: that page renders this same section (with
 * `readOnly`) and honors the same param, because the selection state below
 * keys off whichever path is actually mounted, but a cross-link (the
 * Baptisms tab's past sessions) hands the operator the full page.
 */
const HISTORY_MANAGE_PATH = "/history/manage";
/** The search param holding the open service. A search param, not a path
 *  segment: a service key looks like "st1:plan123:time456" — colons — which
 *  a path segment would need escaped either way it's spelled.
 *
 *  Also built, independently, by the Baptisms sheet's History column in
 *  main/services/history-export.ts — a server file that cannot import this
 *  one. Renaming this constant means updating that literal too. */
const HISTORY_SERVICE_PARAM = "service";

/**
 * The URL that opens one service's History page. The one place this is
 * built, so a cross-link (the Baptisms tab's past sessions) never constructs
 * it by hand and cannot drift from what this page actually reads.
 */
export function historyServiceHref(serviceKey: string): string {
  return `${HISTORY_MANAGE_PATH}?${HISTORY_SERVICE_PARAM}=${encodeURIComponent(serviceKey)}`;
}

/**
 * The slice of a TanStack router this file actually touches — not the
 * router's own types, which are keyed to a route tree this file does not own
 * (see the "no Register augmentation" note on integrations-section.tsx).
 * Typing only these three members keeps the cast below honest about what is
 * really being relied on.
 */
interface HistoryRouterHandle {
  state: { location: { pathname: string; search: Record<string, unknown> } };
  navigate: (opts: { to: string; search: Record<string, unknown>; replace: boolean }) => unknown;
  subscribe: (event: "onResolved", fn: () => void) => () => void;
}

function serviceParamOf(router: HistoryRouterHandle | null): string | null {
  const v = router?.state.location.search[HISTORY_SERVICE_PARAM];
  return typeof v === "string" ? v : null;
}

/**
 * `selectedKey`, backed by the URL instead of plain component state.
 *
 * Selecting a service also becomes a navigation: a reload or a copied link
 * lands on the same service, and Back returns to the list. The push/replace
 * split mirrors `?integration=` on integrations-section.tsx — opening pushes
 * a new entry, closing replaces so closing twice cannot stack two Back
 * presses.
 *
 * A click sets `local` DIRECTLY rather than waiting for the navigation to
 * resolve and echo back through the subscription below — this page must open
 * the instant a row is clicked, exactly as it did before this change, not
 * after a round trip through the router's own transition. The subscription
 * exists for the direction a click can't cover: Back, Forward, or a link
 * landing on this page from elsewhere.
 *
 * `useRouter({ warn: false })` returns null with no ancestor
 * `<RouterProvider>` rather than throwing — TanStack's own context default is
 * `null!`, which is what `useSearch()`/`useNavigate()` dereference and throw
 * on. Every existing test in this file renders the section with no router at
 * all, so this falls back to plain state there, exactly what a bare
 * `useState<string | null>(null)` already did before this change.
 */
function useSelectedServiceKey(): [string | null, (key: string | null) => void] {
  const router = useRouter({ warn: false }) as unknown as HistoryRouterHandle | null;
  const [local, setLocal] = useState<string | null>(() => serviceParamOf(router));

  useEffect(() => {
    // Subscribe only — the useState initializer above already reads the
    // router's CURRENT location, and this router instance does not change
    // out from under a mounted component, so there is nothing to resync here.
    if (!router) return;
    return router.subscribe("onResolved", () => setLocal(serviceParamOf(router)));
  }, [router]);

  const setSelectedKey = useCallback(
    (key: string | null) => {
      setLocal(key);
      if (!router) return;
      const nextSearch = { ...router.state.location.search };
      if (key) nextSearch[HISTORY_SERVICE_PARAM] = key;
      else delete nextSearch[HISTORY_SERVICE_PARAM];
      void router.navigate({ to: router.state.location.pathname, search: nextSearch, replace: key === null });
    },
    [router],
  );

  return [local, setSelectedKey];
}

export function ServiceHistorySection({ readOnly = false }: { readOnly?: boolean } = {}) {
  // What this page showed last time it was open, drawn from at once and
  // replaced when the reads below land. See history-shown.tsx.
  const shown = useHistoryShown();
  // The three lists the page is built from, read once and kept current by the
  // live pushes — the same hook Home's headline cards read through. Seeded
  // from the last visit's lists; a seeded list counts as settled.
  const {
    list,
    setList,
    attList,
    setAttList,
    splList,
    attSettled,
    splSettled,
    failed: listsFailed,
    reload,
  } = useHistoryLists({
    spl: true,
    seed: { timeline: shown?.last.timeline, attendance: shown?.last.attendance, spl: shown?.last.spl },
  });
  const [selectedKey, setSelectedKey] = useSelectedServiceKey();
  // The open service's record, attendance and sound: its own reads' answers, kept
  // current by the live pushes the way the lists are. Null until a read of the open
  // service answers, which is how the page tells "loading" from "nothing recorded".
  // The page draws `detail` and `spl`, below, which fall back to the copies the list
  // already holds.
  const openRecord = useLiveList<ServiceTimeline>(OPEN_TIMELINE, null);
  const openAttendance = useLiveList<ServiceAttendance>(OPEN_ATTENDANCE, null);
  const openSpl = useLiveList<ServiceSplHistory>(SPL_CHANNELS, null);
  const ofOpen = <T extends { serviceKey: string }>(live: LiveList<T>) => live.value?.find((r) => r.serviceKey === selectedKey) ?? null;
  const attendance = ofOpen(openAttendance);
  // Baptism sessions (cross-linked to a service by time overlap). `null`
  // until the first fetch resolves — a failure resets it to `[]`, same as a
  // genuinely baptism-free month, but `loadFailed.has("baptisms")` is what
  // tells the two apart; nothing here may treat "not answered yet" or "the
  // read failed" as "there is nothing to report".
  const [baptisms, setBaptisms] = useState<BaptismSession[] | null>(null);

  /**
   * The SPL record behind each of the VISIBLE MONTH's rows, so a row's peak
   * level is the same figure the service page's header quotes.
   *
   * Per month rather than for the whole history on purpose: `spl:getSummary`
   * carries a service-level Leq per metric and no PEAK at all, so a row built
   * from it would be labelled "Peak" and be showing an energy average. The
   * full record is the only thing that has the peak, and a month is a dozen or
   * so of them — not a year of them. Fetched below, once per key as the
   * month's rows appear; kept current by the `spl:history` live push handler, which
   * writes the SAME shape straight into this map — see the handler's comment.
   *
   * A FAILED read and a service that recorded no sound are told apart. Both
   * used to land as `null`, which `servicePeakLevel` reads as "no sound
   * recorded" — so a server that was down, or a request that timed out, told
   * the operator their meter had not been recording. `"error"` is its own
   * state, the row says "sound unavailable", and the reason is logged per key.
   */
  const [splByKey, setSplByKey] = useState<ReadonlyMap<string, RowSpl>>(() => shown?.last.rowSpl ?? new Map());
  /** How many `spl:history` pushes each key has had. A read sent before a push
   *  answers with an older record than the push carried, so the fetch below
   *  drops its answer for any key pushed since it asked. */
  const splPushes = useRef(new Map<string, number>());

  // A live-updating mirror of selectedKey for the service-timeline:history
  // handler below, which subscribes once (empty deps) and would otherwise only
  // ever see the selectedKey from the render it mounted in.
  const selectedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    selectedKeyRef.current = selectedKey;
  }, [selectedKey]);

  const [day, setDay] = useState<string | null>(null);
  // The service the window form and the merge panel were opened for. Keyed,
  // not a flag: a form is open only on its own service, and every write sends
  // that service's key.
  const [editingFor, setEditingFor] = useState<string | null>(null);
  /** What has been typed in the window form. Null is untouched: the field renders from
   *  the record, which another desk's edit can change under an open form. */
  const [editStart, setEditStart] = useState<string | null>(null);
  const [editEnd, setEditEnd] = useState<string | null>(null);
  /** The zone the open form was filled in, and so the zone it is read back in.
   *  Pinned when the form opens: stage state landing mid-edit would otherwise
   *  read an untouched field in a different zone from the one that filled it,
   *  and an untouched field would count as a change. */
  const [editZone, setEditZone] = useState<TimeZone>(() => hostTimeZone());
  /** Per-row time fields, keyed by rowKey(), holding ONLY what the operator has
   *  typed. A field with no entry renders from the record, so a save (or another
   *  operator's edit arriving over SSE) drops through without clobbering a row
   *  being typed in elsewhere in the table. */
  const [itemTimeDraft, setItemTimeDraft] = useState<Record<string, { start?: string; end?: string }>>({});
  /** Row writes in flight (a row's times by rowKey(), an item's counted flag
   *  by `counted:` and its id), so a second press cannot send another. */
  const [rowWrites, setRowWrites] = useState<ReadonlySet<string>>(new Set());
  const [mergingFor, setMergingFor] = useState<string | null>(null);
  /** A service action (Save, Recalculate, Rebuild, Merge, Reset pacing) is out,
   *  its confirm included; every button that writes is disabled until it
   *  answers. A click is a discrete event, so React renders the disabled button
   *  before a double-click's second press arrives. */
  const [busy, setBusy] = useState(false);
  const [mergeTarget, setMergeTarget] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  // Export builder: date range + which sheets. None checked by default — the user
  // picks what they want. Read-only, so it's available on the public /history page too.
  const [expFrom, setExpFrom] = useState("");
  const [expTo, setExpTo] = useState("");
  const [expSheets, setExpSheets] = useState<Set<string>>(new Set());
  function toggleSheet(id: string) {
    setExpSheets((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function downloadExport() {
    const params = new URLSearchParams();
    if (expFrom) params.set("from", expFrom);
    if (expTo) params.set("to", expTo);
    params.set("include", [...expSheets].join(","));
    window.location.assign(`/api/history/export?${params.toString()}`);
  }

  /**
   * Which of the page's loads FAILED, as opposed to came back empty.
   *
   * All of them used to `.catch(() => set…([]))`, the same lie each time: a
   * server that was down, or a request that timed out, read as "No service
   * timings recorded yet" and "No sound recorded yet". Each failure now names
   * itself on a `[history]` line AND is visible on the surface it starved:
   *
   *   timeline / attendance   the empty state says the history could not be read
   *   spl                     the Trends card says the sound summary is missing
   *   baptisms                the list and the Baptisms card say so
   *
   * The three list reads are useHistoryLists'; baptisms are this page's own.
   * Both callbacks below are stable, which matters: the baptisms effect closes
   * over them, and anything rebuilt per render would refetch on every one.
   */
  const { failed: baptismsFailed, fail: noteFailure, clear: noteLoaded } = useFailedReads<"baptisms">("history");
  const loadFailed = useMemo<ReadonlySet<HistoryLoad>>(
    () => new Set<HistoryLoad>([...listsFailed, ...baptismsFailed]),
    [listsFailed, baptismsFailed],
  );

  // Keep what the page shows for its next visit: the lists as they stand, so
  // a live push or a delete on this page is what the next visit draws, not the
  // answer it replaced. A list whose read failed is forgotten rather than kept
  // as the empty one drawn in its place, which the next visit would show as a
  // history with nothing in it.
  useEffect(() => {
    shown?.keep({
      timeline: loadFailed.has("timeline") ? null : list,
      attendance: attSettled && !loadFailed.has("attendance") ? attList : null,
      spl: splSettled && !loadFailed.has("spl") ? splList : null,
      rowSpl: splByKey,
    });
  }, [shown, list, attList, attSettled, splList, splSettled, splByKey, loadFailed]);

  // The rows' sound, live. The lists and the open service take their own pushes
  // inside useLiveList.
  useEffect(() => {
    return onNotification("spl:history", (p) => {
      const rec = p as ServiceSplHistory | null;
      if (!rec) return;
      // The list's own row reads splByKey (see its declaration above), fetched
      // once per key. A record opened after that fetch ran — or one
      // whose first disk write lands after the fetch raced it — has no entry
      // there and its row reads "no sound recorded" forever, since nothing
      // else invalidates that cache. The push already carries the exact shape
      // splByKey stores, so write it straight in.
      splPushes.current.set(rec.serviceKey, (splPushes.current.get(rec.serviceKey) ?? 0) + 1);
      setSplByKey((prev) => {
        const next = new Map(prev);
        next.set(rec.serviceKey, rec);
        return next;
      });
    });
  }, []);

  // A record deleted elsewhere (a delete or merge on another screen, or the
  // arrival-ramp record a go-back emptied): the lists drop its row inside
  // useHistoryLists. A service open here on that key goes back to the list, as
  // this page's own delete does; left selected, the next push for the key (the
  // service really starting) would open it again unasked. Either channel closes
  // it: a delete or merge announces both, and the one record removed alone (an
  // emptied arrival-ramp record) is a service no item has run in, so it has no
  // timeline to keep open. One removed while the stream was down is found by the
  // open service's own reads, below.
  useEffect(() => {
    const gone = (p: unknown) => {
      const key = (p as HistoryRecordRemoved | null)?.serviceKey;
      if (typeof key === "string" && selectedKeyRef.current === key) setSelectedKey(null);
    };
    const offTl = onNotification(TIMELINE_REMOVED_CHANNEL, gone);
    const offAtt = onNotification(ATTENDANCE_REMOVED_CHANNEL, gone);
    return () => { offTl(); offAtt(); };
  }, [setSelectedKey]);

  // While a service is still recording — the open detail OR any row in the day
  // list — tick every second so the live "Actual"/"running" durations count up
  // between attendance/timeline broadcasts.
  // One row per service occurrence — the union of timeline records and any
  // attendance record with no timeline record of the same serviceKey (the
  // arrival ramp, recorded before the first PCO item goes live). See
  // HistoryRow above. Everything the day list, the calendar and the service-type
  // picker are built from.
  const rows = useMemo<HistoryRow[]>(() => {
    const tlKeys = new Set((list ?? []).map((t) => t.serviceKey));
    const tlRows: HistoryRow[] = (list ?? []).map((t) => ({
      serviceKey: t.serviceKey,
      serviceDate: t.serviceDate,
      serviceTypeId: t.serviceTypeId,
      serviceTypeName: t.serviceTypeName,
      planTitle: t.planTitle,
      startsAt: t.serviceTimeStartsAt ?? t.startedAt,
      timeline: t,
      attendance: attList.find((a) => a.serviceKey === t.serviceKey) ?? null,
    }));
    const attOnlyRows: HistoryRow[] = attList
      .filter((a) => !tlKeys.has(a.serviceKey))
      .map((a) => ({
        serviceKey: a.serviceKey,
        serviceDate: a.serviceDate,
        serviceTypeId: a.serviceTypeId,
        serviceTypeName: a.serviceTypeName,
        planTitle: a.planTitle,
        startsAt: a.serviceTimeStartsAt ?? a.startedAt,
        timeline: null,
        attendance: a,
      }));
    return [...tlRows, ...attOnlyRows].sort((a, b) => Date.parse(b.startsAt ?? "") - Date.parse(a.startsAt ?? ""));
  }, [list, attList]);
  /**
   * The same recordings, reduced to what the Trends card draws from.
   *
   * Derived from `rows` rather than fetched: the list already holds every
   * timeline record and every attendance record, and a trend is those grouped
   * by service type instead of by day. There is no route for trend data and
   * there does not need to be one.
   *
   * A row with no attendance record carries a null peak and is not plotted — a
   * service nobody counted is not a service of zero people.
   */
  /**
   * Planning Center's times for the ACTIVE plan, straight off the live channel.
   *
   * The Trends card needs them to answer one question: is another service still
   * to come today? Without it a Sunday between the 11 o'clock and the 6 reads as
   * a finished two-service day and is compared against whole three-service ones
   * — the collapse the partial-day rule exists to prevent.
   *
   * `pco:live` carries `planTimes` in EVERY mode, and the SSE hello burst
   * replays the current frame on subscribe, so this is populated without asking
   * for anything: no extra request, no new route.
   */
  const [planTimes, setPlanTimes] = useState<{ timeType: string; startsAt: string }[]>([]);
  useEffect(
    () =>
      onNotification("pco:live", (p) => {
        const times = (p as { planTimes?: { timeType: string; startsAt: string }[] } | null)?.planTimes;
        setPlanTimes(times ?? []);
      }),
    [],
  );

  /**
   * The Trends card's sound metric: ONE for the whole card and the whole
   * organisation, chosen in the card's select and kept on the server.
   *
   * Resolved once against the metrics the select offers (every key the loaded
   * summaries carry that the server would accept) — saved choice,
   * else LAeq 2, else LAeq 1, else the first one offered. The Sound card, the
   * service header and the rows plot THIS value by default, until a browser picks
   * its own Plot metric — the resolved one, not the saved one, so a service that
   * lacks it says so and falls back rather than quietly plotting a different
   * metric under the Trends tag.
   */
  const trendsPrefs = useTrendsPrefs();
  const { soundMetrics, soundMetric } = useMemo(() => {
    const offered = soundMetricOptions(splList.map((x) => Object.keys(x.metrics)));
    return { soundMetrics: offered, soundMetric: effectiveSoundMetric(trendsPrefs.soundMetric, offered) };
  }, [splList, trendsPrefs.soundMetric]);
  /** What every sound figure on the page plots: Trends, unless this browser
   *  chose. The page's ONE subscription to the choice, passed to the header, the
   *  Sound card and its title, and the rows. */
  const plotPrefs = usePlotPrefs(soundMetric);

  const trendRecordings = useMemo<TrendRecording[]>(
    () => {
      const splByKey = new Map(splList.map((x) => [x.serviceKey, x]));
      return rows.map((r) => {
        // The SPL SUMMARY, not the record. It is already loaded for this page,
        // it carries a peak per metric (see SplServiceSummary.metrics), and the
        // trend plots one point per recording across up to 52 weeks — fetching
        // every full record for that would be hundreds of files to answer one
        // number each. The metric is the card's one, so a recording that lacks
        // it contributes no point rather than another metric's figure.
        const summary = splByKey.get(r.serviceKey);
        return {
          serviceKey: r.serviceKey,
          serviceTypeId: r.serviceTypeId,
          serviceTypeName: r.serviceTypeName ?? null,
          serviceDate: r.serviceDate,
          t: r.startsAt ? Date.parse(r.startsAt) : dayStartMs(r.serviceDate),
          seriesTitle: r.timeline?.seriesTitle ?? r.attendance?.seriesTitle ?? null,
          peakOccupancy: r.attendance && r.attendance.peakOccupancy > 0 ? r.attendance.peakOccupancy : null,
          peakDb: summary ? peakOn(summary.metrics, soundMetric) : null,
          // HAS IT ENDED. The same test the row beside it calls `live`, off the
          // same record: the timeline when there is one, otherwise the arrival
          // ramp's own. A trend counts a running service either way — see
          // `countedFor` in trends.ts — so this does not decide whether it is on
          // the line. It decides which BASIS the day is compared against, which
          // is `stateOf`'s question.
          complete: r.timeline ? r.timeline.endedAt != null : r.attendance?.endedAt != null,
        };
      });
    },
    [rows, splList, soundMetric],
  );

  /** The row for the current selection, if any — known synchronously from `list`/
   *  `attList` (no fetch to wait on), so it tells the detail view whether a
   *  timeline record is ever coming for this key without racing `detail`'s own
   *  async load (see the `!detail && attendance` branch below). */
  const selectedRow = useMemo(
    () => rows.find((r) => r.serviceKey === selectedKey) ?? null,
    [rows, selectedKey],
  );

  /**
   * The open service's record: its own read's answer once that lands, and
   * until then the copy the list already holds — the same overlaid record,
   * from the same store.
   *
   * Opening from the list's copy draws the page on the click; the read
   * still replaces it, which is what keeps a live service's record current.
   */
  const detail = ofOpen(openRecord) ?? selectedRow?.timeline ?? null;
  /** The open service's sound, the same way: the row's own read of the same
   *  route stands in until the page's lands. A row that read NO sound is an
   *  answer too, so only a row with no answer leaves the Sound card waiting. */
  const rowSpl = selectedKey ? splByKey.get(selectedKey) : undefined;
  const spl = ofOpen(openSpl) ?? (rowSpl && rowSpl !== "error" ? rowSpl : null);
  const splPending = openSpl.value === null && (rowSpl === undefined || rowSpl === "error");

  // Live also while the open detail is an attendance-only record (no timeline
  // yet) — `detail` stays null for that branch, so its liveness comes from
  // `attendance` instead, but only when `detail` really has nothing to say
  // (an attendance-only selection never populates `detail` at all).
  const detailLive = detail != null ? detail.endedAt == null : attendance != null && attendance.endedAt == null;
  const listLive = rows.some((r) => (r.timeline ?? r.attendance)?.endedAt == null);
  // The SERVER's clock: every figure this feeds is measured against a
  // server-stamped `startedAt`, so a console whose clock has drifted would add
  // the drift to the in-progress item's elapsed time.
  //
  // READS the page's clock, and something else has to have FED it. That holds on
  // every page inside the operator shell, whose context bar feeds it from
  // `pco:live`. It does NOT hold on `/history`, which is chromeless and carries
  // no context bar: nothing in that subtree feeds the clock, so it falls back to
  // the host's — the same answer this had before, and no worse, but not the
  // correction this comment would otherwise promise. The fix is a server-stamped
  // field on the hello frame, which is its own change.
  const nowTick = useServerNow(1000, detailLive || listLive);

  /**
   * The zone every "what day is it" here is answered in — the operator's
   * setting, from the server, NOT the browser's.
   *
   * A browser cannot ask for the app's zone, so `appTimeZone()` in here would
   * answer the wrong question: a kiosk running UTC would decide Sunday ended at
   * 7pm, which is the failure this repo has actually been bitten by. The server
   * publishes both halves of its own answer on stage state — the setting and
   * the host clock it falls back to — and `appZoneOf` reads them in that order.
   * This browser's zone is the last resort, for the render before state lands.
   */
  const { state: stageState } = useStageState();
  const zone = appZoneOf(stageState);
  /** Rebuilt on every tick the page already takes, so "still to come" stops
   *  being true the moment the day's last service time passes. */
  const clock = useMemo<TrendClock>(
    () => trendClock(nowTick, zone, planTimes),
    [nowTick, zone, planTimes],
  );

  /** Which of the selected service's own reads FAILED with nothing of its record on
   *  screen. Cleared with every new selection. */
  const { failed: detailFailed, fail: failDetail, clear: clearDetail } = useFailedReads<DetailRead>("history");

  // Synchronous, so the panel clears in the same render the selection does —
  // it never shows the previous service's numbers under an empty selection, nor
  // under the next service while that one's reads are still in flight (a merge
  // moves straight from one service to another). Opening the same service again
  // is a new read, not the last one's.
  useResyncOn([selectedKey], () => {
    clearDetail();
    openRecord.set(null);
    openAttendance.set(null);
    openSpl.set(null);
    setEditingFor(null);
    setMergingFor(null);
    setMergeTarget("");
    setItemTimeDraft({});
  });

  const readOpen = useLatestRef((key: string, afterReturn: boolean) => {
    // A failed read is not a service with nothing recorded: it is named, on a
    // [history] line and on the card it starved. A read again that fails leaves
    // what the last one drew, and only /log says it. `closes`: a record on screen
    // that this read no longer finds was deleted or merged away elsewhere, unheard,
    // and the page goes back to the list as it does on the removal push.
    const read = <T extends { serviceKey: string }>(live: LiveList<T>, which: DetailRead, what: string, channel: "serviceTimeline:get" | "attendance:getHistory" | "spl:getHistory", closes: boolean) => {
      const n = afterReturn ? live.beginAfterReturn() : live.begin();
      invoke<T | null>(channel, { serviceKey: key })
        .then((rec) => {
          const rows = live.answer(n, rec ? [rec] : []);
          if (!rows) return;
          clearDetail(which);
          if (closes && !rows.some((r) => r.serviceKey === key)) setSelectedKey(null);
        })
        .catch((err: unknown) => {
          if (live.keepRows(n)) logReadFailure("history", `${what} for ${key}`, err);
          else if (live.answer(n, null)) failDetail(which, `${what} for ${key}`, err);
        });
    };
    read(openRecord, "record", "the service record", "serviceTimeline:get", detail !== null);
    read(openAttendance, "attendance", "the attendance", "attendance:getHistory", attendance !== null);
    read(openSpl, "spl", "the sound", "spl:getHistory", false);
  });
  /** Set when the reload is the stream's return, whose read keeps the pushes heard since
   *  the drop. Any other read is newer than every push already heard. */
  const returned = useRef(false);
  useEffect(() => {
    const afterReturn = returned.current;
    returned.current = false;
    if (selectedKey) readOpen.current(selectedKey, afterReturn);
  }, [selectedKey, reloadKey, readOpen]);

  // The rows' sound, the open service and the baptisms are read again when the
  // stream returns from a drop; the lists are, inside useHistoryLists.
  const anyFailed = useLatestRef(detailFailed.size > 0 || baptismsFailed.size > 0 || [...splByKey.values()].includes("error"));
  useStreamReturn(true, anyFailed, () => {
    returned.current = true;
    setReloadKey((k) => k + 1);
  });

  // Baptism sessions — loaded for the whole page, not scoped to one
  // selection: the All-services LIST needs them too, to say how many were
  // baptized per row (linkBaptisms + baptismStats, the SAME pair the open
  // service's own Baptisms card uses, so a row's count and that service's
  // page can never disagree — see linkBaptisms.ts).
  //
  // Refetched on reloadKey (a Rebuild from raw done ON THIS PAGE, or the stream
  // back from a drop), on selectedKey changing (opening a service is exactly the moment its own
  // just-finished session needs to be current — a page left open through a
  // live baptism session used to show it only after a full reload, since the
  // fetch ran once and never again), and on a session finishing or a Rebuild
  // changing the store from anywhere ELSE — a second tab, the Baptisms tab's
  // own header or note, the display's operator panel, or Companion's
  // baptism.advance/baptism.finish actions — while this page stays open with
  // no selection change at all. That last part is reloadOnBaptismChange,
  // shared with baptism-operator.tsx's identical need: see its own comment
  // for why a replayed push and an unrelated one are both ignored.
  //
  // A failure is not a baptism-free month. Failed through the same
  // useFailedReads pair the page's other loads use, so the list says so
  // once, and a service's own Baptisms card says its read failed. Sessions
  // already drawn stay, and only /log says it.
  const drawnBaptisms = useLatestRef(baptisms);
  useEffect(() => {
    let cancelled = false;
    function fetchBaptisms() {
      invoke<BaptismSession[]>("baptism:sessions")
        .then((b) => {
          if (cancelled) return;
          setBaptisms(b);
          noteLoaded("baptisms");
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          if (drawnBaptisms.current) return logReadFailure("history", "the baptism sessions", err);
          setBaptisms([]);
          noteFailure("baptisms", "the baptism sessions", err);
        });
    }
    fetchBaptisms();
    // Shared with baptism-operator.tsx's identical need to react to a session
    // finishing or a Rebuild done anywhere else — see reload-on-baptism-change.ts.
    const unsubscribe = reloadOnBaptismChange(fetchBaptisms);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [reloadKey, selectedKey, noteFailure, noteLoaded, drawnBaptisms]);

  // The calendar and the day list are GLOBAL — every service type, so you can
  // navigate to any of them. Nothing on this page scopes to one type any more:
  // the Overview card did, and the Trends card answers the per-type question
  // better, with a line each instead of a picker.
  const days = useMemo(() => {
    const set = new Set<string>();
    for (const s of rows) set.add(s.serviceDate);
    return Array.from(set).sort((a, b) => (a < b ? 1 : -1));
  }, [rows]);

  // Follow the newest day until the operator picks one; also re-select when the
  // filter drops the current day. FOLLOW, not select-once: the timeline list and
  // the attendance list arrive separately, and the newest day can change when the
  // second one lands — today's arrival ramp is an attendance-only day that did not
  // exist when the timeline list chose yesterday. A day the operator clicked is
  // theirs and is left alone.
  const [dayPicked, setDayPicked] = useState(false);
  useResyncOn([days, day, dayPicked], () => {
    if (days.length === 0) return;
    if (day == null || !days.includes(day) || (!dayPicked && day !== days[0])) setDay(days[0]);
  });
  const pickDay = (d: string) => {
    setDayPicked(true);
    setDay(d);
    // Scroll to the day's group rather than filtering the list down to it. In a
    // frame, because the group may not be rendered yet — picking a day in a
    // month the list has not drawn is a state change first and a scroll second.
    //
    // Guarded, not assumed: jsdom has no scrollIntoView and a Pi's browser is
    // not a place to find out. A day that cannot be scrolled to is still
    // selected and still ringed.
    requestAnimationFrame(() => {
      const el = document.getElementById(dayGroupId(d));
      el?.scrollIntoView?.({ block: "start", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    });
  };

  /**
   * The month the calendar is showing, `YYYY-MM`. The calendar owns which month
   * is up — it is the thing with the chevrons — and reports it here, because
   * the list beside it shows that month rather than one day.
   */
  const [viewMonth, setViewMonth] = useState<string | null>(null);

  /**
   * The VISIBLE MONTH's services, newest first, grouped by day.
   *
   * Not the selected day's. A list that showed one day meant paging the
   * calendar to read a month, and the calendar is right there — the month is
   * the unit an operator actually reads. Picking a day now scrolls to its
   * group and rings it rather than hiding the other fifteen services.
   *
   * `rows` is already newest-first, so the groups come out newest-first and
   * so do the services within each one.
   */
  const monthGroups = useMemo(() => {
    const month = viewMonth ?? day?.slice(0, 7) ?? null;
    if (!month) return [];
    const byDay = new Map<string, HistoryRow[]>();
    for (const s of rows) {
      if (!s.serviceDate.startsWith(`${month}-`)) continue;
      const list = byDay.get(s.serviceDate);
      if (list) list.push(s);
      else byDay.set(s.serviceDate, [s]);
    }
    return [...byDay.entries()]
      .sort(([a], [b]) => (a < b ? 1 : -1))
      .map(([date, services]) => ({ date, services }));
  }, [rows, viewMonth, day]);

  /** Every service in the visible month, flat — the header's count, and what
   *  the per-row SPL fetch below asks for. */
  const monthServices = useMemo(() => monthGroups.flatMap((g) => g.services), [monthGroups]);

  // splByKey/RowSpl are declared above, beside splList — see that comment.
  // The key list, as a stable string: `monthServices` is a fresh array every
  // render and would refetch the month's SPL on each one.
  const monthKeys = monthServices.map((s) => s.serviceKey).join("|");
  // The keys asked for since the last reload. The month's key list grows as
  // the page's reads land — the timeline list's rows, then the attendance
  // list's own — and asking for the whole month each time it did fetched
  // every record on it twice. A reload (a rebuild or merge on this page, or the
  // stream back from a drop) asks again for everything; a key whose read failed
  // is asked again the next time the list changes, as paging to another month and
  // back always did.
  const splAsked = useRef({ reloadKey, keys: new Set<string>() });
  useEffect(() => {
    if (splAsked.current.reloadKey !== reloadKey) splAsked.current = { reloadKey, keys: new Set() };
    const asked = splAsked.current;
    const keys = (monthKeys ? monthKeys.split("|") : []).filter((k) => !asked.keys.has(k));
    // Nothing new to fetch, and nothing to clear: every lookup is by
    // serviceKey, so an entry left over from another month can only ever miss.
    if (!keys.length) return;
    for (const k of keys) asked.keys.add(k);
    const pushesWhenAsked = new Map(keys.map((k) => [k, splPushes.current.get(k) ?? 0]));
    // Not cancelled when the list changes again before it lands: its keys are
    // marked asked, so dropping the answer would leave those rows unread.
    Promise.all(
      keys.map((key) =>
        invoke<ServiceSplHistory | null>("spl:getHistory", { serviceKey: key })
          .then((rec) => [key, rec] as const)
          .catch((err): readonly [string, RowSpl] => {
            // One line per key that failed, not one for the batch: a day where
            // one of three services will not load is a different problem from a
            // day where none of them will, and the line has to say which.
            logToServer("history", `could not read the sound record for ${key}: ${errorMessage(err)}`);
            return [key, "error"] as const;
          }),
      ),
    ).then((pairs) => {
      // A reload since this was sent has asked again; this answer is older.
      if (splAsked.current !== asked) return;
      // A key pushed while its read was out already holds the newer record.
      const current = pairs.filter(([k]) => (splPushes.current.get(k) ?? 0) === pushesWhenAsked.get(k));
      for (const [k, v] of current) if (v === "error") asked.keys.delete(k);
      setSplByKey((prev) => {
        const next = new Map(prev);
        // A level already drawn outlives a read again that failed.
        for (const [k, v] of current) if (v !== "error" || prev.get(k) === undefined) next.set(k, v);
        return next;
      });
    });
  }, [monthKeys, reloadKey]);

  // Per-day service counts for the calendar.
  const dateCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of rows) m.set(s.serviceDate, (m.get(s.serviceDate) ?? 0) + 1);
    return m;
  }, [rows]);


  async function deleteService(key: string, title: string) {
    // Names all three, because it deletes all three. It always meant to: the
    // timing, SPL and attendance records are one recording split across three
    // stores, and a dialog that promised only the timings while the other two
    // silently stayed behind was the more honest half of a real bug.
    if (!(await confirm({
      title: "Delete recording?",
      message: `Delete the recording for "${title}" — service timings, SPL and attendance? This can't be undone. The raw samples in the data archive are kept.`,
      confirmLabel: "Delete",
      destructive: true,
    }))) return;
    // Kept so a refusal can put the row back, less any store the server
    // announced gone before another refused: see the catch.
    const tl = list?.find((s) => s.serviceKey === key);
    const att = attList.find((a) => a.serviceKey === key);
    const announced = new Set<string>();
    const offs = [TIMELINE_REMOVED_CHANNEL, ATTENDANCE_REMOVED_CHANNEL].map((ch) =>
      onNotification(ch, (p) => {
        if ((p as HistoryRecordRemoved | null)?.serviceKey === key) announced.add(ch);
      }),
    );
    setList((prev) => (prev ? prev.filter((s) => s.serviceKey !== key) : prev));
    // deleteServiceRecords removes the attendance record too (same serviceKey,
    // one of the three stores it always names in the confirm dialog above) — if
    // this row is attendance-only, it would otherwise resurrect itself the
    // instant `rows` recomputes, from an attList entry nothing ever cleared.
    setAttList((prev) => prev.filter((a) => a.serviceKey !== key));
    // The selection is left only once the delete has succeeded, so a refusal has
    // nothing to undo: no second navigation, no entry added to Back, and no
    // pulling the operator off a service they opened while this was out.
    try {
      await invoke("serviceTimeline:delete", { serviceKey: key });
    } catch (e) {
      // Say why. The row reappearing on its own — which is all this used to do —
      // reads as a glitch, and the most likely reason for a refusal is one the
      // operator can act on: the service is still recording. The row goes back
      // from what the page held, not a re-read: a failed re-read empties the
      // list, and a service still on disk went missing from the page.
      if (tl && !announced.has(TIMELINE_REMOVED_CHANNEL)) {
        setList((prev) => (prev && !prev.some((s) => s.serviceKey === key) ? [...prev, tl] : prev));
      }
      if (att && !announced.has(ATTENDANCE_REMOVED_CHANNEL)) {
        setAttList((prev) => (prev.some((a) => a.serviceKey === key) ? prev : [...prev, att]));
      }
      // A refusal leaves the operator where they are. A real failure shows the
      // list, as it always has, but only for an operator still on this service.
      const refused = reportEditFailure("history", "delete a recording", e, "Couldn't delete that recording", key);
      if (!refused && selectedKeyRef.current === key) setSelectedKey(null);
      return;
    } finally {
      for (const off of offs) off();
    }
    if (selectedKeyRef.current === key) setSelectedKey(null);
  }

  if (list === null) {
    // A link that names a service gets that service's shape, not the list's:
    // the list skeleton turning into a service page is the same jump a click
    // used to make.
    if (selectedKey) return <ServiceLoading onBack={() => setSelectedKey(null)} />;
    return (
      <div className="py-6">
        <SkeletonRows rows={5} />
      </div>
    );
  }

  if (rows.length === 0) {
    // A failed READ is not an empty history. Both used to say "nothing has been
    // recorded yet", which sends an operator to look at a recorder that is fine.
    const unread = loadFailed.has("timeline") || loadFailed.has("attendance");
    return (
      <div className="py-8">
        <EmptyState
          icon={<ClockIcon />}
          title={unread ? "The recorded history could not be read" : "No service timings recorded yet"}
          hint={
            unread
              ? "The server did not answer. Nothing has been lost — reload the page, and see the server log for the reason."
              : "Item timings are captured automatically while a service runs in Planning Center Live — when each item goes live and how long it runs versus its planned length."
          }
        />
      </div>
    );
  }

  // ── Detail: one service's actual rundown. ──
  if (detail) {
    // The service-level timing figures live in the header now — `serviceKpis`
    // derives every one of them from the record, so nothing here recomputes
    // them. Leaving the tiles in place beside the header put Started, Planned,
    // Actual and Avg overrun on screen twice.
    const det = detail; // narrow for the async handler
    const editingTimes = editingFor === det.serviceKey;
    const merging = mergingFor === det.serviceKey;
    /** Whether the page is still on `key` after an await. A write for a service
     *  the operator has left is refused, and says so. */
    function stillOn(key: string, what: string): boolean {
      if (selectedKeyRef.current === key) return true;
      toast.error(`${what} not sent: the page has moved off the service it was for`);
      return false;
    }
    /** Run one service action at a time: see `busy`. */
    async function oneAtATime(run: () => Promise<void>) {
      setBusy(true);
      try {
        await run();
      } finally {
        setBusy(false);
      }
    }
    /** Close a form only if it is still the one for `key`. */
    const closeFor = (key: string) => (cur: string | null) => (cur === key ? null : cur);
    const linkedBap = linkBaptisms(baptisms ?? [], detail);
    // The Baptisms entry rides alongside SERVICE_SECTIONS's own three, in the
    // same order the cards actually sit in the page — the header takes this
    // list rather than holding a second const of its own, so the two can
    // never disagree about which sections exist for THIS service. Only when
    // the service has a linked session: a nav entry that comes and goes read
    // as a fault before this card had anything real to show, and it still
    // would if it appeared for every ordinary Sunday.
    const sections = linkedBap.length > 0
      ? [SERVICE_SECTIONS[0], { id: "history-baptisms", label: "Baptisms" }, ...SERVICE_SECTIONS.slice(1)]
      : SERVICE_SECTIONS;
    async function copyServiceReport() {
      // The page opens before the attendance and sound are read, and a report
      // copied then would leave them out without saying so.
      if (openAttendance.value === null || splPending) {
        toast.info("This service is still loading — copy the report once its charts appear");
        return;
      }
      await copyReport(buildReport(det, attendance, spl, linkedBap), "history");
    }
    /**
     * Whether the rows' typed times may be dropped. Each row saves with its own
     * Save; closing or reopening the form, or leaving the service, drops what
     * was typed and not saved, so that asks first. A row whose Save is out is
     * not unsaved.
     */
    async function mayDropRows(): Promise<boolean> {
      const unsaved = det.items.filter((it) => itemTimesDirty(it) && !rowWrites.has(rowKey(it))).length;
      if (!editingTimes || unsaved === 0) return true;
      return confirm({
        title: "Discard unsaved item times?",
        message: `${unsaved === 1 ? "One item has" : `${unsaved} items have`} times typed but not saved. Each item saves with the Save beside it.`,
        confirmLabel: "Discard",
        destructive: true,
      });
    }
    async function startEditTimes() {
      if (!(await mayDropRows())) return;
      // In the APP's zone, the one the server dates the service in. This
      // browser's own zone put an evening service a day out whenever its
      // calendar had rolled past the app's, and the stamps it sent back moved
      // the whole service a day.
      setEditZone(zone);
      // Every field renders from the record until it is typed in.
      setEditStart(null);
      setEditEnd(null);
      setItemTimeDraft({});
      setMergingFor(null);
      setEditingFor(det.serviceKey);
    }
    /**
     * Send only the fields the operator changed.
     *
     * A field never typed in, or typed back to what the record says now, is not an
     * edit. Sending it back anyway is how pressing Save on an untouched form re-windowed a
     * service, and a re-window can trim recorded data. A blank field means
     * "leave it", as it always has.
     *
     * The start resolves to the day nearest the recorded start; the end to the
     * first reading of its time after the start, so a service that ran past
     * midnight ends on the next day.
     */
    async function toggleMerge() {
      if (!(await mayDropRows())) return;
      setMergingFor(merging ? null : det.serviceKey);
      setEditingFor(null);
    }
    async function saveTimes() {
      if (await mayDropRows()) await sendTimes(false);
    }
    async function cancelEditTimes() {
      if (await mayDropRows()) setEditingFor(closeFor(det.serviceKey));
    }
    async function sendTimes(trim: boolean) {
      const key = det.serviceKey;
      if (!stillOn(key, trim ? "Trim" : "Times")) return;
      const z = editZone;
      const recordedStart = Date.parse(det.startedAt);
      const startedAt = editStart !== null && editStart !== toZonedTimeInput(det.startedAt, z)
        ? fromZonedTimeInput(editStart, recordedStart, z)
        : undefined;
      const startMs = startedAt ? Date.parse(startedAt) : recordedStart;
      const endedAt = editEnd !== null && editEnd !== toZonedTimeInput(det.endedAt, z)
        ? fromZonedTimeInput(editEnd, Number.isFinite(startMs) ? startMs + HALF_DAY_MS : Date.parse(det.endedAt ?? ""), z)
        : undefined;
      if (!startedAt && !endedAt) {
        setEditingFor(closeFor(key));
        return;
      }
      try {
        await invoke("history:editWindow", { serviceKey: key, startedAt, endedAt, ...(trim ? { trim } : {}) });
        setEditingFor(closeFor(key));
        setReloadKey((k) => k + 1);
        toast.success("Service times updated");
      } catch (e) {
        // A window that would delete recorded data is refused until the operator
        // says it is meant. The refusal names what would go.
        if ((e as ApiError).code === "trims-data" && !trim) {
          if (await confirm({
            title: "Delete what falls outside?",
            message: errorMessage(e),
            confirmLabel: "Trim",
            destructive: true,
          })) await sendTimes(true);
          return;
        }
        reportEditFailure("history", "update times", e, "Couldn't update times");
      }
    }
    async function recalc() {
      try {
        await invoke("history:recalcAttendance", { serviceKey: det.serviceKey });
        setReloadKey((k) => k + 1);
        toast.success("Attendance recalculated");
      } catch (e) {
        // Say why: a service still recording, or one whose record could not be
        // saved yet, is refused with a reason the operator can act on.
        reportEditFailure("history", "recalculate attendance", e, "Recalculate failed");
      }
    }
    async function rebuildFromRaw() {
      if (!(await confirm({
        title: "Rebuild from raw?",
        message:
          "Recomputes this recording's item timings, sound levels and attendance from the raw rows in the data archive. Your per-item time corrections are kept — they sit over the rebuilt run. Baptism sessions are merged instead of replaced: updated or added, never deleted — a session removed from Past sessions can come back. The raw rows themselves are not touched.",
        confirmLabel: "Rebuild",
        destructive: true,
      }))) return;
      try {
        const out = await invoke<RebuildOutcome>("history:rebuild", { serviceKey: det.serviceKey });
        setReloadKey((k) => k + 1);
        const msg = describeRebuild(out);
        if (out.failed.length) toast.error(msg);
        else toast.success(msg);
      } catch (e) {
        // Say why. The most likely refusal — the service is still recording —
        // is one the operator can act on.
        reportEditFailure("history", "rebuild history", e, "Rebuild failed");
      }
    }
    async function doResetPacing() {
      if (!(await confirm({
        title: "Reset pacing?",
        message: "Items before now stop counting toward the pacing readout. The recording itself is untouched.",
        confirmLabel: "Reset pacing",
      }))) return;
      try {
        await invoke("serviceTimeline:resetPacing");
        toast.success("Pacing reset");
        // Broadcasts service-timeline:history → detail refreshes via the SSE handler.
      } catch (e) {
        toast.error(`Couldn't reset pacing: ${errorMessage(e)}`);
        logFailure("history", "reset pacing", e);
      }
    }
    // Other same-day recordings this one could merge into (fix a mis-split service).
    const mergeCandidates = (list ?? []).filter((s) => s.serviceKey !== det.serviceKey && s.serviceDate === det.serviceDate);
    async function doMerge() {
      const source = det.serviceKey;
      const tgt = mergeCandidates.find((s) => s.serviceKey === mergeTarget);
      if (!tgt) {
        setMergeTarget("");
        toast.error("Merge not sent: the service it was going into is no longer listed. Pick it again.");
        return;
      }
      if (!(await confirm({
        title: `Merge into "${tgt.planTitle ?? "the selected service"}"?`,
        message: "This recording's items + attendance samples move into the selected service (matching items aren't duplicated), then THIS record is deleted. Use to reunite a service that was split across two records.",
        confirmLabel: "Merge + delete this",
        destructive: true,
      }))) return;
      if (!stillOn(source, "Merge")) return;
      try {
        const merged = await invoke<{ readersNotTold?: string[]; itemTimeEditsDropped?: { runs: string[] }[]; ownItemTimeEditsDropped?: { runs: string[] }[] }>("history:merge", { sourceKey: source, targetKey: tgt.serviceKey });
        setMergingFor(closeFor(source));
        setMergeTarget("");
        setSelectedKey(tgt.serviceKey); // jump to the record we merged into
        reload(); // drop the now-deleted source from the list (avoid a dead row)
        // mergeServiceRecords deletes the source's attendance record too (same
        // serviceKey the timeline's own reload() above just dropped). Its
        // attendance:removed push drops the row as well; this drops it now,
        // before that push arrives. Left in attList, the source's entry would
        // draw an attendance-only "no items recorded" row and an extra Trends
        // point (rows/Trends both derive from list + attList). Same as
        // deleteService's optimistic removal just above.
        setAttList((prev) => prev.filter((a) => a.serviceKey !== source));
        setReloadKey((k) => k + 1);
        // Corrections the merge did not keep: the operator is told how many,
        // whose, and where their times are.
        const count = (list?: { runs: string[] }[]) => (list ?? []).reduce((n, d) => n + d.runs.length, 0);
        const notApplied = count(merged.itemTimeEditsDropped);
        const removed = count(merged.ownItemTimeEditsDropped);
        const lost: string[] = [];
        if (notApplied) {
          lost.push(`${notApplied} time correction${notApplied === 1 ? "" : "s"} from "${det.planTitle ?? "the merged recording"}" ${notApplied === 1 ? "was" : "were"} not applied`);
        }
        if (removed) {
          lost.push(`${removed} time correction${removed === 1 ? "" : "s"} on this service no longer fit${removed === 1 ? "s" : ""} it and ${removed === 1 ? "was" : "were"} removed`);
        }
        // The times they set are on the server log line, so each can be entered again.
        const corrections = lost.length ? `${lost.join(", and ")}; ${notApplied + removed === 1 ? "its" : "their"} times are in the server log.` : "";
        // Rows a hold kept back were written, but a page that shows them (the
        // Baptisms lane) was not told: the merge is done, that page is stale.
        // That sentence comes first, as the one to act on now; the corrections after it.
        if ((merged.readersNotTold?.length ?? 0) > 0) {
          const stale = "Merged, but a page showing this service may be out of date until it is reloaded. The server log says which.";
          toast.error(corrections ? `${stale} Also, ${corrections}` : stale);
        } else if (corrections) toast.info(`Merged. ${corrections}`);
        else toast.success("Merged");
      } catch (e) {
        // A merge stopped part-way says what had moved and what Merge again
        // does: kept up until dismissed, as it is read before acting.
        if ((e as ApiError).code === MERGE_STOPPED_PART_WAY) {
          toast.error(`Merge failed: ${mergeStoppedNotice(e as ApiError, list, source, tgt.serviceKey)}`, { sticky: true });
          logFailure("history", "merge services", e);
        } else reportEditFailure("history", "merge services", e, "Merge failed");
      }
    }
    /** An item stamp as its field shows it: seconds, unlike the service window
     *  above, because an item's whole point is its DURATION and a
     *  minute-resolution field cannot say "two minutes" about something that
     *  started at 20:15:33. In the form's pinned zone, like the window's. A
     *  typed time resolves to the day nearest the stamp it corrects, so an item
     *  that ran after midnight keeps its own date. */
    const itemTimeInput = (iso: string | null) => toZonedTimeInput(iso, editZone, { seconds: true });
    /** The values a row's two fields show: what has been typed, else the record. */
    function draftFor(it: ServiceTimelineItem): { start: string; end: string } {
      return { start: itemTimeInput(it.startedAt), end: itemTimeInput(it.endedAt), ...itemTimeDraft[rowKey(it)] };
    }
    function setDraft(it: ServiceTimelineItem, patch: Partial<{ start: string; end: string }>) {
      const key = rowKey(it);
      setItemTimeDraft((d) => ({ ...d, [key]: { ...d[key], ...patch } }));
    }
    function itemTimesDirty(it: ServiceTimelineItem): boolean {
      const d = draftFor(it);
      return d.start !== itemTimeInput(it.startedAt) || d.end !== itemTimeInput(it.endedAt);
    }

    /**
     * One run's correction. The server broadcasts the record it then answers with,
     * overlay applied, so the push is as good as the answer and a newer one is
     * better. The answer is shown only when no push reached this tab while the
     * request was out: a client whose stream had dropped, or a round trip longer
     * than the push, still sees its row change. An answer for a service the
     * page has since left is dropped: that page's own read shows the truth.
     */
    function setItemTimes(run: { itemId: string; sequence: number } & ItemTimesSent) {
      const key = det.serviceKey;
      return applyReplyUnlessPushed(
        "service-timeline:history",
        () => invoke<ServiceTimeline>("history:setItemTimes", { serviceKey: key, ...run }),
        (saved) => {
          if (saved?.serviceKey === key && Array.isArray(saved.items) && selectedKeyRef.current === key) openRecord.set((prev) => upsertByServiceKey(prev ?? [], saved));
        },
      );
    }

    /**
     * Save ONE row.
     *
     * Per row rather than one Save for the whole table, unlike the service
     * window form above it. That form posts a single request carrying both of
     * its fields; item corrections are one request per row, so a single Save
     * would fan out N of them and could half-succeed — and there is no honest
     * thing to put in the toast when it does. The counted checkbox in the same
     * row already commits on its own for the same reason.
     */
    async function saveItemTimes(it: ServiceTimelineItem) {
      // Only the fields typed in, and the server keeps the other as it stands: the
      // record here can be older than another desk's edit of it.
      const { start, end } = itemTimeDraft[rowKey(it)] ?? {};
      // The RECORDED stamps — what the fields are compared against, and the anchor
      // for the date an HH:MM:SS is put back onto.
      const wasStart = it.editedFrom?.startedAt ?? it.startedAt;
      const wasEnd = it.editedFrom?.endedAt ?? it.endedAt;
      /**
       * null for a field that still reads what was recorded.
       *
       * Not merely tidy: the fields carry whole seconds and the recorder writes
       * milliseconds, so sending an untouched Started back put a 0.9s override on
       * it — the row was marked edited for a field nobody touched, and Reset had
       * something to undo that had never been done. A blank field clears the
       * override too, rather than meaning midnight.
       *
       * `recorded` being null means the recorder never wrote that stamp — an item
       * still on air has no end — so there is nothing for a typed value to match
       * and ANY typed value is an edit. Comparing against the start instead, as
       * this used to, meant typing the item's own start time into its empty Ended
       * field silently cleared the field rather than saving it. The start is
       * still the DATE the time is put back onto, which is all it was ever good
       * for here.
       */
      const field = (typed: string, recorded: string | null) => {
        if (!typed) return null;
        if (recorded != null && typed === itemTimeInput(recorded)) return null;
        return fromZonedTimeInput(typed, Date.parse(recorded ?? it.startedAt), editZone) ?? null;
      };
      const times: ItemTimesSent = {};
      if (start !== undefined) times.startedAt = field(start, wasStart);
      if (end !== undefined) times.endedAt = field(end, wasEnd);
      await commitRow(it, times, "Item times updated", "Couldn't update this item");
    }

    /**
     * Write one row's times, Save's or Reset's: one write per row at a time, so
     * the two cannot race. Either way the draft goes and the row renders from
     * the record — for Reset, "put it back" has to work mid-edit, which is
     * exactly when an operator wants it.
     */
    async function commitRow(it: ServiceTimelineItem, times: ItemTimesSent, done: string, failed: string) {
      const key = rowKey(it);
      await oneRowWrite(key, async () => {
        try {
          await setItemTimes({ itemId: it.itemId, sequence: it.sequence, ...times });
          setItemTimeDraft((prev) => {
            const next = { ...prev };
            delete next[key];
            return next;
          });
          toast.success(done);
        } catch (e) {
          reportEditFailure("history", "set an item's times", e, failed, it.itemId);
        }
      });
    }
    /** Run one write per key at a time; its controls are disabled meanwhile. */
    async function oneRowWrite(key: string, run: () => Promise<void>) {
      if (rowWrites.has(key)) return;
      setRowWrites((s) => new Set(s).add(key));
      try {
        await run();
      } finally {
        setRowWrites((s) => {
          const next = new Set(s);
          next.delete(key);
          return next;
        });
      }
    }
    const countedKey = (it: ServiceTimelineItem) => `counted:${it.itemId}`;

    /** The box's own new value, sent once: a second click before the push
     *  that flips it lands would send the same value again. */
    async function toggleCounted(item: ServiceTimelineItem, counted: boolean) {
      // Broadcasts service-timeline:history → detail refreshes via the SSE handler.
      await oneRowWrite(countedKey(item), async () => {
        try {
          await invoke("history:setItemCounted", { serviceKey: det.serviceKey, itemId: item.itemId, counted });
        } catch (e) {
          reportEditFailure("history", "set an item counted", e, "Couldn't update", item.itemId);
        }
      });
    }
    // The include/exclude checkbox column only shows while editing times.
    // A narrow table drops #, Plan, Started and Ended (the `wideOnly` cells) so
    // the item name isn't crushed. Keyed to the TABLE's width (`@container` on
    // it), not the viewport's: beside the rail at 640px the full grid needed more
    // than the table had, and its overflow-hidden clipped Started and Ended away.
    // Templates must match the visible cells. Started and Ended are wider in edit
    // mode because they hold an HH:MM:SS field there, so edit mode needs 42rem of
    // table where reading needs 35.
    const { gridCols, wideOnly } = editingTimes
      ? {
          gridCols: "grid-cols-[1.4rem_1fr_3.5rem_3rem] @min-[42rem]:grid-cols-[1.4rem_1.6rem_1fr_4rem_4rem_4rem_7rem_7rem]",
          wideOnly: "@max-[42rem]:hidden",
        }
      : {
          gridCols: "grid-cols-[1fr_3.5rem_3rem] @min-[35rem]:grid-cols-[1.6rem_1fr_4rem_4rem_4rem_4.5rem_4.5rem]",
          wideOnly: "@max-[35rem]:hidden",
        };
    // Series · service type · date · time, in one muted line. Blank parts drop
    // out rather than leaving a dangling separator.
    const metaLine = [
      detail.seriesTitle,
      detail.serviceTypeName,
      fmtDate(detail.startedAt),
      fmtTime(detail.serviceTimeStartsAt ?? detail.startedAt),
    ].filter(Boolean).join(" · ");
    return (
      <div className="flex flex-col gap-4">
        <ServiceHeader
          timeline={detail}
          attendance={attendance ?? selectedRow?.attendance ?? null}
          spl={spl}
          plot={plotPrefs}
          soundUnavailable={detailFailed.has("spl")}
          soundLoading={splPending}
          now={nowTick}
          readOnly={readOnly}
          meta={metaLine}
          sections={sections}
          onBack={() => void mayDropRows().then((drop) => drop && setSelectedKey(null))}
          onEditTimes={() => void startEditTimes()}
          onCopyReport={copyServiceReport}
          onMerge={mergeCandidates.length > 0 ? () => void toggleMerge() : undefined}
          onRebuild={() => void oneAtATime(rebuildFromRaw)}
          onDelete={() => void oneAtATime(() => deleteService(det.serviceKey, det.planTitle ?? det.serviceKey))}
          onResetPacing={() => void oneAtATime(doResetPacing)}
          busy={busy}
        />
        {merging && (
          <div className="flex flex-wrap items-end gap-3 rounded-lg border border-warn-9/40 bg-warn-9/8 p-3">
            <label className="flex flex-col gap-1 text-caption2 text-fg-muted">
              Merge this recording into
              <Select value={mergeTarget} onValueChange={setMergeTarget}>
                <SelectTrigger className="h-auto rounded-md border-line-strong bg-field px-2 py-1 text-caption1 text-fg">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="">Select a service…</SelectItem>
                  {mergeCandidates.map((s) => (
                    <SelectItem key={s.serviceKey} value={s.serviceKey}>
                      {recordingName(s)}{startsAt(s) ? ` · ${startsAt(s)}` : ""} · {s.items.length} items
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <Button variant="accent" size="small" disabled={!mergeTarget || busy} onClick={() => void oneAtATime(doMerge)}>Merge + delete this</Button>
            <Button variant="transparent" size="small" onClick={() => setMergingFor(null)}>Cancel</Button>
            <span className="text-caption2 text-fg-muted flex-1 min-w-[14rem]">
              Moves this recording's items + attendance samples into the chosen service (matching items aren't duplicated), then deletes this record. For reuniting a service split across two records (e.g. one that overran into the next occurrence).
            </span>
          </div>
        )}
        {editingTimes && (
          <div className="flex flex-wrap items-end gap-3 rounded-lg border border-line bg-fill/40 p-3">
            <label className="flex flex-col gap-1 text-caption2 text-fg-muted">
              Start
              <TimeField value={editStart ?? toZonedTimeInput(det.startedAt, editZone)} onChange={(e) => setEditStart(e.target.value)} />
            </label>
            <label className="flex flex-col gap-1 text-caption2 text-fg-muted">
              End
              <TimeField value={editEnd ?? toZonedTimeInput(det.endedAt, editZone)} onChange={(e) => setEditEnd(e.target.value)} />
            </label>
            <Button variant="accent" size="small" disabled={busy} onClick={() => void oneAtATime(saveTimes)}>Save</Button>
            <Button variant="transparent" size="small" onClick={() => void cancelEditTimes()}>Cancel</Button>
            <Button variant="transparent" size="small" disabled={busy} onClick={() => void oneAtATime(recalc)} tooltip="Re-derive peak/min from samples without changing the window">Recalculate</Button>
            <span className="text-caption2 text-fg-muted flex-1 min-w-[14rem]">
              {/* The zone, said only when it differs from this browser's: the
                  rundown's read-only times are still in the browser's zone, and
                  two columns of times an hour or a day apart with nothing to say
                  why reads as a fault. In the hint, not beside the fields, so it
                  takes the hint's own type and place. */}
              {editZone !== hostTimeZone() && (
                <>Times are in <strong className="font-medium text-fg">{editZone}</strong>, the app's time zone. </>
              )}
              Trims attendance samples + SPL/timing items outside the window and recomputes peak, min, and durations — asking first when that would delete any. Applies to all three records for this service. Each item's own Started and Ended are editable in the table below — save a row to correct it, Reset to put the recorded times back; neighbouring items do not move. <strong className="font-medium text-fg">Rebuild from raw</strong>, in the header above, goes further: it discards the stored timing/sound/attendance summaries and derives them again from the archived rows, keeping your item corrections — and merges this service's baptism sessions in from their own raw rows, updating or adding but never deleting.
            </span>
          </div>
        )}

        {/* Three cards under the header, one per nav anchor. The links are real
            anchors and the header is sticky; what keeps a jump from landing the
            heading UNDER the header is the scrolling pane's own scroll padding,
            measured from this header (shell.tsx). */}
        <SectionCard id="history-rundown" title="Rundown">
        {unreadableItemsNote(detail)}
        {/* The app's type scale, not the table's own: 10px uppercase headers
            over 13px rows, every number mono and tabular so the columns line up
            down the page. */}
        <div className="@container flex flex-col overflow-hidden rounded-lg border border-line">
          <div
            data-testid="rundown-header"
            className={`grid ${gridCols} gap-2 border-b border-line bg-fill px-3 py-2 text-[10px] font-semibold uppercase tracking-[0.1em] text-fg-subtle`}
          >
            {editingTimes && (
              <Tooltip label="Whether this item counts toward the service timers">
                <span className="text-center">✓</span>
              </Tooltip>
            )}
            <span className={cn("", wideOnly)}>#</span><span>Item</span><span className={cn("text-right", wideOnly)}>Plan</span><span className="text-right">Actual</span><span className="text-right">Δ</span><span className={cn("text-right", wideOnly)}>Started</span><span className={cn("text-right", wideOnly)}>Ended</span>
          </div>
          {detail.items.map((it, i) => {
            const itemLive = it.endedAt == null;
            const counted = isCountedItem(it, detail); // buffer + pre-service shown but not totaled
            const delta = it.plannedLengthSec != null && it.actualDurationSec != null ? it.actualDurationSec - it.plannedLengthSec : null;
            const deltaColor = delta == null ? "text-fg-subtle" : delta > 30 ? "text-danger-11" : delta < -30 ? "text-accent" : "text-fg-muted";
            // `editedFrom` is set by the server's overlay and only on a row that
            // actually differs from what was recorded — the marker cannot lie.
            const edited = it.editedFrom != null;
            const draft = draftFor(it);
            const dirty = itemTimesDirty(it);
            const saving = rowWrites.has(rowKey(it));
            return (
              // Keyed by sequence too: a plan item can run twice in one record
              // (reprised, or a second service caught before the split), and a
              // duplicate React key drops the second row's state onto the first.
              <div key={rowKey(it)} className={`grid ${gridCols} items-center gap-2 px-3 py-1.5 text-footnote ${i % 2 ? "bg-fill/40" : ""} ${counted ? "" : "opacity-55"}`}>
                {editingTimes && (
                  <Tooltip
                    label={counted ? "Counted in the service timers — click to exclude" : "Excluded from the service timers — click to include"}
                  >
                    <Checkbox
                      checked={counted}
                      disabled={rowWrites.has(countedKey(it))}
                      onCheckedChange={(c) => void toggleCounted(it, c === true)}
                      className="justify-self-center"
                      aria-label={counted ? "Counted in the service timers" : "Excluded from the service timers"}
                    />
                  </Tooltip>
                )}
                <span className={cn("font-mono tabular-nums text-fg-subtle", wideOnly)}>{i + 1}</span>
                <span className="truncate text-fg">
                  {it.title || "—"}
                  {itemLive && <span className="ml-1.5 text-caption2 text-live-11">live</span>}
                  {!counted && <span className="ml-1.5 text-caption2 italic text-fg-subtle">not counted</span>}
                  {edited && (
                    <Tooltip label={editedTooltip(it)}>
                      <span className="ml-1.5 text-caption2 italic text-warn-11">edited</span>
                    </Tooltip>
                  )}
                  {editingTimes && dirty && (
                    <button
                      className={cn("ml-2 rounded-md border border-accent px-1.5 py-px align-middle text-caption2 text-accent hover:bg-accent/10", wideOnly)}
                      disabled={saving}
                      aria-label={`Save times — ${it.title || "item"}`}
                      onClick={() => void saveItemTimes(it)}
                    >
                      {saving ? "Saving…" : "Save"}
                    </button>
                  )}
                  {/* Offered whenever the row IS edited, dirty or not. Hidden
                      while dirty, an operator who started retyping had no way
                      back to the recording without first undoing their own
                      typing — and mid-edit is exactly when "put it back" is
                      wanted. Reset discards the draft along with the override. */}
                  {editingTimes && edited && (
                    <button
                      className={cn("ml-2 rounded-md border border-line-strong px-1.5 py-px align-middle text-caption2 text-fg-muted hover:bg-fill", wideOnly)}
                      disabled={saving}
                      aria-label={`Reset times — ${it.title || "item"}`}
                      onClick={() => void commitRow(it, { startedAt: null, endedAt: null }, "Item times reset to the recording", "Couldn't reset this item")}
                    >
                      Reset
                    </button>
                  )}
                </span>
                <span className={cn("text-right font-mono tabular-nums text-fg-muted", wideOnly)}>{counted ? fmtDur(it.plannedLengthSec) : "—"}</span>
                <span className="text-right font-mono tabular-nums text-fg">{itemLive ? "—" : fmtDur(it.actualDurationSec)}</span>
                <span className={`text-right font-mono tabular-nums ${deltaColor}`}>{!counted || itemLive ? "" : fmtDelta(delta)}</span>
                {editingTimes ? (
                  <>
                    {/* `placeholder` and `title` both: a time input shows no
                        placeholder in any browser that renders it natively, so
                        the hover text is the one an operator actually reads.
                        Clearing ONE field is how a single override is dropped
                        without touching the other — Reset drops both. */}
                    <TimeField
                      compact
                      step="1"
                      aria-label={`Started — ${it.title || "item"}`}
                      placeholder="clear to use the recorded start"
                      title="Clear this field to go back to the recorded start"
                      value={draft.start}
                      onChange={(e) => setDraft(it, { start: e.target.value })}
                      className={wideOnly}
                    />
                    <TimeField
                      compact
                      step="1"
                      aria-label={`Ended — ${it.title || "item"}`}
                      placeholder="clear to use the recorded end"
                      title="Clear this field to go back to the recorded end"
                      value={draft.end}
                      onChange={(e) => setDraft(it, { end: e.target.value })}
                      className={wideOnly}
                    />
                  </>
                ) : (
                  <>
                    <span className={cn("whitespace-nowrap text-right font-mono tabular-nums text-fg-muted", wideOnly)}>{it.startedAt ? fmtTime(it.startedAt) : "—"}</span>
                    <span className={cn("whitespace-nowrap text-right font-mono tabular-nums text-fg-muted", wideOnly)}>{it.endedAt ? fmtTime(it.endedAt) : "—"}</span>
                  </>
                )}
              </div>
            );
          })}
        </div>
        </SectionCard>

        {/* Baptism timings sit with the rundown above rather than after the audio:
            they are timing data, and on a baptism weekend they explain the overrun
            in the table right above them. Only rendered when a session links, so a
            normal service is unchanged — which is also why the nav entry above
            comes and goes with it, rather than sitting empty most weeks. The
            one exception is a read that failed: nothing here can tell a weekend
            without baptisms from one whose sessions did not load, so the card
            stays and says which.
            What was six flat tiles and a dead-end sentence pointing at the
            Baptisms tab is now the same stat strip, the same two-lane chart
            (read-only, HistorySessionChart in baptisms/session-chart.tsx —
            never a second copy of SessionSvg), and the per-person splits
            themselves, inline — restoring what an earlier pass through this
            page had removed, until this card existed to show it. */}
        {linkedBap.length > 0 ? (
          <SectionCard
            id="history-baptisms"
            title="Baptisms"
            // Never on the shared, read-only page: docs/display-urls.md's own
            // contract for that link is "shows nothing else of the app," and
            // this is real navigation INTO the operator app — the live
            // timer's Start testimonies, Undo, Reset, Rebuild from raw and
            // the Workflow toggle, not a read-only view of anything.
            headerRight={
              readOnly ? undefined : (
                <AppLink to="/baptism" className={cn(QUIET_LINK, "text-caption1")}>
                  Open in Baptisms →
                </AppLink>
              )
            }
          >
            <StatStrip figures={historyBaptismFigures(linkedBap, det.items)} hover={null} live={null} announce={false} />
            <HistorySessionChart serviceKey={det.serviceKey} sessions={linkedBap} items={det.items} />
          </SectionCard>
        ) : loadFailed.has("baptisms") ? (
          <SectionCard title="Baptisms">
            <ErrorNote>Couldn't load the baptism sessions, so any baptism timings for this service are missing.</ErrorNote>
          </SectionCard>
        ) : null}

        {/* Full attendance + sound detail for the same service occurrence — one
            place for everything about this service. Each is the shared chart
            module with its own strip and Customize; nothing here restyles them. */}
        <SectionCard id="history-attendance" title="Attendance">
          {attendance ? (
            <AttendanceDetail detail={attendance} timeline={detail} />
          ) : detailFailed.has("attendance") ? (
            <ErrorNote>Couldn't load the attendance for this service.</ErrorNote>
          ) : openAttendance.value === null ? (
            <ChartLoading what="attendance" />
          ) : (
            <p className="text-caption1 text-fg-muted">No attendance recorded for this service.</p>
          )}
        </SectionCard>
        <SoundSection spl={spl} plot={plotPrefs} failed={detailFailed.has("spl")} loading={splPending} timeline={detail} attendance={attendance} />
      </div>
    );
  }

  // ── Detail: a service that is only in the middle of its pre-service arrival
  // ramp — attendance recording has started, but the first PCO item hasn't
  // gone live yet, so there is no timeline record (and no rundown, stats or
  // report to build from one). `selectedRow` (built synchronously from
  // `list`/`attList`, no fetch involved) is what tells this apart from "the
  // timeline record for this key just hasn't loaded yet" — that case falls
  // through to the list view below until `detail` resolves, exactly as before.
  if (!detail && attendance && selectedRow && !selectedRow.timeline) {
    const live = attendance.endedAt == null;
    const lastOccupancy = attendance.samples[attendance.samples.length - 1]?.occupancy ?? 0;
    const statusText = live ? `${lastOccupancy.toLocaleString()} in the room now` : "no items recorded";
    return (
      <div className="flex flex-col gap-4">
        <AllServicesLink onClick={() => setSelectedKey(null)} />
        {/* The same vocabulary as a service's own page — the green `recording`
            pill, "Sound", and cards — rather than the red LIVE badge and
            border-t dividers this page kept while the other one moved on. It
            has no rundown and no KPIs to show, so it is not the ServiceHeader;
            it is the two cards that page shares with it. */}
        <div className="flex min-w-0 flex-col gap-1">
          <span className="flex items-center gap-2 text-title3 font-semibold text-fg">
            <span className="truncate">{attendance.planTitle ?? attendance.serviceKey}</span>
            {live && <RecordingPill />}
          </span>
          <span className="text-caption1 text-fg-muted">
            {fmtDate(attendance.startedAt)}
            {live
              ? ` · arriving · recording since ${fmtTime(attendance.startedAt)} · ${statusText}`
              : ` · recorded ${fmtTime(attendance.startedAt)}–${fmtTime(attendance.endedAt as string)} · ${statusText}`}
          </span>
        </div>
        <p className="text-caption1 text-fg-muted">
          Item timings appear here when the first item goes live in Planning Center.
        </p>
        <SectionCard id="history-attendance" title="Attendance">
          <AttendanceDetail detail={attendance} timeline={null} />
        </SectionCard>
        <SoundSection spl={spl} plot={plotPrefs} failed={detailFailed.has("spl")} loading={splPending} timeline={detail} attendance={attendance} />
      </div>
    );
  }

  // ── Detail: a service whose own record could not be read — or, for one
  // still arriving, whose attendance could not, which is all it has. Without
  // this the click fell through to the list below and nothing seemed to happen.
  if (
    !detail &&
    selectedKey &&
    (detailFailed.has("record") || (detailFailed.has("attendance") && !!selectedRow && !selectedRow.timeline))
  ) {
    return (
      <div className="flex flex-col gap-4">
        <AllServicesLink onClick={() => setSelectedKey(null)} />
        <ErrorNote>Couldn't load this service's record. Nothing has been changed; reload the page to try again.</ErrorNote>
      </div>
    );
  }

  // ── Detail: opened, with nothing to draw yet — a service still arriving,
  // whose attendance is all it has, or one the list does not hold. A key
  // nothing answers for still falls through to the list.
  if (selectedKey && (openRecord.value === null || openAttendance.value === null)) {
    return <ServiceLoading onBack={() => setSelectedKey(null)} />;
  }

  // ── List view: services for the selected day. ──
  return (
    <div className="@container flex flex-col gap-3">
      {/* Trends LEADS the page. It is the defining view of the tab: what a month
          of Sundays did, per service type, with the dates that explain a step
          marked under the axis. Below it, the calendar and the recorded-services
          list answer the narrower question of one day.
          There is no Overview card between them any more. Its five figures were
          an all-time blend across a service type, and every one of them — start,
          length, overrun, peak, level — is on the service page's own KPI row
          against the service it belongs to, where it means something specific.
          Export moved into the Recorded services header; it is not removed. */}
      <TrendsCard
        recordings={trendRecordings}
        clock={clock}
        soundUnavailable={loadFailed.has("spl")}
        loading={list === null || !attSettled || !splSettled}
        soundMetric={soundMetric}
        soundMetrics={soundMetrics}
        soundMetricKnown={trendsPrefs.known}
        // The shared /history link is read-only: it shows the organisation's
        // choice and offers no way to change it.
        onSoundMetric={readOnly ? undefined : trendsPrefs.chooseSoundMetric}
      />

      {/* Calendar (sticky) beside the month's services. The calendar decides
          which month both of them are about. There is no "Selected: …" summary
          card under it any more: the same two facts are the list's own header,
          and the day's services are one scroll away rather than hidden behind
          the other fifteen. */}
      {/* Calendar beside the list once the PAGE has room for both, not the
          viewport: the rail takes its share first, and a 640px breakpoint left
          the list 96px wide beside a 320px calendar. */}
      <div className="grid grid-cols-1 gap-5 @min-[43rem]:grid-cols-[320px_1fr] @min-[43rem]:items-start">
        <div className="@min-[43rem]:sticky @min-[43rem]:top-0 flex flex-col gap-3">
          <HistoryCalendar
            counts={dateCounts}
            selected={day}
            onPick={pickDay}
            onMonthChange={setViewMonth}
            zone={zone}
          />
        </div>

        {/* A CARD, like Trends above it and the calendar beside it — same
            border, radius and padding. It was flat on the page, so the one
            column an operator reads down was the only thing on the tab that did
            not sit on a surface. */}
        {/* `gap-3`, one card gap, between the header and the day groups and
            between one day group and the next. It is the clearance the selected
            day's ring stands in — see the ring's own note below — and 8px was
            less than the ring's own 12px inset, so the ring had nowhere to be. */}
        <section data-services-card className="@container su-card min-w-0 flex flex-col gap-3 px-4 py-3.5">
          {/* The card's own header: what the list is, what it is showing, and
              the Export control. Export used to be a full-width disclosure of
              its own above the calendar — a builder for a thing you do twice a
              year, given the width of the page. It is the same builder, behind
              a button, beside the list it exports. */}
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <h3 className="text-body font-semibold text-fg">Recorded services</h3>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span data-list-showing className="text-caption2 text-fg-subtle">
                Showing {fmtMonth(viewMonth ?? day?.slice(0, 7) ?? null)} · {plural(monthServices.length, "service")}
              </span>
              <ExportPopover
                from={expFrom}
                to={expTo}
                sheets={expSheets}
                onFrom={setExpFrom}
                onTo={setExpTo}
                onToggleSheet={toggleSheet}
                onDownload={downloadExport}
              />
            </div>
          </div>
          {/* Once for the whole list, never per row: a row that failed to
              learn its own baptism count looks IDENTICAL to one with a real
              zero, and there is no per-row way to spell "unknown" without a
              dash ROW_COLUMNS deliberately never puts under this figure. */}
          {loadFailed.has("baptisms") && (
            <p role="alert" className="text-caption2 text-danger-11">
              Baptism counts could not be loaded; the log has the details.
            </p>
          )}
          {monthGroups.map((group, gi) => (
            <div
              key={group.date}
              id={dayGroupId(group.date)}
              data-day-group={group.date}
              // The SELECTED day's group is ringed, which is what clicking a
              // calendar cell now does — with a scroll to it.
              className={cn(
                "flex scroll-mt-4 flex-col gap-2 rounded-xl",
                // 12px of air between the ring and what it rings; at 8px the day
                // label and the rows touched the ring's edge.
                //
                // THE VERTICAL INSET IS REAL SPACE, NOT BORROWED. `-m-3` pulled
                // all four edges back, so the ring drew 12px outside its own box
                // into whatever sat next to it: the card's header and the Export
                // button above, the next day group below, the card's own bottom
                // padding at the end of a month. Every one of those gaps is
                // smaller than 12px, so the ring touched all of them at once.
                // Only the SIDES still borrow, from the card's 16px of padding,
                // which leaves 4px and keeps every row aligned with the rows of
                // the days above and below it — a selected group indented 12px
                // from its neighbours is the other way this reads as broken.
                day === group.date && "bg-accent/6 ring-1 ring-accent/35 -mx-3 px-3 py-3",
              )}
            >
              <span className="text-caption1 text-fg-muted">{fmtDay(group.date)}</span>
              {/* The column header, ONCE for the whole list, under the first
                  day label — the mockup's shape. Repeating it under every day
                  made the column names the loudest thing in a month of
                  services: eight repetitions of "WHEN SERVICE PEAK RAN VS PLAN
                  PEAK DB" between nine rows.
                  The row's figures vary (a live recording has no `vs plan`), so
                  a row that has nothing for a column prints a dash under the
                  heading rather than closing the gap and sliding the rest
                  left — see ROW_COLUMNS. */}
              {gi === 0 && <ServiceRowHeader />}
              {group.services.map((row) => {
            // Attendance-only rows (arrival ramp, no timeline record yet) have no
            // items and no rundown to summarize — a separate, simpler card.
            if (!row.timeline) {
              const att = row.attendance!;
              const rowLive = att.endedAt == null;
              const lastOccupancy = att.samples?.at(-1)?.occupancy ?? 0;
              const caption = rowLive
                ? `${fmtTime(row.startsAt)} · arriving · ${lastOccupancy.toLocaleString()} in the room`
                : `${fmtTime(row.startsAt)} · no items recorded`;
              return (
                <div key={row.serviceKey} className={ROW_SURFACE}>
                  <button className="flex flex-1 min-w-0 items-center justify-between gap-3 px-3 py-2.5 text-left" onClick={() => setSelectedKey(row.serviceKey)}>
                    <div className="flex flex-col min-w-0">
                      <span className="text-body font-medium text-fg truncate">{row.planTitle ?? row.serviceKey}</span>
                      <span className="text-caption2 text-fg-subtle truncate">{caption}</span>
                    </div>
                    <span className="shrink-0 whitespace-nowrap text-caption1 text-fg-subtle tabular-nums">
                      recording since <span className="font-mono text-accent">{fmtTime(att.startedAt)}</span>
                    </span>
                    <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-fg-faint" />
                  </button>
                </div>
              );
            }
            const s = row.timeline;
            const live = s.endedAt == null;
            // The figures are the SERVICE PAGE's own, picked out of serviceKpis
            // by key — a row and the page it opens cannot quote two different
            // peaks for one recording. Live rows count up: `serviceKpis` passes
            // `now` into `summarize`, which adds the in-progress item's elapsed.
            const splRow = splByKey.get(s.serviceKey) ?? null;
            const { started, figures } = serviceRowFigures(
              s,
              row.attendance,
              splRow === "error" ? null : splRow,
              plotPrefs,
              live ? nowTick : undefined,
            );
            // A read that FAILED says so, rather than borrowing the sentence
            // for a service that genuinely recorded no sound.
            const shownFigures = splRow === "error" ? markSoundUnavailable(figures) : figures;
            const itemCount = plural(s.items.length, "item");
            // Not a new ROW_COLUMNS figure \u2014 that grid dashes out anything a
            // row has nothing for, which would put a dash under "Baptized" on
            // every ordinary Sunday. A service with none gains nothing at
            // all: no marker, no dash. The SAME linkBaptisms + baptismStats
            // pair the open service's own Baptisms card uses, so a row's
            // count and that service's page can never disagree about the
            // same service.
            //
            // The count itself lives on the droplet badge beside the title,
            // not in this joined subtitle: SERVICE is the row's only
            // flexible track, and a trailing "N baptized" here was the first
            // thing a narrow width truncated away \u2014 down to a bare,
            // numberless droplet at the widths where the calendar sits
            // beside the list. Leaving it off also gives seriesTitle and
            // itemCount more room before THEY are what gets clipped.
            const bapCount = baptismStats(linkBaptisms(baptisms ?? [], s)).people;
            const under = [s.seriesTitle, itemCount].filter(Boolean).join(" \u00b7 ");
            // FIXED columns, so the header above the group lines up with every
            // row under it. The figures are picked by key rather than taken in
            // order: a live recording has no `vs plan`, and closing the gap
            // slid Peak dB under the "VS PLAN" heading. A column with nothing
            // in it prints a dash.
            const byKey = new Map(shownFigures.map((f) => [f.key, f]));
            return (
              <div key={s.serviceKey} className={ROW_SURFACE}>
                <button
                  data-history-row={s.serviceKey}
                  className={cn(ROW_GRID, "min-w-0 flex-1 px-3 py-2.5 text-left")}
                  onClick={() => setSelectedKey(s.serviceKey)}
                >
                  {/* WHEN: the time, big, with the service type under it. Mono,
                      so a column of rows lines up on the colon, and in the
                      operator's own 12- or 24-hour format.
                      The "8:00 early" chip that used to sit beside it is gone:
                      it is not in the mockup, and it is one of the six KPIs on
                      the service page's own header, where it has the room to
                      say what it is measured against. */}
                  <span data-row-when className="flex min-w-0 flex-col">
                    {/* The live DOT rides with the start time, and the pill in
                        the SERVICE column says the word.
                        Not redundant — belt and braces on purpose. SERVICE is
                        the grid's only flexible track, so a long plan title
                        truncates the pill away with it. WHEN is the leftmost
                        column, so it is the one place a marker cannot be
                        squeezed out of. Six pixels beside a 42px time, rather
                        than the 84px pill that used to live here and truncated
                        "Weekend" to "W…". */}
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate font-mono text-footnote font-semibold tabular-nums text-fg">
                        {started.value}
                      </span>
                      {live && <RecordingDot label="recording" />}
                    </span>
                    <span className="truncate text-[11px] text-fg-subtle">{s.serviceTypeName ?? ""}</span>
                  </span>
                  {/* SERVICE: the plan title — with the recording pill after it
                      while the record is open — then its series and item count.
                      The pill sat in the WHEN column beside the service type,
                      where the two of them shared 104px: the pill does not
                      shrink, so the type took what was left and "Weekend" read
                      as "W…". It belongs here anyway. It says what is happening
                      to this RECORDING, and it is where the service page and the
                      arrival page both put it — after the title. */}
                  <span data-row-service className={cn("flex min-w-0 flex-col", ROW_PLACE.service)}>
                    {/* `overflow-hidden`, because the pill does not shrink. The
                        SERVICE track is the only flexible one, and a fixed-width
                        pill in a cell too narrow for it paints over the figure
                        in the next column instead of being clipped with the
                        title beside it. */}
                    <span className="flex min-w-0 items-baseline gap-1.5 overflow-hidden">
                      <span className="truncate text-footnote font-medium text-fg">{s.planTitle ?? s.serviceKey}</span>
                      {bapCount > 0 && (
                        // The badge, not the subtitle, is what a narrow width
                        // or the calendar-beside-list layout cannot truncate
                        // away — it sits beside the title itself. The digit is
                        // real text so it survives on its own; `role="img"`
                        // plus the full aria-label is the same pattern
                        // RecordingDot uses for a labelled glyph, so a screen
                        // reader hears "1 baptized" once rather than "droplet
                        // icon" and a bare "1" apart from each other.
                        <span
                          data-row-baptized
                          role="img"
                          aria-label={`${bapCount} baptized`}
                          title={`${bapCount} baptized`}
                          className="inline-flex shrink-0 items-center gap-0.5 self-center text-fg-subtle"
                        >
                          <DropletIcon aria-hidden className="size-3 shrink-0" />
                          <span aria-hidden className="text-[10px] font-medium tabular-nums">{bapCount}</span>
                        </span>
                      )}
                      {live && <RecordingPill />}
                    </span>
                    {under && <span className="truncate text-[11px] text-fg-subtle">{under}</span>}
                  </span>
                  {ROW_COLUMNS.map((col) => {
                    const f = byKey.get(col.key);
                    return (
                      <span key={col.key} data-row-figure={col.key} className="flex min-w-0 flex-col">
                        <span
                          className="truncate font-mono text-footnote tabular-nums"
                          style={{ color: f?.color ?? col.color ?? "var(--color-fg)" }}
                        >
                          {f?.value ?? "—"}
                        </span>
                        {/* The caption UNDER the value, the way the mockup has
                            it. `sub` wins when there is one: it is the only
                            thing that says WHY there is no number — "no sound
                            recorded", "sound unavailable" — and a bare dash
                            sends an operator to look at a meter that is fine. */}
                        <span
                          data-row-figure-note
                          className="truncate text-[10px] uppercase leading-tight tracking-wider text-fg-subtle @max-[46rem]:whitespace-normal"
                        >
                          {f?.sub ?? col.caption(f?.label)}
                        </span>
                      </span>
                    );
                  })}
                  {/* The row opens a page. Nothing on it said so — the whole
                      card was clickable and looked like a read-only summary. */}
                  <ChevronRightIcon aria-hidden className={cn("size-4 self-center justify-self-end text-fg-faint", ROW_PLACE.chevron)} />
                </button>
              </div>
            );
              })}
            </div>
          ))}
          {monthGroups.length === 0 && (
            <p className="text-caption1 text-fg-subtle">No services recorded in this month.</p>
          )}
        </section>
      </div>
    </div>
  );
}

/**
 * The Export builder, behind a button in the Recorded services header.
 *
 * Unchanged in what it does — a date range, a set of sheets, and a download of
 * the same `/api/history/export`. It was a full-width disclosure of its
 * own above the calendar, which gave a thing done twice a year the width of
 * the page and put it between the trends and the services. Beside the list it
 * exports is where it belongs.
 *
 * Read-only safe, so it is offered on the public /history page too — exporting
 * reads; it does not touch a record.
 */
function ExportPopover({
  from,
  to,
  sheets,
  onFrom,
  onTo,
  onToggleSheet,
  onDownload,
}: {
  from: string;
  to: string;
  sheets: Set<string>;
  onFrom: (v: string) => void;
  onTo: (v: string) => void;
  onToggleSheet: (id: string) => void;
  onDownload: () => void;
}) {
  return (
    <PopoverPrimitive.Root>
      <PopoverPrimitive.Trigger
        aria-label="Export"
        className={cn(
          "touch-target inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-field px-2 py-0.5",
          "text-caption2 text-fg-muted hover:bg-fill hover:text-fg",
          "focus:outline-none focus:border-focus focus:ring-1 focus:ring-focus",
          "data-[state=open]:border-focus data-[state=open]:text-fg",
        )}
      >
        <DownloadIcon className="size-3" /> Export
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          align="end"
          sideOffset={6}
          aria-label="Export"
          className={cn(
            "z-50 w-80 overflow-hidden rounded-md border border-line-strong bg-popover shadow-md backdrop-blur-xl",
            "data-[state=open]:animate-in data-[state=closed]:animate-out",
            "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
          )}
        >
          <div className="flex max-h-[min(28rem,var(--radix-popover-content-available-height))] flex-col gap-3 overflow-y-auto p-3">
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1 text-caption2 text-fg-subtle">
                From
                <input
                  type="date"
                  value={from}
                  onChange={(e) => onFrom(e.target.value)}
                  className="rounded-md border border-line-strong bg-field px-2.5 py-1 text-footnote text-fg"
                />
              </label>
              <label className="flex flex-col gap-1 text-caption2 text-fg-subtle">
                To
                <input
                  type="date"
                  value={to}
                  onChange={(e) => onTo(e.target.value)}
                  className="rounded-md border border-line-strong bg-field px-2.5 py-1 text-footnote text-fg"
                />
              </label>
              <span className="self-end pb-1.5 text-caption2 text-fg-subtle">Blank = all dates.</span>
            </div>
            {/* Each option is a whole selectable row rather than a bare control
                in a column: the hint sits under its label instead of trailing
                off it, and the target is big enough to hit on a tablet next to
                a console. */}
            <div className="flex flex-col gap-1">
              {EXPORT_SHEETS.map((s) => {
                const on = sheets.has(s.id);
                return (
                  <label
                    key={s.id}
                    className={cn(
                      "flex cursor-pointer items-start gap-2.5 rounded-lg border px-2.5 py-2 transition-colors",
                      on ? "border-accent/40 bg-accent/8" : "border-transparent hover:bg-fill",
                    )}
                  >
                    <Checkbox checked={on} onCheckedChange={() => onToggleSheet(s.id)} className="mt-0.5" />
                    <span className="min-w-0">
                      <span className="block text-footnote text-fg">{s.label}</span>
                      <span className="block text-caption2 text-fg-subtle">{s.hint}</span>
                    </span>
                  </label>
                );
              })}
            </div>
            <div>
              <Button variant="accent" size="small" disabled={sheets.size === 0} onClick={onDownload}>
                <DownloadIcon className="size-3.5" /> Download .xlsx
              </Button>
            </div>
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

/** Said on the card whose record it is about: every figure there leaves these items out. */
function unreadableItemsNote(record: ServiceTimeline | ServiceSplHistory | null) {
  const n = record?.unreadableItems?.length ?? 0;
  return n > 0 && <ErrorNote>{plural(n, "item")} could not be read. {n === 1 ? "It is" : "They are"} kept in the file.</ErrorNote>;
}

/**
 * The Sound card, identical in the full detail view and in the arrival-only
 * view — the two callers passed the same three props to the same markup
 * verbatim, which is how a fix to one of them (the KEYED BY THE RECORD note
 * below explains a real bug) would land in one copy and not the other.
 */
function SoundSection({
  spl,
  plot,
  failed,
  loading,
  timeline,
  attendance,
}: {
  spl: ServiceSplHistory | null;
  /** The page's plot preferences: what the title names and the card plots. */
  plot: PlotPrefs;
  /** The record could not be read, which is not a service with no sound. */
  failed: boolean;
  /** The record has not been read yet, which is not a service with no sound either. */
  loading: boolean;
  timeline: ServiceTimeline | null;
  attendance: ServiceAttendance | null;
}) {
  // The title names the plotted metric, from the SAME hook the card plots by.
  const plotted = usePlot(spl, plot);
  return (
    <SectionCard id="history-sound" title="Sound" titleDetail={plotted?.metric}>
      {unreadableItemsNote(spl)}
      {spl ? (
        <SplDetail
          // KEYED BY THE RECORD. The section fetches the raw series on
          // mount; without a key React keeps the same component across a
          // service switch and the previous service's line stays on screen
          // until the new fetch lands.
          key={spl.serviceKey}
          detail={spl}
          timeline={timeline}
          attendance={attendance}
          plot={plot}
        />
      ) : failed ? (
        <ErrorNote>Couldn't load the sound for this service.</ErrorNote>
      ) : loading ? (
        <ChartLoading what="sound" />
      ) : (
        <p className="text-caption1 text-fg-muted">No sound recorded for this service.</p>
      )}
    </SectionCard>
  );
}

/**
 * A chart card whose record is still being read: the strip, the plot and the
 * legend at the size they draw at, so the cards below do not move when they
 * arrive. Measured off the Attendance card at 1280: 40 + 255 + 16, gap-3. The
 * plot grows with its item lane's rows and the Sound card adds its item table
 * under it, so this is the common case, not every case. The Trends card's
 * loading state, for one service.
 */
function ChartLoading({ what }: { what: "attendance" | "sound" }) {
  return (
    <div data-history-loading={what} aria-busy="true" className="flex flex-col gap-3">
      <Skeleton className="h-10 w-full" />
      <Skeleton className="h-[255px] w-full" />
      <Skeleton className="h-4 w-1/2" />
      <span className="sr-only">Loading the {what}</span>
    </div>
  );
}

/**
 * A service opened before anything about it has been read. The way back is
 * real from the first frame; the rest is the page's shape.
 */
function ServiceLoading({ onBack }: { onBack: () => void }) {
  return (
    <div data-history-loading="service" aria-busy="true" className="flex flex-col gap-4">
      <AllServicesLink onClick={onBack} />
      <div className="flex flex-col gap-1.5">
        <Skeleton className="h-6 w-64 max-w-full" />
        <Skeleton className="h-4 w-96 max-w-full" />
      </div>
      <Skeleton className="h-[320px] w-full" />
      <span className="sr-only">Loading this service</span>
    </div>
  );
}

/** A time-of-day field. `compact` is the per-item size in the rundown table. */
function TimeField({ compact, className, ...rest }: React.ComponentProps<"input"> & { compact?: boolean }) {
  return (
    <input
      type="time"
      className={cn(
        "rounded-md border border-line-strong bg-field font-mono tabular-nums text-fg",
        compact ? "px-1.5 py-0.5 text-caption2" : "px-2 py-1 text-caption1",
        className,
      )}
      {...rest}
    />
  );
}

/**
 * One card on a service's page — Rundown, Attendance, Sound (and Baptisms on
 * the weekends it applies).
 *
 * `id` is the anchor the header's nav links to and the element its
 * IntersectionObserver watches, so a card without one is simply not in the nav.
 *
 * No scroll margin of its own: the scrolling pane reserves the sticky header's
 * height as scroll PADDING (shell.tsx), which covers an anchor jump to a card
 * and also the things nobody would put a margin on — a focused time field
 * inside this card, a find-in-page hit. Carrying both would add up and land
 * every jump a header's height too low.
 */
function SectionCard({
  id,
  title,
  titleDetail,
  headerRight,
  children,
}: {
  id?: string;
  title: string;
  /** Quiet text after the title, inside the heading: its accessible name reads
   *  "Sound · LAeq 2". The section's own aria-label stays the title alone,
   *  "Sound". */
  titleDetail?: string;
  /** A control beside the title, on the same row — the Baptisms card's own
   *  "Open in Baptisms" link. Absent for every other card today. */
  headerRight?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section
      id={id}
      aria-label={title}
      className="su-card flex flex-col gap-3 px-4 py-4 max-sm:px-3"
    >
      <div className="flex items-center gap-3">
        <h2 className="text-subheadline font-semibold text-fg">
          {title}
          {titleDetail && (
            <span data-card-title-detail className="font-medium text-fg-muted"> · {titleDetail}</span>
          )}
        </h2>
        {headerRight && <span className="ml-auto">{headerRight}</span>}
      </div>
      {children}
    </section>
  );
}

/**
 * The Baptisms card's own stat strip — the approved mockup's own six
 * figures, never the Baptisms tab's (Timed, Wall clock, Not counted and the
 * two averages): this card is about one recorded segment of a FINISHED
 * service, not a running session, and the two answer different questions.
 *
 * `items` is the service's own plan items — the exact ones HistorySessionChart
 * clips each session's own plan lane to (sessionWindow + clipToSession +
 * planLaneItems, session-lane.ts), so Vs plan can never name a different plan
 * than the chart draws right underneath it.
 */
export function historyBaptismFigures(sessions: readonly BaptismSession[], items: readonly ServiceTimelineItem[]): StatFigure[] {
  const stats = baptismStats(sessions);

  // Segment: each session's own WALL-CLOCK span (finishedAt − startedAt),
  // summed — never the sum of testimony+baptism time, which leaves out the
  // armed wait, the walk to the water and every pause (baptismStats' own
  // totalSec). A single session's own real start and end reads as a clock
  // range; more than one has no single range to show, so the sub names how
  // many sessions instead.
  const withWindows = sessions
    .map((s) => ({ s, w: sessionWindow(s.startedAt, s.finishedAt, { live: false, nowMs: 0 }) }))
    .filter((x): x is { s: BaptismSession; w: { startMs: number; endMs: number } } => x.w !== null);
  const segmentSec = withWindows.reduce((sum, { w }) => sum + (w.endMs - w.startMs) / 1000, 0);
  const segmentSub = withWindows.length === 1
    ? `${fmtTime(withWindows[0]!.s.startedAt)}–${fmtTime(withWindows[0]!.s.finishedAt)}`
    : withWindows.length > 1 ? `${withWindows.length} sessions` : undefined;

  // Vs plan: that same segment against the PLANNED length of the plan items
  // it spans, clipped the same way the chart's own plan lane is. A plan
  // recorded with no lengths at all (plannedLengthSec never set on any
  // spanned item) has nothing to compare against — a dash says so, rather
  // than treating the missing lengths as zero and reporting a huge, false
  // overrun.
  const laneItems = planLaneItems(items);
  const clipped = withWindows.flatMap(({ w }) => clipToSession(laneItems, w.startMs, w.endMs));
  const anyPlanned = clipped.some((it) => it.plannedSec != null);
  const plannedSec = clipped.reduce((sum, it) => sum + (it.plannedSec ?? 0), 0);
  const vsPlan: StatFigure = anyPlanned
    ? {
      key: "vsPlan",
      label: "Vs plan",
      value: fmtDelta(segmentSec - plannedSec),
      // Matches this page's own convention for an overrun figure (see
      // serviceKpis' Avg overrun) — coloured only when it actually ran over,
      // not for every signed value the way the mockup's own static example
      // happens to show one.
      color: segmentSec > plannedSec ? "var(--color-warn-11)" : undefined,
      sub: `${fmtDur(plannedSec)} planned`,
    }
    : { key: "vsPlan", label: "Vs plan", value: "—", sub: "the plan has no lengths to compare against" };

  // Longest: the person whose testimony and baptism together ran longest, as
  // the mockup defines it, with who, from whichever session it happened in.
  // Person numbers are per-session, the same numbering the People table and
  // the chart both already use for that session, never renumbered across
  // sessions. Only someone actually baptized (baptizeMs > 0) counts, matching
  // baptismStats' own "people" rule, so a testimony-only session names nobody.
  let longestMs = 0;
  let longestPerson: number | null = null;
  for (const s of sessions) {
    s.people.forEach((p, i) => {
      const totalMs = p.testimonyMs + p.baptizeMs;
      if (p.baptizeMs > 0 && totalMs > longestMs) {
        longestMs = totalMs;
        longestPerson = i + 1;
      }
    });
  }

  return [
    { key: "people", label: "Baptized", value: String(stats.people) },
    { key: "segment", label: "Segment", value: fmtDur(segmentSec), sub: segmentSub },
    // fmtDur(0) prints "0:00" — a real claim for an instant testimony/baptism,
    // false for one that has not happened yet. null reads as "—" (fmtDur's
    // own rule), the same call past-sessions.tsx and figures.ts make for the
    // identical shape.
    { key: "testimony", label: "Testimony", value: fmtDur(stats.testimonySec), color: "var(--color-accent)", sub: `avg ${fmtDur(stats.testified ? stats.avgTestimonySec : null)}` },
    { key: "baptism", label: "Baptism total", value: fmtDur(stats.baptismSec), color: "var(--color-live-11)", sub: `avg ${fmtDur(stats.people ? stats.avgBaptismSec : null)}` },
    { key: "longest", label: "Longest", value: longestPerson ? fmtDur(longestMs / 1000) : "—", sub: longestPerson ? `person ${longestPerson}` : undefined },
    vsPlan,
  ];
}
