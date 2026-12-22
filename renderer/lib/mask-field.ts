// A secret input never holds the mask the server sends for a stored credential.
//
// The mask was once the field's value, so typing after the bullets instead of
// over them sent "••••••••abc", and the server stored it as the credential (it
// now refuses one: credential-fold.ts). The field starts empty instead, with the
// mask as its placeholder, so what is typed is the whole new value. The form's
// own state still holds the mask: that is how it knows the field was left alone,
// and leaves it out of the save, or sends the mask, which keeps.

import type { KeyboardEvent } from "react";

import { isMask } from "@main/services/mask";

export interface SecretInputProps {
  value: string;
  placeholder: string;
  onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
}

/**
 * The props of a secret input whose form state is `value`: a mask shows as an
 * empty field with the mask for a placeholder, anything else as it is over
 * `placeholder`. `edit` is what the field's onChange calls.
 *
 * Backspace or Delete in a field still showing the mask clears it (`edit("")`):
 * the gesture that deleted the bullets when they were the value, so a stored
 * credential can still be taken out without typing something first.
 */
export function secretInputProps(value: unknown, placeholder: string, edit: (next: string) => void): SecretInputProps {
  if (typeof value === "string" && isMask(value)) {
    return {
      value: "",
      placeholder: value,
      onKeyDown: (e) => {
        if (e.key === "Backspace" || e.key === "Delete") edit("");
      },
    };
  }
  return { value: typeof value === "string" || typeof value === "number" ? String(value) : "", placeholder, onKeyDown: () => {} };
}
