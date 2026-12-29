// renderer/main/video/use-feed-picture.ts — which of a feed's two streams a
// Video widget plays, and the handover between them.
//
// A pulled feed can carry a 720p address beside its own. Each stream is its own
// useVideoSession into its own <video>, so the wanted one starts UNDER the one on
// screen and comes to the front only once it has a picture: a tile that grows, or
// a screen that cannot keep up, changes stream with no gap, over WebRTC and HLS
// alike. A feed without a 720p address runs the one session it always did.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { classifyWindow, WINDOW_MS } from "@main/services/video/playback-health";
import { OutageLog } from "@main/services/repeat-log";
import type { FeedStream, StreamInUse, VideoPlaybackReport, VideoQuality } from "@main/types/video";
import { withJitter } from "../../lib/retry-delay";
import { useLatestRef } from "../../lib/use-latest-ref";
import { RECOVERED_AFTER_PLAYING_MS, useVideoSession, type SessionPhase, type VideoSessionInput, type VideoSessionResult } from "./use-video-session";

/** A tile drawn at most this many device pixels tall is small: 720p fills it. */
export const SMALL_TILE_PX = 720;
/** How long a 720p stream asked for first has to show a picture before the full
 *  one is started too, so a slow or dead address never leaves a tile waiting. */
export const HEAD_START_MS = 4_000;
/** How long after a 720p stream failed here before it is tried again, behind the full one. */
export const SUBSTREAM_RETRY_MS = 60_000;
/** The fewest frames a window must hold before its dropped share means anything:
 *  the move lasts until the page reloads, so a stumble at the start must not make it. */
export const MIN_FRAMES_TO_MOVE = 100;

// The feeds this page has moved to 720p because it dropped too many frames of the
// full stream. The page's, not a widget's: a view change must not send the feed back.
const moved = new Set<string>();
const moveListeners = new Set<() => void>();
function moveTo720p(feedId: string): void {
  moved.add(feedId);
  for (const cb of moveListeners) cb();
}
function subscribeMoves(cb: () => void): () => void {
  moveListeners.add(cb);
  return () => void moveListeners.delete(cb);
}
export function __resetMovesForTests(): void {
  moved.clear();
}

/** Every way a stream is failing to show, once it was wanted. */
const FAILED: Partial<Record<SessionPhase, string>> = { offline: "the address is not answering", "cant-play": "this screen can't play it" };
const showing = (phase: SessionPhase): boolean => phase === "live" || phase === "delayed";

export interface FeedPictureInput extends Omit<VideoSessionInput, "retry" | "onGaveUp"> {
  /** The <video> under or over `video` that the 720p stream plays into. */
  subVideo: HTMLVideoElement | null;
  /** This screen's Video quality; "auto" for anything that is not a screen. */
  quality: VideoQuality;
  /** How tall the tile is drawn, in device pixels; null until measured. */
  tileHeight: number | null;
}

export interface FeedPicture extends VideoSessionResult {
  /** The stream whose <video> is in front, which every other field is about. */
  stream: FeedStream;
  /** The full stream's own phase: the listening session is always that one. */
  fullPhase: SessionPhase;
}

export function useFeedPicture(input: FeedPictureInput): FeedPicture {
  const { active, feed, quality, tileHeight, subVideo, ...session } = input;
  const listenPath = input.listenPath ?? null;
  const substream = feed?.substream ?? null;
  const feedId = feed?.id ?? "";
  const name = feed?.name ?? "this feed";
  const onLogRef = useLatestRef(input.onLog);

  const subFeed = useMemo(
    () => (feed?.substream ? { ...feed, ...feed.substream, name: `${feed.name} at 720p`, audio: undefined } : null),
    [feed],
  );

  const isMoved = useSyncExternalStore(subscribeMoves, () => moved.has(feedId));
  const small = tileHeight !== null && tileHeight <= SMALL_TILE_PX;
  // Listening reads the full stream's sound, and picture and sound stay together.
  const asked = substream !== null && listenPath === null && (quality === "720p" || (quality === "auto" && (small || isMoved)));

  // Why the 720p stream failed here, until it is tried again; `down` outlasts that, until it
  // plays. An object: a retry that fails the same way is a new failure, with its own timer.
  const [failure, setFailure] = useState<{ reason: string } | null>(null);
  const [down, setDown] = useState(false);
  const [late, setLate] = useState(false);
  // Which streams had a picture as of the last render: what the other one waits behind.
  const [up, setUp] = useState({ full: false, sub: false });
  const want: FeedStream = asked && failure === null ? "720p" : "full";

  const full = useVideoSession({ ...session, feed, active: active && (want === "full" || late || down || (up.full && !up.sub)) });
  const sub = useVideoSession({
    ...session,
    feed: subFeed,
    feedDeleted: false,
    video: subVideo,
    listenPath: null,
    active: active && subFeed !== null && (want === "720p" || (up.sub && !up.full)),
    onGaveUp: (reason) => setFailure({ reason }),
  });

  const now = { full: showing(full.phase), sub: showing(sub.phase) };
  if (now.full !== up.full || now.sub !== up.sub) setUp(now);
  const refused = active && want === "720p" ? FAILED[sub.phase] : undefined;
  if (refused !== undefined && failure === null) setFailure({ reason: refused });
  if (failure !== null && !down) setDown(true);
  if (failure !== null && !asked) setFailure(null);
  if (down && (now.sub || !asked)) setDown(false);
  if (late && (now.sub || want === "full")) setLate(false);

  const waiting = active && want === "720p" && sub.phase === "connecting" && !now.full;
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setTimeout(() => setLate(true), HEAD_START_MS);
    return () => clearTimeout(timer);
  }, [waiting]);
  useEffect(() => {
    if (!active || failure === null) return undefined;
    const timer = setTimeout(() => setFailure(null), withJitter(SUBSTREAM_RETRY_MS));
    return () => clearTimeout(timer);
  }, [active, failure]);

  // One line when it stops playing here and one when it has held again, never one per try.
  const feedDown = feed?.status.state === "offline";
  const outageRef = useRef<OutageLog | null>(null);
  const outage = () => (outageRef.current ??= new OutageLog(0, Number.POSITIVE_INFINITY));
  useEffect(() => {
    // A feed that is off altogether is the relay's news, not this screen's.
    if (failure === null || feedDown) return;
    if (outage().fail(feedId, "down", Date.now()).log) onLogRef.current?.(`"${name}" does not play at 720p on this screen (${failure.reason}); using the full feed`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [failure]);
  useEffect(() => {
    if (!now.sub) return undefined;
    const timer = setTimeout(() => {
      const d = outage().ok(feedId, Date.now());
      if (d.log) onLogRef.current?.(`"${name}" plays at 720p on this screen again${d.note}`);
    }, RECOVERED_AFTER_PLAYING_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now.sub]);

  // The wanted stream once it has a picture, else whichever has one, else the one to wait on.
  const wantedUp = want === "full" ? now.full : now.sub;
  const other: FeedStream = want === "full" ? "720p" : "full";
  const otherUp = want === "full" ? now.sub : now.full;
  const stream: FeedStream = wantedUp ? want : otherUp ? other : down ? "full" : want;
  const front = stream === "full" ? full : sub;

  const inUse: StreamInUse | null = substream && { stream, moved: stream === "720p" && quality === "auto" && isMoved && !small, substreamDown: down };
  const frontRef = useLatestRef({ sample: front.sample, inUse, watch: substream !== null && quality === "auto" && stream === "full" && !small && listenPath === null, name });
  const windowRef = useRef<{ at: number; decoded: number; dropped: number }[]>([]);
  const sample = useCallback(async (): Promise<VideoPlaybackReport | null> => {
    const { inUse, watch, name } = frontRef.current;
    const report = await frontRef.current.sample();
    if (!report || !inUse) return report;
    if (watch) {
      const at = Date.now();
      windowRef.current = [...windowRef.current.filter((s) => at - s.at < WINDOW_MS), { at, decoded: report.decoded, dropped: report.dropped }];
      const sum = (k: "decoded" | "dropped") => windowRef.current.reduce((n, s) => n + s[k], 0);
      const totals = { decoded: sum("decoded"), dropped: sum("dropped"), stalls: 0 };
      if (totals.decoded + totals.dropped >= MIN_FRAMES_TO_MOVE && classifyWindow(totals).droppedBad && !moved.has(report.feedId)) {
        onLogRef.current?.(`"${name}" dropped ${totals.dropped} frames for ${totals.decoded} decoded on this screen; playing it at 720p until the page reloads`);
        moveTo720p(report.feedId);
      }
    } else windowRef.current = [];
    return { ...report, ...inUse };
  }, [frontRef, onLogRef]);

  return { phase: front.phase, latency: front.latency, embedUrl: full.embedUrl, listen: full.listen, sample, stream, fullPhase: full.phase };
}
