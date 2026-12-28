// osc-manager.ts — manages OSC target devices: a configurable list (like
// wireless-manager), one shared UDP send socket, and one shared UDP receive
// socket for feedback. Buttons on a custom layout POST to /api/osc/send which
// calls send(); incoming OSC is stored per (target,address) and broadcast on
// "osc:feedback" so buttons can reflect device state.
//
// OSC is connectionless UDP, so "connected" here means "configured & active"
// (ready to send) rather than a live link. Zero deps — Node's built-in dgram.

import { errorMessage } from "./errors.js";
import { clampOscFeedbackPort } from "./settings-rules.js";
import { randomUUID } from "node:crypto";
import * as dgram from "node:dgram";
import * as dns from "node:dns/promises";
import { isIP } from "node:net";

import type { OscArg, OscFeedbackDTO, OscTarget, OscTargetConfig } from "../types/osc.js";
import { broadcast } from "./broadcaster.js";
import { checkAddressLength, decodePacket, encodeMessage } from "./osc-codec.js";
import { logSwitchedOn, oscStore, readSwitchedOnTargets } from "./osc-store.js";
import { armInterval, trailing } from "./timers.js";
import { settingsStore, type SettingsData } from "./settings-store.js";
import { SavedList } from "./saved-list.js";
import { OSC_SUBSCRIBE_SEC, configOf, idleTarget, newTargetName, requireTarget } from "./target-list.js";
import { scrub, scrubCause, scrubError } from "./scrub.js";

const FEEDBACK_THROTTLE_MS = 200;

/** The one seam: tests resolve hostnames without asking a DNS server. */
export const oscDeps: { lookup: (hostname: string) => Promise<string[]> } = {
  lookup: async (hostname) => (await dns.lookup(hostname, { all: true })).map((a) => a.address),
};

/** How often hostname-configured targets are re-resolved. Consoles sit on DHCP,
 *  and a stale map is a target's feedback quietly falling back to the wildcard. */
const RESOLVE_INTERVAL_MS = 5 * 60_000;
const SUBSCRIBE_INTERVAL_MS = { min: OSC_SUBSCRIBE_SEC.min * 1000, max: OSC_SUBSCRIBE_SEC.max * 1000 };

/**
 * How many arguments of one message are stored.
 *
 * An X32 under `/xremote` already fills the feedback map with several hundred
 * addresses, so keeping every argument of every message would multiply that by
 * whatever the busiest reply carries. Eight covers the shapes gear actually
 * sends (a channel and a value; a colour, a name and a level) with room to spare.
 */
const MAX_ARGS = 8;

/**
 * How many keys the feedback map holds.
 *
 * Any host on the LAN can send this port any address, and every new one became a
 * key and a share of the 200 ms broadcast for the life of the process. A key is
 * stored under the sending target and again under `*`, and arguments 1 to 7
 * take a `#N` suffix, so an X32's several hundred addresses are well over a
 * thousand keys: 256 would cut off the gear this exists for. At the cap a key
 * already held keeps updating and a new one is dropped, said once.
 */
const MAX_FEEDBACK_KEYS = 4096;

/** Senders named once for a packet that would not decode. Bounded: any LAN host can pick its own address. */
const MAX_DECODE_FAIL_SENDERS = 256;

class OscManager {
  private targets: OscTarget[] = [];
  /** Every change to `targets` after init goes through here: see saved-list.ts. */
  private readonly saved = new SavedList<OscTarget>({
    tag: "osc",
    noun: "OSC target",
    file: "osc-targets.json",
    read: () => this.targets,
    // No live state to carry over: reapply(), run after every edit, sets every row's.
    write: (list) => {
      this.targets = list;
    },
    save: (next) => oscStore.save(next.map((t) => ({ ...configOf(t), offMeansOff: true }))),
    switching: { off: (t) => ({ ...t, enabled: false }), back: (t, was) => ({ ...t, enabled: was.enabled }) },
  });
  private sendSocket: dgram.Socket | null = null;
  private recvSocket: dgram.Socket | null = null;
  private feedbackPort = 9000;
  private readonly feedback = new Map<string, number | string | boolean>();
  /** Said once while the map is full: see MAX_FEEDBACK_KEYS. Cleared when a removal makes room. */
  private warnedFeedbackFull = false;
  /** Targets whose keepalive send is failing, with why. Survives reapply(), which
   *  re-fires the keepalive and would otherwise paint "connected" over it. */
  private readonly keepaliveDown = new Map<string, string>();
  private subTimers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly feedbackThrottle = trailing(FEEDBACK_THROTTLE_MS, () => {
    const settle = this.settleBroadcast; // before the broadcast: a re-entrant schedule makes a new one
    broadcast("osc:feedback", this.getFeedback());
    settle();
  });
  private settleBroadcast: () => void = () => {};
  /** The throttled `osc:feedback` broadcast in flight, if any. See
   *  whenBroadcastSettled(). Never rejects, same reasoning as `resolving` and
   *  `listening` below. */
  private broadcastSettled: Promise<void> = Promise.resolve();
  /** Resolved IP -> target id, for targets configured by hostname. Rebuilt on
   *  every reapply and refreshed on a timer. */
  private resolvedIps = new Map<string, string>();
  private resolveTimer: ReturnType<typeof setInterval> | null = null;
  /** The resolve pass in flight. See whenResolved(). */
  private resolving: Promise<void> = Promise.resolve();
  /** The feedback bind attempt in flight. See whenListening(). Never rejects —
   *  nothing internally awaits it, so a rejection nobody catches would be an
   *  unhandled rejection, same reasoning as `resolving` above. */
  private listening: Promise<void> = Promise.resolve();
  /** Null once bound; otherwise the reason the feedback socket is not
   *  listening, folded into every enabled target's connection state by
   *  reapply() so a later addTarget/updateTarget cannot silently paint back
   *  over it with a plain "connected". */
  private feedbackBindError: string | null = null;
  /** The port the current feedback socket actually bound, once bind()'s
   *  callback has run. Reset to null at the start of every bindFeedback() call
   *  so a stale value from a previous socket can never be read as current.
   *  Distinct from `feedbackPort`, which is the CONFIGURED port (0 means "let
   *  the OS choose" — see bindEphemeralFeedbackPort()); this is what actually
   *  ended up bound. */
  private boundPort: number | null = null;
  /** The last set of resolve failures reported, so a standing one is said once
   *  rather than every five minutes. */
  private lastResolveFailure = "";
  /** The same, for targets sharing one address. See warnAboutSharedAddresses. */
  private lastSharedAddress = "";
  /** Said once per process: a device sending more than MAX_ARGS is a standing
   *  condition, not an event, and one line per packet would bury the log. */
  private warnedLongMessage = false;
  /** Senders already named for an undecodable packet, so a device sending one
   *  every second is one line, not one per packet. */
  private readonly decodeFailedFrom = new Set<string>();

  // ── Init ──────────────────────────────────────────────────────────────

  async init(): Promise<void> {
    console.log("[osc] init");
    this.saved.loading();
    const settings = await settingsStore.load();
    this.feedbackPort = settings.oscFeedbackPort ?? 9000;
    const loaded = await oscStore.load();
    const { switchedOn, unreadable } = await readSwitchedOnTargets();
    if (unreadable) console.warn(`[osc] could not tell which targets osc-targets.json switches on: ${scrubCause(unreadable)}`);
    const cfgs = await this.bridgeBeta4(settings, loaded, switchedOn);
    this.targets = cfgs.map(idleTarget);
    this.saved.loaded();
    this.ensureSendSocket();
    this.reapply();
    this.bindFeedback();
    console.log(`[osc] init complete — ${this.targets.length} target(s), feedback port ${this.feedbackPort}`);
  }

  /**
   * 1.29.1-beta.4 switched every stored target on once and recorded that in
   * settings.json, without marking the targets. A target off there was off on
   * purpose, so it stays off and is saved with the mark; then the flag goes. A
   * step that fails is said and left for the next start, which runs it again, and
   * the targets are off in memory meanwhile: a boot step has nobody above it to
   * throw to.
   */
  private async bridgeBeta4(settings: SettingsData, cfgs: OscTargetConfig[], switchedOn: OscTargetConfig[]): Promise<OscTargetConfig[]> {
    if (settings.oscTargetsSwitchedOn !== true) {
      logSwitchedOn("osc-targets.json", switchedOn);
      return cfgs;
    }
    // An unreadable file served no targets: the flag waits for a start that reads them.
    if (oscStore.refusingSaves() || oscStore.loadedFromCorrupt) {
      console.warn("[osc] keeping 1.29.1-beta.4's switched-off targets off waits for a start that can read osc-targets.json");
      return cfgs;
    }
    const off = new Set(switchedOn.map((t) => t.id));
    const keepOff = (list: OscTargetConfig[]) => list.map((c) => (off.has(c.id) ? { ...c, enabled: false } : c));
    // Off in memory whatever the save does; the store says off once it is on disk.
    cfgs = keepOff(cfgs);
    if (off.size > 0) {
      try {
        await oscStore.update(keepOff);
      } catch (err) {
        console.warn(`[osc] the targets switched off on 1.29.1-beta.4 are kept off, but that was not saved, so it runs again at the next start: ${scrubCause(errorMessage(err))}`);
        return cfgs;
      }
      console.log(`[osc] kept ${scrub(off.size)} target(s) switched off on 1.29.1-beta.4 off: ${scrub(switchedOn.map((t) => t.name).join(", "))}`);
    }
    await settingsStore.patch({ oscTargetsSwitchedOn: undefined }).catch((err: unknown) => {
      console.warn(`[osc] could not remove oscTargetsSwitchedOn from settings.json; the next start finds nothing left to keep off: ${scrubCause(errorMessage(err))}`);
    });
    return cfgs;
  }

  // ── Public API ─────────────────────────────────────────────────────────

  /** Add the targets a view import carries that are not here: see SavedList.addMissing. */
  async importTargets(incoming: readonly OscTargetConfig[]): Promise<{ added: OscTarget[]; kept: OscTarget[] }> {
    const result = await this.saved.addMissing(incoming.map(idleTarget));
    if (result.added.length > 0) this.reapply();
    return result;
  }

  listTargets(): OscTarget[] {
    return this.targets.map((t) => ({ ...t }));
  }

  getFeedback(): OscFeedbackDTO {
    return { values: Object.fromEntries(this.feedback) };
  }

  /** The port feedback actually listens on: the socket's own bound port once
   *  bindFeedback() has settled, falling back to the configured value while a
   *  bind is still in flight (or has failed outright). Only bindEphemeral-
   *  FeedbackPort() ever configures 0 — production always has a concrete
   *  configured port from settings, so the two agree there in practice. */
  getFeedbackPort(): number {
    return this.boundPort ?? this.feedbackPort;
  }

  async setFeedbackPort(port: number): Promise<{ port: number }> {
    const next = clampOscFeedbackPort(port);
    await settingsStore.patch({ oscFeedbackPort: next });
    // After the save, so a failed one leaves the port the disk has (see wireless-manager setMeterRate).
    this.feedbackPort = next;
    this.bindFeedback();
    return { port: next };
  }

  /** Decide connection and message here, including feedbackBindError, so target edits cannot hide a bind failure. */
  reapply(): void {
    this.clearSubTimers();
    for (const t of this.targets) {
      const { host, port } = this.addrOf(t);
      if (!t.enabled) {
        t.connection = "disconnected";
        t.message = null;
      } else if (!host || !port) {
        t.connection = "error";
        t.message = "Host and port required";
      } else {
        // Sending is a different socket and does not depend on the feedback
        // bind below, so the keepalive runs regardless of whether it succeeded.
        this.startSubscribe(t, host, port);
        this.applyUpState(t);
      }
    }
    // An outage belongs to a target that is on, in the list, and still sending a keepalive.
    for (const id of [...this.keepaliveDown.keys()]) {
      if (!this.targets.some((t) => t.id === id && t.enabled && t.config.subscribeAddress)) this.keepaliveDown.delete(id);
    }
    this.startResolving();
    this.broadcastTargets();
  }

  /** The state of an enabled target with an address: a failing keepalive and a
   *  feedback port that would not bind each say so; otherwise it is ready. */
  private applyUpState(t: OscTarget): void {
    const down = this.keepaliveDown.get(t.id);
    if (down !== undefined) {
      t.connection = "error";
      t.message = down;
    } else if (this.feedbackBindError) {
      t.connection = "error";
      t.message = `feedback port ${this.feedbackPort} unavailable (${this.feedbackBindError}) — sending still works`;
    } else {
      t.connection = "connected";
      t.message = null;
    }
  }

  /** The keepalive send for `id` failed: the target is down until one succeeds. */
  private keepaliveFailed(id: string, err: unknown): void {
    const t = this.targets.find((c) => c.id === id);
    if (!t?.enabled) return;
    const reason = `the keepalive could not be sent: ${scrubCause(errorMessage(err))}`;
    if (this.keepaliveDown.get(id) === reason) return;
    // One line per outage, not per interval: the cause can change between sends.
    if (!this.keepaliveDown.has(id)) console.warn(`[osc] target "${scrub(t.name)}" is down: ${reason}; said once until it recovers`);
    this.keepaliveDown.set(id, reason);
    this.applyUpState(t);
    this.broadcastTargets();
  }

  /** A keepalive send for `id` went out: if it was down, it is up again. */
  private keepaliveSucceeded(id: string): void {
    if (!this.keepaliveDown.delete(id)) return;
    const t = this.targets.find((c) => c.id === id);
    if (!t?.enabled) return;
    console.log(`[osc] target "${scrub(t.name)}" is reachable again: its keepalive was sent`);
    this.applyUpState(t);
    this.broadcastTargets();
  }

  stop(): void {
    this.clearSubTimers();
    if (this.resolveTimer) {
      clearInterval(this.resolveTimer);
      this.resolveTimer = null;
    }
    this.feedbackThrottle.cancel();
    this.settleBroadcast();
    this.closeRecv();
    if (this.sendSocket) {
      try {
        this.sendSocket.close();
      } catch {
        // Shutdown: dgram throws only when already closed, and no caller is left to act on it.
      }
      this.sendSocket = null;
    }
  }

  async addTarget(params: { name?: string }): Promise<OscTarget[]> {
    await this.saved.edit((list) => [
      ...list,
      {
        id: randomUUID(),
        name: newTargetName(params.name, "OSC target", list),
        enabled: true,
        connection: "disconnected",
        message: null,
        config: { port: 8000 },
      },
    ]);
    this.reapply();
    return this.listTargets();
  }

  /**
   * Switching a target off is taking it out of service, so it applies at once and
   * stays off if its save fails (see saved-list.ts). Every other change, switching
   * one on included, waits for its save.
   */
  async updateTarget(params: {
    id: string;
    patch: Partial<Pick<OscTargetConfig, "name" | "enabled" | "config">>;
  }): Promise<OscTarget[]> {
    this.saved.assertRead();
    requireTarget(this.targets, params.id, "OSC");
    const p = params.patch;
    const change = (list: readonly OscTarget[]): readonly OscTarget[] => {
      // Gone by its turn only if a newer removal took it, which wins.
      const t = list.find((x) => x.id === params.id);
      if (!t) return list;
      const next: OscTarget = { ...t };
      if (p.name !== undefined) next.name = p.name.trim() || t.name;
      if (p.enabled !== undefined) next.enabled = p.enabled;
      if (p.config !== undefined) next.config = { ...t.config, ...p.config };
      return list.map((x) => (x.id === t.id ? next : x));
    };
    await this.saved.update(params.id, p.enabled === false, change, () => this.reapply());
    this.reapply();
    return this.listTargets();
  }

  /**
   * Out of service at once, like switching it off: nothing sends to it from the
   * moment it is removed, and it stays removed if its save fails (see saved-list.ts).
   */
  async removeTarget(params: { id: string }): Promise<OscTarget[]> {
    this.saved.assertRead();
    requireTarget(this.targets, params.id, "OSC");
    const saving = this.saved.withdraw(params.id, "remove");
    // Drop any feedback values held for the removed target.
    const prefix = `${params.id}::`;
    for (const k of [...this.feedback.keys()]) if (k.startsWith(prefix)) this.feedback.delete(k);
    if (this.feedback.size < MAX_FEEDBACK_KEYS) this.warnedFeedbackFull = false;
    this.reapply();
    await saving;
    return this.listTargets();
  }

  /** Best-effort reachability check. UDP is connectionless, so a successful send
   *  only proves the host/port are usable + the packet left the box. */
  async testTarget(params: { id: string }): Promise<{ ok: boolean; message?: string }> {
    const t = this.targets.find((c) => c.id === params.id);
    if (!t) return { ok: false, message: "Unknown target" };
    const { host, port } = this.addrOf(t);
    if (!host || !port) return { ok: false, message: "Host and port required" };
    try {
      await this.sendRaw(host, port, encodeMessage(t.config.subscribeAddress || "/", []));
      return { ok: true, message: `Sent to ${host}:${port} (UDP — no delivery confirmation)` };
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    }
  }

  /**
   * Everything about a send that can be refused before a packet leaves: the
   * target, its switch, its address, the OSC address. Throws the refusal. A
   * simulated rule run calls this too, so Simulate fails where the live run
   * would, rather than saying "would send" over a send that is refused.
   */
  checkSend(targetId: string, address: string): { host: string; port: number } {
    const t = this.targets.find((c) => c.id === targetId);
    if (!t) throw new Error(`osc:send — unknown target: ${targetId}`);
    if (!t.enabled) throw new Error(`osc:send — target "${t.name}" is switched off`);
    const { host, port } = this.addrOf(t);
    if (!host || !port) throw new Error(`osc:send — target "${t.name}" has no host/port`);
    if (!address.startsWith("/")) throw new Error("OSC address must start with '/'");
    checkAddressLength(address);
    return { host, port };
  }

  /** Send an OSC message to a target (called by the button → /api/osc/send). */
  async send(targetId: string, address: string, args: OscArg[] = []): Promise<{ ok: boolean }> {
    const { host, port } = this.checkSend(targetId, address);
    await this.sendRaw(host, port, encodeMessage(address, args));
    return { ok: true };
  }

  // ── Internals ───────────────────────────────────────────────────────────

  private addrOf(t: OscTarget): { host: string | null; port: number | null } {
    const host = typeof t.config.host === "string" && t.config.host.trim() ? t.config.host.trim() : null;
    // Port may arrive as a number or a numeric string (from the settings form).
    const portNum = Number(t.config.port);
    const port = Number.isFinite(portNum) && portNum > 0 ? Math.floor(portNum) : null;
    return { host, port };
  }

  private ensureSendSocket(): void {
    if (this.sendSocket) return;
    const s = dgram.createSocket("udp4");
    s.on("error", (e) => console.error("[osc] send socket error:", scrubError(e)));
    s.bind(); // ephemeral local port
    this.sendSocket = s;
  }

  private sendRaw(host: string, port: number, buf: Buffer): Promise<void> {
    this.ensureSendSocket();
    return new Promise((resolve, reject) => {
      this.sendSocket!.send(buf, port, host, (err) => (err ? reject(err) : resolve()));
    });
  }

  private startSubscribe(t: OscTarget, host: string, port: number): void {
    const addr = t.config.subscribeAddress;
    if (!addr) return;
    const intervalMs = Math.max(1, Math.floor(t.config.subscribeIntervalSec ?? 9)) * 1000;
    // Built inside the chain: an address the codec refuses (one stored before it
    // did) is this target's keepalive failing, said once on its row, not a throw
    // out of reapply() at boot or out of the timer.
    const fire = () =>
      void Promise.resolve()
        .then(() => this.sendRaw(host, port, encodeMessage(addr, [])))
        .then(
          () => this.keepaliveSucceeded(t.id),
          (err: unknown) => this.keepaliveFailed(t.id, err),
        );
    fire();
    const timer = armInterval(fire, intervalMs, { ...SUBSCRIBE_INTERVAL_MS, what: "[osc] subscribe" });
    timer.unref(); // a keepalive is never what keeps the process alive
    this.subTimers.set(t.id, timer);
  }

  private clearSubTimers(): void {
    for (const timer of this.subTimers.values()) clearInterval(timer);
    this.subTimers.clear();
  }

  /** Resolve hostname targets now, and keep them resolved. */
  private startResolving(): void {
    if (this.resolveTimer) clearInterval(this.resolveTimer);
    this.resolveTimer = setInterval(() => {
      this.resolving = this.safeResolve();
    }, RESOLVE_INTERVAL_MS);
    // A background DNS refresh is never what keeps the process alive.
    this.resolveTimer.unref();
    this.resolving = this.safeResolve();
  }

  /**
   * Exposed for tests — the resolve pass in flight, if any.
   *
   * Nothing in the server waits for it, and nothing should: it is a background
   * refresh and no request may block on DNS. But a test that delivers a packet
   * from a hostname target's address has to know the mapping has landed, and
   * sleeping a fixed number of milliseconds for an async chain is how a guard
   * becomes a coin toss on a loaded machine. This one did, once.
   */
  whenResolved(): Promise<void> {
    return this.resolving;
  }

  /**
   * The end of the chain, so a throw stops here.
   *
   * Not a swallow: reportResolve is the top of a background task started by a
   * timer, so there is no caller above it to hand a failure to and nothing
   * downstream that could act on one. What there IS, without this, is an
   * unhandled rejection from a timer nobody owns — which on this Node takes the
   * process down. resolveHosts already returns its DNS failures rather than
   * throwing them; this covers everything else.
   */
  private async safeResolve(): Promise<void> {
    try {
      await this.reportResolve();
    } catch (err) {
      console.error(`[osc] the hostname resolve pass failed outright: ${scrubCause(errorMessage(err))}`);
    }
  }

  private async reportResolve(): Promise<void> {
    const { resolved, failed } = await this.resolveHosts();
    const key = failed.join("; ");
    if (key !== this.lastResolveFailure) {
      this.lastResolveFailure = key;
      if (failed.length > 0) {
        console.warn(
          `[osc] could not resolve ${key} — feedback from ` +
            `${failed.length === 1 ? "it" : "them"} lands under the wildcard only`,
        );
      }
    }
    if (resolved > 0) console.log(`[osc] ${resolved} address(es) resolved for hostname targets`);
  }

  /** Partial resolution is intentional so one failed hostname does not discard other results. */
  private async resolveHosts(): Promise<{ resolved: number; failed: string[] }> {
    const next = new Map<string, string>();
    const failed: string[] = [];
    for (const t of this.targets) {
      const { host } = this.addrOf(t);
      if (!host || isIP(host)) continue;
      try {
        // First configured wins, as with the literal address lookup.
        for (const ip of await oscDeps.lookup(host)) if (!next.has(ip)) next.set(ip, t.id);
      } catch (err) {
        failed.push(`${t.name} (${host}): ${errorMessage(err)}`);
      }
    }
    this.warnAboutSharedAddresses();
    const changed =
      next.size !== this.resolvedIps.size || [...next].some(([ip, id]) => this.resolvedIps.get(ip) !== id);
    this.resolvedIps = next;
    return { resolved: changed ? next.size : 0, failed };
  }

  private resolveTargetId(sourceIp: string): string {
    const literal = this.targets.find((t) => this.addrOf(t).host === sourceIp);
    return literal?.id ?? this.resolvedIps.get(sourceIp) ?? "*";
  }

  /** Feedback packets carry no target port, so rules for the second target at the same address never fire. */
  private warnAboutSharedAddresses(): void {
    const byAddress = new Map<string, string[]>();
    for (const t of this.targets) {
      if (!t.enabled) continue;
      const { host } = this.addrOf(t);
      if (!host) continue;
      const ip = isIP(host) ? host : [...this.resolvedIps].find(([, id]) => id === t.id)?.[0];
      if (!ip) continue;
      byAddress.set(ip, [...(byAddress.get(ip) ?? []), t.name]);
    }
    const shared = [...byAddress]
      .filter(([, names]) => names.length > 1)
      .map(([ip, names]) => `${ip} (${names.join(", ")})`)
      .sort();
    const key = shared.join("; ");
    if (key === this.lastSharedAddress) return;
    this.lastSharedAddress = key;
    if (shared.length > 0) {
      console.warn(
        `[osc] more than one enabled target sends from ${key} — a packet carries no port, so ` +
          "only the first is attributed and a rule scoped to the others will never fire",
      );
    }
  }

  private bindFeedback(): void {
    this.closeRecv();
    this.boundPort = null;
    const s = dgram.createSocket("udp4");
    let settle = (): void => {};
    this.listening = new Promise((resolve) => {
      settle = resolve;
    });
    // dgram reports bind failures on the error event.
    s.on("error", (e) => {
      console.error(`[osc] feedback socket error (port ${this.feedbackPort}):`, scrubError(e));
      this.reportFeedbackBind(errorMessage(e));
      settle();
    });
    s.on("message", (msg, rinfo) => this.receive(msg, rinfo.address));
    try {
      s.bind(this.feedbackPort, () => {
        this.boundPort = (s.address() as { port: number }).port;
        console.log(`[osc] feedback listening on udp/${this.boundPort}`);
        this.reportFeedbackBind(null);
        settle();
      });
      this.recvSocket = s;
    } catch (err) {
      console.error("[osc] could not bind feedback port:", scrubError(err));
      this.reportFeedbackBind(errorMessage(err));
      settle();
    }
  }

  /**
   * Test seam only: bind the feedback socket on an OS-assigned port and hand
   * back the port actually bound, once listening.
   *
   * Production always binds a concrete configured port loaded from settings —
   * nothing here ever passes 0 outside a test. Two test files used to each
   * find a free port by binding 0, closing that probe socket, and then
   * configuring the manager with the number it read back. That close-then-
   * reopen has a gap: under CI's parallel `node --test` workers, another
   * worker's OWN probe can be handed the exact same just-freed port before
   * either side reclaims it, and one process's feedback socket steals the
   * other's port (or a stray datagram lands on the wrong process entirely —
   * the swallowed-BANG flake this replaced). Binding here with 0 closes the
   * gap: there is only one bind, and the port comes back from the real socket
   * that now owns it, never from a probe that already let it go.
   */
  async bindEphemeralFeedbackPort(): Promise<number> {
    this.feedbackPort = 0;
    this.bindFeedback();
    await this.whenListening();
    if (this.feedbackBindError) {
      throw new Error(`ephemeral feedback bind failed: ${this.feedbackBindError}`);
    }
    return this.boundPort!;
  }

  /**
   * Resolves once the feedback bind from the most recent bindFeedback() call
   * has settled — listening, or given up — never rejects.
   *
   * The same seam whenResolved() provides for DNS: the bind is asynchronous
   * with no callback the constructor can await, so a caller that needs to know
   * whether a datagram sent right now has anywhere to land has nothing else to
   * wait on. A test that sent one before this existed had to retry for up to 3
   * seconds instead, because there was nothing else to wait on.
   */
  whenListening(): Promise<void> {
    return this.listening;
  }

  /** Reapply only when the bind outcome changes. */
  private reportFeedbackBind(error: string | null): void {
    if (error === this.feedbackBindError) return;
    this.feedbackBindError = error;
    this.reapply();
  }

  private closeRecv(): void {
    if (this.recvSocket) {
      try {
        this.recvSocket.close();
      } catch {
        /* ignore */
      }
      this.recvSocket = null;
    }
  }

  /**
   * Ingest one received packet.
   *
   * The feedback socket is the only caller in the server; a test calls it
   * directly rather than binding a port and sending itself a datagram.
   *
   * Values are stored under the sending target AND under a `*` wildcard, so a
   * button or a rule can match regardless of which target replied.
   */
  receive(msg: Buffer, sourceIp: string): void {
    const tid = this.resolveTargetId(sourceIp);
    let changed = false;
    for (const m of decodePacket(msg, (err) => this.reportDecodeFailure(sourceIp, err))) {
      // A message with NO arguments is a bang: `true`, exactly as before.
      const args = m.args.length > 0 ? m.args.slice(0, MAX_ARGS) : [true];
      if (m.args.length > MAX_ARGS && !this.warnedLongMessage) {
        this.warnedLongMessage = true;
        console.warn(
          `[osc] ${m.address} carries ${m.args.length} arguments — only the first ${MAX_ARGS} ` +
            "are kept, so a rule cannot watch the rest (said once per run)",
        );
      }
      for (const prefix of [tid, "*"]) changed = this.store(`${prefix}::${m.address}`, args) || changed;
    }
    if (changed) this.scheduleBroadcast();
  }

  /** Say once per sender that a packet from it would not decode. */
  private reportDecodeFailure(sourceIp: string, err: unknown): void {
    if (this.decodeFailedFrom.has(sourceIp)) return;
    if (this.decodeFailedFrom.size >= MAX_DECODE_FAIL_SENDERS) {
      if (this.decodeFailedFrom.size === MAX_DECODE_FAIL_SENDERS) {
        this.decodeFailedFrom.add(""); // sentinel: the cap was announced
        console.warn(`[osc] more than ${MAX_DECODE_FAIL_SENDERS} senders have sent packets that would not decode; no more are named`);
      }
      return;
    }
    this.decodeFailedFrom.add(sourceIp);
    console.warn(`[osc] a packet from ${scrub(sourceIp)} would not decode and was dropped (${scrubCause(errorMessage(err))}); said once per sender`);
  }

  /**
   * Store one message's arguments, and drop whatever a longer earlier message
   * left above them.
   *
   * ARGUMENT 0 KEEPS THE BARE KEY. A layout button binds to
   * `targetId::address`, so every single-argument message in use today lands
   * exactly where it always did; only arguments 1 and up are new, and they take
   * a `#N` suffix. `#` cannot collide with a real address — OSC 1.0 excludes it
   * from address patterns, along with space, `*`, `,`, `/`, `?`, `[`, `]`, `{`
   * and `}`.
   *
   * A NULL argument (OSC `N`, or a blob, whose contents this codec does not
   * surface) is skipped rather than stored or erased, which is what the
   * single-argument path did before there was more than one argument. The
   * device has told us it has no value for that slot; the last real one it sent
   * is still the best answer.
   */
  private store(base: string, args: (number | string | boolean | null)[]): boolean {
    let changed = false;
    for (let i = 0; i < args.length; i++) {
      const v = args[i];
      if (v === null || v === undefined) continue;
      const key = i === 0 ? base : `${base}#${i}`;
      if (this.feedback.get(key) === v) continue;
      if (!this.feedback.has(key) && this.feedback.size >= MAX_FEEDBACK_KEYS) {
        if (!this.warnedFeedbackFull) {
          this.warnedFeedbackFull = true;
          console.warn(`[osc] the feedback map holds ${MAX_FEEDBACK_KEYS} values; values at addresses not seen before are dropped until a target is removed (said once)`);
        }
        continue;
      }
      this.feedback.set(key, v);
      changed = true;
    }
    // Stale trailing arguments. `/x 1 2 3` followed by `/x 1` would otherwise
    // leave `#1` and `#2` reading as current, and a rule watching `#1` would
    // cross a threshold on a value nothing has sent for an hour. Swept to
    // MAX_ARGS rather than "up to the first gap", so a null in the middle of an
    // earlier message cannot strand a key above it.
    for (let i = Math.max(args.length, 1); i < MAX_ARGS; i++) {
      const key = `${base}#${i}`;
      if (!this.feedback.delete(key)) continue;
      changed = true;
    }
    return changed;
  }

  private scheduleBroadcast(): void {
    if (!this.feedbackThrottle.schedule()) return;
    this.broadcastSettled = new Promise((resolve) => {
      this.settleBroadcast = resolve;
    });
  }

  /**
   * Resolves once the throttled `osc:feedback` broadcast this receive() burst
   * scheduled has actually gone out (or immediately, if nothing is pending).
   *
   * A test that drives receive() directly — automation-osc-trigger.test.ts —
   * still trips this SAME throttle underneath, on its own
   * FEEDBACK_THROTTLE_MS timer, independent of whatever the test does next.
   * Left undrained, that stray real broadcast reaches automationEngine's
   * live subscription (started once, in init()) up to 200ms later — often
   * during the NEXT test, after its beforeEach has already reset rules but
   * before it has cleared `prev` — and gets evaluated as if it were that
   * test's own first snapshot. That is what let a bang-on-a-fresh-channel
   * case see a baseline it never sent. See the test file's beforeEach.
   */
  whenBroadcastSettled(): Promise<void> {
    return this.broadcastSettled;
  }

  private broadcastTargets(): void {
    broadcast("osc:targets-changed", this.listTargets());
  }

}

export const oscManager = new OscManager();
