// The Baptisms tab's Trends card: four tiles over the last TREND_WINDOW sessions
// against the window before. Arithmetic is in trends.ts.
//
// Named trends-card.tsx, not trends.tsx (matching history-trends/): an extensionless
// `./trends` import resolves to trends.ts before ".tsx", so a trends.tsx beside it made
// every `from "./trends"` drop this component silently.
//
// pctChange/pctLabel are reused for the Baptized tile only. The three duration
// tiles compare an absolute clock delta and are not coloured good or bad: there is
// no agreed direction for a testimony or baptism getting longer.
//
// The mockup's own Trends section is static illustrative markup — the numbers
// on it are hand-typed, never computed by its script — so this reads it for
// STRUCTURE (four tiles, a sparkline, a headline, a change figure, a short
// caption) rather than for its exact sample figures, and drops its per-tile
// captions' editorial claims about the data ("...steady") that this component
// has no way to know are true.
//
// NOT unit-tested: whether a tile's caption or change figure actually FITS
// without wrapping at a narrow width — jsdom lays nothing out. What IS tested,
// in trends-card.test.tsx: baptismTrendPoint's reduction from a session, and
// fmtClockDelta's formatting at both sides of the one-minute boundary.

import { cn } from "../../../lib/cn";
import { baptismStats } from "../../../lib/link-baptisms";
import { fmtClock } from "../../../main/use-baptism-state";
import { Sparkline } from "../history-trends/sparkline";
import { TREND_WINDOW } from "../history-trends/trends";
import { pctChange, pctLabel, noPriorCaption } from "../history-trends/trends-card";
import { baptismTrends, type BaptismTrendPoint, type BaptismTrendTile } from "./trends";
import { plural } from "@main/services/plural";
import { minOf } from "../../../lib/extent";

/** "+4s" · "−3s" · "+5:02" · "0s": a signed duration change, compact under a minute. */
export function fmtClockDelta(ms: number): string {
  const rounded = Math.round(ms);
  if (rounded === 0) return "0s";
  const sign = rounded > 0 ? "+" : "−";
  const abs = Math.abs(rounded);
  return abs < 60_000 ? `${sign}${Math.round(abs / 1000)}s` : `${sign}${fmtClock(abs)}`;
}

/**
 * One SERVICE's sessions reduced to one BaptismTrendPoint, or null when none has a
 * parseable start. Takes the whole group (a reset-and-restart, or kids then adults,
 * is two sessions sharing a `serviceKey`), so a two-session service is not counted
 * as two half-size services. `wholeSegmentSec` sums each session's wall clock; `t`
 * is the earliest start.
 *
 * Also null when NOBODY in the group was baptized: an ordinary Finish during
 * the testimonies, a Finish while armed, or a test run finished instead of
 * reset all log a real session with a real wall clock and nothing baptized.
 * Counted in, each fed `avgBaptismSec: 0` and its own short wall clock into
 * every tile's average — measured against three real sessions plus one such
 * session, "Avg baptism" moved from 45s to 33.75s and "Whole segment" from 25
 * to 19.25 minutes. A group that baptized nobody is left out of the trend
 * entirely, not folded in at zero: TrendsCard's four tiles all read off this
 * ONE point per service, so excluding it here is what keeps every tile — not
 * just "Baptized per service" — honest about the same set of real services.
 */
export function baptismTrendPoint(group: readonly BaptismSession[]): BaptismTrendPoint | null {
  const stats = baptismStats(group);
  if (stats.people === 0) return null;
  const starts = group.map((s) => Date.parse(s.startedAt)).filter((n) => Number.isFinite(n));
  if (starts.length === 0) return null;
  const t = minOf(starts);
  const wholeSegmentSec = group.reduce((sum, s) => {
    const start = Date.parse(s.startedAt);
    const finish = Date.parse(s.finishedAt);
    return Number.isFinite(start) && Number.isFinite(finish) ? sum + Math.max(0, (finish - start) / 1000) : sum;
  }, 0);
  return {
    t,
    baptized: stats.people,
    avgTestimonySec: stats.avgTestimonySec,
    avgBaptismSec: stats.avgBaptismSec,
    wholeSegmentSec,
  };
}

/**
 * Sessions sharing a `serviceKey`, grouped in first-seen order; a session with no
 * key (older data) stays its own group.
 */
export function groupSessionsByService(sessions: readonly BaptismSession[]): BaptismSession[][] {
  const groups = new Map<string, BaptismSession[]>();
  let anonymous = 0;
  for (const s of sessions) {
    const key = s.serviceKey || `__no-key-${anonymous++}`;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(s);
  }
  return [...groups.values()];
}

export interface TrendsCardProps {
  sessions: readonly BaptismSession[];
  /** The sessions list failed to load: a network blip must not read as "no history". */
  loadError?: boolean;
}

/** One tile's change, decided and coloured; null when there is nothing to compare or divide by. */
interface TrendChange {
  text: string;
  tone: "ok" | "danger" | "muted";
}

const TONE_CLASS = { ok: "text-ok-11", danger: "text-danger-11", muted: "text-fg-subtle" } as const;

const CLOCK_TILE = {
  fmtValue: (v: number) => fmtClock(v * 1000),
  change: (latest: number, prior: number): TrendChange => ({ text: fmtClockDelta((latest - prior) * 1000), tone: "muted" }),
};

export function TrendsCard({ sessions, loadError = false }: TrendsCardProps) {
  const points = groupSessionsByService(sessions)
    .map(baptismTrendPoint)
    .filter((p): p is BaptismTrendPoint => p != null);
  const trends = baptismTrends(points);

  return (
    <section id="s-trends" className="su-card flex flex-col">
      <div className="flex items-center gap-2 border-b border-line px-4 py-3">
        <h2 className="text-body font-semibold text-fg">Trends</h2>
        <span className="flex-1" />
        <span className="text-caption1 text-fg-subtle">last {TREND_WINDOW} baptism services</span>
      </div>
      <div className="p-4">
        {loadError ? (
          <p role="alert" className="text-caption1 text-danger-11">
            Trends could not be loaded — see the server log.
          </p>
        ) : points.length === 0 ? (
          <p className="text-caption1 text-fg-muted">No baptism sessions recorded yet.</p>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Tile
              label="Baptized per service"
              tile={trends.baptized}
              color="var(--color-accent)"
              caption="avg per service, this window"
              fmtValue={(v) => v.toFixed(1)}
              change={(latest, prior) => {
                const pct = pctChange(latest, prior, 1);
                return pct == null ? null : { text: pctLabel(pct, 0), tone: pct >= 0 ? "ok" : "danger" };
              }}
            />
            <Tile
              label="Avg testimony"
              tile={trends.avgTestimonySec}
              color="var(--color-accent)"
              caption="how long people talk"
              {...CLOCK_TILE}
            />
            <Tile
              label="Avg baptism"
              tile={trends.avgBaptismSec}
              color="var(--color-live-9)"
              caption="per person, press to press"
              {...CLOCK_TILE}
            />
            <Tile
              label="Whole segment"
              tile={trends.wholeSegmentSec}
              color="var(--color-accent)"
              caption="what to budget on the plan"
              {...CLOCK_TILE}
            />
          </div>
        )}
      </div>
    </section>
  );
}

/**
 * What the change slot says with no change figure: no prior window at all, or a
 * prior that rounds to zero (no basis for a percentage). See noPriorCaption.
 */
function noChangeCaption(tile: BaptismTrendTile): string {
  if (tile.latest == null) return "—";
  return noPriorCaption(tile.prior != null);
}

function Tile({
  label,
  tile,
  color,
  caption,
  fmtValue,
  change,
}: {
  label: string;
  tile: BaptismTrendTile;
  color: string;
  caption: string;
  fmtValue: (v: number) => string;
  change: (latest: number, prior: number) => TrendChange | null;
}) {
  const delta = tile.latest != null && tile.prior != null ? change(tile.latest, tile.prior) : null;
  return (
    <div data-trend-tile={label} className="flex flex-col gap-1.5 rounded-lg border border-line bg-fill/40 px-3 py-2.5">
      <span className="text-[10px] font-medium uppercase tracking-wider text-fg-subtle">{label}</span>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span data-trend-value className="font-mono text-[26px] font-semibold leading-none tabular-nums text-fg">
          {tile.latest == null ? "—" : fmtValue(tile.latest)}
        </span>
        <span
          data-trend-change
          className={cn(
            "text-caption1",
            TONE_CLASS[delta?.tone ?? "muted"],
          )}
        >
          {delta ? delta.text : noChangeCaption(tile)}
        </span>
      </div>
      <Sparkline
        values={tile.recent}
        label={`${label}, the last ${plural(tile.recent.length, "service")}`}
        color={color}
        width={140}
        height={32}
      />
      <span className="text-caption2 text-fg-subtle">{caption}</span>
    </div>
  );
}
