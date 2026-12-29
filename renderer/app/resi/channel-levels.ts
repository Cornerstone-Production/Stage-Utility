// channel-levels.ts: the level of each channel of the sound a <video> is playing.
//
// Through its element source, which is the only one that gives more than two channels.
// The sound is never sent on to the speakers. The element has to be unmuted for it: a
// muted one gives silence. Safari gives this silence for every stream a script feeds it.

import { errorMessage } from "@main/services/errors";
import { logToServer } from "../../lib/client-log";

export const FLOOR_DB = -60;
const EVERY_MS = 140;
/** About a sixth of a second at 48 kHz, so no moment between two reads goes unread. */
const WINDOW = 8192;
/** No sample but zero for this long: nothing is reaching the page. */
const SILENT_READS = Math.round(5_000 / EVERY_MS);

export interface ChannelLevels {
  /** Hands each read's levels, in dB, to one listener. */
  listen: (onLevels: (db: number[]) => void) => () => void;
  /** Channels the browser is handing over, or null when it cannot be told. */
  handed: () => number | null;
  silent: () => boolean;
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

  const steady = (value: number, count: number): AudioBufferSourceNode => {
    const buffer = ctx.createBuffer(count, 128, ctx.sampleRate);
    if (value) buffer.getChannelData(0).fill(value);
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.loop = true;
    node.start();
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
  let quiet = 0;
  const timer = setInterval(() => {
    const db = channels.map((read) => {
      let peak = 0;
      for (const v of read()) if (Math.abs(v) > peak) peak = Math.abs(v);
      return Math.max(FLOOR_DB, 20 * Math.log10(peak));
    });
    quiet = channels.some((read) => read().some((v) => v !== 0)) ? 0 : quiet + 1;
    onLevels?.(db);
  }, EVERY_MS);

  return {
    listen(cb) {
      onLevels = cb;
      return () => {
        if (onLevels === cb) onLevels = null;
      };
    },
    handed: () => channelsHanded(probes[0](), probes[1](), probes[2](), declared),
    silent: () => quiet >= SILENT_READS,
    stop() {
      clearInterval(timer);
      onLevels = null;
      source.disconnect();
    },
  };
}
