// resi-object.tsx: a streaming object set to one Resi device, or to Compact metrics.
//
// Status is the ordinary streaming widget answering for one device: the wall's word and
// clock on a screen, Home's three lines on Home. Compact metrics is a tile of its own.
//
// It subscribes for itself, not through useLayoutData, whose gates go by object type:
// "resi:devices" costs a read of every device, and most streaming objects never need it.

import { CircleAlertIcon } from "lucide-react";
import type { CSSProperties } from "react";

import { plural } from "@main/services/plural";
import { DEFAULT_READOUT_ALIGN } from "@main/types/readout-types";
import type { ResiDevice } from "@main/types/resi";
import type { LayoutHAlign } from "@main/types/views";
import { Stat } from "../app/home/cards";
import { elapsedSince } from "../app/recording-status";
import { Num, TONE_TEXT } from "../app/resi/parts";
import { DASH, clock, compactReadings, isRunning, problemAge, problemText, problemTone, stateOf, type Tone } from "../app/resi/resi-text";
import { cn } from "../lib/cn";
import { useBoxFit } from "./fit-to-box";
import { Readout, readoutAlignItems, streamTally } from "./readout";
import { DEVICE_NOT_WATCHED, resiDeviceKey, resiDeviceOf, type ResiObjectConfig } from "./resi-object-config";
import { useResiAccount } from "./use-resi-devices";

interface Props {
  config: ResiObjectConfig;
  now: number;
  home: boolean;
  align?: LayoutHAlign | null;
  fillByDefault: boolean;
}

export function ResiObject({ config, now, home, align, fillByDefault }: Props) {
  const { value, unreachable, off } = useResiAccount();
  const compact = config.appearance === "compact";
  const devices = value?.devices ?? null;
  const wanted = resiDeviceOf(config);
  const chosen = (wanted && devices?.find((d) => resiDeviceKey(d) === wanted)) || null;
  const gone = wanted !== null && devices !== null && !chosen;
  const outage = unreachable && !gone;

  const { label, tone } = ((): { label: string; tone: Tone } => {
    if (gone) return { label: DEVICE_NOT_WATCHED, tone: "quiet" };
    if (outage) return { label: "Resi unreachable", tone: "fault" };
    if (off) return { label: compact ? "Resi is not set up" : "Offline", tone: "quiet" };
    // Not answered yet, or this page could not ask.
    if (!devices || !value?.connected) return { label: DASH, tone: "quiet" };
    return chosen ? stateOf(chosen) : { label: "Watching devices", tone: "quiet" };
  })();
  const shown = !value?.connected || !devices ? [] : chosen ? [chosen] : gone ? [] : devices;
  const running = shown.some(isRunning);
  const troubled = shown.filter((d) => d.problems.length).length;

  // Home keeps its cells, so only a screen hides.
  if (config.hideWhenIdle && !home && !running && !gone && !(compact && (tone === "fault" || troubled))) return null;

  const startedAt = chosen?.kind === "encoder" && running && config.showElapsed !== false ? chosen.startedAt : null;
  const name = chosen?.name ?? "Resi";
  if (compact) {
    return (
      <CompactTile
        site={chosen ? chosen.site || (chosen.kind === "encoder" ? "Encoder" : "Decoder") : wanted ? "" : "Watched devices"}
        name={name}
        state={{ label, tone }}
        elapsed={startedAt ? clock((now - Date.parse(startedAt)) / 1000) : null}
        metrics={chosen ? (running ? compactReadings(chosen).map((r) => `${r.label} \u00b7 ${r.value}`) : []) : value?.connected && devices && !gone ? counts(shown, troubled) : []}
        problems={shown.length && chosen ? chosen.problems.map((p) => ({ tone: problemTone(p), text: [problemText(p), problemAge(p, now)].filter(Boolean).join(" ") })) : []}
        align={align ?? DEFAULT_READOUT_ALIGN}
        home={home}
      />
    );
  }

  const word = tone === "fault" ? "Offline" : label;
  const elapsed = elapsedSince(startedAt, now);
  if (home) return <Stat label={name} value={word} sub={elapsed ?? (chosen?.site || undefined)} tone={running ? "live" : tone === "warn" ? "warn" : undefined} />;
  return (
    <Readout
      caption={name}
      value={word}
      captionEnd={elapsed}
      upper
      dim={!running && tone !== "warn"}
      align={align}
      // Only live fills: a wall of amber is for a broadcast that did not start.
      {...streamTally(running, tone === "warn", running && (config.fillWhenLive ?? fillByDefault))}
    />
  );
}

const counts = (devices: ResiDevice[], troubled: number): string[] => [
  `${devices.filter((d) => d.state === "live").length} live`,
  `${devices.filter((d) => d.state === "playing").length} playing`,
  plural(troubled, "problem"),
];

/** A length in the approved mockup's px, at the size this tile is drawn. */
const u = (px: number): string => `calc(var(--u) * ${px})`;
const type = (size: number, leading: number): CSSProperties => ({ fontSize: u(size), lineHeight: u(leading) });

/** The smallest the mockup's px are drawn before a line goes instead: 12px text at about 10. */
const MIN_SCALE = 0.85;
/** Home's cards share a text size, however large the card. */
const HOME_SCALE = 1.2;
/** The tile's narrowest at full size. */
const FULL_WIDTH = 300;
// What the lines take, in the mockup's px: the name, the state and the padding, then each of the rest.
const CORE = 90;
const SITE = 16;
const METRICS = 42;
const PROBLEM = 46;

/** Which of the lines a box has room for: the site goes first, then the metrics, and never a problem. */
export function linesThatFit(box: { w: number; h: number }, has: { site: boolean; metrics: boolean; problems: number }): { site: boolean; metrics: boolean } {
  // Not measured yet.
  if (box.h <= 0) return { site: has.site, metrics: has.metrics };
  // A narrow box holds the text smaller than that already, so more of it fits.
  const room = box.h / Math.min(MIN_SCALE, box.w / FULL_WIDTH) - CORE - has.problems * PROBLEM;
  const metrics = has.metrics && room >= METRICS;
  return { metrics, site: has.site && room >= (metrics ? METRICS : 0) + SITE };
}

/** The mockup's Compact metrics tile, sized to its box. A short one drops lines: see linesThatFit. */
function CompactTile({ site, name, state, elapsed, metrics, problems, align, home }: { site: string; name: string; state: { label: string; tone: Tone }; elapsed: string | null; metrics: string[]; problems: { tone: "warn" | "fault"; text: string }[]; align: LayoutHAlign; home: boolean }) {
  const { wrapRef, contentRef, box, value } = useBoxFit<HTMLDivElement>({
    floor: 0.3,
    ceiling: ({ w }) => Math.min(Math.max(0.3, w / FULL_WIDTH), home ? HOME_SCALE : Infinity),
    initial: 1,
    contentKey: JSON.stringify([site, name, state.label, elapsed?.length, metrics, problems]),
    apply: (el, v) => el.style.setProperty("--u", `${v}px`),
  });
  const fits = linesThatFit(box, { site: !!site, metrics: metrics.length > 0, problems: problems.length });
  const side = readoutAlignItems(align);
  return (
    <div ref={wrapRef} className="absolute inset-0 flex flex-col overflow-hidden" style={{ justifyContent: "var(--readout-v-align, center)" }}>
      <div
        ref={contentRef}
        className="w-full font-normal tracking-normal normal-case [overflow-wrap:anywhere]"
        style={{ "--u": `${value}px`, padding: u(16), textAlign: align, color: "var(--readout-value-color, var(--color-fg))" } as CSSProperties}
      >
        {fits.site && <p className="text-fg-muted" style={type(12, 16)}>{site}</p>}
        <p className="font-semibold tracking-[-.02em]" style={type(20, 24)}>{name}</p>
        <div className="flex flex-wrap items-center" style={{ gap: u(8), marginTop: u(10), justifyContent: align === "left" ? "space-between" : side }}>
          <span
            className={cn("inline-flex items-center whitespace-nowrap border border-line bg-surface-raised font-semibold", TONE_TEXT[state.tone])}
            style={{ ...type(12, 16), gap: u(6), padding: `${u(3)} ${u(8)}`, borderRadius: u(7) }}
          >
            <i aria-hidden="true" className="shrink-0 rounded-full bg-current" style={{ width: u(7), height: u(7) }} />
            {state.label}
          </span>
          {elapsed && <span className="font-mono tabular-nums" style={type(13, 18)}>{elapsed}</span>}
        </div>
        {fits.metrics && (
          <div className="flex flex-wrap border-t border-line" style={{ ...type(13, 18), columnGap: u(11), marginTop: u(12), paddingTop: u(10), justifyContent: side }}>
            {metrics.map((m) => (
              <span key={m}>
                <Num>{m}</Num>
              </span>
            ))}
          </div>
        )}
        {problems.map((p) => (
          <p key={p.text} className={cn("flex border-l-2 border-current text-left", TONE_TEXT[p.tone])} style={{ ...type(14, 20), gap: u(7), marginTop: u(12), padding: `${u(7)} 0 ${u(7)} ${u(9)}` }}>
            <CircleAlertIcon aria-hidden="true" className="shrink-0" style={{ width: u(15), height: u(15), marginTop: u(2) }} />
            <span>
              <Num>{p.text}</Num>
            </span>
          </p>
        ))}
      </div>
    </div>
  );
}
