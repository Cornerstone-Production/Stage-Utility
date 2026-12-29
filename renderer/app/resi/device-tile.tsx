// device-tile.tsx: one device's picture, name and state in the Previews card.

import { Loader2Icon, Maximize2Icon } from "lucide-react";

import type { ResiDevice } from "@main/types/resi";
import { cn } from "../../lib/cn";
import { Pill } from "./parts";
import { PreviewVideo, type Preview } from "./preview-video";
import { clock, isRunning, stateOf } from "./resi-text";

function Note({ children, quiet }: { children: React.ReactNode; quiet?: boolean }) {
  return <span className={cn("p-2 text-center text-[14px] leading-5", quiet && "text-fg-muted")}>{children}</span>;
}

/** What the screen says in place of a picture, or null where there is one or one is on its way. */
function screenNote(device: ResiDevice, connected: boolean, playing: boolean, preview: Preview | null): React.ReactNode {
  if (!connected || device.state === "unknown") return <Note>Resi unreachable</Note>;
  if (device.state === "stopped-reporting") return <Note>No picture while it is not reporting</Note>;
  if (!isRunning(device)) return <Note>{device.kind === "encoder" ? "Off air" : stateOf(device).label}</Note>;
  if (!playing) return <Note quiet>Preview stopped</Note>;
  if (preview?.phase !== "blocked") return null;
  return (
    <Note>
      Preview unavailable
      <br />
      <span className="text-caption1 text-fg-muted">Resi would not play the stream here</span>
    </Note>
  );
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
  // A new broadcast is a new stream at a new address.
  const stream = device.kind === "encoder" ? device.startedAt : device.event;
  return (
    <div className={cn("grid min-w-0 content-start gap-2", className)}>
      <button
        type="button"
        onClick={onLarge}
        aria-label={`${device.name}, ${label}, ${large ? "show all" : "make it large"}`}
        className={cn(
          "relative grid aspect-video w-full place-items-center overflow-hidden rounded-lg border kiosk-surface p-0 font-medium text-fg",
          "focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-focus",
          connected && device.problems.length ? "border-danger-9" : "border-line-strong hover:border-fg-subtle",
        )}
      >
        {note}
        {/* Kept when blocked: a preview is tried again only when somebody starts it again. */}
        {connected && playing && isRunning(device) && (
          <span className={cn("absolute inset-0", preview?.phase === "blocked" && "hidden")}>
            <PreviewVideo key={stream ?? ""} device={device} context={context} onPreview={onPreview} />
          </span>
        )}
        {!note && preview?.phase !== "playing" && <Loader2Icon aria-label="Starting" className="relative size-5 animate-spin text-fg-subtle" />}
      </button>
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="grid min-w-0">
          <strong className="text-[14px] leading-[19px] font-semibold [overflow-wrap:anywhere]">{device.name}</strong>
          {device.site && <span className="text-footnote text-fg-muted">{device.site}</span>}
        </span>
        <span className="ml-auto flex items-center gap-2">
          <Pill tone={tone}>{label}</Pill>
          {startedAt && device.state === "live" && <span className="font-mono text-footnote tabular-nums">{clock((now - Date.parse(startedAt)) / 1000)}</span>}
        </span>
        <button
          type="button"
          onClick={onLarge}
          aria-pressed={large}
          aria-label={large ? "Show all" : `Make ${device.name} large`}
          className="touch-target-y rounded-[7px] px-1.5 py-1 text-fg-muted hover:bg-fill-hover focus-visible:outline-2 focus-visible:outline-focus aria-pressed:bg-fill aria-pressed:text-accent-text"
        >
          <Maximize2Icon aria-hidden="true" className="size-[18px]" />
        </button>
      </div>
    </div>
  );
}
