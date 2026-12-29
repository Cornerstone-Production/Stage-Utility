// main/services/video/audio-listen.ts — the `<feed>-listen` relay path: when a
// feed needs one, what it runs, and what the feed reports about its audio.
//
// WebRTC carries Opus and G.711 but not AAC (what the Ultra Encodes send), so a
// feed's `-listen` path holds the same video plus Opus. MediaMTX runs the
// command on demand (runOnDemand): one ffmpeg per listened feed.
//
// The encoder refuses a second RTSP reader of one stream, so `convert` reads the relay's copy,
// never the encoder. Pure; video-service.ts supplies relay and ffmpeg facts.

import type { AudioConversion, FeedAudioStatus } from "../../types/video.js";
import { audioSourceUrlProblem } from "./audio-input.js";
import { FEED_ID_PATTERN, LISTEN_SUFFIX, isReservedFeedId } from "./feed-id.js";

// MediaMTX spells codecs "MPEG-4 Audio", "M-JPEG",
// "Opus"; every comparison here drops everything but letters and digits so a
// spelling change ("MJPEG") still counts.

export function normalizeCodecName(codec: string): string {
  return codec.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** The relay path a converter publishes to for feed `id`. */
export function listenPathName(id: string): string {
  return `${id}${LISTEN_SUFFIX}`;
}

/** The audio of a feed as the relay reports it: undefined when not known (the
 *  feed has not been seen), null when it has no audio track, else the codec's
 *  name as MediaMTX spells it. */
export type RelayAudio = string | null | undefined;

/** What a browser can receive from the relay as it is: WebRTC carries these. */
const DIRECT = new Set(["OPUS", "G711", "G722", "LPCM"]);
/** AAC, which MediaMTX calls MPEG-4 Audio. */
const AAC = new Set(["MPEG4AUDIO", "AAC"]);

type AudioClass = "aac" | "direct" | "other";

export function classifyAudio(codec: string): AudioClass {
  const n = normalizeCodecName(codec);
  if (DIRECT.has(n)) return "direct";
  if (AAC.has(n)) return "aac";
  return "other";
}

/** Why a feed runs a converter, as the sentence the log line says when it starts. */
export const WHY_AAC = "the feed's audio is AAC";
const WHY_ALWAYS = "Audio conversion is Always";
const WHY_PASS_THROUGH = "audio source address, copied as it is";
const WHY_UNKNOWN = "the feed's audio was not known when it was set up";
const WHY_SOURCE_CODEC = "the audio source address does not carry Opus, so its audio is re-encoded";
const WHY_COPY_FAILED = "the audio source address could not be copied as it is, so its audio is re-encoded";
export type ConverterWhy =
  | typeof WHY_AAC
  | typeof WHY_ALWAYS
  | typeof WHY_PASS_THROUGH
  | typeof WHY_UNKNOWN
  | typeof WHY_SOURCE_CODEC
  | typeof WHY_COPY_FAILED;

export interface AudioInput {
  conversion: AudioConversion;
  sourceUrl?: string;
  audio: RelayAudio;
  /** The audio codec the feed's `-listen` path was seen to carry while it copied
   *  the audio source address, remembered for this address and conversion only. */
  sourceCodec?: string | null;
}

export interface AudioPlan {
  status: FeedAudioStatus;
  /** What the feed's `-listen` path would run, or null when it needs none. It
   *  still waits on ffmpeg being usable: see resolveAudio. */
  converter:
    | { mode: "convert"; why: ConverterWhy }
    | { mode: "pass-through"; url: string; why: typeof WHY_PASS_THROUGH }
    /** The audio source address again, its audio re-encoded to Opus; `codec` is what it carried, null when copying it failed without saying. */
    | { mode: "encode-source"; url: string; codec: string | null; why: typeof WHY_SOURCE_CODEC | typeof WHY_COPY_FAILED }
    | null;
}

/** The plan as if ffmpeg were available. Auto means AAC only, and says so for other codecs rather than widening. An unseen feed under Auto or Always gets its `-listen` path anyway (idle it costs nothing). */
export function planAudio(input: AudioInput, id: string): AudioPlan {
  const { conversion, sourceUrl, audio, sourceCodec } = input;
  if (sourceUrl && conversion !== "off") {
    if (sourceCodec !== undefined && (sourceCodec === null || classifyAudio(sourceCodec) !== "direct")) {
      return {
        status: { state: "pass-through", listenPath: listenPathName(id) },
        converter: { mode: "encode-source", url: sourceUrl, codec: sourceCodec, why: sourceCodec === null ? WHY_COPY_FAILED : WHY_SOURCE_CODEC },
      };
    }
    return {
      status: { state: "pass-through", listenPath: listenPathName(id) },
      converter: { mode: "pass-through", url: sourceUrl, why: WHY_PASS_THROUGH },
    };
  }
  if (audio === null) return { status: { state: "none" }, converter: null };
  if (audio === undefined) {
    return {
      status: { state: "unknown" },
      converter: conversion === "off" ? null : { mode: "convert", why: WHY_UNKNOWN },
    };
  }
  const cls = classifyAudio(audio);
  const converted: AudioPlan = {
    status: { state: "converted", listenPath: listenPathName(id) },
    converter: { mode: "convert", why: cls === "aac" ? WHY_AAC : WHY_ALWAYS },
  };
  if (conversion === "always") return converted;
  if (cls === "direct") return { status: { state: "direct", listenPath: id }, converter: null };
  if (conversion === "off") {
    return {
      status: { state: "unavailable", reason: `the audio is ${audio}, which a browser cannot play live, and Audio conversion is Off` },
      converter: null,
    };
  }
  if (cls === "aac") return converted;
  return {
    status: { state: "unavailable", reason: `the audio is ${audio}, which Auto does not convert; set Audio conversion to Always` },
    converter: null,
  };
}

/** What the relay and ffmpeg can do for a `-listen` path right now. */
export type ListenCapability = { ok: true; ffmpegPath: string; rtspPort: number } | { ok: false; reason: string };

/** What each input may open, so an address that slipped past validation (`file:`, `udp://`, ...) cannot be read by ffmpeg. */
export const RELAY_PROTOCOLS = "rtsp,rtp,tcp";
export const PASS_THROUGH_PROTOCOLS = "http,https,tls,tcp";

/** The one ffmpeg command of a `-listen` path, as argv. Every argument after the
 *  program is a fixed flag, a validated feed id or a validated address; the
 *  program itself is checked by quoteForMediaMtx. */
export function listenArgv(
  ffmpegPath: string,
  id: string,
  converter: NonNullable<AudioPlan["converter"]>,
  rtspPort: number,
): string[] {
  const relay = `rtsp://127.0.0.1:${rtspPort}`;
  // Small probe: both inputs describe their own codecs. -nostdin: MediaMTX's child has no terminal.
  const common = [
    "-hide_banner", "-nostdin", "-nostats", "-loglevel", "warning",
    "-fflags", "nobuffer", "-flags", "low_delay", "-probesize", "65536", "-analyzeduration", "500000",
  ];
  const out = ["-f", "rtsp", "-rtsp_transport", "tcp", `${relay}/${listenPathName(id)}`];
  const opus = ["-c:v", "copy", "-c:a", "libopus", "-b:a", "128k", "-application", "lowdelay", "-frame_duration", "20"];
  const fromSource = ["-protocol_whitelist", PASS_THROUGH_PROTOCOLS, "-rw_timeout", "10000000"];
  if (converter.mode === "pass-through") return [ffmpegPath, ...common, ...fromSource, "-i", converter.url, "-c", "copy", ...out];
  if (converter.mode === "encode-source") return [ffmpegPath, ...common, ...fromSource, "-i", converter.url, ...opus, ...out];
  return [ffmpegPath, ...common, "-protocol_whitelist", RELAY_PROTOCOLS, "-rtsp_transport", "tcp", "-i", `${relay}/${id}`, ...opus, ...out];
}

/** An argv as the one string MediaMTX's runOnDemand takes. MediaMTX splits it with
 *  go-shellquote, then expands `$NAME` in every word, then executes directly (no
 *  shell). Each word is single-quoted; a word holding `'`, `$` or a control
 *  character is refused, since `$` has no escape. Returns the reason when refused. */
export function quoteForMediaMtx(argv: readonly string[]): { ok: true; command: string } | { ok: false; reason: string } {
  for (const word of argv) {
    // eslint-disable-next-line no-control-regex
    if (/['$\u0000-\u001f\u007f]/.test(word)) return { ok: false, reason: "a path or address holds a character the relay cannot pass on safely" };
  }
  return { ok: true, command: argv.map((w) => `'${w}'`).join(" ") };
}

/** The plan, settled against what the relay and ffmpeg can do. A converter that cannot run makes the status "unavailable" unless the feed is unseen (stays "unknown"). `listenCommand` is set exactly when the `-listen` path should exist. */
export function resolveAudio(
  plan: AudioPlan,
  id: string,
  capability: ListenCapability,
): { status: FeedAudioStatus; listenCommand?: string; why?: ConverterWhy } {
  const { converter } = plan;
  if (!converter) return { status: plan.status };
  const speculative = converter.why === WHY_UNKNOWN;
  // A known non-Opus address cannot be left as it was; name the codec.
  const named = (reason: string) =>
    converter.mode !== "encode-source"
      ? reason
      : converter.codec === null
        ? `copying the audio source address failed, and its audio cannot be converted: ${reason}`
        : `the audio source address carries ${converter.codec}, which a browser cannot play live, and it cannot be converted: ${reason}`;
  const fail = (reason: string) => ({ status: speculative ? plan.status : ({ state: "unavailable", reason: named(reason) } as FeedAudioStatus) });
  if (!capability.ok) return fail(capability.reason);
  if (!FEED_ID_PATTERN.test(id) || isReservedFeedId(id)) return fail("the feed's id cannot be used as a relay path");
  // The one choke point for an address: a hand-edited store is not validated on load.
  if (converter.mode !== "convert") {
    const problem = audioSourceUrlProblem(converter.url);
    if (problem) return fail(problem);
  }
  const quoted = quoteForMediaMtx(listenArgv(capability.ffmpegPath, id, converter, capability.rtspPort));
  if (!quoted.ok) return fail(quoted.reason);
  return { status: plan.status, listenCommand: quoted.command, why: converter.why };
}
