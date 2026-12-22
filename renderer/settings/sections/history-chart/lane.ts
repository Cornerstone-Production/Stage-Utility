// The item lane under the x axis: where each plan item's block sits, and what
// it may say. Pure, with the text measurer passed in, because jsdom measures
// every string as the same width and the label rule is the part with a wrong
// answer ("Welcome & Announ…").

/** One plan item as the chart needs it. Narrower than ServiceTimelineItem so the
 *  SPL side, which has its own item shape, can feed the same lane. */
export interface LaneItem {
  itemId: string;
  title: string;
  /** Order within the service; `sequence + 1` is the lane's fallback label, as in the rundown table. */
  sequence: number;
  startedAt: string;
  /** null while the item is still live — its segment grows to the live edge. */
  endedAt: string | null;
  /** Above the SERVICE START header when recorded. Draws in the upper row, outlined. */
  preService: boolean;
  plannedSec: number | null;
  actualSec: number | null;
  /** Sound only: this item's loudest reading, already formatted. Both the number the stat strip
   *  says when the item or its peak marker is hovered, and what makes the item a candidate for a
   *  marker at all: a mark with no number anywhere is a mark nobody can read. */
  peakLabel?: string | null;
  /** Sound only: epoch ms of the loudest point of the drawn line inside this item
   *  (`peakInstant`). Absent means no marker, never a guessed middle. */
  peakAt?: number | null;
}

/** The loudest point of a series inside [start, end), the first when two tie; null when none.
 *  A live item (`endedAt` null) runs to the end of the series. */
export function peakInstant(
  points: readonly { t: number; v: number }[],
  startedAt: string,
  endedAt: string | null,
): { t: number; v: number } | null {
  const start = Date.parse(startedAt);
  const end = endedAt ? Date.parse(endedAt) : Infinity;
  if (!Number.isFinite(start) || Number.isNaN(end)) return null;
  let best: { t: number; v: number } | null = null;
  for (const p of points) {
    if (p.t < start || p.t >= end) continue;
    if (!best || p.v > best.v) best = p;
  }
  return best;
}

/** A placed item block. `x0`/`x1` are plot coordinates, already clipped to the plot. */
export interface LaneSegment {
  item: LaneItem;
  row: "pre" | "service";
  /** How far BELOW its row this block is stacked, 0 for the row itself. Items can overlap (a
   *  recorder that reopened an item, a missed occurrence split, a hand-edited window) and two
   *  blocks on one line draw one on top of the other, the underneath one invisible,
   *  unlabelled and unreachable (hover took whichever came last); an overlapping block moves
   *  down a lane instead. */
  lane: number;
  x0: number;
  x1: number;
  /** false when the item's window falls entirely outside the drawn x domain. */
  visible: boolean;
}

/** How many extra lanes a row may grow. Past this an item shares the deepest one: three stacked
 *  rows is already more lane than plot, and four simultaneous items is a recording problem. */
export const MAX_EXTRA_LANES = 2;

/** What a segment may print. Never a truncated title (a clipped string reads as
 *  a different item): title, then number, then nothing. */
export type LaneLabel =
  | { kind: "title"; text: string }
  | { kind: "number"; text: string }
  | { kind: "none"; text: "" };

/** Measures a string in the lane's font, in px. */
export type MeasureText = (text: string) => number;

/** Padding a label needs inside its block before it reads as inside it. */
export const LANE_LABEL_PADDING = 12;

/** The label rule: the full title when it fits with 12px to spare, else the rundown number
 *  when THAT fits, else nothing. Never clipped or ellipsised; the number is measured, not
 *  assumed to fit, because a two-character number in a 14px block is still a lie about which
 *  item it is. */
export function laneLabel(item: LaneItem, widthPx: number, measure: MeasureText): LaneLabel {
  const title = item.title?.trim() ?? "";
  if (title && measure(title) + LANE_LABEL_PADDING <= widthPx) return { kind: "title", text: title };
  const number = String(item.sequence + 1);
  if (measure(number) + LANE_LABEL_PADDING <= widthPx) return { kind: "number", text: number };
  return { kind: "none", text: "" };
}

/** Place every item on the plot's x scale. A live item (`endedAt` null) runs to
 *  `liveEdgeMs` so its block grows. Items are clipped to the plot; `visible` is
 *  false only when nothing of them is inside. */
export function laneSegments(
  items: LaneItem[],
  opts: {
    domainStartMs: number;
    domainEndMs: number;
    liveEdgeMs: number;
    plotX0: number;
    plotX1: number;
  },
): LaneSegment[] {
  const { domainStartMs, domainEndMs, liveEdgeMs, plotX0, plotX1 } = opts;
  const span = domainEndMs - domainStartMs || 1;
  const toX = (ms: number) => plotX0 + ((ms - domainStartMs) / span) * (plotX1 - plotX0);
  const clip = (x: number) => Math.min(plotX1, Math.max(plotX0, x));
  const out: LaneSegment[] = [];
  /** The right edge in use in each lane of each row. */
  const busy = new Map<string, number[]>();
  for (const item of items) {
    const s = Date.parse(item.startedAt);
    if (!Number.isFinite(s)) continue;
    const rawEnd = item.endedAt ? Date.parse(item.endedAt) : liveEdgeMs;
    const e = Number.isFinite(rawEnd) ? Math.max(s, rawEnd) : liveEdgeMs;
    const visible = e >= domainStartMs && s <= domainEndMs;
    const row: "pre" | "service" = item.preService ? "pre" : "service";
    let ends = busy.get(row);
    if (!ends) busy.set(row, (ends = []));
    // First lane whose last block has finished, compared in ms not px: two items
    // a second apart share an x on an hour-wide plot.
    let lane = ends.findIndex((end) => end <= s);
    if (lane === -1) lane = Math.min(ends.length, MAX_EXTRA_LANES);
    ends[lane] = e;
    out.push({
      item,
      row,
      lane,
      x0: clip(toX(s)),
      x1: clip(toX(e)),
      visible,
    });
  }
  return out;
}

/** The segment under a plot x, or null: the topmost (smallest `lane`); within a
 *  lane the later item wins, so a shared boundary names the item that is starting. */
export function segmentAt(segments: LaneSegment[], x: number, row: "pre" | "service"): LaneSegment | null {
  let hit: LaneSegment | null = null;
  for (const s of segments) {
    if (!s.visible || s.row !== row || x < s.x0 || x > s.x1) continue;
    if (!hit || s.lane <= hit.lane) hit = s;
  }
  return hit;
}
