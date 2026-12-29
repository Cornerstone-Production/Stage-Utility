// What is wrong with a watched encoder, held from one read to the next.
//
// A read that fails, or does not say, neither starts nor ends a problem: Resi out
// of reach is not the signal coming back. Each start and end is one line on /log.

import type { ResiProblem, ResiStreamFormat } from "../types/resi.js";
import { scrub } from "./scrub.js";

/** What one read of an encoder says about it. `inputPresent` null: it did not say, or its report was too old to go by. */
export interface EncoderObservation {
  state: "live" | "off-air" | "stopped-reporting" | "unknown";
  lastReport: string | null;
  inputPresent: boolean | null;
  /** Which broadcast `stream` belongs to. */
  eventId: string | null;
  stream: ResiStreamFormat | null;
}

/** Reads in a row with channels missing before it is said: one can catch a manifest being rewritten. */
const MISSING_AUDIO_READS = 2;

interface Audio {
  eventId: string | null;
  /** The most channels this broadcast has had. */
  expected: number;
  lowReads: number;
}

interface Held {
  problems: ResiProblem[];
  audio: Audio;
}

export class ResiProblems {
  private readonly held = new Map<string, Held>();

  /** Forget every encoder but these: one watched again later starts clean. */
  keepOnly(ids: readonly string[]): void {
    for (const id of this.held.keys()) if (!ids.includes(id)) this.held.delete(id);
  }

  clear(): void {
    this.held.clear();
  }

  observe(id: string, name: string, seen: EncoderObservation, now: number): ResiProblem[] {
    const before = this.held.get(id) ?? { problems: [], audio: { eventId: null, expected: 0, lowReads: 0 } };
    const audio = countAudio(before.audio, seen);
    const since = new Date(now).toISOString();
    const find = <K extends ResiProblem["kind"]>(kind: K) => before.problems.find((p): p is Extract<ResiProblem, { kind: K }> => p.kind === kind);

    const problems: ResiProblem[] = [];
    const settled = seen.state === "off-air";

    const noInput = find("no-input");
    if (!settled && (noInput ? seen.inputPresent !== true : seen.state === "live" && seen.inputPresent === false)) {
      problems.push(noInput ?? { kind: "no-input", since });
    }

    const missing = find("missing-audio");
    const channels = channelsOf(seen);
    if (missing && !settled && audio.eventId === before.audio.eventId && (channels === null || channels < audio.expected)) {
      problems.push({ ...missing, channels: channels ?? missing.channels });
    } else if (channels !== null && audio.lowReads >= MISSING_AUDIO_READS) {
      problems.push({ kind: "missing-audio", since, channels, expected: audio.expected });
    }

    const silent = find("stopped-reporting");
    if (seen.state === "stopped-reporting") problems.push({ kind: "stopped-reporting", since: seen.lastReport ?? since });
    else if (seen.state === "unknown" && silent) problems.push(silent);

    this.held.set(id, { problems, audio });
    for (const p of problems) if (!find(p.kind)) console.warn(`[resi] ${scrub(name)}: ${STARTED[p.kind](p as never)}`);
    for (const p of before.problems) {
      if (!problems.some((q) => q.kind === p.kind)) console.log(`[resi] ${scrub(name)}: ${settled ? `${CLEARED[p.kind]}, the encoder stopped` : ENDED[p.kind]}`);
    }
    return problems;
  }
}

/** Channels in the running stream, 0 when it carries no audio at all, null when that is not known. */
function channelsOf(seen: EncoderObservation): number | null {
  if (seen.state !== "live" || !seen.stream) return null;
  return seen.stream.audio ? seen.stream.audio.channels : 0;
}

/** A new broadcast starts the count again: one encoder's services need not carry the same channels. */
function countAudio(before: Audio, seen: EncoderObservation): Audio {
  const channels = channelsOf(seen);
  const same = seen.eventId === null || seen.eventId === before.eventId;
  const { expected, lowReads } = same ? before : { expected: 0, lowReads: 0 };
  return {
    eventId: seen.eventId ?? before.eventId,
    expected: Math.max(expected, channels ?? 0),
    lowReads: channels !== null && channels < expected ? lowReads + 1 : 0,
  };
}

const STARTED: { [K in ResiProblem["kind"]]: (p: Extract<ResiProblem, { kind: K }>) => string } = {
  "no-input": () => "no input signal",
  "missing-audio": (p) => `audio channels missing, ${p.channels} of ${p.expected}`,
  "stopped-reporting": () => "stopped reporting",
};
const ENDED: Record<ResiProblem["kind"], string> = {
  "no-input": "input signal is back",
  "missing-audio": "audio channels are back",
  "stopped-reporting": "reporting again",
};
const CLEARED: Record<ResiProblem["kind"], string> = {
  "no-input": "no longer waiting for an input signal",
  "missing-audio": "no longer waiting for its audio channels",
  "stopped-reporting": "no longer waiting for a report",
};
