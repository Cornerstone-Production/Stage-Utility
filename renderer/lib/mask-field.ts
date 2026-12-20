// A secret field seeded with the mask the server sends for a stored credential.
// The mask is not a value to edit: anything typed into it, rather than over it,
// is the bullets plus the typed text, and saving that would replace a working
// credential with a corrupt one.

import type { FocusEvent } from "react";

import { MASK, isMask } from "@main/services/mask";

const MASK_BULLET = MASK[0];

/** Focusing a field that shows the mask selects all of it, so typing replaces it. */
export function selectMask(e: FocusEvent<HTMLInputElement>, shown: unknown): void {
  if (isMask(shown)) e.currentTarget.select();
}

/** Text typed into the mask rather than over it, whole or with some bullets
 *  deleted ("•••new"): never a credential to save. */
export function typedIntoMask(value: unknown): boolean {
  return typeof value === "string" && !isMask(value) && value.includes(MASK_BULLET);
}
