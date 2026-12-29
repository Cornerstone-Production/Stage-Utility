import type { ReleaseSection } from "../services/update/release-notes.js";
// state.ts — StageState and the settings that shape it.
//
// The single object every display and panel renders from, and the operator
// settings that feed it.
//
// Split out of stage.ts, which had grown to 1,509 lines. Every name is still
// re-exported from stage.ts, so no import anywhere had to change.

import type { BaptismAutoStart } from "./baptism.js";
import type { ServerIdentity } from "./kiosk.js";
import type { PlanSwitcherMode, Slot } from "./pco.js";
import type { SidebarArrangement } from "../services/sidebar-arrangement.js";
import type { Output, ResolvedOutput, SlotsLayout, View } from "./views.js";

/**
 * A count of the saves of each list a browser edits in place and the server also
 * broadcasts: the sidebar arrangement, and the context bar's two sets (one count
 * for both). The answer to a save and its broadcast carry the same numbers, so a
 * browser holding the answer to its own save can tell that save's echo, however
 * late, from another browser's later change, which carries a higher number. By
 * value the two can be the same list.
 *
 * Counted per server run, not stored: a stored count would go back with a restored
 * backup, and a browser holding a higher one would then refuse every change until
 * the count caught up. `boot` is new on every start, and a different `boot` is
 * always newer.
 */
export interface ListRevisions {
  boot: string;
  sidebar: number;
  bar: number;
}

/** The followed plan auto mode is holding while Planning Center reports it live. */
export interface RolloverHeld {
  planId: string;
  planTitle: string | null;
  planDates: string | null;
  /** The plan's planned service end, ISO. */
  endsAt: string;
}

/**
 * A board a change could not read, and what it shows instead: the layout a
 * save, revert or promote just left it with (`saved`), the rows it already had
 * for the plan followed (`kept`), or nothing until it is read again
 * (`nothing`: what it had was another plan's).
 */
export interface UnreadBoard {
  name: string;
  why: string;
  shows: "saved" | "kept" | "nothing";
}

export interface StageState {
  serviceTypeId: string | null;
  serviceTypeName: string | null;
  planMode: "auto" | "manual";
  planId: string | null;
  planTitle: string | null;
  planSeriesTitle: string | null;
  /** The plan's own date label from Planning Center ("August 3, 2026"), so the
   *  active plan can be told apart from next week's. */
  planDates: string | null;

  // ── Views/Outputs model (canonical) ──────────────────────────────────
  /** All content definitions. */
  views: View[];
  /** All physical screens and their routing. */
  outputs: Output[];
  /** Resolved slots keyed by View id (for slots-kind Views). Drives both the
   *  kiosk (via the output's routed view) and the settings editor/preview. */
  slotsByView: Record<string, Slot[]>;
  /** Context-bar item ids in display order. Empty = the renderer's default. */
  barItems: string[];
  /** The phone's own context-bar set. Empty = follow `barItems`. See
   *  bar-config-store.ts for why empty means inherit rather than "show nothing". */
  barMobileItems: string[];
  /** How the sidebar is arranged. Empty sections = the default; see
   *  sidebar-arrangement.ts, which draws it. */
  sidebar: SidebarArrangement;
  /** Which save of the sidebar and of the context bar this state carries. See
   *  ListRevisions. */
  listRevisions: ListRevisions;
  /** Colours the operator has kept, newest first. Global, like the bar: the same
   *  person mixes a colour on a laptop and reaches for it on a tablet. */
  savedColors: string[];
  /** Content of notes/checklist objects, keyed by layout object id. The layout
   *  holds the design; this holds what the operator typed into it. */
  notesByObject: Record<string, { text?: string; items?: { id: string; text: string; done: boolean }[] }>;
  /** Resolved slots for every slots widget, keyed by the layout object's id: the
   *  board the widget points at. */
  slotsByLayoutObject: Record<string, Slot[]>;
  /** Charger alignment per slots View: its display width with its board's column
   *  width. Null (or absent) when either half is unset — columns share width. */
  slotsLayoutByView: Record<string, SlotsLayout | null>;
  /** The same per slots widget, keyed by layout object id. */
  slotsLayoutByLayoutObject: Record<string, SlotsLayout | null>;
  /** Per-output render descriptor (output id → routed view's kind/ndi/name). */
  resolvedByOutput: Record<string, ResolvedOutput>;

  // ── Compat shim (computed from outputs + views) ──────────────────────

  pcoConfigured: boolean;
  lastRefreshedAt: string | null;
  remoteUrl: string | null;
  /** Raw LAN IP URL (http://<ip>:<port>) for the Companion panel; Companion can't
   *  resolve DNS, so this is shown regardless of publicUrl. */
  lanUrl: string | null;
  showQr: boolean;
  /** Answer kiosk devices looking for a server. Off until switched on, so a test
   *  instance on the same LAN cannot claim a screen meant for the real one. */
  kioskDiscovery: boolean;
  /** The id screens bind to, and what discovery has found about it. */
  serverIdentity: ServerIdentity;
  /** Mac output helpers and Windows kiosks follow this server's version on their
   *  own. See machine-updates.ts. */
  autoUpdateMachines: boolean;
  /** Auto mode holding the followed plan past its planned end (and the hour's grace)
   *  because Planning Center still reports it live: nothing time-based moves off a live
   *  service, so Home says so instead. Null while nothing is held. `endsAt` is the
   *  planned end (ISO); how long ago that was is the reader's to work out. */
  rolloverHeld: RolloverHeld | null;
  /** Allowlisted service type IDs for auto mode. Empty array = all allowed. */
  allowedServiceTypeIds: string[];
  /** How the slot editor's plan switcher steps. Editor-only — it never changes
   *  which plan the screens follow. */
  planSwitcherMode: PlanSwitcherMode;
  /** Plan-note categories/teams feeding the pre-service checklist (names). */
  checklistNoteCategories: string[];
  checklistNoteTeams: string[];
  /** Customizable brand name shown in the sidebar header and on the kiosk. */
  appName: string;
  /** Themeable brand accent (#rrggbb), or null to use the built-in default. */
  accentColor: string | null;
  /** Customizable brand logo as a data URL (PNG/JPG/SVG/WebP), or null. */
  appLogo: string | null;
  /** Recolor a single-color logo to match the theme. */
  appLogoMonochrome: boolean;
  /** Image centered in empty slots on the kiosk (recolored to the kiosk gray). */
  emptySlotLogo: string | null;
  /** Avatar shown for matched people with no PCO photo (recolored like a silhouette);
   *  null = use the built-in person icon. */
  defaultAvatar: string | null;
  /** The custom tab and home-screen icon, as the stored 192 px image the tab uses and
   *  the previews draw, or null when none is set (the tab then follows the logo and
   *  phones keep the built-in icon). The other sizes are served by the server, never
   *  sent here. */
  appIcon192: string | null;
  /** The same icon drawn for Android's adaptive masks, with its art inside the safe zone. */
  appIconMaskable: string | null;
  /** `#rrggbb` behind the home-screen icon's art: phones fill transparency with black. */
  appIconBackground: string;
  /** The browser tab's background: `#rrggbb`, or "none" for the logo alone on the tab strip. */
  appIconTabBackground: string;
  /** The colour the stored icon PNGs were drawn in. Not `appIconBackground` only after that colour was
   *  saved alone as a page closed: Branding redraws the images when it sees the two differ. */
  appIconDrawnBackground: string;
  /** The icon's square art, transparent where the upload was: the stored image the
   *  tab icon is drawn from (in the browser, in the ink the tab needs). Null with no custom icon. */
  appIconArt: string | null;
  /** Show NDI-related controls in settings (off by default; native client only). */
  ndiEnabled: boolean;
  /** Public base URL (DNS) for the connect QR + display links; null = LAN IP. */
  publicUrl: string | null;
  /** Icon tint per display id or tool path (e.g. "display-1", "/baptism"), as
   *  "#rrggbb". One map covers the screen cards, the Connect tool cards and the
   *  picker tiles, so a color set anywhere shows everywhere that item appears. */
  iconColors?: Record<string, string>;
  /** Icon GLYPH per display id or tool path, as a name from the curated set in
   *  `renderer/components/icon-set.ts`. Same keys as `iconColors`, for the same
   *  reason: the icon belongs to the thing, not to the screen it is drawn on.
   *  Absent, or a name this build does not know, falls back to the built-in icon
   *  for that item — a set trimmed in a later release must not blank an icon. */
  iconGlyphs?: Record<string, string>;
  /** User-assigned caption colors, keyed by ProdCom channel label. */
  captionChannelColors: Record<string, string>;
  /** When true, a channel with no custom pick above uses ProdCom's own colour
   *  for it instead of the distinct auto colour. Off by default: ProdCom 2.3.2
   *  repeats colours across channels (five share one hex, six share another),
   *  so the distinct auto colour is the more useful default. */
  followProdcomColors: boolean;
  /** Live battery bays from any Shure SBC charger connections. */
  chargerBays: ChargerBayDTO[];
  /** Automatic-update schedule (in-app self-update). */
  autoUpdate: AutoUpdateSettings;
  /** The next scheduled automatic-update time in the coming week that falls inside a
   *  service window, and when that window closes (epoch ms): the update waits for the
   *  close. Null when none does, or updates are manual. Absent from an older server. */
  autoUpdateWindow?: { at: number; until: number } | null;
  reconnectSchedule: ReconnectSchedule;
  /** Attendance ramp/taper capture windows (Advanced tab). */
  taperWindow: TaperWindow;
  /** IANA zone the server makes wall-clock decisions in, or null to follow its
   *  own clock. See `hostTimezone` for what that clock currently reads. */
  timezone: string | null;
  /** How every clock in the app renders a time of day. Display only — see
   *  `timezone` for the zone the server actually reasons in. */
  hourCycle: "12h" | "24h";
  /** The zone the SERVER's clock is set to — shown so an operator can see when it
   *  is UTC (the default on most servers) and override it. */
  hostTimezone: string;
  /** Keyword auto-start for the baptism timer (see BaptismAutoStart). */
  baptismAutoStart?: BaptismAutoStart;
  /** Operator dismissed the first-run "Getting started" checklist (machine-wide). */
  onboardingDismissed: boolean;
}

/** One battery bay of a Shure SBC charger (derived from charger-kind devices). */
export interface ChargerBayDTO {
  /** Stable id = the namespaced device channelId (connectionId::bay). */
  id: string;
  /** Charger connection id (the part before "::"). */
  connectionId: string;
  /** 1-based bay number within its charger. */
  bay: number;
  /** 1-based index of this charger among charger connections (for default labels). */
  chargerIndex: number;
  /** The charger connection's user-set name (e.g. "SBC-220-03"), for unambiguous
   *  bay labels that map to the physical unit. Null if not resolvable. */
  connectionName: string | null;
  /** Device-reported battery/bay name, if any. */
  name: string | null;
  /** A battery is docked in the bay. */
  online: boolean;
  battery: number | null;
  charging: boolean | null;
  cycles: number | null;
  health: number | null;
  tempC: number | null;
  /** Minutes until this pack is charged. Null on a bay that is full, empty or
   *  faulted — the charger answers "not applicable", and a zero would read as
   *  "ready now". */
  timeToFullMinutes: number | null;
  /** A short operator-readable fault, e.g. "Error 007". A faulted bay still
   *  reports its battery as DOCKED, so without this it renders as an ordinary
   *  occupied bay with every figure dashed out. */
  fault: string | null;
  /** The charger is in storage mode: it charges to about 40% and stops. */
  storageMode: boolean | null;
}

/** Scheduled auto-update config. When enabled, the server applies an available
 *  update during the weekly window (skipping while a PCO service is live). */
/**
 * How updates are applied.
 *   manual       — operator checks, applies and restarts by hand
 *   auto-install — apply automatically in the window, but WAIT for an operator
 *                  to restart (the new build sits ready; nothing interrupts)
 *   auto-full    — apply and restart in the window (the original behavior)
 */
export const UPDATE_MODES = ["manual", "auto-install", "auto-full"] as const;
export type UpdateMode = (typeof UPDATE_MODES)[number];

export function isUpdateMode(v: unknown): v is UpdateMode {
  return typeof v === "string" && (UPDATE_MODES as readonly string[]).includes(v);
}

export interface AutoUpdateSettings {
  mode: UpdateMode;
  /** @deprecated Pre-mode boolean, read once to migrate. true -> auto-full. */
  enabled?: boolean;
  /** Day of week 0–6 (Sun–Sat), or null for any day. */
  dayOfWeek: number | null;
  /** Hour of day 0–23 (local time) the update window opens. */
  hour: number;
}

/** Minutes to keep sampling attendance/occupancy around a service so the graphs
 *  show the room filling before and emptying after (Advanced tab). 0 = off. */
export interface TaperWindow {
  /** Sample the arrival ramp this many minutes before the service start. */
  preMin: number;
  /** Keep sampling the emptying room this many minutes after the service ends. */
  postMin: number;
}

/** Tunables for time-aware integration reconnects (Advanced tab). */
export interface ReconnectSchedule {
  /** When on, reconnect cadence follows PCO rehearsal/service times. */
  enabled: boolean;
  /** Ramp up this many minutes before a rehearsal/service start. */
  leadMin: number;
  /** Stay active this many minutes after a service ends. */
  tailMin: number;
  /** Max minutes between retries when far from any service. */
  dormantMin: number;
}

/** In-app update status (git-based), surfaced in the Advanced tab. */
export interface UpdateStatus {
  /** False when this isn't a git checkout (or git is unavailable) — update via CLI. */
  isGitRepo: boolean;
  /**
   * Whether in-app updates work here at all.
   *
   * NOT the same as `isGitRepo`. A Homebrew or tarball install is not a
   * checkout and updates perfectly well through its own strategy; gating the UI
   * on `isGitRepo` told those installs to update from the command line while a
   * working updater sat behind the message. When false, `updateBlockedReason`
   * says why.
   */
  canUpdate?: boolean;
  /** Why in-app updates are unavailable, when `canUpdate` is false. */
  updateBlockedReason?: string | null;
  /**
   * Whether anything will start the server again after it deliberately exits.
   *
   * False on a checkout somebody runs by hand, which has no service manager
   * behind it. Every "restart" in this app is really `exit(0)` plus a supervisor
   * — so where there is no supervisor, restarting a config restore, a recall, an
   * update or the Restart button shuts the server OFF. Surfaced so the UI can
   * say that in the confirm dialog rather than promising a restart it cannot
   * deliver. See main/services/update/relaunch.ts.
   */
  selfRecovers?: boolean;
  /** Present, and false, where an update restarts the server itself (Homebrew), so the restart cannot be held. */
  canDeferRestart?: false;
  /**
   * Present only on the reply to a restart request, and only when this server
   * could not arrange its own relaunch (macOS launchd: no known job to
   * kickstart). The exit still happens, and launchd may leave the server
   * stopped, so the UI says so before it goes.
   */
  relaunchFailure?: string;
  branch: string | null;
  /**
   * Where `branch` came from. A packaged install has no branch to read, so the
   * track is derived — from the Homebrew formula, or inferred from whether the
   * version is a prerelease. Surfaced so the UI need not present a derived
   * answer as though it were read from a checkout, and so a wrong one is
   * visible rather than silent.
   */
  trackSource?: "git" | "formula" | "recorded" | "version" | "unknown";
  /** Selectable update tracks (git branches) the operator can switch between. */
  tracks: string[];
  /** The version this process is running (package.json or VERSION as it was at start-up). */
  version: string;
  /** Short SHA + ISO commit date of the running checkout. */
  currentSha: string | null;
  currentDate: string | null;
  /** Commits between here and the release we should be running. */
  behind: number;
  /** The release tag this checkout is on, or null when it predates every tag. */
  currentTag?: string | null;
  /** The newest release tag on this track — what an update would move to. */
  targetTag?: string | null;
  /** How many releases newer than `currentTag` exist on this track. */
  releasesBehind?: number;
  /** Commits on the branch past `targetTag`: merged but not yet released,
   *  because CI is still running or has failed. Surfaced so a track stalled on a
   *  red build reads as "waiting to be released" rather than "updates broken". */
  unreleasedCommits?: number;
  /** False when the track has no tags and the updater is following the tip. */
  tagBased?: boolean;
  /** A checkout with commits on top of `targetTag`, the newest release, and no newer
   *  release yet: newer than the latest release, it updates at the next one. */
  aheadOfRelease?: boolean;
  /**
   * A release that exists but cannot be installed here YET — the archives are
   * still uploading, or the Homebrew tap has not been regenerated.
   *
   * The packaged counterpart of `unreleasedCommits`. Without it that window
   * reads as "up to date", which is indistinguishable from a release build that
   * failed and is never coming.
   */
  awaitingPackage?: string | null;
  /** How many of those an operator would notice — see summarizeChangelog. The
   *  release workflow's own version bump trails every merge, so this is 0 far more
   *  often than `behind` is, and it is what the "update available" banner reads. */
  behindUserFacing?: number;
  latestSha: string | null;
  latestDate: string | null;
  /** Commit subjects between current and latest (newest first), capped. */
  changelog: string[];
  /** The same changes, grouped. Empty on a git checkout, whose changelog is
   *  commit subjects and has no sections to preserve. */
  changelogSections?: ReleaseSection[];
  /** The prose the newest release opens with, above its first heading — the
   *  sentence no commit range could produce. Null when there is none. */
  changelogIntro?: string | null;
  lastCheckedAt: string | null;
  /** "idle" normally; "checking" during a fetch; "updating" while the script runs. */
  phase: "idle" | "checking" | "updating";
  /** Sub-phase while `phase==="updating"`, for the progress bar. Null otherwise. */
  step: "pull" | "install" | "build" | "restarting" | null;
  /** Taking the pages the release was built with, in place of a build. Beside step "pull",
   *  never a step of its own: a page from an earlier version, still open in a browser,
   *  draws the steps it knows and fails on any other. */
  pages?: true;
  /** A build has been installed but the process is still running the old code —
   *  set by an auto-install update that deferred its restart. */
  restartPending: boolean;
  /** Outcome of the most recent apply (read from the updater's result file). */
  /** `unchanged`: the run finished with nothing to install (a checkout already past the newest release).
   *  `untried`: the run failed before it tried anything against the release (a packaged
   *  install's download or tap refresh failed, or the tap had nothing newer): not a failed
   *  release, so not held. */
  lastResult: { ok: boolean; finishedAt: string; log: string | null; unchanged?: true; untried?: true } | null;
  /** On any install kind, when the last update this server started failed: the release it
   *  was for, when it failed (`lastResult` has why), and whether the operator
   *  dismissed the notice. The schedule does not apply that release again; only the
   *  operator does. Absent otherwise. */
  failedUpdate?: {
    tag: string;
    failedAt: string;
    dismissed: boolean;
    /** The run left no result of its own (the server or the machine stopped before it
     *  reported): it did not finish. `failedAt` is then when it started. */
    unfinished?: true;
    /** The server restarted onto that release's code while its build had not
     *  finished (build/.built-rev does not name the commit it runs): these pages
     *  are still the build of `pagesFrom`, the release it updated from (null when
     *  that is not known). `unsure`: the build record could not be read, so the pages
     *  only may be. Not dismissible. */
    halfInstalled?: { pagesFrom: string | null; unsure?: true };
  };
  /** The newest tag on the track, newer than what runs, that GitHub lists no
   *  published release for (looked up by its tag when the list's page does not
   *  show it). Not offered; the panel names it. Absent otherwise. */
  unpublishedTag?: string;
  /** Why the schedule will not apply the release on offer, when it will not
   *  (Updater.autoApplyRefusal): the one fact the auto-apply gate reads. Absent when
   *  it may. The operator's Update now and Try again are never held by it. */
  autoApplyBlocked?: AutoApplyBlocked;
  /** The last update check could not be completed: a fetch of the tags, a read of
   *  GitHub's releases (the list, or one release by its tag), or anything else the
   *  check threw. While it is set nothing the check has not confirmed is offered, and
   *  the schedule applies nothing: the one fact the auto-apply gate reads.
   *  `lastCompleteAt` is when a check last completed, null when none has since the
   *  server started. Absent otherwise. */
  checkIncomplete?: {
    since: string;
    lastCompleteAt: string | null;
    /** Why, as the panel words it: from GitHub, no answer in time or no connection,
     *  an error status (`status`, the code alone), a rate limit, or an answer that is
     *  not what was asked for; the fetch of the tags, or listing them; or the check
     *  failing otherwise. */
    cause: "no-answer" | "error" | "rate-limit" | "unreadable" | "fetch" | "tags" | "check";
    status?: number;
  };
  /** Non-null when the last check failed (e.g. no network). */
  error: string | null;
}

/** Why automatic updates wait (UpdateStatus.autoApplyBlocked). `failed`: the release on
 *  offer failed or did not finish here; `restart`: it installed here and waits for its
 *  restart; `check`: the last check could not be completed;
 *  `record`: the record of past updates was found corrupt and set aside; `setaside`: it
 *  is missing, and only a copy set aside as corrupt is left; `unreadable`
 *  and `unwritable`: it cannot be read, or written, at all (permissions, the disk; its
 *  `file` and the OS `error`), which refuses Update now and Try again too; `orphan`:
 *  the last update's result names no release; `build`: whether the last build finished
 *  cannot be read. */
export interface AutoApplyBlocked {
  why: "failed" | "restart" | "check" | "record" | "setaside" | "unreadable" | "unwritable" | "orphan" | "build";
  /** The release, for `failed` and `restart`. */
  tag?: string;
  /** For `unreadable` and `unwritable`: the file's name in the data folder, and the OS
   *  error's code and short text (`EACCES: permission denied`). */
  file?: string;
  error?: string;
}
