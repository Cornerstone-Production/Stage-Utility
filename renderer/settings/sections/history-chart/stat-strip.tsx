// The row above the plot and the section's header: one row, three states (at rest, hover, live).

import { cn } from "../../../lib/cn";

/** A figure the strip can show. `value` is already formatted: dB, counts and durations all read differently. */
export interface StatFigure {
  key: string;
  label: string;
  value: string;
  /** A theme colour for the value. Defaults to the foreground. */
  color?: string;
  /** A second, quieter line under the value ("+2:14 late"); only the service header's KPIs carry one. */
  sub?: string;
}

/** One series' value at the hovered (or live) instant. */
export interface StripValue {
  label: string;
  value: string;
  color?: string;
}

/** The plan item under the cursor, as the strip says it. */
export interface StripItem {
  number: number;
  title: string;
  ran: string;
  planned: string;
  /** Sound only: what this item peaked at, already formatted. The lane marks it; the strip is where the number is read. */
  peak?: string | null;
  /** Sound only: the clock time of that peak, in the chart's axis words. */
  when?: string | null;
}

/** The chart's answer to "what is under the pointer": the x position in the axis's
 *  own words and what every drawn series reads there. A chart can hand it to its
 *  caller instead of printing it (the Trends card's subtitle); see HistoryChartProps.onHover. */
export interface StripHover {
  time: string;
  values: StripValue[];
  item: StripItem | null;
}

export interface StatStripProps {
  /** At rest: the figures the operator chose in Customize. */
  figures: StatFigure[];
  /** Non-null while the pointer is over the plot or the lane. Wins over `live`. */
  hover: StripHover | null;
  /** Non-null while the record is still open. */
  live: { time: string; values: StripValue[] } | null;
  /** The Customize trigger, pinned to the right end. */
  right?: React.ReactNode;
  /** Whether the strip is a polite live region. False for the service header's KPI
   *  row: it changes every second while recording and would read six figures aloud each tick. */
  announce?: boolean;
}

/** 20px mono value over an 11px uppercase label, with a hairline before every
 *  figure but the first. */
function Figure({ label, value, color, sub, first }: { label: string; value: string; color?: string; sub?: string; first: boolean }) {
  return (
    <div
      className={cn(
        // `shrink-0`: the row scrolls, because a truncated number ("20…") is worse than a scrolled one.
        "flex shrink-0 flex-col gap-0.5 px-3 first:pl-0",
        !first && "border-l border-line",
      )}
    >
      <span className="whitespace-nowrap text-caption2 uppercase tracking-wider text-fg-subtle">{label}</span>
      <span
        // The cap is for hover mode, whose value is a plan item's TITLE.
        className="max-w-[14rem] truncate font-mono text-[20px] font-medium leading-[24px] tabular-nums"
        style={{ color: color ?? "var(--color-fg)" }}
      >
        {value}
      </span>
      {sub && <span className="max-w-[14rem] truncate whitespace-nowrap text-caption2 text-fg-subtle">{sub}</span>}
    </div>
  );
}

export function StatStrip({ figures, hover, live, right, announce = true }: StatStripProps) {
  // Hover wins over live: the pointer asked about that instant, not "now".
  const mode: "hover" | "live" | "rest" = hover ? "hover" : live ? "live" : "rest";
  const shown: StatFigure[] =
    mode === "hover" && hover
      ? [
        { key: "__time", label: "Time", value: hover.time },
        ...hover.values.map((v, i) => ({ key: `v${i}`, label: v.label, value: v.value, color: v.color })),
        ...(hover.item
          ? [
            { key: "__item", label: `Item ${hover.item.number}`, value: hover.item.title },
            { key: "__ran", label: "Ran", value: hover.item.ran },
            { key: "__planned", label: "Planned", value: hover.item.planned },
            // Only when the caller has one; the attendance lane never does.
            ...(hover.item.peak ? [{ key: "__peak", label: "Peaked at", value: hover.item.peak }] : []),
            ...(hover.item.when ? [{ key: "__when", label: "When", value: hover.item.when }] : []),
          ]
          : []),
      ]
      : mode === "live" && live
        ? [
          { key: "__live", label: "Live", value: live.time, color: "var(--color-live-11)" },
          ...live.values.map((v, i) => ({ key: `l${i}`, label: v.label, value: v.value, color: v.color })),
        ]
        : figures;

  return (
    <div
      // `items-start`: the service header's KPIs carry a second line on some
      // figures only, and bottom-aligning dropped one a whole line below the rest.
      // IN FLOW, always: an overlay sat in front of the line where it is highest. A
      // chart with nothing to say at rest hands its hover to its caller instead.
      className="flex items-start gap-0 overflow-x-auto"
      data-history-strip={mode}
      // A pointer move must be announced, or a screen reader hears only the at-rest
      // figures. The service header's KPI row opts out (`announce`).
      role={announce ? "status" : undefined}
      aria-live={announce ? "polite" : undefined}
    >
      {shown.map((f, i) => (
        <Figure key={f.key} label={f.label} value={f.value} color={f.color} sub={f.sub} first={i === 0} />
      ))}
      {right && <div className="ml-auto shrink-0 self-center pl-3">{right}</div>}
    </div>
  );
}
