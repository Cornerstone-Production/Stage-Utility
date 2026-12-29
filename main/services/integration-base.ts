// ConnectionLifecycle owns start, stop, retries and connection reports.
// StatusIntegration adds demand tracking and change-driven status snapshots.

import {
  addChannelDemandSource,
  broadcast,
  channelHasSubscribers,
  channelInDemand,
} from "./broadcaster.js";
import { errorMessage } from "./errors.js";
import { DEFAULT_SETTLE_MS, OutageLog } from "./repeat-log.js";
import { MAX_LINE_CHARS } from "./log-buffer.js";
import { scrub, scrubCause } from "./scrub.js";
import { serviceWindow } from "./service-window.js";
import { armTimeout, backoffMs, cleared } from "./timers.js";

/** Connection state as reported to the Integrations panel. */
export type ConnState = "connected" | "error" | "disconnected";

/** Default first retry delay; doubles per attempt, then clamped by serviceWindow.
 *  A subclass can raise it via `reconnectBaseMs` (ProPresenter waits 5s). */
const RECONNECT_BASE_MS = 3000;

/** The fixed reconnect ceiling of an OUTPUT (RossTalk, TSL); see reconnectCeilingMs. */
export const OUTPUT_RECONNECT_CEILING_MS = 30_000;

/** A host and port to dial, or null when either is missing. */
export function dialTarget(host: string | null | undefined, port: number | null | undefined): { host: string; port: number } | null {
  const h = host?.trim();
  return h && port && port > 0 ? { host: h, port: Math.floor(port) } : null;
}

/** The one key this integration's outage log keeps its run under. */
const OUTAGE_KEY = "connection";

/**
 * @typeParam S what this integration connects to (host, port, credentials), for
 *   the integrations whose whole configuration is one value. The others keep
 *   their own fields and override `configured`.
 */
export abstract class ConnectionLifecycle<S = never> {
  protected running = false;

  /** Where to connect, or null when the operator has not said. Set by retarget(). */
  protected target: S | null = null;

  /** Restart stops and starts in one tick. Capture run before an await and check current(run) afterward to discard an old answer. */
  private runId = 0;

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  /**
   * This integration's outage, so a failure is said once per OUTAGE — see
   * noteOutage. One run at a time, under one key; a kind per distinct line.
   */
  private readonly connectionOutages = new OutageLog();
  /** Fire-and-forget work that threw, keyed by what it was: see settle(). */
  private readonly backgroundFailures = new OutageLog();
  /** Re-asks whether a recovery has held, for an integration whose success is
   *  a single event (a socket that connects and stays up). See noteHealthy. */
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private onConn: ((state: ConnState, message: string | null) => void) | null = null;
  private reported: ConnState | null = null;
  /** The message that went WITH `reported`. Kept beside it because a state that
   *  has not changed can still be describing something different — see report().
   *  `null` is a real value here (prodcom reports "disconnected", null), so the
   *  pair is only "nothing reported yet" when `reported` is null too. */
  private reportedMessage: string | null = null;

  /**
   * @param log     short tag for console lines, e.g. "obs"
   * @param channel SSE channel; also asked whether anyone is watching, so an
   *                unwatched integration can back off further between retries
   */
  protected constructor(
    protected readonly log: string,
    protected readonly channel: string,
  ) {}

  /** Open one connection attempt. Call scheduleReconnect() on failure. */
  protected abstract connect(): Promise<void>;

  /** True when configured enough to attempt a connection at all. */
  protected get configured(): boolean {
    return this.target !== null;
  }

  /** The line start() logs, after `[tag]`, or null for none. */
  protected get startNote(): string | null {
    return null;
  }

  /** Extra teardown on stop() — poll timers, stream closers. */
  protected teardown(): void {}

  /** First retry delay for this integration; doubles per consecutive failure. */
  protected get reconnectBaseMs(): number {
    return RECONNECT_BASE_MS;
  }

  /**
   * A fixed ceiling on the back-off, or null for the shared window-aware cap.
   *
   * For an OUTPUT (RossTalk, TSL). Nothing subscribes to one, so the shared cap
   * reads it as dormant all week and stretches a retry toward 30 minutes: a
   * switcher powered on mid-week would sit unreachable that long. Both used to
   * get their ceiling by overriding scheduleReconnect with a private counter,
   * which left `reconnectAttempt` at 0 for good, so every retry looked like the
   * first failure. A number here keeps the deliberate ceiling and the one
   * counter.
   */
  protected get reconnectCeilingMs(): number | null {
    return null;
  }

  /**
   * Let the event loop exit with a retry still queued. RossTalk's sockets are
   * unref'd so an idle output never holds the process open, and its pending
   * reconnect has to be too, or a shutdown (or a test run) waits for it.
   */
  protected get unrefReconnect(): boolean {
    return false;
  }

  setConnectionListener(cb: (state: ConnState, message: string | null) => void): void {
    this.onConn = cb;
  }

  start(): void {
    if (this.running || !this.configured) return;
    const note = this.startNote;
    if (note) console.log(`[${this.log}] ${note}`);
    this.running = true;
    this.reconnectAttempt = 0;
    // A start is a fresh look: nothing learned about the old target or the old
    // credentials is true of the new ones, and a run carried across would
    // swallow the first line of the next outage.
    this.connectionOutages.forget();
    this.backgroundFailures.forget();
    this.connectionOutages.settleAfter(this.outageSettleMs);
    this.begin();
  }

  /**
   * Take the first attempt. Split out of start() for the one subclass whose
   * cadence is not this class's timer: SenSource drives its poll through a
   * Ticker (see ticker.ts), and a bare `void this.connect()` here would run a
   * poll the ticker knows nothing about and so never re-arms.
   */
  protected begin(): void {
    this.launch();
  }

  /** One connect(), whose throw outside its own try is a failed attempt like any other: reported and retried. */
  private launch(): void {
    const run = this.runId;
    this.connect().catch((err: unknown) => {
      const msg = errorMessage(err);
      this.failAttempt(run, `the connection attempt failed before it started (${scrubCause(msg)}) — backing off quietly`, `Can't connect — ${msg}`);
    });
  }

  /**
   * Run `task` with nothing awaiting it: a timer tick or an event handler that
   * has no caller to hand a failure to. A rejection is said once per distinct
   * reason on this integration's line, as `<what> failed: <reason>`, instead of
   * escaping as an unhandled rejection.
   */
  protected settle(task: Promise<unknown>, what: string): void {
    task.catch((err: unknown) => this.sayBackgroundFailure(what, err));
  }

  private sayBackgroundFailure(what: string, err: unknown): void {
    const reason = scrubCause(errorMessage(err));
    const said = this.backgroundFailures.fail(what, reason, Date.now());
    if (said.log) console.warn(`[${this.log}] ${what} failed: ${reason}${said.note}`);
  }

  stop(): void {
    this.runId++;
    this.running = false;
    this.clearReconnect();
    this.clearSettle();
    this.teardown();
  }

  protected restart(): void {
    this.stop();
    if (this.configured) this.start();
  }

  /** Point at `target` (null: nowhere) and start over. */
  protected retarget(target: S | null): void {
    this.target = target;
    this.reconfigure();
  }

  /** After a settings change: forget what was learned about the old target, let the next report through, and restart. */
  protected reconfigure(): void {
    this.forgetTarget();
    this.resetReport();
    this.restart();
  }

  /** Clear what is cached about the old target (a host's playlists, an account's token). Runs on every reconfigure. */
  protected forgetTarget(): void {}

  /** Publish the offline state, for an integration that has one. */
  protected goOffline(): void {}

  /** The current run, to capture before an await. See `runId`. */
  protected get run(): number {
    return this.runId;
  }

  /** Is the run that captured `run` still the one this integration is on? False
   *  once it has been stopped, restarted or reconfigured. Checked after every
   *  await, on the failure side as well as the success side. */
  protected current(run: number): boolean {
    return this.running && run === this.runId;
  }

  /** A changed message matters even when the state is unchanged, such as OBS reporting a rejected password after a drop. */
  protected report(state: ConnState, message: string | null): void {
    if (this.reported === state && this.reportedMessage === message) return;
    this.reported = state;
    this.reportedMessage = message;
    this.onConn?.(state, message);
  }

  /** Let the next report through even if the state is unchanged (after a
   *  reconfigure, where the operator expects fresh feedback). */
  protected resetReport(): void {
    this.reported = null;
    this.reportedMessage = null;
  }

  /** A good answer: forgive the back-off and report connected. Called on every one; report() drops a repeat. */
  protected reachable(message: string): void {
    this.resetBackoff();
    this.report("connected", message);
  }

  /**
   * A failed attempt of `run`: said once per outage, reported, offline, and
   * retried with back-off (or after `retryInMs`). Nothing when `run` has been
   * replaced, since the failure belongs to a target the operator moved away from.
   */
  protected failAttempt(run: number, line: string, message: string, retryInMs?: number): void {
    if (!this.current(run)) return;
    this.noteOutage(line);
    this.report("error", message);
    this.goOffline();
    if (retryInMs === undefined) this.scheduleReconnect(run);
    else this.scheduleIn(retryInMs, run);
  }

  /** The connection is answering: forgive the back-off, and let the outage log
   *  see the recovery. Call it on a success, as every integration already did. */
  protected resetBackoff(): void {
    this.reconnectAttempt = 0;
    this.noteHealthy();
  }

  /**
   * Say a failure, once per outage: the first failure of a run is news, the same
   * failure again is not, a run that goes on is reminded every 15 minutes with
   * its attempt count, and a recovery is said once it has held (repeat-log.ts).
   *
   * @param line what an operator reads, without the `[tag]` — the tag is this
   *   integration's. Appended with the reminder's tail when there is one.
   * @param kind what makes two failures DIFFERENT problems. Defaults to the line
   *   itself; pass something stable when the line carries text that varies per
   *   attempt, so the variation is not mistaken for news.
   */
  protected noteOutage(line: string, kind: string = line): void {
    this.clearSettle();
    const said = this.connectionOutages.fail(OUTAGE_KEY, kind, Date.now());
    if (said.log) console.warn(`[${this.log}] ${scrub(`${line}${said.note}`, MAX_LINE_CHARS)}`);
  }

  /**
   * A success, for the outage log. Ends the run once no failure has followed it
   * for the settle window, which is what keeps a flapping upstream one outage.
   *
   * The first success after a failure starts the timer, and the timer asks when
   * the window has passed; a failure in between cancels it (noteOutage), and so
   * do a retry and stop(). Some integrations call resetBackoff() on every good
   * poll (ProPresenter's fallback poll, SenSource, ProdCom's WebSocket frames),
   * so a pending timer is left running: re-armed on each, a poll faster than the
   * window kept pushing it back and the outage never ended.
   */
  private noteHealthy(): void {
    if (!this.connectionOutages.failing(OUTAGE_KEY)) return;
    if (this.settleTimer) return;
    // Never asked on the success itself: OutageLog measures from the last
    // FAILURE, so after a retry gap as long as the window the first success
    // would be "recovered" at once and the next failure a fresh outage.
    this.settleTimer = armTimeout(() => {
      this.settleTimer = null;
      if (this.running) this.sayRecovered();
    }, this.outageSettleMs);
    // A recovery line must not hold the process open.
    this.settleTimer.unref();
  }

  /**
   * How long a recovery must go without a failure before the outage is over.
   *
   * Longer than the slowest interval this integration polls at, or every flap
   * is a recovery and a fresh outage, two lines where the old gate wrote one.
   * The default is two minutes; an integration that can poll slower than a
   * minute (Resi and YouTube when idle, Scores between games) says so.
   */
  protected get outageSettleMs(): number {
    return DEFAULT_SETTLE_MS;
  }

  /** Ask the outage log whether the run is over, and say so if it is. */
  private sayRecovered(): void {
    const said = this.connectionOutages.ok(OUTAGE_KEY, Date.now());
    if (said.log) console.log(`[${this.log}] reachable again${said.note}`);
  }

  private clearSettle(): void {
    this.settleTimer = cleared(this.settleTimer);
  }


  /**
   * Register a consumer that needs this channel produced even with no browser
   * attached. Thin wrapper over the channel-keyed registry in broadcaster.ts —
   * see `addChannelDemandSource` there for why this distinction exists at all.
   */
  addDemandSource(wantsBroadcast: () => boolean): void {
    addChannelDemandSource(this.channel, wantsBroadcast);
  }

  /** Browser-only gates call channelHasSubscribers directly. */
  protected get inDemand(): boolean {
    return channelInDemand(this.channel);
  }

  /** Whether a client is watching, which keeps an outage's retries close together. For a subclass with more than one channel to widen. */
  protected get watched(): boolean {
    return channelHasSubscribers(this.channel);
  }

  /**
   * Queue the next attempt with exponential back-off, clamped by serviceWindow
   * (≤2 min inside a service window or while a client is watching; out to the
   * dormant ceiling otherwise). The raw delay is deliberately unbounded — the
   * clamp is what keeps it finite, and service-window.test.ts pins that.
   */
  protected scheduleReconnect(run: number = this.runId): void {
    if (!this.current(run)) return;
    // A retry means the connection did not hold, whether or not a failure was
    // said first (a socket the far end closes cleanly says none).
    this.clearSettle();
    this.scheduleIn(this.nextReconnectDelayMs(), run);
  }

  /**
   * The next back-off delay, and the attempt counter's own step.
   *
   * Split out of scheduleReconnect for a subclass that owns its own timer and so
   * needs the NUMBER rather than the arming — SenSource's poll ticker asks for
   * it on a failed tick. Calling it is what advances the back-off, exactly as
   * calling scheduleReconnect was, so it is called once per failure and not
   * peeked at.
   */
  protected nextReconnectDelayMs(): number {
    const ceiling = this.reconnectCeilingMs;
    const failures = this.reconnectAttempt + 1;
    const delay =
      ceiling === null
        ? serviceWindow.capDelayMs(backoffMs(failures, this.reconnectBaseMs), this.watched)
        : backoffMs(failures, this.reconnectBaseMs, ceiling);
    this.reconnectAttempt++;
    return delay;
  }

  /**
   * Queue the next connect() at an explicit delay. Polling integrations (REAPER)
   * drive their steady cadence through this so the poll and the back-off share
   * ONE timer — two timers would double the poll rate after a reconnect.
   *
   * `run` is the run asking, captured before its await: a replaced run cannot
   * arm the timer of the run that replaced it. Omitted, it is the current run.
   */
  protected scheduleIn(delayMs: number, run: number = this.runId): void {
    if (!this.current(run)) return;
    this.clearReconnect();
    this.reconnectTimer = armTimeout(() => this.launch(), delayMs);
    if (this.unrefReconnect) this.reconnectTimer.unref();
  }

  protected clearReconnect(): void {
    this.reconnectTimer = cleared(this.reconnectTimer);
  }
}

/** An integration that publishes a status snapshot on its channel. */
export abstract class StatusIntegration<T extends { connected: boolean; rev?: number }, S = never> extends ConnectionLifecycle<S> {
  protected last: T;

  protected constructor(log: string, channel: string, protected readonly offline: T) {
    super(log, channel);
    this.last = offline;
  }

  /** Keep rev off last because emitIfChanged compares snapshot keys. Clients apply frames unless rev is strictly older. */
  private rev = 0;

  /** Copy of a snapshot stamped with the current published version. */
  protected stamped(snapshot: T): T {
    return { ...snapshot, rev: this.rev };
  }

  /** Advance to the next version. Call immediately before broadcasting a frame,
   *  and only when the frame is a real change — see the note on `rev`. */
  protected bumpRev(): void {
    this.rev++;
  }

  /** Latest snapshot — lets a freshly-loaded display hydrate immediately
   *  instead of waiting for the next upstream event. Stamped, so the caller can
   *  tell this read apart from a push it may already have applied. */
  getLatest(): T {
    return this.stamped(this.last);
  }

  protected changed(prev: T, next: T): boolean {
    const keys = new Set([...Object.keys(prev), ...Object.keys(next)]) as Set<keyof T>;
    for (const k of keys) {
      if (prev[k] !== next[k]) return true;
    }
    return false;
  }

  /** Refresh last even when there is no change worth broadcasting. True when it was broadcast. */
  protected emitIfChanged(next: T): boolean {
    const changed = this.changed(this.last, next);
    if (changed) this.emit(next);
    else this.last = next;
    return changed;
  }

  /** Store and broadcast. Overridable for integrations that throttle (Smaart
   *  meters arrive many times a second). */
  protected emit(snapshot: T): void {
    this.last = snapshot;
    this.bumpRev();
    broadcast(this.channel, this.stamped(snapshot));
  }

  /** Drop to OFFLINE, but only if we were connected — avoids re-broadcasting
   *  the same offline snapshot on every failed retry. */
  protected override goOffline(): void {
    if (this.last.connected) this.emit(this.offline);
  }

  override stop(): void {
    super.stop();
    this.goOffline();
  }
}
