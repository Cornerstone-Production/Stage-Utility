// renderer/main/video/listen-meter.ts — a level meter for the stream a <video> element
// is playing: a Web Audio AnalyserNode on its MediaStream, read on a timer. The analyser
// is never connected to the destination, so nothing is played twice.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { errorMessage } from "@main/services/errors";
import { logListenFailure } from "./listen";

/** Bars the control draws. */
export const METER_BARS = 8;

/**
 * Starts reading `stream`'s levels, `onLevels` getting METER_BARS values from 0
 * to 1 every `intervalMs`. Null when this browser cannot (no Web Audio, or a
 * stream with no audio track): the sound is unaffected, only the meter has
 * nothing to show. The returned function stops it.
 */
export function attachMeter(
  ctx: AudioContext,
  stream: MediaStream,
  onLevels: (levels: number[]) => void,
  intervalMs = 80,
): (() => void) | null {
  if (stream.getAudioTracks().length === 0) return null;
  let source: MediaStreamAudioSourceNode;
  let analyser: AnalyserNode;
  try {
    source = ctx.createMediaStreamSource(stream);
    analyser = ctx.createAnalyser();
  } catch (err) {
    // A context already closed, or a track that ended between the check and here; or a browser that cannot meter this stream.
    logListenFailure("attach", `the Listen meter could not read the sound (${errorMessage(err)}); the sound plays without it`);
    return null;
  }
  analyser.fftSize = 256;
  analyser.smoothingTimeConstant = 0.6;
  source.connect(analyser);
  const bins = new Uint8Array(analyser.frequencyBinCount);
  // The speech and music band, not the empty top of the spectrum.
  const usable = Math.floor(bins.length / 2);
  const per = Math.max(1, Math.floor(usable / METER_BARS));
  const timer = setInterval(() => {
    analyser.getByteFrequencyData(bins);
    const levels: number[] = [];
    for (let b = 0; b < METER_BARS; b++) {
      let sum = 0;
      for (let i = b * per; i < (b + 1) * per; i++) sum += bins[i] ?? 0;
      levels.push(sum / per / 255);
    }
    onLevels(levels);
  }, intervalMs);
  return () => {
    clearInterval(timer);
    source.disconnect();
    analyser.disconnect();
  };
}

function audioContextCtor(): typeof AudioContext | null {
  const g = globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
  return g.AudioContext ?? g.webkitAudioContext ?? null;
}

interface MeterOwner {
  meter: string;
  /** What still works without it. */
  otherwise: string;
  log: (cause: string, message: string) => void;
}
const LISTEN: MeterOwner = { meter: "the Listen meter", otherwise: "the sound plays without it", log: logListenFailure };

/**
 * The one AudioContext the meter reads through. `open()` makes it and must run in
 * the tap, since a context made outside a gesture starts suspended; it is closed
 * when `held` goes false or the control goes. `refused` is true when this browser
 * has no Web Audio or would not give one, so the control can leave the meter out
 * rather than draw bars that never move. The sound is untouched. The returned
 * object changes only with `refused`. `who` is whose meter it is, for the log.
 */
export function useMeterContext(held: boolean, { meter, otherwise, log }: MeterOwner = LISTEN): { open: () => void; current: () => AudioContext | null; refused: boolean } {
  const ref = useRef<AudioContext | null>(null);
  const [refused, setRefused] = useState(false);
  const drop = useCallback(() => {
    const ctx = ref.current;
    ref.current = null;
    if (ctx && ctx.state !== "closed") ctx.close().catch((err: unknown) => log("close", `${meter}'s audio context would not close (${errorMessage(err)})`));
  }, [log, meter]);
  useEffect(() => (held ? drop : undefined), [held, drop]);
  const open = useCallback(() => {
    if (ref.current) return;
    setRefused(false);
    const Ctor = audioContextCtor();
    if (!Ctor) {
      log("no-web-audio", `this browser has no Web Audio for ${meter}; ${otherwise}`);
      setRefused(true);
      return;
    }
    try {
      const ctx = new Ctor();
      ref.current = ctx;
      ctx.resume().catch((err: unknown) => {
        log("start", `${meter}'s audio context would not start (${errorMessage(err)}); ${otherwise}`);
        if (ref.current === ctx) drop();
        setRefused(true);
      });
    } catch (err) {
      log("open", `no audio context for ${meter} (${errorMessage(err)}); ${otherwise}`);
      ref.current = null;
      setRefused(true);
    }
  }, [drop, log, meter, otherwise]);
  // Stable while `refused` holds: a caller keys its meter effect on this object.
  return useMemo(() => ({ open, current: () => ref.current, refused }), [open, refused]);
}
