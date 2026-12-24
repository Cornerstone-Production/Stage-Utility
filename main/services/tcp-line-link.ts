// One outgoing TCP connection to a device that is only ever sent to (TSL, RossTalk),
// and the Test button's probe of one. The re-dial, back-off and outage log are
// ConnectionLifecycle's; this adds the socket.

import * as net from "node:net";

import { ConnectionLifecycle, OUTPUT_RECONNECT_CEILING_MS } from "./integration-base.js";

export abstract class TcpLineLink extends ConnectionLifecycle<{ host: string; port: number }> {
  protected socket: net.Socket | null = null;

  /** The socket is up. Call `reachable` with what the operator should read. */
  protected abstract opened(t: { host: string; port: number }): void;

  /** The socket closed under the current run, just before the retry is queued. */
  protected closed(): void {}

  get isOpen(): boolean {
    return !!this.socket && !this.socket.destroyed && this.socket.writable;
  }

  protected override teardown(): void {
    this.socket?.destroy();
    this.socket = null;
  }

  protected async connect(): Promise<void> {
    const t = this.target;
    if (!this.running || !t) return;
    // close checks its captured run because a restart can begin before the old socket closes.
    const run = this.run;
    const sock = net.connect({ host: t.host, port: t.port });
    sock.unref(); // an idle output socket must not hold the process open
    this.socket = sock;
    sock.on("connect", () => this.opened(t));
    // Send-only. Drain any incoming bytes: unread, they stall the device and hide its close.
    sock.on("data", () => {});
    sock.on("error", (err) => {
      this.noteOutage(`${t.host}:${t.port} unreachable (${err.message})`);
      this.report("error", `Can't reach ${t.host}:${t.port} — ${err.message}`);
    });
    sock.on("close", () => {
      if (this.socket === sock) this.socket = null;
      if (!this.current(run)) return;
      this.closed();
      this.scheduleReconnect(run);
    });
  }

  /** A fixed ceiling because an output has no subscribers and the shared cap would treat it as dormant. */
  protected override get reconnectCeilingMs(): number {
    return OUTPUT_RECONNECT_CEILING_MS;
  }

  /** A queued retry must not hold the process open either. */
  protected override get unrefReconnect(): boolean {
    return true;
  }
}

/** Connect and close, sending nothing: a probe byte would be a real command or a repaint. `timedOut` is the whole message for a silent host. */
export function probeTcp(host: string, port: number, timeoutMs: number, timedOut: string): Promise<{ ok: boolean; message: string }> {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port, timeout: timeoutMs });
    const done = (ok: boolean, message: string) => {
      sock.destroy();
      resolve({ ok, message });
    };
    sock.on("connect", () => done(true, `Reachable at ${host}:${port} (nothing sent)`));
    sock.on("timeout", () => done(false, timedOut));
    sock.on("error", (e) => done(false, e.message));
  });
}
