// shure-ulxd.ts — DeviceProvider for Shure ULX-D wireless receivers.
// Protocol: ASCII-over-TCP on port 2202 (Shure control protocol, ULX family).
// Init: GET 0 ALL, then SET 0 METER_RATE 1000 (1 s metering intervals).

import type { ChannelState } from "./device-provider-base.js";
import {
  ShureBaseProvider,
  normalisedDb,
  rfBarsFromDbm,
  safeInt,
} from "./shure-base.js";

export class ShureUlxd extends ShureBaseProvider {
  readonly id = "shure-ulxd";
  readonly label = "Shure ULX-D";

  protected readonly defaultChannels = 4;
  protected readonly defaultDeviceType = "receiver" as const;


  protected override reportField(channel: number, token: string, value: string, state: ChannelState): boolean {
    switch (token) {
      case "BATT_BARS":
        this.batteryFromBars(state, value);
        console.debug(`[shure:${this.id}] ch${channel} BATT_BARS: ${value}`);
        return true;

      case "TX_TYPE":
      case "TX_MODEL":
        if (value === "UNKNOWN" || value === "UNKN") {
          state.online = false;
          console.log(`[shure:${this.id}] ch${channel} TX absent (${token}=${value})`);
        }
        return true;

      default:
        return false;
    }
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
