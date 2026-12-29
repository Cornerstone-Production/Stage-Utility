// preview-video.tsx: one device's picture while previews are on. Mounted, it plays;
// unmounted, it has stopped.

import { useEffect, useRef } from "react";

import { errorMessage } from "@main/services/errors";
import type { ResiDevice, ResiPlaybackDTO } from "@main/types/resi";
import { invoke, type ApiError } from "../../lib/api";
import { logToServer } from "../../lib/client-log";
import { useLatestRef } from "../../lib/use-latest-ref";
import { attachChannels, type ChannelLevels } from "./channel-levels";
import { startPreview, type PreviewPhase } from "./resi-player";
import { BACKUP_NOTE, channelsOf, previewNote, type PreviewSound } from "./resi-text";

/** What the rest of the page draws of a preview. */
export interface Preview {
  phase: PreviewPhase["phase"];
  sound: PreviewSound | null;
  /** Why no level can be drawn, or null when one can. */
  unheard: ReturnType<ChannelLevels["unheard"]>;
  levels: ChannelLevels | null;
}

/** How often to ask what the browser is handing over. The first answer waits for sound to flow. */
export const LOOK_MS = 2_000;
/** Resi lists a new broadcast up to a minute after a device starts on it: until then there is no address. */
export const ASK_AGAIN_MS = 15_000;
export const ASK_TIMES = 6;
/** What to ask a copy for while the stream's own count is unread, so the stereo one is not taken for it. */
const MOST_CHANNELS = 8;

export function PreviewVideo({ device, context, onPreview }: { device: ResiDevice; context: () => AudioContext | null; onPreview: (p: Preview | null) => void }) {
  const ref = useRef<HTMLVideoElement>(null);
  const latest = useLatestRef({ device, onPreview, context });
  const { kind, id } = device;

  useEffect(() => {
    const video = ref.current!;
    const hand = (p: Preview | null): void => latest.current.onPreview(p);
    const { name } = latest.current.device;
    // Every channel the stream should have, the ones it has lost included. 0 while unread.
    const declared = (): number => channelsOf(latest.current.device).drawn;
    let gone = false;
    let stop = (): void => {};
    let levels: ChannelLevels | null = null;
    let attached = false;
    let again: ReturnType<typeof setTimeout> | undefined;
    let phase: PreviewPhase = { phase: "starting" };
    let saidNote: string | null = null;

    const listen = (): void => {
      const ctx = latest.current.context();
      if (attached || !ctx || !declared()) return;
      attached = true;
      levels = attachChannels(ctx, video, declared());
    };
    const tell = (): void => {
      if (gone) return;
      const sound = phase.phase === "playing" ? { copy: phase.copy, carried: phase.carried(), handed: levels?.handed() ?? null } : null;
      const unheard = levels ? levels.unheard() : "unread";
      hand({ phase: phase.phase, sound, unheard, levels });
      const { present } = channelsOf(latest.current.device);
      const note = sound && present ? previewNote(present, sound, unheard) : null;
      // Falling back was said when it happened, and on a phone it is no fallback.
      if (note && note !== BACKUP_NOTE && note !== saidNote) logToServer("resi", `preview of ${name}: ${note}`);
      saidNote = note ?? saidNote;
    };
    tell();
    const timer = setInterval(() => {
      if (phase.phase !== "playing") return;
      listen();
      tell();
    }, LOOK_MS);

    const ask = (times: number): void => {
      invoke<ResiPlaybackDTO>("resi:playback", { kind, id }).then(
        (at) => {
          if (gone) return;
          listen();
          stop = startPreview(video, at, {
            name,
            channels: declared() || MOST_CHANNELS,
            onPhase: (next) => {
              phase = next;
              // What the browser hands over is not known until some has played.
              if (next.phase !== "playing") tell();
              else hand({ phase: "playing", sound: null, unheard: levels ? null : "unread", levels });
            },
          });
        },
        (err: unknown) => {
          if (gone) return;
          if ((err as ApiError).status === 404 && times > 1) {
            again = setTimeout(() => ask(times - 1), ASK_AGAIN_MS);
            return;
          }
          logToServer("resi", `preview of ${name}: ${errorMessage(err)}`);
          phase = { phase: "blocked" };
          tell();
        },
      );
    };
    ask(ASK_TIMES);
    return () => {
      gone = true;
      clearInterval(timer);
      clearTimeout(again);
      stop();
      levels?.stop();
      hand(null);
    };
  }, [kind, id, latest]);

  return <video ref={ref} muted playsInline className="block size-full object-contain" />;
}
