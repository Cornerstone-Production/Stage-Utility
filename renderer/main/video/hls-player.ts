// renderer/main/video/hls-player.ts — hls.js wherever Media Source Extensions
// exist, native HLS only where they do not (older iOS), hls.js imported only
// when a feed needs it.
//
// hls.js first, not native first: Chrome now answers canPlayType for HLS with
// "maybe", and its native player fails on the relay's low-latency HLS (one
// frame, then a demuxer error) where hls.js plays the same playlist in the
// same browser. Safari has MSE too, so it takes hls.js as well.

import { nextRetryDelay } from "@renderer/lib/retry-delay";
import { mseAvailable } from "./choose-playback";

export interface HlsSession {
  stop: () => void;
  /** Seconds behind the live edge, for the "N s behind" badge. */
  latencySeconds: () => number | null;
  /** Jumps back to live when playback has fallen more than LIVE_JUMP_MARGIN_S
   *  behind where hls.js aims to sit. Returns the seconds skipped, "held" on
   *  every call once it has kept within that for LIVE_HELD_S, or null
   *  when it did nothing. Called once a second; never jumps while paused.
   *  Native HLS never jumps: it picks its own distance from live and does not
   *  say what it is, and a guess that sits short of it would jump every
   *  cooldown, holding the picture each time. */
  catchUp: () => number | "held" | null;
  /** Channels in the sound being played, as the playlist declares them. Null when it does not. */
  audioChannels: () => number | null;
}

/** How far past its target latency a feed may fall before it jumps back to
 *  live. A stall (the source hiccupping, the relay reconnecting) resumes
 *  where it stopped, and nothing in hls.js's defaults ever wins that time
 *  back: its playback-rate catch-up is off, and it treats anything more than
 *  one segment past target as deliberate DVR viewing. */
export const LIVE_JUMP_MARGIN_S = 2;
/** The wait after a jump before the next. A jump lands where nothing is
 *  buffered yet, so the picture holds while it loads, and on a slow link (a
 *  round trip of a quarter second is enough) that puts it behind again: jumping
 *  every time kept such a screen skipping for as long as it was open, where left
 *  alone it plays steadily a few seconds late. So the wait doubles, up to the
 *  second figure, until the picture has kept up for LINK_KEEPS_UP_S: a slow link
 *  is behind again in about 10 s, where separate short freezes are further apart. */
export const LIVE_JUMP_COOLDOWN_MS = 10_000;
export const LIVE_JUMP_COOLDOWN_MAX_MS = 5 * 60_000;
export const LINK_KEEPS_UP_S = 30;
/** How long a picture must stay within the margin before it counts as caught up. */
export const LIVE_HELD_S = 60;
/** hls.js speeds playback up to this, never faster, while it is less than one
 *  segment past its target with over a second buffered — the small gaps a
 *  jump would be too heavy for. The <video> is muted, so the only tell is
 *  motion briefly a little quick. */
export const MAX_LIVE_SYNC_RATE = 1.25;

type HlsModule = typeof import("hls.js");
const importHls = (): Promise<HlsModule> => import("hls.js");
let loadHls = importHls;

/** Tests hand in a stand-in for hls.js, which under Node has no MediaSource
 *  to attach to; null puts the real import back. */
export function __setHlsLoaderForTests(load: (() => Promise<HlsModule>) | null): void {
  loadHls = load ?? importHls;
}

/** `onFatal`: a fatal hls.js error (`Hls.Events.ERROR` with `data.fatal`),
 *  reported so the widget can show Offline and retry with its backoff. Native
 *  HLS has no such event — a native failure surfaces as the `<video>` element's
 *  own `error` event, which the widget already listens for directly.
 *  `signal`: the attempt this belongs to has ended. Checked after the import,
 *  since a newer attempt may own the element by then: nothing is built and the
 *  promise rejects with an AbortError.
 *  `audioChannels`: take the sound with this many channels when the playlist has
 *  more than one. */
export async function startHls(
  url: string,
  video: HTMLVideoElement,
  opts?: { onFatal?: (why: string) => void; signal?: AbortSignal; audioChannels?: number },
): Promise<HlsSession> {
  if (!mseAvailable()) {
    video.src = url;
    return {
      stop() { video.removeAttribute("src"); video.load(); },
      latencySeconds() {
        const r = video.seekable;
        return r.length ? Math.max(0, r.end(r.length - 1) - video.currentTime) : null;
      },
      catchUp: () => null,
      audioChannels: () => null,
    };
  }
  const { default: Hls } = await loadHls();
  if (opts?.signal?.aborted) throw new DOMException("the attempt ended while hls.js loaded", "AbortError");
  const hls = new Hls({ lowLatencyMode: true, backBufferLength: 10, maxLiveSyncPlaybackRate: MAX_LIVE_SYNC_RATE, ...(opts?.audioChannels ? { audioPreference: { channels: String(opts.audioChannels) } } : {}) });
  const onFatal = opts?.onFatal;
  if (onFatal) {
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (data.fatal) onFatal(data.details ?? data.type);
    });
  }
  hls.loadSource(url);
  hls.attachMedia(video);
  const latencySeconds = () => (typeof hls.latency === "number" && Number.isFinite(hls.latency) ? hls.latency : null);
  let lastJumpAt = -Infinity;
  let cooldownMs = 0;
  let keptUpS = 0; // calls in a row seen within the margin; a pause or an unknown latency is not keeping up
  return {
    stop() { hls.destroy(); },
    latencySeconds,
    audioChannels: () => Number.parseInt(hls.audioTracks[hls.audioTrack]?.channels ?? "", 10) || null,
    catchUp() {
      // Paused, the gap grows by design and a jump would only spend the
      // cooldown before play resumes and needs it.
      const latency = latencySeconds();
      const { targetLatency, liveSyncPosition } = hls;
      const known = !video.paused && latency !== null && targetLatency !== null && liveSyncPosition !== null;
      keptUpS = known && latency - targetLatency <= LIVE_JUMP_MARGIN_S ? keptUpS + 1 : 0;
      if (keptUpS >= LINK_KEEPS_UP_S) cooldownMs = 0;
      if (!known || keptUpS > 0) return keptUpS >= LIVE_HELD_S ? "held" : null;
      const now = Date.now();
      if (now - lastJumpAt < cooldownMs) return null;
      // Through a long source stall the latency keeps growing while the
      // playlist stands still, and the sync position can sit BEHIND the
      // stuck playhead: a "jump" there would replay video.
      const skipped = liveSyncPosition - video.currentTime;
      if (skipped <= 0) return null;
      lastJumpAt = now;
      cooldownMs = nextRetryDelay(cooldownMs, LIVE_JUMP_COOLDOWN_MS, LIVE_JUMP_COOLDOWN_MAX_MS);
      video.currentTime = liveSyncPosition;
      return skipped;
    },
  };
}
