// plot-svg.tsx — one stage plot, drawn. The same component draws a plot in the
// editor, on /stageplots, in a venue card's thumbnail, and (later) in print and
// on the published page, so none of them can drift from the others.
//
// The canvas is PLOT_UNITS_WIDE (1000) units wide; its height follows the
// background's aspect ratio, or 16:9 with a plain grid when there is none.
// Items are drawn in those units, in the empty layer below.

import { useRef, type RefObject, type SVGProps } from "react";

import type { PanZoom, View } from "./use-pan-zoom";

import { clamp } from "@main/services/clamp";
import { plotHeight } from "@main/services/stageplots-doc";
import { PLOT_UNITS_WIDE, type Plot, type PlotBackground } from "@main/types/stageplots";

import { cn } from "../../lib/cn";
import { useElementSize } from "../../lib/use-element-size";
import { PlotItems } from "./plot-items";

/** Columns in the grid a plot with no background is drawn on. */
const GRID_COLUMNS = 24;


/** How opaque the background is drawn at a fade from 0 (as converted) to 1 (faintest). */
export function backgroundOpacity(fade: number): number {
  return Math.round((1 - clamp(fade, 0, 1) * 0.85) * 1000) / 1000;
}

function PlotGrid({ height }: { height: number }) {
  const step = PLOT_UNITS_WIDE / GRID_COLUMNS;
  const lines: string[] = [];
  for (let x = step; x < PLOT_UNITS_WIDE - 0.5; x += step) lines.push(`M${x.toFixed(2)} 0V${height.toFixed(2)}`);
  for (let y = step; y < height - 0.5; y += step) lines.push(`M0 ${y.toFixed(2)}H${PLOT_UNITS_WIDE}`);
  return (
    <path
      data-testid="plot-grid"
      d={lines.join("")}
      fill="none"
      stroke="var(--su-plot-grid)"
      strokeWidth={1}
      vectorEffect="non-scaling-stroke"
    />
  );
}

/** What a plot's labels and strokes are sized against before the SVG has been
 *  measured, and wherever nothing is (a DOM with no layout): a typical width. */
const UNMEASURED_PX = 700;

export interface PlotSvgProps {
  plot: Pick<Plot, "name" | "items">;
  /** Its url "" draws no image on the paper, at the background's size: one the published page does not hold yet. */
  background: PlotBackground | null;
  /** The background fade, 0 to 1. Separate from the plot so a slider can preview it. */
  fade: number;
  /** What part of the plot to show, in plot units (usePanZoom's view); the whole plot when absent. */
  view?: View;
  className?: string;
  svgRef?: RefObject<SVGSVGElement | null>;
  /** Thumbnails are decoration beside a name that says the same. */
  decorative?: boolean;
  /** Pointer handlers from usePanZoom, for a plot that can be zoomed and panned. */
  gestures?: PanZoom["handlers"];
  /** The selected item, drawn on top with its handles (the editor). */
  selectedId?: string | null;
  /** The item whose details are open, ringed. */
  tappedId?: string | null;
  /** The items outlined as differing from another version of the plot (the editor). */
  differing?: ReadonlySet<string>;
  /** Label size in screen pixels: 12 on a desk, smaller on a phone or paper. */
  labelPx?: number;
  /** The SVG's width in CSS pixels where it is known without measuring (print). */
  widthPx?: number;
  /** False draws items without labels: a thumbnail. */
  labels?: boolean;
  /** More attributes for the SVG itself (the editor's focusable canvas); they win over the defaults. */
  svgProps?: SVGProps<SVGSVGElement>;
}

export function PlotSvg({
  plot,
  background,
  fade,
  view,
  className,
  svgRef,
  decorative,
  gestures,
  selectedId,
  tappedId,
  differing,
  labelPx = 12,
  widthPx,
  labels = true,
  svgProps,
}: PlotSvgProps) {
  const height = plotHeight(background);
  const ownRef = useRef<SVGSVGElement>(null);
  const ref = svgRef ?? ownRef;
  const { w: measured } = useElementSize(ref);
  const k = (view?.w ?? PLOT_UNITS_WIDE) / (widthPx ?? (measured || UNMEASURED_PX));
  return (
    <svg
      ref={ref}
      viewBox={view ? `${view.x} ${view.y} ${view.w} ${view.h}` : `0 0 ${PLOT_UNITS_WIDE} ${height}`}
      className={cn("block select-none bg-[var(--su-plot-paper)]", className)}
      style={{ aspectRatio: `${PLOT_UNITS_WIDE} / ${height}` }}
      {...gestures}
      {...(decorative ? { "aria-hidden": true } : { role: "img", "aria-label": `Stage plot ${plot.name}` })}
      {...svgProps}
    >
      <rect width={PLOT_UNITS_WIDE} height={height} fill="var(--su-plot-paper)" />
      {background ? (
        background.url ? (
          <image
            data-testid="plot-background"
            href={background.url}
            width={PLOT_UNITS_WIDE}
            height={height}
            opacity={backgroundOpacity(fade)}
            preserveAspectRatio="none"
          />
        ) : null
      ) : (
        <PlotGrid height={height} />
      )}
      <PlotItems items={plot.items} k={k} labelPx={labelPx} selectedId={selectedId} tappedId={tappedId} differing={differing} labels={labels} />
    </svg>
  );
}
