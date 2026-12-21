
import { errorMessage } from "./errors.js";
import type { SplMetricsDTO } from "../types/stage.js";
import { broadcast } from "./broadcaster.js";
import { StatusIntegration } from "./integration-base.js";
import {
  ModernSmaartAdapter,
  STREAM_IDLE_MS,
  type SmaartAdapter,
  type SmaartInput,
  type SplReading,
  type SplStreamStall,
} from "./smaart-protocol.js";
import { trailing } from "./timers.js";

/** The one seam: tests drive the connect path without a Smaart. */
export const smaartDeps: { adapter: (host: string, port: number) => SmaartAdapter } = {
  adapter: (host, port) => new ModernSmaartAdapter(host, port),
};
/** Trailing throttle for broadcasts — 4 Hz is smooth for a numeric readout. */
const BROADCAST_THROTTLE_MS = 250;
/** Per-stream frame rate requested from Smaart (≤ 8). */
const TARGET_FPS = 4;

const OFFLINE: SplMetricsDTO = { connected: false, apiVersion: null, meters: {} };

/** What the log says when the adapter gave up on a stream itself. */
const STALL_LINES: Record<SplStreamStall, string> = {
  "connect-timeout": "a meter stream never opened — reconnecting",
  idle: `a meter stream went silent for ${STREAM_IDLE_MS / 1000} s — reconnecting`,
};

/** The one reading of the settings, so Test connection and the live connection
 *  dial the same host and send the same password. */
function normalise(host: string, port: number, password: string | null) {
  return {
    host: host?.trim() || null,
    port: port > 0 ? Math.floor(port) : null,
    password: password?.trim() || null,
  };
}

function meterId(deviceName: string, channelName: string): string {
  return `${deviceName}::${channelName}`;
}

class SmaartService extends StatusIntegration<SplMetricsDTO> {
  private host: string | null = null;
  private port: number | null = null;
  private password: string | null = null;

  private adapter: SmaartAdapter | null = null;
  private streamClosers: (() => void)[] = [];
  /** Meters still to send their first reading since the last connect. The
   *  back-off is forgiven once every one has, not on connect: a Smaart that
   *  answers the control socket but leaves a meter silent would otherwise be
   *  torn down and redialled at the base delay forever. */
  private unread = new Set<string>();

  /** Coalesces a burst of readings into one broadcast. */
  private readonly throttle = trailing(BROADCAST_THROTTLE_MS, () => this.publish(this.last, false));

  constructor() {
    super("smaart", "spl:metrics", OFFLINE);
  }

  protected get configured(): boolean {
    return !!this.host && !!this.port;
  }

  configure(host: string, port: number, password: string | null): void {
    ({ host: this.host, port: this.port, password: this.password } = normalise(host, port, password));
    this.resetReport();
    this.restart();
  }

  override start(): void {
    if (this.running || !this.configured) return;
    console.log(`[smaart] connecting ${this.host}:${this.port}`);
    super.start();
  }

  protected override teardown(): void {
    this.teardownStreams();
    this.adapter?.close();
    this.adapter = null;
  }

  /** One-shot reachability check for the Integrations "Test connection" button. */
  async test(
    host: string,
    port: number,
    password: string | null,
  ): Promise<{ ok: boolean; message?: string }> {
    const target = normalise(host, port, password);
    if (!target.host || !target.port) return { ok: false, message: "Host and Port are required" };
    const adapter = smaartDeps.adapter(target.host, target.port);
    try {
      await adapter.connect({ password: target.password });
      const inputs = await adapter.listInputs();
      const app = adapter.serverInfo?.applicationName ?? "Smaart";
      const ver = adapter.serverInfo?.applicationVersion ?? `API v${adapter.apiVersion}`;
      return {
        ok: true,
        message: `Connected to ${app} ${ver} — ${inputs.length} calibrated input(s)`,
      };
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    } finally {
      adapter.close();
    }
  }

  protected async connect(): Promise<void> {
    if (!this.running || !this.host || !this.port) return;
    const run = this.run;
    const adapter = smaartDeps.adapter(this.host, this.port);
    this.adapter = adapter;
    try {
      await adapter.connect({ password: this.password });
      const inputs = await adapter.listInputs();
      // The run, not `running`: a reconfigure restarts inside these awaits.
      if (!this.current(run)) {
        adapter.close();
        return;
      }
      // Seed the snapshot with empty meters so displays show channels immediately.
      const meters: SplMetricsDTO["meters"] = {};
      for (const inp of inputs) {
        meters[meterId(inp.deviceName, inp.channelName)] = {
          deviceName: inp.deviceName,
          channelName: inp.channelName,
          metrics: {},
          ts: null,
        };
      }
      this.last = { connected: true, apiVersion: adapter.apiVersion, meters };
      this.unread = new Set(Object.keys(meters));
      this.openStreams(adapter, inputs);
      if (inputs.length === 0) this.resetBackoff();
      this.report(
        "connected",
        `Connected to ${adapter.serverInfo?.applicationName ?? "Smaart"} — ${inputs.length} input(s)`,
      );
      this.publish(this.last, true);
    } catch (err) {
      // teardown() closes the old adapter on a reconfigure, so its read rejects here: not the new host's failure.
      if (!this.current(run)) {
        adapter.close();
        return;
      }
      const msg = errorMessage(err);
      this.noteOutage(`${this.host}:${this.port} unreachable (${msg}) — backing off quietly`);
      this.report("error", `Can't reach ${this.host}:${this.port} — ${msg}`);
      // Let go of the adapter before closing it so its stream close reads as superseded, not a second drop.
      if (this.adapter === adapter) this.adapter = null;
      // The adapter's close is the control socket's; streams already open are ours to close.
      this.teardownStreams();
      adapter.close();
      this.goOffline();
      this.scheduleReconnect();
    }
  }

  private openStreams(adapter: SmaartAdapter, inputs: SmaartInput[]): void {
    this.teardownStreams();
    for (const inp of inputs) {
      const id = meterId(inp.deviceName, inp.channelName);
      const closer = adapter.openSplStream(
        inp,
        TARGET_FPS,
        (reading: SplReading) => this.onReading(adapter, id, reading),
        (stall) => this.onStreamClose(adapter, stall),
      );
      this.streamClosers.push(closer);
    }
  }

  /** A reading replaces the snapshot rather than writing into it: once offline,
   *  `last` is the shared OFFLINE constant, and a write there is a phantom meter
   *  in every later offline snapshot. A reading from an adapter already let go of
   *  (offline, stopped or superseded) is not this connection's. */
  private onReading(adapter: SmaartAdapter, id: string, reading: SplReading): void {
    if (this.adapter !== adapter) return;
    if (this.unread.delete(id) && this.unread.size === 0) this.resetBackoff();
    const meter = this.last.meters[id];
    this.last = {
      ...this.last,
      meters: {
        ...this.last.meters,
        [id]: {
          deviceName: meter?.deviceName ?? reading.deviceName,
          channelName: meter?.channelName ?? reading.channelName,
          metrics: reading.metrics,
          ts: reading.timestamp,
        },
      },
    };
    this.scheduleBroadcast();
  }

  /** A stream dropped — if we're still meant to be running, reconnect the lot. */
  private onStreamClose(adapter: SmaartAdapter, stall?: SplStreamStall): void {
    if (!this.running || this.adapter !== adapter) return;
    if (stall) this.noteOutage(STALL_LINES[stall], `stall:${stall}`);
    else this.noteOutage("stream closed — reconnecting");
    this.teardownStreams();
    if (this.adapter === adapter) this.adapter = null;
    adapter.close();
    this.report("error", stall ? "Smaart stream stalled — reconnecting" : "Smaart stream dropped — reconnecting");
    this.goOffline();
    this.scheduleReconnect();
  }

  private teardownStreams(): void {
    for (const close of this.streamClosers.splice(0)) {
      try {
        close();
      } catch {
        /* ignore */
      }
    }
  }

  private scheduleBroadcast(): void {
    this.throttle.schedule();
  }

  protected override emit(snapshot: SplMetricsDTO): void {
    this.publish(snapshot, true);
  }

  private publish(snapshot: SplMetricsDTO, immediate: boolean): void {
    this.last = snapshot; // always kept fresh — the SPL recorder pulls getLatest()
    if (immediate) this.throttle.cancel();
    // inDemand includes the automation engine's in-process reads.
    if (this.inDemand) {
      // Bump only when a frame goes out.
      this.bumpRev();
      broadcast(this.channel, this.stamped(snapshot));
    }
  }
}

export const smaartService = new SmaartService();
