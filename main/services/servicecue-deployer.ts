// servicecue-deployer.ts — the server that publishes to the public ServiceCue page keeps the page
// itself up to date.
//
// servicecue-cloudflare.ts is HOW the copy every build carries (build/servicecue/) is put on
// Cloudflare; this is WHEN. The publisher tells this the page's build each time it reads the page's
// status (once a run, then every few minutes), and this decides:
//
//   no token                   nothing: updating is on while an API token is stored for the page
//   no copy of the page        nothing to deploy
//   the page is this build     nothing; what Cloudflare holds about it is read once
//   a service is under way,    wait, and look again each half minute. Under way is the app
//   the service window is      updater's own check (service-activity.ts: Planning Center in an
//   open, or neither is known  item, or a recorder still open; the countdown before a service is
//                              not), and the window is the one around a service the Mac helpers
//                              wait out (serviceWindow.activeUntil()). After a restart, and while
//                              Planning Center cannot be reached, the times are unknown. Update the
//                              page now goes ahead of the window and of unknown, and of a service
//                              under way only with `override`, as the app's own Update now does
//   the page was deployed      leave it: from a NEWER version, or from the same version by another
//   by someone else's build    build (two servers at one version would otherwise undo each other).
//                              Only "Update the page now", confirmed, replaces it
//   otherwise                  deploy
//
// The version compared is the RUNNING one (package.json), never deploy.json's, which a release that
// changes nothing the page is built from leaves stale. It is recorded with each upload and read
// back from Cloudflare. A page with no such record (deployed by hand) is deployed over.
//
// A failure leaves the page as it was and is retried on the publisher's doubling backoff, a minute to
// once an hour; a 401 or 403 is not retried until the credentials change. An upload of the Worker
// that got no answer, or a 5xx, may have swapped it all the same: Cloudflare is asked what it holds,
// and if it holds this build, the deploy went through. A deploy that succeeds but
// leaves the page serving the old build means the Worker is not the page: auto deploys stop until the
// credentials or the bundle change. One deploy at a time: a request during one joins it.
//
// Log lines are `[servicecue-deploy]`, each decision once, and each deploy that went ahead of a service
// under way by override. Never a token.

import { clockWithDayOf } from "./app-timezone.js";
import { errorMessage } from "./errors.js";
import { replyText } from "./reply-error.js";
import { MASK } from "./mask.js";
import { plural } from "./plural.js";
import { parseTag, compareTags } from "./release-tags.js";
import { scrub } from "./scrub.js";
import {
  BundleUnavailable,
  CloudflareError,
  cloudflareOrigin,
  createCloudflare,
  failureOf,
  readBundle,
  readManifest,
  type CloudflareClient,
  type CloudflareOrigin,
} from "./servicecue-cloudflare.js";
import type { DeployCredentials } from "./servicecue-deploy-store.js";
import type { ServiceActivity } from "./service-activity.js";
import type { DeployError, DeployState, DeployStatus } from "../types/servicecue-publish-status.js";
import { armTimeout, backoffMs, cleared } from "./timers.js";

/** What the publisher asks of this. */
export interface DeployHook {
  /** The page answered its status: this is the build it serves (null from a Worker too old to say). */
  consider(pageBuild: string | null): void;
  /** Publishing stopped or moved: stop looking, and stop waiting. A deploy already under way finishes. */
  stop(): void;
  /** Called after every deploy that went through, on the server's own account or asked for: publishing held by the old Worker starts again. */
  onDeployed(listener: () => void): void;
}

export interface DeployTimings {
  /** The wait after the first failure, doubling to `backoffMaxMs`. */
  backoffMinMs: number;
  /** The wait after many: at most one attempt an hour. */
  backoffMaxMs: number;
  /** How often a deploy waiting for a service to end looks again. */
  liveRecheckMs: number;
  /** How long after its own deploy a page still showing the old build is not yet a problem. */
  justDeployedMs: number;
  /** At most one "Update the page now" that deploys in this long. */
  nowEveryMs: number;
}

export const DEFAULT_DEPLOY_TIMINGS: DeployTimings = {
  backoffMinMs: 60_000,
  backoffMaxMs: 60 * 60_000,
  liveRecheckMs: 30_000,
  justDeployedMs: 2 * 60_000,
  nowEveryMs: 60_000,
};

export interface DeployerDeps {
  /** Where build/servicecue/ is. */
  bundleDir: string;
  /** The version this server runs, as package.json says it. */
  version(): string;
  /** The version whose files are on disk now. An update moves them, the page's copy with them, before the restart that runs them. */
  installedVersion(): string;
  /** Is a service under way, and what would a deploy interrupt? The app updater's check: service-activity.ts serviceActivity(). */
  serviceActivity(): ServiceActivity;
  /** When the service window open now closes, or null outside one: serviceWindow.activeUntil(). */
  windowCloses(): number | null;
  /** Does not knowing the service state hold a deploy now? service-activity.ts unknownHolds: true just after a restart, for at most UNKNOWN_HOLD_MS. */
  unknownHolds(): boolean;
  /** The credentials saved for the page's current address, or null. */
  credentials(): Promise<DeployCredentials | null>;
  /** Cloudflare's API. A test points it at a fake on this machine. */
  apiOrigin?: CloudflareOrigin;
  timings?: Partial<DeployTimings>;
}

/** What an attempt made on the server's own account came to, and nothing a request can be answered with. */
type AutoOnly = { kind: "unchecked" } | { kind: "held" } | { kind: "backoff" } | { kind: "waiting-auto" };

/** What "Update the page now" is answered with. */
export type DeployNowOutcome =
  | {
      kind: "deployed";
      uploaded: number;
      held: number;
      /** It went ahead on the explicit request with the service state unknown. */
      serviceStateUnknown?: true;
      /** It went ahead of a service under way, by override: what it interrupted. */
      overrode?: string[];
    }
  | { kind: "current" }
  | { kind: "off" }
  | { kind: "no-bundle"; message: string }
  /** A service is under way, and the request did not say `override`: what a deploy would interrupt. */
  | { kind: "waiting"; reasons: string[] }
  | { kind: "newer"; pageVersion: string; runningVersion: string }
  | { kind: "other-build"; pageBuild: string | null; version: string }
  | { kind: "limited"; retryAfterSec: number }
  | {
      kind: "failed";
      message: string;
      code: number | null;
      status: number | null;
      step: string;
      /** The upload got no answer and what Cloudflare holds could not be read either: the page may have taken it. */
      unsure?: true;
    };

type DeployOutcome = DeployNowOutcome | AutoOnly;

const isNowOutcome = (o: DeployOutcome): o is DeployNowOutcome => o.kind !== "unchecked" && o.kind !== "held" && o.kind !== "backoff" && o.kind !== "waiting-auto";

/** What the last decision was made for, so the same question is not put to Cloudflare at every status read. Reset when the credentials change. */
interface Memo {
  kind: "current" | "newer" | "other-build" | "deployed" | "broken";
  /** Reads of the page past the grace that still showed another build than the one deployed. */
  strikes?: number;
  /** The credentials, the page's build, ours and the running version: the question. */
  key: string;
  /** The build of ours it is about. */
  build: string;
  at: number;
  /** What a repeated question is answered with, for the two refusals. */
  answer?: DeployNowOutcome;
}

/** Is `running` older than `deployed`, by semver precedence? A version that cannot be read is older: nothing is deployed over a page on a guess. */
export function isOlderVersion(running: string, deployed: string): boolean {
  const a = parseTag(`v${running}`);
  const b = parseTag(`v${deployed}`);
  if (!a || !b) return true;
  return compareTags(a, b) < 0;
}

/** The most of one decision's line that reaches the log: scrub's usual 200 would cut Cloudflare's words short. */
const SAID_MAX = 600;

export class ServiceCueDeployer implements DeployHook {
  private readonly timings: DeployTimings;
  private readonly apiOrigin: CloudflareOrigin;

  private creds: DeployCredentials | null = null;
  /** Bumped when the credentials change: an attempt that began before it has its failure ignored. */
  private generation = 0;
  /** What the publisher last read from the page. Undefined: nothing, so nothing is decided. */
  private read: { build: string | null; /** Set by this process after its own deploy, not read from the page. */ assumed?: true } | undefined;
  private inflight: Promise<DeployOutcome> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  // How it is going. `state` and these are what the card draws.
  private state: DeployState = "off";
  /** Why `state` is "waiting": read only while it is. */
  private waitingFor: "live" | "unknown" | "window" = "live";
  /** When the service window closes, while waiting for it. */
  private waitingUntil: number | null = null;
  private bundle: { build: string; version: string } | null = null;
  private noBundle: string | null = null;
  private page: DeployStatus["page"] = null;
  private files: DeployStatus["files"] = null;
  private error: DeployError | null = null;

  private failures = 0;
  private memo: Memo | null = null;
  private lastNowDeployAt = 0;
  /** The last decision logged, so a status read that changes nothing says nothing. */
  private said = "";
  private readonly deployedListeners: (() => void)[] = [];

  constructor(private readonly deps: DeployerDeps) {
    this.timings = { ...DEFAULT_DEPLOY_TIMINGS, ...deps.timings };
    this.apiOrigin = deps.apiOrigin ?? cloudflareOrigin();
  }

  // ── What the publisher and the routes ask ──────────────────────────────────

  consider(pageBuild: string | null): void {
    this.read = { build: pageBuild };
    void this.begin("auto", false);
  }

  onDeployed(listener: () => void): void {
    this.deployedListeners.push(listener);
  }

  stop(): void {
    this.clearTimer();
    this.read = undefined;
    if (this.state !== "updating") this.state = this.restState();
  }

  /** What the card says when nothing is under way: what the last decision left, and only then that the page has not been read. */
  private restState(): DeployState {
    if (this.error?.refused || this.memo?.kind === "broken") return "failed";
    switch (this.memo?.kind) {
      case "newer":
        return "newer";
      case "other-build":
        return "other-build";
      case "current":
      case "deployed":
        return "current";
    }
    if (this.error) return "failed";
    return this.creds ? "unchecked" : "off";
  }

  /**
   * The explicit "Update the page now": deploys over an older page or another build's, but over a
   * newer page, or the same version's other build, only with `confirmDowngrade`, and while a service
   * is under way only with `override`. A page that is already this build is not uploaded again, and
   * at most one request in `nowEveryMs` deploys. Joins a deploy already under way.
   */
  async deployNow(opts: { confirmDowngrade?: boolean; override?: boolean } = {}): Promise<DeployNowOutcome> {
    // An attempt of the server's own that is under way answers first; this makes its own when that settles, at most a few times.
    for (let turn = 0; turn < 3; turn++) {
      if (this.inflight) {
        const joined = await this.inflight;
        if (joined.kind === "deployed" || joined.kind === "current") return joined;
      }
      const outcome = await this.begin("now", opts.confirmDowngrade === true, opts.override === true);
      if (isNowOutcome(outcome)) return outcome;
    }
    return { kind: "failed", message: "another attempt was under way each time: try again", code: null, status: null, step: "deploy" };
  }

  /** The token or the account changed, or went: every hold is off, and the page is looked at again. */
  async credentialsChanged(): Promise<void> {
    this.generation += 1;
    this.clearTimer();
    this.failures = 0;
    this.error = null;
    this.memo = null;
    this.said = "";
    await this.refresh();
    this.log("info", this.creds ? "a Cloudflare API token is set for this page: it is kept up to date from this server" : "the Cloudflare API token was cleared: the page is no longer updated from this server");
    this.said = this.creds ? "" : "no-token";
    // After an attempt that began under the old credentials, which would otherwise be joined and say nothing new.
    if (this.read !== undefined) void this.settled().then(() => this.begin("auto", false));
  }

  /** Resolves once no attempt is under way. Public for tests, which wait on it. */
  async settled(): Promise<void> {
    while (this.inflight) await this.inflight;
  }

  /** What is saved, read again: the card asks before it draws. */
  async refresh(): Promise<void> {
    try {
      this.creds = await this.deps.credentials();
      if (this.error?.step === "read the credentials") this.error = null;
    } catch (err) {
      // Said on the card as a failed read, and the stored credentials are not touched.
      this.creds = null;
      this.error = { message: scrub(`the Cloudflare credentials could not be read: ${errorMessage(err)}`, 300), code: null, status: null, step: "read the credentials", at: Date.now(), refused: false, retryAt: null };
      this.log("warn", `the Cloudflare credentials could not be read: ${errorMessage(err)}`);
    }
    if (!this.creds && this.state !== "updating") this.state = "off";
    else if (this.creds && this.state === "off") this.state = "unchecked";
  }

  status(): DeployStatus {
    return {
      state: this.state,
      accountId: this.creds?.accountId ?? "",
      token: this.creds ? MASK : "",
      bundle: this.bundle,
      noBundle: this.noBundle,
      runningVersion: this.deps.version(),
      page: this.page,
      files: this.files,
      waitingFor: this.state === "waiting" ? this.waitingFor : null,
      waitingUntil: this.state === "waiting" && this.waitingFor === "window" ? this.waitingUntil : null,
      liveReasons: this.liveReasons(),
      error: this.error,
      now: Date.now(),
    };
  }

  /**
   * Why a deploy should not go now, read now, or null when it may. The one ladder both the
   * first look and the look just before the upload take, so they cannot name different reasons.
   * A service under way waits, unless the request overrides it, as the app's own Update now can.
   * Unknown (just after a restart, or while Planning Center cannot be reached) and the window
   * around a service wait on their own account, and go ahead when somebody asks.
   */
  private holdNow(mode: "auto" | "now", override: boolean): { why: "live" | "unknown" | "window"; windowCloses: number | null; reasons: string[] } | null {
    const activity = this.deps.serviceActivity();
    const windowCloses = this.deps.windowCloses();
    const live = activity.active && !(mode === "now" && override);
    const unknown = this.deps.unknownHolds();
    if (live) return { why: "live", windowCloses, reasons: activity.reasons };
    if (mode === "auto" && unknown) return { why: "unknown", windowCloses, reasons: activity.reasons };
    if (mode === "auto" && windowCloses !== null) return { why: "window", windowCloses, reasons: activity.reasons };
    return null;
  }

  /** What a deploy now would interrupt, read now: null when no service is under way. */
  private liveReasons(): string[] | null {
    const activity = this.deps.serviceActivity();
    return activity.active ? activity.reasons : null;
  }

  // ── One attempt at a time ──────────────────────────────────────────────────

  private begin(mode: "auto" | "now", confirm: boolean, override = false): Promise<DeployOutcome> {
    if (this.inflight) return this.inflight;
    const attempt: Promise<DeployOutcome> = this.attempt(mode, confirm, override).finally(() => {
      if (this.inflight === attempt) this.inflight = null;
    });
    this.inflight = attempt;
    return attempt;
  }

  private clearTimer(): void {
    this.timer = cleared(this.timer);
  }

  private arm(ms: number): void {
    this.clearTimer();
    this.timer = armTimeout(() => void this.begin("auto", false), ms);
    this.timer.unref?.();
  }

  /** The one place a line reaches the log: whatever it was built from (a build id, Cloudflare's words) is scrubbed here, whole. */
  private log(level: "info" | "warn", line: string): void {
    if (level === "warn") console.warn(`[servicecue-deploy] ${scrub(line, SAID_MAX)}`);
    else console.log(`[servicecue-deploy] ${scrub(line, SAID_MAX)}`);
  }

  /** Each decision once, until it changes. */
  private say(key: string, line: string): void {
    if (this.said === key) return;
    this.said = key;
    this.log("info", line);
  }

  /** Never rejects: a failure is the outcome, and is recorded on the card and the log. */
  private async attempt(mode: "auto" | "now", confirm: boolean, override: boolean): Promise<DeployOutcome> {
    const generation = this.generation;
    // A request's own attempt leaves a pending wait for the service to end, or a retry, as it is.
    if (mode === "auto") this.clearTimer();
    await this.refresh();
    const creds = this.creds;
    if (!creds) {
      this.say("no-token", "no Cloudflare API token is set for this page, so it is not updated from this server");
      return { kind: "off" };
    }

    const running = this.deps.version();
    const installed = this.deps.installedVersion();
    if (installed !== running) {
      // The copy on disk is another release's: this server may not speak to that page, and would record it as its own version.
      const message = `${installed} is installed and this server still runs ${running}, so the page waits for the restart`;
      this.say(`restart:${installed}`, `not updated: ${message}`);
      if (mode === "now") return { kind: "no-bundle", message };
      if (this.state !== "updating") this.state = this.restState();
      return { kind: "held" };
    }

    let manifest;
    try {
      manifest = readManifest(this.deps.bundleDir);
    } catch (err) {
      return this.noCopy(err);
    }
    this.bundle = { build: manifest.build, version: manifest.version };
    this.noBundle = null;
    const memo = this.memo?.build === manifest.build ? this.memo : null;

    // On its own account, nothing is decided before the page has been read, or while a refusal or the backoff says wait.
    if (mode === "auto") {
      const held = (outcome: AutoOnly): AutoOnly => {
        if (this.state !== "updating") this.state = this.restState();
        return outcome;
      };
      if (this.read === undefined) return held({ kind: "unchecked" });
      if (this.error?.refused) return held({ kind: "held" });
      if (this.error?.retryAt && Date.now() < this.error.retryAt) {
        // A timer may fire a moment before the wait is up: it is set again for what is left, not forgotten.
        if (this.timer === null) this.arm(this.error.retryAt - Date.now());
        return held({ kind: "backoff" });
      }
    }

    // What the page serves: the publisher's last read, or, with none, what is known to be there.
    const pageBuild = this.servedBuild(memo);
    // The page's own word that it is this build lifts anything held against the Worker, before any hold is asked.
    if (pageBuild === manifest.build) return this.current(creds, manifest.name, manifest.build, generation);

    // A page read with no build is no evidence either way: a Worker whose asset read threw says so.
    const evidence = pageBuild !== null && pageBuild !== undefined;
    if (mode === "auto" && memo?.kind === "broken") {
      this.state = "failed";
      return { kind: "held" };
    }
    // Deployed by this process a moment ago: the page may still say the old build.
    if (mode === "auto" && memo?.kind === "deployed" && (!evidence || Date.now() - memo.at < this.timings.justDeployedMs)) {
      this.state = this.restState();
      return { kind: "current" };
    }

    const change = `build ${pageBuild ?? "unknown"} to ${manifest.build}`;
    const held = this.holdNow(mode, override);
    if (held) return this.wait(mode, held.why, held.windowCloses, change, held.reasons);
    // Past the hold, unknown only matters to an Update the page now that goes ahead of it.
    const unknown = this.deps.unknownHolds();

    try {
      const client = createCloudflare({ origin: this.apiOrigin, accountId: creds.accountId, token: creds.token, script: manifest.name });
      // Past the grace the page still shows another build: the second such read asks Cloudflare what the Worker holds.
      if (mode === "auto" && memo?.kind === "deployed") {
        memo.strikes = (memo.strikes ?? 0) + 1;
        if (memo.strikes < 2) {
          this.state = this.restState();
          return { kind: "current" };
        }
        const holds = await client.deployedPage();
        if (this.replaced(generation, "reading what is deployed")) return { kind: "unchecked" };
        if (holds.build === manifest.build) return this.notThePage(manifest.name, manifest.build, pageBuild ?? null, creds.accountId, running);
        // Another server's build is there now: that is the newer and other-build cases below, not a Worker that is not the page.
        this.memo = null;
      }
      const key = `${creds.accountId}|${pageBuild ?? ""}|${manifest.build}|${running}`;
      if (mode === "auto" && (memo?.kind === "newer" || memo?.kind === "other-build") && memo.key === key && memo.answer) {
        this.state = memo.answer.kind === "newer" ? "newer" : "other-build";
        return memo.answer;
      }
      await client.verifyToken();
      const deployed = await client.deployedPage();
      // Nothing is deployed, or recorded, under credentials the operator has since replaced or cleared.
      if (this.replaced(generation, "reading what is deployed")) return { kind: "unchecked" };
      this.page = { build: pageBuild ?? deployed.build, version: deployed.version, at: deployed.at };
      const older = deployed.version !== null && isOlderVersion(running, deployed.version);
      // The same version from another build: two servers at one version would flip the page between them.
      const otherBuild = deployed.version !== null && !older && !isOlderVersion(deployed.version, running) && deployed.build !== null && deployed.build !== manifest.build;
      const confirmed = mode === "now" && confirm;
      if ((older || otherBuild) && !confirmed) {
        const answer: DeployNowOutcome = older
          ? { kind: "newer", pageVersion: deployed.version as string, runningVersion: running }
          : { kind: "other-build", pageBuild: deployed.build, version: deployed.version as string };
        this.state = answer.kind === "newer" ? "newer" : "other-build";
        this.memo = { kind: answer.kind as "newer" | "other-build", key, build: manifest.build, at: Date.now(), answer };
        this.error = null;
        this.say(
          `${answer.kind}:${key}`,
          older
            ? `the page was deployed from ${deployed.version}, newer than this server's ${running}, so it is left as it is`
            : `the page is build ${deployed.build} of ${running}, this server's own version but another build than its ${manifest.build}, so it is left as it is`,
        );
        return answer;
      }
      if (mode === "now") {
        const wait = this.lastNowDeployAt + this.timings.nowEveryMs - Date.now();
        if (wait > 0) return { kind: "limited", retryAfterSec: Math.ceil(wait / 1000) };
      }
      // The checks above can take a minute: a service that went live meanwhile is still waited out.
      const held = this.holdNow(mode, override);
      if (held) return this.wait(mode, held.why, held.windowCloses, change, held.reasons);
      // Gone ahead of a service under way, by override: said every time, never folded into the decision lines.
      const overrode = mode === "now" && override ? this.liveReasons() : null;
      if (overrode) this.log("warn", `Update the page now goes ahead while a service is under way (${overrode.join(", ")}): overridden, as asked`);
      this.state = "updating";
      this.files = null;
      this.say(
        `deploy:${manifest.build}:${running}`,
        `deploying build ${manifest.build} as ${running}: the page ${pageBuild === null || pageBuild === undefined ? "reports no build" : `serves build ${pageBuild}`}${mode === "now" ? ", and the update was asked for" : ""}${confirmed && (older || otherBuild) ? ", over a page left alone until now, as confirmed" : ""}${mode === "now" && unknown ? ", with the service state unknown, as asked (no service is known to be under way)" : ""}`,
      );
      let files: { uploaded: number; held: number };
      try {
        files = await client.deploy(readBundle(this.deps.bundleDir, manifest), running, (plan) => {
          this.files = plan;
          this.log("info", `${plural(plan.uploaded, "file")} to upload, ${plan.held} already on Cloudflare`);
        });
      } catch (err) {
        const took = await this.tookItAnyway(client, err, manifest.build, running);
        if (took === "unknown") return this.failedWith(err, generation, false, true);
        if (!took) throw err;
        files = this.files ?? { uploaded: 0, held: 0 };
      }
      if (mode === "now") this.lastNowDeployAt = Date.now();
      return this.deployed(generation, manifest.build, running, key, files, mode === "now" && unknown, overrode);
    } catch (err) {
      return this.failedWith(err, generation);
    }
  }

  /**
   * A deploy whose upload of the Worker failed with no answer, or a 5xx, may have swapped it before its
   * answer was lost. Cloudflare is asked: true when it holds this build at this version, false when it
   * does not or the failure could not have changed the page, "unknown" when it cannot be asked either.
   */
  private async tookItAnyway(client: CloudflareClient, err: unknown, build: string, version: string): Promise<boolean | "unknown"> {
    if (!(err instanceof CloudflareError) || !err.mayHaveLanded) return false;
    let holds;
    try {
      holds = await client.deployedPage();
    } catch (readErr) {
      this.log("warn", `the update failed ${err.describe()}, and what Cloudflare holds could not be read to see whether it went through: ${errorMessage(readErr)}`);
      return "unknown";
    }
    if (holds.build !== build || holds.version !== version) return false;
    this.log("info", `the update failed ${err.describe()}, but Cloudflare holds build ${build} as ${version}: it went through`);
    return true;
  }

  /** Not now: a service is under way, its window is open, or neither is known. Looked at again each half minute on its own account. */
  private wait(mode: "auto" | "now", why: "live" | "unknown" | "window", windowCloses: number | null, change: string, reasons: string[]): DeployOutcome {
    this.state = "waiting";
    this.waitingFor = why;
    this.waitingUntil = why === "window" ? windowCloses : null;
    this.say(
      `waiting:${change}:${why}`,
      why === "live"
        ? `a service is under way (${reasons.join(", ")}), so the page is not updated now (${change}); it will be when the service ends`
        : why === "window"
          ? `the service window is open until ${clockWithDayOf(windowCloses ?? Date.now())}, so the page is not updated now (${change}); it will be when the window closes`
          : `the service times are not known (the server has just started, or Planning Center cannot be reached), so the page is not updated now; it will be once they are (${change})`,
    );
    if (mode === "auto") this.arm(this.timings.liveRecheckMs);
    return why === "live" ? { kind: "waiting", reasons } : { kind: "waiting-auto" };
  }

  /** The build the page serves, as far as is known: undefined when nothing says. */
  private servedBuild(memo: Memo | null): string | null | undefined {
    if (this.read) return this.read.build;
    return memo?.kind === "deployed" || memo?.kind === "current" ? memo.build : undefined;
  }

  private noCopy(err: unknown): DeployNowOutcome {
    const message = errorMessage(err);
    this.state = "no-bundle";
    this.bundle = null;
    this.noBundle = scrub(replyText(message), 300);
    this.say(`no-bundle:${message}`, `nothing to deploy: ${message}`);
    return { kind: "no-bundle", message: this.noBundle };
  }

  /** The page serves this server's build. What Cloudflare holds about it is read once, for the card's "deployed at". */
  private async current(creds: DeployCredentials, name: string, build: string, generation: number): Promise<DeployOutcome> {
    const key = `${creds.accountId}|${build}`;
    if (this.memo?.kind === "deployed" && this.memo.build === build) {
      // This process put it there, and what it was told is what it assumed: only the page's own word that it is this build ends the watch for a Worker that is not the page.
      if (this.read && !this.read.assumed) this.memo = { kind: "current", key, build, at: Date.now() };
    } else if (!(this.memo?.kind === "current" && this.memo.key === key)) {
      try {
        const deployed = await createCloudflare({ origin: this.apiOrigin, accountId: creds.accountId, token: creds.token, script: name }).deployedPage();
        if (this.replaced(generation, "reading what is deployed")) return { kind: "unchecked" };
        this.page = { build, version: deployed.version, at: deployed.at };
        this.memo = { kind: "current", key, build, at: Date.now() };
        this.error = null;
        this.failures = 0;
      } catch (err) {
        // The page is current whatever this read says; the failure is on the card, and a refused token is held.
        const outcome = this.failedWith(err, generation, true);
        this.page = { build, version: null, at: null };
        if (this.generation === generation) this.state = this.error?.refused ? "failed" : "current";
        return outcome;
      }
    }
    this.state = "current";
    this.say(`current:${build}`, `the page is current: build ${build}${this.page?.version ? `, deployed from ${this.page.version}` : ""}`);
    return { kind: "current" };
  }

  /** Recorded against the credentials it was made with: one that lands after they changed is said, and left out of the card, the memo and the listeners. */
  private deployed(generation: number, build: string, version: string, key: string, files: { uploaded: number; held: number }, serviceStateUnknown: boolean, overrode: string[] | null): DeployNowOutcome {
    const outcome: DeployNowOutcome = { kind: "deployed", ...files, ...(serviceStateUnknown ? { serviceStateUnknown: true as const } : {}), ...(overrode ? { overrode } : {}) };
    if (this.replaced(generation, `deployed build ${build} as ${version}`)) return outcome;
    this.state = "current";
    this.page = { build, version, at: Date.now() };
    this.files = files;
    this.error = null;
    this.failures = 0;
    this.memo = { kind: "deployed", key, build, at: Date.now() };
    // Until the publisher reads the page again, it is what was deployed.
    if (this.read !== undefined) this.read = { build, assumed: true };
    this.log("info", `deployed build ${build} as ${version}: ${plural(files.uploaded, "file")} uploaded, ${files.held} already on Cloudflare`);
    this.said = `current:${build}`;
    for (const listener of this.deployedListeners) listener();
    return outcome;
  }

  /** A deploy went through and the page still serves another build: the Worker is not the page. Nothing more is deployed on its own. */
  private notThePage(name: string, build: string, serves: string | null, accountId: string, running: string): DeployNowOutcome {
    const message = `deployed build ${build} to Worker '${name}', but the page still serves ${serves ?? "no build"}: is that Worker the page?`;
    this.memo = { kind: "broken", key: `${accountId}|${serves ?? ""}|${build}|${running}`, build, at: Date.now() };
    this.state = "failed";
    this.error = { message, code: null, status: null, step: "check the page", at: Date.now(), refused: false, retryAt: null };
    this.say(`broken:${build}`, `${message} Nothing more is deployed on its own until the credentials or the bundle change.`);
    return { kind: "failed", message, code: null, status: null, step: "check the page" };
  }

  /** Have the credentials changed since an attempt began at `generation`? Then what it came to is said, and nothing of it is recorded against the new ones. */
  private replaced(generation: number, what: string): boolean {
    if (generation === this.generation) return false;
    this.log("warn", `${what}; that was with credentials since replaced, so it is ignored`);
    if (this.state === "updating") this.state = this.creds ? "unchecked" : "off";
    return true;
  }

  /** The failure goes to the card, the log and the caller. Retried on the backoff, unless the token was refused; ignored when the credentials changed under the attempt. */
  private failedWith(err: unknown, generation: number, read = false, unsure = false): DeployNowOutcome {
    if (err instanceof BundleUnavailable) return this.noCopy(err);
    const failure = err instanceof CloudflareError ? err : new CloudflareError(errorMessage(err), null, null, "deploy");
    const where = read ? "reading what is deployed failed" : "the update failed";
    const outcome = { kind: "failed", ...failureOf(failure), ...(unsure ? { unsure: true as const } : {}) } as const;
    if (this.replaced(generation, `${where} ${failure.describe()}`)) return outcome;
    this.failures += 1;
    const refused = failure.refused;
    const wait = backoffMs(this.failures, this.timings.backoffMinMs, this.timings.backoffMaxMs);
    this.error = { message: outcome.message, code: failure.code, status: failure.status, step: failure.step, at: Date.now(), refused, retryAt: refused ? null : Date.now() + wait, ...(unsure ? { unsure: true as const } : {}) };
    if (!read || refused) this.state = "failed";
    this.files = null;
    this.said = "";
    this.log(
      "warn",
      `${where} ${failure.describe()}. ${unsure ? "Whether the page took it is not known." : "The page is unchanged."} ${refused ? "Not trying again until the token changes." : `Trying again in ${Math.round(wait / 1000)} s (attempt ${this.failures}).`}`,
    );
    if (!refused && this.read !== undefined) this.arm(wait);
    return outcome;
  }
}
