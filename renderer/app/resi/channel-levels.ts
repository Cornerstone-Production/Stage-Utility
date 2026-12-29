// channel-levels.ts: the level of each channel of the sound a <video> is playing.
//
// Through its element source, which is the only one that gives more than two channels.
// The sound is never sent on to the speakers. The element has to be unmuted for it: a
// muted one gives silence. Safari's engine gives that silence for every stream a script
// feeds it, so silence from the start is never put down to the stream.
//
// CHANNEL ORDER. The levels are in the order the browser decodes to: left, right, centre,
// LFE, back pair, side pair. An 8-channel AAC stream is coded centre first, and FFmpeg,
// which Chrome decodes with, puts it back in that order taking its first pair as left and
// right (ff_aac_set_default_channel_config in libavcodec/aac/aacdec.c, ISO/IEC 14496-3
// table 1.19). That is the order an encoder is ordinarily fed in, so a level's place is its
// input's number, except from an encoder that takes the first pair to be the centre-left
// and centre-right ones: then 1 and 2 are its inputs 7 and 8. The stream does not say which.

import { errorMessage } from "@main/services/errors";
import { logToServer } from "../../lib/client-log";

export const FLOOR_DB = -60;
export const EVERY_MS = 140;
/** About a sixth of a second at 48 kHz, so no moment between two reads goes unread. */
const WINDOW = 8192;
const HAVE_FUTURE_DATA = 3;
/** No sample but zero for this long since it began to play: nothing is reaching the page. */
export const SILENT_READS = Math.round(5_000 / EVERY_MS);

export interface ChannelLevels {
  /** Hands each read's levels, in dB, to one listener. */
  listen: (onLevels: (db: number[]) => void) => () => void;
  /** Channels the browser is handing over, or null when it cannot be told. */
  handed: () => number | null;
  /** Why there is nothing to draw: the context is not running, or it has given nothing but zeros since the start. */
  unheard: () => "unread" | "silent" | null;
  stop: () => void;
}

/**
 * How many channels a source has, from what became of a steady tone mixed in with it.
 * Web Audio never says how many an element gives: a missing channel and a quiet one read
 * the same. But where it puts a mono tone depends on how many there are to mix it into:
 * the third of six, the first two of two or four, and the first alone of the counts with
 * no layout of their own. `with2` and `with3` are the same mix held to at least that many.
 */
export function channelsHanded(alone: readonly boolean[], with2: readonly boolean[], with3: readonly boolean[], declared: number): number | null {
  const at = (on: readonly boolean[], ...want: number[]): boolean => on.every((v, i) => v === want.includes(i));
  if (at(with2, 2)) return 6;
  // 3, 5, 7 and 8 look alike. The one the stream declares is the one it is.
  if (at(with2, 0)) return [3, 5, 7].includes(declared) || declared > 6 ? declared : null;
  if (!at(with2, 0, 1)) return null;
  if (at(with3, 0, 1)) return 4;
  return at(alone, 0) ? 1 : 2;
}

/** Null when this browser will not give the page the sound. The picture plays either way. */
export function attachChannels(ctx: AudioContext, video: HTMLVideoElement, declared: number): ChannelLevels | null {
  let source: MediaElementAudioSourceNode;
  try {
    source = ctx.createMediaElementSource(video);
  } catch (err) {
    logToServer("resi", `the audio meters could not read a preview's sound (${errorMessage(err)})`);
    return null;
  }
  // From here its sound goes to the graph below and nowhere else.
  video.muted = false;

  const samples = new Float32Array(WINDOW);
  const reader = (node: AudioNode, channels: number) => {
    const splitter = ctx.createChannelSplitter(channels);
    node.connect(splitter);
    return Array.from({ length: channels }, (_, i) => {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = WINDOW;
      splitter.connect(analyser, i);
      return () => (analyser.getFloatTimeDomainData(samples), samples);
    });
  };
  const channels = reader(source, Math.min(32, Math.max(2, declared)));

  const tones: AudioBufferSourceNode[] = [];
  const steady = (value: number, count: number): AudioBufferSourceNode => {
    const buffer = ctx.createBuffer(count, 128, ctx.sampleRate);
    if (value) buffer.getChannelData(0).fill(value);
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.loop = true;
    node.start();
    tones.push(node);
    return node;
  };
  const TONE = 10;
  const probe = (atLeast: number) => {
    const mix = ctx.createGain();
    mix.channelCountMode = "max";
    mix.channelInterpretation = "speakers";
    source.connect(mix);
    steady(TONE, 1).connect(mix);
    if (atLeast) steady(0, atLeast).connect(mix);
    const read = reader(mix, 3);
    return () => read.map((r) => r().reduce((sum, v) => sum + v, 0) / WINDOW > TONE / 2);
  };
  const probes = [probe(0), probe(2), probe(3)] as const;

  let onLevels: ((db: number[]) => void) | null = null;
  let heard = false;
  let quiet = 0;
  const timer = setInterval(() => {
    const db = channels.map((read) => {
      let peak = 0;
      for (const v of read()) if (Math.abs(v) > peak) peak = Math.abs(v);
      return Math.max(FLOOR_DB, 20 * Math.log10(peak));
    });
    heard ||= channels.some((read) => read().some((v) => v !== 0));
    // A stopped context and a picture that is waiting for more give zeros of their own.
    if (!heard && ctx.state === "running" && !video.paused && video.readyState >= HAVE_FUTURE_DATA) quiet++;
    onLevels?.(db);
  }, EVERY_MS);

  return {
    listen(cb) {
      onLevels = cb;
      return () => {
        if (onLevels === cb) onLevels = null;
      };
    },
    // Not before there is sound: a browser that gives none would be said to give two.
    handed: () => (heard ? channelsHanded(probes[0](), probes[1](), probes[2](), declared) : null),
    unheard: () => (heard ? null : ctx.state !== "running" ? "unread" : quiet >= SILENT_READS ? "silent" : null),
    stop() {
      clearInterval(timer);
      onLevels = null;
      source.disconnect();
      // They play until they are told not to, whatever they are connected to.
      for (const tone of tones) tone.stop();
    },
  };
}
