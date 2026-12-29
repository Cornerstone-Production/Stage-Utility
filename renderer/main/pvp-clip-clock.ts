// pvp-clip-clock.ts — how long each ProVideoPlayer clip has left, from the times
// ProVideoPlayer itself reported.
//
// Every reading is held with the instant it ARRIVED on the page's monotonic
// timer. Nothing here reads a wall clock or compares a server's timestamp, so a
// display whose clock is wrong shows the same countdown as one whose clock is
// right. PURE: the caller passes the time in.

import { PVP_READ_MS, type PvpLayerDTO, type PvpStatusDTO, type PvpTimeDTO } from "@main/types/pvp";

/** A playing clip with no reading for this long, past what the transport may hold one
 *  back, is stale. A second over the server's own worst: it gives up on a read 4 s after
 *  asking, a second after the last, and says ProVideoPlayer is down. */
export const PVP_STALE_MS = 6000;

/** How far above the shown time a reading may be, past one gap's count, and still
 *  be the same clip running late rather than a seek. */
const LATE_TOLERANCE_SEC = 0.25;

/** The least a time must fall between readings to count as moving. */
const MOVED_SEC = 0.001;

/** Why a time is held: ProVideoPlayer is not answering, or the server's updates are not arriving. */
export type PvpStale = "pvp" | "server";

export interface PvpClip {
  remainingSec: number;
  stale: PvpStale | null;
}

export interface PvpView {
  /** As the server last sent it. */
  status: PvpStatusDTO;
  /** The status's layers. While ProVideoPlayer is down and a clip is still held, the
   *  layers as last known, so a widget that picks one picks the one it was showing:
   *  ask `stillKnown` before drawing it. */
  layers: readonly PvpLayerDTO[];
  /** By layer uuid, for every layer whose media has a length. */
  clips: ReadonlyMap<string, PvpClip>;
}

/** Whether a layer may be drawn: ProVideoPlayer is answering, or its clip is held. */
export const stillKnown = (view: PvpView, layer: PvpLayerDTO): boolean =>
  view.status.connected || view.clips.has(layer.uuid);

interface Reading {
  mediaKey: string;
  rate: number;
  remainingSec: number;
  atMs: number;
  /** The time fell since the reading before it. A clip that ProVideoPlayer calls
   *  playing while its time stands still is not counted down. */
  moving: boolean;
  /** Never show more than this: what was on screen when a reading arrived a little above it. */
  capSec: number;
}

/** A clip that was playing when ProVideoPlayer stopped answering. */
interface HeldClip {
  uuid: string;
  remainingSec: number;
  /** When it would have ended, which is when it stops being shown. */
  untilMs: number;
}

const mediaKeyOf = (l: PvpLayerDTO): string => l.mediaUuid ?? l.mediaName ?? "";

export class PvpClipClock {
  private status: PvpStatusDTO | null = null;
  private readings = new Map<string, Reading>();
  private held: HeldClip[] = [];
  /** The layers when ProVideoPlayer last answered. */
  private layers: readonly PvpLayerDTO[] = [];

  /** The longest expected gap between two readings, and the most a time is counted down on its own. */
  private readonly stepMs: number;
  /** How long after the last reading a playing clip is stale. */
  readonly staleMs: number;

  /** @param delayMs how long this page's transport may hold a frame back. */
  constructor(delayMs = 0) {
    this.stepMs = Math.max(PVP_READ_MS, delayMs);
    this.staleMs = PVP_STALE_MS + delayMs;
  }

  noteStatus(status: PvpStatusDTO, atMs: number): void {
    if (status.connected) {
      this.held = [];
      this.layers = status.layers;
      const next = new Map<string, Reading>();
      for (const l of status.layers) {
        if (l.durationSec == null || l.anchorElapsedSec == null) continue;
        next.set(l.uuid, this.reading(l.uuid, mediaKeyOf(l), l.playbackRate, l.durationSec - l.anchorElapsedSec, atMs));
      }
      this.readings = next;
    } else if (this.status?.connected) {
      this.held = [...this.readings].flatMap(([uuid, r]) => {
        if (r.rate <= 0) return [];
        const remainingSec = this.shown(r, atMs);
        return [{ uuid, remainingSec, untilMs: atMs + (remainingSec / r.rate) * 1000 }];
      });
      this.readings = new Map();
    }
    this.status = status;
  }

  noteTime(time: PvpTimeDTO, atMs: number): void {
    for (const { uuid, remainingSec } of time.layers) {
      const r = this.readings.get(uuid);
      if (r) this.readings.set(uuid, this.reading(uuid, r.mediaKey, r.rate, remainingSec, atMs));
    }
  }

  view(atMs: number): PvpView | null {
    if (!this.status) return null;
    const clips = new Map<string, PvpClip>();
    for (const [uuid, r] of this.readings) {
      clips.set(uuid, { remainingSec: this.shown(r, atMs), stale: atMs >= this.staleAt(r) ? "server" : null });
    }
    const held = this.held.filter((h) => atMs < h.untilMs);
    for (const h of held) clips.set(h.uuid, { remainingSec: h.remainingSec, stale: "pvp" });
    return { status: this.status, layers: this.status.connected || held.length > 0 ? this.layers : [], clips };
  }

  /** When the view next changes with nothing arriving, or null for never. */
  nextChangeAt(atMs: number): number | null {
    const at = this.held.map((h) => h.untilMs);
    for (const r of this.readings.values()) {
      at.push(this.staleAt(r));
      if (!r.moving || r.rate <= 0) continue;
      // The digits round to the nearest second, so they change a half second past it.
      const nextDigitSec = Math.round(this.shown(r, atMs)) - 0.5;
      const digitAt = r.atMs + ((r.remainingSec - nextDigitSec) / r.rate) * 1000;
      if (nextDigitSec > 0 && digitAt <= r.atMs + this.stepMs) at.push(digitAt);
    }
    const next = Math.min(...at.filter((t) => t > atMs));
    return Number.isFinite(next) ? next : null;
  }

  reset(): void {
    this.status = null;
    this.readings = new Map();
    this.held = [];
    this.layers = [];
  }

  private reading(uuid: string, mediaKey: string, rate: number, remainingSec: number, atMs: number): Reading {
    const prev = this.readings.get(uuid);
    const fresh = { mediaKey, rate, remainingSec, atMs, moving: false, capSec: Infinity };
    if (!prev || prev.mediaKey !== mediaKey) return fresh;
    const wasShown = this.shown(prev, atMs);
    // The most one gap's counting can have put the screen ahead. Further above it
    // than that, ProVideoPlayer's own time went up: a seek, a loop, a restart.
    const aheadSec = (Math.max(prev.rate, rate, 0) * this.stepMs) / 1000 + LATE_TOLERANCE_SEC;
    return {
      ...fresh,
      moving: prev.remainingSec - remainingSec > MOVED_SEC,
      // A paused clip stands still for as long as it likes, so it shows its own time.
      capSec: rate > 0 && remainingSec - wasShown <= aheadSec ? wasShown : Infinity,
    };
  }

  private shown(r: Reading, atMs: number): number {
    const countedSec = r.moving && r.rate > 0 ? (r.rate * Math.min(atMs - r.atMs, this.stepMs)) / 1000 : 0;
    return Math.max(0, Math.min(r.remainingSec - countedSec, r.capSec));
  }

  /** Only a playing clip goes stale: nothing is sent for one that is paused. */
  private staleAt(r: Reading): number {
    return r.rate > 0 ? r.atMs + this.staleMs : Infinity;
  }
}
