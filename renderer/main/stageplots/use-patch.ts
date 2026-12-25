// use-patch.ts — the patch a stage plot's linked connection points resolve against, read
// once and then live on patch:updated, as /patch reads it (usePatchFile).
//
// The read is GET /api/stageplots/patch, which answers 503 when the patch cannot be read
// rather than the seed sheets: against those every link would read "device removed". A failed
// read is the patch unavailable, said on [stageplots], and every linked point shows its last
// name and colour, "unlinked", until the patch is read again, on a backoff or at a
// patch:updated. Null until the first answer: the points show what they last saved.

import { useCallback, useMemo } from "react";

import type { PatchContext, PatchRead } from "@main/services/stageplots-patch-link";

import { usePatchFile } from "../use-patch-file";
import { useStageState } from "../use-stage-state";
import { stageplotsApi } from "./stageplots-api";

export function useStagePlotsPatch(): PatchRead | null {
  const read = useCallback(() => stageplotsApi.patch(), []);
  const { file, known } = usePatchFile(read, "stageplots", "the patch sheet for linked connection points");
  return useMemo<PatchRead | null>(() => (!known ? null : file ? { ok: true, file } : { ok: false }), [known, file]);
}

/** The plan a link lists channels for: `planId` (the followed plan, or null) and the stage
 *  state's service type, whose standing variant /patch applies too. */
export function usePatchContext(planId: string | null): PatchContext {
  const { state } = useStageState();
  const serviceTypeId = state?.serviceTypeId ?? null;
  return useMemo(() => ({ serviceTypeId, planId }), [serviceTypeId, planId]);
}
