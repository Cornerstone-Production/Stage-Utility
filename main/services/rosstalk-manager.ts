
import { randomUUID } from "node:crypto";
import * as net from "node:net";

import type { RossTalkFamily, RossTalkTarget, RossTalkTargetConfig } from "../types/rosstalk.js";
import { broadcast } from "./broadcaster.js";
import { ConnectionLifecycle, OUTPUT_RECONNECT_CEILING_MS } from "./integration-base.js";
import { ROSSTALK_COMMANDS, formatCommand, sanitiseRaw } from "./rosstalk-commands.js";
import { rosstalkStore } from "./rosstalk-store.js";
import { errorMessage } from "./errors.js";
import { scrubCause } from "./scrub.js";
import { SavedList } from "./saved-list.js";
import { configOf, idleTarget, newTargetName, requireTarget, withLiveState } from "./target-list.js";

const DEFAULT_PORT = 7788;

/** One target's socket. */
export class RossTalkConnection extends ConnectionLifecycle {
  private socket: net.Socket | null = null;
  private host: string | null = null;
  private port: number = DEFAULT_PORT;

  constructor(
    targetId: string,
    private readonly onState: (state: "connected" | "error" | "disconnected", message: string | null) => void,
  ) {
    // No SSE channel — RossTalk is an output; nothing subscribes to it.
    super("rosstalk", `rosstalk:${targetId}`);
    this.setConnectionListener((s, m) => this.onState(s, m));
  }

  configure(host: string | null, port: number): void {
    this.host = host?.trim() || null;
    this.port = port > 0 ? Math.floor(port) : DEFAULT_PORT;
    this.resetReport();
    this.restart();
  }

  protected get configured(): boolean {
    return !!this.host;
  }

  protected override teardown(): void {
    this.socket?.destroy();
    this.socket = null;
  }

  get isOpen(): boolean {
    return !!this.socket && !this.socket.destroyed && this.socket.writable;
  }

  protected async connect(): Promise<void> {
    if (!this.running || !this.host) return;
    // close checks its captured run because a restart can begin before the old socket closes.
    const run = this.run;
    const sock = net.connect({ host: this.host, port: this.port });
    sock.unref(); // an idle output socket must not hold the process open
    this.socket = sock;
    sock.on("connect", () => {
      this.resetBackoff();
      this.report("connected", `Connected to ${this.host}:${this.port}`);
    });
    // RossTalk is send-only. Drain any incoming bytes.
    sock.on("data", () => {});
    sock.on("error", (err) => {
      this.noteOutage(`${this.host}:${this.port} unreachable (${err.message})`);
      this.report("error", `Can't reach ${this.host}:${this.port} — ${err.message}`);
    });
    sock.on("close", () => {
      if (this.socket === sock) this.socket = null;
      if (this.current(run)) this.scheduleReconnect();
    });
  }

  /** Use a fixed 30-second ceiling because an output has no subscribers and the shared cap treats it as dormant. */
  protected override get reconnectCeilingMs(): number {
    return OUTPUT_RECONNECT_CEILING_MS;
  }

  protected override get unrefReconnect(): boolean {
    return true;
  }

  write(line: string): void {
    if (!this.isOpen) throw new Error("RossTalk: target is not connected");
    this.socket!.write(line + "\r\n");
  }
}

class RossTalkManager {
  private targets: RossTalkTarget[] = [];
  private conns = new Map<string, RossTalkConnection>();
  private applied = new Map<string, string>();
  private simulate = true;
  private readonly saved = new SavedList<RossTalkTarget>({
    tag: "rosstalk",
    noun: "RossTalk target",
    read: () => this.targets,
    write: (list) => {
      this.targets = withLiveState(list, this.targets);
    },
    save: (next) => rosstalkStore.saveTargets(next.map(configOf)),
    switching: { off: (t) => ({ ...t, enabled: false }), back: (t, was) => ({ ...t, enabled: was.enabled }) },
  });

  async init(): Promise<void> {
    const saved = await rosstalkStore.loadTargets();
    this.targets = saved.map(idleTarget);
    this.simulate = await rosstalkStore.loadSimulate();
    this.reapply();
  }

  async importTargets(incoming: readonly RossTalkTargetConfig[]): Promise<{ added: RossTalkTarget[]; kept: RossTalkTarget[] }> {
    const result = await this.saved.addMissing(incoming.map(idleTarget));
    if (result.added.length > 0) this.reapply();
    return result;
  }

  listTargets(): RossTalkTarget[] {
    return this.targets.map((t) => ({ ...t }));
  }

  getSimulate(): boolean {
    return this.simulate;
  }

  /** The latest setSimulate call, so a save still out cannot undo a newer choice. */
  private simulateCall = 0;

  // Apply simulate ON immediately to prevent sends.
  // Wait for a successful save before applying OFF so a failed write cannot enable sends.
  async setSimulate(on: boolean): Promise<{ simulate: boolean }> {
    const call = ++this.simulateCall;
    if (on) this.simulate = true;
    try {
      await rosstalkStore.saveSimulate(on);
    } catch (err) {
      if (on) {
        this.broadcastTargets();
        console.warn(`[rosstalk] simulate was turned on but not saved, so it stays on until a restart unless saved: ${scrubCause(errorMessage(err))}`);
      }
      throw err;
    }
    // A newer call has the last word: an OFF that lands after a later ON must not undo it.
    if (!on && call === this.simulateCall) this.simulate = false;
    this.broadcastTargets();
    return { simulate: on };
  }

  async addTarget(params: { name?: string }): Promise<RossTalkTarget[]> {
    await this.saved.edit((list) => [
      ...list,
      {
        id: randomUUID(),
        name: newTargetName(params.name, "RossTalk target", list),
        enabled: false, // never dial out until the operator says so
        connection: "disconnected",
        message: null,
        config: { port: DEFAULT_PORT, family: "carbonite" },
      },
    ]);
    this.reapply();
    return this.listTargets();
  }

  /** Switching off takes effect immediately. */
  async updateTarget(params: {
    id: string;
    patch: Partial<Pick<RossTalkTargetConfig, "name" | "enabled" | "config">>;
  }): Promise<RossTalkTarget[]> {
    requireTarget(this.targets, params.id, "RossTalk");
    const p = params.patch;
    const change = (list: readonly RossTalkTarget[]): readonly RossTalkTarget[] => {
      // Gone by its turn only if a newer removal took it, which wins.
      const t = list.find((x) => x.id === params.id);
      if (!t) return list;
      const next: RossTalkTarget = { ...t };
      if (p.name !== undefined) next.name = p.name.trim() || t.name;
      if (p.enabled !== undefined) next.enabled = p.enabled;
      if (p.config) next.config = { ...t.config, ...p.config };
      return list.map((x) => (x.id === t.id ? next : x));
    };
    await this.saved.update(params.id, p.enabled === false, change, () => {
      this.reapply(params.id);
      this.broadcastTargets();
    });
    this.reapply(params.id);
    return this.listTargets();
  }

  async removeTarget(params: { id: string }): Promise<RossTalkTarget[]> {
    requireTarget(this.targets, params.id, "RossTalk");
    const saving = this.saved.withdraw(params.id, "remove");
    this.conns.get(params.id)?.stop();
    this.conns.delete(params.id);
    this.applied.delete(params.id);
    this.broadcastTargets();
    await saving;
    return this.listTargets();
  }

  /** Connect only. A probe packet would be a real command, so nothing is sent. */
  async testTarget(params: { id: string }): Promise<{ ok: boolean; message?: string }> {
    const t = requireTarget(this.targets, params.id, "RossTalk");
    const host = t.config.host?.trim();
    const port = Number(t.config.port) || DEFAULT_PORT;
    if (!host) return { ok: false, message: "No host set" };
    return new Promise((resolve) => {
      const sock = net.connect({ host, port, timeout: 4000 });
      const done = (ok: boolean, message: string) => {
        sock.destroy();
        resolve({ ok, message });
      };
      sock.on("connect", () => done(true, `Reachable at ${host}:${port} (nothing sent)`));
      sock.on("timeout", () => done(false, `Timed out reaching ${host}:${port}`));
      sock.on("error", (e) => done(false, e.message));
    });
  }

  prepare(
    targetId: string,
    req: { commandId?: string; params?: Record<string, string | number>; raw?: string },
  ): { name: string; line: string } {
    const t = requireTarget(this.targets, targetId, "RossTalk");

    let line: string;
    if (req.raw !== undefined) {
      line = sanitiseRaw(req.raw);
    } else if (req.commandId) {
      const cmd = ROSSTALK_COMMANDS[req.commandId];
      if (!cmd) throw new Error(`RossTalk: unknown command "${req.commandId}"`);
      const family: RossTalkFamily = t.config.family ?? "carbonite";
      if (cmd.family !== family) {
        throw new Error(
          `RossTalk: "${cmd.label}" is a ${cmd.family} command but target "${t.name}" is ${family}`,
        );
      }
      line = formatCommand(req.commandId, req.params ?? {});
    } else {
      throw new Error("RossTalk: send needs commandId or raw");
    }
    return { name: t.name, line };
  }

  async send(
    targetId: string,
    req: { commandId?: string; params?: Record<string, string | number>; raw?: string },
  ): Promise<{ ok: true; line: string; simulated: boolean }> {
    const { name, line } = this.prepare(targetId, req);

    if (this.simulate) {
      console.log(`[rosstalk] SIMULATE ${name}: ${line}`);
      broadcast("rosstalk:simulated", { targetId, targetName: name, line, at: new Date().toISOString() });
      return { ok: true, line, simulated: true };
    }

    const conn = this.conns.get(targetId);
    if (!conn) throw new Error(`RossTalk: target "${name}" is not enabled`);
    conn.write(line);
    return { ok: true, line, simulated: false };
  }

  /** Stop every connection. Used on shutdown and by tests so the event loop can
   *  drain — without it a persistent socket keeps the process alive. */
  stopAll(): void {
    for (const conn of this.conns.values()) conn.stop();
    this.conns.clear();
    this.applied.clear();
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  /**
   * Bring the sockets in line with the list, restarting only a target whose
   * connection settings changed: a restart drops a healthy switcher for a moment,
   * and a cue fired then fails. A target that is off reads disconnected. Ends with
   * a broadcast so add and rename reach the page too (the shape osc-manager uses).
   * `retryId` names the target just saved: if it is in error it is restarted too.
   */
  private reapply(retryId?: string): void {
    for (const t of this.targets) {
      const existing = this.conns.get(t.id);
      if (!t.enabled) {
        existing?.stop();
        this.conns.delete(t.id);
        this.applied.delete(t.id);
        t.connection = "disconnected";
        t.message = null;
        continue;
      }
      const host = t.config.host ?? null;
      const port = Number(t.config.port) || DEFAULT_PORT;
      const key = `${host?.trim() ?? ""}:${port}`;
      // A target in error that the operator just saved retries now, not at the
      // end of its backoff.
      const retry = t.id === retryId && t.connection === "error";
      if (existing && this.applied.get(t.id) === key && !retry) continue;
      const conn =
        existing ??
        new RossTalkConnection(t.id, (state, message) => {
          const target = this.targets.find((x) => x.id === t.id);
          if (!target) return;
          target.connection = state;
          target.message = message;
          this.broadcastTargets();
        });
      this.conns.set(t.id, conn);
      this.applied.set(t.id, key);
      conn.configure(host, port);
    }
    this.broadcastTargets();
  }

  private broadcastTargets(): void {
    broadcast("rosstalk:targets-changed", { targets: this.listTargets(), simulate: this.simulate });
  }
}

export const rosstalkManager = new RossTalkManager();
