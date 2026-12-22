// Split credentials before writing config, store them encrypted and mask them on readout. An incoming mask preserves the stored value.

import { providerRegistry } from "../providers/registry.js";
import { specteraTarget } from "../providers/wireless/sennheiser-spectera.js";
import type { CredentialTarget } from "./credential-target.js";

export { MASK, isMask } from "./mask.js";
import { foldSecret } from "./credential-fold.js";
import { MASK, hasSecretValue, isTypedSecret } from "./mask.js";

/** The secrets-store slot for one connection's credentials. Per connection:
 *  two Spectera base stations are two different passwords. */
export const wirelessSecretSlot = (connId: string) => `wireless:${connId}`;

/** Which config keys for this provider hold a credential. */
export function credentialKeys(providerId: string): string[] {
  const schema = providerRegistry.getDescriptor(providerId)?.configSchema ?? [];
  return schema.filter((f) => f.type === "password").map((f) => f.key);
}

/** A provider change can set the new id before rebuilding config. Use the union so an old password is recognized even under a schema with no password field. */
export function allCredentialKeys(): string[] {
  const keys = new Set<string>();
  for (const d of providerRegistry.getDescriptors()) {
    for (const f of d.configSchema) if (f.type === "password") keys.add(f.key);
  }
  return [...keys];
}

/** Where a connection's credential is sent: provider plus the host and port its driver dials. A provider change counts as a move (see credential-target.ts). */
export function wirelessCredentialTarget(providerId: string, config: Record<string, unknown>): CredentialTarget {
  // Read with the driver's own function so the two cannot disagree. Compared by name, never looked up: providerId arrives in a request body.
  if (providerId === "sennheiser-spectera") return { ...specteraTarget(config), provider: providerId };
  const host = typeof config.host === "string" && config.host.trim() ? config.host.trim() : null;
  const port = typeof config.port === "number" && config.port > 0 ? config.port : null;
  return { host, port, provider: providerId };
}

/** Whether this provider's driver remembers the certificate its device
 *  presents. Compared by name, as above: providerId arrives in request bodies. */
export function pinsCertificate(providerId: string): boolean {
  return providerId === "sennheiser-spectera";
}

/** Split a full config into the part safe to persist and the part that is not. */
export function splitConfig(config: Record<string, unknown>): {
  safe: Record<string, unknown>;
  secret: Record<string, string>;
} {
  const keys = allCredentialKeys();
  const safe: Record<string, unknown> = { ...config };
  const secret: Record<string, string> = {};
  for (const key of keys) {
    const value = safe[key];
    delete safe[key];
    // The mask is not a value — it is the UI saying "unchanged". Never store it.
    if (isTypedSecret(value)) secret[key] = value;
  }
  return { safe, secret };
}

/** The config a client may see: each credential replaced by the mask, or "" when unset. */
export function publicConfig(
  providerId: string,
  config: Record<string, unknown>,
): Record<string, unknown> {
  const { safe } = splitConfig(config);
  for (const key of credentialKeys(providerId)) {
    const value = config[key];
    safe[key] = hasSecretValue(value) ? MASK : "";
  }
  return safe;
}

/** The config a driver needs: non-secret values plus the real credentials. */
export function withSecrets(
  safe: Record<string, unknown>,
  secret: Record<string, string>,
): Record<string, unknown> {
  return { ...safe, ...secret };
}

/** Keep credential key names separate from values for logging. */
export interface SecretFold {
  next: Record<string, string>;
  cleared: string[];
  /** The mask with text in it: the caller refuses the whole save (see credential-fold.ts). */
  refused: string[];
  ignored: { key: string; type: string }[];
}

export function foldSecrets(
  providerId: string,
  incoming: Record<string, unknown>,
  stored: Record<string, string>,
): SecretFold {
  const next = { ...stored };
  const cleared: string[] = [];
  const refused: string[] = [];
  const ignored: { key: string; type: string }[] = [];
  for (const key of credentialKeys(providerId)) {
    if (!(key in incoming)) continue;
    const edit = foldSecret(incoming[key]);
    if (edit.kind === "clear") {
      if (hasSecretValue(next[key])) cleared.push(key);
      delete next[key];
    } else if (edit.kind === "set") next[key] = edit.value;
    else if (edit.kind === "refuse") refused.push(key);
    else if (edit.kind === "ignore") ignored.push({ key, type: edit.type });
  }
  return { next, cleared, refused, ignored };
}

/** The credentials {@link foldSecrets} would store, for a caller with nothing to report. */
export function mergeSecrets(
  providerId: string,
  incoming: Record<string, unknown>,
  stored: Record<string, string>,
): Record<string, string> {
  return foldSecrets(providerId, incoming, stored).next;
}
