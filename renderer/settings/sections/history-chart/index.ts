// HistoryChart and its helpers. The Baptisms session chart reuses only lane and geometry.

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
