// credential-fold.ts — what one value in a credential field asks the server to do.
//
// A credential leaves the server as a mask and comes back as one when the
// operator did not retype it, so a save carries three intentions in the same
// field, plus junk:
//
//   a mask         keep what is stored (any run of bullets: see mask.isMask)
//   a mask with    refuse the whole save. Bullets plus typed text is what a field
//   text in it     seeded with the mask sent when typing landed after the bullets;
//                  storing it replaced a working credential with a corrupt one.
//                  The caller throws MaskWithTextRefused before writing anything
//   blank          clear it. Whitespace is blank (see mask.isBlankSecret). This
//                  case used to be missing from the integration fold, so no
//                  integration secret could be taken back out from its dialog
//   another string set it, untrimmed: a password may begin or end with a space
//   anything else  ignore it and say so. NOT String(value): String(null) is
//                  "null", which was once stored AS a SafeSpace id. Ignored rather
//                  than cleared, because deleting a working credential over a
//                  malformed body is the worse wrong answer
//
// The integration fold (integration-manager.ts foldConfigEntries) and the
// wireless fold (wireless-credentials.ts foldSecrets) read each field through this.
//
// Server-only. mask.ts is the renderer's leaf and stays one.

import { isBlankSecret, isMask, isMaskWithText } from "./mask.js";
import { Refused } from "./refused.js";

/** What a credential field's incoming value asks for. `type` names an ignored
 *  value's type, for a log line: never the value, this is a credential slot. */
export type SecretEdit =
  | { kind: "keep" }
  | { kind: "clear" }
  | { kind: "set"; value: string }
  | { kind: "refuse" }
  | { kind: "ignore"; type: string };

export function foldSecret(value: unknown): SecretEdit {
  if (isMask(value)) return { kind: "keep" };
  if (isMaskWithText(value)) return { kind: "refuse" };
  if (isBlankSecret(value)) return { kind: "clear" };
  if (typeof value === "string") return { kind: "set", value };
  return { kind: "ignore", type: value === null ? "null" : typeof value };
}

/**
 * A save carrying the mask with text in it, refused as a whole: 400, nothing
 * written. `labels` are the fields' names as the operator sees them, never values.
 */
export class MaskWithTextRefused extends Refused {
  constructor(labels: readonly string[]) {
    super(
      `${labels.join(", ")}: that looks like the hidden placeholder with text added, so nothing was saved. ` +
        "Clear the field and type the whole value.",
    );
  }
}
