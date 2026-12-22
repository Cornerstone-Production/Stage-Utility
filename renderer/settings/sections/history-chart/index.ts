// HistoryChart and its helpers. Attendance, Sound, Service History and History's Trends card render HistoryChart. The
// Baptisms session chart reuses only the lane and geometry helpers; the Baptisms tab's OWN Trends card
// (baptisms/trends-card.tsx, easy to confuse with history-trends/trends-card.tsx) does not use this module at all.

export {
  AXIS_LABEL_GAP,
  HistoryChart,
  fitLabel,
  keepAxisLabels,
  type ChartMilestone,
  type HistoryChartProps,
} from "./history-chart";
export { CustomizePopover, type CustomizeGroup, type CustomizeOption } from "./customize";
export { StatStrip, type StatFigure, type StripHover, type StripValue } from "./stat-strip";
export {
  addDefaultOnce,
  readStoredKeys,
  subscribeStoredKeys,
  useStoredKeys,
} from "./prefs";
export { serviceWindowOf, type ServiceWindow } from "./service-window";
export {
  dateTicks,
  niceAxis,
  splitRuns,
  tenMinuteDomainEnd,
  type ChartPoint,
  type ChartSeries,
  type YScale,
} from "./geometry";
export { laneLabel, laneSegments, peakInstant, segmentAt, type LaneItem, type LaneSegment } from "./lane";
