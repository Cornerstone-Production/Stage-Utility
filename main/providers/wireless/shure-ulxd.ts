// shure-ulxd.ts — DeviceProvider for Shure ULX-D wireless receivers.
// Protocol: ASCII-over-TCP on port 2202 (Shure control protocol, ULX family).
// Init: GET 0 ALL, then SET 0 METER_RATE 1000 (1 s metering intervals).

import {
  ShureBaseProvider,
  normalisedDb,
  rfBarsFromDbm,
  safeInt,
  shureNumber,
  stripBraces,
} from "./shure-base.js";

export class ShureUlxd extends ShureBaseProvider {
  readonly id = "shure-ulxd";
  readonly label = "Shure ULX-D";

  protected readonly defaultChannels = 4;
  protected readonly defaultDeviceType = "receiver" as const;


  protected onConnected(): void {
    console.log(`[shure:${this.id}] sending init commands`);
    this.send("GET 0 ALL");
    this.send(`SET 0 METER_RATE ${this.meterRateMs}`);
  }


  protected handleReport(channel: number, token: string, rest: string[]): void {
    if (channel === 0) {
      // Device-level reports — nothing to persist at channel level.
      console.debug(`[shure:${this.id}] device-level REP: ${token} ${rest.join(" ")}`);
      return;
    }

    const state = this.channelStates.get(channel);
    if (!state) return;

    const value = rest.join(" ");

    switch (token) {
      case "CHAN_NAME": {
        const name = stripBraces(value) || null;
        if (name === state.name) break;
        state.name = name;
        console.log(`[shure:${this.id}] ch${channel} name: ${state.name ?? "(none)"}`);
        break;
      }

      case "BATT_BARS": {
        // The top of the byte marks no transmitter.
        const bars = shureNumber(value, { width: 8, min: 0, max: 5 });
        if (bars === null) {
          state.battery = null;
          state.online = false;
        } else {
          state.battery = state.battery ?? bars * 20; // fallback if no BATT_CHARGE
          state.online = true;
        }
        console.debug(`[shure:${this.id}] ch${channel} BATT_BARS: ${value}`);
        break;
      }


      case "TX_TYPE":
      case "TX_MODEL": {
        if (value === "UNKNOWN" || value === "UNKN") {
          state.online = false;
          console.log(`[shure:${this.id}] ch${channel} TX absent (${token}=${value})`);
        }
        break;
      }

      default:
        // The tokens every family answers the same way live on the base. Only
        // what neither the switch above nor that handler claims is unrecognised.
        if (!this.handleCommonReport(channel, token, value, state)) {
          console.debug(`[shure:${this.id}] ch${channel} unrecognized field: ${token}`);
        }
        break;
    }

    this.emitChannel(channel);
  }

  // rfRaw - 128 gives RF dBm. audioRaw - 50 gives audio dB.

  protected handleSample(channel: number, tokens: string[]): void {
    const state = this.channelStates.get(channel);
    if (!state) return;

    const rfRaw = safeInt(tokens[4]);
    const audioRaw = safeInt(tokens[5]);

    if (!Number.isNaN(rfRaw)) {
      const dbm = rfRaw - 128;
      state.rfLevelDbm = dbm;
      state.rfBars = rfBarsFromDbm(dbm);
    }

    if (!Number.isNaN(audioRaw)) {
      const audioDb = audioRaw - 50;
      state.audioLevel = normalisedDb(audioDb, -50, 0);
    }

    console.debug(
      `[shure:${this.id}] ch${channel} SAMPLE rfDbm=${state.rfLevelDbm} rfBars=${state.rfBars} audio=${state.audioLevel?.toFixed(2)}`,
    );

    this.emitChannel(channel);
  }
}
