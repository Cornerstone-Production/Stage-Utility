
import type { ChannelState } from "./device-provider-base.js";
import { ShureBaseProvider, batteryMinutesFrom, shureNumber, stripBraces } from "./shure-base.js";

export class ShureCharger extends ShureBaseProvider {
  readonly id = "shure-charger";
  readonly label = "Shure SBC Charger";

  protected readonly defaultChannels = 8;
  protected readonly defaultDeviceType = "charger" as const;
  // `GET 0 ALL` dumps every populated bay, so let bays self-discover even if the
  // connection's "Number of Bays" was set too low (e.g. 4 linked units = bays
  // 1–8 over one IP). Capped by maxDynamicChannels in the base.
  protected override allowDynamicChannels = true;

  // Poll because chargers change slowly and can omit spontaneous reports.
  private static readonly POLL_MS = 30_000;

  /** The unit's own name (DEVICE_ID), e.g. "RF: 5-8". Device-level, so it is held
   *  here and applied to each bay — it arrives once per dump, before or after the
   *  bays depending on frame order, and a bay discovered later still needs it. */
  private deviceId: string | null = null;
  /** Per-bay BATT_STATE and BATT_ERROR. A bay is faulted if EITHER says so, and
   *  the two arrive in separate frames, so the fault is derived from both rather
   *  than written by whichever landed last. */
  private bayState = new Map<number, string>();
  private bayError = new Map<number, number>();
  /**
   * Faults already LOGGED, per bay, so a charger left with a dead pack in it does
   * not reprint the same line every poll for a week.
   *
   * A bay absent from this map has no fault on the record — which is not the same
   * as "healthy and previously faulted", and conflating the two is what made a
   * healthy charger announce a clearance for all eight bays on every connect.
   * Only ever holds real fault strings; a clearance DELETES rather than storing
   * an empty one.
   */
  private loggedFaults = new Map<number, string>();

  /** The last STORAGE_MODE actually logged, or null for "not said yet on this
   *  connection". The charger re-reports the field on every dump. */
  private loggedStorageMode: boolean | null = null;

  protected initChannelStates(count: number): void {
    this.bayState.clear();
    this.bayError.clear();
    this.loggedFaults.clear();
    // A fresh connection states the mode once. Cleared alongside the faults
    // because both are "what this connection has already said".
    this.loggedStorageMode = null;
    super.initChannelStates(count);
  }

  /** A bay starts named after the unit, not after its index. Overridden HERE
   *  rather than in a loop inside initChannelStates because `GET 0 ALL` dumps
   *  bays past the configured count and those are built by `ensureChannel` — a
   *  per-bay loop misses exactly the bays that self-discover. (RF, audio and
   *  frequency need no clearing: `blankChannel` already leaves them null, and
   *  `defaultDeviceType` already makes this a charger.) */
  protected override buildDefaultChannelState(n: number): ChannelState {
    const state = super.buildDefaultChannelState(n);
    this.applyDeviceId(n, state);
    return state;
  }

  /** The charger rejects GET 0 <field>, so heartbeat uses the device-level DEVICE_ID. */
  protected override heartbeatCommand(): string {
    return "GET DEVICE_ID";
  }

  protected onConnected(): void {
    console.log(`[shure:${this.id}] sending init commands`);
    this.pollAllBays();
    // Owned by the base class, which stops it when the socket closes and on
    // disconnect() (see shure-charger-interval.test.ts).
    this.every("bay-poll", ShureCharger.POLL_MS, () => this.pollAllBays());
  }

  private pollAllBays(): void {
    // One command dumps every field for all bays (+ device info). Confirmed
    // against a live SBC220 (FW 1.4.53): per-bay BATT_DETECTED/CHARGE/STATE/
    // CYCLE/HEALTH/TEMP_F, device-level MODEL/FW_VER/DEVICE_ID.
    this.send("GET 0 ALL");
  }

  protected handleReport(channel: number, token: string, rest: string[]): void {
    if (channel === 0) {
      this.handleDeviceReport(token, rest.join(" "));
      return;
    }
    const state = this.channelStates.get(channel);
    if (!state) return;
    const value = rest.join(" ");

    switch (token) {
      // Occupancy: a battery is docked in the bay. Clears stale readings when removed.
      case "BATT_DETECTED": {
        const present = stripBraces(value).toUpperCase() === "YES";
        state.online = present;
        if (!present) this.clearBay(channel, state);
        break;
      }

      // 255 marks empty and 254 marks faulted. Neither is a charge percentage.
      case "BATT_CHARGE": {
        state.battery = shureNumber(value, { width: 8, min: 0, max: 100 });
        break;
      }

      // NO_BATT means empty. A faulted bay still reports DETECTED YES.
      case "BATT_STATE": {
        const v = stripBraces(value).toUpperCase();
        this.bayState.set(channel, v);
        if (v === "NO_BATT") {
          state.online = false;
          this.clearBay(channel, state);
        } else {
          state.charging = v === "CHARGING";
          this.applyFault(channel, state);
        }
        break;
      }

      // Charge cycles (zero-padded e.g. "00569"), a 16-bit field. An empty bay
      // answers 65535 and a faulted one 65534 — the old guard here was `>= 65535`,
      // so a faulted bay rendered "65534 cyc" on every display with cycles on.
      case "BATT_CYCLE": {
        state.cycles = shureNumber(value, { width: 16, min: 0 });
        break;
      }

      // State-of-health percent (byte; 255 empty, 254 faulted).
      case "BATT_HEALTH": {
        state.health = shureNumber(value, { width: 8, min: 0, max: 100 });
        break;
      }

      // Read BATT_TEMP_F because the tested firmware reports the wrong BATT_TEMP_C.
      case "BATT_TEMP_F": {
        const f = shureNumber(value, { width: 8, min: -40, max: 200 });
        state.tempC = f === null ? null : Math.round(((f - 32) * 5) / 9);
        break;
      }

      // Full, empty and faulted bays report no time to full.
      case "BATT_TIME_TO_FULL": {
        state.timeToFullMinutes = batteryMinutesFrom(value);
        break;
      }

      case "BATT_ERROR": {
        this.bayError.set(channel, shureNumber(value, { width: 8, min: 0 }) ?? 0);
        this.applyFault(channel, state);
        break;
      }

      default:
        break;
    }

    this.emitChannel(channel);
  }

  private handleDeviceReport(token: string, raw: string): void {
    const value = stripBraces(raw);
    switch (token) {
      // Storage mode charges to about 40% and stops. Without it on screen an
      // operator sees 40% and no charging indicator and nothing to explain it.
      case "STORAGE_MODE": {
        const on = value.toUpperCase() === "ON";
        for (const [n, state] of this.channelStates) {
          state.storageMode = on;
          this.emitChannel(n);
        }
        if (on !== this.loggedStorageMode) {
          this.loggedStorageMode = on;
          console.log(`[shure:${this.id}] storage mode ${on ? "ON — bays charge to ~40% and stop" : "off"}`);
        }
        break;
      }

      case "DEVICE_ID": {
        const id = value || null;
        if (id === this.deviceId) break;
        this.deviceId = id;
        for (const [n, state] of this.channelStates) {
          this.applyDeviceId(n, state);
          this.emitChannel(n);
        }
        console.log(`[shure:${this.id}] device id: ${id ?? "(none)"}`);
        break;
      }

      default:
        console.debug(`[shure:${this.id}] device-level REP: ${token} ${raw}`);
        break;
    }
  }

  /** Name a bay after the unit the operator named, not after its index. */
  private applyDeviceId(bay: number, state: ChannelState): void {
    state.name = this.deviceId ? `${this.deviceId} · Bay ${bay}` : null;
  }

  /** STATE and ERROR arrive in separate frames, so derive fault from both and log changes only. */
  private applyFault(bay: number, state: ChannelState): void {
    const code = this.bayError.get(bay) ?? 0;
    const faulted = code > 0 || this.bayState.get(bay) === "ERROR";
    const fault = !faulted ? null : code > 0 ? `Error ${String(code).padStart(3, "0")}` : "Error";
    state.fault = fault;

    const previous = this.loggedFaults.get(bay) ?? null;
    if (fault === previous) return;

    if (!fault) {
      // Log a fault clearing only if a fault was previously logged.
      if (previous === null) return;
      this.loggedFaults.delete(bay);
      console.log(`[shure:${this.id}] bay ${bay} fault cleared`);
      return;
    }

    this.loggedFaults.set(bay, fault);
    // Wait for BATT_ERROR to add detail after BATT_STATE ERROR.
    if (previous === "Error") return;
    console.warn(`[shure:${this.id}] bay ${bay} faulted: ${fault} (state ${this.bayState.get(bay) ?? "?"})`);
  }

  private clearBay(bay: number, state: ChannelState): void {
    state.battery = null;
    state.charging = null;
    state.cycles = null;
    state.health = null;
    state.tempC = null;
    state.timeToFullMinutes = null;
    state.fault = null;
    this.bayError.delete(bay);
    this.loggedFaults.delete(bay);
  }

  // Chargers don't send SAMPLE metering frames.
  protected handleSample(channel: number, _tokens: string[]): void {
    console.debug(`[shure:${this.id}] ch${channel} unexpected SAMPLE — ignoring (charger)`);
  }
}
