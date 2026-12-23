// OBS events drive an anchored record clock. Re-read the anchor on a keepalive to correct drift without polling at 1 Hz.

import { errorMessage } from "./errors.js";
import { OutageLog } from "./repeat-log.js";
import type { ObsStatusDTO } from "../types/stage.js";
import { dialTarget, StatusIntegration } from "./integration-base.js";
import { recordElapsedMs } from "./obs-record-clock.js";
import {
  closeCodeOf,
  ObsTimeoutError,
  ObsWebSocketAdapter,
  standDownReason,
  type ObsAdapter,
  type ObsClose,
  type ObsEvent,
} from "./obs-protocol.js";
import { scrub, scrubCause } from "./scrub.js";
import { clearedInterval } from "./timers.js";

/** How often the record anchor is re-read while recording: a drift correction (OBS's `outputDuration` counts what was recorded, which lags wall-clock on dropped frames), not a timecode poll. */
const ANCHOR_KEEPALIVE_MS = 30_000;

const OFFLINE: ObsStatusDTO = {
  connected: false,
  recording: false,
  recordPaused: false,
  streaming: false,
  virtualCam: false,
  recordAnchorMs: null,
  recordSampledAt: null,
};

/** OBS's "HH:MM:SS.mmm" timecode as milliseconds, or null. Fallback for a `GetRecordStatus` without a usable `outputDuration`. */
export function timecodeToMs(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = /^(\d+):([0-5]\d):([0-5]\d)(?:\.(\d{1,3}))?$/.exec(v.trim());
  if (!m) return null;
  return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number((m[4] ?? "0").padEnd(3, "0"));
}

/**
 * The record anchor from a `GetRecordStatus` response, stamped at `at`.
 * `recording` is passed in because the caller already folded the event that
 * changed it, and the two must agree.
 */
export function recordAnchorFrom(
  rec: Record<string, unknown>,
  recording: boolean,
  at: number = Date.now(),
): Pick<ObsStatusDTO, "recordAnchorMs" | "recordSampledAt"> {
  if (!recording) return { recordAnchorMs: null, recordSampledAt: null };
  const raw = rec.outputDuration;
  const ms =
    typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : timecodeToMs(rec.outputTimecode);
  return ms == null
    ? { recordAnchorMs: null, recordSampledAt: null }
    : { recordAnchorMs: ms, recordSampledAt: new Date(at).toISOString() };
}

/**
 * Fold a `GetRecordStatus` answer: OBS's own word on recording, pause and anchor,
 * newer than any event that arrived before it on the same socket. A paused
 * duration that has not moved keeps its stamp, or every keepalive would
 * republish a number that cannot have changed.
 */
export function foldRecordStatus(prev: ObsStatusDTO, rec: Record<string, unknown>, at: number = Date.now()): ObsStatusDTO {
  const recording = rec.outputActive === true;
  const recordPaused = rec.outputPaused === true;
  const anchor = recordAnchorFrom(rec, recording, at);
  const held = recordPaused && prev.recordPaused && anchor.recordAnchorMs === prev.recordAnchorMs;
  return { ...prev, recording, recordPaused, ...(held ? {} : anchor) };
}

/** The status reads a connection is seeded from. The keepalive repeats the record
 *  read always and each other read until it has been answered on this connection. */
const STATUS_READS = {
  record: { request: "GetRecordStatus", what: "record anchor", fold: foldRecordStatus },
  stream: {
    request: "GetStreamStatus",
    what: "streaming state",
    fold: (s: ObsStatusDTO, r: Record<string, unknown>): ObsStatusDTO => ({ ...s, streaming: r.outputActive === true }),
  },
  virtualCam: {
    request: "GetVirtualCamStatus",
    what: "virtual camera state",
    fold: (s: ObsStatusDTO, r: Record<string, unknown>): ObsStatusDTO => ({ ...s, virtualCam: r.outputActive === true }),
  },
} as const;
type StatusRead = keyof typeof STATUS_READS;
const ALL_READS = Object.keys(STATUS_READS) as StatusRead[];

/** What configure() dials and test() tries: one reading of the settings, so Test
 *  cannot pass or fail on a password the live connection would not send. */
function dialObs(host: string, port: number, password: string | null) {
  const at = dialTarget(host, port);
  return at && { ...at, password: password?.trim() || null };
}

/**
 * Fold one OBS event into the status snapshot. Pure + exported for tests.
 * RecordStateChanged keeps `recording` true while paused, and rolls the anchor
 * forward to `at` so a resume does not replay the pause as recorded time.
 */
export function reduceObsEvent(prev: ObsStatusDTO, evt: ObsEvent, at: number = Date.now()): ObsStatusDTO {
  const d = evt.eventData;
  switch (evt.eventType) {
    case "RecordStateChanged": {
      const active = d.outputActive === true;
      const state = typeof d.outputState === "string" ? d.outputState : "";
      const rolled = active ? recordElapsedMs(prev, at) : null;
      return {
        ...prev,
        recording: active,
        recordPaused: state.endsWith("PAUSED"),
        recordAnchorMs: rolled,
        recordSampledAt: rolled == null ? null : new Date(at).toISOString(),
      };
    }
    case "StreamStateChanged":
      return { ...prev, streaming: d.outputActive === true };
    case "VirtualcamStateChanged":
      return { ...prev, virtualCam: d.outputActive === true };
    default:
      return prev;
  }
}

/** One log line per output transition, comparing the folded state not the event (OBS sends STARTING then STARTED). Exported for the test. */
export function logOutputChange(before: ObsStatusDTO, after: ObsStatusDTO): void {
  if (before.recording !== after.recording) console.log(`[obs] recording ${after.recording ? "started" : "stopped"}`);
  if (before.streaming !== after.streaming) console.log(`[obs] streaming ${after.streaming ? "started" : "stopped"}`);
  if (before.virtualCam !== after.virtualCam) console.log(`[obs] virtual camera ${after.virtualCam ? "started" : "stopped"}`);
}

class ObsService extends StatusIntegration<ObsStatusDTO, { host: string; port: number; password: string | null }> {
  private adapter: ObsWebSocketAdapter | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly readOutages = new OutageLog();
  /** The snapshot a connection is building while its status reads are out, or
   *  null once published. Events that arrive meanwhile fold in here, in socket
   *  order with the reads, so the newer of the two wins. */
  private seeding: ObsStatusDTO | null = null;
  /** Status reads not yet answered on this connection; the keepalive retries them. */
  private unread = new Set<StatusRead>();
  /** Reads in a row OBS never answered. One is a slow OBS (a busy encoder can
   *  miss one in three); two in a row with nothing else heard is a dead link. */
  private unanswered = 0;

  constructor() {
    super("obs", "obs:status", OFFLINE);
  }

  configure(host: string, port: number, password: string | null): void {
    this.retarget(dialObs(host, port, password));
  }

  protected override get startNote(): string | null {
    return this.target && `connecting ${this.target.host}:${this.target.port}`;
  }

  /** Close the socket and the keepalive; the base clears the retry timer and drops the snapshot to OFFLINE. */
  protected override teardown(): void {
    this.clearPoll();
    this.adapter?.close();
    this.adapter = null;
  }

  /**
   * The live obs-websocket link, or null. `connected` as well as the adapter:
   * the adapter exists before the handshake, and a write into it times out seconds later.
   */
  liveAdapter(): ObsAdapter | null {
    return this.last.connected ? this.adapter : null;
  }

  /** What Test connection does when the connection is down, as the stand-down
   *  message promises: connect again now, rather than after a back-off that can
   *  run to half an hour. Nothing while the connection is up. */
  resume(): void {
    if (this.last.connected) return;
    this.resetReport();
    this.restart();
  }

  /** One-shot reachability check for the Integrations "Test connection" button. */
  async test(
    host: string,
    port: number,
    password: string | null,
  ): Promise<{ ok: boolean; message?: string }> {
    const t = dialObs(host, port, password);
    if (!t) return { ok: false, message: "Host and Port are required" };
    const adapter = new ObsWebSocketAdapter(t.host, t.port);
    try {
      await adapter.connect({ password: t.password });
      const ver = await adapter.request("GetVersion");
      const obsVer = typeof ver.obsVersion === "string" ? ver.obsVersion : "?";
      const wsVer = typeof ver.obsWebSocketVersion === "string" ? ver.obsWebSocketVersion : "?";
      return { ok: true, message: `Connected to OBS ${obsVer} (obs-websocket ${wsVer})` };
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    } finally {
      adapter.close();
    }
  }

  protected async connect(): Promise<void> {
    const t = this.target;
    if (!this.running || !t) return;
    const run = this.run;
    const adapter = new ObsWebSocketAdapter(t.host, t.port);
    this.adapter = adapter;
    adapter.onEvent((e) => this.onEvent(adapter, e));
    // A close before the handshake completes is this attempt failing; the rejected connect() below handles it, onClose must not double it.
    let identified = false;
    adapter.onClose((close) => {
      if (identified) this.onClose(adapter, close);
    });
    try {
      await adapter.connect({ password: t.password });
      identified = true;
      if (!this.current(run)) {
        adapter.close();
        return;
      }
      this.seeding = { ...OFFLINE, connected: true };
      this.unread = new Set(ALL_READS);
      this.unanswered = 0;
      for (const read of ALL_READS) await this.readStatus(adapter, read, "connect");
      // Replaced, or dropped (onClose let go of it) while the seed was read.
      if (!this.current(run) || this.adapter !== adapter || !this.seeding) return;
      const snap = this.seeding;
      this.seeding = null;
      this.reachable(`Connected to OBS at ${t.host}:${t.port}`);
      this.emit(snap);
      this.startKeepalive(adapter);
    } catch (err) {
      const msg = errorMessage(err);
      // Let go of the adapter before closing it: close() fires onClose synchronously and would take the "dropped" path too.
      if (this.adapter === adapter) this.adapter = null;
      adapter.close();
      // teardown() closes the old adapter on a reconfigure, so its handshake rejects here: not the new host's failure.
      if (!this.current(run)) return;

      // 4009 and 4010 close the socket before the handshake completes, so they arrive here as a rejected promise.
      const reason = standDownReason(closeCodeOf(err));
      if (reason) {
        this.goOffline();
        this.standDown(reason, closeCodeOf(err));
        return;
      }
      this.failAttempt(run, `${t.host}:${t.port} unreachable (${msg}) — backing off quietly`, `Can't reach ${t.host}:${t.port} — ${msg}`);
    }
  }

  /** Apply a change: into the seed while the connection is still reading it, else published. */
  private fold(change: (s: ObsStatusDTO) => ObsStatusDTO): void {
    if (this.seeding) {
      this.seeding = change(this.seeding);
      return;
    }
    const before = this.last;
    this.emitIfChanged(change(before));
    logOutputChange(before, this.last);
  }

  private onEvent(adapter: ObsWebSocketAdapter, evt: ObsEvent): void {
    if (this.adapter !== adapter) return;
    this.unanswered = 0;
    this.fold((s) => reduceObsEvent(s, evt));
    // RecordStateChanged re-anchors on start, pause or resume.
    if (evt.eventType === "RecordStateChanged") void this.readStatus(adapter, "record", evt.eventType);
  }

  private onClose(adapter: ObsWebSocketAdapter, close: ObsClose): void {
    if (!this.running || this.adapter !== adapter) return;
    this.clearPoll();
    if (this.adapter === adapter) this.adapter = null;

    const reason = standDownReason(close.code);
    if (reason) {
      this.standDown(reason, close.code);
      return;
    }

    this.failAttempt(this.run, "connection closed — reconnecting", "OBS connection dropped — reconnecting");
  }

  /**
   * Stop trying, and say why. 4011 is what OBS's Kick button sends ("do not
   * automatically reconnect"); 4009 and 4010 cannot succeed on retry. stop()
   * is the whole stand-down; saving the integration, or a passing Test
   * connection (resume()), starts it again.
   */
  private standDown(reason: string, code: number | null): void {
    console.warn(
      `[obs] ${this.target?.host}:${this.target?.port} ${reason} (close code ${code ?? "none"}) — not reconnecting; save or test the OBS integration to try again`,
    );
    this.report("error", `OBS ${reason}. Not reconnecting — save or test the OBS integration to try again.`);
    this.stop();
  }

  /** How often the keepalive reads OBS; tests shadow it with an own accessor. */
  protected get anchorKeepaliveMs(): number {
    return ANCHOR_KEEPALIVE_MS;
  }

  /**
   * One record read per keepalive, recording or not, plus any seed read still
   * unanswered. It re-anchors a recording, recovers a state the seed could not
   * read, and proves the link: OBS sends nothing on an idle link, so a socket
   * whose far end has gone would otherwise read as connected until an action
   * timed out on it.
   */
  private startKeepalive(adapter: ObsWebSocketAdapter): void {
    this.pollTimer = clearedInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      for (const read of new Set<StatusRead>(["record", ...this.unread])) void this.readStatus(adapter, read, "keepalive");
    }, this.anchorKeepaliveMs);
    // A status poll is never what keeps the process alive; the socket to OBS is.
    this.pollTimer.unref();
  }

  /**
   * Read one status from OBS and fold it in. A failure is returned AND said once
   * per outage, since a timer tick and an event handler have no one to throw to;
   * the read stays on the keepalive until it is answered. Two reads in a row
   * that OBS never answers drop the link: a refused read is an answer, silence
   * is not.
   */
  private async readStatus(adapter: ObsWebSocketAdapter, read: StatusRead, why: string): Promise<string | null> {
    if (this.adapter !== adapter) return null;
    const { request, what, fold } = STATUS_READS[read];
    try {
      const rec = await adapter.request(request);
      if (this.adapter !== adapter) return null;
      this.unanswered = 0;
      const at = Date.now();
      this.fold((s) => fold(s, rec, at));
      this.unread.delete(read);
      const back = this.readOutages.ok(read, at);
      if (back.log) console.log(`[obs] the ${what} is being read again${back.note}`);
      return null;
    } catch (err) {
      const msg = errorMessage(err);
      if (this.adapter !== adapter) return msg;
      this.unread.add(read);
      // A refusal is an answer; only silence counts toward a dead link.
      this.unanswered = err instanceof ObsTimeoutError ? this.unanswered + 1 : 0;
      if (this.unanswered >= 2) {
        this.dropSilent(adapter, what);
        return msg;
      }
      const out = this.readOutages.fail(read, msg, Date.now());
      if (out.log) {
        console.warn(`[obs] ${what} (${why}) failed: ${scrub(msg)} — ${STALE[read]}; asked again every keepalive${out.note}`);
      }
      return msg;
    }
  }

  /** OBS stopped answering on a link that still looks open: let go of it and reconnect. */
  private dropSilent(adapter: ObsWebSocketAdapter, what: string): void {
    this.clearPoll();
    this.adapter = null;
    adapter.close();
    this.failAttempt(
      this.run,
      `OBS did not answer two reads in a row (the last of the ${what}) — the link is dead; reconnecting`,
      "OBS stopped answering — reconnecting",
    );
  }

  private clearPoll(): void {
    // A run is about one connection: carried across a disconnect it would suppress the next one's first line.
    this.readOutages.forget();
    this.seeding = null;
    this.pollTimer = clearedInterval(this.pollTimer);
  }
}

/** What a failed read leaves behind, in the log line. */
const STALE: Record<StatusRead, string> = {
  record: "the recording state and timecode are as last read and may drift from OBS",
  stream: "the streaming state is as last read",
  virtualCam: "the virtual camera state is as last read",
};

export const obsService = new ObsService();

/** Use the running term for status and the noun for action text, as in “already running” and “would start the virtual camera.” */
const OUTPUTS = {
  record: {
    start: "StartRecord",
    stop: "StopRecord",
    active: (s: ObsStatusDTO) => s.recording,
    running: "recording",
    noun: "recording",
  },
  stream: {
    start: "StartStream",
    stop: "StopStream",
    active: (s: ObsStatusDTO) => s.streaming,
    running: "streaming",
    noun: "streaming",
  },
  virtualCam: {
    start: "StartVirtualCam",
    stop: "StopVirtualCam",
    active: (s: ObsStatusDTO) => s.virtualCam,
    running: "running",
    noun: "the virtual camera",
  },
} as const;

/** Which OBS output an action drives. */
export type ObsOutputKind = keyof typeof OUTPUTS;
/** What it asks that output to do. */
export type ObsOutputCommand = "start" | "stop";

export function isObsOutputKind(value: string): value is ObsOutputKind {
  return Object.hasOwn(OUTPUTS, value);
}

export function isObsOutputCommand(value: string): value is ObsOutputCommand {
  return value === "start" || value === "stop";
}

export function obsOutputNoun(kind: ObsOutputKind): string {
  return OUTPUTS[kind].noun;
}

export const obsOutputDeps: {
  adapter: () => Pick<ObsAdapter, "request"> | null;
  status: () => ObsStatusDTO;
} = {
  adapter: () => obsService.liveAdapter(),
  status: () => obsService.getLatest(),
};

/**
 * Start or stop an OBS output over the held connection. Idempotent: `StartRecord`
 * while recording is a request error, so the snapshot answers "already recording"
 * and nothing goes on the wire. Never throws: a failure is a returned result.
 */
export async function obsOutput(
  kind: ObsOutputKind,
  command: ObsOutputCommand,
): Promise<{ ok: boolean; detail: string }> {
  const out = OUTPUTS[kind];
  const adapter = obsOutputDeps.adapter();
  const status = obsOutputDeps.status();
  if (!adapter || !status.connected) {
    const detail = "OBS is not connected";
    console.warn(`[obs] ${kind} ${command} refused: ${detail}`);
    return { ok: false, detail };
  }
  const active = out.active(status);
  if (command === "start" && active) {
    console.log(`[obs] ${kind} start -> already ${out.running}`);
    return { ok: true, detail: `already ${out.running}` };
  }
  if (command === "stop" && !active) {
    console.log(`[obs] ${kind} stop -> already stopped`);
    return { ok: true, detail: "already stopped" };
  }
  const requestType = out[command];
  try {
    await adapter.request(requestType);
    console.log(`[obs] ${kind} ${command} -> sent ${requestType}`);
    // Nothing emitted: OBS answers with its own state-change event, and an optimistic snapshot would be this app deciding what OBS did.
    return { ok: true, detail: `sent ${requestType}` };
  } catch (err) {
    const detail = errorMessage(err);
    console.warn(`[obs] ${kind} ${command} failed: ${scrubCause(detail)}`);
    return { ok: false, detail };
  }
}
