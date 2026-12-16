// Poll the REAPER Web Interface because it has no push socket.

import { fetchFailureMessage } from "./errors.js";
import type { ReaperStatusDTO } from "../types/stage.js";
import { StatusIntegration } from "./integration-base.js";
import { scrubCause } from "./scrub.js";

/**
 * The web interface also RUNS an action: `GET /_/<command id>`. These three are
 * REAPER's own transport commands, and Record (1013) is a TOGGLE — pressed while
 * recording it stops the recording, which is why `transport("record")` reads the
 * transport before it sends anything. See `transport`.
 */
const COMMAND_IDS = { record: 1013, stop: 1016, play: 1007 } as const;

/** What `reaper.transport` can ask for. */
export type ReaperTransportCommand = keyof typeof COMMAND_IDS;

export function isReaperTransportCommand(value: string): value is ReaperTransportCommand {
  return Object.hasOwn(COMMAND_IDS, value);
}

/** The one seam: tests drive the transport commands without a REAPER. */
export const reaperDeps: { fetch: typeof fetch } = {
  fetch: (input, init) => fetch(input, init),
};

const POLL_MS = 1000; // active cadence (someone is watching the channel)
const IDLE_POLL_MS = 5000; // no subscribers — keep the connection badge warm, cheaply
const REQUEST_TIMEOUT_MS = 4000;

const OFFLINE: ReaperStatusDTO = {
  connected: false,
  recording: false,
  recordPaused: false,
  playing: false,
  positionSeconds: null,
  positionString: null,
};

/** Keep read separate from the status DTO so an unreadable transport cannot be mistaken for stopped. */
export interface TransportRead {
  read: boolean;
  status: ReaperStatusDTO;
}

/**
 * Fold one `/_/TRANSPORT` response body into a status snapshot. Pure + exported
 * so the parse can be unit-tested without a live REAPER. `connected` is true
 * because the HTTP request landed; whether REAPER itself answered is `read`.
 */
export function parseTransport(body: string): TransportRead {
  const line = body.split("\n").find((l) => l.startsWith("TRANSPORT")) ?? "";
  const f = line.split("\t");
  if (f[0] !== "TRANSPORT" || f.length < 2) return { read: false, status: { ...OFFLINE, connected: true } };
  // An empty or non-numeric playstate is not an answer: Number("") is 0, which
  // would read as "stopped" and let Record press its toggle on a machine that may
  // be rolling.
  const playstate = f[1].trim() === "" ? NaN : Number(f[1]);
  if (!Number.isFinite(playstate)) return { read: false, status: { ...OFFLINE, connected: true } };
  const recording = (playstate & 4) === 4;
  const secs = f.length > 2 && f[2] !== "" ? Number(f[2]) : NaN;
  return {
    read: true,
    status: {
      connected: true,
      recording,
      recordPaused: recording && (playstate & 2) === 2, // playstate 6
      playing: (playstate & 1) === 1 && !recording,
      positionSeconds: Number.isFinite(secs) ? secs : null,
      positionString: f.length > 4 && f[4] ? f[4] : null,
    },
  };
}

/** The web interface answered and REAPER did not — a 200 carrying something that
 *  is not a TRANSPORT line. Its own type so the poll can word it correctly while
 *  still taking the single failure path connect() already has. */
class UnreadableTransport extends Error {
  constructor() {
    super("answered, but the reply was not REAPER's transport — is the web interface enabled?");
    this.name = "UnreadableTransport";
  }
}

class ReaperService extends StatusIntegration<ReaperStatusDTO> {
  private host: string | null = null;
  private port: number | null = null;

  constructor() {
    super("reaper", "reaper:status", OFFLINE);
  }

  protected get configured(): boolean {
    return !!this.host && !!this.port;
  }

  configure(host: string, port: number): void {
    this.host = host?.trim() || null;
    this.port = port > 0 ? Math.floor(port) : null;
    this.resetReport();
    this.restart();
  }

  override start(): void {
    if (this.running || !this.configured) return;
    console.log(`[reaper] polling ${this.host}:${this.port}`);
    super.start();
  }

  /** One-shot reachability check for the Integrations "Test connection" button. */
  async test(host: string, port: number): Promise<{ ok: boolean; message?: string }> {
    try {
      // Through the parser, not a second `startsWith` of its own: "is this
      // REAPER's transport" must have ONE answer, or Test and the poll disagree
      // about a body with the line in second place, or with no tab after the tag.
      if (!parseTransport(await this.fetchTransport(host, port)).read) {
        return { ok: false, message: "Reached the server, but it didn't return TRANSPORT data — is REAPER's web interface enabled?" };
      }
      return { ok: true, message: `Connected to REAPER at ${host}:${port}` };
    } catch (err) {
      return { ok: false, message: fetchFailureMessage(err, `${host}:${port}`) };
    }
  }

  private async fetchTransport(host: string, port: number): Promise<string> {
    return this.get(host, port, "TRANSPORT");
  }

  /** One `GET /_/<path>` against the web interface. Throws on anything but 2xx. */
  private async get(host: string, port: number, path: string): Promise<string> {
    const res = await reaperDeps.fetch(`http://${host}:${port}/_/${path}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`REAPER returned HTTP ${res.status}`);
    return await res.text();
  }

  /** Record (1013) toggles, so read the current transport before sending it. */
  async transport(command: ReaperTransportCommand): Promise<{ ok: boolean; detail: string }> {
    // One action at a time, each reading the transport inside its own turn: two
    // records racing both read "not recording" and the second press stops it.
    const turn = this.transportTurn.then(() => this.runTransport(command));
    this.transportTurn = turn.then(() => undefined, () => undefined);
    return turn;
  }

  /** The tail of the transport queue. */
  private transportTurn: Promise<void> = Promise.resolve();

  private async runTransport(command: ReaperTransportCommand): Promise<{ ok: boolean; detail: string }> {
    const { host, port } = this;
    if (!host || !port) return { ok: false, detail: "REAPER is not configured" };
    try {
      if (command === "record") {
        const { read, status } = parseTransport(await this.fetchTransport(host, port));
        if (!read) {
          const detail =
            `could not read REAPER's transport at ${host}:${port} — refusing to press Record, ` +
            "which is a toggle and would stop a recording already running. Is REAPER's web " +
            "interface enabled, and is anything (a proxy, a captive portal) in front of it?";
          console.warn(`[reaper] transport record refused: ${detail}`);
          return { ok: false, detail };
        }
        // The read is NOT published. Publishing it set connected=true, so after an
        // outage connect()'s "was it down?" check passed and the recovery was never
        // reported. The state belongs to the poll alone; the one scheduled below
        // refreshes the indicator.
        if (status.recording) {
          console.log("[reaper] transport record -> already recording");
          if (this.running) this.scheduleIn(0);
          return { ok: true, detail: "already recording" };
        }
      }
      const id = COMMAND_IDS[command];
      await this.get(host, port, String(id));
      console.log(`[reaper] transport ${command} -> sent ${id}`);
      // Poll NOW rather than at the idle cadence: the recording indicator and a
      // bound cue pair both read the poll's snapshot. scheduleIn reuses the one
      // timer this integration has — a second timer would double the poll rate.
      if (this.running) this.scheduleIn(0);
      return { ok: true, detail: `sent ${id}` };
    } catch (err) {
      // NOT errorMessage: Node says "fetch failed" for every network failure and
      // puts ECONNREFUSED and the address on `cause`. "REAPER transport failed:
      // fetch failed" is a line an operator can do nothing with at 9am.
      const detail = fetchFailureMessage(err, `${host}:${port}`);
      console.warn(`[reaper] transport ${command} failed: ${scrubCause(detail)}`);
      return { ok: false, detail };
    }
  }

  protected async connect(): Promise<void> {
    if (!this.running || !this.host || !this.port) return;
    const run = this.run;
    try {
      const body = await this.fetchTransport(this.host, this.port);
      // The run, not `running`: a host change restarts inside this await, and
      // the old box's answer must not be published as the new one's.
      if (!this.current(run)) return;
      const { read, status } = parseTransport(body);
      // Reached SOMETHING, but not REAPER. A green badge over a machine whose
      // transport cannot be read is the same lie `transport` now refuses to act
      // on, and `test()` has always called this out — so the poll says it too,
      // rather than publishing a confident "not recording" and reporting
      // "Connected".
      //
      // THROWN rather than handled here, so it takes the one failure path this
      // function already has: reporting, going offline, backing off and the
      // first-failure gate are written once. A second copy of that block would
      // be a second outage line in a release whose whole point was that there
      // were already twelve copies of one.
      if (!read) throw new UnreadableTransport();
      if (!this.last.connected) {
        this.resetBackoff();
        this.report("connected", `Connected to REAPER at ${this.host}:${this.port}`);
      }
      this.emitIfChanged(status);
      // Poll fast while anything is consuming this channel — a display OR an
      // in-process reader the SSE check cannot see, such as an automation rule
      // carrying the "REAPER is recording" condition. Asking only about browsers
      // left that condition reading a snapshot up to IDLE_POLL_MS stale on the
      // unattended box that is the whole point of automation.
      this.scheduleIn(this.inDemand ? POLL_MS : IDLE_POLL_MS);
    } catch (err) {
      // A failure from the host the operator has just moved away from is not
      // the new host's: nothing to report, blank or reschedule.
      if (!this.current(run)) return;
      // "Unreachable" is the wrong word for a box that answered, so the two
      // causes word themselves and share everything else.
      const where = `${this.host}:${this.port}`;
      const detail =
        err instanceof UnreadableTransport
          ? `${where} ${err.message}`
          : `Can't reach ${where} — ${fetchFailureMessage(err, where)}`;
      this.noteOutage(`${detail} — backing off quietly`);
      this.report("error", detail);
      this.goOffline();
      this.scheduleReconnect();
    }
  }

  /** Tick while recording. OBS exposes duration for a clock anchor, while REAPER only supplies transport position and state. */
  protected override changed(p: ReaperStatusDTO, next: ReaperStatusDTO): boolean {
    const stateChanged =
      p.connected !== next.connected ||
      p.recording !== next.recording ||
      p.recordPaused !== next.recordPaused ||
      p.playing !== next.playing;
    const tick = next.recording && p.positionString !== next.positionString;
    return stateChanged || tick;
  }

}

export const reaperService = new ReaperService();
