// credential-fold.ts — what one value in a credential field asks the server to do.
//
//   a mask          keep the stored value (any run of bullets)
//   blank           clear it (whitespace counts as blank)
//   another string  set it untrimmed, since spaces can be part of a password
//   anything else   preserve the stored value and report the malformed input's type
//
// Server-only. mask.ts stays the renderer's leaf.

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
