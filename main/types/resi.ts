// The encoders and decoders of one Resi account, as the server reads them and the
// page draws them. A null reading is one Resi did not give.

import type { RevisionedStatus } from "./live.js";

export type ResiDeviceKind = "encoder" | "decoder";

/** What an operator chose to watch, as saved in Resi's settings. `name` and `site` are "" until one is typed. */
export interface ResiWatchEntry {
  kind: ResiDeviceKind;
  /** An encoder's uuid, or a decoder's venue uuid: an account has one decoder per venue. */
  id: string;
  name: string;
  site: string;
}

export interface ResiWatch {
  /** "all" watches every encoder on the account, ones added later included. Decoders are always chosen. */
  encoderMode: "all" | "selected";
  devices: ResiWatchEntry[];
}

export interface ResiStreamFormat {
  video: { codec: string; width: number | null; height: number | null; fps: number | null; kbps: number | null } | null;
  /** Null when the stream declares no audio at all; `channels` null when it does not say how many. */
  audio: { codec: string; sampleRate: number | null; channels: number | null; kbps: number | null } | null;
}

/** `since` names the occurrence: the same problem keeps it for as long as it lasts, through an outage too. */
export type ResiProblem =
  | { kind: "no-input"; since: string }
  | { kind: "missing-audio"; since: string; channels: number; expected: number }
  /** `since` is the last time it reported. */
  | { kind: "stopped-reporting"; since: string };

interface ResiDeviceBase {
  id: string;
  name: string;
  site: string;
  /** Mbps an encoder is sending, or a decoder is receiving. */
  mbps: number | null;
  stream: ResiStreamFormat | null;
  version: string | null;
  problems: ResiProblem[];
}

export interface ResiEncoderDevice extends ResiDeviceBase {
  kind: "encoder";
  /** "unknown" while Resi cannot be reached, or does not list it. */
  state: "live" | "off-air" | "stopped-reporting" | "unknown";
  startedAt: string | null;
  input: string | null;
  inputFormat: string | null;
  inputPresent: boolean | null;
  cpu: number | null;
  tempC: number | null;
  /** Bytes. */
  memUsed: number | null;
  memTotal: number | null;
  linkUp: boolean | null;
}

export interface ResiDecoderDevice extends ResiDeviceBase {
  kind: "decoder";
  /** "other" is any word but "playing", which is the only one Resi has been seen to send. */
  state: "playing" | "other" | "unknown";
  /** Resi's own word for it. */
  reported: string | null;
  event: string | null;
  positionSec: number | null;
  bufferSec: number | null;
  model: string | null;
  lanMode: boolean | null;
}

export type ResiDevice = ResiEncoderDevice | ResiDecoderDevice;

/** Pushed on "resi:devices" after every read, so `updatedAt` is the age of what is shown. */
export interface ResiDevicesDTO extends RevisionedStatus {
  connected: boolean;
  updatedAt: string | null;
  /** Null until the first read, and while nothing is asking for one. */
  devices: ResiDevice[] | null;
}

/** Every device on the account, watched or not: what Settings offers. */
export interface ResiInventoryDTO {
  encoders: { id: string; name: string }[];
  decoders: { id: string; name: string }[];
}

/** One reading kept in the history. */
export interface ResiSample extends Pick<ResiEncoderDevice, "mbps" | "cpu" | "tempC" | "memUsed" | "memTotal" | "inputPresent">, Pick<ResiDecoderDevice, "bufferSec"> {
  at: string;
  /** Audio channels in the stream. */
  channels: number | null;
}

/** GET /api/resi/history. A minute nothing was read has no sample. */
export interface ResiHistoryDTO {
  sampleSec: number;
  devices: { id: string; samples: ResiSample[] }[];
  /** UTC days asked for whose file could not be read. */
  unreadable: string[];
}

/** GET /api/resi/playback: one running stream, as a DASH manifest and as an HLS playlist. Either can be missing. */
export interface ResiPlaybackDTO {
  dash: string | null;
  hls: string | null;
}

/** One encoder or decoder as a video feed of it plays. */
export interface ResiFeedDevice {
  id: string;
  /** What the operator typed for it, "" for one that is not watched. */
  site: string;
  /** "no-stream" is running with no stream found to play. "off-air" is also a decoder that is playing nothing. */
  state: "live" | "off-air" | "stopped-reporting" | "no-stream";
  /** The broadcast a decoder says it is playing. */
  event: string | null;
  /** Names the running stream, and nothing about it: another one is another address to ask for. */
  stream: string | null;
  format: ResiStreamFormat | null;
}

/**
 * Pushed on "resi:feeds" when it changes: what each device on the account is sending or
 * playing, watched or not. "unread" until something has asked for it. A list is null
 * until it has been read.
 */
export interface ResiFeedsDTO extends RevisionedStatus {
  account: "off" | "unread" | "unreachable" | "connected";
  encoders: ResiFeedDevice[] | null;
  decoders: ResiFeedDevice[] | null;
}
