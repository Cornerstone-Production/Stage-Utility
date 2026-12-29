// main/services/video/feed-transfer.ts — moving feeds between servers.
//
// The pure half of the video-only export and import: the file's shape and its
// refusals, the export query, and the comparison that both the review screen and
// the import itself read. One comparison, so what the review promises is what the
// import does.
//
// Nothing here writes a store or logs. VideoService owns the writes (it holds the
// reconcile and publish machinery) and the log lines.

import { pkgVersion } from "../app-version.js";
import { choiceList } from "../automation-param-validation.js";
import { settingsStore } from "../settings-store.js";
import {
  type FeedDifference,
  type ImportFeedPreview,
  type ImportPreview,
  type VideoFeed,
  type VideoFeedsBundle,
  type VideoFeedsFile,
  type VideoPorts,
  type VideoSource,
  type VideoSourceKind,
} from "../../types/video.js";
import { audioFieldsOf, resolveAudioFields, type AudioFields } from "./audio-input.js";
import { FEED_ID_PATTERN, isReservedFeedId } from "./feed-id.js";
import { PUSH_PASSWORD_FORMAT } from "./feed-secrets.js";
import { feedUrlOf, keptPassphraseError, MAX_FEEDS, MAX_NAME_LENGTH, parseFeedInput, passphraseProblem, pullCredentialTarget } from "./feed-input.js";
import { credentialTargetMoved } from "../credential-target.js";
import { PORT_KEYS, parsePorts } from "./ports.js";
import { isRecord } from "../../types/is-record.js";

export const VIDEO_FEEDS_BUNDLE_KIND = "stage-utility-video-feeds";

// ── The file ────────────────────────────────────────────────────────────────

/**
 * Refuses a file that is not a usable video feeds export, by naming what is
 * wrong. Structural problems only: a feed whose OWN content this build cannot
 * take (a kind it does not offer, say) is not a reason to refuse the file; the
 * review marks it invalid and the import skips it.
 */
export function assertVideoBundle(raw: unknown, currentPorts: VideoPorts): VideoFeedsBundle {
  if (!isRecord(raw)) throw new Error("That is not a video feeds file.");
  if (raw.kind !== VIDEO_FEEDS_BUNDLE_KIND) {
    const found = typeof raw.kind === "string" && raw.kind !== "" ? `"${raw.kind.slice(0, 60)}"` : "unknown";
    throw new Error(`That is a ${found} file, not a video feeds export.`);
  }
  if (raw.version !== 1) {
    throw new Error(`This video feeds file is version ${String(raw.version).slice(0, 20)}; this server reads version 1.`);
  }
  if (!Array.isArray(raw.feeds)) throw new Error("That file has no list of feeds in it.");
  if (raw.feeds.length > MAX_FEEDS) throw new Error(`The file lists ${raw.feeds.length} feeds; this server keeps at most ${MAX_FEEDS}.`);

  const seen = new Set<string>();
  for (const [i, entry] of raw.feeds.entries()) {
    if (!isRecord(entry)) throw new Error(`Feed ${i + 1} in the file is not an object.`);
    const id = entry.id;
    if (typeof id !== "string" || !FEED_ID_PATTERN.test(id) || isReservedFeedId(id)) {
      throw new Error(`Feed ${i + 1} in the file has an id this server cannot use.`);
    }
    if (seen.has(id)) throw new Error(`The file lists the feed id "${id}" more than once.`);
    seen.add(id);
  }

  let ports: VideoPorts | undefined;
  if (raw.ports !== undefined) {
    const parsed = parsePorts(raw.ports, currentPorts);
    if (!parsed.ok) throw new Error(`The relay ports in the file are not usable: ${parsed.error}`);
    ports = parsed.ports;
  }

  return {
    kind: VIDEO_FEEDS_BUNDLE_KIND,
    version: 1,
    appVersion: typeof raw.appVersion === "string" ? raw.appVersion : "",
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
    source: { server: isRecord(raw.source) && typeof raw.source.server === "string" ? raw.source.server : "" },
    feeds: raw.feeds as VideoFeedsBundle["feeds"],
    ...(ports ? { ports } : {}),
  };
}

// ── Export ──────────────────────────────────────────────────────────────────

export interface ExportOptions {
  /** Feed ids to export; null means every feed. */
  feeds: string[] | null;
  ports: boolean;
  passwords: boolean;
}

/** `?feeds=a,b`: the ids to export, null for every feed. A refusal names the reason. */
export function parseFeedIds(
  raw: string | null,
  localIds: ReadonlySet<string>,
): { ok: true; ids: string[] | null } | { ok: false; error: string } {
  if (raw === null) return { ok: true, ids: null };
  const ids = choiceList(raw);
  if (ids.length === 0) return { ok: false, error: "feeds names no feed; leave it out to export every feed." };
  const unknown = ids.filter((id) => !localIds.has(id));
  if (unknown.length) {
    return { ok: false, error: `No such feed: ${unknown.slice(0, 5).map((id) => id.slice(0, 40)).join(", ")}.` };
  }
  return { ok: true, ids: [...new Set(ids)] };
}

/**
 * The export file. A password is read from `readPassword` (the stored secret) and
 * only for a pull or push feed that has one; nothing is ever minted here.
 */
export async function buildVideoBundle(
  file: VideoFeedsFile,
  options: ExportOptions,
  readPassword: (feedId: string) => Promise<string | undefined>,
): Promise<VideoFeedsBundle> {
  const wanted = options.feeds ? new Set(options.feeds) : null;
  const feeds: VideoFeedsBundle["feeds"] = [];
  for (const f of file.feeds) {
    if (wanted && !wanted.has(f.id)) continue;
    const entry: VideoFeedsBundle["feeds"][number] = { id: f.id, name: f.name, source: f.source, ...audioFieldsOf(f) };
    if (options.passwords && (f.source.kind === "pull" || f.source.kind === "push")) {
      const password = await readPassword(f.id);
      if (password) entry.password = password;
    }
    feeds.push(entry);
  }
  const settings = await settingsStore.load();
  return {
    kind: VIDEO_FEEDS_BUNDLE_KIND,
    version: 1,
    appVersion: pkgVersion(),
    createdAt: new Date().toISOString(),
    source: { server: settings.appName || "Stage Utility" },
    feeds,
    ...(options.ports ? { ports: file.ports } : {}),
  };
}

// ── Import: one comparison for the review and the write ──────────────────────

/** One file feed, compared with what is here. `parsed` is set unless invalid. */
export interface FeedPlan {
  preview: ImportFeedPreview;
  parsed?: { name: string; source: VideoSource; password?: string } & AudioFields;
}

/** The audio settings, here and in the file, compared as a person reads them. */
function audioDifferences(here: AudioFields, file: AudioFields): FeedDifference[] {
  const a = resolveAudioFields(here);
  const b = resolveAudioFields(file);
  const out: FeedDifference[] = [];
  if (a.audioConversion !== b.audioConversion) out.push({ field: "audioConversion", here: a.audioConversion, file: b.audioConversion });
  if (a.audioSourceUrl !== b.audioSourceUrl) out.push({ field: "audioSourceUrl", here: a.audioSourceUrl, file: b.audioSourceUrl });
  return out;
}

function sourceDifferences(here: VideoSource, file: VideoSource): FeedDifference[] {
  if (here.kind !== file.kind) return [{ field: "kind", here: here.kind, file: file.kind }];
  const out: FeedDifference[] = [];
  const diff = (field: FeedDifference["field"], a: string, b: string): void => {
    if (a !== b) out.push({ field, here: a, file: b });
  };
  if (here.kind === "pull" && file.kind === "pull") {
    diff("url", here.url, file.url);
    diff("substreamUrl", here.substreamUrl ?? "", file.substreamUrl ?? "");
    diff("username", here.username, file.username);
  } else if (here.kind === "push" && file.kind === "push") {
    diff("protocol", here.protocol, file.protocol);
  } else if (here.kind === "embed" && file.kind === "embed") {
    diff("player", here.player, file.player);
    diff("ref", here.ref, file.ref);
  } else if (here.kind === "external" && file.kind === "external") {
    diff("url", here.url, file.url);
  } else if (here.kind === "resi" && file.kind === "resi") {
    diff("device", here.device, file.device);
    diff("id", here.id, file.id);
  }
  return out;
}

/** The password this file carries for a feed, or why it cannot be used. Only a
 *  pull or push feed has one; on any other kind it is ignored. */
function filePassword(
  entry: Record<string, unknown>,
  parsed: { source: VideoSource; password?: string },
): { ok: true; password?: string } | { ok: false; error: string } {
  const kind = parsed.source.kind;
  if (kind !== "pull" && kind !== "push") return { ok: true };
  if (entry.password === undefined) return { ok: true };
  if (typeof entry.password !== "string") return { ok: false, error: "The password must be text." };
  if (entry.password === "") return { ok: true };
  if (kind === "pull") return { ok: true, password: parsed.password };
  if (!PUSH_PASSWORD_FORMAT.test(entry.password)) {
    return { ok: false, error: "The publish password in the file is not one this server accepts." };
  }
  return { ok: true, password: entry.password };
}

/** Every feed in the file, classified against `here`. */
export async function planImport(
  bundle: VideoFeedsBundle,
  here: VideoFeed[],
  readPassword: (feedId: string) => Promise<string | undefined>,
  kinds: ReadonlySet<VideoSourceKind>,
): Promise<FeedPlan[]> {
  const local = new Map(here.map((f) => [f.id, f]));
  const plans: FeedPlan[] = [];
  for (const entry of bundle.feeds as unknown as Record<string, unknown>[]) {
    const id = entry.id as string;
    const source = isRecord(entry.source) ? entry.source : null;
    // Echoed in the review as the file has them, so cut to what a valid feed could hold.
    const rawKind = source && typeof source.kind === "string" ? source.kind.slice(0, 20) : "unknown";
    const label = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim().slice(0, MAX_NAME_LENGTH) : id;
    const invalid = (error: string): FeedPlan => ({
      preview: { id, name: label, kind: rawKind, status: "invalid", differences: [], error },
    });

    const parsed = parseFeedInput(entry, kinds, undefined, feedUrlOf(local.get(id)?.source));
    if (!parsed.ok) {
      plans.push(invalid(parsed.error));
      continue;
    }
    const pw = filePassword(entry, parsed);
    if (!pw.ok) {
      plans.push(invalid(pw.error));
      continue;
    }

    const base = {
      id,
      name: parsed.name,
      kind: parsed.source.kind as string,
      ...(pw.password !== undefined ? { filePassword: true } : {}),
    };
    const parsedOut = { name: parsed.name, source: parsed.source, ...audioFieldsOf(parsed), ...(pw.password !== undefined ? { password: pw.password } : {}) };
    const existing = local.get(id);
    if (!existing) {
      plans.push({ preview: { ...base, status: "new", differences: [] }, parsed: parsedOut });
      continue;
    }

    const differences: FeedDifference[] = [];
    if (existing.name !== parsed.name) differences.push({ field: "name", here: existing.name, file: parsed.name });
    differences.push(...sourceDifferences(existing.source, parsed.source));
    differences.push(...audioDifferences(existing, parsed));
    // A password the file carries replaces the stored one. It is never compared
    // with it: an answer that said whether they matched would be a way to guess it.
    if (pw.password !== undefined) differences.push({ field: "password" });
    // A replaced pull feed whose file carries no password keeps the one stored
    // here, so an SRT address takes it as its passphrase: held to the same rule
    // parseFeedInput applies to a feed edited that way. Not when the address is
    // on another camera, where the stored one is cleared rather than kept (see
    // video-service.ts's updateFeed).
    if (
      differences.length &&
      pw.password === undefined &&
      existing.source.kind === "pull" &&
      parsed.source.kind === "pull" &&
      new URL(parsed.source.url).protocol === "srt:" &&
      !credentialTargetMoved(pullCredentialTarget(existing.source), pullCredentialTarget(parsed.source))
    ) {
      const kept = await readPassword(id);
      const problem = kept ? passphraseProblem(kept) : null;
      if (problem) {
        plans.push(invalid(keptPassphraseError(problem)));
        continue;
      }
    }
    plans.push({
      preview: { ...base, status: differences.length ? "differs" : "same", differences },
      parsed: parsedOut,
    });
  }
  return plans;
}

export function samePorts(a: VideoPorts, b: VideoPorts): boolean {
  return PORT_KEYS.every((k) => a[k] === b[k]);
}

export function buildPreview(bundle: VideoFeedsBundle, plans: FeedPlan[], here: VideoFeedsFile): ImportPreview {
  const inFile = new Set(bundle.feeds.map((f) => f.id));
  return {
    server: bundle.source.server,
    createdAt: bundle.createdAt,
    hasPasswords: plans.some((p) => p.preview.filePassword),
    feeds: plans.map((p) => p.preview),
    absent: here.feeds.filter((f) => !inFile.has(f.id)).map((f) => f.name),
    ...(bundle.ports ? { ports: { file: bundle.ports, here: here.ports, same: samePorts(bundle.ports, here.ports) } } : {}),
  };
}

