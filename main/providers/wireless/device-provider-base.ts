
import type { ConnectionState } from "../../types/integrations.js";
import type { CertificateEvent, DeviceStatus, Failure } from "../../types/devices.js";
import { addSubscriptionListener, channelHasSubscribers } from "../../services/broadcaster.js";
import { serviceWindow } from "../../services/service-window.js";
import { armInterval, armTimeout, cleared } from "../../services/timers.js";
import { MAX_LINE_CHARS } from "../../services/log-buffer.js";
import { scrub } from "../../services/scrub.js";
import { OutageLog } from "../../services/repeat-log.js";
import { METER_RATE_MS } from "../../services/settings-rules.js";

export interface ChannelState {
  channelId: string;
  name: string | null;
  deviceType: "receiver" | "iem" | "charger";
  online: boolean;
  rfBars: number | null;
  rfLevelDbm: number | null;
  battery: number | null;
  /** Runtime remaining in whole minutes, where the gear computes one. */
  batteryMinutes: number | null;
  charging: boolean | null;
  frequencyLabel: string | null;
  audioLevel: number | null;
  /** A muted pack can still report full battery. */
  muted: boolean | null;
  /** Quality accounts for interference beyond signal strength. */
  quality: number | null;
  interference: boolean | null;
  cycles: number | null;
  health: number | null;
  tempC: number | null;
  /** Full, empty and faulted bays report no time to full. */
  timeToFullMinutes: number | null;
  /** A faulted bay can still report a docked pack. */
  fault: string | null;
  /** Storage mode stops charging at about 40%. */
  storageMode: boolean | null;
}

export function blankChannel(
  channelId: string,
  opts: { name?: string | null; deviceType?: ChannelState["deviceType"] } = {},
): ChannelState {
  return {
    channelId,
    name: opts.name ?? null,
    deviceType: opts.deviceType ?? "receiver",
    online: false,
    rfBars: null,
    rfLevelDbm: null,
    battery: null,
    batteryMinutes: null,
    charging: null,
    frequencyLabel: null,
    audioLevel: null,
    muted: null,
    quality: null,
    interference: null,
    cycles: null,
    health: null,
    tempC: null,
    timeToFullMinutes: null,
    fault: null,
    storageMode: null,
  };
}

export type OutageKey = "link" | "subscribe" | "frame";

/** The SSE channel the wireless panel listens on — see reconnectDelayMs. */
const WIRELESS_CHANNEL = "wireless:connections-changed";

/** The failure every driver reports for an empty address. */
export const NO_ADDRESS: Failure = { cause: "No address set", detail: "No address is set · add it under Wireless Gear" };

/** The failure for a device that cannot be reached at all; `what` is "receiver" or "base station". */
export function unreachable(what: string): Failure {
  return { cause: "Can't reach it", detail: `Can't reach the ${what} · check its address and network` };
}

/** Drivers with a retry queued, so a panel opening can pull theirs forward. See rearmReconnects. */
const queuedReconnects = new Set<DeviceProviderBase>();

/**
 * A retry is queued at the delay the schedule allowed when it was queued, and a
 * dormant one can wait an hour. An operator opening the wireless panel is the
 * moment they want the active cadence, so every queued retry is re-measured
 * against it. Only ever shortened: a subscriber leaving never pushes one out.
 */
function rearmReconnects(): void {
  for (const provider of queuedReconnects) provider.rearmReconnect();
}
addSubscriptionListener(rearmReconnects);

export abstract class DeviceProviderBase {
  private statusCb: ((s: DeviceStatus) => void) | null = null;
  private connCb: ((state: ConnectionState, failure: Failure | null) => void) | null = null;
  private certCb: ((event: CertificateEvent) => void) | null = null;
  private connState: ConnectionState = "disconnected";
  /** What the card says beside "Error": the last link failure's cause and sentence. */
  private connFailure: Failure | null = null;
  private failureShown: Failure | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  /** The queued retry's raw delay, when it was queued, and what to run: what rearmReconnect needs to measure it again. */
  private reconnectQueued: { rawMs: number; at: number; dueAt: number; fn: () => void } | null = null;
  private readonly intervals = new Map<string, NodeJS.Timeout>();
  private watchdog: NodeJS.Timeout | null = null;
  private readonly outages = new OutageLog();

  /** The tag every line from this driver starts with, e.g. `[shure:shure-ulxd]`. */
  protected abstract logTag(): string;

  onStatus(cb: (s: DeviceStatus) => void): void {
    this.statusCb = cb;
  }

  onConnectionStateChange(cb: (state: ConnectionState, failure: Failure | null) => void): void {
    this.connCb = cb;
  }

  /** A driver that remembers no certificate never calls this back. */
  onCertificate(cb: (event: CertificateEvent) => void): void {
    this.certCb = cb;
  }

  getConnectionState(): ConnectionState {
    return this.connState;
  }

  getConnectionFailure(): Failure | null {
    return this.connFailure;
  }

  /** A certificate learned, or a change to it, for the manager to keep. */
  protected emitCertificate(event: CertificateEvent): void {
    this.certCb?.(event);
  }

  /**
   * Report a connection state, but only when it or its message changed. An
   * error carries the sentence its last failure was reported with; any other
   * state clears it, so a recovered link does not keep saying why it failed.
   */
  protected setState(s: ConnectionState): void {
    if (s !== "error") this.failureShown = null;
    const failure = s === "error" ? this.failureShown : null;
    if (s === this.connState && failure === this.connFailure) return;
    this.connState = s;
    this.connFailure = failure;
    this.connCb?.(s, failure);
  }

  /** Push one channel's telemetry to the device manager. */
  protected emitStatus(st: ChannelState): void {
    this.statusCb?.({ ...st, updatedAt: new Date().toISOString() });
  }

  /** Mark every channel offline and report it (a socket closing, a stop()). */
  protected offlineAll(channels: Iterable<ChannelState>): void {
    for (const st of channels) {
      st.online = false;
      this.emitStatus(st);
    }
  }

  /** Force the active retry cap while the wireless panel is watching, even outside a service. */
  protected reconnectDelayMs(rawMs: number): number {
    return serviceWindow.capDelayMs(rawMs, channelHasSubscribers(WIRELESS_CHANNEL));
  }

  /** Queue `fn` after `rawMs`, clamped; a pending retry wins. Named apart from each driver's scheduleReconnect so an override cannot shadow it. */
  protected queueReconnect(rawMs: number, fn: () => void): void {
    if (this.reconnectTimer) return;
    const at = Date.now();
    const delayMs = this.reconnectDelayMs(rawMs);
    this.reconnectQueued = { rawMs, at, dueAt: at + delayMs, fn };
    queuedReconnects.add(this);
    this.reconnectTimer = this.armReconnect(delayMs);
  }

  private armReconnect(delayMs: number): NodeJS.Timeout {
    return armTimeout(() => {
      const queued = this.reconnectQueued;
      this.reconnectTimer = null;
      this.reconnectQueued = null;
      queuedReconnects.delete(this);
      queued?.fn();
    }, delayMs);
  }

  /** The delay the retry would get if queued now, applied from when it was queued; a retry already due sooner stays. */
  rearmReconnect(): void {
    const queued = this.reconnectQueued;
    if (!this.reconnectTimer || !queued) return;
    const dueAt = queued.at + this.reconnectDelayMs(queued.rawMs);
    if (dueAt >= queued.dueAt) return;
    queued.dueAt = dueAt;
    cleared(this.reconnectTimer);
    const waitMs = Math.max(0, dueAt - Date.now());
    this.reconnectTimer = this.armReconnect(waitMs);
    console.log(scrub(`${this.logTag()} a retry queued for later is now due in ${Math.round(waitMs / 1000)}s: the wireless panel is open`));
  }

  protected clearReconnect(): void {
    this.reconnectTimer = cleared(this.reconnectTimer);
    this.reconnectQueued = null;
    queuedReconnects.delete(this);
  }

  /** Run the queued retry now instead of when its back-off ends. False when none is queued. */
  retryNow(): boolean {
    const fn = this.reconnectQueued?.fn;
    if (!fn) return false;
    this.clearReconnect();
    fn();
    return true;
  }

  /** Is a retry already queued? */
  protected get reconnectPending(): boolean {
    return this.reconnectTimer !== null;
  }


  /** Run `fn` every `ms` while this link is up (held to the meter rate's range). A second call under the same `name` replaces the first. */
  protected every(name: string, ms: number, fn: () => void): void {
    const prev = this.intervals.get(name);
    if (prev) clearInterval(prev);
    const timer = armInterval(fn, ms, { ...METER_RATE_MS, what: `${this.logTag()} ${name}` });
    timer.unref(); // a meter poll is never what keeps the process alive; the link's socket is
    this.intervals.set(name, timer);
  }

  /**
   * (Re)arm the silence watchdog: `onSilent` runs if nothing re-arms it within
   * `ms`. Re-arm on every sign of life from the device. One per provider: a link
   * has one "is anyone there" question.
   */
  protected armWatchdog(ms: number, onSilent: () => void): void {
    this.watchdog = cleared(this.watchdog);
    this.watchdog = armTimeout(() => {
      this.watchdog = null;
      onSilent();
    }, ms);
  }

  /** Keep the queued retry because a closing socket may have just scheduled it. */
  protected stopLinkTimers(): void {
    for (const t of this.intervals.values()) clearInterval(t);
    this.intervals.clear();
    this.watchdog = cleared(this.watchdog);
  }

  /** Everything, a queued retry included. For disconnect(). */
  protected stopAllTimers(): void {
    this.stopLinkTimers();
    this.clearReconnect();
  }


  /** Pass shown=null when the failure belongs to something other than the link. */
  protected reportFailure(kind: string, message: string, shown: Failure | null, key: OutageKey = "link"): void {
    if (shown !== null) this.failureShown = shown;
    const d = this.outages.fail(key, kind, Date.now());
    if (d.log) console.warn(`${this.logTag()} ${scrub(`${message}${d.note}`, MAX_LINE_CHARS)}`);
  }

  /** The link is working: the device sent something. Cheap per chunk; ends a run only once it has held. */
  protected reportWorking(key: OutageKey = "link"): void {
    const d = this.outages.ok(key, Date.now());
    if (d.log) console.log(`${this.logTag()} working again${d.note}`);
  }

  /** A new configuration: nothing learned about the old address or password holds, so the next failure is news. */
  protected forgetFailures(): void {
    this.outages.forget();
  }
}
