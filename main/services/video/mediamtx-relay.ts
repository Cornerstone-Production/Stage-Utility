// main/services/video/mediamtx-relay.ts — MediaMTX as a loopback REST API:
// making its live paths and publish users match a feed list.
//
// Calls go to 127.0.0.1 only. A non-2xx answer's Error carries only the relay's
// own `error` text, never the request body or URL a caller supplied.
//
// reconcile() patches `authInternalUsers` before adding any path: a push device
// may dial the instant its path exists, and the relay checks credentials against
// whatever users it holds then.
//
// `GET /v3/config/global/get` (v1.21.1, undocumented):
// 1. It returns a bare IP in `ips` as CIDR ("127.0.0.1/32"), so both sides are
//    canonicalized before the diff or READER_USER would re-patch forever.
// 2. It redacts a non-empty password to "<redacted>", so a push user's `pass`
//    always differs and is deliberately always re-sent: skipping it would also
//    skip a genuine password rotation. An extra PATCH is harmless.

import { isDeepStrictEqual } from "node:util";

import { errorMessage } from "../errors.js";
import { relayPlayback } from "../../types/video.js";
import { normalizeCodecName } from "./audio-listen.js";
import { planReconcile, relayUsers } from "./reconcile-plan.js";
import { withoutCredentials } from "./redact-url.js";
import { RelayReconcileError, type RelayFeed, type RelayPath, type VideoRelay } from "./relay.js";
import { apiUser, type RelayUser } from "./mediamtx-config.js";

const REQUEST_TIMEOUT_MS = 5000;

/** `source.type` on a runtime path, mapped to the kick endpoint's plural (srt, rtmp, whip only). */
const KICK_ENDPOINT: ReadonlyMap<string, string> = new Map([
  ["rtmpConn", "rtmpconns"],
  ["srtConn", "srtconns"],
  ["webRTCSession", "webrtcsessions"],
]);

interface ConfigPathsListResponse {
  items?: ({ name: string } & Record<string, unknown>)[];
}

interface GlobalConfig {
  authInternalUsers?: RelayUser[];
}

/** MediaMTX's video codec names, compared with all but letters and digits dropped so a spelling change still counts. Anything else it lists is audio or data. */
const VIDEO_CODECS = new Set(["AV1", "VP9", "VP8", "H265", "H264", "MJPEG", "MPEG4VIDEO", "MPEG12VIDEO"]);

function isVideoCodec(codec: string): boolean {
  return VIDEO_CODECS.has(normalizeCodecName(codec));
}

/** MediaMTX's names for the audio codecs it can carry, compared like VIDEO_CODECS. */
const AUDIO_CODECS = new Set([
  "OPUS", "MPEG4AUDIO", "MPEG4AUDIOLATM", "MPEG12AUDIO", "AC3", "SPEEX", "VORBIS", "G711", "G722", "G726", "LPCM",
]);

/** The codec of the path's first audio track as MediaMTX names it; null when ready and none listed; undefined when not ready or no tracks listed. A track counts as audio when named so or given a sample rate. */
function audioCodec(item: RuntimePathItem): string | null | undefined {
  if (!item.ready || item.tracks2 === undefined) return undefined;
  const track = item.tracks2.find(
    (t) => AUDIO_CODECS.has(normalizeCodecName(t.codec)) || t.codecProps?.sampleRate !== undefined,
  );
  return track?.codec ?? null;
}

interface RuntimePathItem {
  name: string;
  ready: boolean;
  readyTime: string | null;
  source: { type: string; id: string } | null;
  tracks2?: { codec: string; codecProps?: { width?: number; height?: number; profile?: string; sampleRate?: number } }[];
  readers?: unknown[];
}

interface RuntimePathsListResponse {
  items?: RuntimePathItem[];
}

/** A bare IP in the CIDR form the relay answers with; safe on both sides of a comparison. */
function canonicalIp(ip: string): string {
  if (ip.includes("/")) return ip;
  return ip.includes(":") ? `${ip}/128` : `${ip}/32`;
}

function canonicalUsers(users: RelayUser[]): RelayUser[] {
  return users.map((user) => ({ ...user, ips: user.ips.map(canonicalIp) }));
}

/** For the users comparison only: the API user's password as the relay answers it ("<redacted>"). It never changes, so it needs no re-patch. */
function withApiPassRedacted(users: RelayUser[]): RelayUser[] {
  const name = apiUser("").user;
  return users.map((u) => (u.user === name && u.pass ? { ...u, pass: "<redacted>" } : u));
}

/**
 * What a refused users patch leaves without the user it needs, judged against the users the relay
 * holds now: each publish path no held user grants (same name and addresses), named as a path is.
 * A password is not compared: the relay answers every one as "<redacted>", and the user it holds
 * still admits the publisher it admitted before, so a feed whose password changed stays given and
 * only a device already on the new password is refused, by the relay. A user granting anything
 * other than publish (the reader, the API's own) that the relay lacks leaves every feed unread, so
 * then every feed is named.
 */
function pathsWithoutUser(desired: RelayUser[], held: RelayUser[], feeds: RelayFeed[]): string[] {
  const holders = canonicalUsers(held);
  const sameUser = (a: RelayUser, b: RelayUser) => a.user === b.user && isDeepStrictEqual([...a.ips].sort(), [...b.ips].sort());
  const out: string[] = [];
  for (const want of canonicalUsers(desired)) {
    const same = holders.filter((h) => sameUser(h, want));
    for (const p of want.permissions) {
      if (same.some((h) => h.permissions.some((q) => q.action === p.action && (q.path ?? "") === (p.path ?? "")))) continue;
      if (p.action !== "publish" || !p.path) return feeds.map((f) => f.id);
      out.push(p.path);
    }
  }
  return out;
}

/** MediaMTX, driven through its own control API; the only VideoRelay implementation. Every call authenticates as the API user. */
export class MediaMtxRelay implements VideoRelay {
  private readonly authorization: string;

  constructor(
    private readonly apiPort: number,
    private readonly apiPassword: string,
  ) {
    this.authorization = `Basic ${Buffer.from(`${apiUser(apiPassword).user}:${apiPassword}`).toString("base64")}`;
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await fetch(`http://127.0.0.1:${this.apiPort}${path}`, {
      method,
      headers: body === undefined ? { Authorization: this.authorization } : { Authorization: this.authorization, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    let data: unknown;
    try {
      data = text.length > 0 ? JSON.parse(text) : undefined;
    } catch {
      // JSON.parse's message quotes unvetted relay text; never use it.
      throw new Error(`MediaMTX answered ${res.status}, not JSON`);
    }
    if (!res.ok) {
      const message =
        data !== null && typeof data === "object" && typeof (data as { error?: unknown }).error === "string"
          ? (data as { error: string }).error
          : `MediaMTX answered ${res.status}`;
      throw new Error(withoutCredentials(message));
    }
    return data;
  }

  async reconcile(feeds: RelayFeed[]): Promise<void> {
    const [pathsList, global] = await Promise.all([
      this.request("GET", "/v3/config/paths/list") as Promise<ConfigPathsListResponse>,
      this.request("GET", "/v3/config/global/get") as Promise<GlobalConfig>,
    ]);

    const current = (pathsList.items ?? []).map((item) => {
      const { name, ...conf } = item;
      return { name, conf };
    });

    const desiredUsers = relayUsers(feeds, this.apiPassword);
    const currentUsers = global.authInternalUsers ?? [];
    // A refused users patch does not stop the path writes (an orphaned path is still removed); it is reported with them.
    let usersFailure: string | null = null;
    if (!isDeepStrictEqual(canonicalUsers(withApiPassRedacted(desiredUsers)), canonicalUsers(currentUsers))) {
      try {
        await this.request("PATCH", "/v3/config/global/patch", { authInternalUsers: desiredUsers });
      } catch (err) {
        usersFailure = errorMessage(err);
      }
    }

    // Every path is attempted whatever an earlier one did; failures are rethrown together so the caller retries.
    const plan = planReconcile(feeds, current);
    const writes: [string, () => Promise<unknown>][] = [
      ...plan.add.map(([name, conf]): [string, () => Promise<unknown>] => [
        name,
        () => this.request("POST", `/v3/config/paths/add/${encodeURIComponent(name)}`, conf),
      ]),
      ...plan.replace.map(([name, conf]): [string, () => Promise<unknown>] => [
        name,
        () => this.request("POST", `/v3/config/paths/replace/${encodeURIComponent(name)}`, conf),
      ]),
      ...plan.remove.map((name): [string, () => Promise<unknown>] => [
        name,
        () => this.request("DELETE", `/v3/config/paths/delete/${encodeURIComponent(name)}`),
      ]),
    ];
    const failures: { name: string; reason: string }[] = [];
    for (const [name, write] of writes) {
      try {
        await write();
      } catch (err) {
        failures.push({ name, reason: errorMessage(err) });
      }
    }
    if (failures.length > 0 || usersFailure !== null) {
      // Count-free on purpose: OutageLog keys on this message, and a retry only
      // attempts what is still pending, so a count would read one outage as a new one.
      const said = [
        ...(usersFailure !== null ? [`could not update relay users (${usersFailure})`] : []),
        ...(failures.length > 0 ? [`could not set up relay paths (${failures.map((f) => `${f.name}: ${f.reason}`).join("; ")})`] : []),
      ];
      // A refused patch changed nothing: a path keeps the user it had, and only one the relay holds none for is not given.
      const failed = new Set([...failures.map((f) => f.name), ...(usersFailure !== null ? pathsWithoutUser(desiredUsers, currentUsers, feeds) : [])]);
      throw new RelayReconcileError(said.join("; "), [...failed]);
    }
  }

  async status(): Promise<RelayPath[]> {
    const list = (await this.request("GET", "/v3/paths/list")) as RuntimePathsListResponse;
    return (list.items ?? []).map((item) => {
      // The picture's track: a publisher may list audio first, and a track with no
      // size yet falls back to the first VIDEO track, not Opus.
      const track =
        item.tracks2?.find((t) => t.codecProps?.width !== undefined) ??
        item.tracks2?.find((t) => isVideoCodec(t.codec)) ??
        item.tracks2?.[0];
      return {
        name: item.name,
        ready: item.ready,
        readyTime: item.readyTime ?? null,
        source: item.source ? { type: item.source.type, id: item.source.id } : null,
        video: track
          ? {
              codec: track.codec,
              width: track.codecProps?.width,
              height: track.codecProps?.height,
              profile: track.codecProps?.profile,
            }
          : null,
        audio: audioCodec(item),
        readers: item.readers?.length ?? 0,
      };
    });
  }

  playback(feedId: string): { whep: string; hls: string } {
    return relayPlayback(feedId);
  }

  async kickPublisher(feedId: string): Promise<boolean> {
    const list = (await this.request("GET", "/v3/paths/list")) as RuntimePathsListResponse;
    const item = list.items?.find((path) => path.name === feedId);
    if (!item?.source) return false; // Nobody is publishing to this feed right now.
    const endpoint = KICK_ENDPOINT.get(item.source.type);
    if (!endpoint) {
      throw new Error(`Cannot kick a publisher of type "${item.source.type}"`);
    }
    await this.request("POST", `/v3/${endpoint}/kick/${encodeURIComponent(item.source.id)}`);
    return true;
  }
}
