
import type { ChannelState } from "./device-provider-base.js";
import {
  ShureBaseProvider,
  clamp,
  normalisedDb,
  safeInt,
} from "./shure-base.js";

export class ShurePsm extends ShureBaseProvider {
  readonly id = "shure-psm";
  readonly label = "Shure PSM (In-Ear)";

  protected readonly defaultChannels = 2;
  protected readonly defaultDeviceType = "iem" as const;

  protected initChannelStates(count: number): void {
    super.initChannelStates(count);
    for (let n = 1; n <= count; n++) {
      // PSM channels have no battery.
      const state = this.channelStates.get(n);
      if (state) {
        state.battery = null;
        state.rfBars = null;
        state.deviceType = "iem";
      }
    }
  }


  protected onConnected(): void {
    console.log(`[shure:${this.id}] sending init commands`);
    const count = this.channelStates.size;
    for (let ch = 1; ch <= count; ch++) {
      this.send(`GET ${ch} CHAN_NAME`);
      this.send(`GET ${ch} FREQUENCY`);
      this.send(`GET ${ch} RF_MUTE`);
      this.send(`GET ${ch} AUDIO_IN_LVL`);
      this.send(`GET ${ch} RF_TX_LEVEL`);
      this.send(`SET ${ch} METER_RATE ${this.meterRateMs}`);
    }
  }


  protected override readonly nameMax = 8;

  protected override reportField(channel: number, token: string, value: string, state: ChannelState): boolean {
    switch (token) {
      case "RF_MUTE": {
        // RF_MUTE means carrier off, independent of audio mute.
        const muted = value === "1";
        state.online = !muted;
        console.log(
          `[shure:${this.id}] ch${channel} RF_MUTE: ${muted ? "muted (offline)" : "active (online)"}`,
        );
        return true;
      }

      case "AUDIO_IN_LVL": {
        // Range -67..0 dB; normalise to 0..1.
        const db = safeInt(value);
        if (!Number.isNaN(db)) {
          state.audioLevel = normalisedDb(clamp(db, -67, 0), -67, 0);
        }
        console.debug(`[shure:${this.id}] ch${channel} AUDIO_IN_LVL: ${value} dB`);
        return true;
      }

      case "RF_TX_LEVEL":
        // Transmit power (10/50/100 mW), asked for on connect: informational only.
        console.debug(`[shure:${this.id}] ch${channel} RF_TX_LEVEL: ${value} mW`);
        return true;

      default:
        return false;
    }
  }

  protected handleSample(channel: number, _tokens: string[]): void {
    console.debug(`[shure:${this.id}] ch${channel} unexpected SAMPLE — ignoring (PSM is TX-only)`);
  }
}
