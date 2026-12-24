// Persists the ServiceCue web-publishing settings: whether it is on, and the
// address of the page it publishes to.
//
// The publishing TOKEN is not here. This file is a "config" store, so it rides in
// every config snapshot and every automatic backup — bundles the app presents as
// safe to keep on a drive — and a credential in it would leave the machine with
// them. The token is in the encrypted secrets store, WITH the origin it was saved
// for, and is read back only for that origin: a token paired with another address
// by a failed write or a second request reads as no token at all.

import { urlWithoutCredentials } from "./video/redact-url.js";
import { DataStore } from "./data-store.js";
import { asObject, checked, NOT_SHOWN, restoredAround } from "./restore-check.js";
import { PUBLISH_SECRET_SLOT } from "./secret-slots.js";
import { secretsStore } from "./secrets.js";
import { parsePublishUrl, type PublishOrigin } from "./servicecue-publish-rules.js";

export interface ServiceCuePublishSettings {
  /** Whether the server pushes ServiceCue's data out. */
  enabled: boolean;
  /** The page's origin ("https://host"), or "" before one is set. */
  url: string;
}

export const DEFAULT_PUBLISH_SETTINGS: ServiceCuePublishSettings = { enabled: false, url: "" };

export const servicecuePublishStore = new DataStore<ServiceCuePublishSettings>(
  "servicecue-publish.json",
  DEFAULT_PUBLISH_SETTINGS,
  "config",
  {
    // POST /api/servicecue/publish: enabled a boolean, the address empty or one
    // parsePublishUrl takes (kept as its origin), and no publishing without one.
    // One bad field never refuses the backup: it falls back to publishing off with
    // no address (never the bad value, so nothing is published that a save would not
    // allow), said on a [config-snapshot] line. Only a file that is not an object
    // is refused.
    restoreCheck: checked((raw) => {
      const s = asObject(raw, "the publishing settings");
      const off = (what: string, value: unknown, why: string, url: string) => {
        // An address is shown without its user and password, which is what one refused here may
        // carry; a value that is not text is not shown.
        restoredAround("servicecue-publish", `servicecue-publish.json ${what}`, typeof value === "string" ? urlWithoutCredentials(value) : NOT_SHOWN, `restored as publishing off${url ? "" : " with no page address"}${why}`);
        return { ...s, enabled: false, url };
      };
      if (s.url !== undefined && typeof s.url !== "string") return off("url", s.url, "", "");
      const text = typeof s.url === "string" ? s.url.trim() : "";
      let origin = "";
      if (text) {
        const parsed = parsePublishUrl(text);
        if (!parsed.ok) return off("url", s.url, ` (${parsed.message})`, "");
        origin = parsed.origin;
      }
      if (s.enabled !== undefined && typeof s.enabled !== "boolean") return off("enabled", s.enabled, "", origin);
      if (s.enabled === true && !origin) return off("enabled", s.enabled, ", as there is no page address", "");
      return { ...s, url: origin };
    }),
  },
);

/** The token saved for `origin`, or "" when none is, or when the one saved is for another address. */
export async function readPublishToken(origin: string): Promise<string> {
  const slot = await secretsStore.getSecrets(PUBLISH_SECRET_SLOT);
  return slot.origin === origin ? (slot.token ?? "") : "";
}

/** Save `token` for `origin`, replacing whatever was saved: one write, so the two cannot part. */
export function savePublishToken(origin: PublishOrigin, token: string): Promise<void> {
  return secretsStore.setSecrets(PUBLISH_SECRET_SLOT, { origin, token });
}

export function forgetPublishToken(): Promise<void> {
  return secretsStore.clearSecrets(PUBLISH_SECRET_SLOT);
}
