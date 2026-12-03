// wireless-credentials.ts — keep wireless passwords out of the config store.
//
// A wireless connection's `config` is provider-defined, and for Sennheiser
// Spectera it contains the base station's API password. That whole object used
// to be persisted verbatim in wireless-connections.json, returned unmasked by
// GET /api/wireless/connections, broadcast over SSE, and — because the file is
// in CONFIG_FILES — written into every config snapshot, directly contradicting
// what the snapshot tells the operator ("secrets are not included, so the file
// is safe to store").
//
// Credentials now follow the same route integration secrets already take: split
// out of the config on the way to disk, stored encrypted, and replaced with a
// mask on the way out. The mask is the same "••••" integration-manager uses, and
// means the same thing — "a value is set, and it is not being shown to you". An
// incoming config that still carries the mask is saying "leave it alone", which
// is what lets the UI round-trip a form it never received the real value for.

import { providerRegistry } from "../providers/registry.js";
import { specteraTarget } from "../providers/wireless/sennheiser-spectera.js";
import type { CredentialTarget } from "./credential-target.js";

// The mask and the test for it live in mask.ts, which the RENDERER can import —
// this module cannot be imported there, because providerRegistry above pulls in
// the whole server-side provider graph. Re-exported rather than moved out of
// sight: this file's callers and its own test read `MASK` from here.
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

/**
 * Every key that is a credential for ANY registered provider.
 *
 * Stripping keys off the CURRENT provider's schema is not enough. Changing a
 * connection's provider assigns the new id before the config is rebuilt, and only
 * Spectera declares a password — so switching a configured Spectera to any other
 * provider made credentialKeys() return [] while the real password was still
 * sitting in conn.config. Every guard became a no-op at once: the plaintext went
 * into wireless-connections.json (and therefore into config snapshots) and came
 * back unmasked from GET /api/wireless/connections. One click in the panel.
 *
 * So anything that removes or masks a credential works from the union. Only the
 * merge semantics, which reason about the incoming patch, stay provider-specific.
 */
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
  // Deliberately takes no providerId: it splits on the union, so it cannot be
  // weakened by being handed the wrong provider. See allCredentialKeys.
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
  // Strip on the union so nothing can slip through, then re-add placeholders only
  // for THIS provider's fields — a phantom `password` on a provider that has none
  // would show up as an empty field the panel never asked for.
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

/** What folding a patch into the stored credentials did. Key NAMES only. */
export interface SecretFold {
  /** The credentials to store. */
  next: Record<string, string>;
  /** Keys that held a value and were cleared by an explicit blank. */
  cleared: string[];
  /** Keys whose incoming value was not a string, with its type; left as they were. */
  ignored: { key: string; type: string }[];
}

/**
 * Fold an incoming patch into the stored credentials.
 *
 * A masked or absent value keeps what is already stored; an empty string is an
 * explicit clear. Without this an operator editing only the IP would blank the
 * password, because the form posts back the mask it was given.
 *
 * Returns what it cleared and what it ignored, so the caller can say so: a
 * cleared credential has no other trace, and a silently skipped one is how an
 * operator concludes the field is broken. integration-manager's fold logs both.
 */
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
