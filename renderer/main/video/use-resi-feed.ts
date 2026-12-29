// use-resi-feed.ts: a Resi feed as something a screen can play.
//
// The feed holds a device and never an address. While it is on screen this follows what
// the device is doing on "resi:feeds", asks for the address of the stream it is running,
// and asks again when that is another stream: a new event swaps the picture with nothing
// edited. The picture is then played like any other HLS address.

import { useEffect, useState } from "react";

import { errorMessage } from "@main/services/errors";
import type { ResiDeviceKind, ResiFeedDevice, ResiFeedsDTO, ResiPlaybackDTO } from "@main/types/resi";
import type { VideoFeedView } from "@main/types/video";
import { invoke } from "../../lib/api";
import { withJitter } from "../../lib/retry-delay";
import { useLatestRef } from "../../lib/use-latest-ref";
import { useStatusChannel, type StatusChannelResult } from "../use-status-channel";
import { canDecode } from "./choose-playback";

/** How long after an address could not be had before asking again. */
export const ASK_AGAIN_MS = 10_000;

const read = () => invoke<ResiFeedsDTO>("resi:getFeeds");

/** What every device on the account is running. Subscribing is what has the server ask Resi, so only a feed on screen and the Video feeds page may. */
export function useResiFeeds(enabled: boolean): StatusChannelResult<ResiFeedsDTO> {
  return useStatusChannel<ResiFeedsDTO>(read, "resi:feeds", enabled);
}

export const resiListOf = (r: ResiFeedsDTO | null, kind: ResiDeviceKind): ResiFeedDevice[] | null => (kind === "encoder" ? r?.encoders : r?.decoders) ?? null;

/** Why there is nothing to play, as the widget's two lines, or null while there is or it is not known. */
export interface ResiCover {
  phase: "offline" | "cant-play";
  big: string;
  small: string;
}

function coverFor(r: ResiFeedsDTO, kind: ResiDeviceKind, id: string, name: string): ResiCover | null {
  const offline = (big: string, small: string): ResiCover => ({ phase: "offline", big, small });
  const unavailable = (why: string): ResiCover => offline(`${name} is unavailable`, why);
  if (r.account === "off") return offline("Resi is off", "Turn it on under Integrations to play this feed");
  if (r.account === "unreachable") return offline("Resi unreachable", "It will appear here when Resi answers");
  const list = resiListOf(r, kind);
  if (!list) return unavailable(`Resi's ${kind} list could not be read`);
  const device = list.find((d) => d.id === id);
  switch (device?.state) {
    case undefined:
      return unavailable(`Its ${kind} is not on the Resi account`);
    case "off-air":
      return offline("Off air", "It will appear here when the stream starts");
    case "stopped-reporting":
      return unavailable(`Its ${kind} has stopped reporting`);
    case "no-stream":
      return unavailable(kind === "encoder" ? "Resi lists no stream for its encoder yet" : "No one running event matches what its decoder is playing");
    case "live": {
      const codec = device.format?.video?.codec;
      return codec && !canDecode(codec) ? { phase: "cant-play", big: `This screen cannot play ${codec} video`, small: `${name} plays on the other screens` } : null;
    }
  }
}

/** The feed with its address in it, and what to say while it has none. Any other feed is handed back as it came. */
export function useResiFeed(feed: VideoFeedView | null, active: boolean, onLog: (line: string) => void): { feed: VideoFeedView | null; cover: ResiCover | null } {
  const source = feed?.play.via === "resi" ? feed.play : null;
  const { value, known } = useResiFeeds(active && source !== null);
  // "unread" is the server not having asked yet, just started included: no news of the stream, so nothing to act on.
  const heard = known && value?.account !== "unread" ? value : null;
  const name = feed?.name ?? "this feed";
  const latest = useLatestRef({ name, onLog });

  const device = source && `${source.device}:${source.id}`;
  const [at, setAt] = useState<{ device: string; url: string } | null>(null);
  const cover = heard && source ? coverFor(heard, source.device, source.id, name) : null;
  const stream = heard && source && !cover ? (resiListOf(heard, source.device)?.find((d) => d.id === source.id)?.stream ?? null) : null;
  // Out of reach is Resi's own servers: the media host a screen is playing from goes on.
  const holding = at !== null && heard?.account === "unreachable";
  if (at !== null && (at.device !== device || !active || (cover !== null && !holding))) setAt(null);

  const kind = source?.device ?? null;
  const id = source?.id ?? null;
  useEffect(() => {
    if (stream === null || kind === null) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let over = false;
    let said = false;
    const ask = (): void => {
      invoke<ResiPlaybackDTO>("resi:playback", { kind, id })
        .then(({ hls }) => {
          if (over) return;
          if (hls === null) throw new Error("Resi gave no address for it");
          setAt({ device: `${kind}:${id}`, url: hls });
        })
        .catch((err: unknown) => {
          if (over) return;
          if (!said) latest.current.onLog(`"${latest.current.name}" has no address to play yet (${errorMessage(err)}); asking again`);
          said = true;
          timer = setTimeout(ask, withJitter(ASK_AGAIN_MS));
        });
    };
    ask();
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }, [stream, kind, id, latest]);

  if (!feed || !source) return { feed, cover: null };
  if (cover && !holding) return { feed: null, cover };
  return { feed: at && { ...feed, play: { via: "external", url: at.url, protocol: "hls" } }, cover: null };
}
