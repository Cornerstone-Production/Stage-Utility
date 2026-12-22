// sparkline.tsx — eight peaks, in the width of a tile.
//
// Deliberately NOT a HistoryChart: its axis, grid, strip, lane and readout are
// all wrong at 120×28, where the line is a shape and the numbers beside it are
// what is read.

import { maxOf, minOf } from "../../../lib/extent";

/** A line through `values`, filling the box. A single value draws a flat rule at
 *  the middle: one recording is a fact worth showing. */
export function Sparkline({
  values,
  width = 120,
  height = 28,
  label,
  /** The service type's own colour: the same one its line, legend entry and
   *  milestones take. */
  color = "var(--color-green-9)",
}: {
  values: number[];
  width?: number;
  height?: number;
  /** For a screen reader, which cannot read a line. */
  label: string;
  color?: string;
}) {
  const finite = values.filter((v) => Number.isFinite(v));
  if (!finite.length) return null;
  const lo = minOf(finite);
  const hi = maxOf(finite);
  const span = hi - lo;
  // 2px of inset top and bottom so the 1.5px stroke is not clipped at the extremes.
  //
  // A FLAT series — one value, or eight identical ones — draws down the middle:
  // on the floor of the box it would read as the worst week on record.
  const y = (v: number) => (span === 0 ? height / 2 : 2 + (1 - (v - lo) / span) * (height - 4));
  const x = (i: number) => (finite.length === 1 ? width / 2 : (i / (finite.length - 1)) * width);
  const d = finite.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const last = finite.length - 1;
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      role="img"
      aria-label={label}
      className="block overflow-visible"
    >
      <path
        data-sparkline=""
        d={finite.length === 1 ? `M0,${y(finite[0]).toFixed(1)}L${width},${y(finite[0]).toFixed(1)}` : d}
        fill="none"
        stroke={color}
        strokeWidth={1.5}
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      {/* The newest recording, marked: which end is "now" is otherwise a guess. */}
      <circle cx={x(last)} cy={y(finite[last])} r={2} fill={color} />
    </svg>
  );
}
