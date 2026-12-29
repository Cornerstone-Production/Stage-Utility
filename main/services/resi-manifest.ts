// A running stream's DASH manifest: where one may be read from, and what it says
// about the stream. Resi reports no format anywhere else.

import type { ResiStreamFormat } from "../types/resi.js";
import { frameRate } from "./resi-readings.js";

/** Of a DASH manifest or an HLS playlist. Resi writes these with no scheme. Only Resi's own media host is ever read, whatever an answer names. */
export function manifestUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const url = URL.parse(raw.startsWith("//") ? `https:${raw}` : raw);
  return url?.origin === "https://resi.media" && !url.username && !url.password ? url.href : null;
}

const CODECS = [
  [/^(hev1|hvc1)/, "HEVC"],
  [/^avc/, "H.264"],
  [/^av01/, "AV1"],
  [/^mp4a/, "AAC"],
] as const;

/** In MPEG's own scheme the value is a layout number: the same as the count up to 6, then not. */
const MPEG_LAYOUT_CHANNELS = new Map([[7, 8], [11, 7], [12, 8], [14, 8]]);

interface Rendition {
  kind: "video" | "audio";
  tags: string[];
  channels: number | null;
}

/** One attribute of a tag's text. Not a regex over the whole tag: the text is from outside, and this is one pass. */
function attribute(tag: string, name: string): string | null {
  const from = tag.replace(/\s/g, " ").indexOf(` ${name}="`);
  if (from < 0) return null;
  const start = from + name.length + 3;
  const end = tag.indexOf('"', start);
  return end < 0 ? null : tag.slice(start, end);
}

/**
 * The best rendition of each kind in the stream as it is now. A stream whose format
 * changed goes on in a new period, with the old one still listed for rewinding.
 * Null when the text is not a manifest with a stream in it.
 */
export function parseManifest(xml: string): ResiStreamFormat | null {
  let found: Rendition[] = [];
  let period: Rendition[] = [];
  let set: string | null = null;
  let setChannels: number | null = null;
  let open: Rendition | null = null;
  let isManifest = false;

  for (const piece of xml.split("<").slice(1)) {
    const tag = piece.slice(0, piece.indexOf(">") + 1);
    const name = /^\/?[A-Za-z]{1,40}/.exec(tag)?.[0];
    if (name === "MPD") isManifest = true;
    else if (name === "Period") period = [];
    else if (name === "AdaptationSet") {
      set = tag;
      setChannels = null;
    } else if (name === "/AdaptationSet") set = null;
    else if (name === "Representation" && set !== null) {
      const type = attribute(set, "contentType") ?? attribute(set, "mimeType") ?? attribute(tag, "mimeType") ?? "";
      const kind = type.startsWith("video") ? "video" : type.startsWith("audio") ? "audio" : null;
      open = kind && { kind, tags: [tag, set], channels: setChannels };
      if (open) {
        period.push(open);
        found = period;
      }
      if (tag.endsWith("/>")) open = null;
    } else if (name === "/Representation") open = null;
    else if (name === "AudioChannelConfiguration" && set !== null) {
      const value = Number(attribute(tag, "value"));
      const count = Number.isInteger(value) && value > 0 ? value : null;
      const channels = count !== null && attribute(tag, "schemeIdUri")?.includes(":23003:") ? (MPEG_LAYOUT_CHANNELS.get(count) ?? count) : count;
      if (open) open.channels = channels;
      else setChannels = channels;
    }
  }
  if (!isManifest || !found.length) return null;

  const read = (r: Rendition, name: string): string | null => attribute(r.tags[0]!, name) ?? attribute(r.tags[1]!, name);
  const amount = (r: Rendition, name: string): number | null => {
    const n = Number(read(r, name) ?? NaN);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const codec = (r: Rendition): string => {
    const raw = (read(r, "codecs") ?? "").slice(0, 40);
    return CODECS.find(([is]) => is.test(raw))?.[1] ?? raw;
  };
  const kbps = (r: Rendition): number | null => {
    const bits = amount(r, "bandwidth");
    return bits === null ? null : Math.round(bits / 1000);
  };
  const best = (kind: Rendition["kind"], rank: (r: Rendition) => number): Rendition | undefined =>
    found.filter((r) => r.kind === kind).sort((a, b) => rank(b) - rank(a))[0];

  const video = best("video", (r) => amount(r, "bandwidth") ?? 0);
  // By channels before bit rate: a stereo copy beside the full program is not the program losing channels.
  const audio = best("audio", (r) => (r.channels ?? 0) * 1e9 + (amount(r, "bandwidth") ?? 0));
  return {
    video: video
      ? { codec: codec(video), width: amount(video, "width"), height: amount(video, "height"), fps: frameRate(read(video, "frameRate")), kbps: kbps(video) }
      : null,
    audio: audio ? { codec: codec(audio), sampleRate: amount(audio, "audioSamplingRate"), channels: audio.channels, kbps: kbps(audio) } : null,
  };
}
