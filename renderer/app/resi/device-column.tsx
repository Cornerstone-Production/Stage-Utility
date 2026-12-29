// device-column.tsx: one device's column in the Stats card.

import { useEffect, useRef } from "react";

import type { ResiDevice, ResiSample } from "@main/types/resi";
import { cn } from "../../lib/cn";
import { FLOOR_DB, type ChannelLevels } from "./channel-levels";
import { Num, Pill } from "./parts";
import type { Preview } from "./preview-video";
import { channelsOf, DASH, groupsOf, isUnread, NO_AUDIO, previewNote, stateOf } from "./resi-text";

export const HISTORY_MINUTES = 15;

function Section({ title, className, children }: { title: string; className?: string; children: React.ReactNode }) {
  return (
    <div className={cn("mt-4", className)}>
      <h4 className="mb-[7px] text-footnote font-semibold text-fg-muted">{title}</h4>
      {children}
    </div>
  );
}

/** Why the meters are not all moving, or null when they are. */
function meterNote(device: ResiDevice, playing: boolean, preview: Preview | null): string | null {
  if (!playing) return "Start previews to see levels";
  if (preview?.phase === "blocked") return "Needs a preview, and this one is blocked";
  if (preview?.phase !== "playing") return null;
  return previewNote(channelsOf(device).present, preview.sound, preview.unheard);
}

function Meters({ device, playing, preview }: { device: ResiDevice; playing: boolean; preview: Preview | null }) {
  const bars = useRef<(HTMLDivElement | null)[]>([]);
  const levels: ChannelLevels | null = preview?.phase === "playing" ? preview.levels : null;
  const { drawn, present } = channelsOf(device);

  useEffect(() => {
    // Drawn straight to the bars: seven reads a second for every channel of every device.
    const paint = (db: number[]): void =>
      bars.current.forEach((bar, i) => {
        if (bar) bar.style.clipPath = `inset(${(((db[i] ?? FLOOR_DB) / FLOOR_DB) * 100).toFixed(1)}% 0 0 0)`;
      });
    const off = levels?.listen(paint);
    return () => {
      off?.();
      paint([]);
    };
  }, [levels]);

  if (!drawn || isUnread(device)) return <p className="mt-[7px] text-footnote text-fg-muted">{NO_AUDIO}</p>;
  const note = meterNote(device, playing, preview);
  return (
    <>
      <div role="group" aria-label="Audio levels" className="flex items-start gap-[5px]">
        <div aria-hidden="true" className="flex h-26 w-[26px] flex-col justify-between pr-[3px] text-right font-mono text-[11px] leading-none text-fg-muted">
          <span>0</span>
          <span>-20</span>
          <span>-40</span>
          <span>-60</span>
        </div>
        {Array.from({ length: drawn }, (_, i) => (
          <div key={i} className="grid min-w-0 max-w-[34px] flex-1 justify-items-center gap-[5px] text-fg-muted">
            <div className={cn("h-26 w-full overflow-hidden rounded-[3px]", i < present ? "bg-fill-active" : "border border-dashed border-danger-9")} data-lost={i >= present || undefined}>
              {i < present && (
                <div
                  ref={(el) => {
                    bars.current[i] = el;
                  }}
                  className="h-full bg-[linear-gradient(to_top,var(--color-live-9)_0_70%,var(--color-warn-9)_70%_90%,var(--color-danger-9)_90%)] transition-[clip-path] duration-(--motion-quick) ease-linear motion-reduce:transition-none"
                  style={{ clipPath: "inset(100% 0 0 0)" }}
                />
              )}
            </div>
            <span className="font-mono text-caption1 tabular-nums">{i + 1}</span>
          </div>
        ))}
      </div>
      {note && (
        <p className="mt-[7px] text-footnote text-fg-muted">
          <Num>{note}</Num>
        </p>
      )}
    </>
  );
}

/** The last 15 minutes of what it sent or received. A minute with no reading is a break in the line. */
function Sparkline({ samples, sampleSec, now, kind }: { samples: readonly ResiSample[]; sampleSec: number; now: number; kind: ResiDevice["kind"] }) {
  const from = now - HISTORY_MINUTES * 60_000;
  const points = samples.flatMap((s) => (s.mbps !== null && Date.parse(s.at) >= from ? [{ at: Date.parse(s.at), v: s.mbps }] : []));
  if (!points.some((p) => p.v > 0)) {
    return (
      <p className="text-footnote text-fg-muted">
        <Num>{`Nothing ${kind === "encoder" ? "sent" : "received"} in the last ${HISTORY_MINUTES} min`}</Num>
      </p>
    );
  }
  const lo = Math.min(...points.map((p) => p.v));
  const hi = Math.max(...points.map((p) => p.v));
  const x = (at: number) => ((at - from) / (now - from)) * 200;
  const y = (v: number) => 34 - ((v - lo + 1) / (hi - lo + 2)) * 30;
  const d = points
    .map((p, i) => {
      const joined = i > 0 && p.at - points[i - 1]!.at <= sampleSec * 1000 * 1.75;
      // A reading with none beside it is still drawn, as a mark a minute wide.
      const alone = !joined && !(points[i + 1] && points[i + 1]!.at - p.at <= sampleSec * 1000 * 1.75);
      return `${joined ? "L" : "M"}${x(p.at).toFixed(1)} ${y(p.v).toFixed(1)}${alone ? "h2" : ""}`;
    })
    .join("");
  return (
    <>
      <svg viewBox="0 0 200 36" preserveAspectRatio="none" aria-hidden="true" className="mb-[5px] block h-[38px] w-full border-b border-line-strong">
        <path d={d} fill="none" stroke="var(--color-accent)" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
      </svg>
      <p className="text-footnote text-fg-muted">
        <Num>{`${lo.toFixed(1)} to ${hi.toFixed(1)} Mbps, last ${HISTORY_MINUTES} min`}</Num>
      </p>
    </>
  );
}

export function DeviceColumn({
  device,
  playing,
  preview,
  history,
  now,
  className,
}: {
  device: ResiDevice;
  playing: boolean;
  preview: Preview | null;
  /** Null until it has been read, and when it cannot be. */
  history: { sampleSec: number; samples: readonly ResiSample[] } | null;
  now: number;
  className?: string;
}) {
  const { label, tone } = stateOf(device);
  const unread = isUnread(device);
  return (
    <section aria-label={device.name} className={cn("min-w-0", className)}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-subheadline font-semibold [overflow-wrap:anywhere]">{device.name}</h3>
        <Pill tone={tone}>{label}</Pill>
      </header>
      <Section title="Audio levels" className="@min-[900px]:min-h-[158px]">
        <Meters device={device} playing={playing} preview={preview} />
      </Section>
      {groupsOf(device).map((g) => (
        <Section key={g.title} title={g.title}>
          <dl>
            {g.rows.map((r) => (
              <div key={r.label} className="flex justify-between gap-3 border-t border-line py-[5px] text-[14px] leading-5">
                <dt className="text-fg-muted">{r.label}</dt>
                <dd className={cn("text-right [overflow-wrap:anywhere]", r.bad && !unread && "text-danger-11")}>
                  <Num>{unread ? DASH : r.value}</Num>
                </dd>
              </div>
            ))}
          </dl>
        </Section>
      ))}
      <Section title={device.kind === "encoder" ? "Upload" : "Download"}>
        {unread || !history ? <p className="text-footnote text-fg-muted">{DASH}</p> : <Sparkline samples={history.samples} sampleSec={history.sampleSec} now={now} kind={device.kind} />}
      </Section>
    </section>
  );
}
