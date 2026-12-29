// use-patch-file.ts — the patch file as a page reads it: once, then live on patch:updated,
// and read again by itself when the read fails. /patch and the stage plots pages both use it.
//
// A failed read is shown as one, not as an empty patch, and the page asks again on a backoff
// (PATCH_REREAD: a minute, doubling to fifteen, jittered) until the server answers, because a
// wall display has nobody to press Retry. `retry` reads at once. Any patch:updated answers at
// once too, and a patch a push delivered is shown whether the read failed before or after it:
// `file` wins over `failed`, so a caller draws the file when it has one.
//
// Each read again is a new attempt, handed to useStatusChannel as `resubscribeKey`, which is
// what opens a fresh window and reads afresh. It is not a dependency of `read`: the build's
// React Compiler memoises that callback by what it reads, and an `attempt` it only listed
// (`void attempt`) was compiled away, so no read again ever went out in the browser while the
// jsdom suite, which is not compiled, passed.
//
// The stream's return reads again too (rereadOnReconnect): a patch saved while it was down is
// announced to nobody, and the connect-time snapshot does not carry the patch.
//
// While a read again is out, `known` and `failed` keep what the last answer said, so a failure
// stays on screen and does not blink to Loading. A read again that fails over a patch already on
// screen leaves it there and is asked for again on the backoff. A failure is logged once per run of failures,
// and again when its reason changes, not on every attempt.

import { useCallback, useEffect, useRef, useState } from "react";

import { errorMessage } from "@main/services/errors";
import type { PatchFile } from "@main/types/patch";

import { logReadFailure } from "../lib/client-log";
import { nextRetryDelay, withJitter } from "../lib/retry-delay";
import { useResyncOn } from "../lib/use-resync-on";
import { useStatusChannel } from "./use-status-channel";

/** How long after a failed read the patch is read again, doubling up to maxMs. Mutable for a test. */
export const PATCH_REREAD = { firstMs: 60_000, maxMs: 15 * 60_000 };

export interface PatchFileRead {
  /** The newest patch an answer or a push delivered, or null. */
  file: PatchFile | null;
  /** Whether any answer has landed, kept through a read again. */
  known: boolean;
  /** The last read failed and nothing has answered since; `file` can still hold a pushed patch. */
  failed: boolean;
  /** Why the last read failed, while `failed`. */
  reason: string;
  /** Read again now. */
  retry: () => void;
}

/** `read` must be memoised. `tag` and `what` word the /log line: "could not read {what}: {reason}". */
export function usePatchFile(read: () => Promise<PatchFile | null | undefined>, tag: string, what: string): PatchFileRead {
  const [attempt, setAttempt] = useState(0);
  const [reason, setReason] = useState("");
  const loggedReason = useRef<string | null>(null);
  const onReadFailure = (err: unknown) => {
    const why = errorMessage(err);
    setReason(why);
    if (loggedReason.current !== why) {
      loggedReason.current = why;
      logReadFailure(tag, what, err);
    }
  };
  const { value: file, known, failed } = useStatusChannel<PatchFile>(read, "patch:updated", true, { resubscribeKey: attempt, onReadFailure, rereadOnReconnect: true });

  // What the last answer said, held while a read again is out (a fresh window reports unknown).
  const [held, setHeld] = useState({ known: false, failed: false });
  useResyncOn([known, failed], () => {
    if (known) setHeld({ known, failed });
  });

  // The patch on screen when the last window opened. A failed read over that very patch is still
  // a patch not known to be current, so it is asked for again; over another one (a push brought it)
  // the push is the newer, and the failure is moot.
  const [opened, setOpened] = useState<PatchFile | null>(null);
  useResyncOn([known], () => {
    if (!known) setOpened(file);
  });

  const wait = useRef(0);
  useEffect(() => {
    if (!known) return;
    if (!failed) loggedReason.current = null;
    if (!failed || (file && file !== opened)) {
      wait.current = 0;
      return;
    }
    const next = nextRetryDelay(wait.current, PATCH_REREAD.firstMs, PATCH_REREAD.maxMs);
    const t = setTimeout(() => {
      wait.current = next;
      setAttempt((a) => a + 1);
    }, withJitter(next));
    return () => clearTimeout(t);
  }, [known, failed, file, opened]);

  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  return { file, known: held.known, failed: held.failed, reason, retry };
}
