// mask.ts — "a value is set, and it is not being shown to you", said once.
//
// A credential leaves the server as a run of bullets and comes back as one when
// the operator did not retype it; both halves decide here what counts as a mask.
//
// A LEAF MODULE, deliberately: the renderer imports it and cannot import
// wireless-credentials.ts (the whole server-side provider graph). Nothing is imported here.

/** What the SERVER writes into a config or state for a stored secret. */
export const MASK = "••••";

/** What a password INPUT is seeded with: longer than {@link MASK} so a field does not read as a 4-character password. */
export const FORM_MASK = "••••••••";

/**
 * Is this value a mask rather than a real credential? Any run of bullets, so the
 * two masks round-trip: an exact-constant match would store the other one AS the credential.
 */
export function isMask(value: unknown): boolean {
  return typeof value === "string" && /^•+$/.test(value);
}

/** Does the state say a secret is stored for this field? The same question as {@link isMask}. */
export function isSecretStored(value: unknown): boolean {
  return isMask(value);
}

/**
 * Is there nothing in this credential field? Whitespace is blank. Nothing is
 * trimmed, because a password may begin or end with a space. A non-string is
 * neither blank nor present: the fold ignores it rather than clearing the stored credential.
 */
// Type guards: both answer "yes" only for a string, so a caller that stores the
// value keeps its narrowing instead of casting it back.
export function isBlankSecret(value: unknown): value is string {
  return typeof value === "string" && value.trim() === "";
}

/** Is there a real credential in this value? See {@link isBlankSecret}. */
export function hasSecretValue(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** A credential somebody typed: real, and not the mask a form sends back to mean "unchanged". */
export function isTypedSecret(value: unknown): value is string {
  return hasSecretValue(value) && !isMask(value);
}
