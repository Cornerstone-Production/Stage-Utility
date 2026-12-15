// main/services/video/feed-input.ts — validate operator input for a feed source.

import { PUSH_PROTOCOLS, EMBED_PLAYERS, type VideoSourceKind, type VideoSource } from "../../types/video.js";
import type { CredentialTarget } from "../credential-target.js";
import { isRecord, storedOr } from "../../types/is-record.js";
import { parseAudioFields, type AudioFields } from "./audio-input.js";
import { normalizeEmbedRef } from "./embed.js";
import { hasUserinfo } from "../http-origin.js";

/** The source kinds this build offers. One set, so the routes and a config
 *  restore cannot disagree about which kinds a feed may be. */
export const OFFERED_KINDS: ReadonlySet<VideoSourceKind> = new Set<VideoSourceKind>(["pull", "push", "embed", "external"]);

/** Longest name a feed may have, after trimming. */
export const MAX_NAME_LENGTH = 60;

/** Longest address a pull or external feed may have: a camera's is far shorter, and
 *  each one rides every video:state push. */
export const MAX_URL_LENGTH = 2048;

/** Most feeds one server keeps. Every feed rides every video:state push and the
 *  relay's config, so an add or an import that would pass it is refused. */
export const MAX_FEEDS = 200;

function isOneOf<T extends string>(list: readonly T[], v: unknown): v is T {
  return typeof v === "string" && (list as readonly string[]).includes(v);
}

/** Printable ASCII, space to tilde — what an encoder's own settings page
 *  takes for an SRT passphrase, and what makes the length rule's
 *  "characters" the same count as MediaMTX's bytes. */
const PLAIN_ASCII = /^[\x20-\x7E]*$/;

/** The pull schemes that carry the password inside an encrypted connection. */
const ENCRYPTED_PULL_SCHEMES = new Set(["https:", "rtsps:"]);

/**
 * Where a pull feed's stored password is sent: the camera's host, and whether
 * the connection to it is encrypted. Null for a source that is not a pull with
 * an address that parses, which takes no password. Takes `unknown` because the
 * update and import paths ask before the source is validated (see
 * video-service.ts's updateFeed).
 *
 * The host and not the port, unlike an integration's target: one camera serves
 * RTSP, SRT and HLS on ports of its own, and moving a feed between them is an
 * ordinary edit, where the kept password is already held to the SRT passphrase
 * rule (passphraseProblem). Encrypted or not, so an edit cannot take the
 * password from rtsps or https down to a scheme that sends it in the clear.
 */
/** A pull or external feed's address, the one string a feed holds that MAX_URL_LENGTH bounds. */
export function feedUrlOf(source: unknown): string | undefined {
  return isRecord(source) && (source.kind === "pull" || source.kind === "external") && typeof source.url === "string" ? source.url : undefined;
}

export function pullCredentialTarget(source: unknown): CredentialTarget | null {
  if (typeof source !== "object" || source === null) return null;
  const s = source as Record<string, unknown>;
  if (s.kind !== "pull" || typeof s.url !== "string") return null;
  let url: URL;
  try {
    url = new URL(s.url);
  } catch {
    return null;
  }
  return { host: url.hostname || null, encrypted: ENCRYPTED_PULL_SCHEMES.has(url.protocol) };
}

/** `problem` (from passphraseProblem), said for a stored password that an SRT
 *  address would take over — the one place the operator did not just type it. */
export function keptPassphraseError(problem: string): string {
  return `${problem} The password saved for this feed would be used; enter a new one.`;
}

/** Why `passphrase` is not one MediaMTX accepts for an SRT pull, or null. */
export function passphraseProblem(passphrase: string): string | null {
  if (!PLAIN_ASCII.test(passphrase)) return "An SRT passphrase can use only plain letters, digits, spaces and punctuation.";
  if (passphrase.length < 10 || passphrase.length > 80) return "An SRT passphrase must be 10 to 80 characters long.";
  return null;
}

/**
 * `keptPassword` is the password already stored for the feed being edited,
 * which an input that carries none leaves in place. An SRT address takes the
 * stored one as its passphrase, so it is held to the same rules as one typed
 * now: an RTSP password changed over to an SRT address would otherwise save,
 * and then be refused by the relay on every dial.
 */
export function parseFeedInput(
  body: unknown,
  allowKinds: ReadonlySet<VideoSourceKind>,
  keptPassword?: string,
  /** The address this feed has now, which is exempt from MAX_URL_LENGTH: one saved
   *  before the cap still saves back with the rest of an edit, and still restores. */
  storedUrl?: string,
): ({ ok: true; name: string; source: VideoSource; password?: string } & AudioFields) | { ok: false; error: string } {
  if (!isRecord(body)) {
    return { ok: false, error: "Invalid input." };
  }

  const obj = body;

  // Validate name
  if (obj.name === undefined) {
    return { ok: false, error: "Name is required." };
  }
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (name.length === 0 || name.length > MAX_NAME_LENGTH) {
    return { ok: false, error: `Name must be 1–${MAX_NAME_LENGTH} characters.` };
  }

  // Validate source exists and has kind
  if (typeof obj.source !== "object" || obj.source === null) {
    return { ok: false, error: "Source is required." };
  }
  const source = obj.source as Record<string, unknown>;
  if (typeof source.kind !== "string") {
    return { ok: false, error: "Source kind is required." };
  }

  const kind = source.kind as VideoSourceKind;
  if (!allowKinds.has(kind)) {
    return { ok: false, error: `This build does not offer ${kind}.` };
  }

  // Only a feed the relay carries has audio to convert: an embed or an external
  // address ignores both fields, so changing a feed's kind never trips over what
  // the old kind left behind.
  const audio = parseAudioFields(obj);
  if (!audio.ok) return audio;
  const audioFields = kind === "pull" || kind === "push" ? audio.fields : {};

  if ((kind === "pull" || kind === "external") && typeof source.url === "string" && !storedOr(source.url, storedUrl, (u) => u.length <= MAX_URL_LENGTH)) {
    return { ok: false, error: `The address must be at most ${MAX_URL_LENGTH} characters.` };
  }

  // Validate per kind
  if (kind === "external") {
    if (typeof source.url !== "string") {
      return { ok: false, error: "External source URL is required." };
    }
    try {
      const u = new URL(source.url);
      if (u.protocol !== "http:" && u.protocol !== "https:") {
        return { ok: false, error: "External URL must be http or https." };
      }
      // Not pull's "their own fields" wording: this kind has no such fields.
      if (hasUserinfo(u)) {
        return { ok: false, error: "Take the username and password out of the address: browsers refuse to play one that carries them." };
      }
      return { ok: true, name, source: { kind: "external", url: source.url } };
    } catch {
      return { ok: false, error: "External URL is invalid." };
    }
  }

  if (kind === "pull") {
    if (typeof source.url !== "string") {
      return { ok: false, error: "Pull source URL is required." };
    }

    let url: URL;
    try {
      url = new URL(source.url);
    } catch {
      return { ok: false, error: "Pull source URL is invalid." };
    }

    const validProtocols = ["rtsp:", "rtsps:", "srt:", "http:", "https:"];
    if (!validProtocols.includes(url.protocol)) {
      return { ok: false, error: "Pull source protocol must be rtsp, rtsps, srt, http, or https." };
    }

    // `rtsp://` and `srt://` alone parse, with an empty host, and saved a feed
    // that could never play. The editor's own check says the same words.
    if (url.hostname === "") {
      return { ok: false, error: "Enter the address, including what comes after the scheme (for example rtsp://192.0.2.10/stream)." };
    }

    if (hasUserinfo(url)) {
      return { ok: false, error: "Put the username and password in their own fields, not the address." };
    }

    // The address is stored in video-feeds.json and broadcast on video:state
    // and /api/video/feeds; the Password field is kept in the secrets store
    // and never sent anywhere. The key is matched without regard to case.
    if (url.protocol === "srt:" && [...url.searchParams.keys()].some((key) => key.toLowerCase() === "passphrase")) {
      return { ok: false, error: "Put the SRT passphrase in the Password field, not the address." };
    }

    const username = typeof source.username === "string" ? source.username : "";
    if (username.length > 100) {
      return { ok: false, error: "Username must be at most 100 characters." };
    }

    if (obj.password !== undefined && typeof obj.password !== "string") {
      return { ok: false, error: "The password must be text." };
    }
    const password = typeof obj.password === "string" ? obj.password : undefined;
    if (password && password.length > 200) {
      return { ok: false, error: "Password must be at most 200 characters." };
    }

    // SRT authenticates a pull by passphrase alone (reconcile-plan.ts's
    // pullSource puts it in the query and has nowhere for a username), and
    // MediaMTX refuses a passphrase outside 10 to 80 bytes on every dial,
    // for as long as the feed exists. Plain ASCII only, so a character is a
    // byte and the length sentence is exact.
    if (url.protocol === "srt:") {
      if (username !== "") return { ok: false, error: "SRT uses a passphrase only, no username: leave Username empty." };
      const passphrase = password ?? keptPassword;
      const problem = passphrase ? passphraseProblem(passphrase) : null;
      if (problem) {
        return { ok: false, error: password === undefined ? keptPassphraseError(problem) : problem };
      }
    }

    const result: { ok: true; name: string; source: VideoSource; password?: string } & AudioFields = {
      ok: true,
      name,
      source: {
        kind: "pull",
        url: source.url,
        username,
      },
      ...audioFields,
    };
    // `!== undefined`, not truthy: `password: ""` is how an update explicitly
    // CLEARS a stored password (video-service.ts's updateFeed), and a truthy
    // check here dropped that "" on the floor before it ever reached the
    // caller, so a PATCH carrying it silently left the old password in place
    // — the same bug class CLAUDE.md names for wireless.
    if (password !== undefined) result.password = password;
    return result;
  }

  if (kind === "push") {
    if (typeof source.protocol !== "string") {
      return { ok: false, error: "Push source protocol is required." };
    }
    if (!isOneOf(PUSH_PROTOCOLS, source.protocol)) {
      return { ok: false, error: `Push protocol must be one of: ${PUSH_PROTOCOLS.join(", ")}.` };
    }
    return { ok: true, name, source: { kind: "push", protocol: source.protocol }, ...audioFields };
  }

  if (kind === "embed") {
    if (typeof source.player !== "string") {
      return { ok: false, error: "Embed player is required." };
    }
    if (!isOneOf(EMBED_PLAYERS, source.player)) {
      return { ok: false, error: `Embed player must be one of: ${EMBED_PLAYERS.join(", ")}.` };
    }
    if (typeof source.ref !== "string") {
      return { ok: false, error: "Embed ref is required." };
    }

    const normalized = normalizeEmbedRef(source.player, source.ref);
    if (!normalized.ok) {
      return { ok: false, error: normalized.error };
    }

    return {
      ok: true,
      name,
      source: {
        kind: "embed",
        player: source.player,
        ref: normalized.ref,
      },
    };
  }

  return { ok: false, error: "Unknown source kind." };
}

export function externalProtocol(url: string): "whep" | "hls" {
  const u = new URL(url);
  return u.pathname.endsWith(".m3u8") ? "hls" : "whep";
}
