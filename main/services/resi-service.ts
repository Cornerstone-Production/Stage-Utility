// Polls Resi's encoder status and publishes whether anything is streaming.
// The /events join may fail without taking down the encoder status.

import { errorMessage } from "./errors.js";
import { scrub } from "./scrub.js";
import type { ResiInventoryDTO, ResiWatch } from "../types/resi.js";
import type { StreamStatusDTO } from "../types/stage.js";
import { addSubscriptionListener, channelNamedByClient, channelWantedInProcess } from "./broadcaster.js";
import { StatusIntegration } from "./integration-base.js";
import { encoderIsLive, startedAtFrom, type ResiEncoder, type ResiEvent } from "./resi-broadcasts.js";
import { ResiClient } from "./resi-client.js";
import { resiDevices } from "./resi-devices.js";
import { resiFeeds } from "./resi-feeds.js";
import { RESI_SAMPLE_MS, resiHistory } from "./resi-history-store.js";
import { ResiReads } from "./resi-reads.js";
import { entriesOf, WATCH_ALL, watchedEncoders } from "./resi-watch.js";
import { serviceWindow } from "./service-window.js";
import { streamStartStore } from "./stream-start-store.js";
import { plural } from "./plural.js";

/** RESI_DEBUG=1 logs one encoder object, once per connection, scrubbed: the one field read is `status`, and the payload's other fields are inspected from real shapes, not guessed. */
const RESI_DEBUG = process.env.RESI_DEBUG === "1";
/** While something is watching; Resi's own status is ~20s fresh, so faster buys nothing. */
const POLL_MS = 15_000;
/** Nobody watching: the automation engine still wants to know we went live. */
const IDLE_POLL_MS = 120_000;

const OFFLINE: StreamStatusDTO = {
  connected: false,
  live: false,
  startedAt: null,
  detail: null,
};

/** The sub-line: what these encoders are called. Falls back to the uuid until the join answers. */
function nameList(client: ResiClient, encoders: readonly ResiEncoder[]): string | null {
  return encoders.map((e) => client.names.get(e.uuid) ?? e.uuid).join(" + ") || null;
}

class ResiService extends StatusIntegration<StreamStatusDTO> {
  /** The configured account, or null. Replaced whole when the credentials change. */
  private client: ResiClient | null = null;
  private watch: ResiWatch = WATCH_ALL;
  /** Resi's encoders at the last good poll. */
  private listed: ResiEncoder[] = [];
  /** What nothing had asked for at the last poll, when the next is a long way off: it is brought forward when something does. */
  private unread: { details: boolean; feeds: boolean } = { details: false, feeds: false };

  constructor() {
    super("resi", "resi:status", OFFLINE);
  }

  protected get configured(): boolean {
    return this.client !== null;
  }

  /**
   * Is something showing or acting on the devices' own readings? A client that has
   * NAMED the channel, not one with no filter: each of these reads goes to Resi per
   * encoder, and curl or a Home Assistant client asked for none of them.
   */
  private get detailsWanted(): boolean {
    return channelNamedByClient("resi:devices") || channelWantedInProcess("resi:devices");
  }

  /** Is a screen showing a video feed of a device, or a page offering them? */
  private get feedsWanted(): boolean {
    return channelNamedByClient("resi:feeds");
  }

  /** Something that shows the devices has opened: read now rather than up to two minutes from now. */
  subscriptionsChanged(): void {
    if ((this.unread.details && this.detailsWanted) || (this.unread.feeds && this.feedsWanted)) this.scheduleIn(0);
  }

  /** Between services an outage is tried half an hour apart. A screen opened in that wait is not left to sit through it; a short one is kept. */
  protected override nextReconnectDelayMs(): number {
    const ms = super.nextReconnectDelayMs();
    if (ms > IDLE_POLL_MS) this.unread = { details: !this.detailsWanted, feeds: !this.feedsWanted };
    return ms;
  }

  protected override get watched(): boolean {
    return super.watched || this.feedsWanted;
  }

  /** The watched encoders by name, from what is already known: a rule editor opening asks Resi nothing. */
  encoderOptions(): { value: string; label: string }[] {
    return watchedEncoders(this.listed, this.watch).map((w, i) => ({ value: w.id, label: w.name || this.client?.names.get(w.id) || `Encoder ${i + 1}` }));
  }

  /** Every encoder and decoder on the account, for the settings to offer. */
  inventory(username: string, password: string): Promise<ResiInventoryDTO> {
    return (this.client?.isFor(username, password) ? this.client : new ResiClient(username, password)).inventory();
  }

  /** Outlasts the idle poll, so a box failing on alternate polls is one outage. */
  protected override get outageSettleMs(): number {
    return 2 * IDLE_POLL_MS;
  }

  configure(username: string, password: string, watch: ResiWatch = WATCH_ALL): void {
    const user = username.trim();
    // Another account's stream is not this one's: its stored start goes. Not at boot, when there was no account before.
    if (this.client && user !== this.client.username) streamStartStore.clear("resi");
    if (!this.client?.isFor(user, password)) {
      this.client = user && password ? new ResiClient(user, password) : null;
      this.listed = [];
      resiDevices.stop();
      resiFeeds.stop();
    }
    this.watch = watch;
    this.reconfigure();
  }

  protected override get startNote(): string {
    return "polling encoder status";
  }

  /** An off-air sighting is only good for the encoders and account it watched, and only while it kept watching. */
  protected override forgetTarget(): void {
    this.sawOffAir = false;
  }

  /** One-shot check for the Integrations "Test connection" button. */
  async test(username: string, password: string): Promise<{ ok: boolean; message?: string }> {
    try {
      const client = new ResiClient(username, password);
      const encoders = await client.encoderStatus();
      const live = encoders.filter(encoderIsLive).length;
      // An account without decoders, or one whose list will not read, still streams.
      const decoders = await client.decoders().then((d) => plural(d.length, "decoder"), (err) => `the decoder list could not be read (${errorMessage(err)})`);
      return {
        ok: true,
        message: `Connected to Resi — ${plural(encoders.length, "encoder")}, ${live} streaming, ${decoders}`,
      };
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    }
  }

  protected async connect(): Promise<void> {
    const { client } = this;
    if (!this.running || !client) return;
    this.unread = { details: false, feeds: false };
    resiFeeds.starting();
    const run = this.run;
    try {
      const all = await client.encoderStatus();
      // The run, not `running`: a reconfigure restarts inside these awaits, and the old account's data must not be published or cached as the new one's.
      if (!this.current(run)) return;

      this.listed = all;
      // One that stopped is not on that event when it starts again.
      for (const e of all) if (!encoderIsLive(e)) client.namedEvents.delete(e.uuid);

      // After the status call and not fatal: it supplies names and a start, and the readout survives without it.
      const eventsError = await client.refreshEvents();
      if (!this.current(run)) return;
      if (eventsError !== client.eventsError) {
        client.eventsError = eventsError;
        if (eventsError) {
          console.warn(
            `[resi] broadcast list unavailable (${scrub(eventsError)}) — encoder names fall back to ids and the elapsed clock to what we observed`,
          );
        } else {
          console.log("[resi] broadcast list readable again — encoder names and reported start times are back");
        }
      }

      for (const e of all) if (e.name) client.names.set(e.uuid, e.name);
      const watched = watchedEncoders(all, this.watch).flatMap((w) => w.row ?? []);
      const live = watched.filter(encoderIsLive);

      if (!this.last.connected) {
        this.reachable(`Connected to Resi — watching ${plural(watched.length, "encoder")}`);
        // One encoder, once per connection: for identifying a field, not watching one.
        if (RESI_DEBUG && all[0]) console.log(`[resi] encoder payload shape: ${scrub(JSON.stringify(all[0]))}`);
      }

      this.emitIfChanged({
        connected: true,
        live: live.length > 0,
        startedAt: this.startedFor(live, client.events),
        detail: nameList(client, live.length ? live : watched),
      });

      const details = this.detailsWanted;
      const recording = live.length > 0 || resiDevices.decoderPlaying;
      resiHistory.setRecording(recording);
      // A decoder can play with no encoder live. Looked for around a service, not all week.
      const looking = !recording && !details && entriesOf(this.watch, "decoder").length > 0 && !serviceWindow.isDormant();
      const feeds = this.feedsWanted;
      this.unread = { details: !details, feeds: !feeds };
      const poll = { client, reads: new ResiReads(client), encoders: all, watch: this.watch, startedAt: this.last.startedAt, current: () => this.current(run) };
      // Before the details, which come from other hosts: one that hangs does not hold up the live state.
      this.scheduleIn(details || feeds || this.inDemand ? POLL_MS : recording ? resiHistory.nextIn() : looking ? RESI_SAMPLE_MS : IDLE_POLL_MS, run);
      const readings = details || resiHistory.due();
      if (!feeds) resiFeeds.rest();
      if (!readings && !recording) resiDevices.rest(poll);
      await Promise.all([feeds && resiFeeds.refresh(poll), readings && resiDevices.refresh(poll)]);
      if (looking) await resiDevices.lookForPlaying(poll);
    } catch (err) {
      // A replaced run's failure keeps the new run's state.
      if (this.current(run)) {
        // Only a refused token is dropped: a timeout or a 5xx keeps it, so a retry does not send the password again.
        // What happened while it could not see is unknown: a stream that starts now was not watched starting.
        this.sawOffAir = false;
        resiDevices.unreachable();
        resiFeeds.unreachable();
      }
      const msg = errorMessage(err);
      this.failAttempt(run, `status unavailable (${msg}) — backing off quietly`, `Can't reach Resi — ${msg}`);
    }
  }

  /**
   * Whether a previous successful poll found Resi reachable and not streaming:
   * what makes an elapsed clock honest, since the only derivable start is the
   * moment we watched it change. In memory: yesterday's sighting must not vouch for today.
   */
  private sawOffAir = false;

  /**
   * When the stream started, in order of trust: (1) a start Resi reports (the
   * /events row containing now); (2) one already established for this stream,
   * persisted so a restart mid-service keeps the number; (3) null, when found
   * already streaming and never seen to start. Widgets then show LIVE with no
   * number rather than time the integration.
   */
  private startedFor(live: ResiEncoder[], events: readonly ResiEvent[]): string | null {
    if (!live.length) {
      // Off air and watching: the next stream is one we will see begin.
      streamStartStore.clear("resi");
      this.sawOffAir = true;
      return null;
    }

    const now = Date.now();
    const reported = live.map((e) => startedAtFrom(e, events, now)).filter((x): x is string => !!x);
    if (reported.length) {
      const earliest = new Date(Math.min(...reported.map((x) => Date.parse(x)))).toISOString();
      streamStartStore.remember("resi", earliest);
      return earliest;
    }

    const known = streamStartStore.known("resi");
    if (known) return known;

    // First sighting of this stream. Only trust a clock we started ourselves.
    return this.sawOffAir ? streamStartStore.observe("resi") : null;
  }

  /** A saved setting starts the poll again. It is not Resi being switched off, so the devices' problems are kept: renaming an encoder does not end its alert. */
  protected override restart(): void {
    super.stop();
    if (this.configured) this.start();
  }

  override stop(): void {
    super.stop();
    this.client?.forgetToken();
    this.sawOffAir = false;
    this.unread = { details: false, feeds: false };
    resiDevices.stop();
    resiFeeds.stop();
  }
}

export const resiService = new ResiService();

addSubscriptionListener(() => resiService.subscriptionsChanged());
