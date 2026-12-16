
import {
  ShureBaseProvider,
  clamp,
  normalisedDb,
  safeInt,
  stripBraces,
} from "./shure-base.js";

export class ShurePsm extends ShureBaseProvider {
  readonly id = "shure-psm";
  readonly label = "Shure PSM (In-Ear)";

  protected readonly defaultChannels = 2;
  protected readonly defaultDeviceType = "iem" as const;

  // RF-mute state tracked per channel to correctly derive online flag.
  private rfMuted = new Map<number, boolean>();

  protected initChannelStates(count: number): void {
    super.initChannelStates(count);
    this.rfMuted.clear();
    for (let n = 1; n <= count; n++) {
      this.rfMuted.set(n, false);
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


  protected handleReport(channel: number, token: string, rest: string[]): void {
    if (channel === 0) {
      console.debug(`[shure:${this.id}] device-level REP: ${token} ${rest.join(" ")}`);
      return;
    }

    const state = this.channelStates.get(channel);
    if (!state) return;

    const value = rest.join(" ");

    switch (token) {
      case "CHAN_NAME": {
        const name = stripBraces(value).slice(0, 8) || null;
        if (name === state.name) break;
        state.name = name;
        console.log(`[shure:${this.id}] ch${channel} name: ${state.name ?? "(none)"}`);
        break;
      }

      case "RF_MUTE": {
        // RF_MUTE means carrier off, independent of audio mute.
        const muted = value === "1";
        this.rfMuted.set(channel, muted);
        state.online = !muted;
        console.log(
          `[shure:${this.id}] ch${channel} RF_MUTE: ${muted ? "muted (offline)" : "active (online)"}`,
        );
        break;
      }

      case "AUDIO_IN_LVL": {
        // Range -67..0 dB; normalise to 0..1.
        const db = safeInt(value);
        if (!Number.isNaN(db)) {
          state.audioLevel = normalisedDb(clamp(db, -67, 0), -67, 0);
        }
        console.debug(`[shure:${this.id}] ch${channel} AUDIO_IN_LVL: ${value} dB`);
        break;
      }

      case "RF_TX_LEVEL": {
        // Transmit power level (10/50/100 mW) — informational only.
        console.debug(`[shure:${this.id}] ch${channel} RF_TX_LEVEL: ${value} mW`);
        break;
      }

      default:
        // Routed to the shared handler like the other three drivers. PSM was the
        // one that did not, and it carried its own copy of FREQUENCY to make up
        // for it — which is how the family drifts. RF_MUTE above stays here: on a
        // transmitter it means the RF carrier is off, which is "offline", not the
        // audio mute the common handler reads.
        if (!this.handleCommonReport(channel, token, value, state)) {
          console.debug(`[shure:${this.id}] ch${channel} unrecognized field: ${token}`);
        }
        break;
    }

    this.emitChannel(channel);
  }


  protected handleSample(channel: number, _tokens: string[]): void {
    console.debug(`[shure:${this.id}] ch${channel} unexpected SAMPLE — ignoring (PSM is TX-only)`);
  }
}
