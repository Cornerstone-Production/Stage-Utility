// device-tile.tsx: one device's picture, name and state in the Previews card.

import { Loader2Icon, Maximize2Icon } from "lucide-react";

import type { ResiDevice } from "@main/types/resi";
import { cn } from "../../lib/cn";
import { Pill } from "./parts";
import { PreviewVideo, type Preview } from "./preview-video";
import { clock, isRunning, stateOf } from "./resi-text";

/** What the screen says in place of a picture, or null where there is one or one is on its way. */
function screenNote(device: ResiDevice, connected: boolean, playing: boolean, preview: Preview | null): { text: string; detail?: string; quiet?: boolean } | null {
  if (!connected || device.state === "unknown") return { text: "Resi unreachable" };
  if (device.state === "stopped-reporting") return { text: "No picture while it is not reporting" };
  if (!isRunning(device)) return { text: stateOf(device).label };
  if (!playing) return { text: "Preview stopped", quiet: true };
  return preview?.phase === "blocked" ? { text: "Preview unavailable", detail: "Resi would not play the stream here" } : null;
}

export function DeviceTile({
  device,
  connected,
  playing,
  preview,
  large,
  now,
  context,
  onPreview,
  onLarge,
  className,
}: {
  device: ResiDevice;
  connected: boolean;
  /** The previews are started. */
  playing: boolean;
  preview: Preview | null;
  large: boolean;
  now: number;
  context: () => AudioContext | null;
  onPreview: (p: Preview | null) => void;
  onLarge: () => void;
  className?: string;
}) {
  const { label, tone } = stateOf(device);
  const startedAt = device.kind === "encoder" ? device.startedAt : null;
  const note = screenNote(device, connected, playing, preview);
  const starting = !note && preview?.phase !== "playing";
  // A new broadcast is a new stream at a new address.
  const stream = device.kind === "encoder" ? device.startedAt : device.event;
  return (
    <div className={cn("@container/tile grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-2", className)}>
      <button
        type="button"
        data-wall="picture"
        onClick={onLarge}
        aria-label={`${device.name}, ${label}, ${large ? "show all" : "make it large"}`}
        // Its label stands in for what it holds, so what the screen says is given as well.
        aria-description={note ? [note.text, note.detail].filter(Boolean).join(". ") : starting ? "Starting" : undefined}
        className={cn(
          "relative grid aspect-video w-full place-items-center overflow-hidden rounded-lg border kiosk-surface p-0 font-medium text-fg",
          "focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-focus",
          connected && device.problems.length ? "border-danger-9" : "border-line-strong hover:border-fg-subtle",
        )}
      >
        {note && (
          <span className={cn("p-2 text-center text-[14px] leading-5", note.quiet && "text-fg-muted")}>
            {note.text}
            {note.detail && <span className="block text-caption1 text-fg-muted">{note.detail}</span>}
          </span>
        )}
        {/* Kept when blocked: a preview is tried again only when somebody starts it again. */}
        {connected && playing && isRunning(device) && (
          <span className={cn("absolute inset-0", preview?.phase === "blocked" && "hidden")}>
            <PreviewVideo key={stream ?? ""} device={device} context={context} onPreview={onPreview} />
          </span>
        )}
        {starting && <Loader2Icon aria-hidden="true" className="relative size-5 animate-spin text-fg-subtle" />}
      </button>
      {/* A long name takes a second line: the state and the arrows stay beside it. */}
      <div className="flex items-center gap-2.5">
        <span data-wall="caption" className="mr-auto grid min-w-0">
          <strong className="text-[14px] leading-[19px] font-semibold [overflow-wrap:anywhere]">{device.name}</strong>
          {device.site && <span className="text-footnote text-fg-muted">{device.site}</span>}
        </span>
        <span data-wall="caption" className="flex shrink-0 items-center gap-2.5">
          <span className="flex flex-col items-end gap-x-2 gap-y-0.5 @min-[260px]/tile:flex-row @min-[260px]/tile:items-center">
            <Pill tone={tone}>{label}</Pill>
            {startedAt && device.state === "live" && <span className="font-mono text-footnote tabular-nums">{clock((now - Date.parse(startedAt)) / 1000)}</span>}
          </span>
          <button
            type="button"
            onClick={onLarge}
            aria-pressed={large}
            aria-label={large ? "Show all" : `Make ${device.name} large`}
            className="touch-target-y rounded-[7px] px-1.5 py-1 text-fg-muted hover:bg-fill-hover focus-visible:outline-2 focus-visible:outline-focus aria-pressed:bg-fill aria-pressed:text-accent-soft-fg"
          >
            <Maximize2Icon aria-hidden="true" className="size-[18px]" />
          </button>
        </span>
      </div>
    </div>
  );
}
