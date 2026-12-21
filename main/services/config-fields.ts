// config-fields.ts — the settings fields that most integrations declare the same
// way: a host, a port, a secret. A field that carries help text, a default or a
// condition is written out where it is declared.

import type { ConfigField } from "../types/integrations.js";

const withPlaceholder = (placeholder: string | undefined): { placeholder?: string } => (placeholder === undefined ? {} : { placeholder });

export function hostField(label: string, placeholder?: string): ConfigField {
  return { key: "host", label, type: "text", ...withPlaceholder(placeholder) };
}

export function portField(label: string, placeholder?: string): ConfigField {
  return { key: "port", label, type: "number", ...withPlaceholder(placeholder) };
}

export function secretField(key: string, label: string, placeholder?: string): ConfigField {
  return { key, label, type: "password", ...withPlaceholder(placeholder) };
}
