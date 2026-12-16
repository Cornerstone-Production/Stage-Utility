// Linked transmitters report TX_ fields. Ignore SLOT_ fields for docked charger batteries.

import {
  ShureBaseProvider,
  clamp,
  normalisedDb,
  rfBarsFromDbm,
  safeInt,
  shureNumber,
  stripBraces,
} from "./shure-base.js";

export class ShureAxient extends ShureBaseProvider {
  readonly id = "shure-axient";
  readonly label = "Shure Axient Digital";

  protected readonly defaultChannels = 4;
  protected readonly defaultDeviceType = "receiver" as const;

  // ── Init commands ─────────────────────────────────────────────────────────

  protected onConnected(): void {
    console.log(`[shure:${this.id}] sending init commands`);
    this.send("GET 0 ALL");
    this.send(`SET 0 METER_RATE ${this.meterRateMs}`);
  }

  // ── REP / REPORT messages ─────────────────────────────────────────────────

  protected handleReport(channel: number, token: string, rest: string[]): void {
    if (channel === 0) {
      console.debug(`[shure:${this.id}] device-level REP: ${token} ${rest.join(" ")}`);
      return;
    }

    // Unwrap SLOT reports because AD4Q places transmitter fields inside the slot envelope.
    if (token === "SLOT") {
      const slotNum = rest[0];
      const slotField = (rest[1] ?? "").toUpperCase();
      const slotRest = rest.slice(2);
      console.debug(
        `[shure:${this.id}] ch${channel} SLOT ${slotNum} ${slotField} ${slotRest.join(" ")}`,
      );
      if (!slotField) return;
      token = slotField;
      rest = slotRest;
    }

    const state = this.channelStates.get(channel);
    if (!state) return;

    const value = rest.join(" ");

    switch (token) {
      case "CHAN_NAME": {
        const name = stripBraces(value).slice(0, 31) || null;
        if (name === state.name) break;
        state.name = name;
        console.log(`[shure:${this.id}] ch${channel} name: ${state.name ?? "(none)"}`);
        break;
      }

      case "BATT_BARS": {
        // 0–5 bars in a byte field; the top of the byte is "no transmitter".
        const bars = shureNumber(value, { width: 8, min: 0, max: 5 });
        if (bars === null) {
          state.battery = null;
          state.online = false;
        } else {
          if (state.battery === null) state.battery = bars * 20;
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
        } else {
          state.online = true;
        }
        break;
      }

      case "TX_AVAILABLE": {
        // STANDARD/ENHANCED/HIGH/etc = a TX is linked; UNKNOWN/NONE = none.
        const v = value.toUpperCase();
        state.online = v !== "UNKNOWN" && v !== "NONE" && v !== "";
        console.debug(`[shure:${this.id}] ch${channel} TX_AVAILABLE: ${value}`);
        break;
      }

      case "TX_BATT_CHARGE_PERCENT": {
        const charge = shureNumber(value, { width: 8, min: 0, max: 100 });
        state.battery = charge; // null = unknown / no TX
        if (charge !== null) state.online = true;
        console.debug(`[shure:${this.id}] ch${channel} TX_BATT_CHARGE_PERCENT: ${value}`);
        break;
      }

      case "TX_BATT_BARS": {
        const bars = shureNumber(value, { width: 8, min: 0, max: 5 });
        if (bars === null) {
          state.battery = null;
          state.online = false;
        } else {
          if (state.battery === null) state.battery = bars * 20;
          state.online = true;
        }
        console.debug(`[shure:${this.id}] ch${channel} TX_BATT_BARS: ${value}`);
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

    console.debug(
      `[shure:${this.id}] ch${channel} SAMPLE rfDbm=${state.rfLevelDbm} rfBars=${state.rfBars} qual=${state.quality ?? "?"} audio=${state.audioLevel?.toFixed(2)}`,
    );

    this.emitChannel(channel);
  }
}
