// shure-base.ts â Abstract base class for Shure ASCII-over-TCP wireless providers.
// Protocol: messages are framed as `< PAYLOAD >` over a persistent TCP connection.
// Framing: accumulate in a string buffer; split on `>`; for each segment strip
// leading `<` / whitespace and trim; tokenise by spaces. Ignore partial/empty.

import * as net from "net";
import type { DeviceChannel, DeviceProvider } from "../../types/devices.js";
import { DeviceProviderBase, blankChannel, type ChannelState } from "./device-provider-base.js";
import { scrub, scrubError } from "../../services/scrub.js";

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
// Connect-phase inactivity timeout (ms) â fail fast on a wrong/unreachable IP.
const CONNECT_TIMEOUT_MS = 10_000;
// Heartbeat interval in ms. 60s (was 30s) â TCP keep-alive is already enabled at
// the socket level (setKeepAlive), so this app-level probe only needs to be a
// slow backstop; halving it trims idle command chatter to each receiver.
const HEARTBEAT_INTERVAL_MS = 60_000;
/**
 * Most characters held while waiting for a frame's closing `>`.
 *
 * A real frame is under a few hundred characters; a `GET 0 ALL` dump arrives as
 * many frames, not one. Without a cap, a peer on 2202 streaming bytes with no `>`
 * grew the buffer for as long as the socket stayed up and re-split all of it on
 * every chunk. sse-reader.ts caps every SSE consumer the same way.
 */
export const SHURE_MAX_RECEIVE_BUFFER = 64 * 1024;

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
  private cfg: ShureConfig = { host: "", port: 2202, channels: 1, meterRateMs: 1000 };

  /** Metering interval (ms) for this connection â set from config on connect. */
  protected get meterRateMs(): number {
    return this.cfg.meterRateMs;
  }

  // Per-channel state, keyed by channel number (1-based).
  protected channelStates = new Map<number, ChannelState>();

  // ââ DeviceProvider interface ââââââââââââââââââââââââââââââââââââââââââââââ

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

  // ââ Subclass hooks ââââââââââââââââââââââââââââââââââââââââââââââââââââââââ

  /** Called once the socket is connected. Subclasses send init/metering commands here. */
  protected abstract onConnected(): void;

  /** Handle a REP/REPORT message for a channel or device.
   *  @param channel  Channel number (1-based), or 0 for device-level.
   *  @param token    The specific field name (e.g. CHAN_NAME, BATT_BARS).
   *  @param rest     Remaining tokens after the field name.
   */
  protected abstract handleReport(channel: number, token: string, rest: string[]): void;

  /** Handle a SAMPLE message for a channel.
   *  @param channel  Channel number (1-based).
   *  @param tokens   Full token array (including SAMPLE and channel tokens).
   */
  protected abstract handleSample(channel: number, tokens: string[]): void;

  /**
   * The report tokens every Shure receiver family answers identically.
   *
   * BATT_CHARGE, the runtime pair and FREQUENCY were written out per driver, and
   * the runtime pair was added to BOTH in the same release -- the shape this repo
   * gets bitten by, caught the second time rather than the fifth. Call this from
   * a driver's `default:` before it logs an unrecognised field; anything family
   * -specific (BATT_BARS thresholds, CHAN_NAME lengths, what a TX_MODEL implies)
   * stays in the driver, where the difference is visible.
   *
   * Both spellings of the runtime token are accepted here rather than in each
   * driver: TX_BATT_MINS is what an AD4Q sends, BATT_RUN_TIME is the name in
   * Shure's docs and what ULX-D uses, and a mixed rack is not the place to
   * discover which spelling a given receiver picked.
   *
   * @returns whether the token was handled.
   */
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

      // ── Mute ────────────────────────────────────────────────────────────────
      // Here rather than per driver because both families send it and NEITHER
      // driver was reading a token its gear sends. The Axient driver handled
      // `MUTE_MODE_STATUS` and an AD4 sends `TX_MUTE_MODE_STATUS`; the ULX-D
      // driver handled `MUTE_STATUS` and a ULX-D sends `AUDIO_MUTE` /
      // `TX_MUTE_STATUS`. Both logged the value and stored nothing anyway, so a
      // muted pack drew five bars and a full battery and looked perfect.
      //
      // Polarity is PER TOKEN and cannot be a shared word list: `AUDIO_MUTE ON`
      // means muted, and `TX_MUTE_MODE_STATUS ON` means the audio is OPEN (that
      // one says MUTE when it is muted). Getting this backwards is worse than not
      // shipping it — every unmuted pack on the wall would read MUTED.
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

      // The physical button and the talk switch are NOT the mute state, and are
      // deliberately not mapped to it. TX_MUTE_BUTTON_STATUS is PRESSED/RELEASED
      // and on a ULXD6/8 the button can be momentary or latching, so PRESSED does
      // not mean muted — TX_MUTE_STATUS is the real state on the same models.
      // TX_TALK_SWITCH is a push-to-talk whose resting state is OFF; reading that
      // as muted would mark every pack that has one muted for the whole service.
      case "TX_MUTE_BUTTON_STATUS":
      case "TX_TALK_SWITCH": {
        console.debug(`[shure:${this.id}] ch${channel} ${token}: ${value} (not a mute state)`);
        return true;
      }

      // ── Interference ────────────────────────────────────────────────────────
      // INTERFERENCE_STATUS (NONE/DETECTED) is the AD spelling and RF_INT_DET
      // (NONE/CRITICAL) the ULX-D one. Both were handled by a console.log in the
      // Axient driver and by nothing at all in ULX-D.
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
   * Mute sources, per channel.
   *
   * A receiver-side mute (`AUDIO_MUTE`) and a transmitter-side mute
   * (`TX_MUTE_*`) are different fields that silence the same channel, and each
   * arrives on its own cadence. Writing one field from whichever landed last
   * would have a pack muted at the transmitter un-mute itself the next time
   * `AUDIO_MUTE OFF` came round, so both are remembered and `muted` is their OR.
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


  // ââ Protected helpers âââââââââââââââââââââââââââââââââââââââââââââââââââââ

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

  /** When true, REP/SAMPLE frames for a channel beyond the configured count
   *  auto-create that channel (capped at maxDynamicChannels). Chargers enable
   *  this: `GET 0 ALL` dumps every populated bay, so the bay count self-discovers
   *  regardless of the connection's "Number of Bays" setting. */
  protected allowDynamicChannels = false;
  protected readonly maxDynamicChannels = 64;

  /** The state a channel starts in. Overridable because `ensureChannel` also
   *  builds channels — a driver that only customised `initChannelStates` left
   *  every dynamically discovered channel with the plain defaults. */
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

  // ââ Private networking ââââââââââââââââââââââââââââââââââââââââââââââââââââ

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
      this.reportFailure("no host", "no address is set; not connecting until one is", "No address is set · add it under Wireless Gear");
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
      this.reportFailure("timeout", "socket timeout", "Can't reach the receiver · check its address and network");
      socket.destroy();
    });

    socket.on("error", (err) => {
      this.reportFailure(`error ${(err as NodeJS.ErrnoException).code ?? err.message}`, `socket error: ${scrub(err.message)}`, "Can't reach the receiver · check its address and network");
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
      if (this.getConnectionState() !== "disconnected") {
        this.setState("disconnected");
      }
      if (this.enabled) {
        this.scheduleReconnect();
      }
    });

    socket.connect(this.cfg.port, this.cfg.host);
  }

  private handleData(chunk: string): void {
    this.reportWorking();
    this.receiveBuffer += chunk;

    // Messages are delimited by `>`. Split on it; last segment is a partial frame.
    const segments = this.receiveBuffer.split(">");
    // Keep the final incomplete segment in the buffer.
    this.receiveBuffer = segments.pop() ?? "";

    // The first `>` after an overflow closes the run that was dropped, so what
    // precedes it is that run's tail, not a frame. Parsed, it could read as a
    // real report.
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
      // Diagnostic: with SHURE_DEBUG set, log every raw frame exactly as the
      // device sent it. This is the ground truth for aligning the parser to a
      // specific transmitter (e.g. an Axient handheld) when stats don't appear.
      // Enable with `SHURE_DEBUG=1` in the service environment.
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
        console.debug(`[shure:${this.id}] SAMPLE â unrecognized channel token: ${tokens[1]}`);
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
        // `< REP ERR >` is the device REFUSING a command, not a truncated frame.
        // It fell into the same debug line as a torn packet, so a heartbeat a
        // charger has never supported was rejected once a minute for the life of
        // the connection with nothing an operator could read. Once per
        // connection: the command repeats for ever and the first refusal says it.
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
   * A read-only command this device is known to answer, sent every 60s purely to
   * prove the socket is still alive.
   *
   * Overridable because it is not the same command on every Shure box. A charger
   * has no METER_RATE and answers `< REP ERR >`, which the parser could not read
   * and only logged at debug — so the heartbeat was a command the device refused,
   * once a minute, invisibly, for the life of the connection.
   */
  protected heartbeatCommand(): string {
    return "GET 1 METER_RATE";
  }

  private startHeartbeat(): void {
    this.every("heartbeat", HEARTBEAT_INTERVAL_MS, () => this.send(this.heartbeatCommand()));
  }

  private destroySocket(): void {
    if (this.socket) {
      // BY NAME — these five are the ones openSocket() attaches, and 'close' is
      // the one that matters: it calls scheduleReconnect(), so a deliberate
      // disconnect() would otherwise re-dial the device it was just told to let
      // go of.
      //
      // A bare removeAllListeners() also takes Node's own. A fresh net.Socket
      // ships with exactly one listener of its own — 'end', which is what half-
      // closes the writable side when the peer sends FIN — and stripping it
      // leaks the socket on any path where the peer hangs up first. It got away
      // with it only because the destroy() below follows immediately.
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

// ââ Utility helpers (exported for subclasses) âââââââââââââââââââââââââââââ

/** Parse an integer; returns NaN on failure. */
export function safeInt(s: string | undefined): number {
  if (s === undefined) return NaN;
  const n = parseInt(s, 10);
  return n;
}

/**
 * The top of a Shure numeric field is reserved for "this is not a value".
 *
 * Shure has no valid/invalid flag: a field that cannot answer sends a code at the
 * top of its own range instead. The documented ones for a 16-bit field are 65535
 * unknown, 65534 calculating and 65533 error — but they are not the whole block.
 * A live SBC220 (FW 1.4.53) answers BATT_TIME_TO_FULL with **65529** on a bay that
 * is already full, four below the lowest documented sentinel, and answers every
 * byte-wide field on a faulted bay with **254** rather than the documented 255.
 *
 * So the rule here is the field's WIDTH, not a list of codes: the top eight codes
 * of the range are markers. 0xFFF8..0xFFFF (65528..65535) for a 16-bit field,
 * 0xF8..0xFF (248..255) for a byte. Eight is the smallest power-of-two block that
 * covers every marker seen on the wire, and it costs nothing real — no field this
 * reads has a legitimate value within eight counts of the top of its range. 65528
 * minutes is forty-five days; 65528 charge cycles is sixty times a Shure pack's
 * rated life; 248 °F is a fire, and the percent and bar fields top out at 100 and
 * 5. Guess low on the boundary and a faulted bay renders "65534 cyc" and "123°C",
 * which is what it did.
 */
const SENTINEL_BLOCK = 8;
const FIELD_TOP: Record<ShureFieldWidth, number> = { 8: 0xff, 16: 0xffff };

/** How many bits wide the device's field is — which is what decides where its
 *  not-a-value markers start. */
export type ShureFieldWidth = 8 | 16;

/**
 * Read one numeric Shure field, or null if the device is not answering.
 *
 * ONE implementation on purpose. Each driver had hand-rolled its own comparison
 * against a remembered sentinel — `=== 255` here, `>= 65535` there — and the two
 * that guessed the boundary shipped a charger bay reading "65534 cyc" and "123°C"
 * on a stage display. `min`/`max` are the field's own plausible range, applied
 * after the marker check so an out-of-range reading is a dash rather than a
 * clamp: inventing 100% for a bay that reported 254 is worse than saying nothing.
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
 * Battery runtime remaining, in whole minutes, from a Shure runtime field.
 *
 * Axient calls the field TX_BATT_MINS, ULX-D calls it BATT_RUN_TIME and an SBC
 * charger calls its counterpart BATT_TIME_TO_FULL, but the encoding is identical:
 * whole minutes in a 16-bit field whose top is markers. Named separately from
 * `shureNumber` because "minutes" is the unit three drivers and the charger all
 * read, and one name for it is one place to be wrong.
 */
export function batteryMinutesFrom(value: string | undefined): number | null {
  return shureNumber(value, { width: 16, min: 0 });
}

// Re-exported, not redefined. There were three copies of clamp in this repo —
// here, in the renderer's layout-geometry, and written out longhand in thirty
// other places. The name stays exported here so the four Shure drivers that
// import it from their base do not have to change.
import { clamp } from "../../services/clamp.js";
export { clamp };

/**
 * Normalise a dB value within [minDb, maxDb] to a 0..1 float.
 * Values below minDb â 0; values at or above maxDb â 1.
 */
export function normalisedDb(db: number, minDb: number, maxDb: number): number {
  if (maxDb <= minDb) return 0;
  return clamp((db - minDb) / (maxDb - minDb), 0, 1);
}

/** Convert RF level in dBm to a 0â5 bar count. */
export function rfBarsFromDbm(dbm: number): number {
  if (dbm >= -25) return 5;
  if (dbm >= -70) return 4;
  if (dbm >= -77) return 3;
  if (dbm >= -83) return 2;
  if (dbm >= -90) return 1;
  return 0;
}

/** Strip Shure name braces: `{Name}` â `Name`. */
/**
 * `AUDIO_MUTE` / `TX_MUTE_STATUS`: ON = muted, OFF = open, UNKN = no answer.
 *
 * Deliberately NOT merged with muteModeMute below into one word list: the same
 * word means the opposite thing on the other token, and one shared list is how
 * that gets missed. Verified against Shure's own command-string references for
 * AD4 and ULX-D.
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
