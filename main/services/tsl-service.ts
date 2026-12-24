// Pushes live people counts to a Ross multiviewer as on-tile text over TCP
// (TSL UMD 3.1; RossTalk cannot set arbitrary text). Each feed maps a count to a
// TSL display address, re-sent periodically so the label persists.
// TSL 3.1 packet (zero-dep): [ 0x80|address ][ control ][ 16 ASCII bytes ]
//   header  = display address 0..126 + 0x80
//   control = bits0-3 tally, bits4-5 brightness (11 = full = 0x30), bits6-7 = 0
//   data    = exactly 16 chars in 0x20..0x7E, space-padded

import { clamp } from "./clamp.js";
import * as net from "node:net";

import type { PeopleCountDTO } from "../types/stage.js";
import { ConnectionLifecycle, dialTarget, OUTPUT_RECONNECT_CEILING_MS } from "./integration-base.js";
import { sensourceService } from "./sensource-service.js";
import { scrubCause } from "./scrub.js";
import { clearedInterval } from "./timers.js";


/** Re-send the current labels on this cadence so a tile never goes stale/blank. */
const REFRESH_MS = 5000;
const TSL_FULL_BRIGHTNESS = 0x30;
const TSL_DATA_LEN = 16;

export interface TslFeed {
  id: string;
  metric: "attendance" | "occupancy";
  /** null = building total, else a specific zone id. */
  zoneId: string | null;
  /** TSL display address (0..126) of the multiviewer tile. */
  displayIndex: number;
  prefix?: string;
  suffix?: string;
}

export interface TslConfig {
  host: string | null;
  port: number | null;
  feeds: TslFeed[];
}

/** Build a TSL UMD 3.1 display packet (18 bytes). Exported for unit tests.
 *  `label` is clamped to printable ASCII, truncated/space-padded to 16 chars. */
export function buildTsl31Packet(address: number, label: string): Buffer {
  const addr = clamp(Math.floor(address), 0, 126);
  const buf = Buffer.alloc(2 + TSL_DATA_LEN, 0x20); // pre-fill data with spaces
  buf[0] = 0x80 | addr;
  buf[1] = TSL_FULL_BRIGHTNESS; // full brightness, no tally
  for (let i = 0; i < TSL_DATA_LEN; i++) {
    const ch = label.charCodeAt(i);
    // Printable ASCII only (0x20..0x7E); anything else → space.
    buf[2 + i] = ch >= 0x20 && ch <= 0x7e ? ch : 0x20;
  }
  return buf;
}

function valueFor(people: PeopleCountDTO | null, feed: TslFeed): number | null {
  if (!people) return null;
  if (feed.zoneId) {
    const z = people.zones.find((zone) => zone.id === feed.zoneId);
    return z ? z[feed.metric] : null;
  }
  return people.total[feed.metric];
}

function labelFor(feed: TslFeed, value: number | null): string {
  const n = value == null ? "—" : String(value);
  return `${feed.prefix ?? ""}${n}${feed.suffix ?? ""}`;
}

class TslService extends ConnectionLifecycle<{ host: string; port: number }> {
  private feeds: TslFeed[] = [];

  private socket: net.Socket | null = null;
  private connected = false;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    super("tsl", "tsl:status");
  }

  /** Is a scoreboard connected and being fed people counts right now? Read by
   *  SenSource's poll gate, which otherwise counts only browsers. */
  isSending(): boolean {
    return this.connected && this.feeds.length > 0;
  }

  configure(host: string, port: number, feeds: TslFeed[]): void {
    this.feeds = feeds;
    this.retarget(dialTarget(host, port));
  }

  /** Update only the feed list (e.g. when zones/mappings change). */
  setFeeds(feeds: TslFeed[]): void {
    this.feeds = feeds;
    if (this.connected) this.sendAll(sensourceService.getLatest());
  }

  protected override get startNote(): string | null {
    return this.target && `connecting ${this.target.host}:${this.target.port}`;
  }

  override start(): void {
    if (this.running || !this.configured) return;
    super.start();
    if (!this.refreshTimer) {
      this.refreshTimer = setInterval(() => {
        if (this.connected) this.sendAll(sensourceService.getLatest());
      }, REFRESH_MS);
      this.refreshTimer.unref(); // a scoreboard refresh is never what keeps the process alive
    }
  }

  protected override teardown(): void {
    this.refreshTimer = clearedInterval(this.refreshTimer);
    this.socket?.destroy();
    this.socket = null;
    this.connected = false;
  }


  /** Called by the broadcaster on every people:count update. */
  onPeopleCount(people: PeopleCountDTO): void {
    if (this.connected) this.sendAll(people);
  }

  /** Test connects without sending because a write would repaint tile 0. */
  async test(host: string, port: number): Promise<{ ok: boolean; message?: string }> {
    return new Promise((resolve) => {
      const sock = net.connect({ host, port }, () => {
        sock.end();
        resolve({ ok: true, message: `Reachable at ${host}:${port} (nothing sent)` });
      });
      sock.setTimeout(5000);
      sock.on("timeout", () => {
        sock.destroy();
        resolve({ ok: false, message: `Timed out connecting to ${host}:${port}` });
      });
      sock.on("error", (err) => resolve({ ok: false, message: err.message }));
    });
  }

  protected async connect(): Promise<void> {
    const t = this.target;
    if (!this.running || !t) return;
    // close checks current(run) because an old socket can close after restart.
    const run = this.run;
    const sock = net.connect({ host: t.host, port: t.port });
    sock.unref(); // an idle output socket must not hold the process open
    this.socket = sock;
    // TSL is send-only. Drain any incoming bytes: unread, they stall the peer and hide its close.
    sock.on("data", () => {});
    sock.on("connect", () => {
      this.connected = true;
      this.reachable(`Sending to ${t.host}:${t.port}`);
      this.sendAll(sensourceService.getLatest());
    });
    sock.on("error", (err) => {
      this.noteOutage(`${t.host}:${t.port} unreachable (${err.message})`);
      this.report("error", `Can't reach ${t.host}:${t.port} — ${err.message}`);
    });
    sock.on("close", () => {
      if (this.socket === sock) this.socket = null;
      if (!this.current(run)) return;
      this.connected = false;
      this.scheduleReconnect(run);
    });
  }

  private sendAll(people: PeopleCountDTO | null): void {
    const sock = this.socket;
    if (!sock || !this.connected) return;
    for (const feed of this.feeds) {
      const label = labelFor(feed, valueFor(people, feed));
      try {
        sock.write(buildTsl31Packet(feed.displayIndex, label));
      } catch (err) {
        console.error("[tsl] write error:", scrubCause(err));
      }
    }
  }

  /** Use a fixed ceiling because TSL is an output with no SSE subscribers. */
  protected override get reconnectCeilingMs(): number {
    return OUTPUT_RECONNECT_CEILING_MS;
  }

  protected override get unrefReconnect(): boolean {
    return true;
  }
}

export const tslService = new TslService();

// A connected scoreboard is watching the counts just as much as a browser is,
// and the SSE subscriber check cannot see it. See addDemandSource.
sensourceService.addDemandSource(() => tslService.isSending());
