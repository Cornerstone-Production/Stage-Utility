// The readings of every watched encoder and decoder, published on "resi:devices".
//
// ResiService owns the poll and calls refresh() after each encoder status read, and
// only while something reads them: a page, a layout object, a rule, or once a minute
// the history while something is live or playing. That keeps one timer, one back-off and one sign-in for the account. A read that fails here costs
// its own readings and never the live state.

import type { ResiDecoderDevice, ResiDevice, ResiDeviceKind, ResiDevicesDTO, ResiEncoderDevice, ResiPlaybackDTO, ResiStreamFormat, ResiWatch, ResiWatchEntry } from "../types/resi.js";
import { broadcast } from "./broadcaster.js";
import { errorMessage } from "./errors.js";
import { OutageLog } from "./repeat-log.js";
import { currentEventFor, encoderIsLive, encoderIsSilent, isRunning, startedAtFrom, type ResiEncoder, type ResiEvent } from "./resi-broadcasts.js";
import type { ResiClient } from "./resi-client.js";
import { resiHistory } from "./resi-history-store.js";
import { manifestUrl, parseManifest } from "./resi-manifest.js";
import { ResiProblems, type EncoderObservation } from "./resi-problems.js";
import { readDecoder, readInputs, readTelemetry, type ResiDecoderReading, type ResiInputs, type ResiTelemetry } from "./resi-readings.js";
import { entriesOf, watchedEncoders } from "./resi-watch.js";
import { scrub } from "./scrub.js";

/** An encoder that is off air changes slowly, and nobody is watching its picture. */
const OFF_AIR_READ_MS = 60_000;
/** An input report older than this says nothing about now: the limit the live state uses. */
const INPUT_REPORT_FRESH_MS = 10 * 60_000;

/** How long a list that will not read keeps the history following a decoder. */
const PLAYING_FRESH_MS = 10 * 60_000;

const NO_TELEMETRY = readTelemetry(null);
const NO_INPUTS = readInputs(null);
const OFF_AIR: EncoderObservation = { state: "off-air", lastReport: null, inputPresent: null, eventId: null, stream: null };
const OFF: ResiDevicesDTO = { connected: false, updatedAt: null, devices: null };

interface EncoderReadings {
  at: number;
  telemetry: ResiTelemetry;
  inputs: ResiInputs;
}

/** One poll's worth of what is already known, from the reads the live readout makes anyway. */
export interface ResiPollResult {
  client: ResiClient;
  encoders: readonly ResiEncoder[];
  watch: ResiWatch;
  /** The start the live readout shows, for a stream whose broadcast gives none. */
  startedAt: string | null;
  /** False once the poll has been replaced: another account's readings are not published. */
  current: () => boolean;
}

type Reads = "encoder readings" | "encoder inputs" | "decoder list" | "stream details";

class ResiDevices {
  private last: ResiDevicesDTO = OFF;
  private rev = 0;
  /** The poll whose details are being read. */
  private reading: ResiPollResult | null = null;
  /** When a watched decoder was last read as playing, 0 once a list says none is. */
  private playingAt = 0;
  private lookedAt = 0;
  private readonly readings = new Map<string, EncoderReadings>();
  /** The broadcast each device was sending or playing at the last read, by kind and id. */
  private running = new Map<string, ResiEvent | null>();
  private readonly problems = new ResiProblems();
  private readonly outages = new OutageLog();

  /** A watched decoder is playing, as far as the last list that could be read says, and that is not long ago. */
  get decoderPlaying(): boolean {
    return Date.now() - this.playingAt < PLAYING_FRESH_MS;
  }

  getLatest(): ResiDevicesDTO {
    return { ...this.last, rev: this.rev };
  }

  /** Where a browser can play what a device is sending or playing. Handed out when asked for: never in the live data, a log line or a file. */
  playback(kind: ResiDeviceKind, id: string): ResiPlaybackDTO | null {
    const event = this.running.get(`${kind}:${id}`);
    const at = { dash: manifestUrl(event?.cloudUrl), hls: manifestUrl(event?.hlsUrl) };
    return at.dash || at.hls ? at : null;
  }

  /** Skipped while the poll before it is still being read. */
  async refresh(poll: ResiPollResult): Promise<void> {
    if (this.reading?.current()) return;
    this.reading = poll;
    try {
      await this.readAll(poll);
    } finally {
      if (this.reading === poll) this.reading = null;
    }
  }

  private async readAll(poll: ResiPollResult): Promise<void> {
    const { client, watch } = poll;
    const now = Date.now();
    const encoders = watchedEncoders(poll.encoders, watch).map((w) => ({ entry: w as ResiWatchEntry, row: w.row, live: w.row !== null && encoderIsLive(w.row, now) }));
    const decoderEntries = entriesOf(watch, "decoder");

    const [decoders] = await Promise.all([
      decoderEntries.length ? this.read("decoder list", [client.decoders()]) : [[]],
      this.readEncoders(client, encoders.filter((e) => e.row && (e.live || now - (this.readings.get(e.entry.id)?.at ?? 0) >= OFF_AIR_READ_MS)).map((e) => e.entry.id), now),
    ]);

    const venues = decoders?.[0]?.map(readDecoder).filter((d) => d !== null) ?? [];
    const eventOf = (id: string): ResiEvent | null => {
      const named = this.readings.get(id)?.telemetry.eventId;
      // One not on the list yet is a new broadcast: the encoder's last one is not it.
      return named ? (client.events.find((e) => e.uuid === named) ?? null) : currentEventFor(client.events, id, now);
    };
    const encoderEvents = encoders.map((e) => (e.live ? eventOf(e.entry.id) : null));
    const venueOf = decoderEntries.map((entry) => venues.find((v) => v.id === entry.id) ?? null);
    const decoderEvents = venueOf.map((v) => (v?.state === "playing" ? eventNamed(client.events, v.event, now) : null));
    const streams = await this.readStreams(client, [...encoderEvents, ...decoderEvents]);
    // Replaced, or Resi went out of reach or unread while these were out.
    if (this.reading !== poll || !poll.current()) return;
    if (decoders?.[0]) this.notePlaying(decoders[0], watch, now);
    this.problems.keepOnly(encoders.map((e) => e.entry.id));

    const liveCount = encoders.filter((e) => e.live).length;
    const devices: ResiDevice[] = encoders.map(({ entry, row, live }, i): ResiEncoderDevice => {
      const read = this.readings.get(entry.id);
      const state = stateOf(row, now);
      const shown = state === "live" || state === "off-air" ? read : undefined;
      const { name: _name, eventId: _event, ...telemetry } = shown?.telemetry ?? NO_TELEMETRY;
      const inputs = shown?.inputs ?? NO_INPUTS;
      const stream = streams.get(encoderEvents[i]) ?? null;
      const name = encoderName(entry, client, i);
      const reportAge = now - Date.parse(inputs.reportedAt ?? "");
      return {
        kind: "encoder",
        id: entry.id,
        name,
        site: entry.site,
        state,
        startedAt: live && row ? (startedAtFrom(row, client.events, now) ?? (liveCount === 1 ? poll.startedAt : null)) : null,
        ...telemetry,
        inputPresent: inputs.present,
        inputFormat: inputs.format,
        stream,
        problems: this.problems.observe(
          entry.id,
          name,
          {
            state,
            lastReport: row?.lastUpdate ?? null,
            inputPresent: reportAge < INPUT_REPORT_FRESH_MS ? inputs.present : null,
            eventId: encoderEvents[i]?.uuid ?? null,
            stream,
          },
          now,
        ),
      };
    });
    decoderEntries.forEach((entry, i) => {
      const { name, ...reading } = venueOf[i] ?? noDecoder(entry.id);
      devices.push({ ...reading, kind: "decoder", name: entry.name || name || `Decoder ${i + 1}`, site: entry.site, stream: streams.get(decoderEvents[i]) ?? null, problems: [] });
    });
    this.running = new Map<string, ResiEvent | null>([...encoders.map((e, i) => [`encoder:${e.entry.id}`, encoderEvents[i]] as const), ...decoderEntries.map((e, i) => [`decoder:${e.id}`, decoderEvents[i]] as const)]);
    // Sent after every read, changed or not: its time is the age the page shows.
    this.publish({ connected: true, updatedAt: new Date(now).toISOString(), devices });
    resiHistory.record(devices, now);
  }

  /** The decoder list alone, once a minute: whether a decoder has started playing while no encoder is live. */
  async lookForPlaying({ client, watch, current }: ResiPollResult): Promise<void> {
    const now = Date.now();
    if (Math.abs(now - this.lookedAt) < OFF_AIR_READ_MS) return;
    this.lookedAt = now;
    const [rows] = await this.read("decoder list", [client.decoders()]);
    if (rows && current()) this.notePlaying(rows, watch, now);
  }

  private notePlaying(rows: readonly unknown[], watch: ResiWatch, now: number): void {
    const watched = entriesOf(watch, "decoder").map((d) => d.id);
    this.playingAt = rows.map(readDecoder).some((d) => d?.state === "playing" && watched.includes(d.id)) ? now : 0;
  }

  /** Resi is out of reach. The devices stay by name; what they last read is not shown as if it were now. */
  unreachable(): void {
    this.reading = null;
    if (!this.last.connected) return;
    this.publish({ connected: false, updatedAt: this.last.updatedAt, devices: this.last.devices?.map(withoutReadings) ?? null });
  }

  /**
   * Nothing is reading them: what is held would be stale by the time something is.
   * Problems are kept, so one that lasts is not said twice, except those of an encoder
   * that has stopped: left open, this week's would be next week's.
   */
  rest({ client, encoders, watch }: ResiPollResult): void {
    this.reading = null;
    const now = Date.now();
    watchedEncoders(encoders, watch).forEach((w, i) => {
      if (w.row && stateOf(w.row, now) === "off-air") this.problems.observe(w.id, encoderName(w, client, i), OFF_AIR, now);
    });
    if (this.last.devices || !this.last.connected) this.publish({ connected: true, updatedAt: null, devices: null });
  }

  /** Switched off, or pointed somewhere else. */
  stop(): void {
    this.reading = null;
    this.playingAt = 0;
    this.lookedAt = 0;
    resiHistory.setRecording(false);
    this.readings.clear();
    this.problems.clear();
    this.outages.forget();
    if (this.last !== OFF) this.publish(OFF);
  }

  private publish(next: ResiDevicesDTO): void {
    if (!next.connected || !next.devices) this.running.clear();
    this.last = next;
    this.rev++;
    broadcast("resi:devices", this.getLatest());
  }

  private async readEncoders(client: ResiClient, ids: string[], at: number): Promise<void> {
    const [telemetry, inputs] = await Promise.all([
      this.read("encoder readings", ids.map((id) => client.telemetry(id))),
      this.read("encoder inputs", ids.map((id) => client.inputs(id))),
    ]);
    ids.forEach((id, i) => {
      const reading = { at, telemetry: readTelemetry(telemetry[i]), inputs: readInputs(inputs[i]) };
      this.readings.set(id, reading);
      client.learnName(id, reading.telemetry.name);
    });
  }

  /** The format of each event's stream. An encoder and the decoders playing it share an event, so they share the read. */
  private async readStreams(client: ResiClient, events: (ResiEvent | null)[]): Promise<Map<ResiEvent | null | undefined, ResiStreamFormat | null>> {
    const urls = new Map(events.map((e) => [e, manifestUrl(e?.cloudUrl)] as const).filter((pair): pair is [ResiEvent | null, string] => pair[1] !== null));
    const formats = await this.read("stream details", [...urls.values()].map(async (url) => parseManifest(await client.manifest(url)) ?? Promise.reject(new Error("Resi's stream manifest could not be read"))));
    return new Map([...urls.keys()].map((event, i) => [event, formats[i] ?? null]));
  }

  /** Each answer, or undefined for one that failed. The kind of read is said to be failing once per outage, whichever devices it failed for. */
  private async read<T>(what: Reads, reads: Promise<T>[]): Promise<(T | undefined)[]> {
    const got = await Promise.allSettled(reads);
    const failed = got.find((r) => r.status === "rejected");
    if (failed) {
      const why = scrub(errorMessage(failed.reason));
      this.outages.fail(what, why, Date.now(), (note) => console.warn(`[resi] ${what} unavailable (${why})${note}`));
    } else if (reads.length) {
      this.outages.ok(what, Date.now(), (note) => console.log(`[resi] ${what} readable again${note}`));
    }
    return got.map((r) => (r.status === "fulfilled" ? r.value : undefined));
  }
}

function stateOf(row: ResiEncoder | null, now: number): ResiEncoderDevice["state"] {
  if (!row) return "unknown";
  return encoderIsLive(row, now) ? "live" : encoderIsSilent(row, now) ? "stopped-reporting" : "off-air";
}

function encoderName(entry: { id: string; name: string }, client: ResiClient, i: number): string {
  return entry.name || client.names.get(entry.id) || `Encoder ${i + 1}`;
}

/** The one running broadcast of this name. A decoder reports only a name, so two of them is no answer. */
function eventNamed(events: readonly ResiEvent[], name: string | null, now: number): ResiEvent | null {
  const running = events.filter((e) => name !== null && e.name?.trim() === name && isRunning(e, now));
  return running.length === 1 ? running[0]! : null;
}

function noDecoder(id: string): ResiDecoderReading {
  return { id, name: null, state: "unknown", reported: null, event: null, positionSec: null, bufferSec: null, mbps: null, model: null, version: null, lanMode: null };
}

function withoutReadings(d: ResiDevice): ResiDevice {
  const { id, name, site, problems } = d;
  if (d.kind === "decoder") return { ...noDecoder(id), kind: "decoder", name, site, stream: null, problems } satisfies ResiDecoderDevice;
  const { name: _name, eventId: _event, ...telemetry } = NO_TELEMETRY;
  return { ...telemetry, kind: "encoder", id, name, site, problems, state: "unknown", startedAt: null, stream: null, inputPresent: null, inputFormat: null };
}

export const resiDevices = new ResiDevices();
