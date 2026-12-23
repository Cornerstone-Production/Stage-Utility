// Linked transmitters report TX_ fields. Ignore SLOT_ fields for docked charger batteries.

import type { ChannelState } from "./device-provider-base.js";
import {
  ShureBaseProvider,
  clamp,
  normalisedDb,
  rfBarsFromDbm,
  safeInt,
  shureNumber,
} from "./shure-base.js";

export class ShureAxient extends ShureBaseProvider {
  readonly id = "shure-axient";
  readonly label = "Shure Axient Digital";

  protected readonly defaultChannels = 4;
  protected readonly defaultDeviceType = "receiver" as const;

  protected override readonly nameMax = 31;

  protected override handleReport(channel: number, token: string, rest: string[]): void {
    // Unwrap SLOT reports because AD4Q places transmitter fields inside the slot envelope.
    if (channel !== 0 && token === "SLOT") {
      const slotField = (rest[1] ?? "").toUpperCase();
      if (!slotField) return;
      token = slotField;
      rest = rest.slice(2);
    }
    super.handleReport(channel, token, rest);
  }

  protected override reportField(channel: number, token: string, value: string, state: ChannelState): boolean {
    switch (token) {
      case "BATT_BARS":
      case "TX_BATT_BARS":
        this.batteryFromBars(state, value);
        return true;

      case "TX_TYPE":
      case "TX_MODEL": {
        if (value === "UNKNOWN" || value === "UNKN") {
          state.online = false;
          console.log(`[shure:${this.id}] ch${channel} TX absent (${token}=${value})`);
        } else {
          state.online = true;
        }
        return true;
      }

      case "TX_AVAILABLE": {
        // STANDARD/ENHANCED/HIGH/etc = a TX is linked; UNKNOWN/NONE = none.
        const v = value.toUpperCase();
        state.online = v !== "UNKNOWN" && v !== "NONE" && v !== "";
        return true;
      }

      case "TX_BATT_CHARGE_PERCENT": {
        const charge = shureNumber(value, { width: 8, min: 0, max: 100 });
        state.battery = charge; // null = unknown / no TX
        if (charge !== null) state.online = true;
        return true;
      }

      default:
        return false;
    }
  }

  // SAMPLE[3] is CHAN_QUALITY, delivered only as metering.
  // SAMPLE[8] and [10] are RF bar values.
  // SAMPLE[9] and [11] are RSSI with a 120 dB offset.
  // SAMPLE[6] is audio with a 120 dB offset.

  protected handleSample(channel: number, tokens: string[]): void {
    const state = this.channelStates.get(channel);
    if (!state) return;

    // SLOT-level metering: `SAMPLE {ch} SLOT {n} ALL ...` — everything from "ALL"
    // onward shifts right by two tokens vs. the channel-level `SAMPLE {ch} ALL ...`.
    const off = (tokens[2] ?? "").toUpperCase() === "SLOT" ? 2 : 0;

    state.quality = shureNumber(tokens[3 + off], { width: 8, min: 0, max: 5 });

    const bmA = safeInt(tokens[8 + off]);
    const rfARaw = safeInt(tokens[9 + off]);
    const bmB = safeInt(tokens[10 + off]);
    const rfBRaw = safeInt(tokens[11 + off]);
    const audioRaw = safeInt(tokens[6 + off]);

    if (!Number.isNaN(bmA) && !Number.isNaN(bmB)) {
      // bmA/bmB are bar-meter values 0–5 from the device.
      state.rfBars = clamp(Math.max(bmA, bmB), 0, 5);
    }

    if (!Number.isNaN(rfARaw) && !Number.isNaN(rfBRaw)) {
      const dbmA = rfARaw - 120;
      const dbmB = rfBRaw - 120;
      const bestDbm = Math.max(dbmA, dbmB);
      state.rfLevelDbm = bestDbm;
      // Derive bars from dBm as a cross-check fallback if bm values were NaN.
      if (state.rfBars === null) {
        state.rfBars = rfBarsFromDbm(bestDbm);
      }
    }

    if (!Number.isNaN(audioRaw)) {
      // tokens[6] - 120 gives audio dB; range approximately -120..0 dB.
      const audioDb = audioRaw - 120;
      state.audioLevel = normalisedDb(audioDb, -60, 0);
    }

    this.emitChannel(channel);
  }
}
