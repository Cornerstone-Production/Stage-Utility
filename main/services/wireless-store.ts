// Persists the CONFIG portion of wireless connections (id, name, providerId,
// enabled, config, and a remembered certificate). Runtime fields
// (connection/message/certificateChange) are never persisted.

import { isStoredPinShape, pinFromStored, toStoredPin } from "../providers/wireless/tls-certificate.js";
import { DataStore } from "./data-store.js";
import { checked, optional, refuse, targetEntries } from "./restore-check.js";
import { splitConfig } from "./wireless-credentials.js";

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
export const wirelessStore = new DataStore<WirelessConnectionConfig[]>("wireless-connections.json", [], "config", {
  // PATCH /api/wireless/connections/:id: a text name and provider, a boolean
  // enabled, an object config — and a credential in the config never reaches
  // this file, which splitConfig keeps out on a save. A restore cannot write
  // secrets.bin, so a credential in a restored config is dropped, not stored.
  // A remembered certificate comes back as the certificate and its date only:
  // fingerprints are worked out from it on load. One that cannot be read (a
  // damaged file, which every backup of that box carries) is restored as it is:
  // nothing is sent to that base station until a certificate is trusted.
  restoreCheck: checked((raw) =>
    targetEntries(raw, "the wireless connections").map((c, i) => {
      optional(c.providerId, "string", `wireless connection ${i + 1}'s provider`);
      const { tlsPin, ...rest } = c;
      const entry = { ...rest, config: splitConfig((c.config ?? {}) as Record<string, unknown>).safe };
      if (tlsPin === undefined) return entry;
      if (!isStoredPinShape(tlsPin)) refuse(`wireless connection ${i + 1}'s remembered certificate is not a certificate with a date it was trusted`);
      const pin = pinFromStored(tlsPin);
      return { ...entry, tlsPin: toStoredPin(pin ?? tlsPin) };
    }),
  ),
});
