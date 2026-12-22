// mask.ts — "a value is set, and it is not being shown to you", said once.
//
// A credential leaves the server as a run of bullets and comes back as one when
// the operator did not retype it. Both halves of that round trip have to agree
// on what counts as a mask, and they were four separate decisions: this test in
// wireless-credentials.ts, a verbatim copy in integrations-panel.tsx, another
// verbatim copy in wireless-connections-panel.tsx, and a differently-shaped
// `!== ""` in sensource-scope-picker.tsx. They all agreed, which is the only
// reason nothing was broken — three places is this repo's threshold for removing
// the duplication rather than maintaining it.
//
// A LEAF MODULE, deliberately. The renderer needs this and cannot import
// wireless-credentials.ts, which pulls in the provider registry and with it the
// whole server-side provider graph. Nothing is imported here, so
// `@main/services/mask` costs the renderer bundle two constants and a regex —
// the same arrangement errors.ts, clamp.ts and spl-leq.ts already have.

/** What the SERVER writes into a config or state for a stored secret. */
export const MASK = "••••";

/**
 * What a form holds for a stored secret, and its password input shows as the
 * placeholder of an empty field (renderer/lib/mask-field.ts), never as its value.
 *
 * Longer than {@link MASK} and always has been: a four-bullet password field
 * reads as a four-character password. It lives beside MASK rather than in the
 * panel that renders it because {@link isMask} has to keep matching both, and
 * the reason it matches any run of bullets rather than one exact constant is
 * precisely that these two differ.
 */
export const FORM_MASK = "••••••••";

/**
 * Is this value a mask rather than a real credential?
 *
 * Any run of bullets, not just {@link MASK} or {@link FORM_MASK}. If only an
 * exact constant counted, a form echoing the other one back would store a row of
 * bullets AS the credential — and the real one would be gone with no way to tell
 * from the UI, which shows bullets either way.
 */
export function isMask(value: unknown): boolean {
  return typeof value === "string" && /^•+$/.test(value);
}

/**
 * Is there nothing in this credential field?
 *
 * WHITESPACE IS NOTHING. This was `value === ""` in seven places and
 * `value?.trim() || null` in the readers, so one field had two different answers
 * to the same question: `POST {"safeSpaceId":"   "}` stored three spaces, masked
 * as `"••••"` — which the SenSource panel reads as "an ID is stored", so the
 * notice went quiet — while getSensourceConfig trimmed the same value to null
 * and logged "SafeSpace is switched on but no space ID is stored". The one
 * surface that stays put beside the field the operator has to retype was the one
 * that said nothing.
 *
 * THE EMPTINESS DECISION ONLY. Nothing trims the stored value: a password may
 * legitimately begin or end with a space, and silently trimming one would break
 * a working login with nothing on screen to explain it. A field holding ONLY
 * whitespace is different — no credential this app handles is three spaces, and
 * a blank field and a whitespace field render identically anyway, so treating
 * them alike is the only way the UI can be honest about either.
 *
 * A NON-STRING IS NEITHER blank nor present. It is junk, and the fold rejects
 * it and leaves the stored credential alone — see foldConfigEntries. Folding
 * `null` in here as "blank" would make POST {"password":null} delete a working
 * password, which is the same bug from the other side.
 */
// Type guards: both answer "yes" only for a string, so a caller that stores the
// value keeps its narrowing instead of casting it back.
export function isBlankSecret(value: unknown): value is string {
  return typeof value === "string" && value.trim() === "";
}

/** Is there a real credential in this value? The question every mask asks —
 *  see {@link isBlankSecret} for why whitespace does not count and why a
 *  non-string is not a credential either. */
export function hasSecretValue(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** A credential somebody typed into this value: real, and not the mask a form
 *  sends back to mean "unchanged". What a save stores, and what lets a save
 *  that moves an address keep the credential, since it was typed for the new
 *  one. */
export function isTypedSecret(value: unknown): value is string {
  return hasSecretValue(value) && !isMask(value);
}

/**
 * The mask with something typed into it: "••••••••abc", or "•••abc" after a few
 * backspaces. What a field seeded with the mask sent when the typing landed after
 * the bullets instead of over them, so it is never a credential: saving it would
 * replace a working one with bullets and a fragment. The server refuses it (see
 * credential-fold.ts) and no field holds the mask as its value any more.
 */
export function isMaskWithText(value: unknown): boolean {
  return typeof value === "string" && !isMask(value) && value.includes(MASK[0]);
}
