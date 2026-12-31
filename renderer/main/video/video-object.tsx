// renderer/main/video/video-object.tsx — the Video widget: presentation only.
// Playback choice, WebRTC/HLS/embed session management, retry backoff and
// every timer live in use-video-session.ts; this file decides WHAT TO SHOW
// for a phase and wires the DOM (the <video> element, on-screen gating, the
// preview pause) around it.
//
// Muted, with no controls, unless `listen` is set: only the operator's own views
// (the Video feeds page, a Home card) offer a Listen button (listen-control.tsx),
// and never a wall, a kiosk or a stage display. Nothing there to scrub or pause.

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { BrandLogo } from "../../components/brand-logo";
import { ErrorBoundary } from "../../components/ui/error-boundary-view";
import { logToServer } from "../../lib/client-log";
import type { RelayStatus, VideoQuality } from "@main/types/video";
import { currentSlug, isPreviewSlug } from "../preview-url";
import { usePreviewHidden } from "../preview-messages";
import { pageLabel } from "../resolve-display";
import { ListenControl } from "./listen-control";
import { claimListen, listenPathOf, listenView, releaseListen, useListenOwner } from "./listen";
import { registerPlayback } from "./playback-reports";
import { useDrawnHeight } from "./use-drawn-height";
import { useFeedPicture } from "./use-feed-picture";
import { useOnScreen } from "./use-on-screen";
import { useResiFeed, type ResiCover } from "./use-resi-feed";
import { useVideoState } from "./use-video-state";

const HIDDEN_TEARDOWN_MS = 3000;

/** What the "N s behind" badge (top left) and the name tag (bottom left)
 *  share: the corner, and type that scales with the widget's own width. */
const CORNER_LABEL = {
  left: 8,
  fontSize: "clamp(9px, 1.3cqw, 13px)",
  lineHeight: "clamp(11px, 1.6cqw, 15px)",
  padding: "clamp(2px, 0.4cqw, 4px) clamp(4px, 0.7cqw, 8px)",
  borderRadius: 4,
} as const;

type VideoObjectConfig = Extract<LayoutObjectConfig, { type: "video" }>;

function isPreviewRoute(): boolean {
  return isPreviewSlug(currentSlug());
}

/**
 * `appLogo`/`appLogoMonochrome` are named fields, not `ctx={ctx}` — this file
 * lives outside layout-renderer.tsx, and gate-render-parity.test.ts resolves a
 * component handed the WHOLE ctx by looking for it as a top-level function
 * INSIDE that file. Naming exactly the two fields this widget reads (the
 * offline-logo state) keeps the reads visible in the switch arm's own source
 * text instead of failing that scan or silently escaping it.
 */
export function VideoObject({
  o,
  config,
  appLogo,
  appLogoMonochrome,
  allowHls,
  quality,
  outputs,
  listen = false,
}: {
  o: LayoutObject;
  config: VideoObjectConfig;
  appLogo: string | null;
  appLogoMonochrome: boolean;
  /** This screen's own "Use HLS on this screen" switch. */
  allowHls: boolean;
  /** This screen's own Video quality; "auto" off a screen. */
  quality: VideoQuality;
  /** Every screen, so a log line can name the one this page is; undefined on a page that is never one. */
  outputs: Output[] | undefined;
  /** Offer a Listen button. Only the operator's own views say yes. */
  listen?: boolean;
}) {
  return (
    // Keyed on the feed id: a different feed (or one disappearing) is a clean
    // remount — of the boundary itself, so a crash on one feed does not stay
    // wedged forever once the operator points the object at a working one —
    // and a verdict about the PREVIOUS feed's WebRTC support, or a pending
    // backoff timer, can never carry onto the next feed either.
    <ErrorBoundary tag="video" key={config.feedId ?? "none"} fallback={<CantPlayBody name="This feed" />}>
      <VideoObjectBody objectId={o.id} config={config} appLogo={appLogo} appLogoMonochrome={appLogoMonochrome} allowHls={allowHls} quality={quality} outputs={outputs} listen={listen} />
    </ErrorBoundary>
  );
}

function VideoObjectBody({
  objectId,
  config,
  appLogo,
  appLogoMonochrome,
  allowHls,
  quality,
  outputs,
  listen,
}: {
  objectId: string;
  config: VideoObjectConfig;
  appLogo: string | null;
  appLogoMonochrome: boolean;
  allowHls: boolean;
  quality: VideoQuality;
  outputs: Output[] | undefined;
  listen: boolean;
}) {
  const state = useVideoState();
  const feed = useMemo(
    () => (config.feedId && state ? (state.feeds.find((f) => f.id === config.feedId) ?? null) : null),
    [state, config.feedId],
  );
  // A feedId that names nothing in a LOADED feed list: the feed was deleted.
  // Before the list has loaded, feed is also null — indistinguishable from
  // deleted, so this stays false until `state` actually answers.
  const feedDeleted = !!config.feedId && !!state && !feed;

  const containerRef = useRef<HTMLDivElement>(null);
  const onScreen = useOnScreen(containerRef, HIDDEN_TEARDOWN_MS);

  // A STATE value, not a plain ref: see use-video-session.ts's VideoSessionInput
  // doc for why the session effect needs to see the element APPEAR, not just
  // read a ref that mutated silently underneath it.
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const [subVideoEl, setSubVideoEl] = useState<HTMLVideoElement | null>(null);
  const tileHeight = useDrawnHeight(containerRef);

  const [previewPaused, setPreviewPaused] = useState(isPreviewRoute);
  // A preview on the kept Screens page while the operator is elsewhere: off screen,
  // whether or not this engine's IntersectionObserver says so. See preview-messages.ts.
  const previewHidden = usePreviewHidden();
  const onLog = useCallback((reason: string) => logToServer("video", reason), []);
  const active = onScreen && !previewPaused && !previewHidden;

  const resi = useResiFeed(feed, active, onLog);

  // One control per page holds the sound, and only a relay feed has audio the server can describe.
  const listenId = useId();
  const listenOwner = useListenOwner();
  const offersListen = listen && feed?.play.via === "relay";
  const wanted = offersListen && listenOwner === listenId;
  const audio = feed?.audio;
  const feedListenPath = listenPathOf(audio);
  const listenPath = wanted ? feedListenPath : null;
  // Why the last attempt to listen gave up. It stands until the next tap, and goes the
  // moment it stops being about what is on screen: another control took the sound, or
  // this feed's listen path or audio state changed.
  const audioState = audio?.state ?? null;
  const [failure, setFailure] = useState<{ reason: string; path: string | null; audioState: string | null } | null>(null);
  const failureStands = failure !== null && listenOwner === null && failure.path === feedListenPath && failure.audioState === audioState;
  if (failure !== null && !failureStands) setFailure(null);
  const onListenFailed = useCallback(
    (reason: string) => {
      releaseListen(listenId);
      setFailure({ reason, path: feedListenPath, audioState });
    },
    [listenId, feedListenPath, audioState],
  );
  // Off screen, hidden, paused, or the feed lost its audio: the page stops listening.
  useEffect(() => {
    if (wanted && (!active || feedListenPath === null)) releaseListen(listenId);
  }, [wanted, active, feedListenPath, listenId]);
  useEffect(() => () => releaseListen(listenId), [listenId]);

  const { phase: playing, embedUrl, latency, sample, stream, fullPhase, listen: listenOutcome } = useFeedPicture({
    active,
    feed: resi.feed,
    feedDeleted,
    video: videoEl,
    subVideo: subVideoEl,
    quality,
    tileHeight,
    allowHls,
    relayRunning: state?.relay.state === "running",
    onLog,
    page: pageLabel(outputs),
    listenPath,
    onListenFailed,
  });
  const phase = resi.cover?.phase ?? playing;
  // A listening session that dropped is not a feed gone offline: the control says the audio is retrying, and the cover reads Connecting.
  const coverPhase = listenPath !== null && phase === "offline" && feed?.status.state !== "offline" ? "connecting" : phase;
  const view = offersListen && !previewPaused ? listenView({ audio, wanted, phase: listenPath === null ? phase : fullPhase, outcome: listenOutcome, failure: failureStands ? failure.reason : null }) : null;

  const name = feed?.name ?? "This feed";
  const isEmbed = embedUrl !== null;
  const showingPicture = phase === "live" || phase === "delayed";
  const showLabel = config.showLabel !== false;
  const showTag = showLabel && !previewPaused && (isEmbed || showingPicture);

  // Registered only while this instance is actually showing a relay or
  // external feed's picture — never an embed, whose playback Stage Utility
  // cannot measure at all, and not merely while attempting to connect: a
  // widget stuck retrying is not "playing" for the presence heartbeat's
  // purposes. Off screen the session stops and its phase reads "connecting".
  // Keyed on the widget instance — neither the feed nor the layout object id
  // — so two widgets playing the same feed report separately, and so do an
  // embed tile and its expanded copy, which draw one object id twice.
  const instanceKey = useId();
  useEffect(() => {
    if (isEmbed || !showingPicture) return undefined;
    return registerPlayback(instanceKey, sample);
  }, [instanceKey, isEmbed, showingPicture, sample]);

  if (!config.feedId) {
    return (
      <div className="flex items-center justify-center w-full h-full" style={{ color: "rgba(255,255,255,0.3)" }}>
        Choose a feed
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      data-video-object={objectId}
      className="relative isolate w-full h-full bg-black overflow-hidden"
      style={{ containerType: "inline-size" }}
    >
      {previewPaused ? (
        <PreviewPausedBody name={name} onPlay={() => setPreviewPaused(false)} />
      ) : (
        <>
          {/* The full stream's picture, and a 720p address's beside it. The one not
              in front goes BEHIND it, painted and covered: hidden, a browser may
              stop drawing it, and its first frame is what brings it forward. */}
          {!isEmbed &&
            (["full", ...(feed?.substream ? (["720p"] as const) : [])] as const).map((s) => (
              <video
                key={s}
                ref={s === "full" ? setVideoEl : setSubVideoEl}
                data-stream={s}
                muted
                playsInline
                autoPlay
                disablePictureInPicture
                className="absolute inset-0 w-full h-full"
                style={{ objectFit: config.fit ?? "contain", zIndex: s === stream ? undefined : -1 }}
              />
            ))}
          {isEmbed && (
            <iframe
              src={embedUrl}
              allow="autoplay; encrypted-media"
              referrerPolicy="strict-origin-when-cross-origin"
              style={{ border: 0, width: "100%", height: "100%", pointerEvents: "none" }}
            />
          )}
          {/* An OPAQUE cover, never `opacity: 0` on the <video> itself: an
              invisible-but-still-"visible" video may never fire
              requestVideoFrameCallback in every browser, which would time
              every attempt out before a frame had a chance to arrive. Omitted
              entirely for "nothing": the approved design's offline-nothing
              state is transparent over the box, not a covered one with empty
              content. */}
          {!isEmbed && !showingPicture && !(coverPhase === "offline" && config.whenOffline === "nothing") && (
            <div className="absolute inset-0" style={{ background: "var(--kiosk-bg)" }}>
              {phase === "waiting" && <StateText {...waitingText(state?.relay.state)} />}
              {coverPhase === "connecting" && <ConnectingBody name={name} />}
              {coverPhase === "offline" && (
                <OfflineBody
                  mode={config.whenOffline ?? "message"}
                  name={name}
                  deleted={feedDeleted}
                  why={resi.cover}
                  appLogo={appLogo}
                  appLogoMonochrome={appLogoMonochrome}
                />
              )}
              {phase === "cant-play" && (resi.cover ? <StateText big={resi.cover.big} small={resi.cover.small} /> : <CantPlayBody name={name} />)}
            </div>
          )}
          {!isEmbed && phase === "delayed" && latency !== null && (
            <span className="absolute" style={{ ...CORNER_LABEL, top: 8, background: "rgba(0,0,0,0.6)", color: "#ffca16", fontWeight: 600 }}>
              {latency} s behind
            </span>
          )}
        </>
      )}
      {view && (
        <ListenControl
          view={view}
          name={name}
          videoEl={videoEl}
          wanted={wanted}
          onToggle={() => {
            if (wanted) return releaseListen(listenId);
            setFailure(null);
            claimListen(listenId);
          }}
        />
      )}
      {showTag && (
        <span
          className="absolute"
          style={{ ...CORNER_LABEL, bottom: 8, background: "rgba(0,0,0,0.55)", color: "rgba(255,255,255,0.92)", fontWeight: 500 }}
        >
          {name}
        </span>
      )}
    </div>
  );
}

/**
 * The Waiting cover's two lines. A relay feed waits either because the
 * running relay has had nothing from a push feed's device yet, or because
 * the relay itself is not running — and then nothing can send to any feed,
 * so the cover says why instead: video switched off (the relay reads "off"
 * whenever a relay feed exists and the switch is off), or the relay still
 * coming up (starting, downloading, failing and retrying).
 */
function waitingText(relay: RelayStatus["state"] | undefined): { big: string; small: string } {
  if (relay === "running") return { big: "Waiting for the source", small: "Nothing is sending to this feed yet" };
  if (relay === "off") return { big: "Video is off", small: "Turn video on to play this feed" };
  return { big: "Waiting for the video relay", small: "It is starting up" };
}

function StateText({ big, small }: { big: string; small: string }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center text-center" style={{ gap: 6, padding: 12 }}>
      <span style={{ color: "rgba(255,255,255,0.92)", fontWeight: 600, fontSize: "clamp(12px, 2.2cqw, 18px)" }}>{big}</span>
      <span style={{ color: "rgba(255,255,255,0.45)", fontSize: "clamp(10px, 1.4cqw, 13px)" }}>{small}</span>
    </div>
  );
}

function ConnectingBody({ name }: { name: string }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center" style={{ gap: 6 }}>
      {/* The approved design's own pulse (1.2s, 0.25 to 1) — not the app's
          su-history-pulse-dot (1.6s, 1 to 0.4): the two read as noticeably
          different beats, and the design is the spec here. */}
      <span
        className="video-connecting-pulse inline-block rounded-full"
        style={{ width: 10, height: 10, background: "rgba(255,255,255,0.45)" }}
      />
      <span style={{ color: "rgba(255,255,255,0.45)", fontSize: "clamp(10px, 1.4cqw, 13px)" }}>Connecting to {name}</span>
    </div>
  );
}

function OfflineBody({
  mode,
  name,
  deleted,
  why,
  appLogo,
  appLogoMonochrome,
}: {
  mode: "message" | "logo" | "nothing";
  name: string;
  /** True when this feed id names nothing in the loaded feed list — a live
   *  feed that is merely down never sets this. The two read as the same
   *  `phase === "offline"` to everything else here, but they are not the
   *  same fact: "will appear when the source comes back" is a promise a
   *  deleted feed can never keep. */
  deleted: boolean;
  /** What a Resi feed knows about why, which is more than that it is offline. */
  why: ResiCover | null;
  appLogo: string | null;
  appLogoMonochrome: boolean;
}) {
  // "logo" with no app logo configured has nothing to draw — falls through
  // to the message state rather than an empty covered box. "nothing" never
  // reaches here at all: the caller skips the covering wrapper entirely for
  // that mode, so the offline state is genuinely transparent over the video.
  if (mode === "logo" && appLogo) {
    return (
      <div className="absolute inset-0 flex items-center justify-center">
        <BrandLogo logo={appLogo} monochrome={appLogoMonochrome} style={{ width: "22%", aspectRatio: "1", color: "white" }} />
      </div>
    );
  }
  if (deleted) return <StateText big="This feed was removed" small="Choose another feed for this widget" />;
  if (why) return <StateText big={why.big} small={why.small} />;
  return <StateText big={`${name} is offline`} small="It will appear here when the source comes back" />;
}

function CantPlayBody({ name }: { name: string }) {
  return <StateText big="This screen can't play video" small={`${name} plays on the other screens`} />;
}

function PreviewPausedBody({ name, onPlay }: { name: string; onPlay: () => void }) {
  return (
    <div
      className="absolute inset-0 flex items-center justify-center"
      style={{
        background: "repeating-linear-gradient(135deg, #161616 0 10px, #1c1c1c 10px 20px)",
        border: "1px solid rgba(255,255,255,0.08)",
      }}
    >
      <div className="flex flex-col items-center" style={{ gap: 6, color: "rgba(255,255,255,0.7)" }}>
        <span style={{ fontSize: "clamp(10px, 1.4cqw, 13px)" }}>{name}</span>
        <span style={{ color: "rgba(255,255,255,0.45)", fontSize: "clamp(9px, 1.3cqw, 12px)" }}>Video paused in preview</span>
        <button
          type="button"
          onClick={onPlay}
          style={{
            background: "rgba(255,255,255,0.1)",
            border: "1px solid rgba(255,255,255,0.18)",
            color: "rgba(255,255,255,0.9)",
            borderRadius: 999,
            padding: "4px 10px",
            fontSize: "clamp(9px, 1.3cqw, 12px)",
            fontWeight: 500,
          }}
        >
          Play
        </button>
      </div>
    </div>
  );
}
