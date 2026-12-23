// Persists the CONFIG portion of wireless connections (id, name, providerId,
// enabled, config, and a remembered certificate). Runtime fields
// (connection/message/certificateChange) are never persisted.

import { pinFromStored, toStoredPin } from "../providers/wireless/tls-certificate.js";
import { DataStore, keepUnreadableEntries } from "./data-store.js";
import { checked, optional, targetEntries } from "./restore-check.js";
import { WIRELESS_CONFIG_RULES, storedTargetProblem } from "./target-list.js";
import { allCredentialKeys, splitConfig } from "./wireless-credentials.js";
import { isRecord } from "../types/is-record.js";

export interface WirelessConnectionConfig {
  id: string;
  name: string;
  providerId: string;
  enabled: boolean;
  config: Record<string, unknown>;
  /** A StoredTlsPin, or whatever a damaged file holds in its place (see UnreadableTlsPin). */
  tlsPin?: unknown;
}

/**
 * This IS the DataStore — there is no wrapper.
 *
 * The object that used to sit here forwarded load() and save() verbatim and
 * added nothing else, in seven files. It had to be edited every time the store's
 * own API grew, and it hid update() and reload() from callers for no reason.
 */
const FILE = "wireless-connections.json";

/**
 * A connection a restore takes as it is (kept aside: no id, or no config) with
 * every credential dropped, wherever it sits, as a restore drops a valid one's:
 * the file never holds one, and a restore cannot write secrets.bin.
 */
function keptWithoutCredentials(entry: unknown): unknown {
  if (!isRecord(entry)) return entry;
  const keys = new Set(allCredentialKeys());
  const top = Object.fromEntries(Object.entries(entry).filter(([k]) => !keys.has(k)));
  return isRecord(entry.config) ? { ...top, config: splitConfig(entry.config).safe } : top;
}

export const wirelessStore = new DataStore<WirelessConnectionConfig[]>(FILE, [], "config", {
  keep: keepUnreadableEntries(FILE, "wireless", storedTargetProblem),
  // PATCH /api/wireless/connections/:id: a text name and provider, a boolean
  // enabled, an object config — and a credential in the config never reaches
  // this file, which splitConfig keeps out on a save. A restore cannot write
  // secrets.bin, so a credential in a restored config is dropped, not stored.
  // A remembered certificate comes back as the certificate and its date only:
  // fingerprints are worked out from it on load. Anything else stored there (a
  // damaged file, of any shape, which every backup of that box carries) is
  // restored as it is and loads as unreadable: nothing is sent to that base
  // station until a certificate is trusted.
  restoreCheck: checked((raw, _leaveOut, kept) =>
    targetEntries(raw, "the wireless connections", "wireless", WIRELESS_CONFIG_RULES, FILE, kept, (c, i) => {
      optional(c.providerId, "string", `wireless connection ${i + 1}'s provider`);
      const { tlsPin, ...rest } = c;
      const entry = { ...rest, config: splitConfig(c.config as Record<string, unknown>).safe };
      if (tlsPin === undefined) return entry;
      const pin = pinFromStored(tlsPin);
      return { ...entry, tlsPin: pin ? toStoredPin(pin) : tlsPin };
    }, keptWithoutCredentials),
  ),
});
