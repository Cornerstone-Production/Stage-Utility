// use-patch.ts — the patch a stage plot's linked connection points resolve against, read
// once and then live on patch:updated, as /patch reads it.
//
// The read is GET /api/stageplots/patch, which answers 503 when the patch cannot be read
// rather than the seed sheets /api/patch falls back to: against those every link would read
// "device removed". A failed read is the patch unavailable, said on [stageplots], and every
// linked point shows its last name and colour, "unlinked". It is read again on a backoff
// (PATCH_REREAD: a minute, doubling to fifteen) until it answers, and any patch:updated answers
// at once, so a page left open follows the patch again once it can be read. Null until the
// first answer: the points show what they last saved. A read again keeps showing the last
// answer until it lands.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { PatchFile } from "@main/types/patch";
import type { PatchContext, PatchRead } from "@main/services/stageplots-patch-link";

import { logReadFailure } from "../../lib/client-log";
import { withJitter } from "../../lib/retry-delay";
import { useResyncOn } from "../../lib/use-resync-on";
import { useStatusChannel } from "../use-status-channel";
import { useStageState } from "../use-stage-state";
import { stageplotsApi } from "./stageplots-api";

/** How long after a failed read the patch is read again, doubling up to maxMs. Mutable for a test. */
export const PATCH_REREAD = { firstMs: 60_000, maxMs: 15 * 60_000 };

export function useStagePlotsPatch(): PatchRead | null {
  // Each read again is a new attempt, handed to useStatusChannel as `resubscribeKey`, which is
  // what opens a fresh window and reads afresh. It is not a dependency of `read`: the build's
  // React Compiler memoises that callback by what it reads, and an `attempt` it only listed
  // (`void attempt`) was compiled away, so no read again ever went out in the browser while
  // the jsdom suite, which is not compiled, passed. The log line names the read again.
  const [attempt, setAttempt] = useState(0);
  const read = useCallback(() => stageplotsApi.patch(), []);
  const onReadFailure = (err: unknown) =>
    logReadFailure("stageplots", attempt === 0 ? "the patch sheet for linked connection points" : `the patch sheet for linked connection points (read again, attempt ${attempt})`, err);
  const { value, known, failed } = useStatusChannel<PatchFile>(read, "patch:updated", true, { clearOnReadFailure: true, onReadFailure, resubscribeKey: attempt });
  const settled = useMemo<PatchRead | null>(() => (!known ? null : failed || !value ? { ok: false } : { ok: true, file: value }), [known, failed, value]);

  const delay = useRef(PATCH_REREAD.firstMs);
  useEffect(() => {
    if (!known) return;
    if (!failed) {
      delay.current = PATCH_REREAD.firstMs;
      return;
    }
    const t = setTimeout(() => {
      delay.current = Math.min(delay.current * 2, PATCH_REREAD.maxMs);
      setAttempt((a) => a + 1);
    }, withJitter(delay.current));
    return () => clearTimeout(t);
  }, [known, failed]);

  const [last, setLast] = useState<PatchRead | null>(null);
  useResyncOn([settled], () => {
    if (settled) setLast(settled);
  });
  return settled ?? last;
}

/** The plan a link lists channels for: `planId` (the followed plan, or null) and the stage
 *  state's service type, whose standing variant /patch applies too. */
export function usePatchContext(planId: string | null): PatchContext {
  const { state } = useStageState();
  const serviceTypeId = state?.serviceTypeId ?? null;
  return useMemo(() => ({ serviceTypeId, planId }), [serviceTypeId, planId]);
}
