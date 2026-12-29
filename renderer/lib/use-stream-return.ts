// use-stream-return.ts — read again when the live stream comes back.
//
// A change sent while the stream was down reaches nobody, and the server's
// connect-time snapshot does not carry every channel. A list or a status on one
// of the channels it leaves out reads again once the stream is back.
//
// One wait serves the whole page: everything that reads again does so in the
// same turn, so what several components draw from the same answer is asked for
// once (readInTurn, and api.ts's shared reads for the paths listed there).

import { useEffect, type RefObject } from "react";

import { getStreamStatus, onStreamStatusChange } from "./api";
import { withJitter } from "./retry-delay";
import { useLatestRef } from "./use-latest-ref";

/** How long after the stream returns the page reads again, at most; a wall of displays that
 *  lost it together reads over the half of this before. */
const RETURN_REREAD_MS = 2000;

interface Reader {
  failed: RefObject<boolean>;
  reread: RefObject<() => void>;
}

const readers = new Set<Reader>();
let stopWatching: (() => void) | null = null;

function watchStream(): () => void {
  // Whether the stream has been up before: its first connect is not a return.
  let wasUp = getStreamStatus().up || getStreamStatus().downSince !== null;
  let returned = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const off = onStreamStatusChange(() => {
    if (!getStreamStatus().up) return;
    if (wasUp) returned = true;
    wasUp = true;
    if (timer || !(returned || [...readers].some((r) => r.failed.current))) return;
    timer = setTimeout(() => {
      timer = null;
      // Down again already: the next return arms this afresh, and is what the read must follow.
      if (!getStreamStatus().up) return;
      const all = returned;
      returned = false;
      for (const r of [...readers]) if (all || r.failed.current) r.reread.current();
    }, withJitter(RETURN_REREAD_MS));
  });
  return () => {
    off();
    if (timer) clearTimeout(timer);
  };
}

/**
 * Call `reread` when the stream comes back from a drop, or first comes up after a read that
 * failed (`failed`), a jittered moment later. Once per return: the one timer is not a poll.
 */
export function useStreamReturn(enabled: boolean, failed: RefObject<boolean>, reread: () => void): void {
  const latest = useLatestRef(reread);
  useEffect(() => {
    if (!enabled) return;
    const reader: Reader = { failed, reread: latest };
    readers.add(reader);
    stopWatching ??= watchStream();
    return () => {
      readers.delete(reader);
      if (readers.size > 0) return;
      stopWatching?.();
      stopWatching = null;
    };
  }, [enabled, failed, latest]);
}

const turn = new Map<string, Promise<unknown>>();

/** `send`, or the answer already asked for under `key` in this same turn. Nothing can arrive
 *  within a turn, so the answer is as new for the second caller as for the first. Callers
 *  share the answer: none may change it. */
export function readInTurn<T>(key: string, send: () => Promise<T>): Promise<T> {
  const asked = turn.get(key) as Promise<T> | undefined;
  if (asked) return asked;
  const read = send();
  turn.set(key, read);
  queueMicrotask(() => turn.delete(key));
  return read;
}
