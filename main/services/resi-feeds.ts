// What every encoder and decoder on the account is sending or playing, for the video
// feeds that show them, published on "resi:feeds" when it changes.
//
// ResiService owns the poll and calls refresh() only while a client has named the
// channel: a screen showing a Resi feed, or the Video feeds page. The address itself is
// handed out when a screen asks for it, and is never on the channel.

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { ResiDeviceKind, ResiFeedDevice, ResiFeedsDTO, ResiPlaybackDTO, ResiStreamFormat } from "../types/resi.js";
import { broadcast } from "./broadcaster.js";
import { encoderEvent, eventNamed, type ResiEvent } from "./resi-broadcasts.js";
import { stateOf, type ResiPollResult } from "./resi-devices.js";
import { manifestUrl } from "./resi-manifest.js";
import { readDecoder, readTelemetry } from "./resi-readings.js";
import { settledReads } from "./resi-reads.js";

const nothing = (account: ResiFeedsDTO["account"]): ResiFeedsDTO => ({ account, encoders: null, decoders: null });

/** A device, and the broadcast it is on when it is running one that can be played. */
interface Found {
  device: Omit<ResiFeedDevice, "stream" | "format">;
  at: { dash: string | null; hls: string } | null;
}

class ResiFeeds {
  private last = nothing("unread");
  private rev = 0;
  private reading: ResiPollResult | null = null;
  /** Where each running device's stream plays, by kind and id. */
  private readonly addresses = new Map<string, ResiPlaybackDTO>();
  /** What each running stream carries, by the address it was read at: read once, for it says only whether a screen can play it. */
  private formats = new Map<string, ResiStreamFormat>();

  getLatest(): ResiFeedsDTO {
    return { ...this.last, rev: this.rev };
  }

  playback(kind: ResiDeviceKind, id: string): ResiPlaybackDTO | null {
    return this.addresses.get(`${kind}:${id}`) ?? null;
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
    const { client, reads, watch } = poll;
    const now = Date.now();
    const site = (kind: ResiDeviceKind, id: string): string => watch.devices.find((d) => d.kind === kind && d.id === id)?.site ?? "";
    const live = poll.encoders.filter((e) => stateOf(e, now) === "live").map((e) => e.uuid);
    const [telemetry, [rows]] = await Promise.all([
      settledReads("encoder readings", live.map((id) => reads.telemetry(id))),
      settledReads("decoder list", [reads.decoders()]),
    ]);

    const encoders = poll.encoders.map((e): Found => {
      const state = stateOf(e, now);
      const device = { id: e.uuid, site: site("encoder", e.uuid), event: null };
      if (state !== "live") return { device: { ...device, state: state === "off-air" ? state : "stopped-reporting" }, at: null };
      return running(device, encoderEvent(client.events, e.uuid, readTelemetry(telemetry[live.indexOf(e.uuid)]).eventId, now));
    });
    const decoders = rows?.map(readDecoder).filter((d) => d !== null).map((d): Found => {
      const device = { id: d.id, site: site("decoder", d.id), event: d.event };
      return d.state === "playing" ? running(device, eventNamed(client.events, d.event, now)) : { device: { ...device, state: "off-air" }, at: null };
    });
    const urls = [...new Set([...encoders, ...(decoders ?? [])].flatMap((f) => f.at?.dash ?? []))];
    const unread = urls.filter((url) => !this.formats.has(url));
    const formats = await settledReads("stream details", unread.map((url) => reads.format(url)));
    // Replaced, or Resi went out of reach or unread while these were out.
    if (this.reading !== poll || !poll.current()) return;

    const known = urls.map((url) => [url, this.formats.get(url) ?? formats[unread.indexOf(url)]] as const);
    this.formats = new Map(known.filter((pair): pair is [string, ResiStreamFormat] => pair[1] !== undefined));
    this.publish({
      account: "connected",
      encoders: this.placed("encoder", encoders),
      // A list that will not read says nothing about the decoders it named last time.
      decoders: decoders ? this.placed("decoder", decoders) : this.last.decoders,
    });
  }

  /** The devices as they are published, their addresses kept here. */
  private placed(kind: ResiDeviceKind, found: Found[]): ResiFeedDevice[] {
    for (const key of this.addresses.keys()) if (key.startsWith(`${kind}:`)) this.addresses.delete(key);
    return found.map(({ device, at }) => {
      if (at) this.addresses.set(`${kind}:${device.id}`, at);
      return { ...device, stream: at && createHash("sha256").update(at.hls).digest("hex").slice(0, 12), format: (at?.dash && this.formats.get(at.dash)) || null };
    });
  }

  /** Resi is out of reach. Its media host may not be: a screen that is playing goes on. */
  unreachable(): void {
    this.reading = null;
    this.publish(nothing("unreachable"));
  }

  /** Nothing is asking: what is held would be stale by the time something is. */
  rest(): void {
    this.reading = null;
    this.publish(nothing("unread"));
  }

  /** Switched on: what is not known yet is no longer because Resi is off. */
  starting(): void {
    if (this.last.account === "off") this.rest();
  }

  /** Switched off, or pointed somewhere else. */
  stop(): void {
    this.reading = null;
    this.publish(nothing("off"));
  }

  private publish(next: ResiFeedsDTO): void {
    if (next.account !== "connected") {
      this.addresses.clear();
      this.formats.clear();
    }
    if (isDeepStrictEqual(next, this.last)) return;
    this.last = next;
    this.rev++;
    broadcast("resi:feeds", this.getLatest());
  }
}

/** A device that says it is running, on `event` when that has a stream a screen can be given. */
function running(device: Omit<Found["device"], "state">, event: ResiEvent | null): Found {
  const hls = manifestUrl(event?.hlsUrl);
  return hls ? { device: { ...device, state: "live" }, at: { dash: manifestUrl(event?.cloudUrl), hls } } : { device: { ...device, state: "no-stream" }, at: null };
}

export const resiFeeds = new ResiFeeds();
