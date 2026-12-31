// renderer/main/video/use-video-session.ts — the playback session state
// machine: connect, wait for a frame, badge a delayed picture, detect a drop
// and retry it with backoff. Pulled out of the widget so it is testable with
// fake timers and a fake RTCPeerConnection, with no DOM measurement, no CSS,
// and no React render involved — video-object.tsx keeps only presentation.
//
// Two layers:
//  - `startPlaybackAttempt` is a PLAIN FUNCTION: one attempt at playing one
//    `choice` into one <video> element. It owns every timer and listener for
//    that attempt and reports exactly one terminal outcome — never a retry
//    decision, never React state.
//  - `probeWebrtc` is a plain function too: a WebRTC session opened beside a
//    playing HLS picture, into no element, to learn whether WebRTC carries the
//    feed here again. A probe that sees frames hands its session to the next
//    attempt, so the picture moves over without a second connection.
//  - `useVideoSession` is the hook: it decides WHEN to start an attempt (feed
//    known, on screen, not paused), holds the WebRTC-viability verdict and the
//    backoff counter across attempts, runs the probe while that verdict
//    stands, and turns each attempt's outcome into render state.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatAge } from "@renderer/lib/age-label";
import { useLatestRef } from "@renderer/lib/use-latest-ref";
import { withJitter } from "@renderer/lib/retry-delay";
import { LISTEN_START_TIMEOUT_MS, relayPlayback, type VideoFeedView, type VideoPlaybackReport } from "@main/types/video";
import { errorMessage } from "@main/services/errors";
import { OutageLog } from "@main/services/repeat-log";
import { browserCaps, choosePlayback, type PlaybackChoice } from "./choose-playback";
import { startHls, type HlsSession } from "./hls-player";
import { createSampler, type PlaybackSampler, type SampleSource } from "./playback-stats";
import { startWhep, WhepError, type WhepSession } from "./whep-client";

/**
 * A relay feed's WHEP answer in this set means the encoder cannot be
 * carried over WebRTC AT ALL (an unsupported codec/profile, a malformed
 * offer this relay's build rejects) — a verdict about the STREAM, not the
 * network, so it falls back to HLS. Everything else (404 while a push feed's
 * source has not connected yet, a 5xx, a network error) retries the same
 * method: those say nothing about whether WebRTC itself can carry this feed.
 * An EXTERNAL WHEP feed gets none of this — "Stage Utility cannot report its
 * health" (main/types/video.ts), so every failure there retries.
 */
const RELAY_WEBRTC_REFUSAL_STATUSES = new Set([400, 406, 415, 422]);

export const CONNECT_TIMEOUT_MS = 10_000;
/** The handshake window of a listening session: the relay holds the WHEP POST while it starts the feed's ffmpeg (up to LISTEN_START_TIMEOUT_MS, and the encoder dial is inside that), so a cold start of 10 to 15 s must not read as "no response" and count toward LISTEN_MAX_FAILURES. */
export const LISTEN_CONNECT_TIMEOUT_MS = LISTEN_START_TIMEOUT_MS + 5000;
export const FIRST_FRAME_TIMEOUT_MS = 5000;
/** HLS gets longer: a segmented playlist's first fetch-and-buffer routinely
 *  takes longer than a WebRTC track's first frame, and unlike WebRTC there is
 *  no faster fallback waiting behind it — a short timeout here would just
 *  retry HLS against itself sooner than the format needs. */
export const HLS_FIRST_FRAME_TIMEOUT_MS = 15_000;
export const RETRY_MIN_MS = 1000;
export const RETRY_MAX_MS = 30_000;
/** How long playback must hold, with no drop, before the backoff starts over.
 *  One frame is not recovery:
 *  Chrome's native HLS player showed one frame of the relay's low-latency
 *  HLS and then failed, every time. */
export const RESET_AFTER_PLAYING_MS = 10_000;
/** How long playback must hold before a failing streak is logged as over. Longer
 *  than RESET_AFTER_PLAYING_MS: a picture that freezes again every 20 s or so
 *  (a decoder that wedges on every session) is one outage, not a pair of
 *  lines per cycle. */
export const RECOVERED_AFTER_PLAYING_MS = 60_000;
/** After WebRTC has played a relay feed on a screen, how many sessions in a row
 *  may connect with no frame and be retried over WebRTC as a silent source
 *  before the usual verdict applies again and the feed falls back to HLS. */
export const SILENT_SOURCE_RETRIES = 3;
/** A failing streak's "still failing" reminder, at most this often. */
export const STREAK_REMIND_MS = 5 * 60 * 1000;
/** How long a relay feed plays over HLS after WebRTC proved unusable on this
 *  screen before WebRTC is tried again: the verdict is about a moment (a
 *  blocked port, an encoder's settings), not about the screen for ever. */
export const WEBRTC_RETRY_AFTER_MS = 5 * 60 * 1000;
/** How long a WebRTC probe beside a playing HLS picture has to show frames:
 *  the handshake's window plus a first frame's. */
export const PROBE_TIMEOUT_MS = CONNECT_TIMEOUT_MS + FIRST_FRAME_TIMEOUT_MS;
/** How often a probe reads its peer connection's frame count. */
export const PROBE_POLL_MS = 500;
/** How long a webrtc connectionState of failed/disconnected must persist, once
 *  a session was already showing a picture, before it counts as dropped. */
export const DROP_GRACE_MS = 3000;
/** How often the decoded-frame count is read while waiting for a first frame. */
export const FRAME_POLL_MS = 200;
/** How long a picture that was playing may go without a new decoded frame
 *  before the attempt counts as dropped and is retried. The connection can
 *  read "connected" all the while: a source that stops sending held one for
 *  about 19 s before the relay gave up on it, and a wedged decoder ("Too many
 *  frames backed up in the decoder") holds one for ever, the picture frozen on
 *  its last frame until the feed was routed away and back. */
export const FRAME_STALL_MS = 5000;
/** HLS gets longer, as for its first frame: a segmented playlist stalls for a
 *  segment's length routinely and catches up by itself. */
export const HLS_FRAME_STALL_MS = 15_000;
/** How often the decoded-frame count is read while a picture plays. */
export const STALL_POLL_MS = 1000;

/** How many times in a row a listening session may drop before the page gives the sound up and plays the picture alone. */
export const LISTEN_MAX_FAILURES = 3;

export type SessionPhase = "connecting" | "waiting" | "live" | "delayed" | "offline" | "cant-play";

interface AttemptCallbacks {
  onPhase: (phase: "connecting" | "live" | "delayed") => void;
  onLatency: (seconds: number | null) => void;
  /** What the once-a-second live check did, when it did anything: the seconds an
   *  HLS picture skipped jumping back to live, or "held" while it stays there —
   *  see HlsSession.catchUp. */
  onCatchUp: (did: number | "held") => void;
  /**
   * WebRTC cannot be carried on THIS screen for THIS relay feed: it
   * connected but no frame ever arrived, or a working handshake never
   * reached "connected" — a verdict about the browser/network path, not
   * about whether the far end is reachable at all. The caller plays HLS
   * instead, for WEBRTC_RETRY_AFTER_MS. Only ever reported for a relay feed:
   * anything else has no HLS to fall back to, so the same evidence arrives
   * as `onDropped` and is retried with backoff.
   */
  onWebrtcUnusable: (reason: string) => void;
  /**
   * The attempt died for a reason that says nothing about whether THIS
   * METHOD can work here: a POST that never got a reply, a mid-stream
   * disconnect, an hls.js fatal error, the <video> element's own error. The
   * caller should retry the SAME method after a backoff — this is also what
   * an external WHEP feed with no HLS to fall back to needs, since marking
   * it permanently unusable would leave it on "can't play" forever with no
   * path back.
   *
   * `silentSource` is true when a WebRTC session connected and showed no frame
   * where WebRTC has already played this feed (see `webrtcHasPlayed`).
   */
  onDropped: (reason: string, silentSource?: boolean) => void;
  /**
   * A listening attempt (`choice.listen`) the relay refused with a verdict status
   * (400/406/415/422). It has no HLS twin, so the caller gives the sound up at once.
   * Any other listening failure is `onDropped`, which the caller counts.
   */
  onListenFailed?: (reason: string) => void;
  /**
   * Fired once, the moment THIS attempt's own session exists — the WHEP
   * answer applied, or the HLS session attached — never for probeWebrtc's
   * separate, detached session below, which has no AttemptCallbacks at all
   * and so can never reach this. Lets a caller build a playback-stats
   * sampler against exactly the session whose picture is about to be on
   * screen, with no notion of "probe" needed here to get it right.
   */
  onSession?: (active: { method: "webrtc"; pc: RTCPeerConnection } | { method: "hls" }) => void;
}

export interface PlaybackAttempt {
  stop: () => void;
}

type ActiveSession = { kind: "webrtc"; s: WhepSession } | { kind: "hls"; s: HlsSession };

/** HTMLMediaElement.HAVE_CURRENT_DATA: a frame for the current position is there to show. */
const HAVE_CURRENT_DATA = 2;

/**
 * A number that grows while the element plays a picture, for the first-frame
 * and stall polls: its decoded-frame count, or, in a browser with no
 * getVideoPlaybackQuality, its playback position. `byPosition` says which.
 */
function playbackProgress(video: HTMLVideoElement): { read: () => number; byPosition: boolean } {
  const v = video as HTMLVideoElement & { getVideoPlaybackQuality?: () => { totalVideoFrames: number } };
  const quality = v.getVideoPlaybackQuality;
  if (typeof quality === "function") return { read: () => quality.call(v).totalVideoFrames, byPosition: false };
  return { read: () => v.currentTime, byPosition: true };
}

function stopActiveSession(session: ActiveSession | null): void {
  if (!session) return;
  void session.s.stop();
}

export type PlaybackAttemptChoice =
  /** `listen` asks for the sound too, from the feed's listening path. It has no HLS twin, so it is never relay-managed. */
  | { method: "webrtc"; url: string; relayManaged: boolean; listen?: boolean }
  | { method: "hls"; url: string };

/** A WebRTC session a probe already proved is carrying frames, handed to the
 *  attempt that replaces the HLS picture: its stream goes straight onto the
 *  widget's <video>, with no second connection. */
export interface AdoptedWebrtc {
  url: string;
  session: WhepSession;
  stream: MediaStream;
}

/**
 * One attempt at playing `choice` into `video`. Every exit path — a frame
 * timeout, a connect timeout, a mid-stream drop, an hls.js fatal error, the
 * `<video>` element's own `error` event, or the caller's own `stop()` —
 * funnels through the single `end()` below, guarded by `ended`, so a timer
 * firing after another one already decided the outcome can never re-stop an
 * already-stopped session (no double DELETE) and can never report a second,
 * contradictory outcome.
 */
export function startPlaybackAttempt(
  video: HTMLVideoElement,
  choice: PlaybackAttemptChoice,
  cb: AttemptCallbacks,
  adopt?: AdoptedWebrtc,
  /** WebRTC has already shown this feed's picture on this screen. A session
   *  that then connects and shows no frame says the SOURCE is silent (a
   *  reconnect after a frozen picture lands on a relay path still open with
   *  nothing on it), not that WebRTC cannot reach this screen, so it is
   *  retried rather than sent to HLS. */
  webrtcHasPlayed = false,
): PlaybackAttempt {
  const controller = new AbortController();
  let ended = false;
  let gotFirstFrame = false;
  let hasConnected = false; // distinguishes "never got going" from "connected, but stalled before a frame" below
  let session: ActiveSession | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  let frameTimer: ReturnType<typeof setTimeout> | undefined;
  let dropTimer: ReturnType<typeof setTimeout> | undefined;
  let latencyInterval: ReturnType<typeof setInterval> | undefined;
  let pollInterval: ReturnType<typeof setInterval> | undefined;
  let stallInterval: ReturnType<typeof setInterval> | undefined;
  let frameCbHandle: number | undefined;

  const clearTimers = () => {
    clearTimeout(connectTimer);
    clearTimeout(frameTimer);
    clearTimeout(dropTimer);
    clearInterval(latencyInterval);
    clearInterval(pollInterval);
    clearInterval(stallInterval);
    const v = video as HTMLVideoElement & { cancelVideoFrameCallback?: (h: number) => void };
    if (frameCbHandle !== undefined && v.cancelVideoFrameCallback) v.cancelVideoFrameCallback(frameCbHandle);
  };

  /** The one way out. `after` fires the caller's callback — but only the
   *  FIRST time anything calls `end`; every later call (a second timer
   *  racing the first, or the caller's own `stop()` after a terminal
   *  outcome already landed) is a silent no-op. */
  const end = (after?: () => void) => {
    if (ended) return;
    ended = true;
    clearTimers();
    controller.abort(); // detaches every listener registered with { signal }
    const s = session;
    session = null;
    stopActiveSession(s);
    // A non-null srcObject takes precedence over `src` on a <video>
    // element, so leaving a WebRTC attempt's MediaStream attached after it
    // ends would play that dead stream's last frame forever instead of the
    // HLS fallback about to attach via `src`.
    if (choice.method === "webrtc") video.srcObject = null;
    after?.();
  };

  /** A "WebRTC can't carry it here" verdict. A relay feed falls back to HLS
   *  on it; any other feed has nothing to fall back to, so for it the same
   *  evidence is a failure like any other and is retried with backoff —
   *  marking an external feed unusable left it on "can't play" until reload,
   *  even once its endpoint was healthy again. */
  const webrtcUnusable = (reason: string) =>
    end(() => (choice.method === "webrtc" && choice.relayManaged ? cb.onWebrtcUnusable(reason) : cb.onDropped(reason)));

  /**
   * Arms the first-frame watch. Called the moment a source is attached — the
   * WHEP answer applied, the HLS source loaded — and never from a connection
   * state event: a picture that is decoding lifts the cover whatever state
   * events were or were not observed. Idempotent.
   *
   * Two signals, whichever comes first. requestVideoFrameCallback is the
   * prompt one, but it runs only in a rendering step, and a page in a
   * covered, minimized or napping window gets few of those or none while the
   * element goes on decoding and the deadlines below go on running — on its
   * own it read a decoding picture as "no frame ever arrived". The decoded-
   * frame count (the playback position where there is none) does not wait
   * for rendering; it counts only once it moves, since an element keeps an
   * earlier source's count.
   */
  let watching = false;
  const watchForFirstFrame = () => {
    if (watching) return;
    watching = true;
    const v = video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };
    const markFrame = () => {
      if (ended || gotFirstFrame) return;
      gotFirstFrame = true;
      clearTimeout(connectTimer);
      clearTimeout(frameTimer);
      clearInterval(pollInterval);
      watchForStall();
      if (choice.method === "hls" && session?.kind === "hls") {
        cb.onPhase("delayed");
        const hlsSession = session.s;
        const tick = () => {
          const did = hlsSession.catchUp();
          if (did !== null) cb.onCatchUp(did);
          const l = hlsSession.latencySeconds();
          cb.onLatency(l === null ? null : Math.max(1, Math.round(l)));
        };
        tick();
        latencyInterval = setInterval(tick, 1000);
      } else {
        cb.onPhase("live");
      }
    };
    if (typeof v.requestVideoFrameCallback === "function") frameCbHandle = v.requestVideoFrameCallback(markFrame);
    const progress = playbackProgress(video);
    let seen = progress.read();
    pollInterval = setInterval(() => {
      const now = progress.read();
      // A position moved with no frame to show (hls.js seeking to the live edge before any data) is not a frame.
      if (now > seen && (!progress.byPosition || video.readyState >= HAVE_CURRENT_DATA)) markFrame();
      seen = now;
    }, FRAME_POLL_MS);
  };

  /**
   * Once a picture is up, a decoded-frame count (or playback position, see
   * playbackProgress) that stops moving for
   * FRAME_STALL_MS (HLS_FRAME_STALL_MS) ends the attempt as dropped, so it is
   * torn down, retried with backoff, and the widget shows its offline cover
   * instead of the last frame. Armed only once the count has been SEEN to
   * move during this picture: a browser whose count never moves for this
   * source (requestVideoFrameCallback lifted the cover instead) would
   * otherwise read every picture as frozen and reconnect it every few
   * seconds. Elapsed time is counted in polls, not read from a clock.
   */
  const watchForStall = () => {
    const progress = playbackProgress(video);
    const limitMs = choice.method === "hls" ? HLS_FRAME_STALL_MS : FRAME_STALL_MS;
    let last = progress.read();
    let moving = false;
    let stillMs = 0;
    stallInterval = setInterval(() => {
      const now = progress.read();
      if (now !== last) {
        last = now;
        moving = true;
        stillMs = 0;
        return;
      }
      stillMs += STALL_POLL_MS;
      if (moving && stillMs >= limitMs) onDroppedAfterFrame(`the picture froze: no new frame for ${Math.round(stillMs / 1000)} s`);
    }, STALL_POLL_MS);
  };

  /** Why the browser refused play(), so the first-frame deadline can name it. */
  let playRefused: string | null = null;
  /** Re-asks after an AbortError, at most this many times per attempt: each
   *  one answers a reload, and an element aborting every ask must not spin. */
  let playRetriesLeft = 3;
  /**
   * Starts playback as soon as a source is attached instead of leaving it to
   * the element's `autoplay`: Safari's autoplay waits for HAVE_ENOUGH_DATA,
   * which on the relay's low-latency HLS holds the first frame about 2.5 s past
   * `canplay`. jsdom plays nothing, so that timing is measured in a browser —
   * see "Measuring playback" in docs/integrations/video-feeds.md.
   *
   * A refused play() is not an outcome by itself; the first-frame deadline
   * decides that and names the refusal. An AbortError is not a refusal: the
   * source was reloaded under a pending play() (hls.js recovering a media
   * error does this), which leaves the element paused, so play() is asked
   * again rather than leaving the new source to Safari's autoplay. Called
   * through a promise so that a throwing or promise-less play() can never end
   * the attempt.
   */
  const startPlaying = () => {
    Promise.resolve()
      .then(() => video.play())
      .catch((err: unknown) => {
        if (ended) return;
        const name = err instanceof Error ? err.name : "";
        if (name === "AbortError") {
          if (playRetriesLeft-- > 0) startPlaying();
          return;
        }
        playRefused = name && name !== "Error" ? `${name}: ${errorMessage(err)}` : errorMessage(err);
      });
  };
  const noFrame = (why: string) => (playRefused === null ? why : `${why}; the browser refused to play (${playRefused})`);

  /** A connected WebRTC session with no frame: a verdict on WebRTC here,
   *  unless WebRTC has already played this feed here (see webrtcHasPlayed). */
  const connectedNoFrame = (why: string) => (webrtcHasPlayed ? end(() => cb.onDropped(why, true)) : webrtcUnusable(why));

  /** The failure half: no frame within `timeoutMs` ends the attempt. */
  const firstFrameDeadline = (timeoutMs: number) => {
    clearTimeout(frameTimer);
    frameTimer = setTimeout(() => {
      if (gotFirstFrame) return;
      if (choice.method === "webrtc") connectedNoFrame(noFrame("connected, but no frame ever arrived"));
      else end(() => cb.onDropped(noFrame("no frame arrived over HLS")));
    }, timeoutMs);
  };

  const onDroppedAfterFrame = (reason: string) => end(() => cb.onDropped(reason));

  if (choice.method === "webrtc") {
    if (!adopt) cb.onPhase("connecting");
    // Covers the WHOLE handshake (offer, POST, answer) — a POST that never
    // gets a reply must not hang "Connecting..." forever. Firing here is a
    // NETWORK failure, not a verdict on whether this browser can carry
    // WebRTC, so it retries rather than falling back permanently.
    connectTimer = setTimeout(() => {
      end(() => cb.onDropped("no response to the connection offer"));
    }, choice.listen ? LISTEN_CONNECT_TIMEOUT_MS : CONNECT_TIMEOUT_MS);
    const answered = adopt
      ? Promise.resolve(adopt.session).then((whep) => {
          if (!ended) video.srcObject = adopt.stream;
          return whep;
        })
      : startWhep(choice.url, video, { signal: controller.signal, audio: choice.listen });
    answered
      .then((whep) => {
        if (ended) {
          void whep.stop();
          return;
        }
        session = { kind: "webrtc", s: whep };
        cb.onSession?.({ method: "webrtc", pc: whep.pc });
        clearTimeout(connectTimer);
        watchForFirstFrame();
        startPlaying();
        // A second, independent window: the handshake succeeded, so THIS
        // timer firing with no frame means WebRTC never delivered a picture on
        // this screen — that IS a verdict about WebRTC here. It fails the
        // attempt whatever connectionState reads: a state that says
        // "connected" with no frame is no less stuck than one that never did.
        connectTimer = setTimeout(() => {
          if (gotFirstFrame) return;
          // A refused play() is named only by the first-frame deadline, the
          // path a session takes once its "connected" event arrives.
          if (whep.pc.connectionState === "connected") connectedNoFrame("connected, but no frame ever arrived");
          else webrtcUnusable("never connected after a successful handshake");
        }, CONNECT_TIMEOUT_MS);
        whep.pc.addEventListener(
          "connectionstatechange",
          () => {
            if (ended) return;
            const s = whep.pc.connectionState;
            if (s === "connected") {
              hasConnected = true;
              clearTimeout(dropTimer);
              if (!gotFirstFrame) {
                clearTimeout(connectTimer);
                firstFrameDeadline(FIRST_FRAME_TIMEOUT_MS);
              }
            } else if (s === "failed" || s === "disconnected") {
              if (gotFirstFrame) {
                // Never stack two: disconnected -> failed (or the reverse)
                // must replace the pending drop timer, not orphan it — an
                // orphaned one still fires later even after a RECOVERY back
                // to "connected" clears whichever timer the variable
                // currently holds, calling onDropped on a session that is
                // actually fine.
                clearTimeout(dropTimer);
                dropTimer = setTimeout(() => onDroppedAfterFrame(`connection ${s}`), DROP_GRACE_MS);
              } else if (hasConnected) {
                // Reached "connected" at least once, but a frame never
                // arrived before it dropped again (the same shape as the
                // B-frames case firstFrameDeadline's own timeout reports) —
                // worded differently from the branch below, which never
                // connected at all.
                webrtcUnusable(`connection ${s} before a frame ever arrived`);
              } else {
                webrtcUnusable(`connection ${s} before it ever connected`);
              }
            }
          },
          { signal: controller.signal },
        );
        if (whep.pc.connectionState === "connected") {
          hasConnected = true;
          clearTimeout(connectTimer);
          firstFrameDeadline(FIRST_FRAME_TIMEOUT_MS);
        }
        video.addEventListener(
          "error",
          () => {
            if (ended) return;
            if (gotFirstFrame) onDroppedAfterFrame("the <video> element reported an error");
            else webrtcUnusable("the <video> element reported an error before a frame arrived");
          },
          { signal: controller.signal },
        );
      })
      .catch((err: unknown) => {
        if (ended) return;
        // A relay feed's WHEP answer refusing the offer outright
        // (400/406/415/422) is a verdict about the STREAM — this encoder
        // cannot be carried over WebRTC at all — so it falls back to HLS
        // like any other webrtc-unusable verdict. An external feed's
        // endpoint reports its own health however it likes ("Stage Utility
        // cannot report its health", main/types/video.ts) and gets no HLS to
        // fall back to regardless, so every failure there retries instead.
        if (err instanceof WhepError && RELAY_WEBRTC_REFUSAL_STATUSES.has(err.status)) {
          const refused = `the relay refused this feed over WebRTC (${err.message})`;
          if (choice.relayManaged) return webrtcUnusable(refused);
          // A refusal of the listening path is final: it has no HLS twin and a retry only hides a working picture. Every other listening failure is a drop, counted toward the give-up.
          if (choice.listen && cb.onListenFailed) return end(() => cb.onListenFailed?.(refused));
        }
        end(() => cb.onDropped(errorMessage(err)));
      });
  } else {
    cb.onPhase("connecting");
    video.srcObject = null; // a non-null srcObject takes precedence over `src` in the element
    startHls(choice.url, video, {
      onFatal: (why) => {
        if (!ended) onDroppedAfterFrame(`hls.js: ${why}`);
      },
      signal: controller.signal,
    })
      .then((hls) => {
        if (ended) {
          hls.stop();
          return;
        }
        session = { kind: "hls", s: hls };
        cb.onSession?.({ method: "hls" });
        watchForFirstFrame();
        startPlaying();
        firstFrameDeadline(HLS_FIRST_FRAME_TIMEOUT_MS);
        video.addEventListener(
          "error",
          () => {
            if (ended) return;
            onDroppedAfterFrame("the <video> element reported an error");
          },
          { signal: controller.signal },
        );
      })
      .catch((err: unknown) => {
        if (ended) return;
        end(() => cb.onDropped(errorMessage(err)));
      });
  }

  return { stop: () => end() };
}

/**
 * A second WebRTC session, opened beside a playing HLS picture, to learn
 * whether WebRTC carries this relay feed on this screen again — played into
 * an element that is never mounted, so the picture on screen is not touched.
 * Frames are read off the peer connection's own stats (frames received), which
 * count whether or not anything renders them. `onUsable` hands over the live
 * session and its stream for the caller to adopt; `onUnusable` says why not,
 * with the session already closed. Exactly one of the two, once.
 */
export function probeWebrtc(
  url: string,
  cb: { onUsable: (adopted: AdoptedWebrtc) => void; onUnusable: (reason: string) => void },
): { stop: () => void } {
  const controller = new AbortController();
  const sink = document.createElement("video");
  let done = false;
  let session: WhepSession | null = null;
  let poll: ReturnType<typeof setInterval> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const settle = (): boolean => {
    if (done) return false;
    done = true;
    clearTimeout(deadline);
    clearInterval(poll);
    controller.abort();
    return true;
  };
  /** Closes the probe's own session; a handed-over one is the caller's. */
  const release = () => {
    const s = session;
    session = null;
    sink.srcObject = null;
    if (s) void s.stop();
  };
  const fail = (reason: string) => {
    if (!settle()) return;
    release();
    cb.onUnusable(reason);
  };
  deadline = setTimeout(() => fail("no frame arrived"), PROBE_TIMEOUT_MS);
  startWhep(url, sink, { signal: controller.signal })
    .then((whep) => {
      if (done) {
        void whep.stop();
        return;
      }
      session = whep;
      whep.pc.addEventListener(
        "connectionstatechange",
        () => {
          const state = whep.pc.connectionState;
          if (state === "failed" || state === "closed") fail(`connection ${state}`);
        },
        { signal: controller.signal },
      );
      poll = setInterval(() => {
        whep.pc
          .getStats()
          .then((report) => {
            let frames = 0;
            report.forEach((r: { type?: string; kind?: string; framesReceived?: number; framesDecoded?: number }) => {
              if (r.type === "inbound-rtp" && r.kind === "video") frames = Math.max(frames, r.framesReceived ?? 0, r.framesDecoded ?? 0);
            });
            const stream = sink.srcObject;
            if (frames === 0 || !(stream && typeof stream === "object") || !settle()) return;
            sink.srcObject = null;
            cb.onUsable({ url, session: whep, stream: stream as MediaStream });
          })
          // A peer connection whose stats cannot be read can never show it has
          // frames, so waiting out PROBE_TIMEOUT_MS would only hold its relay
          // session open; a read landing after the probe settled is a no-op.
          .catch((err: unknown) => fail(errorMessage(err)));
      }, PROBE_POLL_MS);
    })
    .catch((err: unknown) => fail(errorMessage(err)));
  return {
    stop: () => {
      if (settle()) release();
    },
  };
}

// ---------------------------------------------------------------- the hook
//
// `computeVerdict` decides what to show WITHOUT ever touching a timer, a
// listener or the network — feed missing/deleted, a relay's confirmed
// waiting/offline status, an embed URL, or "no player here" are all pure
// functions of the feed and this screen's capabilities, so they are computed
// during render (via useMemo below), never through an effect whose entire
// body is a bare setState call. Only the "attempt" verdict needs a REAL side
// effect — an actual WebRTC/HLS session with real timers — which is the one
// case the effect below still owns.

export type Verdict =
  | { kind: "deleted" }
  | { kind: "no-feed" } // active but the feed list, or this feed's relay status, hasn't loaded yet
  | { kind: "waiting" }
  | { kind: "known-offline" }
  | { kind: "embed"; url: string }
  /** `reason` is `choosePlayback`'s own — carried here so a caller can tell
   *  "no player exists in this browser" from "this screen's own switch
   *  refused it" without recomputing the choice a second time. */
  | { kind: "cant-play"; reason: Extract<PlaybackChoice, { method: "none" }>["reason"]; listen: ListenOutcome }
  | { kind: "attempt"; choice: PlaybackAttemptChoice; listen: ListenOutcome };

function computeVerdict(
  feedDeleted: boolean,
  feed: VideoFeedView | null,
  allowHls: boolean,
  webrtcFailed: boolean,
  relayRunning: boolean,
  listenPath: string | null,
): Verdict {
  if (feedDeleted) return { kind: "deleted" };
  if (!feed) return { kind: "no-feed" };

  // Only a relay feed is one Stage Utility actually monitors — an external or
  // embed source's health is never reported, so those always attempt to play
  // (see VideoSource's `external` comment in main/types/video.ts).
  const isRelay = feed.play.via === "relay";
  if (isRelay) {
    const s = feed.status.state;
    // A push feed's "waiting": nothing has sent to it yet, so there is
    // nothing to connect to.
    if (s === "waiting") return { kind: "waiting" };
    // "standby" is a pull feed nothing is watching, or any relay feed while
    // the relay is not running. A pull feed's source is dialled on demand —
    // only once a reader connects — so connecting is what starts it; waiting
    // for it to go live first would wait for ever. With the relay not
    // running nothing answers, so that still waits.
    if (s === "standby" && !(feed.kind === "pull" && relayRunning)) return { kind: "waiting" };
    if (s === "offline") return { kind: "known-offline" }; // confirmed: it WAS live and is down now
    if (s === null) return { kind: "no-feed" }; // no status pushed yet — stay neutral, not a verdict either way
  }

  const choice = choosePlayback({ play: feed.play, status: feed.status, caps: browserCaps(), allowHls, webrtcFailed });
  if (choice.method === "embed") return { kind: "embed", url: choice.url };
  if (choice.method === "none") return { kind: "cant-play", reason: choice.reason, listen: listenPath === null ? "off" : "cant-play" };
  if (choice.method === "webrtc" && isRelay && listenPath !== null) {
    // The picture comes from the listening session too, so sound and picture stay together. Only WebRTC carries it.
    return { kind: "attempt", choice: { method: "webrtc", url: relayPlayback(listenPath).whep, relayManaged: false, listen: true }, listen: "on" };
  }
  const listen: ListenOutcome = listenPath === null ? "off" : "hls";
  if (choice.method === "webrtc") return { kind: "attempt", choice: { method: "webrtc", url: choice.url, relayManaged: isRelay }, listen };
  return { kind: "attempt", choice, listen };
}

/** What the widget shows for a verdict: the attempt's own phase only while an
 *  attempt is what the verdict calls for. */
function phaseOf(verdict: Verdict, attemptPhase: SessionPhase): SessionPhase {
  switch (verdict.kind) {
    case "deleted":
    case "known-offline":
      return "offline";
    case "waiting":
      return "waiting";
    case "cant-play":
      return "cant-play";
    case "embed":
      return "live";
    case "no-feed":
      return "connecting";
    case "attempt":
      return attemptPhase;
  }
}

export interface VideoSessionInput {
  /** True only while this widget is on screen, visible, and not preview-paused. */
  active: boolean;
  feed: VideoFeedView | null;
  /** A configured feedId that named nothing in a LOADED feed list. */
  feedDeleted: boolean;
  /**
   * The mounted `<video>` element, or null while none is (an embed feed
   * renders an iframe instead). A STATE VALUE, not a ref: the widget always
   * renders exactly one `<video>`, but a feed's source kind can change from
   * embed to external mid-life without this hook's other inputs changing at
   * all, and a ref's mutation is invisible to an effect's dependency array —
   * reading `videoRef.current` inside the effect left that switch stuck on
   * "no video mounted yet" for ever, with no timer running to ever notice.
   */
  video: HTMLVideoElement | null;
  /** The screen's "Use HLS on this screen" switch; true where it is not set. */
  allowHls: boolean;
  /** Whether the relay is running (video:state's `relay`). A standby pull
   *  feed is connected to only while it is: the playback proxy answers 503
   *  otherwise. */
  relayRunning: boolean;
  /** A line for the widget to put on the `[video]` log: every WebRTC
   *  fallback, and a failing streak's first failure, its reminders (at most
   *  every STREAK_REMIND_MS) and its recovery. Never once per retry. */
  onLog?: (reason: string) => void;
  /** What the falling-behind lines call this page: `screen "Lobby"`, or `page /home`. */
  page?: string;
  /** The relay path to listen on (the feed's own id, or its `-listen` sibling),
   *  or null for the picture alone. */
  listenPath?: string | null;
  /** Set, the first drop ends the session: it is reported here, with the reason,
   *  and neither retried nor logged. The caller has another picture to show. */
  onGaveUp?: (reason: string) => void;
  /** A listening session gave up (see LISTEN_MAX_FAILURES): the caller releases the sound and says why. */
  onListenFailed?: (reason: string) => void;
}

/** What became of a request to listen: the sound plays with the picture, or the picture plays alone (not asked for, or nothing to attempt yet), or it was asked for and this feed plays over HLS ("hls") or not at all here ("cant-play"), neither of which carries sound. */
export type ListenOutcome = "on" | "off" | "hls" | "cant-play";

export interface VideoSessionResult {
  phase: SessionPhase;
  embedUrl: string | null;
  /** Seconds behind live, while `phase === "delayed"`; null otherwise or
   *  until hls.js/native HLS has reported one. */
  latency: number | null;
  /** The attempt actually on screen's current playback report, or null while
   *  no attempt has a session yet (or none ever will — an embed feed's
   *  verdict never reaches the attempt effect at all). A STABLE function
   *  reference for the whole life of this hook instance, safe as a
   *  `registerPlayback` callback with no dependency-array churn of its own —
   *  it always reads whichever sampler the LATEST attempt installed. */
  sample: () => Promise<VideoPlaybackReport | null>;
  listen: ListenOutcome;
}

export function useVideoSession(input: VideoSessionInput): VideoSessionResult {
  const { active, feed, feedDeleted, video, allowHls, relayRunning } = input;
  const listenPath = input.listenPath ?? null;
  const feedRef = useLatestRef(feed);
  const onLogRef = useLatestRef(input.onLog);
  const onListenFailedRef = useLatestRef(input.onListenFailed);
  const onGaveUpRef = useLatestRef(input.onGaveUp);

  // Set when WebRTC proved unusable on this screen for this relay feed, so
  // it plays over HLS. Cleared only by a probe that saw WebRTC frames (the
  // probe effect below), which hands its session over in `adoptedRef`.
  const [webrtcFailed, setWebrtcFailed] = useState(false);
  const adoptedRef = useRef<AdoptedWebrtc | null>(null);
  // Whether the fallback has been logged and WebRTC has not held since: the
  // line is written once per outage, never once per probe.
  const webrtcOutageRef = useRef(false);
  // The WebRTC address that has shown a picture on this screen, so a later
  // session to it that connects with no frame is retried, not sent to HLS —
  // SILENT_SOURCE_RETRIES times in a row, counted here, after which the
  // address is forgotten and the next one is a verdict on WebRTC again.
  // Picture sessions only: a listening session keeps its own count instead.
  const webrtcPlayedUrlRef = useRef<string | null>(null);
  const silentDropsRef = useRef(0);
  // The phase belongs to one attempt (`epoch`), so a new attempt reads "connecting"
  // from the render that chooses it and not "live" from the one before.
  const [phased, setPhased] = useState<{ epoch: number; phase: "connecting" | "live" | "delayed" | "offline" }>({ epoch: 0, phase: "connecting" });
  // The address of a probe's proven session waiting to be taken: the attempt it
  // starts keeps the phase it was showing, for its frames are already flowing.
  const [adoptedUrl, setAdoptedUrl] = useState<string | null>(null);
  const [latency, setLatency] = useState<number | null>(null);
  // Purely a "try again" SIGNAL for the effect below — bumped only when a
  // backoff timer decides a retry is actually due, so the effect re-runs
  // exactly when a new attempt should start.
  const [retryToken, setRetryToken] = useState(0);
  // The backoff EXPONENT, across every drop in a row — a REF, not state: it
  // must persist between retries (2s, then 4s, then 8s...), but resetting it
  // to 0 on success must never itself retrigger the effect and tear down the
  // session that just succeeded, which is exactly what putting it in state
  // alongside `retryToken` would do. Reset only once playback has held for
  // RESET_AFTER_PLAYING_MS, never on a first frame.
  const attemptCountRef = useRef(0);
  const listenFailsRef = useRef(0);
  const listeningRef = useRef<boolean | null>(null);
  // The on-screen attempt's own stats sampler — set once its session exists,
  // cleared and stopped when that attempt ends. Never set for `probeWebrtc`'s
  // session (see AttemptCallbacks.onSession), so a probe can never be
  // sampled without this file having to know what "probe" means.
  const samplerRef = useRef<PlaybackSampler | null>(null);
  const sample = useCallback((): Promise<VideoPlaybackReport | null> => samplerRef.current?.sample() ?? Promise.resolve(null), []);
  // The failing streak, for the log: its first failure, a reminder at most
  // every STREAK_REMIND_MS, and its recovery — never a line per retry, which
  // from one widget had /api/log/client answering 429 within seconds. The
  // server's own once-per-outage rule (main/services/repeat-log.ts), with no
  // settle window of its own: `ok` is only called once playback has held for
  // RECOVERED_AFTER_PLAYING_MS, which is this hook's settle window.
  const streakRef = useRef<OutageLog | null>(null);
  const streak = () => (streakRef.current ??= new OutageLog(0, STREAK_REMIND_MS));

  // A run of HLS jumps back to live: said at its first, summed up at most every 15
  // minutes (OutageLog's own floor), and once more when it ends after more than one.
  const pageRef = useLatestRef(input.page ?? "this page");
  const behindLogRef = useRef<OutageLog | null>(null);
  const behindRunRef = useRef({ jumps: 0, skipped: 0, since: 0, until: 0 });
  const onCatchUp = useCallback((feedId: string, name: string, did: number | "held") => {
    const now = Date.now();
    const log = (behindLogRef.current ??= new OutageLog(0));
    if (did !== "held" && !log.failing(feedId)) behindRunRef.current = { jumps: 0, skipped: 0, since: now, until: now };
    const run = behindRunRef.current;
    if (did !== "held") {
      run.jumps += 1;
      run.skipped += did;
      run.until = now;
    }
    const speak = did === "held" ? log.ok(feedId, now).log && run.jumps > 1 : log.fail(feedId, "behind", now).log;
    if (!speak) return;
    const where = `on ${pageRef.current} (${document.visibilityState === "visible" ? "page in view" : "page not in view"})`;
    const sum = `${run.jumps} jumps, ${Math.round(run.skipped)} s skipped in ${formatAge((run.until - run.since) / 1000, { seconds: true })}`;
    if (did === "held") onLogRef.current?.(`"${name}" has stopped falling behind over HLS ${where} after ${sum}`);
    else if (run.jumps === 1) onLogRef.current?.(`"${name}" fell behind over HLS ${where}; jumped ${did.toFixed(1)} s back to live`);
    else onLogRef.current?.(`"${name}" keeps falling behind over HLS ${where}: ${sum}`);
  }, [onLogRef, pageRef]);

  // Primitives, not `feed` itself: useVideoState hands back a NEW object on
  // every push, including one that changes nothing about THIS feed. An
  // object-identity dependency would tear a live session down and rebuild it
  // on every unrelated feed's update — the flapping this file exists to
  // avoid.
  const playKey = feed ? JSON.stringify(feed.play) : null;
  const statusState = feed?.status.state ?? null;
  const delayedBecause = feed?.status.delayedBecause ?? null;
  const feedKind = feed?.kind ?? null;

  // `feed` itself is read inside for its `play`/`status`; the primitives
  // listed are the ones that decide whether the verdict can differ.
  const verdict = useMemo(
    () => computeVerdict(feedDeleted, feed, allowHls, webrtcFailed, relayRunning, listenPath),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [feedDeleted, playKey, statusState, delayedBecause, feedKind, allowHls, webrtcFailed, relayRunning, listenPath],
  );
  // The attempt effect is keyed on WHAT it plays — method, URL, and whether
  // the relay manages it — never on the status that led there: a pull feed's
  // own request is what takes it from standby to live, and restarting the
  // session that did it would drop the picture it just brought up. A status
  // that stops playing (offline, waiting) leaves "attempt" altogether, and
  // one that changes the method (B-frames: WebRTC to HLS) changes this key.
  const attemptKey = verdict.kind === "attempt" ? JSON.stringify(verdict.choice) : null;
  const attemptChoice = useMemo<PlaybackAttemptChoice | null>(
    () => (attemptKey === null ? null : (JSON.parse(attemptKey) as PlaybackAttemptChoice)),
    [attemptKey],
  );

  // The WebRTC address to probe while this relay feed is on HLS only because
  // WebRTC failed here — never while the relay itself says WebRTC cannot
  // carry it (B-frames), which a probe cannot change.
  const probeUrl = useMemo(() => {
    if (!webrtcFailed || !feed || feed.play.via !== "relay") return null;
    const without = choosePlayback({ play: feed.play, status: feed.status, caps: browserCaps(), allowHls, webrtcFailed: false });
    return without.method === "webrtc" ? without.url : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [webrtcFailed, playKey, delayedBecause, allowHls]);

  useEffect(() => {
    if (!active || !probeUrl) return undefined;
    const name = feedRef.current?.name ?? "this feed";
    let probe: { stop: () => void } | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      timer = setTimeout(() => {
        probe = probeWebrtc(probeUrl, {
          onUsable: (adopted) => {
            probe = null;
            adoptedRef.current = adopted;
            setAdoptedUrl(adopted.url);
            setWebrtcFailed(false);
          },
          onUnusable: (reason) => {
            probe = null;
            // The browser console only: the fallback itself is already on
            // the log, and a probe failing again says nothing new.
            console.debug(`[video] "${name}" still cannot use WebRTC on this screen (${reason}); staying on HLS`);
            schedule();
          },
        });
      }, withJitter(WEBRTC_RETRY_AFTER_MS));
    };
    schedule();
    return () => {
      clearTimeout(timer);
      probe?.stop();
    };
  }, [active, probeUrl, feedRef]);

  // A probe's session handed over but never taken is closed on unmount; one
  // left behind while mounted is closed by the effect after the attempt effect.
  useEffect(
    () => () => {
      void adoptedRef.current?.session.stop();
      adoptedRef.current = null;
    },
    [],
  );

  // This screen's own switch refusing a feed that needs HLS is a pure
  // computed verdict, never a timed attempt — nothing here retries, so there
  // is no attempt effect to log it from the way a dropped WebRTC or HLS
  // session is. Logged through the SAME per-feed OutageLog as that streak,
  // under its own key, so a flap between "needs HLS" and "does not" (an
  // encoder's B-frames setting changing mid-service) reads as one outage with
  // one line rather than one per render — and only while on screen, since an
  // operator is not watching a widget that is not.
  useEffect(() => {
    if (!active) return;
    const needsHls = verdict.kind === "cant-play" && verdict.reason === "hls-off-here";
    const name = feedRef.current?.name ?? "this feed";
    const key = `${feedRef.current?.id ?? ""}:hls-off`;
    if (needsHls) {
      const d = streak().fail(key, "hls-off-here", Date.now());
      // No quotes around the name here — unlike this file's other quoted
      // transition lines, this one matches the widget's OWN failure-style
      // lines (playback-stats.ts's "<name>: could not read playback stats"),
      // since it is reporting the exact same "can't play" state the on-
      // screen cover shows, which is never quoted either.
      if (d.log) onLogRef.current?.(`${name} can't play on this screen: it needs HLS, and HLS is off here${d.note}`);
    } else {
      const d = streak().ok(key, Date.now());
      if (d.log) onLogRef.current?.(`${name} can play on this screen again${d.note}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, verdict.kind === "cant-play" ? verdict.reason : verdict.kind, feedRef, onLogRef]);

  const embedUrl = active && verdict.kind === "embed" ? verdict.url : null;

  // A new epoch for every attempt the verdict calls for: a new choice, or the same
  // one again after the verdict left "attempt" (a feed waiting, then back) or the
  // session was not active, so a stopped one never reads as still showing a picture.
  const [track, setTrack] = useState<{ key: string | null; epoch: number }>({ key: null, epoch: 0 });
  const runningKey = active ? attemptKey : null;
  const epoch = track.key === runningKey ? track.epoch : track.epoch + 1;
  if (epoch !== track.epoch) setTrack({ key: runningKey, epoch });
  const adopting = adoptedUrl !== null && attemptChoice?.method === "webrtc" && !attemptChoice.listen && attemptChoice.url === adoptedUrl;
  const attemptPhase = phased.epoch === epoch || adopting ? phased.phase : "connecting";
  const phase = phaseOf(verdict, attemptPhase);

  // A run of jumps ends with the HLS picture it is about, not with a retry of it.
  useEffect(() => () => behindLogRef.current?.forget(), [epoch]);

  useEffect(() => {
    if (!active || !video || !attemptChoice) return undefined;
    const choice = attemptChoice;
    const current = feedRef.current;

    // A probe's proven session, taken by the WebRTC attempt it was probed
    // for and closed by anything else.
    const adopted = adoptedRef.current;
    adoptedRef.current = null;
    // Never into a listening attempt: for a direct feed its address is the probe's, but the probe's session carries no audio.
    const adopt = adopted && choice.method === "webrtc" && !choice.listen && adopted.url === choice.url ? adopted : undefined;
    if (adopted && !adopt) void adopted.session.stop();

    // A new attempt is genuinely starting (real timers, listeners), so its
    // visible state resets with it, except for an adopted session: a Connecting
    // cover would flash over the picture it is about to show.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLatency(null);
    setPhased((p) => ({ epoch, phase: adopt ? p.phase : "connecting" }));
    setAdoptedUrl(null);
    // Listening has its own count (its backoff and its three-strikes), so a tap never touches the picture's backoff; each start of listening counts afresh.
    const isListen = choice.method === "webrtc" && choice.listen === true;
    if (isListen && !listeningRef.current) listenFailsRef.current = 0;
    listeningRef.current = isListen;
    const count = isListen ? listenFailsRef : attemptCountRef;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let heldTimer: ReturnType<typeof setTimeout> | undefined;
    let settledTimer: ReturnType<typeof setTimeout> | undefined;
    const name = current?.name ?? "this feed";
    const key = current?.id ?? "";
    // A listening session's failures are its own streak and its own words: they are
    // about the sound, not about the feed, whose picture is fine.
    const streakKey = isListen ? `${key}:listen` : key;
    const failListen = (reason: string) => {
      onLogRef.current?.(`listening to "${name}" failed (${reason}); the picture plays without sound`);
      onListenFailedRef.current?.(reason);
    };

    const attemptHandle = startPlaybackAttempt(
      video,
      choice,
      {
        onPhase: (p) => {
          setPhased({ epoch, phase: p });
          if (p === "live" && !isListen && choice.method === "webrtc") {
            webrtcPlayedUrlRef.current = choice.url;
            silentDropsRef.current = 0;
          }
          if ((p === "live" || p === "delayed") && heldTimer === undefined) {
            settledTimer = setTimeout(() => {
              const d = streak().ok(streakKey, Date.now());
              if (d.log) onLogRef.current?.(isListen ? `listening to "${name}" works again${d.note}` : `"${name}" is playing again on this screen${d.note}`);
            }, RECOVERED_AFTER_PLAYING_MS);
            heldTimer = setTimeout(() => {
              count.current = 0;
              if (p === "live" && !isListen && choice.method === "webrtc" && webrtcOutageRef.current) {
                webrtcOutageRef.current = false;
                onLogRef.current?.(`"${name}" plays over WebRTC again on this screen`);
              }
            }, RESET_AFTER_PLAYING_MS);
          }
        },
        onLatency: setLatency,
        onCatchUp: (did) => onCatchUp(key, name, did),
        onSession: (activeSession) => {
          // A fresh sampler for THIS session, whatever the last one was —
          // every counter restarts at zero rather than carrying a prior
          // session's (or a prior method's) baseline across the swap.
          samplerRef.current?.stop();
          const onStatsLog = (reason: string) => onLogRef.current?.(reason);
          const source: SampleSource = activeSession.method === "webrtc" ? { via: "webrtc", pc: activeSession.pc } : { via: "hls" };
          samplerRef.current = createSampler(key, name, source, video, onStatsLog);
        },
        onListenFailed: failListen,
        onWebrtcUnusable: (reason) => {
          if (!webrtcOutageRef.current) onLogRef.current?.(`WebRTC unusable for "${name}" on this screen: ${reason}`);
          webrtcOutageRef.current = true;
          setWebrtcFailed(true);
        },
        onDropped: (reason, silentSource) => {
          clearTimeout(heldTimer);
          clearTimeout(settledTimer);
          if (silentSource && ++silentDropsRef.current >= SILENT_SOURCE_RETRIES) {
            webrtcPlayedUrlRef.current = null;
            silentDropsRef.current = 0;
          }
          setPhased({ epoch, phase: "offline" });
          if (onGaveUpRef.current) return onGaveUpRef.current(reason);
          const delay = withJitter(Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** count.current));
          count.current += 1;
          if (isListen && count.current >= LISTEN_MAX_FAILURES) return failListen(reason);
          const d = streak().fail(streakKey, "dropped", Date.now());
          if (d.log) {
            onLogRef.current?.(
              isListen ? `listening to "${name}" failed (${reason}); retrying${d.note}` : `"${name}" failed on this screen (${reason}); retrying with backoff${d.note}`,
            );
          }
          // The browser console only, never the server log: devtools shows
          // Verbose on request, and a retry is not news on /log.
          console.debug(`[video] "${name}" retrying in ${delay} ms (${reason})`);
          retryTimer = setTimeout(() => setRetryToken((t) => t + 1), delay);
        },
      },
      adopt,
      // Picture sessions only: a listening session that connects with no frame
      // is a drop toward its LISTEN_MAX_FAILURES either way.
      !isListen && choice.method === "webrtc" && webrtcPlayedUrlRef.current === choice.url,
    );

    return () => {
      clearTimeout(retryTimer);
      clearTimeout(heldTimer);
      clearTimeout(settledTimer);
      attemptHandle.stop();
      samplerRef.current?.stop();
      samplerRef.current = null;
    };
  }, [active, video, retryToken, attemptChoice, epoch, feedRef, onLogRef, onListenFailedRef, onGaveUpRef, onCatchUp]);

  // After the attempt effect, which takes any handed-over session when it runs:
  // one still here was not taken (the widget left the screen, lost its element,
  // or stopped calling for an attempt as it was handed over), so it is closed
  // rather than left receiving video from the relay. Back on screen, WebRTC
  // opens a session of its own.
  useEffect(() => {
    const orphan = adoptedRef.current;
    if (!orphan) return;
    adoptedRef.current = null;
    void orphan.session.stop();
    setAdoptedUrl(null);
  }, [active, video, attemptChoice, adoptedUrl]);

  const listen: ListenOutcome = verdict.kind === "attempt" || verdict.kind === "cant-play" ? verdict.listen : "off";

  return { phase, embedUrl, latency, sample, listen };
}
