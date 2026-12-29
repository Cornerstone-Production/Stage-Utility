// resi-devices.ts — a live Resi encoder and a playing decoder as the server sends them.
// The names are invented.

import type { ResiDecoderDevice, ResiEncoderDevice, ResiStreamFormat } from "@main/types/resi";

const GB = 1024 ** 3;

const stream = (channels: number): ResiStreamFormat => ({
  video: { codec: "HEVC", width: 1920, height: 1080, fps: 60000 / 1001, kbps: 6000 },
  audio: { codec: "AAC", sampleRate: 48_000, channels, kbps: channels * 128 },
});

export function encoder(over: Partial<ResiEncoderDevice> = {}, channels = 8): ResiEncoderDevice {
  return {
    kind: "encoder",
    id: "enc-slate",
    name: "Slate Encoder",
    site: "Larkspur Hall",
    state: "live",
    startedAt: "2026-12-28T15:00:00.000Z",
    mbps: 19,
    stream: stream(channels),
    version: "6.14.2",
    problems: [],
    input: "SDI",
    inputFormat: "1080p59.94",
    inputPresent: true,
    cpu: 23,
    tempC: 37,
    memUsed: 2.4 * GB,
    memTotal: 8 * GB,
    linkUp: true,
    ...over,
  };
}

export function decoder(over: Partial<ResiDecoderDevice> = {}, channels = 8): ResiDecoderDevice {
  return {
    kind: "decoder",
    id: "ven-juniper",
    name: "Quill Decoder",
    site: "Juniper Room",
    state: "playing",
    reported: "playing",
    mbps: 7.9,
    stream: stream(channels),
    version: "3.8.1",
    problems: [],
    event: "Morning service",
    positionSec: 1096,
    bufferSec: 25,
    model: "Ray",
    lanMode: true,
    ...over,
  };
}
