// Split credentials before writing config, store them encrypted and mask them on readout. An incoming mask preserves the stored value.

import { providerRegistry } from "../providers/registry.js";
import { specteraTarget } from "../providers/wireless/sennheiser-spectera.js";
import type { CredentialTarget } from "./credential-target.js";

export { MASK, isMask } from "./mask.js";
import { MASK, hasSecretValue, isBlankSecret, isMask, isTypedSecret } from "./mask.js";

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

/**
 * Where a connection's credential is sent: its provider, and the host and port
 * that provider's driver dials. A provider change counts as a move, since the
 * credential was entered for a different device.
 *
 * Exported for the update path and for a config restore, which both drop a
 * credential whose target moved (see credential-target.ts).
 */
export function wirelessCredentialTarget(providerId: string, config: Record<string, unknown>): CredentialTarget {
  // A provider whose driver dials an address of its own reads it with the
  // driver's function, so the two cannot disagree. Compared by name, never
  // looked up by it: providerId arrives in a request body.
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

/**
 * The config a client may see, from the full in-memory one.
 *
 * Takes the config with credentials present and returns it with each replaced by
 * the mask (or "" when unset), so a caller cannot leak a password by forgetting
 * to strip it first.
 */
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
  ignored: { key: string; type: string }[];
}

export function foldSecrets(
  providerId: string,
  incoming: Record<string, unknown>,
  stored: Record<string, string>,
): SecretFold {
  const next = { ...stored };
  const cleared: string[] = [];
  const ignored: { key: string; type: string }[] = [];
  for (const key of credentialKeys(providerId)) {
    if (!(key in incoming)) continue;
    const value = incoming[key];
    if (isMask(value)) continue; // unchanged
    if (isBlankSecret(value)) { // explicit clear — whitespace is empty
      if (hasSecretValue(next[key])) cleared.push(key);
      delete next[key];
    } else if (typeof value === "string") {
      next[key] = value;
    } else {
      ignored.push({ key, type: value === null ? "null" : typeof value });
    }
  }
  return { next, cleared, ignored };
}

/** The credentials {@link foldSecrets} would store, for a caller with nothing to report. */
export function mergeSecrets(
  providerId: string,
  incoming: Record<string, unknown>,
  stored: Record<string, string>,
): Record<string, string> {
  return foldSecrets(providerId, incoming, stored).next;
}
