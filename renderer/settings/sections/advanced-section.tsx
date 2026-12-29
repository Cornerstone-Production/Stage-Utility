import { errorMessage } from "@main/services/errors";
import { autoApplyWaitSentence, availableCount, retryHeld } from "@main/services/update/availability";
import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2Icon, RefreshCwIcon, DownloadIcon, CheckCircle2Icon, AlertTriangleIcon, XIcon, RotateCwIcon, LockIcon, FileTextIcon } from "lucide-react";
import { fetchDownload, invoke, lockedReasons, onNotification } from "../../lib/api";
import { downloadBlob } from "../../lib/download";
import { logFailure, reportFailure } from "../../lib/report-failure";
import { useServerNow } from "../../lib/server-clock";
import { useFailedReads } from "../../lib/use-failed-reads";
import {
  FieldSet,
  FieldGroup,
  Field,
  FieldContent,
  FieldLabel,
  FieldDescription,
  InfoHint,
  Switch,
  Input,
  NumberInput,
  Button,
  ButtonGroup,
  ErrorNote,
  Select,
  SelectTrigger,
  SelectContent,
  SelectItem,
  SelectValue,
  toast,
  confirm,
  confirmWith,
} from "../../components/ui";
import { DownloadIcon as DlIcon, UploadIcon, SaveIcon, RotateCcwIcon, Trash2Icon } from "lucide-react";
import { configServerId, restoreQuestion } from "../../lib/restore-server-id";
import { logReadFailure } from "../../lib/client-log";
import { DataArchivePanel } from "./data-archive-panel";
import { SERVER_ID_FLASH, ServerIdStatus } from "./server-id-field";
import { HostNamesCard } from "./host-names-card";
import { listLoadState, useLogLoadFailure } from "../../components/integration-row-list";
import { useSavedState } from "../../lib/use-resync-on";
import { HistoryMilestonesPanel } from "./history-milestones-panel";
import { WhatsNewButton } from "./whats-new";
import { GuardedButton } from "./guarded-button";
import { PublicLinkPanel } from "./servicecue-public-link";
import { VideoRelayFfmpegPanel } from "./video-relay-ffmpeg";
import { VideoRelayPortsPanel, VIDEO_PORTS_FLASH_ID } from "./video-relay-ports";
import { useCustomize } from "../../app/customize-mode";
import { clockOptions, displayTimeZone, formatClock, formatDate, formatDateTime, NUMERIC_DATE, viewerZone } from "../../lib/clock-format";
import { appZoneOf } from "../../lib/app-zone";
import { weekdayOf } from "@main/services/app-timezone";
import type { BackupSchedule } from "../../../main/services/backup-scheduler";
import type { ClearedCredential } from "@main/services/restore-credentials";
import type { SectionProps } from "../types";
import { clearedCredentialsMessage, restartConsequence, restartOutcome } from "../../lib/restart-warning";
import { useUpdateStatus } from "../../app/queries";
import { plural } from "@main/services/plural";
import { useRevealTarget } from "../../app/flash";
import {
  ADVANCED_CARDS,
  ADVANCED_SETTINGS,
  ADVANCED_TABS,
  DEFAULT_ADVANCED_TAB,
  SEARCH_TAB_ID,
  cardsByBestHit,
  parseAdvancedTab,
  settingText,
  tabName,
  type AdvancedCardKey,
  type AdvancedPageTab,
  type AdvancedSettingId,
  type AdvancedTabId,
} from "./advanced-settings";
import { searchSettings, wordsOf } from "./advanced-search";
import { ADVANCED_PANEL_ID, AdvancedSearchBox, AdvancedTabBar, tabButtonId } from "./advanced-tabs";
import { searchShortcutLabel } from "../../components/page-tabs";
import { usePageTabs } from "../../lib/use-page-tabs";
import { useAdvancedSignals } from "../../app/advanced-signals";
import { LOCK_CHANNELS } from "./service-lock-channels";

/** Words that find the Server log from Search. */
const SERVER_LOG_WORDS = ["server", "log", "logs", "diagnostics", "debug", "errors"];

/**
 * Does a query offer the Server log? Every word must begin one of the log's words,
 * and a word needs two letters: one letter begins half the alphabet and would offer
 * the log for a lone "s" or "e".
 */
export function offersServerLog(query: string): boolean {
  const words = wordsOf(query);
  return words.length > 0 && words.every((w) => w.length >= 2 && SERVER_LOG_WORDS.some((k) => k.startsWith(w)));
}

/**
 * The conditions under which a conditional row is drawn, each written once: the
 * rows read them to decide what to draw, and `undrawnSettings` reads them to decide
 * what Search may match.
 */

/** An install with no usable updater draws only the status line. Gated on a check having confirmed it. */
/**
 * What the operator is asked before an action overrides a service under way:
 * `consequence` opens the sentence the reasons finish, `verb` ends the button.
 */
function confirmServiceOverride(consequence: string, reasons: string[], verb: string): Promise<boolean> {
  return confirm({
    title: "Service in progress",
    message: `${consequence} ${reasons.join(", ")}. It's safest to wait until the service is over.`,
    confirmLabel: `Override & ${verb}`,
    destructive: true,
  });
}

/**
 * Send an action the server refuses (409 `locked`) while a service is under way. A
 * refusal is asked about once, with confirmServiceOverride, and sent again with
 * `override` only if confirmed. Undefined when the operator kept the service; any
 * other failure is thrown.
 */
async function sendUnderLock<T>(send: (override: boolean) => Promise<T>, consequence: string, verb: string): Promise<T | undefined> {
  try {
    return await send(false);
  } catch (e) {
    const reasons = lockedReasons(e);
    if (!reasons) throw e;
    return (await confirmServiceOverride(consequence, reasons, verb)) ? send(true) : undefined;
  }
}

/** Where an update restarts the server itself, there is no restart to hold for the operator. */
const RESTARTS_ON_INSTALL = "An update restarts the server when it installs.";
const SWITCH_INTERRUPTS = "Switching tracks reinstalls, rebuilds, and restarts the server, interrupting:";
const RESTORE_INTERRUPTS = "Restoring restarts the server and would interrupt:";

function hasNoUpdater(s: SectionProps["updateStatus"]): boolean {
  return !!s && s.canUpdate === false && !!s.lastCheckedAt;
}
/** The track switch: only where the install follows more than one track. */
function drawsTrackRow(s: SectionProps["updateStatus"]): boolean {
  return !!s && !hasNoUpdater(s) && (s.tracks?.length ?? 0) > 1;
}
/** The update window: only when updates are applied by themselves. */
function drawsWindowRow(s: SectionProps["updateStatus"], autoUpdate: StageState["autoUpdate"]): boolean {
  return !hasNoUpdater(s) && autoUpdate.mode !== "manual";
}
/** The reconnect timings: only while Wake around service times is on. */
function drawsReconnectTimings(rc: { enabled: boolean }): boolean {
  return rc.enabled;
}

/** Which rows a card draws. Every row by default; the Search tab narrows it to the matches. */
export type ShowRow = (id: AdvancedSettingId) => boolean;
const SHOW_ALL: ShowRow = () => true;

/** What a call that restarts the server answers: why it could not arrange its own relaunch, if it could not. */
/** `leftOut`: a restore's sentence naming the views it left out whole; `credentialsCleared`:
 *  the stored credentials it cleared that can be entered again, each with why (restartResponse). */
type RestartAnswer = { relaunchFailure?: string; leftOut?: string[]; kept?: string[]; credentialsCleared?: ClearedCredential[] };

const DAY_LABELS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const ANY_DAY = "any";

// Fallback when the backend predates the in-app updater (#48) and omits `autoUpdate`
// — e.g. a server that hasn't been restarted after a frontend deploy, or the brief
// window during an in-app self-update. Mirrors the backend default so a newer bundle
// never crashes against an older API. Keep in sync with settings-store DEFAULT_SETTINGS.
const DEFAULT_AUTO_UPDATE: StageState["autoUpdate"] = { mode: "manual", dayOfWeek: null, hour: 3 };

/**
 * A segmented control built from `ButtonGroup` + small `Button`s — one filled
 * "selected" button and the rest quiet, exactly the shape Data archive's
 * Keep mine / Merge / Replace mine row already used. Reused for every
 * Select-with-a-handful-of-options this section replaced: update track,
 * update mode, clock format.
 *
 * `value` may be null (nothing known yet, e.g. an unreadable install's
 * branch) — every option then renders unselected rather than guessing one.
 */
function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled,
}: {
  /** Accessible name for the group; the visible FieldLabel beside it is not associated. */
  label: string;
  options: { value: T; label: ReactNode; hint?: string }[];
  value: T | null;
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <ButtonGroup role="group" aria-label={label}>
      {options.map((o) => (
        <Button
          key={o.value}
          variant={value === o.value ? "accent" : "filled"}
          aria-pressed={value === o.value}
          size="small"
          disabled={disabled}
          title={o.hint}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </Button>
      ))}
    </ButtonGroup>
  );
}

/** "3:00 AM Sunday is inside a service window; the update waits until it closes at 1:15 PM Sunday.": a schedule that
 *  falls in a window still applies, late, and the operator should not have to find that in the log. Weekdays always: the
 *  sentence is about a schedule, not about today. */
function windowedSchedule(w: { at: number; until: number }, timeZone: string | undefined): string {
  const zone = timeZone ?? displayTimeZone();
  const when = (ms: number) => `${formatClock(ms, { timeZone: zone })} ${weekdayOf(ms, zone)}`;
  return `${when(w.at)} is inside a service window; the update waits until it closes at ${when(w.until)}.`;
}

/** An hour of the day, in the app's clock format. A fixed date: only the hour is read. */
function formatHour(h: number): string {
  // Built from LOCAL parts, so read back in the zone that built it: an hour of the
  // day carries no zone of its own, and the app's zone would move it.
  return formatClock(new Date(2000, 0, 1, h), { timeZone: viewerZone() });
}

// Maps each update sub-phase to a label + a (monotonic, approximate) percentage.
// npm/git don't report true progress, so these are honest milestones rather than
// a precise byte count — they always move forward and never imply more than is known.
const STEP_META: Record<NonNullable<UpdateStatus["step"]>, { label: string; pct: number }> = {
  pull: { label: "Downloading update…", pct: 20 },
  install: { label: "Installing dependencies…", pct: 50 },
  build: { label: "Building the app…", pct: 78 },
  restarting: { label: "Restarting server…", pct: 94 },
};

// The release's own pages, taken instead of built: between the two steps around it.
const PAGES_META = { label: "Downloading the built app…", pct: 35 };

// A thin determinate progress bar for the active update.
function UpdateProgress({ step, pages }: Pick<UpdateStatus, "step" | "pages">) {
  const meta = pages ? PAGES_META : step ? STEP_META[step] : { label: "Starting…", pct: 8 };
  return (
    <div className="mt-2 flex flex-col gap-1.5">
      <div className="flex items-center justify-between text-caption2 text-gray-11">
        <span className="flex items-center gap-1.5">
          <Loader2Icon className="size-3.5 animate-spin text-accent" />
          {meta.label}
        </span>
        <span className="tabular-nums text-gray-10">{meta.pct}%</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-gray-a4">
        <div
          className="h-full rounded-full bg-accent transition-[width] duration-(--motion-settled) ease-out"
          style={{ width: `${meta.pct}%` }}
        />
      </div>
      <p className="text-caption2 text-gray-9">
        Keep this page open — it will reload automatically when the update finishes.
      </p>
    </div>
  );
}

// Exported for update-lock-affordance.test.tsx, which renders it directly — the
// whole AdvancedSection needs a full StageState it has no opinion about.
/** Why GitHub's releases cannot be read, in the operator's words: the cause the
 *  server read, never its error text. */
function unreadWhy(u: NonNullable<UpdateStatus["checkIncomplete"]>): string {
  switch (u.cause) {
    case "no-answer":
      return "GitHub did not answer.";
    case "error":
      return u.status ? `GitHub answered with an error (${u.status}).` : "GitHub answered with an error.";
    case "rate-limit":
      return "GitHub is limiting requests from this network; it will be tried again.";
    case "unreadable":
      return "GitHub's answer could not be read.";
    case "fetch":
      return "the release tags could not be fetched.";
    case "tags":
      return "the release tags could not be read.";
    case "check":
      return "the update check failed.";
  }
}

export function UpdatesPanel({
  updateStatus,
  autoUpdate,
  autoUpdateWindow = null,
  timeZone,
  handlers,
  justUpdated,
  show = SHOW_ALL,
  children,
}: {
  updateStatus: SectionProps["updateStatus"];
  autoUpdate: StageState["autoUpdate"];
  /** The next scheduled time that falls in a service window, and when that closes: said under the schedule. */
  autoUpdateWindow?: StageState["autoUpdateWindow"];
  /** The app's zone, which those times are written in. */
  timeZone?: string;
  handlers: SectionProps["handlers"];
  /** Set while the post-update banner is up: the result lines beneath would contradict it. */
  justUpdated?: { version: string } | null;
  /** Which of the panel's rows to draw; all of them unless the Search tab narrows it. */
  show?: ShowRow;
  /** Further rows of the same card, drawn after the panel's own. */
  children?: ReactNode;
}) {
  const s = updateStatus;
  const holdsRestart = s?.canDeferRestart !== false;
  const updating = s?.phase === "updating";
  const behind = s?.behind ?? 0;
  // What the banner counts. `behind` includes the release workflow's own version
  // bump, which trails every merge — announcing that as an update trains people to
  // ignore the banner. Falls back to `behind` for a server too old to send the
  // narrower count.
  const behindNews = s?.behindUserFacing ?? behind;
  // One definition, shared with the toast and the nav dot.
  const available = availableCount(s);
  // The release on offer failed to install: Update now reads Try again, and stays
  // offered after a restart onto the half-installed tree, which counts nothing behind.
  const tryAgain = retryHeld(s);
  // Running the failed release's code over the previous release's pages (a restart before its build finished).
  const half = s?.failedUpdate?.halfInstalled ? s.failedUpdate : null;
  const offered = available > 0 || tryAgain;
  const running = s ? (s.currentTag ?? `v${s.version}`) : null;
  // GitHub's releases list cannot be read: nothing new can be offered, so "Up to date" would be a guess.
  const unread = s?.checkIncomplete ?? null;
  // Merged but not yet released — CI still running, or red. Only worth saying when
  // there is nothing to install, otherwise it competes with the update itself.
  const unreleased = s?.tagBased ? (s.unreleasedCommits ?? 0) : 0;
  // A release that exists but cannot be installed here yet — archives still
  // uploading, or the Homebrew tap not regenerated. Same idea as `unreleased`,
  // one step further along the pipeline.
  const awaiting = s?.awaitingPackage ?? null;
  const [trackSel, setTrackSel] = useState<string | null>(null);
  // Update lock — a live service / active recording blocks self-updates (which
  // restart the process) unless overridden. Re-checked whenever a service goes
  // live/idle or a recorder opens/closes so the indicator stays fresh.
  const [lock, setLock] = useState<{ active: boolean; reasons: string[] } | null>(null);
  // A lock that could not be READ is not an unlocked server. It starts null,
  // which reads as "not locked", so a failed read used to draw a plain Restart
  // in the middle of a service.
  const { failed: lockReads, fail: failLock, clear: clearLock } = useFailedReads<"lock">("updater");
  useEffect(() => {
    let cancelled = false;
    // Refreshes overlap — a service going live and a recorder opening arrive
    // together — and answer in any order. Only the newest counts, so an older
    // read cannot put back a lock state, or a failure, that a newer one replaced.
    let latest = 0;
    const refresh = () => {
      const mine = ++latest;
      invoke<{ active: boolean; reasons: string[] }>("update:lock")
        .then((l) => {
          if (cancelled || mine !== latest) return;
          setLock(l);
          clearLock("lock");
        })
        .catch((err: unknown) => {
          if (!cancelled && mine === latest) failLock("lock", "the update lock", err);
        });
    };
    refresh();
    // All four channels are hydrated (sse-channels.ts), so every one replays
    // its last frame the moment this effect subscribes — on top of the mount
    // `refresh()` above, that was 5 reads every time the page opened. A
    // replay is at best as new as this mount, which `refresh()` already
    // covers, so it seeds the comparison below but never causes a re-read.
    // pco:live especially keeps broadcasting (an item change, or a 15s
    // keepalive) with the lock's own fact unchanged, so a read is worth
    // repeating only when that fact — a PCO item live, or a recorder's
    // record newly opened/closed — actually flips. See serviceActivity() in
    // main/services/service-activity.ts for what the lock reads.
    const lastFact = new Map<string, boolean>();
    const offs = LOCK_CHANNELS.map(([ch, fact]) =>
      onNotification(ch, (payload, replayed) => {
        const next = fact(payload);
        const prev = lastFact.get(ch);
        lastFact.set(ch, next);
        if (!replayed && next !== prev) refresh();
      }),
    );
    return () => {
      cancelled = true;
      offs.forEach((off) => off());
    };
  }, [failLock, clearLock]);
  // Presentation only — the same fact the three handlers below read. Passed as
  // the reasons or null, rather than a flag plus a list, so a control cannot
  // render "locked" with nothing to name.
  const guard = lock?.active ? lock.reasons : null;
  // The server refuses all three with 409 during a service. A lock that could not
  // be read still guards Restart as though it were active, and says why; the
  // other two keep the server's own answer.
  const lockUnread = lockReads.has("lock");
  const restartGuard = guard ?? (lockUnread ? ["the service state could not be checked"] : null);

  async function onUpdateNow() {
    const confirmOverride = (reasons: string[]) => confirmServiceOverride("Updating restarts the server and would interrupt:", reasons, "update anyway");
    if (lock?.active) {
      if (await confirmOverride(lock.reasons)) await handlers.handleApplyUpdate(true);
      return;
    }
    if (await confirm({ title: tryAgain ? `Try ${s?.targetTag} again?` : "Update now?", message: "The displays will go blank and reload for a few seconds while the server restarts.", confirmLabel: tryAgain ? "Try again" : "Update now" })) {
      // A lock the page had not read is refused by the server with its reasons, and asked about then, once.
      const reasons = await handlers.handleApplyUpdate();
      if (reasons && (await confirmOverride(reasons))) await handlers.handleApplyUpdate(true);
    }
  }

  async function onRestart() {
    const confirmOverride = (reasons: string[]) => confirmServiceOverride("Restarting the server would interrupt:", reasons, "restart anyway");
    // `override` is sent only after a confirm said so. A lock that started after it was read is refused by the
    // server with its reasons, and asked about then; asked once, never in a loop.
    const doRestart = (override = false): void =>
      void invoke<RestartAnswer>("update:restart", override ? { override: true } : undefined)
        .then((r) => {
          if (r?.relaunchFailure) window.alert(restartOutcome(s?.selfRecovers, "Restarting.", r.relaunchFailure));
        })
        .catch(async (e: unknown) => {
          const reasons = lockedReasons(e);
          if (reasons && !override) {
            if (await confirmOverride(reasons)) doRestart(true);
            return;
          }
          window.alert(`Restart failed: ${errorMessage(e)}`);
        });
    // Locked during a live service / recording, same as self-update — a manual
    // restart interrupts displays too. Overridable for a genuine emergency.
    if (lock?.active) {
      if (await confirmOverride(lock.reasons)) doRestart(true);
      return;
    }
    if (lockUnread) {
      if (
        await confirm({
          title: "Couldn't check for a service",
          message: "The update lock could not be read, so there is no telling whether a service is running. Restarting the server interrupts one if it is.",
          confirmLabel: "Restart anyway",
          destructive: true,
        })
      ) {
        doRestart(true);
      }
      return;
    }
    if (await confirm({ title: "Restart the server?", message: `${restartConsequence(s?.selfRecovers)} No update is installed.`, confirmLabel: "Restart" })) {
      doRestart();
    }
  }

  async function onSwitchTrack() {
    const branch = trackSel ?? s?.branch ?? null;
    if (!branch || branch === s?.branch) return;
    const locked = lock?.active ?? false;
    const ok = locked
      ? await confirmServiceOverride(SWITCH_INTERRUPTS, lock!.reasons, "switch")
      : await confirm({
          title: `Switch to "${branch}"?`,
          message: `The server will reinstall + rebuild and restart (displays go blank for a few seconds), then follow the ${branch} branch.`,
          confirmLabel: "Switch track",
        });
    if (!ok) return;
    // Overridden already when the page read the lock; one it had not read is asked about once.
    const send = (override: boolean) => invoke("update:setTrack", { branch, override: locked || override });
    await (locked ? send(true) : sendUnderLock(send, SWITCH_INTERRUPTS, "switch")).catch((e: unknown) => {
      logFailure("updater", "switch the update track", e);
      window.alert(`Track switch failed: ${errorMessage(e)}`);
    });
  }

  // No usable updater → say so. Gated on canUpdate, NOT on isGitRepo: a Homebrew
  // or tarball install is not a checkout and updates perfectly well through its
  // own strategy. Keying this off isGitRepo told exactly those installs to update
  // from the command line while a working updater sat behind the message.
  //
  // Only shown once a check has confirmed it (lastCheckedAt set) — otherwise a
  // freshly-restarted server flashes this before the first check runs.
  if (s && hasNoUpdater(s)) {
    return (
      <FieldSet flat>
        <FieldGroup>
          {show("update-status") && (
            <Field orientation="vertical" data-setting-id="update-status">
              <FieldContent>
                <FieldLabel>{settingText("update-status").name}</FieldLabel>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                  <FieldDescription className="mt-0">
                    {s.updateBlockedReason ??
                      "In-app updates aren't available for this install. Update from the command line on the server (see INSTALL.md)."}{" "}
                    Current version: <span className="font-mono">v{s.version}</span>.
                  </FieldDescription>
                  <WhatsNewButton version={s.version} />
                </div>
              </FieldContent>
            </Field>
          )}
          {children}
        </FieldGroup>
      </FieldSet>
    );
  }

  return (
    <FieldSet flat>
      <FieldGroup>
        {show("update-status") && (
          <Field orientation="vertical" data-setting-id="update-status">
            <FieldContent>
              <FieldLabel>
                {!s
                  ? "Checking for updates…"
                  : half
                    ? <><span className="font-mono">{half.tag}</span> did not finish installing</>
                  : offered
                    ? s.tagBased && s.targetTag
                      ? <><span className="font-mono">{s.targetTag}</span> available</>
                      : `${plural(available, "update")} available`
                    : unread
                      ? "Can't check for updates"
                      : s.unpublishedTag
                        ? "Nothing to install yet"
                        : "Up to date"}
              </FieldLabel>
              {s ? (
                // The status line, and What's new at its end: the notes of the
                // release this line names. It wraps under the line on a narrow card.
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                  <FieldDescription className="mt-0">
                    Running <span className="font-mono">{running}</span>
                    {s.currentSha ? <> · <span className="font-mono">{s.currentSha}</span></> : null}
                    {s.currentDate ? <> · <span className="font-mono">{formatDate(s.currentDate, NUMERIC_DATE)}</span></> : null}
                    {s.branch ? ` (${s.branch})` : ""}.
                    {available > 1 ? ` ${available} releases behind.` : ""}
                    {s.lastCheckedAt ? <> Last checked <span className="font-mono">{formatDateTime(s.lastCheckedAt)}</span>.</> : null}
                    {/* Said plainly rather than hidden. The banner stays quiet because
                        nothing pending changes what the app does, but Update still
                        works if you want the version number to line up. */}
                    {!s.tagBased && behindNews === 0 && behind > 0
                      ? ` A version bump is pending (${plural(behind, "commit")}) — nothing user-facing.`
                      : ""}
                  </FieldDescription>
                  <WhatsNewButton version={s.version} />
                </div>
              ) : (
                <FieldDescription>Comparing this install against the latest release…</FieldDescription>
              )}

              {/* Live progress while applying (survives until the page auto-reloads). */}
              {updating ? <UpdateProgress step={s?.step ?? null} pages={s?.pages} /> : null}

              {/* Changelog of pending commits. Named for the release it is coming
                  in, not "What's new": that is the running release's button above. */}
              {!updating && available > 0 && s?.changelog?.length ? (
                <div className="mt-2 rounded-md border border-gray-a4 bg-gray-a2">
                  <p className="border-b border-gray-a4 px-2.5 py-1.5 text-caption2 font-medium text-gray-11">
                    {s.tagBased && s.targetTag ? (
                      <>Coming in <span className="font-mono">{s.targetTag}</span></>
                    ) : (
                      "Coming in the next update"
                    )}
                  </p>
                  <ul className="flex max-h-44 flex-col gap-1 overflow-y-auto p-2.5 text-caption2 text-gray-11">
                    {s.changelog.map((line, i) => (
                      <li key={i} className="flex gap-1.5">
                        <span className="shrink-0 text-gray-9">•</span>
                        <span className="min-w-0 break-words">{line}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {/* Last apply result */}
              {/* Never beside the success banner. The version handshake is ground
                  truth — the server demonstrably came back on a new version — while
                  the result file is a claim written by the run that restarted it,
                  and a strategy can write "failed" for a step that happened after
                  the new build was already live. Showing both left the operator
                  reading "Update installed successfully" directly above "Last
                  update failed" for the same run. */}
              {half && !updating ? (
                // Not dismissible: until the update finishes, every page here is the older build.
                <p className="mt-1 flex items-start gap-1.5 text-caption2 text-red-10">
                  <AlertTriangleIcon className="size-3.5 shrink-0 mt-0.5" />
                  <span className="min-w-0 flex-1">
                    {half.halfInstalled?.unsure ? (
                      <>
                        The server restarted on <span className="font-mono">{half.tag}</span> but its build record could not be read, so these pages may{" "}
                        {half.halfInstalled.pagesFrom ? <>still be <span className="font-mono">{half.halfInstalled.pagesFrom}</span>&apos;s</> : "still be from an earlier version"}. Try again to rebuild.
                      </>
                    ) : (
                      <>
                        The server restarted on <span className="font-mono">{half.tag}</span> but its build did not finish, so these pages are{" "}
                        {half.halfInstalled?.pagesFrom ? <>still <span className="font-mono">{half.halfInstalled.pagesFrom}</span>&apos;s</> : "from an earlier version"}. Try again to finish the update.
                      </>
                    )}
                  </span>
                </p>
              ) : null}
              {!justUpdated && !updating && (s?.failedUpdate ? !s.failedUpdate.dismissed : s?.lastResult && !s.lastResult.ok) ? (
                <p className="mt-1 flex items-start gap-1.5 text-caption2 text-red-10">
                  <AlertTriangleIcon className="size-3.5 shrink-0 mt-0.5" />
                  <span className="min-w-0 flex-1">
                    {s?.failedUpdate ? (
                      <>
                        The update to <span className="font-mono">{s.failedUpdate.tag}</span> {s.failedUpdate.unfinished ? "did not finish" : "failed"}
                        {" "}(<>{s.failedUpdate.unfinished ? "started " : ""}<span className="font-mono">{formatDateTime(s.failedUpdate.failedAt)}</span></>)
                        {running !== s.failedUpdate.tag ? <>; still running <span className="font-mono">{running}</span></> : null}.
                      </>
                    ) : (
                      `Last update failed${s?.lastResult?.finishedAt ? ` (${formatDateTime(s.lastResult.finishedAt)})` : ""}.`
                    )}
                    {/* An unfinished run left no result: no reason of its own to show. */}
                    {/* The reason is the failed run's own: a later run that named no release writes the latest result. */}
                    {!s?.failedUpdate?.unfinished && s?.lastResult?.log && (!s.failedUpdate || s.failedUpdate.failedAt === s.lastResult.finishedAt) ? ` ${s.lastResult.log.split("\n").filter(Boolean).slice(-1)[0]}` : ""}
                  </span>
                  {s?.failedUpdate ? (
                    <button
                      type="button"
                      onClick={() => void invoke("update:dismissFailed", {}).catch((e: unknown) => reportFailure("updater", "dismiss the failed-update notice", e))}
                      className="touch-target shrink-0 rounded p-0.5 text-red-10/70 hover:text-red-10"
                      aria-label="Dismiss"
                    >
                      <XIcon className="size-3.5" />
                    </button>
                  ) : null}
                </p>
              ) : null}
              {/* A checkout built past the newest release: not behind, and not a
                  failure either. It moves at the next release. */}
              {unread && !updating ? (
                <p className="mt-1 text-caption2 text-gray-9">
                  Updates can&apos;t be checked right now: {unreadWhy(unread)}{" "}
                  {unread.lastCompleteAt ? (
                    <>The last complete check was <span className="font-mono">{formatDateTime(unread.lastCompleteAt)}</span>.</>
                  ) : (
                    "No check has completed since the server started."
                  )}
                </p>
              ) : null}
              {s?.unpublishedTag && !offered && !unread && !updating ? (
                <p className="mt-1 text-caption2 text-gray-9">
                  <span className="font-mono">{s.unpublishedTag}</span> is tagged but GitHub lists no published release for it yet; nothing to install.
                </p>
              ) : null}
              {!justUpdated && s && available === 0 && !unread && !s.unpublishedTag && !awaiting && !updating && (!s.lastResult || s.lastResult.ok) ? (
                s.aheadOfRelease && s.targetTag ? (
                  <p className="mt-1 text-caption2 text-gray-9">
                    This install is newer than <span className="font-mono">{s.targetTag}</span>, the latest release. It will update at the next one.
                  </p>
                ) : (
                  <p className="mt-1 flex items-center gap-1.5 text-caption2 text-green-10">
                    <CheckCircle2Icon className="size-3.5" /> You're on the latest release.
                  </p>
                )
              ) : null}
              {/* Work is merged but not released. Normal for a few minutes while the
                  release build runs; if it persists, that build failed and the track
                  is stalled — which should read as "waiting", not "up to date". */}
              {/* The package for a published release is still being built. Normal for
                  a few minutes after a release; if it persists, that build failed —
                  which must read as "waiting", not "up to date". */}
              {!updating && available === 0 && awaiting ? (
                <p className="mt-1 text-caption2 text-gray-9">
                  {awaiting} has been released, but the {s?.trackSource === "formula" ? "Homebrew package" : "download"} for
                  it isn't ready yet. It usually appears within a few minutes.
                </p>
              ) : null}
              {!updating && available === 0 && !awaiting && !unread && unreleased > 0 ? (
                <p className="mt-1 text-caption2 text-gray-9">
                  {plural(unreleased, "commit")} merged since {s?.targetTag} and not yet
                  released. Updates arrive once the release build passes.
                </p>
              ) : null}
              {lock?.active && !updating ? (
                <p className="mt-1 flex items-center gap-1.5 text-caption2 text-amber-11">
                  <LockIcon className="size-3.5" /> Update &amp; restart locked — {lock.reasons.join(" · ")}. Finish the service, or override in the dialog.
                </p>
              ) : lockUnread && !updating ? (
                <ErrorNote className="mt-1">Couldn't read the update lock, so Restart can't tell whether a service is running and asks first.</ErrorNote>
              ) : null}
            </FieldContent>

            <div className="flex flex-wrap gap-2">
              <Button variant="filled" size="small" onClick={() => handlers.handleCheckUpdates()} disabled={updating}>
                <RefreshCwIcon className="size-3.5 text-gray-9" />
                Check now
              </Button>
              <GuardedButton
                guard={guard}
                variant="accent"
                size="small"
                onClick={onUpdateNow}
                disabled={updating || (s?.tagBased ? !offered : behind === 0)}
                icon={updating ? <Loader2Icon className="size-3.5 animate-spin" /> : tryAgain ? <RotateCwIcon className="size-3.5" /> : <DownloadIcon className="size-3.5" />}
                label={updating ? "Updating…" : tryAgain ? "Try again" : "Update now"}
                lockedLabel="Update anyway"
              />
              <GuardedButton
                guard={restartGuard}
                variant="filled"
                size="small"
                onClick={onRestart}
                disabled={updating}
                icon={<RotateCwIcon className="size-3.5 text-gray-9" />}
                label="Restart"
                lockedLabel="Restart anyway"
              />
            </div>
          </Field>
        )}

        {/* Update track (beta / main) */}
        {show("update-track") && s && drawsTrackRow(s) ? (
          <Field orientation="horizontal" data-setting-id="update-track">
            <FieldContent>
              <FieldLabel>{settingText("update-track").name}</FieldLabel>
              <FieldDescription>{settingText("update-track").description}</FieldDescription>
            </FieldContent>
            <div className="flex items-center gap-2">
              {/* No selection rather than a default when the track is unknown —
                  an install whose layout we cannot read — since guessing "main"
                  is how a beta box came to report itself as stable. */}
              <Segmented
                label="Update track"
                value={trackSel ?? s.branch ?? null}
                onChange={setTrackSel}
                disabled={updating}
                options={s.tracks.map((t) => ({ value: t, label: t }))}
              />
              {/* Locked too: a track switch reinstalls, rebuilds and restarts,
                  and onSwitchTrack already asks for the same override. */}
              <GuardedButton
                guard={guard}
                variant="filled"
                size="small"
                disabled={updating || (trackSel ?? s.branch) === s.branch}
                onClick={onSwitchTrack}
                label="Switch"
                lockedLabel="Switch anyway"
              />
            </div>
          </Field>
        ) : null}

        {/* A build is installed but not running yet — auto-install deferred the
            restart, so the operator decides when the displays blink. */}
        {show("update-status") && updateStatus?.restartPending ? (
          <div className="flex items-start gap-3 rounded-lg border border-line-strong bg-popover p-3">
            <div className="min-w-0 flex-1">
              <div className="text-footnote font-medium text-fg">Update installed — restart to use it</div>
              <p className="mt-0.5 text-caption1 text-fg-muted">
                The new build is ready. Displays are still running the previous one and will reload
                when you restart.
              </p>
            </div>
            {/* Reuses onRestart, which already refuses (with an override) during a
                live service or an active recording — a deferred update must not be
                the thing that finally interrupts one. */}
            <GuardedButton
              guard={restartGuard}
              variant="accent"
              size="small"
              onClick={() => void onRestart()}
              label="Restart now"
              lockedLabel="Restart anyway"
            />
          </div>
        ) : null}

        {/* Update mode */}
        {show("update-mode") && (
          <Field orientation="horizontal" data-setting-id="update-mode">
            <FieldContent>
              <FieldLabel>{settingText("update-mode").name}</FieldLabel>
              <FieldDescription>{settingText("update-mode").description}</FieldDescription>
            </FieldContent>
            <Segmented
              label="Updates"
              value={autoUpdate.mode}
              onChange={(mode) => handlers.handleSetAutoUpdate({ mode })}
              options={[
                { value: "manual", label: "Manual", hint: "Manual — I check and apply." },
                ...(holdsRestart ? [{ value: "auto-install" as const, label: "Install", hint: "Install automatically, restart when I say." }] : []),
                { value: "auto-full", label: "Install + restart", hint: "Install and restart automatically." },
              ]}
            />
          </Field>
        )}

        {show("update-mode") && !holdsRestart ? <p className="px-4 py-2 text-caption1 text-fg-muted">{RESTARTS_ON_INSTALL}</p> : null}

        {show("update-mode") && autoUpdate.mode === "auto-install" ? (
          <p className="px-4 py-2 text-caption1 text-fg-muted">
            The new build is applied in the window and then waits. Displays keep running the old one
            until you press Restart, so an update can land on Saturday and be taken on Monday.
          </p>
        ) : null}

        {show("update-window") && drawsWindowRow(s, autoUpdate) ? (
          <Field orientation="horizontal" data-setting-id="update-window">
            <FieldContent>
              <FieldLabel>{settingText("update-window").name}</FieldLabel>
              <FieldDescription>{settingText("update-window").description}</FieldDescription>
            </FieldContent>
            <div className="flex gap-2">
              <Select
                value={autoUpdate.dayOfWeek == null ? ANY_DAY : String(autoUpdate.dayOfWeek)}
                onValueChange={(v: string) =>
                  handlers.handleSetAutoUpdate({ dayOfWeek: v === ANY_DAY ? null : Number(v) })
                }
              >
                <SelectTrigger className="w-36" aria-label="Update day"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={ANY_DAY}>Any day</SelectItem>
                  {DAY_LABELS.map((d, i) => (
                    <SelectItem key={i} value={String(i)}>{d}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                value={String(autoUpdate.hour)}
                onValueChange={(v: string) => handlers.handleSetAutoUpdate({ hour: Number(v) })}
              >
                <SelectTrigger className="w-28" aria-label="Update hour"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Array.from({ length: 24 }, (_, h) => (
                    <SelectItem key={h} value={String(h)}>{formatHour(h)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </Field>
        ) : null}
        {show("update-window") && drawsWindowRow(s, autoUpdate) && autoUpdateWindow ? (
          <p className="px-4 py-2 text-caption1 text-warn-11" data-auto-update-window>
            {windowedSchedule(autoUpdateWindow, timeZone)}
          </p>
        ) : null}
        {/* An update record that cannot be read or written refuses Update now as well, so it is said in every mode. */}
        {show("update-mode") && s?.autoApplyBlocked && (drawsWindowRow(s, autoUpdate) || s.autoApplyBlocked.why === "unreadable" || s.autoApplyBlocked.why === "unwritable") ? (
          <p className="px-4 py-2 text-caption1 text-warn-11" data-auto-apply-blocked={s.autoApplyBlocked.why}>
            {autoApplyWaitSentence(s.autoApplyBlocked)}
          </p>
        ) : null}
        {children}
      </FieldGroup>
    </FieldSet>
  );
}

interface SnapshotMeta {
  id: string;
  name: string;
  createdAt: string;
  appVersion: string;
  fileCount: number;
  /** The server it was saved on. Absent from a server older than the field. */
  serverId?: string | null;
  /** Whether it brings screens and screen bindings. Absent from an older server:
   *  then both are assumed, so a release is said rather than missed. */
  carriesScreens?: boolean;
  carriesBindings?: boolean;
}

/**
 * How many screens are set up on this server, read when a restore dialog opens:
 * the dialog says when a restore will release them. Null when the read fails,
 * which goes to /log (the restore itself still logs every release on
 * [config-snapshot]); the dialog then says the line rather than promise silence.
 */
async function boundScreens(): Promise<number | null> {
  try {
    const devices = await invoke<{ bound?: unknown[] }>("devices:list");
    return Array.isArray(devices?.bound) ? devices.bound.length : null;
  } catch (e) {
    logReadFailure("config-snapshot", "the screens set up on this server, for the restore dialog", e);
    return null;
  }
}

// Backup / restore the whole config (secrets excluded). Download/upload a file,
// or save/recall named snapshots. Restoring overwrites config + restarts.

// Unattended backups. One control covers both the config snapshot and the data
// archive, since "did my backups run" should have one answer, not two.
function AutoBackupPanel() {
  const queryClient = useQueryClient();
  const schedule = useQuery({
    queryKey: ["backup:schedule"],
    queryFn: () => invoke<BackupSchedule>("backup:getSchedule"),
    staleTime: 10_000,
  });
  const sched = schedule.data;
  useLogLoadFailure("backup", "the backup schedule", schedule.error);
  const [busy, setBusy] = useState(false);
  const stored = sched?.destination ?? "";
  const [dest, setDest] = useSavedState(stored);

  // This schedule has no push to put right a save that reached the server out of
  // order, so saves go out one at a time, in the order made: the server and the
  // last answer painted both end on the newest. The numeric fields save when
  // settled (blur or a stepper), not per keystroke: every save restarts the
  // scheduler, and the "1" of a "14" typed into Every could run a backup early.
  const saves = useRef(Promise.resolve());
  function patch(partial: Partial<BackupSchedule>): Promise<void> {
    saves.current = saves.current.then(async () => {
      try {
        const next = await invoke<BackupSchedule>("backup:setSchedule", partial);
        queryClient.setQueryData(["backup:schedule"], next);
      } catch (e) {
        toast.error(`Couldn't save: ${errorMessage(e)}`);
        logFailure("backup", "save the backup schedule", e);
      }
    });
    return saves.current;
  }

  async function runNow() {
    setBusy(true);
    try {
      const next = await invoke<BackupSchedule>("backup:runNow");
      queryClient.setQueryData(["backup:schedule"], next);
      if (next.lastError) toast.error(`Backup failed: ${next.lastError}`);
      else toast.success("Backup written.");
    } catch (e) {
      toast.error(`Backup failed: ${errorMessage(e)}`);
      logFailure("backup", "run a backup", e);
    } finally {
      setBusy(false);
    }
  }

  if (!sched) {
    // A schedule that could not be read is not one that is unset: say so where the
    // control would be, rather than drawing no backup setting at all.
    if (!schedule.error) return null;
    return (
      <FieldSet flat data-setting-id="auto-backups">
        <div className="px-4">
          {listLoadState({
            loading: schedule.isFetching,
            error: schedule.error,
            hasRows: false,
            onRetry: () => void schedule.refetch(),
            noun: "the automatic backup schedule",
          })}
        </div>
      </FieldSet>
    );
  }

  const text = settingText("auto-backups");
  return (
    <FieldSet flat data-setting-id="auto-backups">
      <FieldGroup>
        <Field orientation="horizontal">
          <FieldContent>
            <FieldLabel>
              {text.name}
              <InfoHint className="ml-1.5 align-middle">
                Writes a config snapshot, and optionally the data archive, on the interval
                below — keeping the most recent few and deleting the rest. A run that fails
                leaves the existing backups alone and is retried, rather than being skipped
                until the next interval. A machine that was switched off runs one backup when
                it comes back, not one per interval it missed.
              </InfoHint>
            </FieldLabel>
            <FieldDescription>{text.description}</FieldDescription>
          </FieldContent>
          <Switch checked={sched.enabled} onCheckedChange={(v: boolean) => void patch({ enabled: v })} />
        </Field>

        {sched.enabled && (
          <>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel>Every (days)</FieldLabel>
                <FieldDescription>1 = daily, 7 = weekly, 30 = monthly.</FieldDescription>
              </FieldContent>
              <NumberInput value={sched.intervalDays} min={1} max={365} className="w-28"
                onChange={() => {}}
                onCommit={(v) => { if (v !== sched.intervalDays) void patch({ intervalDays: Math.round(v) }); }}
                aria-label="Backup interval (days)" />
            </Field>

            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel>Keep</FieldLabel>
                <FieldDescription>How many of each to keep. Older ones are deleted.</FieldDescription>
              </FieldContent>
              <NumberInput value={sched.keep} min={1} max={100} className="w-28"
                onChange={() => {}}
                onCommit={(v) => { if (v !== sched.keep) void patch({ keep: Math.round(v) }); }}
                aria-label="How many backups to keep" />
            </Field>

            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel>Include recorded services</FieldLabel>
                <FieldDescription>
                  Adds the data archive — every recorded service and its raw samples. Much
                  larger than the config alone.
                </FieldDescription>
              </FieldContent>
              <Switch checked={sched.includeArchive}
                onCheckedChange={(v: boolean) => void patch({ includeArchive: v })} />
            </Field>

            <Field orientation="vertical">
              <FieldContent>
                <FieldLabel>Where to write</FieldLabel>
                <FieldDescription>
                  Blank keeps them in the data directory. Point this at a mounted network
                  share to keep the copies off this machine — a disk failure takes the data
                  directory with it.
                </FieldDescription>
              </FieldContent>
              <Input
                value={dest}
                onChange={(e: ChangeEvent<HTMLInputElement>) => setDest(e.target.value)}
                onBlur={() => { if (dest !== stored) void patch({ destination: dest }); }}
                placeholder="/mnt/nas/stage-backups"
                className="w-full font-mono text-gray-12"
                aria-label="Backup destination directory"
              />
            </Field>

            {/* The one action row here that is not a Field; it takes the Field gutter so it does not sit on the card edge. */}
            <div className="flex flex-wrap items-center gap-3 px-4 py-3">
              <Button variant="filled" size="small" onClick={runNow} disabled={busy}>
                <SaveIcon className="size-3.5 text-gray-9" /> Back up now
              </Button>
              <span className="text-caption2 text-gray-9">
                {sched.lastError
                  ? `Last run failed: ${sched.lastError}`
                  : sched.lastRunAt
                    ? `Last backup ${formatDateTime(sched.lastRunAt)}`
                    : "No backup yet."}
              </span>
            </div>
          </>
        )}
      </FieldGroup>
    </FieldSet>
  );
}

function ConfigSnapshotPanel({ ownServerId }: { ownServerId: string | null }) {
  const queryClient = useQueryClient();
  // Read here rather than threaded down: the warning belongs beside the button
  // that causes it, and this is the same query the update panel already polls.
  const selfRecovers = useUpdateStatus().data?.selfRecovers;
  const { data: snapshots, error: snapshotsError, isFetching: snapshotsFetching, refetch: refetchSnapshots } = useQuery({
    queryKey: ["config:listSnapshots"],
    queryFn: () => invoke<SnapshotMeta[]>("config:listSnapshots"),
    retry: 1,
  });
  useLogLoadFailure("config-snapshot", "the saved snapshots", snapshotsError);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["config:listSnapshots"] });

  /** Say a restore was accepted: as an error when the server could not arrange its own
   *  relaunch. What it left out, and the credentials it cleared, each on an error toast
   *  of its own that stays until dismissed: the server restarts under it, and it must
   *  not be missed. Entries it restored as they are that nothing reads, on a notice
   *  that stays too, since they were not left out. */
  function toastRestored(answer: RestartAnswer | undefined) {
    const message = restartOutcome(selfRecovers, "Restored.", answer?.relaunchFailure);
    if (answer?.relaunchFailure) toast.error(message);
    else toast.success(message);
    if (answer?.leftOut?.length) toast.error(answer.leftOut.join(" "), { sticky: true });
    // Restored as they are, not left out: a notice that stays until read, not an error.
    if (answer?.kept?.length) toast.info(answer.kept.join(" "), { sticky: true });
    if (answer?.credentialsCleared?.length) toast.error(clearedCredentialsMessage(answer.credentialsCleared), { sticky: true });
  }

  async function download() {
    // Fetched, not navigated to: a refusal (a restore landing, a backup that cannot
    // be read) is a toast with the server's reason, not its JSON in place of the page.
    // The button is held while it runs: a config with every image is slow on a Pi, and
    // a second click would build a second one.
    setDownloading(true);
    try {
      const { filename, blob } = await fetchDownload("/api/config/export", "stage-utility-config.json");
      downloadBlob(filename, blob);
    } catch (e) {
      reportFailure("config-snapshot", "download the config", e);
    } finally {
      setDownloading(false);
    }
  }

  async function saveCurrent() {
    setBusy(true);
    try {
      await invoke("config:saveSnapshot", { name: name.trim() || undefined });
      setName("");
      await refresh();
      toast.success("Snapshot saved.");
    } catch (e) {
      toast.error(`Save failed: ${errorMessage(e)}`);
      logFailure("config-snapshot", "save a snapshot", e);
    } finally {
      setBusy(false);
    }
  }

  async function recall(s: SnapshotMeta) {
    // Asked only when the snapshot was saved under another id, and the release
    // line only when it will happen: see restore-server-id.ts.
    const facts = {
      configId: s.serverId,
      ownId: ownServerId,
      carriesScreens: s.carriesScreens ?? true,
      carriesBindings: s.carriesBindings ?? true,
      ownBindings: await boundScreens(),
    };
    const id = s.id;
    const answer = await confirmWith({
      title: `Recall "${s.name}"?`,
      message: `This overwrites the current config (views, integrations, branding, etc.). ${restartConsequence(selfRecovers)} Secrets (API keys/passwords) are kept as-is.`,
      confirmLabel: "Recall",
      ...restoreQuestion(facts, "Recall as replacement"),
    });
    if (!answer.ok) return;
    try {
      const restored = await sendUnderLock((override) => invoke<RestartAnswer>("config:recallSnapshot", { id, replacesOriginal: answer.checked, override }), RESTORE_INTERRUPTS, "restore anyway");
      if (restored) toastRestored(restored);
    } catch (e) {
      toast.error(`Recall failed: ${errorMessage(e)}`);
      logFailure("config-snapshot", "recall a snapshot", e, id);
    }
  }

  async function remove(id: string) {
    if (!(await confirm({ title: "Delete snapshot?", confirmLabel: "Delete", destructive: true }))) return;
    try {
      await invoke("config:deleteSnapshot", { id });
      await refresh();
    } catch (e) {
      toast.error(`Delete failed: ${errorMessage(e)}`);
      logFailure("config-snapshot", "delete a snapshot", e, id);
    }
  }

  async function onUpload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const bundle: unknown = JSON.parse(await file.text());
      const files = (bundle as { files?: unknown } | null)?.files;
      const carries = (name: string) => !!files && typeof files === "object" && Object.hasOwn(files, name);
      const facts = {
        configId: configServerId(bundle),
        ownId: ownServerId,
        carriesScreens: carries("settings.json"),
        carriesBindings: carries("kiosk-devices.json"),
        ownBindings: await boundScreens(),
      };
      const answer = await confirmWith({
        title: `Restore from "${file.name}"?`,
        message: `This overwrites the current config. ${restartConsequence(selfRecovers)} Secrets aren't included — you'll re-enter API keys/passwords after.`,
        confirmLabel: "Restore",
        ...restoreQuestion(facts, "Restore as replacement"),
      });
      if (answer.ok) {
        const restored = await sendUnderLock((override) => invoke<RestartAnswer>("config:import", { bundle, replacesOriginal: answer.checked, override }), RESTORE_INTERRUPTS, "restore anyway");
        if (restored) toastRestored(restored);
      }
    } catch (err) {
      toast.error(`Import failed: ${errorMessage(err)}`);
      logFailure("config-snapshot", "import a snapshot", err);
    } finally {
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  const text = settingText("config-snapshot");
  return (
    <FieldSet flat data-setting-id="config-snapshot">
      <FieldGroup>
        <Field orientation="vertical">
          <FieldContent>
            <FieldLabel>{text.name}</FieldLabel>
            <FieldDescription>{text.description}</FieldDescription>
          </FieldContent>

          <div className="flex flex-wrap gap-2">
            <Button variant="filled" size="small" onClick={download} disabled={downloading}>
              <DlIcon className="size-3.5 text-gray-9" /> {downloading ? "Downloading…" : "Download config"}
            </Button>
            <Button variant="filled" size="small" onClick={() => fileRef.current?.click()}>
              <UploadIcon className="size-3.5 text-gray-9" /> Upload &amp; restore
            </Button>
            <input ref={fileRef} type="file" accept="application/json,.json" className="hidden" onChange={onUpload} />
          </div>

          {/* Save current as a named snapshot */}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Input
              value={name}
              onChange={(e: ChangeEvent<HTMLInputElement>) => setName(e.target.value)}
              placeholder="Snapshot name (e.g. Sunday AM)"
              className="w-56 text-gray-12"
              aria-label="Snapshot name"
            />
            <Button variant="accent" size="small" onClick={saveCurrent} disabled={busy}>
              <SaveIcon className="size-3.5" /> Save current
            </Button>
          </div>

          {/* Saved snapshots list */}
          {snapshots && snapshots.length > 0 ? (
            <div className="mt-2 rounded-md border border-gray-a4 bg-gray-a2">
              {snapshots.map((s, i) => (
                <div
                  key={s.id}
                  className={`flex items-center gap-2 px-2.5 py-2 ${i > 0 ? "border-t border-gray-a4" : ""}`}
                >
                  <div className="flex-1 min-w-0">
                    <p className="truncate text-caption1 text-gray-12">{s.name}</p>
                    <p className="text-caption2 text-gray-9">
                      {formatDateTime(s.createdAt)} · v{s.appVersion} · {plural(s.fileCount, "file")}
                    </p>
                  </div>
                  <Button variant="filled" size="small" onClick={() => void recall(s)}>
                    <RotateCcwIcon className="size-3.5 text-gray-9" /> Recall
                  </Button>
                  <Button variant="transparent" size="small" iconOnly onClick={() => remove(s.id)} aria-label="Delete snapshot">
                    <Trash2Icon className="size-3.5 text-red-10" />
                  </Button>
                </div>
              ))}
            </div>
          ) : snapshotsError ? (
            // A list that could not be read is not an empty one.
            listLoadState({
              loading: snapshotsFetching,
              error: snapshotsError,
              hasRows: false,
              onRetry: () => void refetchSnapshots(),
              noun: "the saved snapshots",
            })
          ) : snapshots ? (
            <p className="mt-2 text-caption2 text-gray-9">No saved snapshots yet.</p>
          ) : null}
        </Field>
      </FieldGroup>
    </FieldSet>
  );
}

/**
 * The zone the server makes wall-clock decisions in.
 *
 * Worth a control of its own because the failure it prevents is invisible: a
 * server left on UTC (the default on most Linux images and every container) rolls
 * its date at 7pm in Chicago, which once stopped every recorder in the middle of a
 * live service. Showing the host's own zone next to a live clock makes a wrong one
 * obvious at a glance, instead of at 7pm on a Sunday.
 */
function TimezoneField({
  timezone,
  hostTimezone,
  onChange,
}: {
  timezone: string | null;
  hostTimezone: string;
  onChange: (tz: string | null) => Promise<void>;
}) {
  const FOLLOW = "__host__";
  const zones = (() => {
    // supportedValuesOf is widely available but not universal; fall back to the
    // zones we can name rather than rendering an empty picker.
    const f = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf;
    const all = typeof f === "function" ? f("timeZone") : [];
    const browser = Intl.DateTimeFormat().resolvedOptions().timeZone;
    // The stored zone is always offered: the server took it, and a browser's
    // list can lack one (most omit "UTC"), which drew it as "not found".
    const listed = all.length ? all : [hostTimezone, browser, "UTC"];
    return Array.from(new Set([...listed, timezone].filter((z): z is string => Boolean(z))));
  })();

  const effective = timezone ?? hostTimezone;
  // A live clock in the chosen zone — the fastest way to confirm it is right.
  // On the SERVER's clock, because the setting it previews is the server's.
  const now = useServerNow(1000);
  const reads = (() => {
    try {
      return new Intl.DateTimeFormat(undefined, {
        weekday: "short",
        ...clockOptions({ seconds: true, timeZone: effective }),
      }).format(new Date(now));
    } catch {
      return "—";
    }
  })();

  const text = settingText("timezone");
  return (
    <Field orientation="horizontal" data-setting-id="timezone">
      <FieldContent>
        <FieldLabel>
          {text.name}
          <InfoHint className="ml-1.5 align-middle">
            Everything the server decides by the clock reads this: which day a service is
            filed under, the update window, and the day-of-week and time-of-day automation
            conditions. Recording a live service does not — once Planning Center reports a
            service live, nothing time-based can stop it being recorded.
          </InfoHint>
        </FieldLabel>
        <FieldDescription>
          {text.description}{" "}
          The server clock reads <span className="font-mono">{hostTimezone}</span>.
          {" "}Now: <span className="font-mono tabular-nums">{reads}</span>
        </FieldDescription>
      </FieldContent>
      <Select
        value={timezone ?? FOLLOW}
        onValueChange={(v: string) => void onChange(v === FOLLOW ? null : v)}
      >
        <SelectTrigger className="w-64" aria-label="Time zone">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={FOLLOW}>Follow server clock ({hostTimezone})</SelectItem>
          {zones.map((z) => (
            <SelectItem key={z} value={z}>
              {z}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

/**
 * 12-hour or 24-hour, everywhere the app shows a time of day.
 *
 * Beside the time zone because they are the same question asked twice — which
 * clock am I reading — and because this one changes nothing else. The zone
 * moves what the server DECIDES; this moves only what it prints.
 */
function HourCycleField({
  hourCycle,
  onChange,
}: {
  hourCycle: "12h" | "24h";
  onChange: (cycle: "12h" | "24h") => Promise<void>;
}) {
  return (
    <Field orientation="horizontal" data-setting-id="clock-format">
      <FieldContent>
        <FieldLabel>{settingText("clock-format").name}</FieldLabel>
        <FieldDescription>{settingText("clock-format").description}</FieldDescription>
      </FieldContent>
      <Segmented
        label="Clock format"
        value={hourCycle}
        onChange={(v) => void onChange(v)}
        options={[
          { value: "24h", label: `24-hour (${formatClock(SAMPLE_EVENING, { seconds: true, hourCycle: "24h", timeZone: viewerZone() })})` },
          { value: "12h", label: `12-hour (${formatClock(SAMPLE_EVENING, { seconds: true, hourCycle: "12h", timeZone: viewerZone() })})` },
        ]}
      />
    </Field>
  );
}

/** A fixed evening instant, so each option shows the difference rather than
 *  describing it. Evening because that is where 12h and 24h diverge. */
const SAMPLE_EVENING = new Date(2026, 0, 1, 20, 45, 30).getTime();

/** Flash targets on this page, and the tab each one sits on. */
const FLASH_TABS: Readonly<Record<string, AdvancedTabId>> = {
  [VIDEO_PORTS_FLASH_ID]: "video",
  [SERVER_ID_FLASH]: "network",
};

/** The `data-flash-id` a card carries, when something elsewhere in the app points at it. */
const CARD_FLASH_IDS: Partial<Record<AdvancedCardKey, string>> = {
  "video/Video relay": VIDEO_PORTS_FLASH_ID,
};

/**
 * Settings whose row the page is not drawing right now, because the state they
 * depend on says they do not apply. Search skips them rather than counting a match
 * it cannot show.
 */
function undrawnSettings(
  updateStatus: SectionProps["updateStatus"],
  autoUpdate: StageState["autoUpdate"],
  rc: { enabled: boolean },
): Set<AdvancedSettingId> {
  const out = new Set<AdvancedSettingId>();
  if (hasNoUpdater(updateStatus)) out.add("update-mode");
  if (!drawsTrackRow(updateStatus)) out.add("update-track");
  if (!drawsWindowRow(updateStatus, autoUpdate)) out.add("update-window");
  if (!drawsReconnectTimings(rc)) (["reconnect-lead", "reconnect-tail", "reconnect-idle"] as const).forEach((id) => out.add(id));
  return out;
}

/**
 * The note the pre-restart page leaves for the one that loads after it. Drawn above
 * the tabs so it shows whichever tab the operator lands on.
 */
function JustUpdatedBanner({
  updateStatus,
  justUpdated,
  onDismiss,
}: {
  updateStatus: SectionProps["updateStatus"];
  justUpdated: { version: string };
  onDismiss?: () => void;
}) {
  const s = updateStatus;
  return (
    <div
      role="status"
      data-just-updated=""
      className="flex items-start gap-2 rounded-md border border-ok-9/30 bg-ok-9/6 p-2.5 text-caption1 text-green-11"
    >
      <CheckCircle2Icon className="size-4 shrink-0 mt-0.5 text-green-10" />
      <div className="flex-1">
        <p className="font-medium">Update installed successfully.</p>
        {/* The handshake value is a git SHA — it has to change on every
            update, not just released ones, or kiosks would not reload.
            Right for that job, meaningless to read, so the banner names
            the release from live status and keeps the SHA as a fallback. */}
        <p className="text-caption2 text-green-11/80">
          Now running {s?.currentTag ?? (s ? `v${s.version}` : justUpdated.version)}.
        </p>
      </div>
      {onDismiss ? (
        <button
          type="button"
          onClick={onDismiss}
          className="touch-target shrink-0 rounded p-0.5 text-green-11/70 hover:text-green-11"
          aria-label="Dismiss"
        >
          <XIcon className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}

/** One card: its heading, an optional status on the right, and its rows. */
function CardFrame({
  title,
  badge,
  flashId,
  children,
}: {
  title: ReactNode;
  badge?: ReactNode;
  flashId?: string;
  children: ReactNode;
}) {
  return (
    <div className="su-card" data-flash-id={flashId}>
      <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
        <h3 className="text-callout font-semibold text-fg">{title}</h3>
        {badge ? <span className="text-caption1 text-fg-muted">{badge}</span> : null}
      </div>
      {children}
    </div>
  );
}

/** A card of plain Fields. */
function FieldCard({ title, flashId, children }: { title: ReactNode; flashId?: string; children: ReactNode }) {
  return (
    <CardFrame title={title} flashId={flashId}>
      <FieldSet flat>
        <FieldGroup>{children}</FieldGroup>
      </FieldSet>
    </CardFrame>
  );
}

export function AdvancedSection({
  stageState,
  updateStatus,
  handlers,
  justUpdated,
  onDismissJustUpdated,
  tab: tabSegment,
  onTabChange,
}: Pick<SectionProps, "stageState" | "updateStatus" | "handlers"> & {
  justUpdated?: { version: string } | null;
  onDismissJustUpdated?: () => void;
  /** The URL's tab segment. Anything that is not a tab shows General. */
  tab?: string;
  /** Called when the operator picks a tab, which the URL then hands back as `tab`. Without it the page keeps its own tab, starting at `tab`. */
  onTabChange?: (tab: AdvancedPageTab) => void;
}) {
  // A draft committed on blur, that follows the stored address whenever it changes
  // (the server's normalized form after a save, a restore, another operator's save).
  const [publicUrl, setPublicUrl] = useSavedState(stageState.publicUrl ?? "");
  const customize = useCustomize();
  // Bulky and rarely needed — collapsed by default, expanded with a plain
  // inline text button rather than a Collapsible.
  const [showCommands, setShowCommands] = useState(false);

  // The tab belongs to the URL when the route hands it down, and to this page when not.
  const { tab, goTo, searchRef } = usePageTabs<AdvancedPageTab>({
    segment: tabSegment,
    onTabChange,
    parse: parseAdvancedTab,
    fallback: DEFAULT_ADVANCED_TAB,
    searchId: SEARCH_TAB_ID,
  });
  const [query, setQuery] = useState("");

  // A deep link into a card on another tab opens that tab first.
  useRevealTarget((flashId) => {
    const target = FLASH_TABS[flashId];
    if (target && target !== tab) goTo(target);
  });

  function commitPublicUrl() {
    const trimmed = publicUrl.trim();
    if (trimmed === (stageState.publicUrl ?? "")) return;
    handlers.handleSetPublicUrl(trimmed || null);
  }

  // NumberInput persists on change (server round-trips back into stageState) — no
  // local mirror needed; it selects-all on focus and clamps to min/max itself.
  const rc = stageState.reconnectSchedule ?? { enabled: true, leadMin: 120, tailMin: 60, dormantMin: 30 };
  const tw = stageState.taperWindow ?? { preMin: 60, postMin: 60 };
  const autoUpdate = stageState.autoUpdate ?? DEFAULT_AUTO_UPDATE;

  const signals = useAdvancedSignals(stageState);
  const available = availableCount(updateStatus);
  const updatesBadge = !updateStatus
    ? undefined
    : available > 0 || retryHeld(updateStatus)
      ? updateStatus.tagBased && updateStatus.targetTag
        ? `${updateStatus.targetTag} available`
        : `${plural(available, "update")} available`
      : `${updateStatus.checkIncomplete ? "Can't check for updates" : updateStatus.unpublishedTag ? "Nothing to install yet" : "Up to date"} · ${updateStatus.currentTag ?? `v${updateStatus.version}`}`;

  /** What each card draws, given the rows it is asked to show. Every card on the page is here. */
  const bodies: Record<AdvancedCardKey, (show: ShowRow, title: ReactNode, flashId?: string) => ReactNode> = {
    "general/General": (show, title) => (
      <FieldCard title={title}>
        {show("timezone") && (
          <TimezoneField
            timezone={stageState.timezone ?? null}
            hostTimezone={stageState.hostTimezone ?? "UTC"}
            onChange={handlers.handleSetTimezone}
          />
        )}
        {show("clock-format") && (
          <HourCycleField hourCycle={stageState.hourCycle ?? "24h"} onChange={handlers.handleSetHourCycle} />
        )}
      </FieldCard>
    ),

    // How the app's chrome is arranged: the sidebar and the bar above every page.
    "general/Layout": (show, title) => (
      <FieldCard title={title}>
        {show("sidebar") && (
          <Field orientation="horizontal" data-setting-id="sidebar">
            <FieldContent>
              <FieldLabel>{settingText("sidebar").name}</FieldLabel>
              <FieldDescription>{settingText("sidebar").description}</FieldDescription>
            </FieldContent>
            <Button variant="filled" size="small" onClick={() => customize.open("sidebar")}>
              Customize…
            </Button>
          </Field>
        )}
        {show("context-bar") && (
          <Field orientation="horizontal" data-setting-id="context-bar">
            <FieldContent>
              <FieldLabel>{settingText("context-bar").name}</FieldLabel>
              <FieldDescription>{settingText("context-bar").description}</FieldDescription>
            </FieldContent>
            <Button variant="filled" size="small" onClick={() => customize.open("bar")}>
              Customize…
            </Button>
          </Field>
        )}
      </FieldCard>
    ),

    "updates/Updates": (show, title) => (
      <CardFrame title={title} badge={updatesBadge}>
        <UpdatesPanel
          updateStatus={updateStatus}
          autoUpdate={autoUpdate}
          autoUpdateWindow={stageState.autoUpdateWindow ?? null}
          timeZone={appZoneOf(stageState)}
          handlers={handlers}
          justUpdated={justUpdated ?? null}
          show={show}
        >
          {show("update-machines") && (
            <Field orientation="horizontal" data-setting-id="update-machines">
              <FieldContent>
                <FieldLabel>{settingText("update-machines").name}</FieldLabel>
                <FieldDescription>{settingText("update-machines").description}</FieldDescription>
              </FieldContent>
              <Switch
                checked={stageState.autoUpdateMachines ?? true}
                onCheckedChange={(on: boolean) =>
                  void invoke("stage:setAutoUpdateMachines", { enabled: on })
                    .catch((e: unknown) => reportFailure("stage", "change this setting", e, "autoUpdateMachines"))
                }
                aria-label="Update Mac output helpers and Windows kiosks with this server"
              />
            </Field>
          )}
        </UpdatesPanel>
      </CardFrame>
    ),

    "schedule/Reconnects": (show, title) => (
      <FieldCard title={title}>
        {show("reconnect-wake") && (
          <Field orientation="horizontal" data-setting-id="reconnect-wake">
            <FieldContent>
              <FieldLabel>
                {settingText("reconnect-wake").name}
                <InfoHint className="ml-1.5 align-middle">
                  Church gear is off most of the week, so retrying at full speed is wasted
                  traffic and log noise. Rehearsal and service windows come from Planning
                  Center; outside them connections back off toward the idle interval below,
                  and the Planning Center poll slows too. Nothing ever sleeps past the moment
                  the next window opens, and if the schedule cannot be worked out — no
                  credentials, a failed fetch, nothing planned — everything stays at full
                  speed rather than going quiet.
                </InfoHint>
              </FieldLabel>
              <FieldDescription>{settingText("reconnect-wake").description}</FieldDescription>
            </FieldContent>
            <Switch
              checked={rc.enabled}
              onCheckedChange={(v: boolean) => handlers.handleSetReconnectSchedule({ enabled: v })}
            />
          </Field>
        )}
        {drawsReconnectTimings(rc) && show("reconnect-lead") && (
          <Field orientation="horizontal" data-setting-id="reconnect-lead">
            <FieldContent>
              <FieldLabel>{settingText("reconnect-lead").name}</FieldLabel>
              <FieldDescription>{settingText("reconnect-lead").description}</FieldDescription>
            </FieldContent>
            <NumberInput value={rc.leadMin} min={0} max={1440} className="w-28"
              onChange={(v) => { if (v !== rc.leadMin) handlers.handleSetReconnectSchedule({ leadMin: Math.round(v) }); }}
              aria-label="Lead time before rehearsal (minutes)" />
          </Field>
        )}
        {drawsReconnectTimings(rc) && show("reconnect-tail") && (
          <Field orientation="horizontal" data-setting-id="reconnect-tail">
            <FieldContent>
              <FieldLabel>{settingText("reconnect-tail").name}</FieldLabel>
              <FieldDescription>{settingText("reconnect-tail").description}</FieldDescription>
            </FieldContent>
            <NumberInput value={rc.tailMin} min={0} max={1440} className="w-28"
              onChange={(v) => { if (v !== rc.tailMin) handlers.handleSetReconnectSchedule({ tailMin: Math.round(v) }); }}
              aria-label="Keep active after service ends (minutes)" />
          </Field>
        )}
        {drawsReconnectTimings(rc) && show("reconnect-idle") && (
          <Field orientation="horizontal" data-setting-id="reconnect-idle">
            <FieldContent>
              <FieldLabel>{settingText("reconnect-idle").name}</FieldLabel>
              <FieldDescription>{settingText("reconnect-idle").description}</FieldDescription>
            </FieldContent>
            <NumberInput value={rc.dormantMin} min={1} max={1440} className="w-28"
              onChange={(v) => { if (v !== rc.dormantMin) handlers.handleSetReconnectSchedule({ dormantMin: Math.round(v) }); }}
              aria-label="Idle retry interval (minutes)" />
          </Field>
        )}
      </FieldCard>
    ),

    "schedule/Attendance sampling": (show, title) => (
      <FieldCard title={title}>
        {show("taper-pre") && (
          <Field orientation="horizontal" data-setting-id="taper-pre">
            <FieldContent>
              <FieldLabel>{settingText("taper-pre").name}</FieldLabel>
              <FieldDescription>{settingText("taper-pre").description}</FieldDescription>
            </FieldContent>
            <NumberInput value={tw.preMin} min={0} max={240} className="w-28"
              onChange={(v) => { if (v !== tw.preMin) handlers.handleSetTaperWindow({ preMin: Math.round(v) }); }}
              aria-label="Pre-service ramp (minutes)" />
          </Field>
        )}
        {show("taper-post") && (
          <Field orientation="horizontal" data-setting-id="taper-post">
            <FieldContent>
              <FieldLabel>
                {settingText("taper-post").name}
                <InfoHint className="ml-1.5 align-middle">
                  Sampling continues even once the live plan is cleared, so an emptying room
                  is still recorded. These samples are excluded from the Peak and Lowest
                  figures — otherwise the taper would drag the low toward an empty room.
                </InfoHint>
              </FieldLabel>
              <FieldDescription>{settingText("taper-post").description}</FieldDescription>
            </FieldContent>
            <NumberInput value={tw.postMin} min={0} max={240} className="w-28"
              onChange={(v) => { if (v !== tw.postMin) handlers.handleSetTaperWindow({ postMin: Math.round(v) }); }}
              aria-label="Post-service taper (minutes)" />
          </Field>
        )}
      </FieldCard>
    ),

    "network/Addresses": (show, title) => (
      <FieldCard title={title}>
        {show("public-address") && (
          <Field orientation="vertical" data-setting-id="public-address">
            <FieldContent>
              <FieldLabel>{settingText("public-address").name}</FieldLabel>
              <FieldDescription>{settingText("public-address").description}</FieldDescription>
            </FieldContent>
            <Input
              value={publicUrl}
              onChange={(e: ChangeEvent<HTMLInputElement>) => setPublicUrl(e.target.value)}
              onBlur={commitPublicUrl}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
              }}
              placeholder="http://stage-display.example.com"
              className="text-gray-12"
              aria-label="Public address (DNS)"
            />
          </Field>
        )}
        {show("kiosk-discovery") && (
          <Field orientation="horizontal" data-setting-id="kiosk-discovery">
            <FieldContent>
              <FieldLabel>{settingText("kiosk-discovery").name}</FieldLabel>
              <FieldDescription>{settingText("kiosk-discovery").description}</FieldDescription>
            </FieldContent>
            <Switch
              checked={stageState.kioskDiscovery ?? false}
              onCheckedChange={(on: boolean) =>
                void invoke("stage:setKioskDiscovery", { enabled: on })
                  .catch((e: unknown) => reportFailure("stage", "change this setting", e, "kioskDiscovery"))
              }
              aria-label="Answer kiosk devices looking for a server"
            />
          </Field>
        )}
        {show("server-id") && (
          <Field orientation="vertical" data-setting-id="server-id" data-flash-id={SERVER_ID_FLASH}>
            <FieldContent>
              <FieldLabel>{settingText("server-id").name}</FieldLabel>
              <FieldDescription>{settingText("server-id").description}</FieldDescription>
            </FieldContent>
            <ServerIdStatus identity={stageState.serverIdentity} timeZone={stageState.timezone} />
          </Field>
        )}
        {show("kiosk-setup") && (
          <Field orientation="vertical" data-setting-id="kiosk-setup">
            <FieldContent>
              <FieldLabel>{settingText("kiosk-setup").name}</FieldLabel>
              <FieldDescription>{settingText("kiosk-setup").description}</FieldDescription>
            </FieldContent>
            <Button
              variant="transparent"
              size="small"
              // Keeps the button padding so the hover pill has air, and pulls it back by that much so the text still sits on the column.
              className="self-start -ml-2"
              aria-expanded={showCommands}
              onClick={() => setShowCommands((v) => !v)}
            >
              {showCommands ? "Hide commands" : "Show commands"}
            </Button>
            {showCommands && (
              <div className="flex flex-col gap-1.5">
                {[
                  ["Linux / Raspberry Pi", `curl -fsSL ${stageState.lanUrl ?? "http://<server>"}/kiosk/install-linux.sh | sudo sh`],
                  ["macOS", `curl -fsSL ${stageState.lanUrl ?? "http://<server>"}/kiosk/install-macos.sh | sudo sh`],
                  ["Windows (elevated)", `irm ${stageState.lanUrl ?? "http://<server>"}/kiosk/install-windows.ps1 | iex`],
                ].map(([os, cmd]) => (
                  <div key={os}>
                    <div className="text-caption2 text-fg-subtle">{os}</div>
                    <code className="block select-all rounded-md border border-line bg-bg px-3 py-2 font-mono text-caption1 text-fg">
                      {cmd}
                    </code>
                  </div>
                ))}
              </div>
            )}
          </Field>
        )}
      </FieldCard>
    ),

    "network/Host names": (show, title) => <HostNamesCard title={title} show={show} />,

    "data/Backups": (show, title) => (
      <CardFrame title={title}>
        {show("auto-backups") && <AutoBackupPanel />}
        {show("config-snapshot") && <ConfigSnapshotPanel ownServerId={stageState.serverIdentity?.id ?? null} />}
      </CardFrame>
    ),

    "data/Records": (show, title) => (
      <CardFrame title={title}>
        {show("data-archive") && <DataArchivePanel />}
        {show("history-milestones") && <HistoryMilestonesPanel />}
      </CardFrame>
    ),

    "public-link/Public link": (show, title) => (
      <CardFrame title={title}>
        {show("public-link") && (
          <div className="p-4" data-setting-id="public-link">
            <PublicLinkPanel />
          </div>
        )}
      </CardFrame>
    ),

    "video/Video relay": (show, title, flashId) => (
      <CardFrame title={title} flashId={flashId}>
        {show("video-relay-ports") && <VideoRelayPortsPanel />}
        {show("video-relay-ffmpeg") && <VideoRelayFfmpegPanel />}
      </CardFrame>
    ),
  };

  const searching = tab === SEARCH_TAB_ID;
  const trimmedQuery = query.trim();
  const undrawn = undrawnSettings(updateStatus, autoUpdate, rc);
  const hits = searching
    ? searchSettings(
        ADVANCED_SETTINGS.filter((s) => !undrawn.has(s.id)),
        query,
        ADVANCED_TABS,
      )
    : [];

  // The log is a button on every tab, not a setting row, but "log" is the first
  // thing someone typing into Search for it will try.
  const logHit = offersServerLog(query);
  const openLog = () => window.open("/log", "_blank", "noreferrer");

  let panel: ReactNode;
  if (searching) {
    const matched = new Set<string>(hits.map((h) => h.setting.id));
    // Cards in the order of their best hit; the rows inside a card keep the card's own order.
    const cards = cardsByBestHit(hits.map((h) => ({ setting: h.setting, rank: h.rank })));
    panel = (
      <div className="flex flex-col gap-4">
        <AdvancedSearchBox value={query} onChange={setQuery} inputRef={searchRef} />
        {trimmedQuery === "" ? (
          <p className="py-7 text-center text-footnote text-fg-muted">
            Type to search every Advanced setting.{" "}
            <kbd className="rounded border border-line-strong px-1.5 py-px font-mono text-caption1 text-fg">
              {searchShortcutLabel()}
            </kbd>{" "}
            brings you here from any tab.
          </p>
        ) : hits.length === 0 && !logHit ? (
          <p className="py-7 text-center text-footnote text-fg-muted">No setting matches “{trimmedQuery}”.</p>
        ) : (
          <>
            {hits.length > 0 && (
              <p className="text-caption1 text-fg-muted" aria-live="polite">
                {plural(hits.length, "setting")} {hits.length === 1 ? "matches" : "match"} “{trimmedQuery}”
              </p>
            )}
            {logHit && (
              <div className="su-card flex items-center justify-between gap-4 px-4 py-3">
                <div className="flex min-w-0 flex-col">
                  <span className="text-callout font-semibold text-fg">Server log</span>
                  <span className="text-caption1 text-fg-muted">
                    The raw log, for diagnosing a problem. Also the button at the top of every tab.
                  </span>
                </div>
                <Button variant="filled" size="small" onClick={openLog}>
                  <FileTextIcon className="size-3.5 text-gray-9" /> Open
                </Button>
              </div>
            )}
            {cards.map((c) => (
              <div key={c.key}>
                {bodies[c.key](
                  (id) => matched.has(id),
                  <>
                    <button
                      type="button"
                      onClick={() => goTo(c.tab)}
                      className="rounded-sm font-semibold text-fg hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus"
                    >
                      {tabName(c.tab)}
                    </button>
                    {c.name !== tabName(c.tab) && (
                      <>
                        {" "}
                        <span className="text-fg-subtle" aria-hidden="true">›</span> {c.name}
                      </>
                    )}
                  </>,
                )}
              </div>
            ))}
          </>
        )}
      </div>
    );
  } else {
    const cards = ADVANCED_CARDS.filter((c) => c.tab === tab);
    const draw = (c: (typeof cards)[number]) => (
      <div key={c.key}>{bodies[c.key](SHOW_ALL, c.name, CARD_FLASH_IDS[c.key])}</div>
    );
    // Each column stacks on its own, so a tall card does not leave a gap under its neighbour.
    panel =
      cards.length > 1 ? (
        <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-6">{cards.filter((_, i) => i % 2 === 0).map(draw)}</div>
          <div className="flex min-w-0 flex-col gap-6">{cards.filter((_, i) => i % 2 === 1).map(draw)}</div>
        </div>
      ) : (
        cards.map(draw)
      );
  }

  return (
    <div className="flex flex-col gap-4 pt-5 max-sm:pt-4 pb-[50vh] max-sm:pb-24">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-title3 font-semibold text-fg">Advanced</h1>
        {/* Opens the raw server log in a new tab. */}
        <Button variant="transparent" onClick={openLog} className="border border-line-strong">
          <FileTextIcon className="size-4 text-fg-muted" /> Server log
        </Button>
      </div>

      {justUpdated ? <JustUpdatedBanner updateStatus={updateStatus} justUpdated={justUpdated} onDismiss={onDismissJustUpdated} /> : null}

      <AdvancedTabBar tab={tab} onSelect={goTo} onMove={(next) => goTo(next, false)} signals={signals} />

      <div role="tabpanel" id={ADVANCED_PANEL_ID} aria-labelledby={tabButtonId(tab)} className="flex flex-col gap-6">
        {panel}
      </div>

    </div>
  );
}
