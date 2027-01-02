// resi-text.ts: every reading, state and problem of a Resi device as the page writes it.
// A reading Resi did not give is a dash.

import { formatHms } from "@main/services/duration-format";
import { formatAge } from "../../lib/age-label";
import type { ResiDecoderDevice, ResiDevice, ResiEncoderDevice, ResiProblem, ResiStreamFormat } from "@main/types/resi";

export const DASH = "\u2014";

export type Tone = "live" | "quiet" | "warn" | "fault";

export interface Row {
  label: string;
  value: string;
  /** This reading is the cause of a problem. */
  bad?: boolean;
}
export interface Group {
  title: string;
  rows: Row[];
}

/** Sending or playing now, so there is a stream to preview. */
export const isRunning = (d: ResiDevice): boolean => d.state === "live" || d.state === "playing";

/** Nothing it last read stands for now: every reading is a dash. */
export const isUnread = (d: ResiDevice): boolean => d.state === "unknown" || d.state === "stopped-reporting";

export function stateOf(d: ResiDevice): { label: string; tone: Tone } {
  switch (d.state) {
    case "live":
      return { label: "Live", tone: "live" };
    case "playing":
      return { label: "Playing", tone: "live" };
    case "off-air":
      return { label: "Off air", tone: "quiet" };
    case "stopped-reporting":
      return { label: "Stopped reporting", tone: "warn" };
    case "other": {
      // Resi's own word. Only "playing" has been seen, so no other is called a fault.
      const word = d.reported?.trim() || "Not playing";
      return { label: word.charAt(0).toUpperCase() + word.slice(1), tone: "quiet" };
    }
    case "unknown":
      return { label: "Unreachable", tone: "fault" };
  }
}

export function problemText(p: ResiProblem): string {
  switch (p.kind) {
    case "no-input":
      return "No input signal";
    case "missing-audio":
      return `Audio channels missing: ${p.channels} of ${p.expected}`;
    case "stopped-reporting":
      return "Stopped reporting";
  }
}

/** Amber for one nobody can see the inside of, red for one that is seen to be wrong. */
export const problemTone = (p: ResiProblem): "warn" | "fault" => (p.kind === "stopped-reporting" ? "warn" : "fault");

/** The part of a problem's line that changes by the minute, or null when it has none. */
export const problemAge = (p: ResiProblem, now: number): string | null => (p.kind === "stopped-reporting" ? formatAge((now - Date.parse(p.since)) / 1000, { ago: true }) : null);

/** How many channels to draw a meter for: what the stream has, and the ones it has lost. */
export function channelsOf(d: ResiDevice): { drawn: number; present: number } {
  const present = d.stream?.audio?.channels ?? 0;
  const missing = d.problems.find((p) => p.kind === "missing-audio");
  return { drawn: Math.max(present, missing?.expected ?? 0), present };
}

const or = (v: string | number | null | undefined, unit = ""): string => (v === null || v === undefined || v === "" ? DASH : `${v}${unit}`);
const mbps = (v: number | null): string => (v === null ? DASH : v === 0 ? "0 Mbps" : `${v.toFixed(1)} Mbps`);
const flag = (v: boolean | null, yes: string, no: string): string => (v === null ? DASH : v ? yes : no);
const GB = 1024 ** 3;

const inputFormat = (d: ResiEncoderDevice): string => (d.inputPresent === false ? "No signal" : or(d.inputFormat));
/** Seconds while it is short; a paused decoder can hold half an hour, which reads as a time. */
const buffer = ({ bufferSec: s }: ResiDecoderDevice): string => (s === null ? DASH : s < 60 ? `${Math.floor(s)} s` : clock(s));

/** "1080p59.94", or "" when the size is not given. */
const sizeText = ({ height, fps }: NonNullable<ResiStreamFormat["video"]>): string => (height ? `${height}p${fps ? Number(fps.toFixed(2)) : ""}` : "");

function videoText(s: ResiStreamFormat | null): string {
  if (!s?.video) return DASH;
  return [s.video.codec, sizeText(s.video)].filter(Boolean).join(" ");
}

/** What a stream carries, short: "1080p59.94 HEVC, 8 ch". */
export function formatText({ video, audio }: ResiStreamFormat): string {
  return [video ? [sizeText(video), video.codec].filter(Boolean).join(" ") : "", audio?.channels ? `${audio.channels} ch` : ""].filter(Boolean).join(", ");
}

function videoRate(s: ResiStreamFormat | null): string {
  const kbps = s?.video?.kbps ?? null;
  return kbps === null ? DASH : `${Number((kbps / 1000).toFixed(1))} Mbps`;
}

function audioText(d: ResiDevice): string {
  if (!d.stream) return DASH;
  const { audio } = d.stream;
  const { drawn, present } = channelsOf(d);
  if (!audio) return drawn ? `0 of ${drawn} channels` : "None";
  const what = [audio.codec, audio.sampleRate ? `${Number((audio.sampleRate / 1000).toFixed(1))} kHz` : ""].filter(Boolean).join(" ");
  if (audio.channels === null) return what;
  return `${what}, ${present < drawn ? `${present} of ${drawn}` : present} channel${drawn === 1 ? "" : "s"}`;
}

function encoderGroups(d: ResiEncoderDevice): Group[] {
  const lost = (kind: ResiProblem["kind"]) => d.problems.some((p) => p.kind === kind);
  return [
    {
      title: "Signal",
      rows: [
        { label: "Input", value: or(d.input) },
        { label: "Input format", value: inputFormat(d), bad: lost("no-input") },
      ],
    },
    {
      title: "Stream",
      rows: [
        { label: "Video", value: videoText(d.stream) },
        { label: "Video bit rate", value: videoRate(d.stream) },
        { label: "Audio", value: audioText(d), bad: lost("missing-audio") },
        { label: "Audio bit rate", value: or(d.stream?.audio?.kbps, " kbps") },
        { label: "Upload now", value: mbps(d.mbps) },
      ],
    },
    {
      title: "Machine",
      rows: [
        { label: "CPU", value: or(d.cpu === null ? null : Math.round(d.cpu), "%") },
        { label: "Temperature", value: or(d.tempC === null ? null : Math.round(d.tempC), " \u00b0C") },
        { label: "Memory", value: d.memUsed === null || d.memTotal === null ? DASH : `${(d.memUsed / GB).toFixed(1)} of ${(d.memTotal / GB).toFixed(1)} GB` },
        { label: "Network link", value: flag(d.linkUp, "Up", "Down") },
        { label: "Version", value: or(d.version) },
      ],
    },
  ];
}

function decoderGroups(d: ResiDecoderDevice): Group[] {
  return [
    {
      title: "Playing",
      rows: [
        { label: "Event", value: or(d.event) },
        { label: "Position", value: d.positionSec === null ? DASH : clock(d.positionSec) },
        { label: "Held in buffer", value: buffer(d) },
      ],
    },
    {
      title: "Stream",
      rows: [
        { label: "Video", value: videoText(d.stream) },
        { label: "Audio", value: audioText(d) },
        { label: "Download now", value: mbps(d.mbps) },
      ],
    },
    {
      title: "Machine",
      rows: [
        { label: "Model", value: or(d.model) },
        { label: "Player version", value: or(d.version) },
        { label: "LAN mode", value: flag(d.lanMode, "On", "Off") },
      ],
    },
  ];
}

export const groupsOf = (d: ResiDevice): Group[] => (d.kind === "encoder" ? encoderGroups(d) : decoderGroups(d));

/** The two readings a layout's Compact metrics has room for. */
export function compactReadings(d: ResiDevice): Row[] {
  const first = d.kind === "encoder" ? { label: "Input format", value: inputFormat(d) } : { label: "Buffer", value: buffer(d) };
  return [first, { label: "Bandwidth", value: mbps(d.mbps) }];
}

/** 00:18:42 */
export const clock = (sec: number): string => formatHms(sec, { round: "floor", hours: "always", padHours: true });

/** What a preview is playing, and how much of its sound the browser gives the meters. */
export interface PreviewSound {
  copy: "dash" | "hls";
  /** Channels in the copy being played. Null when it does not say. */
  carried: number | null;
  /** Channels the browser hands over. Null until that is known. */
  handed: number | null;
}

export const BACKUP_NOTE = "Playing the backup stream";

/**
 * What the page says about a preview whose sound or copy is not the ordinary one.
 * Only a copy known to carry every channel puts it down to the browser: blaming it
 * for a copy that carries fewer would send someone to try another for nothing.
 */
export function soundNote(declared: number, { copy, carried, handed }: PreviewSound): string | null {
  const shown = Math.min(handed ?? Infinity, carried ?? Infinity);
  if (shown >= declared) return copy === "hls" ? BACKUP_NOTE : null;
  if (carried !== null && carried >= declared) return `This browser cannot split ${declared} channels`;
  if (copy === "hls" && carried !== null && shown === carried) return `The backup stream has ${carried} of ${declared} channels`;
  return `Showing ${shown} of ${declared} channels`;
}

/** The stream has no audio, or nothing is known of it. */
export const NO_AUDIO = "No audio to show";
/** The page could not listen. */
export const NOT_MEASURED = "No sound measured";
/** It listened and got nothing. A silent stream and a browser that keeps the sound to itself read the same. */
export const NOTHING_HEARD = "No sound measured. Safari does not share it; try Chrome.";

/** What stands under a playing preview's meters, or null when they need no word. The log says it too. */
export function previewNote(declared: number, sound: PreviewSound | null, unheard: "unread" | "silent" | null): string | null {
  if (unheard) return unheard === "silent" ? NOTHING_HEARD : NOT_MEASURED;
  return sound && soundNote(declared, sound);
}
