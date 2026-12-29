// renderer/main/video/choose-playback.ts — which way this screen plays a feed.
//
// WebRTC first: under a second behind. HLS when WebRTC cannot carry the stream
// (B-frames), is missing, or failed here; 2 to 6 s behind, so the widget badges
// it. The embed player for YouTube and Resi. Otherwise this screen cannot play it.

import type { FeedPlay, FeedStatus } from "@main/types/video";

export interface PlaybackInput {
  play: FeedPlay;
  status: FeedStatus;
  caps: { webrtc: boolean; nativeHls: boolean; mse: boolean };
  /** The screen's "Use HLS on this screen" switch; true where it is not set. */
  allowHls: boolean;
  /** WebRTC connected but showed no frame, or did not connect, on this screen. */
  webrtcFailed: boolean;
}

export type PlaybackChoice =
  | { method: "webrtc"; url: string }
  | { method: "hls"; url: string }
  | { method: "embed"; url: string }
  | { method: "none"; reason: "hls-off-here" | "no-player" };

/** Codecs some browsers lack, as a stream of each is asked about: under either of HEVC's two names. */
const ASK_ABOUT: Partial<Record<string, string[]>> = { HEVC: ["hvc1.1.6.L123.B0", "hev1.1.6.L123.B0"], AV1: ["av01.0.08M.08"] };

/** Whether this browser says it can decode `codec`, by the name Resi's format gives it. One it is not asked about is taken to play. */
export function canDecode(codec: string): boolean {
  const g = globalThis as { MediaSource?: typeof MediaSource; ManagedMediaSource?: typeof MediaSource };
  const source = g.MediaSource ?? g.ManagedMediaSource;
  const types = ASK_ABOUT[codec]?.map((c) => `video/mp4; codecs="${c}"`);
  if (!types) return true;
  if (source) return types.some((t) => source.isTypeSupported(t));
  const v = document.createElement("video");
  return types.some((t) => v.canPlayType(t) !== "");
}

export function choosePlayback(i: PlaybackInput): PlaybackChoice {
  const p = i.play;
  if (p.via === "embed") return { method: "embed", url: p.src };
  const hls = (url: string): PlaybackChoice => {
    if (!i.allowHls) return { method: "none", reason: "hls-off-here" };
    if (!i.caps.nativeHls && !i.caps.mse) return { method: "none", reason: "no-player" };
    return { method: "hls", url };
  };

  if (p.via === "external") {
    if (p.protocol === "hls") return hls(p.url);
    return i.caps.webrtc && !i.webrtcFailed ? { method: "webrtc", url: p.url } : { method: "none", reason: "no-player" };
  }
  // Never as it is: use-resi-feed.ts hands it over as the address it found.
  if (p.via === "resi") return { method: "none", reason: "no-player" };
  const webrtcOk = i.caps.webrtc && !i.webrtcFailed && i.status.delayedBecause !== "b-frames";
  return webrtcOk ? { method: "webrtc", url: p.whep } : hls(p.hls);
}

/**
 * Media Source Extensions in either form: `MediaSource`, or `ManagedMediaSource`,
 * which is all an iPhone on iOS 17.1 or later has. hls.js uses whichever exists,
 * so either one means hls.js can play here.
 */
export function mseAvailable(): boolean {
  const g = globalThis as { MediaSource?: unknown; ManagedMediaSource?: unknown };
  return typeof g.MediaSource === "function" || typeof g.ManagedMediaSource === "function";
}

export function browserCaps(): PlaybackInput["caps"] {
  const v = document.createElement("video");
  return {
    webrtc: typeof RTCPeerConnection === "function",
    nativeHls: v.canPlayType("application/vnd.apple.mpegurl") !== "",
    mse: mseAvailable(),
  };
}
