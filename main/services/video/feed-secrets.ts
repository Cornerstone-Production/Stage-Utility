// main/services/video/feed-secrets.ts — a feed's secret slot: one rule for an
// add, an edit and an import. The service does the write and the log.

import { randomInt } from "node:crypto";

import type { VideoSourceKind } from "../../types/video.js";

/** A push feed's publish password: 16 base62 characters from randomInt, not
 *  byte-mod-62, which biases the first 8 chars. */
const PASSWORD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
export function generatePushPassword(): string {
  let out = "";
  for (let i = 0; i < 16; i++) out += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)];
  return out;
}

/** A file's publish password is held to the shape this server makes: it ends up
 *  inside an SRT stream id, an RTMP query and the relay's config. */
export const PUSH_PASSWORD_FORMAT = /^[A-Za-z0-9]{16,64}$/;

/** "leftBehind" clears what an earlier feed of the same id left, and is logged. */
export type SecretChange = "keep" | "clear" | "leftBehind" | "mint" | { set: string };

/**
 * `oldKind` is undefined for a new feed; `held` is whether the slot holds a
 * password now. A password given is stored (only pull, or push from a file,
 * carries one); "" clears. Push is minted on becoming push. A new feed of any
 * other kind starts empty. Pull never inherits another kind's; leaving pull or
 * push clears. An existing feed that keeps its kind and carries none keeps.
 */
export function secretChange(oldKind: VideoSourceKind | undefined, newKind: VideoSourceKind, password: string | undefined, held: boolean): SecretChange {
  if (password) return { set: password };
  if (newKind === "push") return oldKind === "push" ? "keep" : "mint";
  if (oldKind === undefined) return held ? "leftBehind" : "keep";
  if (newKind === "pull") return oldKind === "pull" && password === undefined ? "keep" : "clear";
  return oldKind === "pull" || oldKind === "push" ? "clear" : "keep";
}
