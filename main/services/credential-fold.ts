// credential-fold.ts — what one value in a credential field asks the server to do.
//
// A credential comes back as a mask when the operator did not retype it, so one
// field carries four cases:
//
//   a mask         keep what is stored (any run of bullets: see mask.isMask)
//   blank          clear it (whitespace is blank: see mask.isBlankSecret)
//   another string set it, untrimmed: a password may begin or end with a space
//   anything else  ignore it and say so, never String(value) ("null" would be stored);
//                  not cleared, because a malformed body must not delete a working credential
//
// Server-only; mask.ts stays the renderer's leaf.

import { isBlankSecret, isMask } from "./mask.js";

/** What a credential field's incoming value asks for. `type` names an ignored
 *  value's type, for a log line: never the value, this is a credential slot. */
export type SecretEdit =
  | { kind: "keep" }
  | { kind: "clear" }
  | { kind: "set"; value: string }
  | { kind: "ignore"; type: string };

export function foldSecret(value: unknown): SecretEdit {
  if (isMask(value)) return { kind: "keep" };
  if (isBlankSecret(value)) return { kind: "clear" };
  if (typeof value === "string") return { kind: "set", value };
  return { kind: "ignore", type: value === null ? "null" : typeof value };
}
