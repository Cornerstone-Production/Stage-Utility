// history-export.ts — Builds a multi-sheet .xlsx export of service history.
//
// The Settings/History export panel picks a date range and which sheets to
// include; this assembles them from the three history stores (attendance,
// timeline, SPL) as tidy data — one observation per row, every sheet sharing a
// leading date/type/serviceKey so the result pivots cleanly in Excel/Sheets.
//
// Sheets are declared as column lists rather than built cell-by-cell: the header
// row, the widths and the per-row values all come from one place, so a column
// cannot drift out of step with its heading.

import writeXlsxFile, { type Cell, type Row } from "write-excel-file/node";

import { tableFeature, type TableSpec } from "./xlsx-table.js";
import { appTimeZone, zonedDateKey } from "./app-timezone.js";
import { isCalendarDate } from "./calendar-date.js";
import { safeFilename } from "./export-filename.js";
import { originFromHost } from "./http-origin.js";
import { scrub } from "./scrub.js";

import { attendanceStore } from "./attendance-store.js";
import { serviceTimelineStore } from "./service-timeline-store.js";
import { overlaidTimeline } from "./history-item-times.js";
import { splHistoryStore } from "./spl-history-store.js";
import { baptismStore } from "./baptism-store.js";

export type HistorySheet = "services" | "attendance" | "items" | "spl" | "baptisms";

export interface HistoryExportOptions {
  from?: string | null; // YYYY-MM-DD inclusive
  to?: string | null; // YYYY-MM-DD inclusive
  include: HistorySheet[];
  /** The exporting request's own `Host` header, so the Baptisms sheet's History
   *  column can build an absolute link — whichever hostname or port the browser
   *  actually used to reach this server, not this box's own idea of its address.
   *  A spreadsheet handed to someone outside Production must never carry a
   *  relative path that only resolves inside the app. */
  host?: string | null;
}

/**
 * A `from` or `to` that is not a real `YYYY-MM-DD` day. `status` 400: the caller
 * sent a bound that is not a date, which the route layer answers as a 400.
 *
 * The bounds arrive as raw query values and name the download, so they reach a
 * quoted Content-Disposition header: a quote broke the header open and a CR/LF
 * made writeHead throw after the whole workbook had been built.
 */
export class HistoryExportRangeRefused extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "HistoryExportRangeRefused";
  }
}

/** Throws unless each bound is absent (null or "", as the History page omits
 *  it) or a real calendar day. The value itself is never echoed: it is the
 *  untrusted text being refused. */
function checkRange(from: string | null | undefined, to: string | null | undefined): void {
  for (const [name, value] of [["from", from], ["to", to]] as const) {
    if (value && !isCalendarDate(value)) throw new HistoryExportRangeRefused(`${name} must be a date as YYYY-MM-DD`);
  }
}

const inRange = (date: string, from?: string | null, to?: string | null): boolean =>
  (!from || date >= from) && (!to || date <= to);

const durationSec = (startedAt: string | null | undefined, endedAt: string | null | undefined): number | null => {
  if (!startedAt || !endedAt) return null;
  const a = Date.parse(startedAt);
  const b = Date.parse(endedAt);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.round((b - a) / 1000) : null;
};

/**
 * Absolute link to the shared READ-ONLY History page for one service — `/history`,
 * never `/history/manage`, so a spreadsheet handed outside Production cannot open
 * into the operator app. Blank when either half is missing, or when the Host
 * header is not a plain host (originFromHost), since neither a relative path, a
 * link with nothing to open, nor whatever a client put in its Host belongs in
 * the cell.
 *
 * `service` is the param name `HISTORY_SERVICE_PARAM` defines in
 * service-history-section.tsx (renderer) — that file cannot be imported here, so
 * the name is repeated rather than shared, and would need to change in both
 * places together.
 */
const historyUrl = (host: string | null | undefined, serviceKey: string | null | undefined): string | null => {
  const origin = originFromHost(host, false);
  return origin && serviceKey ? `${origin}/history?service=${encodeURIComponent(serviceKey)}` : null;
};

/** Everything a cell can hold here. Dates are already ISO strings in the stores. */
type Scalar = string | number | null | undefined;

interface Column<T> {
  header: string;
  width: number;
  value: (row: T) => Scalar;
}

/** A cell needs an explicit type; blank and absent both render as an empty cell. */
function cell(v: Scalar): Cell {
  if (v == null || v === "") return null;
  return typeof v === "number" ? { value: v, type: Number } : { value: String(v), type: String };
}

/** "9:00 AM" from an ISO occurrence start, for telling same-day services apart. */
function serviceTimeLabel(iso: string | null | undefined): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  // Explicitly the APP's zone. Formatting in the server's locale meant a UTC host
  // exported a 10:30 service as "3:30 PM" — the column that exists to tell a 9am
  // from an 11am was naming neither.
  return new Date(t).toLocaleTimeString("en-US", {
    timeZone: appTimeZone(),
    hour: "numeric",
    minute: "2-digit",
  });
}

/** Songs are prefixed so a filter on the Item column isolates them — the recorded
 *  item type is what makes that possible, and it is absent on anything captured
 *  before the recorder began storing it, which reads as an ordinary item. */
function itemLabel(title: string, itemType?: string | null): string {
  return itemType === "song" ? `SONG: ${title}` : title;
}

/** Services in the order they happened: by day, then when each began (its
 *  scheduled time, else when it was recorded), then by key so two that share
 *  both still keep their rows together rather than interleaving. */
function byServiceStart(
  a: { serviceDate: string; serviceTimeStartsAt?: string | null; startedAt?: string | null; serviceKey: string },
  b: typeof a,
): number {
  const start = (r: typeof a) => r.serviceTimeStartsAt ?? r.startedAt ?? "";
  return (
    a.serviceDate.localeCompare(b.serviceDate) ||
    start(a).localeCompare(start(b)) ||
    a.serviceKey.localeCompare(b.serviceKey)
  );
}

/** A sheet is its bold header row followed by one row per record. */
function sheet<T>(name: string, columns: Column<T>[], rows: T[]) {
  return {
    sheet: name,
    columns: columns.map((c) => ({ width: c.width })),
    // Keep the headings visible while scrolling a few hundred rows.
    stickyRowsCount: 1,
    data: [
      columns.map((c): Cell => ({ value: c.header, type: String, fontWeight: "bold" })),
      ...rows.map((r): Row => columns.map((c) => cell(c.value(r)))),
    ],
  };
}

/**
 * Name the download after what is IN it. Previously every export was named for
 * the day it was made, so a full-year export and a single Sunday were
 * indistinguishable once saved.
 */
export function historyFileName(from?: string | null, to?: string | null): string {
  checkRange(from, to);
  const span = from && to ? (from === to ? from : `${from}_to_${to}`) : from ? `from-${from}` : to ? `through-${to}` : "all-dates";
  // Through the shared check as well: its header is written in remote-server.ts,
  // which builds the Content-Disposition value itself.
  return safeFilename(`stage-utility-history-${span}.xlsx`);
}

/** Assemble the workbook and return its bytes. */
export async function buildHistoryWorkbook(opts: HistoryExportOptions): Promise<Buffer> {
  const { from, to, include, host } = opts;
  // Before any store is read: a refused bound is the caller's mistake, never a
  // workbook built and then thrown away.
  checkRange(from, to);
  // Strict: a workbook missing the services whose files could not be read
  // reads as a complete report of what happened.
  const [attendance, timelines, spls, baptismSessions] = await Promise.all([
    attendanceStore.listStrict(),
    serviceTimelineStore.listStrict(),
    splHistoryStore.listStrict(),
    baptismStore.listSessionsStrict(),
  ]);

  const att = attendance.filter((a) => inRange(a.serviceDate, from, to));
  // Overlaid, not raw: the workbook is the operator's report of what happened,
  // and it must agree with the History panel. The archive bundle deliberately
  // does the opposite and exports raw records plus their itemTimeEdits, because
  // that one has to round-trip back into the store with Reset still working.
  const tl = timelines.filter((t) => inRange(t.serviceDate, from, to)).map((t) => overlaidTimeline(t));
  const spl = spls.filter((s) => inRange(s.serviceDate, from, to));
  // Unfiltered by date, so a baptism session's own service names its real
  // (zoned) date below regardless of whether that service itself falls in
  // range — see baptismDate.
  const timelineByKey = new Map(timelines.map((t) => [t.serviceKey, t]));

  type Timeline = (typeof tl)[number];
  type Attendance = (typeof att)[number];

  // One row per service — union of timeline + attendance keyed by serviceKey.
  // Built before the About sheet, which counts exactly these.
  const byKey = new Map<string, { t?: Timeline; a?: Attendance }>();
  for (const t of tl) (byKey.get(t.serviceKey) ?? byKey.set(t.serviceKey, {}).get(t.serviceKey)!).t = t;
  for (const a of att) (byKey.get(a.serviceKey) ?? byKey.set(a.serviceKey, {}).get(a.serviceKey)!).a = a;
  const serviceRows = [...byKey.values()].sort((x, y) => byServiceStart((x.t ?? x.a)!, (y.t ?? y.a)!));

  const sheets: ReturnType<typeof sheet>[] = [];
  // Which sheets are datasets. The About page is label/value pairs, so it gets no
  // table — Excel would happily make one and name its columns after the first row.
  const tabular: boolean[] = [];

  // About sheet — always included so the file is self-describing. Label/value
  // pairs rather than a table, so it is built directly instead of via `sheet()`.
  const aboutRow = (label: string, value: string): Row => [{ value: label, type: String, fontWeight: "bold" }, cell(value)];
  const aboutRows: Row[] = [
    aboutRow("Stage Utility", "Service history export"),
    aboutRow("Generated", new Date().toISOString()),
    aboutRow("Date range", `${from || "earliest"} → ${to || "latest"}`),
    aboutRow("Sheets", include.join(", ") || "(none)"),
    aboutRow("Services in range", String(serviceRows.length)),
  ];
  tabular.push(false);
  sheets.push({
    sheet: "About",
    columns: [{ width: 22 }, { width: 60 }],
    // Label/value pairs rather than a table, so nothing to freeze or filter.
    stickyRowsCount: 0,
    data: aboutRows,
  });

  if (include.includes("services")) {
    const rows = serviceRows;
    // A service is present if either store saw it, so the shared fields read
    // from whichever arrived — timeline first.
    const meta = (r: { t?: Timeline; a?: Attendance }) => (r.t ?? r.a)!;
    tabular.push(true);
    sheets.push(
      sheet<{ t?: Timeline; a?: Attendance }>(
        "Services",
        [
          { header: "Date", width: 12, value: (r) => meta(r).serviceDate },
          { header: "Scheduled", width: 20, value: (r) => meta(r).serviceTimeStartsAt ?? meta(r).startedAt ?? "" },
          { header: "Service type", width: 20, value: (r) => meta(r).serviceTypeName ?? meta(r).serviceTypeId ?? "" },
          { header: "Plan", width: 26, value: (r) => meta(r).planTitle ?? "" },
          { header: "Series", width: 22, value: (r) => meta(r).seriesTitle ?? "" },
          { header: "Started", width: 20, value: (r) => r.t?.startedAt ?? r.a?.startedAt ?? "" },
          { header: "Ended", width: 20, value: (r) => r.t?.endedAt ?? r.a?.endedAt ?? "" },
          {
            header: "Duration (s)",
            width: 12,
            value: (r) => durationSec(r.t?.startedAt ?? r.a?.startedAt, r.t?.endedAt ?? r.a?.endedAt),
          },
          { header: "Items", width: 8, value: (r) => (r.t ? r.t.items.length : null) },
          { header: "Peak attendance", width: 15, value: (r) => r.a?.peakAttendance ?? null },
          { header: "Peak in-room", width: 14, value: (r) => r.a?.peakOccupancy ?? null },
          { header: "Lowest in-room", width: 15, value: (r) => r.a?.minOccupancy ?? null },
          { header: "Total attendance", width: 16, value: (r) => r.a?.totalAttendance ?? null },
        ],
        rows,
      ),
    );
  }

  if (include.includes("attendance")) {
    // One row per attendance poll sample.
    const rows = att
      .flatMap((a) => a.samples.map((s) => ({ a, s })))
      .sort((x, y) => x.a.serviceDate.localeCompare(y.a.serviceDate) || x.s.t.localeCompare(y.s.t));
    tabular.push(true);
    sheets.push(
      sheet<(typeof rows)[number]>(
        "Attendance polls",
        [
          { header: "Date", width: 12, value: ({ a }) => a.serviceDate },
          { header: "Service type", width: 20, value: ({ a }) => a.serviceTypeName ?? a.serviceTypeId ?? "" },
          { header: "Timestamp", width: 22, value: ({ s }) => s.t },
          { header: "Attendance", width: 12, value: ({ s }) => s.attendance },
          { header: "In-room", width: 10, value: ({ s }) => s.occupancy },
          { header: "Phase", width: 10, value: ({ s }) => s.phase ?? "in-service" },
        ],
        rows,
      ),
    );
  }

  if (include.includes("items")) {
    // One row per PCO plan item (timing).
    const rows = tl
      .flatMap((t) => t.items.map((it) => ({ t, it })))
      .sort((a, b) => byServiceStart(a.t, b.t) || a.it.sequence - b.it.sequence);
    tabular.push(true);
    sheets.push(
      sheet<(typeof rows)[number]>(
        "PCO items",
        [
          { header: "Date", width: 12, value: ({ t }) => t.serviceDate },
          { header: "Service time", width: 13, value: ({ t }) => serviceTimeLabel(t.serviceTimeStartsAt) },
          { header: "Service type", width: 20, value: ({ t }) => t.serviceTypeName ?? t.serviceTypeId ?? "" },
          { header: "#", width: 6, value: ({ it }) => it.sequence },
          { header: "Item", width: 32, value: ({ it }) => it.title },
          { header: "Planned (s)", width: 12, value: ({ it }) => it.plannedLengthSec },
          { header: "Actual (s)", width: 12, value: ({ it }) => it.actualDurationSec },
          {
            header: "Delta (s)",
            width: 10,
            value: ({ it }) =>
              it.plannedLengthSec != null && it.actualDurationSec != null
                ? it.actualDurationSec - it.plannedLengthSec
                : null,
          },
          { header: "Pre-service", width: 12, value: ({ it }) => (it.preService ? "yes" : "") },
          { header: "Started", width: 22, value: ({ it }) => it.startedAt },
          { header: "Ended", width: 22, value: ({ it }) => it.endedAt ?? "" },
        ],
        rows,
      ),
    );
  }

  if (include.includes("spl")) {
    // Records made before per-metric stats existed hold a single metric in
    // maxSpl/leqSpl, named by the capture's own metricKey — so they still have a
    // column to land in rather than exporting as blanks.
    const statOf = (s: (typeof spl)[number], it: (typeof s.items)[number], key: string) =>
      it.metrics?.[key] ?? (s.metricKey === key ? { max: it.maxSpl, leq: it.leqSpl ?? null } : null);
    const metricKeys = [
      ...new Set(
        spl.flatMap((s) => [
          ...s.items.flatMap((it) => Object.keys(it.metrics ?? {})),
          ...(s.items.some((it) => it.maxSpl != null) && s.metricKey ? [s.metricKey] : []),
        ]),
      ),
    ].sort();
    const rows = spl
      .flatMap((s) => s.items.map((it) => ({ s, it })))
      // Chronological, then service, then plan order — a sheet meant for analysis
      // should not arrive in whatever order the store happened to hold.
      .sort(
        (a, b) =>
          a.s.serviceDate.localeCompare(b.s.serviceDate) ||
          (a.s.serviceTimeStartsAt ?? "").localeCompare(b.s.serviceTimeStartsAt ?? "") ||
          a.it.sequence - b.it.sequence,
      );

    // Identifying columns, shared by both shapes. Service time is what separates a
    // 9am from an 11am on the same date — without it the two are identical rows.
    const idColumns: Column<(typeof rows)[number]>[] = [
      { header: "Date", width: 12, value: ({ s }) => s.serviceDate },
      { header: "Service time", width: 13, value: ({ s }) => serviceTimeLabel(s.serviceTimeStartsAt) },
      { header: "Service type", width: 20, value: ({ s }) => s.serviceTypeName ?? s.serviceTypeId ?? "" },
      { header: "#", width: 6, value: ({ it }) => it.sequence },
      { header: "Item", width: 40, value: ({ it }) => itemLabel(it.title, it.itemType) },
    ];

    // WIDE — one row per item, every metric side by side. For reading, and for
    // comparing metrics on a single line.
    tabular.push(true);
    sheets.push(
      sheet<(typeof rows)[number]>(
        "SPL",
        [
          ...idColumns,
          ...metricKeys.flatMap((key): Column<(typeof rows)[number]>[] => [
            { header: `${key} Max`, width: 12, value: ({ s, it }) => statOf(s, it, key)?.max ?? null },
            { header: `${key} Leq`, width: 12, value: ({ s, it }) => statOf(s, it, key)?.leq ?? null },
          ]),
          { header: "Samples", width: 10, value: ({ it }) => it.sampleCount },
        ],
        rows,
      ),
    );

    // LONG — one row per item per metric. Harder to read, but it is the shape a
    // PivotTable wants: Metric becomes a field you drag, so any arrangement of
    // metric against date, service or item is a drag rather than a fresh export.
    // Combinations with no reading are dropped; a blank row is noise in a pivot.
    const longRows = rows.flatMap(({ s, it }) =>
      metricKeys
        .map((metric) => ({ s, it, metric, stat: statOf(s, it, metric) }))
        .filter((r) => r.stat && (r.stat.max != null || r.stat.leq != null)),
    );
    tabular.push(true);
    sheets.push(
      sheet<(typeof longRows)[number]>(
        "SPL data",
        [
          ...(idColumns as unknown as Column<(typeof longRows)[number]>[]),
          { header: "Metric", width: 16, value: (r) => r.metric },
          { header: "Max", width: 10, value: (r) => r.stat?.max ?? null },
          { header: "Leq", width: 10, value: (r) => r.stat?.leq ?? null },
          { header: "Samples", width: 10, value: ({ it }) => it.sampleCount },
        ],
        longRows,
      ),
    );
  }

  if (include.includes("baptisms")) {
    // One row per person, not per session: the timings are per person, and a
    // session is just when the operator started and stopped. Sessions carry the
    // service they were recorded in, so these line up with the other sheets by
    // date and time rather than needing to be matched by hand.
    //
    // Dated by the linked service's own zoned date, not a slice of the raw
    // `startedAt` ISO string — that string is UTC, so a session after 19:00
    // Chicago read as the next day and fell outside a date-bounded export that
    // should have included it. Falls back to the session's own startedAt,
    // zoned, only for a session no service record names. A start that cannot be
    // read gives no date at all: dating it "today" put a session from months ago
    // in whichever export was made today. An undated session is in an export
    // with no bounds, and in none that has one, since nothing places it in range.
    const baptismDate = (b: (typeof baptismSessions)[number]): string => {
      const linked = timelineByKey.get(b.serviceKey ?? "")?.serviceDate;
      if (linked) return linked;
      const startedMs = Date.parse(b.startedAt ?? "");
      return Number.isFinite(startedMs) ? zonedDateKey(startedMs) : "";
    };
    const sessions = baptismSessions.filter((b) => {
      const date = baptismDate(b);
      return date === "" ? !from && !to : inRange(date, from, to);
    });
    // Left out of a ranged export for want of a date: said on About and in the
    // log, since a row that is simply absent reads as no one having been baptized.
    const undated = (from || to) ? baptismSessions.filter((b) => baptismDate(b) === "").length : 0;
    if (undated > 0) {
      aboutRows.push(aboutRow("Undated baptisms left out", String(undated)));
      console.warn(
        `[history-export] ${scrub(undated)} baptism session(s) with no readable start and no linked service left out of a date-bounded export`,
      );
    }
    const rows = sessions
      .flatMap((b) => b.people.map((p, i) => ({ b, p, n: i + 1 })))
      .sort((a, z) => (a.b.startedAt ?? "").localeCompare(z.b.startedAt ?? "") || a.n - z.n);
    tabular.push(true);
    sheets.push(
      sheet<(typeof rows)[number]>(
        "Baptisms",
        [
          { header: "Date", width: 12, value: ({ b }) => baptismDate(b) },
          {
            header: "Service time",
            width: 13,
            value: ({ b }) => serviceTimeLabel(timelineByKey.get(b.serviceKey ?? "")?.serviceTimeStartsAt),
          },
          {
            header: "Service type",
            width: 20,
            value: ({ b }) => timelineByKey.get(b.serviceKey ?? "")?.serviceTypeName ?? "",
          },
          { header: "Session", width: 22, value: ({ b }) => b.title ?? "" },
          { header: "#", width: 6, value: (r) => r.n },
          // A grouped session times every testimony first, then every baptism, so a
          // person whose testimony closed before anyone was baptized has baptizeMs
          // 0 — the same rule reduceBaptismPeople (renderer/lib/baptism-people.ts)
          // shares between baptismStats and summarizeBaptism: baptized only once
          // baptizeMs is greater than zero, never merely by being in `people`.
          { header: "Baptized", width: 10, value: ({ p }) => (p.baptizeMs > 0 ? "Yes" : "No") },
          { header: "Testimony (s)", width: 14, value: ({ p }) => Math.round(p.testimonyMs / 1000) },
          { header: "Baptism (s)", width: 13, value: ({ p }) => Math.round(p.baptizeMs / 1000) },
          { header: "Total (s)", width: 11, value: ({ p }) => Math.round((p.testimonyMs + p.baptizeMs) / 1000) },
          // The SESSION's wall-clock length, not the sum of the people in it — the
          // same value repeats on every row of that session, same as Service time.
          // The same figure the History page's own "Segment" stat reports
          // (historyBaptismFigures → sessionWindow in
          // renderer/settings/sections/baptisms/session-lane.ts), for the same
          // startedAt/finishedAt pair. sessionWindow additionally floors a
          // corrupted record's window at 1ms rather than reporting it as blank —
          // a case `finish()` never actually produces, since a session is only
          // ever pushed to the store once finishedAt is a real timestamp — so a
          // blank cell here is the more honest answer for data that never occurs.
          { header: "Segment (s)", width: 12, value: ({ b }) => durationSec(b.startedAt, b.finishedAt) },
          { header: "History", width: 46, value: ({ b }) => historyUrl(host, b.serviceKey) },
        ],
        rows,
      ),
    );
  }

  // Each sheet's shape, in sheet order, so the table parts name their columns
  // exactly as row 1 does. Derived from what was just built rather than read back
  // out of the XML, where the header strings are not resolvable yet. Computed
  // LAST, after every conditional sheet (including Baptisms) has been pushed —
  // this used to run before the Baptisms push, so `specs` was always one short
  // whenever that sheet was included and it silently never became a real Excel
  // table (no filter arrows, no PivotTable-ready range).
  const specs: TableSpec[] = sheets.map((s, i) => ({
    headers: tabular[i]
      ? (s.data[0] ?? []).map((c) => (c && typeof c === "object" && "value" in c ? String(c.value ?? "") : ""))
      : [],
    rowCount: tabular[i] ? Math.max(0, s.data.length - 1) : 0,
  }));

  return writeXlsxFile(sheets, { features: [tableFeature(specs)] }).toBuffer();
}
