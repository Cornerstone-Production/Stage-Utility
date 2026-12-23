// Shure ASCII-over-TCP receiver, IEM and charger drivers share this base.

import * as net from "net";
import type { DeviceChannel, DeviceProvider, Failure } from "../../types/devices.js";
import { DeviceProviderBase, NO_ADDRESS, blankChannel, unreachable, type ChannelState } from "./device-provider-base.js";
import { scrubCause, scrubError } from "../../services/scrub.js";
import { armTimeout } from "../../services/timers.js";

// Per-channel mutable runtime state.
export interface ShureConfig {
  host: string;
  port: number;
  channels: number;
  /** Metering/polling interval in ms (0 = off). */
  meterRateMs: number;
}

// Reconnect back-off: start at 3s and double; the service-window scheduler applies the real ceiling
// (≤2 min in/near a service, stretched toward the idle ceiling otherwise).
const RECONNECT_BASE_MS = 3_000;
// Fail fast if the configured address is unreachable.
const CONNECT_TIMEOUT_MS = 10_000;
// TCP keepalive handles link liveness. The read-only heartbeat is less frequent.
const HEARTBEAT_INTERVAL_MS = 60_000;
/** Most characters held while waiting for a frame's closing `>`; a real frame is a few hundred, so a peer streaming without one cannot grow the buffer. */
export const SHURE_MAX_RECEIVE_BUFFER = 64 * 1024;
/** A connected receiver that did not answer a test's question in time. */
const NO_ANSWER: Failure = { cause: "Stopped answering", detail: "Connected, but the receiver did not answer · check it is powered and on the network" };

export abstract class ShureBaseProvider extends DeviceProviderBase implements DeviceProvider {
  abstract readonly id: string;
  abstract readonly label: string;
  /** Default channel count if cfg.channels is not supplied. */
  protected abstract readonly defaultChannels: number;
  /** Default device type for channels. Override per-subclass. */
  protected abstract readonly defaultDeviceType: "receiver" | "iem" | "charger";

  private socket: net.Socket | null = null;
  private receiveBuffer = "";
  /** True from a buffer overflow until the `>` that ends the dropped run. */
  private resyncing = false;
  // Consecutive failed connect attempts, for exponential reconnect back-off.
  private reconnectAttempts = 0;
  // Has this connection already reported a `< REP ERR >`? Reset per socket, so a
  // reconnect to a device that still refuses the command says so again.
  private rejectionLogged = false;
  private enabled = false;
  /** Tests waiting for the next thing the device sends, or for the link to end. */
  private readonly answerWaiters = new Set<(failure: Failure | null) => void>();
  private cfg: ShureConfig = { host: "", port: 2202, channels: 1, meterRateMs: 1000 };

  protected get meterRateMs(): number {
    return this.cfg.meterRateMs;
  }

  // Per-channel state, keyed by channel number (1-based).
  protected channelStates = new Map<number, ChannelState>();

  // DeviceProvider interface

  async connect(cfg: Record<string, unknown>): Promise<void> {
    this.enabled = true;
    this.cfg = this.parseCfg(cfg);
    this.forgetFailures();
    this.initChannelStates(this.cfg.channels);
    await this.openSocket();
  }

  protected logTag(): string {
    return `[shure:${this.id}]`;
  }

  async disconnect(): Promise<void> {
    this.enabled = false;
    this.reconnectAttempts = 0;
    this.stopAllTimers();
    this.destroySocket();
    this.setState("disconnected");
    this.markAllChannelsOffline();
    this.settleChecks(unreachable("receiver"));
  }

  /** Answer every waiting test: null when the device spoke, else why the link ended. */
  private settleChecks(failure: Failure | null): void {
    for (const settle of [...this.answerWaiters]) settle(failure);
  }

  async listChannels(): Promise<DeviceChannel[]> {
    const result: DeviceChannel[] = [];
    for (let n = 1; n <= this.cfg.channels; n++) {
      const state = this.channelStates.get(n);
      result.push({
        id: String(n),
        label: state?.name ?? `Ch ${n}`,
        deviceType: state?.deviceType ?? this.defaultDeviceType,
      });
    }
    return result;
  }

  /**
   * A test, on the live socket: TCP keepalive can take minutes to notice a dead
   * receiver, so "connected" alone proves little. Sends the heartbeat's
   * read-only GET (never a SET) and passes on anything the device sends back.
   */
  async check(timeoutMs: number): Promise<Failure | null> {
    if (this.getConnectionState() !== "connected") return this.getConnectionFailure() ?? unreachable("receiver");
    return new Promise((resolve) => {
      const done = (failure: Failure | null) => {
        this.answerWaiters.delete(answered);
        clearTimeout(timer);
        resolve(failure);
      };
      const answered = done;
      const timer = armTimeout(() => done(NO_ANSWER), timeoutMs);
      this.answerWaiters.add(answered);
      this.send(this.heartbeatCommand());
    });
  }

  // Subclass hooks

  /** Called once the socket is connected. Sends the receiver init: dump everything, then metering. The charger and PSM override it. */
  protected onConnected(): void {
    console.log(`[shure:${this.id}] sending init commands`);
    this.send("GET 0 ALL");
    this.send(`SET 0 METER_RATE ${this.meterRateMs}`);
  }

  /** Longest CHAN_NAME the model's display holds. */
  protected readonly nameMax: number = Infinity;

  /** Handle a REP/REPORT message for a channel or device: the skeleton every receiver
   *  shares. A model's own tokens come from `reportField`. The charger overrides all of it.
   *  @param channel  Channel number (1-based), or 0 for device-level.
   *  @param token    The specific field name (e.g. CHAN_NAME, BATT_BARS).
   *  @param rest     Remaining tokens after the field name.
   */
  protected handleReport(channel: number, token: string, rest: string[]): void {
    if (channel === 0) {
      console.debug(`[shure:${this.id}] device-level REP: ${token} ${rest.join(" ")}`);
      return;
    }

    const state = this.channelStates.get(channel);
    if (!state) return;

    const value = rest.join(" ");

    if (token === "CHAN_NAME") {
      const name = stripBraces(value).slice(0, this.nameMax) || null;
      if (name !== state.name) {
        state.name = name;
        console.log(`[shure:${this.id}] ch${channel} name: ${state.name ?? "(none)"}`);
      }
    } else if (
      // Tokens every family answers the same way live in handleCommonReport.
      !this.reportField(channel, token, value, state) &&
      !this.handleCommonReport(channel, token, value, state)
    ) {
      console.debug(`[shure:${this.id}] ch${channel} unrecognized field: ${token}`);
    }

    this.emitChannel(channel);
  }

  /** A model's own report tokens. Returns whether it handled the token. */
  protected reportField(_channel: number, _token: string, _value: string, _state: ChannelState): boolean {
    return false;
  }

  /** BATT_BARS: 0-5, and the top of the byte means no transmitter. bars*20 stands in until a charge percent arrives. */
  protected batteryFromBars(state: ChannelState, value: string): void {
    const bars = shureNumber(value, { width: 8, min: 0, max: 5 });
    if (bars === null) {
      state.battery = null;
      state.online = false;
    } else {
      state.battery = state.battery ?? bars * 20;
      state.online = true;
    }
  }

  /** Handle a SAMPLE message for a channel.
   *  @param channel  Channel number (1-based).
   *  @param tokens   Full token array (including SAMPLE and channel tokens).
   */
  protected abstract handleSample(channel: number, tokens: string[]): void;

  /** Shared receiver tokens. Unhandled tokens fall through to the family driver. */
  protected handleCommonReport(
    channel: number,
    token: string,
    value: string,
    state: ChannelState,
  ): boolean {
    switch (token) {
      case "BATT_CHARGE": {
        state.battery = shureNumber(value, { width: 8, min: 0, max: 100 });
        console.debug(`[shure:${this.id}] ch${channel} BATT_CHARGE: ${value}`);
        return true;
      }

      case "TX_BATT_MINS":
      case "BATT_RUN_TIME": {
        state.batteryMinutes = batteryMinutesFrom(value);
        console.debug(
          `[shure:${this.id}] ch${channel} ${token}: ${state.batteryMinutes ?? "unknown/calculating"}`,
        );
        return true;
      }

      case "FREQUENCY": {
        state.frequencyLabel = formatFrequency(value);
        console.debug(`[shure:${this.id}] ch${channel} freq: ${state.frequencyLabel ?? value}`);
        return true;
      }

      // Mute polarity depends on the report token.
      case "AUDIO_MUTE":
      case "TX_MUTE_STATUS":
      case "MUTE_STATUS": {
        this.applyMute(channel, token === "AUDIO_MUTE" ? "rx" : "tx", onOffMute(value), state);
        return true;
      }

      case "TX_MUTE_MODE_STATUS":
      case "MUTE_MODE_STATUS": {
        this.applyMute(channel, "tx", muteModeMute(value), state);
        return true;
      }

      // Button and talk switch positions do not describe the audio path.
      case "TX_MUTE_BUTTON_STATUS":
      case "TX_TALK_SWITCH": {
        console.debug(`[shure:${this.id}] ch${channel} ${token}: ${value} (not a mute state)`);
        return true;
      }

      case "INTERFERENCE_STATUS":
      case "INTERFERENCE_STATUS2":
      case "RF_INT_DET": {
        const v = value.trim().toUpperCase();
        const detected = v === "UNKNOWN" || v === "UNKN" || v === "" ? null : v !== "NONE";
        if (detected !== state.interference) {
          state.interference = detected;
          if (detected) console.warn(`[shure:${this.id}] ch${channel} RF interference: ${token}=${value}`);
          else if (detected === false) console.log(`[shure:${this.id}] ch${channel} RF interference cleared`);
        }
        return true;
      }

      // Channel quality 0-5, 255 unknown. Metered, so it also arrives inside
      // SAMPLE — see the Axient driver, which reads it from token 3.
      case "CHAN_QUALITY": {
        state.quality = shureNumber(value, { width: 8, min: 0, max: 5 });
        return true;
      }

      default:
        return false;
    }
  }

  /**
   * Mute sources, per channel: receiver-side `AUDIO_MUTE` and transmitter-side
   * `TX_MUTE_*` arrive separately, so both are kept and `muted` is their OR.
   */
  private muteSources = new Map<number, { rx: boolean | null; tx: boolean | null }>();

  private applyMute(
    channel: number,
    side: "rx" | "tx",
    value: boolean | null,
    state: ChannelState,
  ): void {
    const sources = this.muteSources.get(channel) ?? { rx: null, tx: null };
    sources[side] = value;
    this.muteSources.set(channel, sources);
    const known = [sources.rx, sources.tx].filter((v): v is boolean => v !== null);
    const muted = known.length === 0 ? null : known.some(Boolean);
    if (muted === state.muted) return;
    state.muted = muted;
    console.log(`[shure:${this.id}] ch${channel} ${muted === null ? "mute state unknown" : muted ? "MUTED" : "unmuted"}`);
  }

  /** Forget a channel's mute sources — a reset, or a channel rebuilt. */
  protected clearMuteSources(): void {
    this.muteSources.clear();
  }


  // Protected helpers

  /** Send a command over the TCP socket. cmd must NOT include the `< >` framing. */
  protected send(cmd: string): void {
    if (!this.socket || this.getConnectionState() !== "connected") return;
    const raw = `< ${cmd} >\n`;
    try {
      this.socket.write(raw);
    } catch (err) {
      console.error(`[shure:${this.id}] send error:`, scrubError(err));
    }
  }

  /** Frames for a channel beyond the configured count auto-create it (capped at
   *  maxDynamicChannels). Chargers enable this: `GET 0 ALL` dumps every populated bay. */
  protected allowDynamicChannels = false;
  protected readonly maxDynamicChannels = 64;

  /** The state a channel starts in. Overridable because `ensureChannel` also builds channels. */
  protected buildDefaultChannelState(n: number): ChannelState {
    return blankChannel(String(n), { deviceType: this.defaultDeviceType });
  }

  /** Initialise (or reset) channel states to their offline defaults. */
  protected initChannelStates(count: number): void {
    this.clearMuteSources();
    this.channelStates.clear();
    for (let n = 1; n <= count; n++) {
      this.channelStates.set(n, this.buildDefaultChannelState(n));
    }
  }

  /** Return true if channel `ch` exists, creating it on demand when dynamic
   *  channels are enabled and `ch` is within the sane cap. */
  protected ensureChannel(ch: number): boolean {
    if (this.channelStates.has(ch)) return true;
    if (!this.allowDynamicChannels || ch < 1 || ch > this.maxDynamicChannels) return false;
    this.channelStates.set(ch, this.buildDefaultChannelState(ch));
    return true;
  }

  /** Emit a DeviceStatus for the given channel number. */
  protected emitChannel(channelNumber: number): void {
    const state = this.channelStates.get(channelNumber);
    if (state) this.emitStatus(state);
  }

  /** Emit offline status for all channels. */
  protected markAllChannelsOffline(): void {
    this.offlineAll(this.channelStates.values());
  }

  // Networking

  private parseCfg(raw: Record<string, unknown>): ShureConfig {
    const host = typeof raw.host === "string" ? raw.host.trim() : "";
    const port =
      typeof raw.port === "number" && raw.port > 0 ? Math.floor(raw.port) : 2202;
    const channels =
      typeof raw.channels === "number" && raw.channels > 0
        ? Math.floor(raw.channels)
        : this.defaultChannels;
    const meterRateMs =
      typeof raw.meterRateMs === "number" && raw.meterRateMs >= 0
        ? Math.floor(raw.meterRateMs)
        : 1000;
    return { host, port, channels, meterRateMs };
  }

  private async openSocket(): Promise<void> {
    if (!this.cfg.host) {
      this.reportFailure("no host", "no address is set; not connecting until one is", NO_ADDRESS);
      this.setState("error");
      return;
    }

    this.setState("connecting");
    // Log the connect attempt only at the start of an outage (attempts === 0) so a
    // device off all week doesn't spam the log every retry cycle.
    if (this.reconnectAttempts === 0) console.log(`[shure:${this.id}] connecting to ${this.cfg.host}:${this.cfg.port}`);

    const socket = new net.Socket();
    this.socket = socket;
    this.receiveBuffer = "";
    this.resyncing = false;
    this.rejectionLogged = false;

    socket.setEncoding("utf8");
    socket.setKeepAlive(true, 10_000);
    socket.setTimeout(CONNECT_TIMEOUT_MS);

    socket.on("connect", () => {
      console.log(`[shure:${this.id}] connected to ${this.cfg.host}:${this.cfg.port}`);
      socket.setTimeout(0); // disable connect timeout after connected
      this.reconnectAttempts = 0; // reset back-off on a successful connect
      this.setState("connected");
      this.startHeartbeat();
      this.onConnected();
    });

    socket.on("data", (chunk: string) => {
      this.handleData(chunk);
    });

    socket.on("timeout", () => {
      this.reportFailure("timeout", "socket timeout", unreachable("receiver"));
      this.setState("error");
      socket.destroy();
    });

    socket.on("error", (err) => {
      this.reportFailure(`error ${(err as NodeJS.ErrnoException).code ?? err.message}`, `socket error: ${scrubCause(err.message)}`, unreachable("receiver"));
      this.setState("error");
      // Tear down so 'close' fires and we reconnect with back-off, rather than
      // leaving a half-open socket lingering.
      socket.destroy();
    });

    socket.on("close", () => {
      if (this.reconnectAttempts === 0) console.log(`[shure:${this.id}] socket closed`);
      // Every timer of this link — the heartbeat and anything a driver added,
      // such as the charger's bay poll. A queued retry is not one of them.
      this.stopLinkTimers();
      this.markAllChannelsOffline();
      // A close that follows a failure keeps the error and its reason; the
      // retry's "connecting" is what replaces it.
      if (this.getConnectionState() !== "error") this.setState("disconnected");
      this.settleChecks(this.getConnectionFailure() ?? unreachable("receiver"));
      if (this.enabled) {
        this.scheduleReconnect();
      }
    });

    socket.connect(this.cfg.port, this.cfg.host);
  }

  private handleData(chunk: string): void {
    this.reportWorking();
    this.settleChecks(null);
    this.receiveBuffer += chunk;

    // Messages are delimited by `>`. Split on it; last segment is a partial frame.
    const segments = this.receiveBuffer.split(">");
    // Keep the final incomplete segment in the buffer.
    this.receiveBuffer = segments.pop() ?? "";

    // The first `>` after an overflow closes the dropped run: what precedes it is that
    // run's tail, not a frame.
    if (this.resyncing && segments.length > 0) {
      segments.shift();
      this.resyncing = false;
    }

    // Complete frames are drained first, so the cap bounds one unterminated run,
    // never a burst of whole frames.
    if (this.receiveBuffer.length > SHURE_MAX_RECEIVE_BUFFER) {
      if (!this.resyncing) {
        console.warn(
          `[shure:${this.id}] receive buffer passed ${SHURE_MAX_RECEIVE_BUFFER} characters with no frame end; ` +
            "dropping it and resuming at the next frame",
        );
      }
      this.resyncing = true;
      this.receiveBuffer = "";
    }

    for (const segment of segments) {
      // Strip leading `<` and any surrounding whitespace.
      const cleaned = segment.replace(/^[\s<]+/, "").trim();
      if (!cleaned) continue;
      // SHURE_DEBUG=1 logs every raw frame exactly as the device sent it.
      if (process.env.SHURE_DEBUG) {
        console.log(`[shure:${this.id}] RAW < ${cleaned} >`);
      }
      this.parseMessage(cleaned);
    }
  }

  private parseMessage(raw: string): void {
    const tokens = raw.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return;

    const type = tokens[0].toUpperCase();

    if (type === "SAMPLE") {
      // Format: SAMPLE {ch} ...
      const ch = parseInt(tokens[1] ?? "", 10);
      if (Number.isNaN(ch) || ch < 1) {
        console.debug(`[shure:${this.id}] SAMPLE — unrecognized channel token: ${tokens[1]}`);
        return;
      }
      if (!this.ensureChannel(ch)) {
        console.debug(`[shure:${this.id}] SAMPLE ch ${ch} outside configured range`);
        return;
      }
      this.handleSample(ch, tokens);
      return;
    }

    if (type === "REP" || type === "REPORT") {
      // Format: REP {ch} {FIELD} {value...}  OR  REP {FIELD} {value...} (device-level)
      if (tokens.length < 3) {
        // `< REP ERR >` is the device refusing a command, not a torn frame. Reported once per connection.
        if ((tokens[1] ?? "").toUpperCase() === "ERR") {
          if (!this.rejectionLogged) {
            this.rejectionLogged = true;
            console.warn(
              `[shure:${this.id}] device answered < REP ERR > — it does not support a command this driver sent (heartbeat is "${this.heartbeatCommand()}")`,
            );
          }
          return;
        }
        console.debug(`[shure:${this.id}] short REP message: ${raw}`);
        return;
      }
      const secondToken = tokens[1];
      const chNum = parseInt(secondToken, 10);
      if (!Number.isNaN(chNum)) {
        // Channel-level: REP {ch} {FIELD} {value...}
        if (!this.ensureChannel(chNum)) {
          console.debug(`[shure:${this.id}] REP ch ${chNum} outside configured range`);
          return;
        }
        const field = tokens[2].toUpperCase();
        const rest = tokens.slice(3);
        this.handleReport(chNum, field, rest);
      } else {
        // Device-level: REP {FIELD} {value...}
        const field = tokens[1].toUpperCase();
        const rest = tokens.slice(2);
        this.handleReport(0, field, rest);
      }
      return;
    }

    console.debug(`[shure:${this.id}] unrecognized message type: ${type}`);
  }

  private scheduleReconnect(): void {
    if (this.reconnectPending) return;
    const raw = RECONNECT_BASE_MS * 2 ** Math.min(this.reconnectAttempts, 20);
    this.reconnectAttempts++;
    this.queueReconnect(raw, () => {
      if (this.enabled) {
        this.initChannelStates(this.cfg.channels);
        void this.openSocket();
      }
    });
  }

  /**
   * A read-only command the device answers, sent every 60s to prove the socket
   * is alive. Overridable: a charger has no METER_RATE and answers `< REP ERR >`.
   */
  protected heartbeatCommand(): string {
    return "GET 1 METER_RATE";
  }

  private startHeartbeat(): void {
    this.every("heartbeat", HEARTBEAT_INTERVAL_MS, () => this.send(this.heartbeatCommand()));
  }

  private destroySocket(): void {
    if (this.socket) {
      // Remove only the handlers installed here so Node keeps its own listeners.
      // Leave an error sink until destroy settles so a late error cannot reconnect or go unhandled.
      for (const event of ["connect", "data", "timeout", "error", "close"] as const) {
        this.socket.removeAllListeners(event);
      }
      this.socket.destroy();
      this.socket = null;
    }
    this.receiveBuffer = "";
    this.resyncing = false;
  }
}

// Utilities for subclasses

/** Parse an integer; returns NaN on failure. */
export function safeInt(s: string | undefined): number {
  if (s === undefined) return NaN;
  const n = parseInt(s, 10);
  return n;
}

/** Field width sets where the reserved sentinel block starts. */
const SENTINEL_BLOCK = 8;
const FIELD_TOP: Record<ShureFieldWidth, number> = { 8: 0xff, 16: 0xffff };

/** The width determines the start of the sentinel range. */
export type ShureFieldWidth = 8 | 16;

/**
 * Read one numeric Shure field, or null if the device is not answering.
 * `min`/`max` are the field's plausible range, applied after the marker check:
 * out of range is a dash, never a clamp.
 */
export function shureNumber(
  value: string | undefined,
  opts: { width: ShureFieldWidth; min?: number; max?: number },
): number | null {
  const n = safeInt(value);
  if (Number.isNaN(n)) return null;
  if (n >= FIELD_TOP[opts.width] - (SENTINEL_BLOCK - 1)) return null;
  if (opts.min !== undefined && n < opts.min) return null;
  if (opts.max !== undefined && n > opts.max) return null;
  return n;
}

/**
 * Battery runtime remaining in whole minutes from a Shure runtime field
 * (TX_BATT_MINS, BATT_RUN_TIME, BATT_TIME_TO_FULL share one 16-bit encoding
 * whose top is markers).
 */
export function batteryMinutesFrom(value: string | undefined): number | null {
  return shureNumber(value, { width: 16, min: 0 });
}

// Re-exported so the Shure drivers can keep importing clamp from their base.
import { clamp } from "../../services/clamp.js";
export { clamp };

/** Map minDb to 0 and maxDb to 1, clamping each endpoint. */
export function normalisedDb(db: number, minDb: number, maxDb: number): number {
  if (maxDb <= minDb) return 0;
  return clamp((db - minDb) / (maxDb - minDb), 0, 1);
}

/** Convert RF level in dBm to a 0-5 bar count. */
export function rfBarsFromDbm(dbm: number): number {
  if (dbm >= -25) return 5;
  if (dbm >= -70) return 4;
  if (dbm >= -77) return 3;
  if (dbm >= -83) return 2;
  if (dbm >= -90) return 1;
  return 0;
}

/**
 * `AUDIO_MUTE` / `TX_MUTE_STATUS`: ON = muted, OFF = open, UNKN = no answer.
 * Not merged with muteModeMute below: the same word means the opposite there.
 */
export function onOffMute(value: string): boolean | null {
  const v = value.trim().toUpperCase();
  if (v === "ON") return true;
  if (v === "OFF") return false;
  return null;
}

/** `TX_MUTE_MODE_STATUS`: MUTE = muted, ON = audio OPEN, UNKNOWN = no answer. */
export function muteModeMute(value: string): boolean | null {
  const v = value.trim().toUpperCase();
  if (v === "MUTE" || v === "MUTED") return true;
  if (v === "ON") return false;
  return null;
}

export function stripBraces(s: string): string {
  return s.replace(/^\{/, "").replace(/\}$/, "").trim();
}

/** Format a Shure frequency value (kHz, e.g. "524350" or AD4Q's 7-digit
 *  "0543125") to `NNN.NNN MHz`. Parses as an integer in kHz so it's robust to
 *  leading zeros and field width differing across models. */
export function formatFrequency(raw: string): string | null {
  const khz = parseInt(raw, 10);
  if (Number.isNaN(khz) || khz <= 0) return null;
  return `${(khz / 1000).toFixed(3)} MHz`;
}
