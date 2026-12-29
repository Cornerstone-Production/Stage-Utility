// main/types/video.ts — video feeds, the relay and what a screen plays.
//
// A feed is defined once and a layout's Video widget names it by id. The id is
// permanent; renaming changes only `name`, so a layout never loses its feed.

import type { ResiDeviceKind } from "./resi.js";

export const PUSH_PROTOCOLS = ["srt", "rtmp", "whip"] as const;
export type PushProtocol = (typeof PUSH_PROTOCOLS)[number];

/** How each push protocol is named on the page and in a feed's source line. */
export const PUSH_PROTOCOL_LABEL: Record<PushProtocol, string> = {
  srt: "SRT",
  rtmp: "RTMP",
  whip: "WHIP (OBS)",
};

/** What newPushPassword()'s kick attempt did: "dropped" a publisher was dropped;
 *  "none" nobody was publishing, or no relay is running; "failed" a publisher WAS
 *  there and dropping it failed, so a device may still be connected under the old password. */
export type KickResult = "dropped" | "none" | "failed";

export const EMBED_PLAYERS = ["youtube-channel", "youtube-video", "resi"] as const;
export type EmbedPlayer = (typeof EMBED_PLAYERS)[number];

/** Where a feed's picture comes from. Passwords are never here: they live in
 *  secretsStore under `video:<feedId>`, so a config snapshot never carries one. */
export type VideoSource =
  /** The relay fetches it, only while something watches. `url` has no userinfo.
   *  `substreamUrl` is the device's smaller second stream, on the same scheme and
   *  host, so the one login is only ever sent to the device it was entered for. */
  | { kind: "pull"; url: string; username: string; substreamUrl?: string }
  /** The device connects to the relay with the feed's password. */
  | { kind: "push"; protocol: PushProtocol }
  /** The platform's own iframe player. `ref` is a channel id, video id or Resi URL. */
  | { kind: "embed"; player: EmbedPlayer; ref: string }
  /** Something else already serves WHEP or HLS; screens play it as given. */
  | { kind: "external"; url: string }
  /** What an encoder or decoder on the Resi account is sending or playing. Its address is
   *  looked up when a screen plays it, so a new event needs no edit. */
  | { kind: "resi"; device: ResiDeviceKind; id: string };

export type VideoSourceKind = VideoSource["kind"];

/** Whether the server converts a feed's audio so a browser can listen to it live.
 *  "auto" converts only AAC, which WebRTC cannot carry; "off" never runs ffmpeg
 *  for the feed; "always" converts whatever the audio is. */
export const AUDIO_CONVERSIONS = ["auto", "off", "always"] as const;
export type AudioConversion = (typeof AUDIO_CONVERSIONS)[number];

export interface VideoFeed {
  id: string;
  name: string;
  source: VideoSource;
  /** Only on a pull or push feed, and only when not "auto": absent means "auto". */
  audioConversion?: AudioConversion;
  /** An http or https address that carries the feed's audio in a form a browser
   *  can receive (Opus), for an encoder whose RTSP output does not. No
   *  username or password in it. Absent means the feed's own audio is used. */
  audioSourceUrl?: string;
}

/** LAN inputs (rtmp, srt, webrtcUdp) and loopback-only listeners (the rest). */
export interface VideoPorts {
  rtmp: number;
  srt: number;
  webrtcUdp: number;
  webrtcHttp: number;
  hls: number;
  api: number;
  /** The relay's RTSP listener, loopback only: where the server's own ffmpeg
   *  reads a feed and publishes its `-listen` path. Bound only when ffmpeg is
   *  usable. */
  rtsp: number;
}

export const DEFAULT_VIDEO_PORTS: VideoPorts = {
  rtmp: 1935,
  srt: 8890,
  webrtcUdp: 8189,
  webrtcHttp: 8889,
  hls: 8888,
  api: 9997,
  rtsp: 8554,
};

export interface VideoFeedsFile {
  feeds: VideoFeed[];
  ports: VideoPorts;
}

/** Whether this server has a usable ffmpeg (main/services/video/ffmpeg-system.ts),
 *  as a browser may see it: the version and where it was found as a class, or a
 *  reason that names no folder. `hint` is the install command for this platform.
 *  The folders stay in the server log. */
export type FfmpegStatus =
  | { ok: true; version: string; source: "automatic" | "homebrew" | "configured" }
  | { ok: false; reason: string; hint: string };

/** null state: an external feed, which Stage Utility cannot see, or a Resi one, whose state is on "resi:feeds". */
export type FeedState = "live" | "delayed" | "standby" | "waiting" | "offline" | "embed";

export interface FeedStatus {
  state: FeedState | null;
  /** Set with "delayed": why WebRTC cannot carry it. */
  delayedBecause?: "b-frames" | "codec";
  codec?: string;
  width?: number;
  height?: number;
  profile?: string;
  /** Epoch ms the feed was last live; set with "offline". */
  lastSeenAt?: number | null;
}

/** Whether the relay is carrying this stream now. */
export const isStreaming = (s: FeedStatus): boolean => s.state === "live" || s.state === "delayed";

/** How long the relay holds a reader of a `-listen` path while its ffmpeg starts
 *  publishing (runOnDemandStartTimeout). Shared because the browser's handshake
 *  timeout for a listening session (use-video-session.ts) must outlast it: the
 *  WHEP POST is held that long on a cold start. */
export const LISTEN_START_TIMEOUT_MS = 15_000;

/** The same-origin playback addresses of a relay path (a feed's id, or its `-listen`
 *  sibling): where the proxy answers WHEP and HLS for it. */
export function relayPlayback(path: string): { whep: string; hls: string } {
  const base = `/video/${path}`;
  return { whep: `${base}/whep`, hls: `${base}/index.m3u8` };
}

/** How a screen plays a feed. Relay URLs are same-origin paths. */
export type FeedPlay =
  | { via: "relay"; whep: string; hls: string }
  | { via: "external"; url: string; protocol: "whep" | "hls" }
  | { via: "embed"; src: string }
  /** The screen asks for the address itself: see use-resi-feed.ts. */
  | { via: "resi"; device: ResiDeviceKind; id: string };

/** What a feed's sound is, and where a listener should read it. `listenPath` is
 *  the relay path to play: the feed's own id, or its `-listen` sibling that holds
 *  the same video with Opus audio. */
export type FeedAudioStatus =
  /** The source has no audio. */
  | { state: "none" }
  /** Not seen yet, so what the audio is has not been learned. */
  | { state: "unknown" }
  /** Opus or G.711: a browser plays it as the relay has it. */
  | { state: "direct"; listenPath: string }
  /** Re-encoded to Opus by the server's ffmpeg, on demand. */
  | { state: "converted"; listenPath: string }
  /** Read from the feed's audio source address and republished unchanged. */
  | { state: "pass-through"; listenPath: string }
  /** Cannot be heard, and why, in a sentence the page shows as it is. */
  | { state: "unavailable"; reason: string };

/** A feed as the wire carries it: no secrets, ever. */
export interface VideoFeedView {
  id: string;
  name: string;
  kind: VideoSourceKind;
  /** One line for the page's list: the kind, then the address, protocol or
   *  embed reference, e.g. "Pulled from a device · rtsp://192.0.2.21:8554/stream2". */
  sourceLine: string;
  source: VideoSource;
  play: FeedPlay;
  status: FeedStatus;
  /** Set only for a pull feed: whether a password is CURRENTLY stored for
   *  it — never the value. The editor uses this to say "a password is
   *  saved" without a blank field implying there is none. */
  hasPassword?: boolean;
  /** Only for a pull or push feed, the three below. The setting as resolved
   *  ("auto" when none is stored) and the address ("" when none). */
  audioConversion?: AudioConversion;
  audioSourceUrl?: string;
  audio?: FeedAudioStatus;
  /** Only for a pull feed with a 720p address: where a screen plays it, and that
   *  stream's own state. `status` above is the main stream's alone. */
  substream?: { play: Extract<FeedPlay, { via: "relay" }>; status: FeedStatus };
}

/** What the relay says about a feed as a whole. One shown only at 720p has its own
 *  stream standing by, and is live all the same. */
export function feedStatus(feed: Pick<VideoFeedView, "status" | "substream">): FeedStatus {
  return feed.substream && !isStreaming(feed.status) && isStreaming(feed.substream.status) ? feed.substream.status : feed.status;
}

/** Which of a feed's streams a screen plays: its own, or its 720p address's. */
export type FeedStream = "full" | "720p";

/** A screen's Video quality. "auto" plays 720p on small tiles and where the screen dropped too many frames. */
export const VIDEO_QUALITIES = ["auto", "full", "720p"] as const;
export type VideoQuality = (typeof VIDEO_QUALITIES)[number];
export function isVideoQuality(v: unknown): v is VideoQuality {
  return (VIDEO_QUALITIES as readonly unknown[]).includes(v);
}

/** Which stream a screen is on and why, for a feed with a 720p address. All
 *  absent for any other feed, and from a page older than the fields. */
export interface StreamInUse {
  stream?: FeedStream;
  /** It plays 720p because it dropped too many frames of the full stream. */
  moved?: boolean;
  /** It would play 720p, but that stream does not play here, so it plays the full one. */
  substreamDown?: boolean;
}

/**
 * One Video widget instance's playback health, carried in the presence
 * heartbeat's `video` field (one per instance, not per feed).
 *
 * `decoded`, `dropped` and `stalls` are deltas since the last report, not
 * totals; a counter that goes backwards contributes zero. `width`/`height` are
 * the current size. `jitterBufferMs` is the WebRTC receive delay over this
 * interval: null when the browser could not measure it, absent on HLS or an
 * older page (the server reads absent as null).
 */
export interface VideoPlaybackReport extends StreamInUse {
  feedId: string;
  via: "webrtc" | "hls";
  decoded: number;
  dropped: number;
  stalls: number;
  width: number;
  height: number;
  jitterBufferMs?: number | null;
}

/** One (output, feed) pair's playback health over the last rolling minute, computed server-side (playback-health.ts) and carried in VideoState.screens. One entry per pair, never per widget instance. */
export interface ScreenVideoHealth extends StreamInUse {
  outputId: string;
  feedId: string;
  via: "webrtc" | "hls";
  /** Sticky: set when the window crosses a threshold, held CLEAR_AFTER_MS after the last sample that kept it true, so a later clean sample cannot dilute it away. */
  struggling: boolean;
  droppedInWindow: number;
  decodedInWindow: number;
  stallsInWindow: number;
  /** Sticky like `struggling`, and independent of it: the window's worst `jitterBufferMs` went over 1000 ms, so the screen's own browser holds that delay. */
  lagging: boolean;
  /** The worst `jitterBufferMs` in the window, or null when none carried one (HLS, or a browser that does not report it). */
  jitterBufferMsInWindow: number | null;
  /** The frame's current size as of the last report; never a delta. */
  width: number;
  height: number;
  /** Epoch ms of this pair's last report; a pair is dropped once `now - reportedAt >= WINDOW_MS`, not read as clean. */
  reportedAt: number;
  /**
   * The worst window since `struggling` turned true, frozen at the report that made
   * it worst: the live window's totals dilute as an old bad sample ages out under
   * a sticky flag. The card and the `[video]` struggling line read this. Null
   * while not struggling.
   */
  episode: {
    droppedInWindow: number;
    decodedInWindow: number;
    stallsInWindow: number;
    width: number;
    height: number;
  } | null;
  /** The worst `jitterBufferMs` since `lagging` last turned true, frozen like `episode`. Null while not lagging. */
  laggingEpisode: { jitterBufferMs: number } | null;
}

/**
 * Which failing case this is, separate from the free-text `reason`, because UI
 * and logic turn on the CASE: "Change ports in Advanced" only helps a
 * `port-conflict`, and a feed reads "offline" rather than "standby" only once a
 * relay process has run in this outage (`crash-loop`, `not-answering`).
 * `unsupported` never retries, so `retryAt` is null for it.
 */
export type RelayFailureKind =
  | "port-conflict"
  | "download"
  | "config-write"
  | "spawn"
  | "unsupported"
  | "crash-loop"
  | "not-answering";

export type RelayStatus =
  | { state: "off" }
  | { state: "downloading"; receivedBytes: number; totalBytes: number }
  /** `version` is null only if no process has ever printed a banner; a non-null one may describe a PREVIOUS run. */
  | { state: "starting"; version: string | null }
  | { state: "running"; version: string; ports: VideoPorts }
  /** `placeArchiveAt` is relative to the data folder ("video-relay/downloads"), never the full path: any LAN client reads this.
   *  `assetName` is set only once a real pinned asset exists to place; the renderer never derives it by splitting `placeArchiveAt` on "/" (breaks on Windows). */
  | {
      state: "failing";
      reason: string;
      kind: RelayFailureKind;
      retryAt: number | null;
      placeArchiveAt?: string;
      assetName?: string;
    };

export interface VideoState {
  rev: number;
  relay: RelayStatus;
  /** The Source kinds this build offers; the page's dropdown lists exactly these. */
  kinds: VideoSourceKind[];
  /** The STORED ports the next start uses. Independent of `relay`: a running relay's own ports can differ between a ports save and the restart. */
  ports: VideoPorts;
  /** Whether the pinned MediaMTX binary is already extracted; lets the "off" line tell "never downloaded" from "switched off since". */
  binaryPresent: boolean;
  /** Whether the pinned archive is already in video-relay/downloads (placed by hand), so the "off" line says the relay sets up from it. */
  archivePresent: boolean;
  feeds: VideoFeedView[];
  /** Every (output, feed) pair a presence heartbeat reported playback for in the last minute, struggling or not, so "On N screens" counts every screen showing a feed. */
  screens: ScreenVideoHealth[];
}

// ── Checking pulled feeds ───────────────────────────────────────────────────

/** What asking a pulled camera to describe its stream found. "checking" is the
 *  state before a feed's first answer since a page began watching; "unchecked"
 *  is a source that cannot be asked without streaming it (SRT). */
export interface VideoProbeEntry {
  state: "checking" | "ready" | "failed" | "unchecked";
  /** "H264", "H265" and so on, from the camera's own description. */
  codec?: string;
  width?: number;
  height?: number;
  /** An operator-readable sentence; only on "failed". */
  reason?: string;
  /** When the camera was last asked, ms since epoch. */
  checkedAt: number;
  /** When the current run of failed answers began; only on "failed". */
  since?: number;
  /** Only on "checking": the camera was reached but was busy answering
   *  another request, so no answer has come yet and the check is trying again. */
  busy?: true;
}

/** The `video:probe` channel: results by feed id, and a 720p address's by its
 *  relay path (substreamPathName). Only pulled feeds appear. */
export interface VideoProbeState {
  feeds: Record<string, VideoProbeEntry>;
  /** The server's clock when this snapshot was made, ms since epoch. With each
   *  entry's `checkedAt` it gives an age that does not depend on the viewer's
   *  clock: a wall display can be hours out. */
  at: number;
}

// ── Moving feeds between servers ────────────────────────────────────────────

/** The file `GET /api/video/export` writes and the import reads. Feeds keep
 *  their ids: a Video widget names its feed by id, so a moved view resolves
 *  only if the feed arrives under the same one. `password` and `ports` are
 *  present only when the export asked for them. */
export interface VideoFeedsBundle {
  kind: "stage-utility-video-feeds";
  version: 1;
  appVersion: string;
  createdAt: string;
  source: { server: string };
  feeds: { id: string; name: string; source: VideoSource; password?: string; audioConversion?: AudioConversion; audioSourceUrl?: string }[];
  ports?: VideoPorts;
}

export type ImportFeedStatus = "new" | "same" | "differs" | "invalid";

/** One field that differs between a file's feed and the one here. `password`
 *  means the file sets one, which replaces this server's: it carries no values
 *  and is never compared with the stored one. */
export interface FeedDifference {
  field: "name" | "kind" | "url" | "substreamUrl" | "username" | "protocol" | "player" | "ref" | "password" | "audioConversion" | "audioSourceUrl" | "device" | "id";
  here?: string;
  file?: string;
}

export interface ImportFeedPreview {
  id: string;
  name: string;
  /** The file's source kind; whatever the file said when it is not one this build knows. */
  kind: string;
  status: ImportFeedStatus;
  differences: FeedDifference[];
  /** Set with "invalid": why this build cannot take the feed. */
  error?: string;
  /** Set when the file carries a password for this feed and the source kind can use one. */
  filePassword?: boolean;
  /** Fingerprint of this server's feed under the same id as the review saw it,
   *  "" when there was none. Hand it back in the import's `expect`. */
  here?: string;
}

export interface ImportPreview {
  server: string;
  createdAt: string;
  hasPasswords: boolean;
  feeds: ImportFeedPreview[];
  /** Names of feeds here that the file does not have. An import never removes them. */
  absent: string[];
  /** Only when the file carries ports. */
  ports?: { file: VideoPorts; here: VideoPorts; same: boolean };
}

export type ImportChoice = "replace" | "keep";

export interface ImportRequest {
  bundle: unknown;
  choices?: Record<string, ImportChoice>;
  /** Feed id to the `here` fingerprint of the review. A feed that no longer matches is skipped, not written. */
  expect?: Record<string, string>;
  ports?: boolean;
}

export interface ImportReport {
  added: string[];
  /** The ids of the added feeds, for matching without relying on names. */
  addedIds: string[];
  replaced: string[];
  kept: string[];
  same: string[];
  skipped: { name: string; reason: string }[];
  /** Push feeds that got a freshly made publish password: their devices need it. */
  newPushPasswords: string[];
  /** Pull feeds replaced with an address on another camera (or a plain scheme
   *  where it was encrypted) and no password in the file: the one stored here
   *  was entered for the old address and is gone. */
  passwordsCleared: string[];
  /** New feeds whose id held a password left by an earlier feed: it was
   *  cleared, never reused, so each needs its password entered again. */
  passwordsLeftBehind: string[];
  passwordsWritten: number;
  portsApplied: boolean;
  /** Set when the ports were asked for and could not be saved; the feeds are already in. */
  portsError?: string;
}
