// The Trends card's organisation setting, shared by every browser: one read to
// hydrate, then `trends:prefs` pushes. The channel is the truth; this browser adds
// only its own newest choice, shown from the moment it is made until the channel
// has caught up.
//
// When the held choice lets go. The server saves, broadcasts, THEN answers, on two
// connections, so either can land first, and A's echo can arrive while B is out:
//   - only the newest choice is held; an answer to an older one is ignored
//   - no frame lets go while its request is out
//   - a refusal lets go at once, and the select shows the server's value
//   - once answered, it lets go when the channel reaches the answer's rev, or when
//     a frame that arrived after the choice carries the held metric
//
// The server's rev restarts at 0 with every process, so a rev compared across a
// restart would hold the choice until the counter climbed back; a restarted
// server's first frame carries the saved choice, which lets go. It must be a NEW
// frame: pick B then A over a saved A, and the A already on screen is not the echo
// of the second pick.

import { useCallback, useRef, useState } from "react";

import { invoke } from "../../../lib/api";
import { useStatusChannel } from "../../../main/use-status-channel";
import { TRENDS_PREFS_CHANNEL, type TrendsPrefsState } from "@main/types/trends-prefs";

export interface TrendsPrefsHandle {
  /** The saved sound metric, or null when nobody has chosen; this browser's own
   *  newest pick shows at once. */
  soundMetric: string | null;
  /** Whether the saved choice has been heard (a read or a push, success or
   *  failure). Until then a null `soundMetric` means "not known", not "unset". */
  known: boolean;
  /** Save a choice. Rejects with the server's reason, and the select goes back to
   *  the server's value; the caller says so. */
  chooseSoundMetric: (metric: string) => Promise<void>;
}

interface Held {
  metric: string;
  /** Which choice this is; an answer to any other is ignored. */
  turn: number;
  /** The rev the server answered with, once it has. */
  answeredRev: number | null;
  /** The channel frame on screen when the choice was first rendered; undefined
   *  until then. */
  base?: TrendsPrefsState | null;
}

export function useTrendsPrefs(): TrendsPrefsHandle {
  const read = useCallback(() => invoke<TrendsPrefsState>("history:getTrendsPrefs"), []);
  const channel = useStatusChannel<TrendsPrefsState>(read, TRENDS_PREFS_CHANNEL, true);
  const [held, setHeld] = useState<Held | null>(null);
  const turns = useRef(0);

  // Let go in render, so a settling frame never paints the held value once more.
  const frame = channel.value;
  if (held?.base === undefined) {
    if (held) setHeld({ ...held, base: frame });
  } else if (
    held.answeredRev !== null &&
    frame &&
    // A new frame from the same process always carries a higher rev than the one
    // on screen when the choice was made; one at or below it is a restarted
    // server's, so the echo is not coming.
    (frame.rev >= held.answeredRev || (held.base != null && frame !== held.base && frame.rev <= held.base.rev))
  ) {
    setHeld(null);
  }

  const chooseSoundMetric = useCallback(async (metric: string) => {
    const turn = ++turns.current;
    setHeld({ metric, turn, answeredRev: null });
    let answer: TrendsPrefsState;
    try {
      answer = await invoke<TrendsPrefsState>("history:setTrendsPrefs", { soundMetric: metric });
    } catch (err) {
      setHeld((h) => (h?.turn === turn ? null : h));
      throw err;
    }
    setHeld((h) => (h?.turn === turn ? { ...h, answeredRev: answer.rev } : h));
  }, []);

  return {
    soundMetric: held ? held.metric : (channel.value?.soundMetric ?? null),
    known: channel.known,
    chooseSoundMetric,
  };
}
