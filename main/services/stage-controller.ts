// Single source of truth for all stage state.
// Every mutating method ends with broadcast("stage:state-changed").

import { pcoId } from "./pco-path.js";
import { Refused } from "./refused.js";
import { LayoutNameRefused } from "./servicecue-slug.js";
import { cloneLayoutWithMap, defaultCustomLayout, defaultViewName } from "./layout-clone.js";
import {
  effectiveSlotsLayout,
  forEachSlotsGrid,
  gridBoardId,
  gridDisplayWidthIn,
  hasLegacyGridFields,
  migrateBoards,
  pointedGrid,
  positiveOrNull,
  viewBoardId,
  repointBoards,
} from "./slot-boards.js";
import { fitColumnWidth, isSavedLayout, MAX_BOARD_NAME, MAX_COLUMN_WIDTH_IN, readableSlots } from "./slot-shape.js";
import { copyName, isOneLine, isRecord } from "../types/is-record.js";
import { checkBoards, noCapsuleSlots } from "./board-check.js";
import { keepUnreadableObjects, mapLayoutObjects, walkLayoutObjects } from "./layout-walk.js";
import type { OwnedBy } from "../types/automation.js";
import { migrateSurfaces, migrationLog } from "./surface-migration.js";
import { asMigratedConsole, findLeftoverCopy, planScreenRoles } from "./screen-role-migration.js";
import { migrateReservedSlugs, slugMigrationLog } from "./slug-migration.js";
import { getUserDataPath } from "./app-paths.js";
import { adoptLegacyStoreFiles } from "./store-file-adoption.js";
import { migrateNeverChosenDefaults, countNeverChosen, migrateCardHairline, countFaintHairlines } from "./never-chosen-defaults.js";
import { liveRulesDeps, runActionButtonMigration } from "./action-button-migration.js";
import { seedHomeView, screensListViews, HOME_VIEW_ID } from "./home-view.js";
import { messagingStore } from "./messaging-store.js";
import { notesStore, type NotesContent } from "./notes-store.js";
import { checklistTicksStore } from "./checklist-ticks-store.js";
import { lastRoster } from "./last-roster.js";
import {
  planChecklistItems,
  selectNotes,
  type PlanChecklistDTO,
} from "./plan-note-checklist.js";
import { barConfigStore } from "./bar-config-store.js";
import { sidebarConfigStore } from "./sidebar-config-store.js";
import { keepKnownConsoles, resolveSidebar, sidebarConsolesOf, type SidebarArrangement } from "./sidebar-arrangement.js";
import { savedColorsStore } from "./saved-colors-store.js";
import { historyMilestonesStore } from "./history-milestones-store.js";
import { isDisplayKind, layoutRevOf, screenIsControlSurface, screenName, screensShowing, viewIsConsole, viewSurface, viewShownInSidebar, viewCanBeControlSurface, MAX_VIEW_NAME, type CreateScreenInput, type ViewSurface } from "../types/views.js";
import { isSafeKey } from "./safe-key.js";
import {
  CAPTION_COLOR,
  ICON_COLOR,
  ICON_GLYPH,
  MAX_SERVICE_TYPE_ID,
  MAX_SERVICE_TYPE_IDS,
  MAX_TESTIMONY_KEYWORD,
  PCO_REFRESH_MIN,
  RECONNECT_RANGES,
  TAPER_RANGES,
  clampAutoUpdateDay,
  clampAutoUpdateHour,
  clampFields,
  isHttpBaseUrl,
  isIconKey,
  normalizeBaseUrl,
  normalizeCaptionColor,
} from "./settings-rules.js";
import { plural } from "./plural.js";
import { createHash, randomUUID } from "crypto";
import { scrub, scrubCause, scrubError } from "./scrub.js";
import { logUpdateEvent } from "./update-log.js";
import { autoApplyWaitSentence } from "./update/availability.js";
import type { AutoApplyBlocked } from "../types/state.js";
import { appTimeZone, clockWithDayOf, hostTimeZone, isValidTimeZone, setAppTimeZone, startOfZonedDay, zonedDateKey, zonedParts } from "./app-timezone.js";
import { buildGrid, gridWindow, monthAnchor } from "./calendar-grid.js";
import { errorMessage } from "./errors.js";
import { replyMessage } from "./reply-error.js";
import { leftPlanService, serviceRunning, shouldRecordLive, type LeftPlanService } from "./live-service-gate.js";
import { isStringList } from "../types/is-record.js";
import { PCO_FAILURE_HOLD_MS, PcoReadCache } from "./pco-read-cache.js";
import {
  admitsType,
  incompleteOf,
  isDefaultRundownPlan,
  planWindow,
  sortUpcoming,
  switcherTypes,
  toUpcoming,
  UPCOMING_CACHE_MS,
  UPCOMING_PARTIAL_CACHE_MS,
  type UpcomingList,
} from "./upcoming-plans.js";
import { pcoCalendarService } from "./pco-calendar-service.js";
import type {
  CalendarGrid,
  CalendarSelection,
  CalendarSourceDTO,
  CalendarTagDTO,
} from "../types/calendar.js";

import type { PlanSwitcherMode, UpcomingPlan, UpcomingPlansDTO } from "../types/pco.js";
import type { AutoUpdateSettings, ChargerBayDTO, DisplayInfo, LayoutDTO, LayoutObject, Output, PcoAttachmentDTO, LiveReadFor, PcoLiveDTO, PlanDTO, PlanLive, PlanItemDTO, PlanItemsDTO, ReconnectSchedule, ResolvedOutput, ServiceCueConfig, ServiceCueLayout, ServiceCueRundownDTO, ServiceTypeDTO, Slot, SlotBoardDTO, SlotDevice, SlotBoardMeta, SlotBoardShownOn, BoardCheckDTO, SlotPreset, SlotsLayout, SlotsPreviewDTO, SlotsPreviewTarget, SlotsScope, SlotTargetsDTO, ViewSlotsLayout, StageState, UnreadBoard, RolloverHeld, BaptismAutoStart, TaperWindow, TeamMemberDTO, TeamPositionDTO, TypedTeamPositionDTO, AllTeamPositionsDTO, View, ViewKind } from "../types/stage.js";
import { isReadFor } from "../types/live.js";
import { CHARGER_BAYS_CHANNEL, WIRELESS_STATUS_CHANNEL, type DeviceStatus } from "../types/devices.js";
import { broadcast, channelHasSubscribers, channelInDemand } from "./broadcaster.js";
import { type PcoAccount, PcoNotFoundError, pcoHttp } from "./pco-http.js";
import { pcoLive } from "./pco-live.js";
import { pcoServicesApi } from "./pco-services-api.js";
import { presetsStore } from "./presets-store.js";
import { PrepTagBook } from "./pco-prep-tags.js";
import { notesForPins, resolveSlots, stripResolvedFields, unrosteredPersonIds, type AvatarFit } from "./slot-resolver.js";
import { RepeatLog } from "./repeat-log.js";
import type { ServiceActivity } from "./service-activity.js";
import { PersonDirectory } from "./person-directory.js";
import { iconBackgrounds, iconToSettings, type AppIconInput } from "./app-icon.js";
import { DEFAULT_ICON_BACKGROUND, NO_TAB_BACKGROUND } from "./install-metadata.js";
import { externalizeBrandingImages, migrateInlineBrandingImages } from "./branding-image-store.js";
import { settingsStore, DEFAULT_TAPER_WINDOW, type SettingsData } from "./settings-store.js";
import { slotsStore, describeSlotsTarget, type SlotsOverride, type SlotsTarget, type SlotsWrite, type SlotsWritten } from "./slots-store.js";
import { viewsStore } from "./views-store.js";
import { serviceCueLayoutsStore } from "./servicecue-layouts-store.js";
import { readableConfig, serviceCueConfigStore } from "./servicecue-config-store.js";
import { serviceWindow, DEFAULT_RECONNECT_SCHEDULE } from "./service-window.js";
import { autoApplyDecision, migrateAutoUpdate, scheduledTimesThisWeek, type AutoApplyDecision } from "./auto-apply-gate.js";
import { CANNOT_DEFER_RESTART, updater } from "./updater.js";
import { announceIfNew } from "./update/announce.js";
import { validateSlug } from "./reserved-slugs.js";
import { WriteQueue } from "./write-queue.js";
import { cleanRoles, RolesRefused, rolesRefusal, serviceCueRolesStore, seedRoles } from "./servicecue-roles-store.js";
import type { CategoryRole } from "../types/servicecue-roles.js";
import type { DuplicateCheck } from "../types/kiosk.js";
import { recheckServerId } from "./kiosk-responder.js";
import { DEFAULT_BAPTISM_AUTO_START, readBaptismAutoStart } from "./baptism-autostart.js";
import { sameDuplicateCheck } from "./kiosk-duplicate-check.js";
import { clampTextSize, isStorableTextSize, MAX_TEXT_SIZE, MIN_TEXT_SIZE } from "../types/text-size.js";
import { isVideoQuality, VIDEO_QUALITIES } from "../types/video.js";
import { DEFAULT_VIDEO_MODE, isRotation, isVideoMode, ROTATIONS, VIDEO_MODES } from "../types/output-format.js";
import { armInterval, cleared } from "./timers.js";

/** How long an unknown service state holds a restart or update: from boot, or from the
 *  last time the state was known, whichever is later. Past it, unknown is not live. */
export const UNKNOWN_HOLD_MS = 30 * 60_000;

/** The update lock's reason while the service state is not known. Worded to read in
 *  "Restarting would interrupt: …" and "Locked — …" alike. Here rather than in
 *  service-activity.ts, which imports this module. */
export const STATE_UNKNOWN = "A PCO service, if one is live (Planning Center's service times or live state have not been read since the server started, or a read of them is failing)";

const PRIMARY_DISPLAY_ID = "display-1";

interface ScanOptions {
  surfaceHold?: boolean;
  turn?: number;
  /** For the rollover, the start's refresh and its retries, never the hourly one: the
   *  operator's last choice when it was first due. A plan chosen since stays, even by
   *  a pick that began first and landed after. */
  keepSince?: number;
}

/** How a scan ended, as the scan says it: what is followed after it may be another's
 *  doing. `failed` is why it is unread, or what failed once Planning Center had answered. */
interface ScanEnd {
  end: "chosen" | "empty" | "held" | "dropped" | "unread";
  failed?: { err: unknown };
}

/** What took a turn at deciding the plan followed (see StageController.planTurns), as the log says it. */
type PlanTurnKind = "scan" | "pick" | "service type" | "mode change";
const PLAN_TURN_SAID: Record<PlanTurnKind, string> = {
  scan: "a newer scan",
  pick: "a plan picked by hand",
  "service type": "a service type chosen by hand",
  "mode change": "a plan mode change",
};

/** The fields that name a plan, as no plan. Every path that clears the plan
 *  writes all four, in memory and to settings.json: one left behind is the old
 *  plan's dates shown under "No plan selected", and restored at the next boot. */
const NO_PLAN = { planId: null, planTitle: null, planSeriesTitle: null, planDates: null } as const;
/** The service type and plan the screens follow, as one pair (StageController.follow). */
type FollowedPair = { serviceTypeId: string | null; planId: string | null };
/** One key's read in a guarded load (StageController.whileFollowed): its value, or why it failed. */
type KeyRead<T> = { value: T } | { err: unknown };
const keyRead = <T>(read: Promise<T>): Promise<KeyRead<T>> => read.then((value) => ({ value }), (err: unknown) => ({ err }));
/** The upcoming list's keys in the controller's read cache: each window and allowlist's
 *  entry, and the last good list, whatever window it was read for. */
const UPCOMING_LIST = "upcoming-list";
/** Where the switcher's last good list of one account is kept. Not `upcoming-list:`, the
 *  prefix of its read keys, which a held failure's cleanup matches. */
export const upcomingKept = (appId: string): string => `${UPCOMING_LIST}@${appId}`;
/** The upcoming list could not be read from Planning Center: an answer, held and said,
 *  where any other throw is a bug. */
class UpcomingUnavailable extends Error {}

/**
 * The embedded-view font size that shipped as the palette default, and the one
 * that replaced it.
 *
 * `OLD` rendered at ~32px on a 1080-tall screen where the ServiceCue page renders
 * at ~17px, so an embed came out at nearly double the page and showed a third of
 * the rundown. Changing the palette default fixed new objects and did nothing for
 * existing ones: the value is written into the object when it is placed, so
 * `style.fontSize ?? DEFAULT` never falls through for anything already saved.
 *
 * Kept as literals rather than imported from the renderer's registry: this is a
 * migration, and it must keep meaning "whatever the bad default WAS" even after
 * the registry moves on again.
 */
const EMBED_FONT_OLD_DEFAULT = 0.03;
const EMBED_FONT_NEW_DEFAULT = 0.016;

/**
 * Retune embedded-view objects still carrying the old default font size.
 *
 * Only an EXACT match is touched. Anything else is a size somebody chose, and
 * this must not overwrite an operator's work — if a display has been deliberately
 * set large for a room, it stays large. An exact 0.03 is the value the palette
 * wrote, not a decision: the field renders identically at 0.0299 or 0.0301, so
 * nobody arrives at exactly the default by taste.
 *
 * Idempotent, because it runs on every load: once rewritten the value no longer
 * matches, so the second pass changes nothing and saves nothing.
 */
export function retuneEmbedFontSize(views: View[]): { views: View[]; changed: number } {
  let changed = 0;
  const next = views.map((v) => {
    if (!v.layout?.objects?.length) return v;
    // Containers nest, and an embed inside one is just as wrong as a top-level
    // one — the walk is the whole reason this is not a flat filter.
    const objects = mapLayoutObjects(v.layout.objects, (o) => {
      if (o.config.type !== "view-embed" || o.style?.fontSize !== EMBED_FONT_OLD_DEFAULT) return o;
      changed++;
      return { ...o, style: { ...o.style, fontSize: EMBED_FONT_NEW_DEFAULT } };
    });
    if (objects === v.layout.objects) return v;
    return { ...v, layout: { ...v.layout, objects } };
  });
  if (changed > 0) {
    console.log(
      `[stage-controller] retuned ${scrub(changed)} embedded view(s) from the old ${scrub(EMBED_FONT_OLD_DEFAULT)} font size to ${scrub(EMBED_FONT_NEW_DEFAULT)}`,
    );
  }
  return { views: next, changed };
}

// Coalescing window (ms) for live device-status updates. Wireless metering arrives
// ~1/sec per channel; we collapse bursts into one re-resolve+broadcast per window
// so the event loop isn't saturated, while keeping the RF bars visually live.
const DEVICE_STATUS_FLUSH_MS = 150;

/**
 * How often the roster is re-pulled while a service window is open.
 *
 * A roster change is a human editing a plan in Planning Center — a substitution
 * typed in minutes before doors, at worst. One minute is under the granularity at
 * which those edits actually happen, so it turns "up to two hours behind" into
 * "about a minute behind" and there is nothing to gain from going tighter.
 *
 * The cost is one request per tick against an API that allows roughly 100 per 20
 * seconds: about 240 requests across a default four-hour window, a few hundred a
 * week, and none at all outside a window. Faster would buy no freshness a person
 * could produce.
 *
 * Independent of the cache TTL in either direction: the tick invalidates the
 * roster entry before reading (`fresh: true`), so this cadence is exactly this
 * number and does not become an accident of whatever TTL a later release picks.
 */
export const ROSTER_WINDOW_INTERVAL_MS = 60_000;

/**
 * A layout save was built on a revision someone else has already replaced.
 *
 * Its own type so the route can answer 409 rather than a generic 500: this is not
 * a failure, it is two people editing the same view, and the caller has a real
 * choice to make between reloading and overwriting.
 */
/**
 * A slots request named something that is not there, or a board that is not the
 * one it says it is.
 *
 * Its own type, carrying the status it deserves, so the routes can answer 404 or
 * 400 for exactly these and let everything else surface as a 500. The revert and
 * promote routes used to wrap their whole call in `catch → 404`, so a store
 * write failing mid-way — a full disk, a TypeError — read to the operator as
 * "there was nothing to revert" and the real fault never reached the log.
 */
/** A short content hash of a board's saved rows at one target (null: none). */
function slotsRev(rows: Slot[] | null): string {
  return createHash("sha1").update(JSON.stringify(rows)).digest("hex").slice(0, 16);
}

export class SlotsNotFoundError extends Refused {
  constructor(
    message: string,
    /** 404 for "no such view / object / override", 400 for a target that cannot
     *  be true (a plan target naming another service type), 409 for a layout
     *  saved elsewhere since the caller read it. */
    status: 404 | 400 | 409 = 404,
    /** More for the answer than its message: a save-all refused for boards
     *  changed elsewhere lists every one of them. */
    readonly body?: { code: string; [k: string]: unknown },
  ) {
    super(message, status);
  }
}

/** What one PATCH /api/outputs/:id may set on a screen, every field optional.
 *  `expectSurface` qualifies `viewId` (see setOutputView). The fields typed
 *  `unknown` are checked by patchOutput, which refuses a value they cannot hold. */
export interface OutputPatch {
  viewId?: string | null;
  expectSurface?: ViewSurface;
  name?: string;
  blackout?: boolean;
  locked?: boolean;
  hideTopBar?: boolean;
  allowHls?: boolean;
  groups?: unknown;
  textSize?: unknown;
  rotation?: unknown;
  videoMode?: unknown;
  videoQuality?: unknown;
  slug?: string;
}

/** One field of an OutputPatch: its change, built against the screen in the
 *  write's turn (throwing to refuse, null when it is already so), and its log line. */
interface OutputStep {
  build: (current: Output) => Partial<Output> | null;
  log: () => string;
}

/** One board a save-all was refused for: saved elsewhere since the page read it. */
export interface StaleBoard {
  boardId: string;
  name: string;
  /** `default:<serviceTypeId>` or `plan:<planId>`. */
  target: string;
}

/** One write in a multi-write screen change, and how to take it back. */
interface ScreenStep {
  label: string;
  run: () => Promise<unknown>;
  /** Put the step back. Runs even for the step that failed, so it must be safe
   *  when `run` did nothing: answer `false` then, and it is not reported as
   *  having undone anything. */
  undo?: () => Promise<unknown>;
}

/** What a failed screen write says about taking its steps back. */
function undoSummary(rolledBack: readonly string[], notRolledBack: readonly string[]): string {
  if (notRolledBack.length > 0) return `Part of it could not be undone: ${notRolledBack.join(", ")}.`;
  if (rolledBack.length > 0) return `Undone: ${rolledBack.join(", ")}.`;
  return "Nothing was changed.";
}

/**
 * A multi-step screen write (createScreen) that failed part-way, or setViewRole
 * when its one write failed.
 * Says which step failed and what was put back, and what could NOT be, so the
 * caller never has to guess whether a half-made screen is still there.
 */
export class ScreenWriteError extends Error {
  constructor(
    readonly what: string,
    readonly failed: string,
    readonly reason: string,
    readonly rolledBack: string[],
    readonly notRolledBack: string[],
  ) {
    super(`${what}: could not ${failed} (${reason}). ${undoSummary(rolledBack, notRolledBack)}`);
    this.name = "ScreenWriteError";
  }
}

interface CreateScreenResult {
  state: StageState;
  output: Output;
  /** The view createScreen made, when it made one. */
  createdViewId: string | null;
}

/** Screens as an error carries them, for the caller to name to the operator. */
function namedScreens(outputs: readonly Pick<Output, "id" | "name">[]): { id: string; name: string }[] {
  return outputs.map((o) => ({ id: o.id, name: screenName(o) }));
}

/** The log line for a sidebar listing set, by setViewShowInSidebar or by createScreen in its turn. */
function showInSidebarLine(id: string, shown: boolean): string {
  return `[stage-controller] setViewShowInSidebar id=${scrub(id)} → ${scrub(shown ? "listed" : "HIDDEN")}`;
}

/**
 * setViewRole was told which screens the operator was shown before they agreed,
 * and they are not the screens it would change now: another operator or a
 * Companion recall pointed a screen at the view, or away from it, while the
 * question was open. Nothing is written. `screens` is the list as it is now, so
 * the caller can ask again with it.
 */
export class ViewScreensChangedError extends Error {
  readonly code = "screens-changed";
  constructor(
    readonly viewId: string,
    readonly screens: { id: string; name: string }[],
  ) {
    super(
      `The screens showing this view changed while you were deciding. ` +
        (screens.length === 0
          ? "No screen would change now."
          : `It would now change ${screens.map((s) => `"${s.name}"`).join(", ")}.`),
    );
    this.name = "ViewScreensChangedError";
  }
}

/**
 * deleteView was told to delete the view only if no screen shows it (the screen
 * that did was just removed, and the operator ticked "also delete its view"), and a
 * screen shows it now: it was pointed at the view meanwhile. Nothing is written.
 * `screens` are the ones showing it, to name to the operator.
 */
export class ViewShownError extends Error {
  readonly code = "view-shown";
  constructor(
    readonly viewId: string,
    readonly screens: { id: string; name: string }[],
  ) {
    super(
      `The view was kept: ${screens.map((s) => `"${s.name}"`).join(", ")} ${screens.length > 1 ? "show" : "shows"} it now. Nothing was changed.`,
    );
    this.name = "ViewShownError";
  }
}

/**
 * setOutputView was told which kind of view the caller expected (the one the
 * operator confirmed going live on) and the view is the other kind now: it was
 * made a console, or a wall view, while the question was open. Nothing is written.
 * `surface` is what the view is now, so the caller can ask again.
 */
export class ViewSurfaceChangedError extends Error {
  readonly code = "surface-changed";
  constructor(
    readonly viewId: string,
    readonly expected: ViewSurface,
    readonly surface: ViewSurface,
  ) {
    super(
      `The view changed while you were deciding: it is ${surface === "console" ? "a control surface" : "a wall view"} now, ` +
        `not ${expected === "console" ? "a control surface" : "a wall view"}. Nothing was changed.`,
    );
    this.name = "ViewSurfaceChangedError";
  }
}

/** New server id asked for while no other server answers with this one. */
export class NoDuplicateServerError extends Error {
  readonly status = 409;
  readonly code = "no-duplicate-server";
  constructor() {
    super("New server id is offered only while another server answers with this server's id.");
    this.name = "NoDuplicateServerError";
  }
}

/** A write to a view that is not there (never was, or was deleted): a 404. */
export class ViewNotFoundError extends Error {
  readonly code = "view-not-found";
  readonly status = 404;
  constructor() {
    super("That view was not found: it may have been deleted.");
    this.name = "ViewNotFoundError";
  }
}

export class LayoutConflictError extends Error {
  readonly code = "layout-conflict";
  constructor(
    readonly viewId: string,
    readonly expectedRev: number,
    readonly currentRev: number,
  ) {
    super(
      `This view was changed by someone else while you were editing it ` +
        `(you started from revision ${expectedRev}, it is now ${currentRev}).`,
    );
    this.name = "LayoutConflictError";
  }
}

/**
 * Write one operator-keyed entry into an icon map, safely.
 *
 * The key comes off an HTTP body, and `map[key] = value` with a key like
 * `__proto__` writes the OBJECT PROTOTYPE rather than an entry — every object in
 * the process then carries the property. CodeQL calls it js/remote-property-
 * injection and it is right to: both icon setters had the same three lines, and
 * both were reachable from an unauthenticated POST on the LAN.
 *
 * Three defences, because each alone is thinner than it looks. The key SHAPE is
 * checked — real keys are display ids ("display-1"), tool paths ("/baptism") and
 * view ids, none of which need anything outside this class. The map is rebuilt
 * with a null prototype, so an assignment has no prototype to reach even if a
 * future caller skips the check. And the map COMING IN is filtered too: a
 * reserved name can already be sitting in one, because settings.json is
 * JSON.parse'd and a restored config snapshot is a file somebody uploaded, and
 * on a null-prototype target it lands as an ORDINARY own key that then rides the
 * spread back out and gets written to disk again. It can never be a real icon
 * key — the shape check refuses to create one — so it is dropped, loudly.
 */
export function writeIconEntry(
  current: Record<string, string> | undefined,
  key: string,
  value: string,
  label: string,
): Record<string, string> {
  if (!isIconKey(key)) {
    throw new Error(`${label} — key must be an id or a tool path`);
  }
  const next: Record<string, string> = Object.create(null);
  for (const [k, v] of Object.entries(current ?? {})) {
    if (!isSafeKey(k)) {
      // Both interpolations scrubbed. `label` is our own literal today, but this
      // file is request-facing and log-injection.test.ts holds every one of them
      // to scrub() so nobody has to judge that case by case.
      console.warn(
        `[stage-controller] ${scrub(label)} — dropped a reserved key from the stored map: ${scrub(k)}`,
      );
      continue;
    }
    next[k] = v;
  }
  if (value === "") delete next[key];
  else next[key] = value;
  // Back to an ordinary object for JSON.stringify, which skips a null-prototype
  // object's entries in some serialisers and is not worth the risk here.
  return { ...next };
}

/** A service type and its nearest upcoming plan, as auto mode weighs them. */
type Candidate = { type: ServiceTypeDTO; plan: PlanDTO };

/** A rundown's columns: the note categories its items use, in `order` (Planning Center's),
 *  then any it does not name in the order the items first use them. */
function columnsInOrder(items: readonly PlanItemDTO[], order: readonly string[]): string[] {
  const used = new Set<string>();
  for (const it of items) for (const k of Object.keys(it.notesByCategory)) used.add(k);
  const ordered = order.filter((c) => used.has(c));
  for (const c of used) if (!ordered.includes(c)) ordered.push(c);
  return ordered;
}

/**
 * The saved caption channel colors a page can draw: a channel that is a safe key with a hex
 * color. One that is not (a hand-edited file) is skipped and named on one line, so a page is
 * never handed a value it cannot paint. The file keeps it until the next save of the colors.
 */
function readCaptionColors(stored: unknown): Record<string, string> {
  if (!isRecord(stored)) return {};
  const good = new Map<string, string>();
  const skipped: string[] = [];
  for (const [channel, color] of Object.entries(stored)) {
    if (isSafeKey(channel) && typeof color === "string" && CAPTION_COLOR.test(color.trim())) good.set(channel, normalizeCaptionColor(color));
    else skipped.push(channel);
  }
  if (skipped.length > 0) {
    console.warn(`[settings] ${scrub(skipped.length)} saved caption color(s) are not a hex color and are left out: ${scrub(skipped.join(", "), 200)}`);
  }
  return Object.fromEntries(good);
}

/** A change's reply: the state it left, and the boards it could not read. */
export type StateReply = StageState & { unreadBoards?: UnreadBoard[] };

/**
 * A change that was made, but some of whose boards could not be read. The
 * routes answer it as the change it is, with the boards named
 * (`unreadBoards`), not as a failure (withUnreadBoards).
 */
export class BoardsNotRead extends Error {
  constructor(readonly boards: UnreadBoard[]) {
    super(`${boards.length === 1 ? "A board" : `${boards.length} boards`} could not be read: ${boards.map((b) => b.name).join(", ")}`);
  }
}

/**
 * A change (a plan or service type change, a refresh) as its reply: the state
 * it left, and, when it was made but some boards could not be read, those
 * boards (`unreadBoards`). Any other failure is thrown.
 */
export async function withUnreadBoards(change: () => Promise<StageState>): Promise<StateReply> {
  try {
    return await change();
  } catch (err) {
    if (err instanceof BoardsNotRead) return { ...stageController.getState(), unreadBoards: err.boards };
    throw err;
  }
}

/** Said when the once-only passes over views are recorded as done without running. */
const ONCE_ONLY_SKIPPED =
  "[layout-defaults] settings.json was lost beside views.json's views, so the once-only passes (card grounds, the 8% card border, screen roles from views) " +
  "are recorded as done without running: they would rewrite what was chosen since";

export class StageController {
  constructor() {
    pcoHttp.onConfigure((changed) => this.pcoAccountSet(changed));
  }

  private state: StageState = {
    serviceTypeId: null,
    serviceTypeName: null,
    planMode: "auto",
    ...NO_PLAN,
    views: [{ id: PRIMARY_DISPLAY_ID, name: "Slots", kind: "slots", ndiSource: null, createdAt: "" }],
    outputs: [{ id: PRIMARY_DISPLAY_ID, name: "Display 1", viewId: PRIMARY_DISPLAY_ID }],
    slotsByView: {},
    barItems: [],
    barMobileItems: [],
    sidebar: { sections: [], hidden: [] },
    listRevisions: { boot: randomUUID(), sidebar: 0, bar: 0 },
    savedColors: [],
    notesByObject: {},
    slotsByLayoutObject: {},
    slotsLayoutByView: {},
    slotsLayoutByLayoutObject: {},
    resolvedByOutput: {},
    chargerBays: [],
    pcoConfigured: false,
    lastRefreshedAt: null,
    remoteUrl: null,
    lanUrl: null,
    showQr: true,
    kioskDiscovery: false,
    serverIdentity: { id: null, check: { state: "off" }, duplicates: [] },
    rolloverHeld: null,
    autoUpdateMachines: true,
    allowedServiceTypeIds: [],
    planSwitcherMode: "upcoming",
    checklistNoteCategories: [],
    checklistNoteTeams: [],
    appName: "Stage Utility",
    accentColor: null,
    appLogo: null,
    appLogoMonochrome: true,
    emptySlotLogo: null,
    defaultAvatar: null,
    appIcon192: null,
    appIconMaskable: null,
    appIconBackground: DEFAULT_ICON_BACKGROUND,
    appIconTabBackground: NO_TAB_BACKGROUND,
    appIconDrawnBackground: DEFAULT_ICON_BACKGROUND,
    appIconArt: null,
    ndiEnabled: false,
    publicUrl: null,
    captionChannelColors: {},
    followProdcomColors: false,
    autoUpdate: { mode: "manual", dayOfWeek: null, hour: 3 },
    reconnectSchedule: { ...DEFAULT_RECONNECT_SCHEDULE },
    taperWindow: { ...DEFAULT_TAPER_WINDOW },
    timezone: null,
    hourCycle: "24h",
    hostTimezone: hostTimeZone(),
    baptismAutoStart: { ...DEFAULT_BAPTISM_AUTO_START },
    onboardingDismissed: false,
  };

  // Live device statuses keyed by channelId.
  private deviceStatuses = new Map<string, DeviceStatus>();
  // Wireless connection display names keyed by connectionId — used to label
  // charger bays by the user's connection name instead of an arbitrary index.
  private connectionNames = new Map<string, string>();
  // Coalesce timer for device-status updates (see applyDeviceStatus).
  private deviceStatusFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private lastDeviceSig: string | null = null;
  private deviceStatusDirty = false; // device status changed while no client watched
  // Cached team members for the active plan.
  private teamMembers: TeamMemberDTO[] = [];
  /** People named by by-person slots but not on the roster, read from PCO by ID. */
  private readonly personDirectory = new PersonDirectory(
    () => (pcoHttp.configured ? (id: string) => pcoServicesApi.getPerson(id) : null),
    () => {
      this.recomputeResolved();
      this.broadcast();
    },
  );
  /** Planning Center prep tags (capsule, own in-ears) by person id. Best-effort:
   *  a failed read keeps the last good map and is logged, never blanks a slot. */
  private readonly prepTags = new PrepTagBook(() => (pcoHttp.configured ? () => pcoServicesApi.listPersonPrepTags() : null));
  /** `serviceTypeId:planId` the roster above belongs to, so a failed refresh can
   *  tell "the same plan, momentarily unreachable" from "a different plan". */
  private teamMembersKey: string | null = null;
  /** The roster above is the one saved before a restart (restoreRoster), and no read has answered since. */
  private rosterIsSaved = false;
  /** The account the roster above was read with. */
  private rosterReadWith: PcoAccount | null = null;
  private readonly rosterSaveErrors = new RepeatLog("[last-roster] could not be saved:");

  /** The plan's scheduled team, for the roster-driven automation action: nobody until
   *  Planning Center has answered, as the names saved before a restart are not news. A
   *  copy, so a caller cannot mutate the controller's own list. */
  getTeamMembers(): TeamMemberDTO[] {
    // Defensive: an action provider must never throw, and this is the seam it
    // reads the roster through.
    return Array.isArray(this.teamMembers) && !this.rosterIsSaved ? this.teamMembers.map((m) => ({ ...m })) : [];
  }
  // Raw (un-resolved) slots per BOARD id, for the ACTIVE service type AND the
  // current plan (a board can have a layout saved against one plan). Every
  // screen and widget showing a board is resolved from its one entry here.
  private rawSlotsByBoard = new Map<string, Slot[]>();
  // Every board's name and column width, as slots.json holds them. Read at boot
  // and after every board write; recomputeResolved reads it synchronously.
  private boards = new Map<string, SlotBoardMeta>();
  /** The current plan's PCO `sort_date`, stamped onto any override saved for it
   *  so pruning can date the override without asking PCO. Set by follow, so
   *  it is null between a cold start and the first plan selection or refresh —
   *  an override saved in that window simply prunes by PCO lookup instead. */
  private currentPlanSortDate: string | null = null;

  /**
   * The controller's Planning Center reads (pco-read-cache.ts). Its outage keys:
   * `recent:`, `followed:`, `upcoming:`, `end:` and `hold:<serviceTypeId>`, `upcoming`,
   * and a rundown part's (rundownPart): `note categories:<serviceTypeId>`, `service
   * times:<planId>`, and the org-wide `the time zone` and `service types`. Outage keys
   * name no account (they only say a line once); every key that holds an answer does:
   * `upcoming-list:<appId>:…`, its kept list `upcoming-list@<appId>`, and a part's
   * `<what>:<appId>[:<keep>]`.
   *
   * It also keeps the last upcoming-plan list read (UPCOMING_LIST), for two reasons:
   * the switcher is opened over and over while an operator edits three service types
   * in a row, and when PCO goes down mid-edit the last good list is a far better
   * answer than an empty one.
   */
  private readonly reads = new PcoReadCache();
  /** What the last `[plans] upcoming list refreshed` line said, so an unchanged list is not
   *  said again every time its cache expires. */
  private lastRefreshLine = "";
  /** Daily sweep for overrides whose plan is long past. */
  private slotsPruneTimer: ReturnType<typeof setInterval> | null = null;
  /** The one-shot sweep shortly after boot, held so it can be cancelled too. */
  private slotsPruneBootTimer: ReturnType<typeof setTimeout> | null = null;
  // In-flight background plan re-selection, and whether the selection changed
  // again while it was running. See scheduleGlobalReselect.
  private reselectInFlight: Promise<void> | null = null;
  private reselectAgain = false;
  private reselectTurn = 0;
  // Which plan to follow is decided by turns. Every auto-mode scan, and every
  // operator choice (a plan picked, Next plan, a service type, a mode change),
  // takes the next number as it STARTS; each records its number here when it
  // APPLIES. A scan is dropped only when something that started after it has
  // applied (or auto mode is off); a pick only when a later operator choice has.
  // So the newest wins whichever answers last, and one that fails or does
  // nothing cancels nothing. See planTurnSuperseded. One exception: the
  // rollover's scan, the start's and its retries leave any plan chosen since they were
  // due (ScanOptions.keepSince).
  private planTurns = 0;
  private applied: { scan: number; scanBy: PlanTurnKind; choice: number; choiceBy: PlanTurnKind } = { scan: 0, scanBy: "scan", choice: 0, choiceBy: "pick" };

  // Latest PCO live state (set by fetchLive) — used by the auto-update guard.
  private lastLive: PcoLiveDTO | null = null;
  /** The plan lastLive was read for. Written with it, by setLastLive only: a
   *  reading is only ever the live state of the plan it was read for, and the
   *  public page is sent it only while that plan is the one followed. */
  private lastLiveFor: LiveReadFor | null = null;
  /** The reading of a plan just left, kept for the update guard alone until the
   *  next read of the plan followed now (setLastLive). Its recorders' open records
   *  close on that read; until it, an update or restart must still be held for
   *  them, as it was before the switch. Never shown, recorded or published. */
  private leftLive: LeftPlanService | null = null;
  /** A live read has failed since the last one that succeeded. lastLive is
   *  kept for the displays, but no longer says whether a service is live now:
   *  serviceTimesKnown() answers false until a read succeeds. */
  private liveStale = false;
  /** Set by the first pcoHttp.configure, the null call for Planning Center off included:
   *  stageController.init() arms the first update check before integrationManager.init()
   *  loads the credentials. */
  private pcoCredentialsLoaded = false;
  /** When this process started, and when a Planning Center read last left the service
   *  state known: the later of the two starts the unknown-state hold (UNKNOWN_HOLD_MS).
   *  A read that succeeds while another still fails leaves it where it was. */
  private readonly bootAt = Date.now();
  private lastKnownAt = 0;
  // Hourly self-update availability check (+ scheduled auto-apply).
  private updateCheckTimer: ReturnType<typeof setInterval> | null = null;
  /** The first check, three seconds after start, held so a pause cancels it too. */
  private updateCheckBootTimer: ReturnType<typeof setTimeout> | null = null;

  // Hourly auto-refresh of the active plan.
  private autoRefreshTimer: ReturnType<typeof setInterval> | null = null;
  /** Remembered so pauseBackgroundWork can restart at the same cadence. */
  private autoRefreshIntervalMs = 60 * 60 * 1000;
  /** Refreshes running now, whoever asked: a background one never starts beside another. */
  private refreshesRunning = 0;
  /** When the start's refresh failed, or a scan that left Auto with no plan, until a
   *  retry succeeds. See retryFirstRefresh. */
  private firstRefreshFailedAt: number | null = null;
  /** The operator's last choice when the start's refresh began. A retry leaves a plan
   *  chosen since: one owed later began with none, so any plan followed is newer. */
  private retryChoice = 0;
  /** The start's refresh is running: a config restore waits for it (config-snapshot.ts). */
  firstRefreshRunning = false;
  /** A config restore is landing: a scan already reading then applies nothing
   *  (scanForPlan), rather than the restore waiting on Planning Center. */
  private backgroundPaused = false;
  /** Roster-only re-pull, and only while a service window is open. */
  private rosterRefreshTimer: ReturnType<typeof setInterval> | null = null;
  /** A roster tick is in flight — a slow one must not overlap the next. */
  private rosterRefreshing = false;

  /**
   * Serialises every rewrite of `state.outputs`.
   *
   * All five of them share one shape — read `this.state.outputs`, compute the
   * next array, assign, persist the WHOLE array — and settingsStore.patch is
   * "atomic only for the values it is handed" (its own words). An array computed
   * from a read taken before a concurrent rewrite's write lands replaces the
   * list and silently drops whatever that one added: add a screen while a screen
   * is being renamed and settings.json keeps one of the two, with both calls
   * reporting success and the screen gone at the next restart.
   *
   * Fixing it five times over would be five copies to drift; serialising the
   * read-compute-assign-write instead makes each one indivisible, which is what
   * they all already assumed they were. Nothing in here re-enters, so it cannot
   * deadlock: every single-screen setter goes through patchOutput, which
   * queues once and does not nest.
   */
  private outputWrites = new WriteQueue();

  /** Every write to views.json, and reloadViews, one at a time, each from its read of the list to
   *  its save landing: a delete that landed in a write's await made it answer 200 and keep
   *  nothing, and a reload between a write's change and its save put the old list back. */
  private viewWrites = new WriteQueue();

  /** Save-all, one at a time, so a rev checked is still the rev written over. */
  private boardWrites = new WriteQueue();

  // ── Init ─────────────────────────────────────────────────────────────

  async init(): Promise<void> {
    // FIRST, before any store is read: a release that renames a store's file
    // leaves the old one on disk, and it is moved into place here. It is also what
    // keeps a config snapshot taken right after boot complete — a snapshot reads
    // the data directory by the NEW names, so an unmoved file would be missing
    // from the automatic backup. One failing move does not stop the rest; the old
    // file is still there, so it is named loudly and the box keeps serving.
    // Here rather than in server.ts so a test can run it: the call is part of
    // init(), which is what slug-migration.test.ts and others already drive.
    for (const f of (await adoptLegacyStoreFiles(getUserDataPath())).failures) {
      console.error(
        `[${scrub(f.logTag)}] could not move ${scrub(f.legacy)} to ${scrub(f.current)}: ${scrubCause(f.error)}. ` +
          `The old file is untouched; what it holds will not load until it is moved by hand.`,
      );
    }
    await notesStore.init();
    // Beside notesStore, because `get` is synchronous and reads the module cache
    // directly: without this the first render after a restart answered from an
    // empty Map and showed every completed job as not done. It self-healed on
    // the next tick, which is why it never got reported.
    await checklistTicksStore.init();
    // Returns the failure rather than throwing it: the bar's saved order is
    // rewritten on the first start after the service type became an item of its
    // own, and a data directory that has filled up must not take the server down
    // over that. The rewrite is live in memory either way; the next start retries
    // the write. Logged so an operator whose bar keeps re-migrating has something
    // to read.
    const barMigration = await barConfigStore.init();
    if (barMigration) {
      console.error(
        "[bar-config] could not save the migrated bar; retrying next start:",
        scrubCause(barMigration.message),
      );
    }
    await sidebarConfigStore.init();
    await savedColorsStore.init();
    // Loaded here so an entry with an unusable date is reported at boot, on the
    // line the Trends chart's absence of a mark would otherwise be the only
    // evidence of.
    await historyMilestonesStore.init();
    console.log("[stage-controller] init");
    let settings = await settingsStore.load();

    // Installs made before branding images moved to files still hold base64 in
    // settings. Convert once, then carry on with the rewritten values — otherwise
    // this boot would broadcast the old inline data and rewrite it on the next patch.
    const { patch, converted } = await migrateInlineBrandingImages(settings);
    if (converted.length > 0) {
      settings = await settingsStore.patch(patch);
      console.log(
        "[stage-controller] moved branding image(s) out of settings:",
        scrub(converted.length),
        scrub(converted.join(", ")),
      );
    }

    const showQr = settings.showQr ?? true;
    const kioskDiscovery = settings.kioskDiscovery ?? false;
    const autoUpdateMachines = settings.autoUpdateMachines ?? true;

    const loaded = await this.loadOrMigrateViewsAndOutputs(settings);
    const outputs = loaded.outputs;
    // After every views pass, so the boards migration sees the final list.
    const views = await this.migrateSlotBoards(loaded.views);

    // Every install that predates id floors has ids and no floor, and a missing
    // floor falls back to `max(existing) + 1` — the bug. Seeding here, from what
    // was just loaded, is what stops the FIRST delete-then-create after an update
    // reissuing the highest id. Only kinds with no floor recorded are touched.
    // Skipped once either file has failed a read: the views may be the
    // defaults, and the save would be refused, which here, at a top-level
    // await, would keep the server from starting.
    if (!settingsStore.refusingSaves() && !viewsStore.refusingSaves()) {
      await settingsStore.seedIdFloors({
        view: views.map((v) => v.id),
        output: outputs.map((o) => o.id),
      });
    }

    // An EMPTY list means "all allowed" and is passed through as such.
    //
    // This used to substitute four hardcoded ids for an empty list, which made
    // the documented "empty = all" unreachable at boot: the Plan tab normalises
    // "everything on" to [], so turning every service type on and restarting
    // silently re-restricted the install to those four. On any org but the one
    // the ids came from, they match nothing — so a fresh install could not pick
    // a service type at all, with an empty picker and nothing to explain it.
    //
    // Only what a restore keeps (boundedNames): ids that are text of one line
    // within the route's bounds. The boot check names the rest on a [settings]
    // line and leaves the file as it is, so this read is what keeps a number, an
    // object or a 2 MB id a hand edit put there out of every comparison and
    // broadcast. The file loses it the next time the allowlist itself is saved.
    const allowedServiceTypeIds: string[] = Array.isArray(settings.allowedServiceTypeIds)
      ? (settings.allowedServiceTypeIds as unknown[])
          .filter((id): id is string => typeof id === "string" && isOneLine(id, MAX_SERVICE_TYPE_ID))
          .slice(0, MAX_SERVICE_TYPE_IDS)
      : [];

    this.state = {
      ...this.state,
      // Loaded above; without this the field stays {} and every note reads empty
      // until the first edit — the content would look lost.
      barItems: barConfigStore.get().items,
      barMobileItems: barConfigStore.get().mobileItems,
      sidebar: sidebarConfigStore.get(),
      savedColors: savedColorsStore.all(),
      notesByObject: notesStore.all(),
      serviceTypeId: settings.serviceTypeId,
      serviceTypeName: settings.serviceTypeName,
      planMode: settings.planMode,
      planId: settings.planId,
      planTitle: settings.planTitle,
      planSeriesTitle: settings.planSeriesTitle ?? null,
      // Only beside a plan: a type switch used to clear the plan and save its dates.
      planDates: settings.planId ? (settings.planDates ?? null) : null,
      views,
      outputs,
      showQr,
      kioskDiscovery,
      // Read-only here: minted by discovery (remote-server.startDiscovery), which
      // reports it through setServerId.
      serverIdentity: { ...this.state.serverIdentity, id: settings.serverId ?? null },
      autoUpdateMachines,
      allowedServiceTypeIds,
      planSwitcherMode: settings.planSwitcherMode === "within-type" ? "within-type" : "upcoming",
      checklistNoteCategories: settings.checklistNoteCategories ?? [],
      checklistNoteTeams: settings.checklistNoteTeams ?? [],
      appName: settings.appName ?? "Stage Utility",
      accentColor: settings.accentColor ?? null,
      appLogo: settings.appLogo ?? null,
      appLogoMonochrome: settings.appLogoMonochrome ?? true,
      emptySlotLogo: settings.emptySlotLogo ?? null,
      defaultAvatar: settings.defaultAvatar ?? null,
      appIcon192: settings.appIcon192 ?? null,
      appIconMaskable: settings.appIconMaskable ?? null,
      appIconBackground: iconBackgrounds(settings).home,
      appIconTabBackground: iconBackgrounds(settings).tab,
      appIconDrawnBackground: iconBackgrounds(settings).drawn,
      appIconArt: settings.appIcon ?? null,
      ndiEnabled: settings.ndiEnabled ?? false,
      publicUrl: settings.publicUrl ?? null,
      // Both of these are written to settings.json by their setters and were
      // never read back here, so an icon colour survived until the next restart
      // and then silently reverted to the theme accent. Verified against a real
      // server: set, confirmed in state and on disk, restarted, gone.
      iconColors: settings.iconColors ?? {},
      iconGlyphs: settings.iconGlyphs ?? {},
      captionChannelColors: readCaptionColors(settings.captionChannelColors),
      followProdcomColors: settings.followProdcomColors ?? false,
      autoUpdate: this.migrateAutoUpdateHere(settings.autoUpdate),
      reconnectSchedule: settings.reconnectSchedule ?? { ...DEFAULT_RECONNECT_SCHEDULE },
      taperWindow: settings.taperWindow ?? { ...DEFAULT_TAPER_WINDOW },
      timezone: settings.timezone ?? null,
      hourCycle: settings.hourCycle ?? "24h",
      hostTimezone: hostTimeZone(),
      baptismAutoStart: readBaptismAutoStart(settings.baptismAutoStart),
      onboardingDismissed: settings.onboardingDismissed ?? false,
    };
    // After the views are in: whether a saved id is still a console is a question
    // about them.
    this.reportDroppedSidebarIds(this.state.sidebar);
    this.publicUrl = settings.publicUrl ?? null;
    this.applyRemoteUrl();
    serviceWindow.setSchedule(this.state.reconnectSchedule);
    this.startUpdateChecks();
    this.startSlotsPruning();

    this.boards = await slotsStore.listBoards();
    await this.loadAllViewRawSlots(settings.serviceTypeId, settings.planId);
    this.recomputeResolved();

    console.log(
      "[stage-controller] loaded settings",
      scrub(
        {
          serviceTypeId: this.state.serviceTypeId,
          planId: this.state.planId,
          planMode: this.state.planMode,
          showQr: this.state.showQr,
          kioskDiscovery: this.state.kioskDiscovery,
          views: views.length,
          outputs: outputs.length,
          // How many, not which: a stored list can hold anything.
          allowedServiceTypeIds: this.state.allowedServiceTypeIds.length,
        },
        600,
      ),
    );
  }

  /**
   * Move slots.json and the views onto named boards (slot-boards.ts) and save
   * both. Idempotent, so it runs every boot and costs nothing once done.
   *
   * Written in an order where a crash after any write leaves files that lose
   * nothing, and that the next boot finishes from:
   *
   *   1. slots.json with every board, its name and its lifted column width,
   *      and nothing removed. Boards a merge will remove are kept, named in
   *      `pendingMerges`. The views still carry their widths and resolve by
   *      their old shapes, and a board's id is its v3 key, so they still find
   *      their rows.
   *   2. views.json: the pointers, the column widths gone (now on the boards).
   *   3. slots.json without the merged boards, nothing pending. Only when step 1
   *      kept some.
   *
   * When the views do not change, the final slots.json is the only write.
   *
   * A failed write stops there and the boot runs on what was read; the files on
   * disk are whichever step last landed, and the next boot finishes the rest.
   */
  private async migrateSlotBoards(views: View[]): Promise<View[]> {
    const unreadable = viewsStore.refusingSaves() ?? slotsStore.refusingSaves();
    if (unreadable) {
      console.error(
        `[slots-store] ${scrubCause(unreadable.message)}; the slot boards migration is skipped until a restart reads it`,
      );
      return views;
    }
    const before = await slotsStore.loadFile();
    let result: ReturnType<typeof migrateBoards>;
    try {
      result = migrateBoards(views, before, new Date().toISOString());
    } catch (err) {
      console.error(
        "[slots-store] could not work out the slot boards migration; slots.json and views.json are unchanged and this boot runs on the old shapes:",
        scrubError(err),
      );
      return views;
    }
    if (!result.changed) return views;
    let step = "slots.json";
    try {
      if (result.viewsChanged) {
        await slotsStore.replaceFile(result.staged ?? result.file);
        step = "views.json";
        await viewsStore.save(result.views);
        if (result.staged) {
          step = "slots.json, removing the merged boards";
          await slotsStore.replaceFile(result.file);
        }
      } else {
        await slotsStore.replaceFile(result.file);
      }
    } catch (err) {
      const viewsSaved = step.startsWith("slots.json,");
      const runsOn = viewsSaved ? "the migrated views" : "the views as they were";
      // The file and the outcome stay OUT of the format string, as values do
      // everywhere a console call has an error beside it.
      console.error(
        "[slots-store] could not save the slot boards migration; nothing is lost and the next boot finishes it. Writing",
        scrub(step),
        "failed; this boot runs on",
        `${scrub(runsOn)}:`,
        scrubError(err),
      );
      return viewsSaved ? result.views : views;
    }
    for (const line of result.log) console.log(`[slots-store] ${scrub(line)}`);
    return result.views;
  }

  /**
   * Load Views + Outputs, migrating the legacy per-display model on first run.
   * Idempotent: once `settings.outputs` exists, the migration is skipped.
   *
   * Migration maps each legacy DisplayInfo 1:1 to a View (id = display.id, so the
   * View reuses the display's existing slots.json bucket with no rewrite) and an
   * Output (id = display.id, so every existing kiosk URL keeps resolving), routed
   * to that View. Nothing on the wall changes.
   */
  private async loadOrMigrateViewsAndOutputs(
    settings: Awaited<ReturnType<typeof settingsStore.load>>,
  ): Promise<{ views: View[]; outputs: Output[] }> {
    const storedViews = await viewsStore.load();
    const storedOutputs = settings.outputs;

    // Start-up never replaces screens or views it did not create. Only a server
    // holding neither (views.json with no views and none kept aside, and
    // settings.json with no screens and none kept aside) is a first run, which
    // writes both. In every other state nothing in views.json or
    // settings.json's screens is written here, and one line says what was found.
    //
    // A file that cannot be read, or that was set aside as corrupt, is served as
    // its defaults, which would read as a first run: the passes are skipped.
    const unreadable =
      viewsStore.refusingSaves()?.message ??
      settingsStore.refusingSaves()?.message ??
      (viewsStore.loadedFromCorrupt ? "views.json was set aside as corrupt" : settingsStore.loadedFromCorrupt() ? "settings.json was set aside as corrupt" : null);
    if (unreadable) {
      console.error(
        `[stage-controller] ${scrubCause(unreadable)}; start-up migrations of views and screens skipped, and neither file is written by them. ` +
          "To bring back what it held, restore a backup, or the copy its [data-store] line names",
      );
      // The once-only passes' flags went with a settings.json set aside, and the
      // next start reads one rebuilt from defaults: they are recorded as done now,
      // beside views that exist, so that start does not run them over them.
      if (settingsStore.loadedFromCorrupt() && !settingsStore.refusingSaves() && (storedViews.length > 0 || viewsStore.keepsAside())) {
        await this.recordOnceOnlyPassesDone();
      }
      return { views: storedViews, outputs: storedOutputs ?? [] };
    }

    if (storedViews.length > 0 || viewsStore.keepsAside()) {
      const views = await viewsStore.update((current) => {
        const retuned = retuneEmbedFontSize(current);
        return retuned.changed > 0 ? retuned.views : current;
      });
      // No settings.json beside the operator's views (one set aside as corrupt on
      // an earlier start, say): the once-only passes' flags went with it, and
      // running them again would rewrite what the operator chose since.
      return this.applySurfaceMigration(views, storedOutputs ?? [], { flagsLost: settingsStore.foundNoFile() });
    }

    if ((storedOutputs?.length ?? 0) > 0 || settingsStore.keepsAside()) {
      const held = (storedOutputs?.length ?? 0) > 0 ? `${storedOutputs?.length ?? 0} screen(s)` : "only screens it cannot read";
      console.warn(
        `[stage-controller] settings.json holds ${scrub(held)} but views.json holds no views; nothing is written at start-up. ` +
          "To bring the views back, restore a backup, or a views.json.corrupt- copy if one is beside it",
      );
      return { views: storedViews, outputs: storedOutputs ?? [] };
    }

    // First run: migrate from the legacy `displays` array (or the default).
    // Only a list of entries with an id is a legacy display list. Anything else
    // (a hand edit) is read as none, rather than throwing out of init() and
    // keeping the server from starting on every boot.
    const entries: DisplayInfo[] = Array.isArray(settings.displays) ? settings.displays : [];
    const listed = entries.filter((d) => typeof d?.id === "string" && typeof d?.name === "string");
    if (settings.displays !== undefined && (!Array.isArray(settings.displays) || listed.length < entries.length)) {
      console.warn("[stage-controller] settings.json's legacy displays list is not a list of displays; ignored");
    }
    const legacy: DisplayInfo[] =
      listed.length > 0 ? listed : [{ id: PRIMARY_DISPLAY_ID, name: "Display 1", kind: "slots" }];

    const now = new Date().toISOString();
    const views: View[] = legacy.map((d) => ({
      id: d.id,
      name: d.name,
      kind: isDisplayKind(d.kind) ? d.kind : "slots",
      ndiSource: typeof d.ndiSource === "string" ? d.ndiSource : null,
      createdAt: now,
    }));
    const outputs: Output[] = legacy.map((d) => ({
      id: d.id,
      name: d.name,
      viewId: d.id,
    }));

    await viewsStore.save(views);
    await settingsStore.patch({ outputs });
    console.log(
      `[stage-controller] migrated ${scrub(legacy.length)} legacy display(s) → ${scrub(views.length)} view(s) + ${scrub(outputs.length)} output(s)`,
    );
    return this.applySurfaceMigration(views, outputs);
  }

  /**
   * Give every View a surface and take the role an older build stored on every
   * Output out of the data, preserving behaviour.
   *
   * Applied on BOTH load paths — the stored one and the first-run legacy one —
   * because a migration that runs on only one of two paths is how half an
   * install ends up on a schema the rest of the code assumes. Persisted, so it
   * decides once rather than on every boot; the decision is then the operator's
   * to change.
   */
  /** The once-only passes recorded as done without running (see ONCE_ONLY_SKIPPED). */
  private async recordOnceOnlyPassesDone(): Promise<void> {
    console.warn(scrub(ONCE_ONLY_SKIPPED, 400));
    await settingsStore.patch({ layoutDefaultsCleaned: true, cardHairlineRaised: true, screenRolesFromView: true }).catch((err: unknown) => {
      console.error(`[layout-defaults] the once-only passes could not be recorded as done, so the next start may run them: ${scrubCause(errorMessage(err))}`);
    });
  }

  private async applySurfaceMigration(
    views: View[],
    outputs: Output[],
    { flagsLost = false } = {},
  ): Promise<{ views: View[]; outputs: Output[] }> {
    // Home is seeded here rather than in its own pass: both run on load, both
    // may write views, and two writers racing over the same file is how one of
    // them loses. Seeding first means the surface migration also sees Home.
    const seeded = seedHomeView(views);
    // Objects shed the translucent card ground the registry wrote into them at
    // creation and nobody ever chose. Runs in this same pass for the same reason
    // Home is seeded here: one writer for views.json, not three.
    //
    // ONCE, and the flag is why: a value the registry wrote and one the operator
    // chose are the same characters in the file, so a pass that runs every load
    // cannot tell them apart. It used to take readouts' alignment as well, and
    // took the operator's centre away on every restart — which is every update.
    // That half is gone (see never-chosen-defaults.ts); this half stops after
    // its one pass.
    const done = await settingsStore.get();
    // Recorded as done without running when their flags were lost beside views
    // that exist: start-up never rewrites what it did not create.
    if (flagsLost) console.warn(scrub(ONCE_ONLY_SKIPPED, 400));
    const alreadyCleaned = flagsLost || done.layoutDefaultsCleaned === true;
    const cleaned = alreadyCleaned ? (seeded as View[]) : migrateNeverChosenDefaults(seeded as View[]);
    const cleanedCount = alreadyCleaned ? 0 : countNeverChosen(seeded as View[]);
    // The 8% card hairline raised to the registry's, once, with its own flag:
    // installs that ran the pass above before it folded to the right border
    // still need this one.
    const alreadyRaised = flagsLost || done.cardHairlineRaised === true;
    const rolesAlreadyFromView = flagsLost || done.screenRolesFromView === true;
    const raised = alreadyRaised ? cleaned : migrateCardHairline(cleaned);
    const raisedCount = alreadyRaised ? 0 : countFaintHairlines(cleaned);
    // Recorded even when they found nothing: a fresh install has nothing to
    // clean, and must still never run either again. NOT patched here, though:
    // see needsFlagPatch below — a crash between this and viewsStore.save()
    // left settings.json saying the pass ran while views.json still carried
    // the pre-migration data, and it never got another chance to.
    const needsFlagPatch = flagsLost || !alreadyCleaned || !alreadyRaised || !rolesAlreadyFromView;
    if (cleanedCount > 0) {
      console.log(
        `[layout-defaults] ${scrub(plural(cleanedCount, "object"))} carried a card ground written by ` +
          "the object registry rather than chosen — a translucent one, which let the page read through the " +
          "widget, or the older #191919 card, which left one layout wearing two different cards. Replaced " +
          "with the current opaque card, once. Still editable per object in the layout editor.",
      );
    }
    if (raisedCount > 0) {
      console.log(
        `[layout-defaults] ${scrub(plural(raisedCount, "object"))} wore the older 8% card ` +
          "border; raised to the 10% one every card now gets, once. Still editable per object in the layout editor.",
      );
    }
    const surfaced = migrateSurfaces(raised, outputs);
    // After the surfaces are decided and before anything is written: the role an
    // older build stored on each screen leaves the data here, on every path that
    // loads it (a restored backup is loaded like any other).
    const roles = await this.applyScreenRoles(surfaced.views, surfaced.outputs, !rolesAlreadyFromView, surfaced.liveScreenIds);
    // Every Run an action Button becomes a cue Button with a rule of its own.
    // After the screens, so it sees the final views (a copy a role made carries
    // its Buttons too), and in this same pass for the reason Home is seeded here.
    const actions = await runActionButtonMigration(roles.views);
    if (actions.failure) console.error(scrub(actions.failure));
    const result = { ...surfaced, views: actions.views, outputs: roles.outputs };
    // A stored slug is only ever checked on the way IN, so a path the app claims
    // for itself later silently shadows the screen holding it. Re-checked here,
    // on both load paths, for the same reason the surface migration is.
    const slugs = migrateReservedSlugs(result.outputs);
    const viewsChanged = result.views.length !== views.length || result.views.some((v, i) => v !== views[i]);
    const outputsChanged =
      slugs.changed.length > 0 || result.outputs.some((o, i) => o !== outputs[i]);
    if (viewsChanged) {
      try {
        await viewsStore.save(result.views);
      } catch (err) {
        // The rules were written first. Said, because "the buttons did not
        // convert" is half of what happened and the operator has to be told the
        // other half: the next start converts them WITHOUT a second rule each.
        if (actions.rulesWritten > 0) {
          throw new Error(
            `${plural(actions.rulesWritten, "command")} for Run an action buttons were saved, but views.json was not: ` +
              `${errorMessage(err)}. The buttons convert at the next start, which reuses those commands.`,
            { cause: err },
          );
        }
        throw err;
      }
    }
    if (actions.line) console.log(scrub(actions.line));
    // The screens and the flags in ONE patch, never two. The first pass reads a
    // screen with no stored role as a read-only display, so the screens (their
    // stored role now removed) landing without the flag is a state a crash could
    // leave on disk, and the next start would read every live screen as read-only
    // and give it a wall copy. The views are saved before this, so a crash
    // between the two leaves the screens still carrying their role and the flag
    // unset: the pass runs again on data it reads the same way (and reuses a copy
    // it already made). With no screens to write, the flags go alone: recording
    // them cannot outrun a write that is not happening.
    if (outputsChanged) {
      await settingsStore.patch({ outputs: slugs.outputs, layoutDefaultsCleaned: true, cardHairlineRaised: true, screenRolesFromView: true });
    } else if (needsFlagPatch) {
      await settingsStore.patch({ layoutDefaultsCleaned: true, cardHairlineRaised: true, screenRolesFromView: true });
    }
    if (!viewsChanged && !outputsChanged) return { views, outputs };

    // Logged in full, and this one is not optional: the operator's screen has a
    // different URL than it did yesterday, and the only way they learn that is
    // by being told.
    for (const line of slugMigrationLog(slugs)) {
      console.warn(`[slug-migration] ${scrub(line)}`);
    }

    // Logged in full: a stray live-controls left on a wall display years ago
    // will make that screen a control surface, and the only way an operator
    // learns that is by being told.
    for (const line of migrationLog(result)) {
      console.log(`[surface-migration] ${scrub(line)}`);
    }
    for (const line of roles.log) console.log(`[screens] ${scrub(line)}`);
    return { views: result.views, outputs: slugs.outputs };
  }

  /**
   * Take the role an older build stored on each screen out of the data, keeping
   * what every screen does (see screen-role-migration.ts for the cases).
   *
   * Runs on the first load after the upgrade, and again on any load that finds a
   * screen still carrying a stored role (a backup from before, a downgrade and back).
   * Makes the copies a plan asks for, here, because a copy takes new ids and a
   * slots board; the caller saves the views and the screens, in that order, so a
   * crash between leaves at worst an unused copy and a plan that runs again.
   * Says nothing when there was nothing stored to take out.
   */
  private async applyScreenRoles(
    views: View[],
    outputs: Output[],
    first: boolean,
    liveScreenIds: ReadonlySet<string>,
  ): Promise<{ views: View[]; outputs: Output[]; log: string[] }> {
    const plan = planScreenRoles(views, outputs, { absentIsDisplay: first, liveScreenIds });
    let nextViews = views.map((v) => (plan.consoleViewIds.includes(v.id) ? asMigratedConsole(v) : v));
    let nextOutputs = plan.outputs;
    const reused: string[] = [];
    for (const c of plan.copies) {
      const src = views.find((v) => v.id === c.sourceViewId);
      if (!src) throw new Error(`screen roles: the plan copies view ${c.sourceViewId}, which is not in the list it was made from`);
      // A pass that died after saving a copy and before pointing the screen at it
      // plans the same copy again: reuse what it left rather than make a second.
      let copy = findLeftoverCopy(nextViews, nextOutputs, src, c);
      if (copy) {
        reused.push(`reused the copy left by an interrupted upgrade: "${copy.name}"`);
      } else {
        // The copy shows the same boards as the view it copies, unlike a
        // Duplicate: it is the same content split onto a screen of the other
        // role, so an edit to either must show on both.
        const cloned = this.cloneViewRecord(src, await this.allocateViewId(nextViews), c.name);
        copy = c.surface === "console" ? asMigratedConsole(cloned.copy) : { ...cloned.copy, surface: "display" };
        nextViews = [...nextViews, copy];
      }
      const copyId = copy.id;
      nextOutputs = nextOutputs.map((o) => (c.screenIds.includes(o.id) ? { ...o, viewId: copyId } : o));
    }
    // Quiet when nothing was stored: a fresh install, or every later boot.
    const made = plan.copies.length - reused.length;
    const log =
      plan.carried === 0 && plan.changed === 0
        ? []
        : [
            ...plan.notes,
            ...reused,
            `role from view: ${plural(outputs.length, "screen")} checked, ${plan.changed} changed` +
              (plan.changed > 0
                ? ` (${plural(plan.consoleViewIds.length, "view")} made a control surface, ${plural(made, "copy", "copies")} made)`
                : ""),
          ];
    return { views: nextViews, outputs: nextOutputs, log };
  }

  // ── PCO credentials ───────────────────────────────────────────────────

  /** Listeners told when what the calendar grid is built from changed: the
   *  Planning Center credentials, or an operator's Refresh now. The
   *  broadcaster registers itself; the controller cannot import it (it imports
   *  the controller). */
  private readonly calendarInputListeners: ((reason: string) => void)[] = [];

  onCalendarInputsChange(listener: (reason: string) => void): void {
    this.calendarInputListeners.push(listener);
  }

  private calendarInputsChanged(reason: string): void {
    for (const listener of this.calendarInputListeners) listener(reason);
  }

  /** Planning Center's account was set (pcoHttp.configure); `changed` when it differs from the last. */
  private pcoAccountSet(changed: boolean): void {
    // Not at the start, when the first account set is the one the roster was saved with.
    if (changed && this.pcoCredentialsLoaded) this.savingRoster(lastRoster.forget());
    this.pcoCredentialsLoaded = true;
    // Every person read under the old credentials may not hold under the new ones.
    this.personDirectory.reset();
    this.prepTags.reset();
    this.state = { ...this.state, pcoConfigured: pcoHttp.configured };
    void this.refreshServiceWindows(); // creds (re)applied — (re)compute reconnect windows
    if (changed) this.calendarInputsChanged("planning center credentials");
    // No broadcast here: IntegrationManager's setConfig, which configures the account, broadcasts separately.
  }

  // ── Remote URL ────────────────────────────────────────────────────────
  // The connect QR + display links use `remoteUrl`. It's the configured public
  // URL (DNS) when set, otherwise the auto-detected LAN address.

  private lanUrl: string | null = null;
  private publicUrl: string | null = null;

  /** Called by the server at startup with the auto-detected LAN address. */
  setRemoteUrl(url: string | null): void {
    this.lanUrl = url;
    this.applyRemoteUrl();
  }

  /** Set (or clear with null) the public base URL — persisted + broadcast. */
  /**
   * Tint one item's icon. `key` is a display id ("display-1") or a tool path
   * ("/baptism"); one map so a color set on the Screens page or Connect also
   * shows on the picker at /. An empty color clears the entry back to the theme
   * default rather than storing a sentinel.
   */
  async setIconColor(key: string, color: string): Promise<StageState> {
    const k = key.trim();
    if (!k) throw new Error("icon-color — key required");
    const c = color.trim().toLowerCase();
    if (c !== "" && !ICON_COLOR.test(c)) {
      throw new Error('icon-color — color must be "#rrggbb" or "" to clear');
    }
    const next = writeIconEntry(this.state.iconColors, k, c, "icon-color");
    console.log(`[stage-controller] setIconColor ${scrub(k)} → ${scrub(c || "(cleared)")}`);
    await this.commitSetting({ iconColors: next });
    this.broadcast();
    return this.state;
  }

  /**
   * The icon GLYPH for a display or tool, by the same key its colour uses.
   *
   * "" clears it, exactly as a colour does, and clearing means "fall back to the
   * item's built-in icon" rather than "no icon". The NAME is stored, not a
   * component: the renderer owns the set, so a name this build cannot resolve
   * falls back rather than blanking — a curated set trimmed in a later release
   * must not leave an operator staring at a hole where their icon was.
   */
  async setIconGlyph(key: string, glyph: string): Promise<StageState> {
    const k = key.trim();
    if (!k) throw new Error("icon-glyph — key required");
    const g = glyph.trim();
    // Name-shaped only. Anything else is a caller bug, and storing it would put
    // a value in settings.json that nothing can ever render.
    if (g !== "" && !ICON_GLYPH.test(g)) {
      throw new Error('icon-glyph — glyph must be an icon name or "" to clear');
    }
    const next = writeIconEntry(this.state.iconGlyphs, k, g, "icon-glyph");
    console.log(`[stage-controller] setIconGlyph ${scrub(k)} → ${scrub(g || "(cleared)")}`);
    await this.commitSetting({ iconGlyphs: next });
    this.broadcast();
    return this.state;
  }

  async setPublicUrl(url: string | null): Promise<StageState> {
    const normalized = normalizeBaseUrl(url);
    // Opened by the Screens page as a link, so it has to be a web address.
    if (normalized !== null && !isHttpBaseUrl(normalized)) throw new Error("The public URL must be an http or https address.");
    console.log(`[stage-controller] setPublicUrl → ${scrub(normalized ?? "(cleared)")}`);
    await this.commitSetting({ publicUrl: normalized });
    // After the save: a field outside the state is not put back by a rollback.
    this.publicUrl = normalized;
    this.applyRemoteUrl();
    this.broadcast();
    return this.state;
  }

  private applyRemoteUrl(): void {
    // `remoteUrl` prefers the public DNS URL (for the connect QR / display links).
    // `lanUrl` is always the raw LAN IP address — Bitfocus Companion can't resolve
    // DNS, so its panel uses this regardless of any configured public URL.
    this.state = { ...this.state, remoteUrl: this.publicUrl || this.lanUrl, lanUrl: this.lanUrl };
  }

  // ── Public state ──────────────────────────────────────────────────────

  getState(): StageState {
    return { ...this.state };
  }

  /**
   * The DisplayInfo compatibility shim, built on demand for `GET /api/displays`.
   *
   * It used to be stored on StageState and broadcast to every client, but nothing
   * in the app read it — each view wanted a name (on the Output) or a kind (on the
   * routed View). Only external callers still ask for this shape, and they ask over
   * HTTP, so it is assembled here instead of riding in every push.
   */
  getDisplays(): DisplayInfo[] {
    return this.state.outputs.map((o) => {
      const view = o.viewId ? this.state.views.find((v) => v.id === o.viewId) ?? null : null;
      return { id: o.id, name: o.name, kind: view?.kind ?? "slots", ndiSource: view?.ndiSource ?? null };
    });
  }

  // ── Service type ──────────────────────────────────────────────────────

  async listServiceTypes(acct = pcoHttp.account()): Promise<ServiceTypeDTO[]> {
    // The account read is this method's not-configured check, ahead of the read.
    return pcoServicesApi.listServiceTypes(acct);
  }

  /**
   * Follow another service type: in Auto with its nearest upcoming plan (none
   * when it has none), in Manual with no plan until one is picked. ONE
   * operation with one turn: in Auto the type's plans are read first and the
   * type and plan written together, never a second operation stepping on from
   * whatever is followed by the time the first lands. Manual reads no plans.
   * The type is what the operator asked for: a plan read that fails does not
   * lose it. The type is followed with no plan, and the failure is said and
   * handed back once it is. (Auto turned on while the type's own read is out
   * has its own scan, which chooses a plan.)
   */
  async setServiceType(id: string): Promise<StageState> {
    const acct = pcoHttp.account();
    const turn = ++this.planTurns;
    const types = await pcoServicesApi.listServiceTypes(acct);
    const found = types.find((t) => t.id === id);
    if (!found) throw new Error(`Service type ${id} not found`);
    const plans =
      this.state.planMode === "auto"
        ? await pcoServicesApi.listUpcomingPlans(id, acct).then(
            (list) => ({ list }),
            (err: unknown) => ({ err }),
          )
        : null;
    if (this.planTurnSuperseded(turn, "choice", `setServiceType ${id}`)) return this.state;
    this.planTurnApplied(turn, "service type");

    const auto = this.state.planMode === "auto" && plans !== null;
    const plan = auto && "list" in plans ? (plans.list[0] ?? null) : null;
    console.log(`[stage-controller] setServiceType → ${scrub(id)} (${scrub(found.name)}), plan ${scrub(plan?.id ?? "none")}`);
    if (auto && "err" in plans) {
      console.warn("[stage-controller] setServiceType: the type's plans could not be read, so it is followed with no plan until they can be:", scrub(id), scrubError(plans.err));
    }
    await this.applyFollowed(found, plan);
    if (auto && "err" in plans) throw plans.err;
    return this.state;
  }

  // ── Plans ──────────────────────────────────────────────────────────────

  /**
   * Plans for the manual picker: the last 30 days, then everything upcoming.
   *
   * Past plans are here and in findPlan, which looks up any plan this offers so
   * the picker can choose it. Auto selection and the reconnect windows use
   * `listUpcomingPlans` directly, so neither can land on a service that has
   * already happened.
   */
  async listPlans(serviceTypeId: string): Promise<PlanDTO[]> {
    const acct = pcoHttp.account();
    // Refused here, not by the read: readPlans would log it as an outage of the type.
    pcoId("serviceTypeId", serviceTypeId);
    return (await this.readPlans(serviceTypeId, acct)).plans;
  }

  /**
   * `listPlans`, and whether its recent half came back. A failed recent read still leaves
   * the upcoming plans, which is what the picker wants; a caller that must not mistake the
   * shorter list for the whole one reads `recentFailed`.
   */
  private async readPlans(serviceTypeId: string, acct: PcoAccount): Promise<{ plans: PlanDTO[]; recentFailed: boolean }> {
    let recentFailed = false;
    // Said once per outage of the type, not once per list: every open picker asks.
    const key = `recent:${serviceTypeId}`;
    const [past, future] = await Promise.all([
      this.reads
        .read(key, () => pcoServicesApi.listRecentPlans(serviceTypeId, acct), {
          outage: {
            key,
            back: (note) => `[plans] the last 30 days of plans for service type ${scrub(serviceTypeId)} can be read again${note}`,
            down: (cause, note) =>
              `[plans] the last 30 days of plans could not be read for service type ${scrub(serviceTypeId)}, so only its upcoming plans are listed: ${cause}${note}`,
          },
        })
        .catch(() => {
          recentFailed = true;
          return [] as PlanDTO[];
        }),
      pcoServicesApi.listUpcomingPlans(serviceTypeId, acct),
    ]);
    // Oldest → newest, and de-duplicated: a plan happening today can come back
    // from both filters depending on where PCO draws the line.
    const seen = new Set(future.map((p) => p.id));
    return {
      plans: [
        ...past.filter((p) => !seen.has(p.id)).reverse().map((p) => ({ ...p, past: true })),
        ...future,
      ],
      recentFailed,
    };
  }

  /**
   * A plan of this type by id, from the window the manual picker offers
   * (listPlans): the upcoming plans, then the last 30 days, read only when the
   * plan is not upcoming. Null when neither has it.
   *
   * NOT readPlans: that one swallows a failed read of the last 30 days, which is
   * right for a list and wrong for a lookup. Here a failed read throws, so
   * "Planning Center could not say" is never mistaken for "no such plan".
   *
   * @param upcoming the type's upcoming plans, when the caller already holds them.
   */
  private async findPlan(serviceTypeId: string, id: string, upcoming?: PlanDTO[], acct = pcoHttp.account()): Promise<PlanDTO | null> {
    const ahead = upcoming ?? (await pcoServicesApi.listUpcomingPlans(serviceTypeId, acct));
    const found = ahead.find((p) => p.id === id);
    if (found) return found;
    const recent = await pcoServicesApi.listRecentPlans(serviceTypeId, acct);
    return recent.find((p) => p.id === id) ?? null;
  }

  /**
   * Every allowed service type's plans in one dated list, for the editor's plan
   * switcher.
   *
   * NOT `listPlans` per type at the call site: the switcher walks plans by date
   * across types, and a client stitching several lists together would have to
   * repeat the window, the ordering and the "never drop the current plan" rule.
   *
   * Never throws and never 5xx's. When Planning Center cannot be reached the last
   * good list is returned with `unavailable` set, and an empty list with
   * `unavailable` when there was no cache — the editor can still edit the plan
   * the machine is already on, and the switcher says why it cannot offer more.
   * That answer is held for thirty seconds, and callers who ask while a read is
   * in flight share it: every open page asks, and each asking Planning Center
   * on its own kept a 429 episode going.
   *
   * A type that fails on its own does NOT fail the list: its plans are missing
   * and the failure is logged, because one unreachable service type is not
   * evidence about the other five. The types that could not be read in full, whether
   * the type or only its recent plans, are named in `incompleteTypeIds`: a reader that
   * keeps its own copy must not take their absent plans for deleted ones.
   */
  async getUpcomingPlanList(days: number): Promise<UpcomingPlansDTO> {
    // Read once: the read, its key, its cache entry and a held outage are all for
    // this allowlist, whatever the operator sets while it runs. Keyed on the ALLOWLIST
    // as well as the window, because the list is built from it: an entry made under
    // another allowlist answers for service types the operator has since turned on or
    // off. setAllowedServiceTypes drops the entries outright; this is the second half.
    const allowed = [...this.state.allowedServiceTypeIds];
    // And for ONE account, read once here: a read that runs across a change of account
    // finishes for the account it began with, under that account's key, and neither a
    // later asker nor the last good list is answered with the other account's plans.
    let acct: PcoAccount;
    try {
      acct = pcoHttp.account();
    } catch (err) {
      return { plans: [], cacheAgeMs: 0, unavailable: errorMessage(err) };
    }
    const key = `${UPCOMING_LIST}:${acct.appId}:${days}|${allowed.join(",")}`;
    try {
      const read = (): Promise<UpcomingList> =>
        this.readUpcomingPlanList(days, allowed, acct).catch((err: unknown) => {
          // One held unavailable answer: a failure replaces any other window's hold.
          if (err instanceof UpcomingUnavailable) {
            this.reads.clear((k) => k.startsWith(`${UPCOMING_LIST}:`) && this.reads.get(k) === undefined);
          }
          throw err;
        });
      const list = await this.reads.read(key, read, {
        // A list missing a type is reused only briefly, so the type is asked for again soon.
        ttl: (l) => (l.incomplete.length > 0 ? UPCOMING_PARTIAL_CACHE_MS : UPCOMING_CACHE_MS),
        // Held briefly: while Planning Center is down every open page asks.
        holdFailureMs: PCO_FAILURE_HOLD_MS,
        isOutage: (err) => err instanceof UpcomingUnavailable,
        coalesce: true,
        keepLastGood: upcomingKept(acct.appId),
        pinLastGood: true,
        outage: {
          key: "upcoming",
          back: (note) => `[plans] upcoming list available again${note}`,
          down: (cause, note) =>
            `[plans] upcoming list unavailable: ${cause}; the answer is held ${scrub(PCO_FAILURE_HOLD_MS / 1000)} s before Planning Center is asked again${note}`,
        },
      });
      // Its age by the clock its TTL runs on: when the entry was written.
      const now = Date.now();
      return { plans: list.plans, cacheAgeMs: now - (this.reads.writtenAt(key) ?? now), ...incompleteOf(list.incomplete) };
    } catch (err) {
      // Planning Center's failure is an answer; anything else is a bug and propagates.
      if (!(err instanceof UpcomingUnavailable)) throw err;
      // The last good list, from any window, with `unavailable` set, or an empty one.
      // Only its rows of types this allowlist covers: it may have been read under
      // another, by a read that was still running when the allowlist changed and was
      // kept after setAllowedServiceTypes dropped the old one, or before an allowlist
      // moved by anything else.
      const last = this.reads.lastGood<UpcomingList>(upcomingKept(acct.appId));
      const plans = (last?.value.plans ?? []).filter((p) => admitsType(allowed, p.serviceTypeId));
      return { plans, cacheAgeMs: last ? Date.now() - last.at : 0, unavailable: err.message };
    }
  }

  /** The list, read whole. Throws UpcomingUnavailable when no type can be read. */
  private async readUpcomingPlanList(days: number, allowed: string[], acct: PcoAccount): Promise<UpcomingList> {
    let all: ServiceTypeDTO[];
    try {
      all = await this.listServiceTypes(acct);
    } catch (err) {
      throw new UpcomingUnavailable(errorMessage(err));
    }
    const types = switcherTypes(all, allowed);
    const w = planWindow(Date.now(), days);
    const currentPlanId = this.state.planId;
    const failures: string[] = [];
    const incomplete: string[] = [];
    const perType = await Promise.all(
      types.map(async (t) => {
        // Once per outage per type, not once per refresh: a partial list is reused for
        // only thirty seconds, so a type that stays down would otherwise repeat its line
        // every thirty seconds until it came back.
        const key = `upcoming:${t.id}`;
        try {
          const read = await this.reads.read(key, () => this.readPlans(t.id, acct), {
            outage: {
              key,
              back: (note) => `[plans] upcoming list: ${scrub(t.name)} can be read again${note}`,
              down: (cause, note) => `[plans] upcoming list incomplete: ${scrub(t.name)} could not be read — ${cause}${note}`,
            },
          });
          if (read.recentFailed) incomplete.push(t.id);
          return toUpcoming(t, read.plans, w, currentPlanId);
        } catch (err) {
          // Returned to the caller as a shortfall in the list, not swallowed: a total
          // failure below becomes `unavailable`, and a partial one is logged above so an
          // operator with a missing type has something to read.
          failures.push(`${t.name}: ${errorMessage(err)}`);
          incomplete.push(t.id);
          return [] as UpcomingPlan[];
        }
      }),
    );

    if (types.length > 0 && failures.length === types.length) throw new UpcomingUnavailable(failures[0]!);
    // One list: a good read ends a held outage and replaces the list, whatever window
    // and allowlist either was for.
    this.reads.clear((key) => key.startsWith(UPCOMING_LIST));

    const plans = sortUpcoming(perType.flat());
    // Said when it changes, not every time the cache expires: a list nobody edited is the
    // same line every five minutes, all week.
    const shape = `${plans.length} plans across ${types.length} types`;
    if (shape !== this.lastRefreshLine) {
      this.lastRefreshLine = shape;
      console.log(`[plans] upcoming list refreshed: ${scrub(plans.length)} plans across ${scrub(types.length)} types`);
    }
    return { plans, incomplete };
  }

  /** The last good switcher list of the account in use, or nothing when none is set. */
  private lastUpcoming(): { value: UpcomingList; at: number } | undefined {
    return pcoHttp.configured ? this.reads.lastGood<UpcomingList>(upcomingKept(pcoHttp.account().appId)) : undefined;
  }

  /** One switcher row from the cached list, for labelling a target that is not
   *  the machine's own plan. Never reaches for the network. */
  private cachedUpcoming(planId: string | null): UpcomingPlan | null {
    if (!planId) return null;
    return this.lastUpcoming()?.value.plans.find((p) => p.planId === planId) ?? null;
  }

  /**
   * A service type's name from the switcher's own cached list.
   *
   * The DEFAULT side of a board has no plan, so there is no plan row to read a
   * type name off — and the type is not necessarily the one the screens are on.
   * Without this, another type's default was named with the LIVE type's name, in
   * the save toast ("Saved the Youth Night default" for a Weekend board)
   * and in the revert and promote confirmations.
   */
  private cachedTypeName(serviceTypeId: string | null): string | null {
    if (!serviceTypeId) return null;
    if (serviceTypeId === this.state.serviceTypeId) return this.state.serviceTypeName;
    return this.lastUpcoming()?.value.plans.find((p) => p.serviceTypeId === serviceTypeId)?.serviceTypeName ?? null;
  }

  /** How the editor's plan switcher steps. Operator setting; changes nothing the
   *  machine follows. */
  async setPlanSwitcherMode(mode: PlanSwitcherMode): Promise<StageState> {
    console.log(`[plans] plan switcher mode → ${scrub(mode)}`);
    await this.commitSetting({ planSwitcherMode: mode });
    this.broadcast();
    return this.state;
  }

  /** Positions for one service type: the one asked for, or the service type
   *  selected in the app (`state.serviceTypeId`) when none is. The slot editor
   *  asks for the type it is EDITING, which is not always the selected one. */
  async listTeamPositions(serviceTypeId?: string): Promise<TeamPositionDTO[]> {
    const acct = pcoHttp.account();
    const id = serviceTypeId ?? this.state.serviceTypeId;
    if (!id) return [];
    return pcoServicesApi.listTeamPositions(id, acct);
  }

  /**
   * Positions for EVERY service type, each tagged with its type.
   *
   * One type at a time: Planning Center rate-limits, and each call is cached per
   * type, so a second look costs nothing. A type that cannot be read is skipped
   * and named in `failed` rather than failing the whole list. The `[pco]` line is
   * one per call, not one per type, so an outage is one line.
   */
  async listAllTeamPositions(): Promise<AllTeamPositionsDTO> {
    const acct = pcoHttp.account();
    const types = await pcoServicesApi.listServiceTypes(acct);
    const positions: TypedTeamPositionDTO[] = [];
    const failed: string[] = [];
    const reasons: string[] = [];
    for (const t of types) {
      try {
        const rows = await pcoServicesApi.listTeamPositions(t.id, acct);
        for (const r of rows) positions.push({ ...r, serviceTypeId: t.id, serviceTypeName: t.name });
      } catch (err) {
        failed.push(t.name);
        reasons.push(`${t.name}: ${errorMessage(err)}`);
      }
    }
    if (failed.length > 0) {
      console.warn(`[pco] team positions read failed for ${scrub(String(failed.length))} of ${scrub(String(types.length))} service types (${scrubCause(reasons.join("; "))})`);
    }
    return { positions, failed };
  }

  /**
   * Fetch the PCO Services Live countdown for the active plan. Returns null when
   * PCO isn't configured or no plan/service-type is selected (nothing to poll),
   * and when the followed plan moved under both reads fetchLiveReading makes.
   * Never throws for the not-configured case.
   */
  async fetchLive(): Promise<PcoLiveDTO | null> {
    const reading = await this.fetchLiveReading();
    return reading === "unknown" ? null : (reading?.live ?? null);
  }

  /**
   * fetchLive for the live poller: the reading with the plan it was read for, the
   * stamp each recorder checks before it files the reading under the plan it
   * follows. "unknown" when the followed plan moved under the read and again under
   * the read made in its place: no reading of the followed plan, which is not a
   * reading that says nothing is live.
   */
  fetchLiveReading(): Promise<PlanLive | null | "unknown"> {
    return this.readLive(true);
  }

  /** fetchLiveReading, reading once more (`again`) when the followed plan moved while the first read was out. */
  private async readLive(again: boolean): Promise<PlanLive | null | "unknown"> {
    if (!pcoHttp.configured) {
      this.setLastLive(null);
      this.liveStale = false;
      return null;
    }
    const { serviceTypeId, planId } = this.state;
    if (!serviceTypeId || !planId) {
      this.setLastLive(null);
      this.liveStale = false;
      return null;
    }
    let live: PcoLiveDTO;
    try {
      live = await pcoLive.getLive(serviceTypeId, planId);
    } catch (err) {
      // The poller keeps showing the last reading, but a service may have gone
      // live since it: whatever waits for one to end treats this as unknown.
      if (!this.liveStale) {
        console.warn("[pco] live state unknown until Planning Center answers again; server updates and restarts, machine updates and the page deploy wait:", scrubError(err));
      }
      this.liveStale = true;
      throw err;
    }
    const reading: PlanLive = { serviceTypeId, planId, live };
    // The followed plan moved while Planning Center answered: this is the live
    // state of a plan no longer followed, and kept it would stand for the new
    // one's, on the displays, in the recorders and on the public page. Rare (a
    // switch with a read out), so said each time.
    if (!isReadFor(reading, this.state)) {
      const next = again ? "reading the followed plan now" : "the live state is unknown until the next read";
      console.log(`[pco] ${scrub(`dropped a live reading for plan ${planId}: the followed plan changed while it was read; ${next}`)}`);
      return again ? this.readLive(false) : "unknown";
    }
    if (this.liveStale) {
      console.log("[pco] live state known again");
      // Planning Center answers again: a rollover waiting out its backoff tries
      // on the next tick rather than up to fifteen minutes later.
      this.rolloverRetry = null;
    }
    this.liveStale = false;
    // Remembered for the auto-update guard (don't update mid-service).
    this.setLastLive(reading);
    this.noteIfKnown();
    return reading;
  }

  private setLastLive(reading: PlanLive | null): void {
    this.lastLive = reading?.live ?? null;
    this.lastLiveFor = reading ? { serviceTypeId: reading.serviceTypeId, planId: reading.planId } : null;
    this.leftLive = null;
  }

  /** After the followed plan or service type moved: the reading of the plan left
   *  is no reading of this one, so it goes. Applying the plan already followed
   *  (auto mode re-choosing it, a refresh) keeps it, mid-service included. */
  private dropLiveOfLeftPlan(): void {
    if (this.lastLiveFor && isReadFor(this.lastLiveFor, this.state)) return;
    const left = this.lastLive ? leftPlanService(this.lastLive) : this.leftLive;
    this.setLastLive(null);
    this.leftLive = left;
  }

  /**
   * Why fetchLive is, or is not, giving the recorders a reading: the same three
   * tests, in the same order, as its early returns and its catch. Read-only; for
   * a caller that must say why nothing is ticking (History's refusal of an edit
   * to a recording that is still open).
   */
  liveFeedState(): "off" | "no-plan" | "unreachable" | "reading" {
    if (!pcoHttp.configured) return "off";
    if (!this.state.serviceTypeId || !this.state.planId) return "no-plan";
    return this.liveStale ? "unreachable" : "reading";
  }

  /** Whether Planning Center's live reading is current: always without Planning
   *  Center or a followed plan; with them, once a read has succeeded and none has
   *  failed since. */
  liveKnown(): boolean {
    if (!pcoHttp.configured) return true;
    if (!this.state.serviceTypeId || !this.state.planId) return true;
    return this.lastLive !== null && !this.liveStale;
  }

  /**
   * Whether the service times and the live state are known well enough to restart
   * a Mac's outputs on: always without Planning Center; with it, once the windows
   * have been computed and, when a plan is followed, its live state read and
   * not failed since. Just after a restart, and while Planning Center cannot be
   * reached, they are not.
   */
  serviceTimesKnown(): boolean {
    // Until the integrations have loaded Planning Center's credentials (or said it is
    // off), a box that has them reads as one that has none: not known.
    if (!this.pcoCredentialsLoaded) return false;
    if (!pcoHttp.configured) return true;
    return serviceWindow.isKnown() && this.liveKnown();
  }

  /** When an unknown service state stops holding a restart: UNKNOWN_HOLD_MS after boot
   *  or the last time the state was known, whichever is later. */
  unknownHoldEndsAt(): number {
    return Math.max(this.bootAt, this.lastKnownAt) + UNKNOWN_HOLD_MS;
  }

  /** After a good read: restarts the unknown-state hold's clock only if the state is now known. */
  private noteIfKnown(): void {
    if (this.serviceTimesKnown()) this.lastKnownAt = Date.now();
  }

  /** Latest PCO live snapshot (null if none fetched yet) — for the update-lock guard. */
  getLastLive(): PcoLiveDTO | null {
    return this.lastLive;
  }

  /** For the update guard alone (service-activity.ts; service-activity.test.ts
   *  pins it to that one caller): after a plan switch with no read of the new
   *  plan yet, what is kept of the plan left, whose records are still open. */
  getLeftPlanService(): LeftPlanService | null {
    return this.leftLive;
  }

  /** The latest PCO live snapshot with the plan it was read for, or null: for the
   *  ServiceCue publisher, which sends it only while that plan is followed. */
  getLiveReading(): PlanLive | null {
    return this.lastLive && this.lastLiveFor ? { ...this.lastLiveFor, live: this.lastLive } : null;
  }

  /**
   * Advance / rewind the PCO Services Live timer (same as PCO's own next/previous
   * item controls). Throws when PCO isn't configured, no plan is selected, or PCO
   * rejects the action (e.g. the account isn't a live controller).
   */
  async controlLive(direction: "next" | "previous"): Promise<void> {
    const acct = pcoHttp.account();
    if (!this.state.serviceTypeId || !this.state.planId) throw new Error("No plan selected");
    await pcoLive.controlLive(this.state.serviceTypeId, this.state.planId, direction, acct);
  }

  // ── Plan attachments (e.g. stage plot) ──────────────────────────────────

  /** Files attached to the active plan. Empty when unconfigured / no plan. */
  async listPlanAttachments(): Promise<PcoAttachmentDTO[]> {
    if (!pcoHttp.configured) return [];
    if (!this.state.serviceTypeId || !this.state.planId) return [];
    return pcoServicesApi.listPlanAttachments(
      this.state.serviceTypeId,
      this.state.planId,
    );
  }

  /**
   * The active plan's full rundown (items + note-category columns) for the
   * ServiceCue / SPL-rundown dashboards. Empty when unconfigured / no plan.
   * `noteCategories` is the canonical column order, narrowed to those actually
   * used by at least one item.
   */
  async listCurrentPlanItems(): Promise<PlanItemsDTO> {
    const pair = this.followed();
    const empty: PlanItemsDTO = { planId: pair.planId, items: [], noteCategories: [] };
    if (!pcoHttp.configured) return empty;
    if (!pair.serviceTypeId || !pair.planId) return empty;
    const acct = pcoHttp.account();
    const [items, categories] = await Promise.all([
      pcoServicesApi.listPlanItems(pair.serviceTypeId, pair.planId, acct),
      this.noteCategoryOrder(pair.serviceTypeId, acct),
    ]);
    // Labelled with the plan they were read for, never one followed since.
    return { planId: pair.planId, items, noteCategories: columnsInOrder(items, categories) };
  }

  /**
   * Planning Center's order for a service type's note categories, for a rundown's columns.
   *
   * The order is all this decides: which columns a rundown has comes from its items' own
   * notes. So a failed read is not the rundown's failure, as it was while this threw
   * through the Promise.all beside the items and blanked the ServiceCue page, the public
   * page and the plan items over one failed request. It falls back to the order last read,
   * or none (the items' own order). The note-categories route and Home's row read the
   * categories themselves, and still fail.
   */
  private noteCategoryOrder(serviceTypeId: string, acct = pcoHttp.account()): Promise<string[]> {
    return this.rundownPart({
      acct,
      what: "note categories",
      serviceTypeId,
      keep: serviceTypeId,
      read: () => pcoServicesApi.listItemNoteCategories(serviceTypeId, acct),
      none: { value: [], without: "their columns in the order the items use them" },
    });
  }

  /**
   * One read that only dresses a rundown whose items were read: its column order,
   * service times, time zone or row colours. Never rejects.
   *
   * A failure answers with the part's last good value (kept per account and `keep`: the plan for
   * its times, the service type for its categories), so a degraded rundown is the one
   * last served rather than an emptied one: the public page's publisher keeps its last
   * good copy only for a failed read, and would otherwise replace a good page with one
   * in the wrong zone, without its projected clock or row colours. Only with nothing
   * read yet does it answer `none`. Said once per outage on [pco], keyed by the part
   * and, for a per-type read, its service type: an org-wide read (`serviceTypeId`
   * null) is one outage however many types' rundowns ask.
   */
  private async rundownPart<T>(part: {
    /** Part of every key: two accounts never share a read or a kept answer. */
    acct: PcoAccount;
    what: string;
    serviceTypeId: string | null;
    /** What the part is for within the account; none for an org-wide part. */
    keep?: string;
    read: () => Promise<T>;
    none: { value: T; without: string };
  }): Promise<T> {
    const { what, serviceTypeId, read, none } = part;
    const keepKey = `${what}:${part.acct.appId}${part.keep === undefined ? "" : `:${part.keep}`}`;
    const forWhom = serviceTypeId === null ? "" : ` for service type ${serviceTypeId}`;
    const kept = () => this.reads.lastGood<T>(keepKey);
    try {
      return await this.reads.read(keepKey, read, {
        keepLastGood: keepKey,
        outage: {
          key: serviceTypeId === null ? what : `${what}:${serviceTypeId}`,
          back: (note) => `[pco] ${scrub(what)}${scrub(forWhom)} can be read again${note}`,
          down: (cause, note) =>
            `[pco] ${scrub(what)}${scrub(forWhom)} could not be read (${cause}); rundowns still answer, ${scrub(kept() ? `with the ${what} last read` : none.without)}${note}`,
        },
      });
    } catch {
      const last = kept();
      return last ? last.value : none.value;
    }
  }

  // ── Pre-service checklist, sourced from Planning Center plan notes ───────
  //
  // The checklist an operator ticks off here is the note their team lead already
  // writes on the plan each week. Nothing is authored in this app, deliberately:
  // a second copy would go stale the first week somebody edited one and not the
  // other, and the PCO note is the one the rest of the team already reads.

  /**
   * The active plan's checklist: the chosen plan notes, flattened to rows, with
   * this plan's ticks applied.
   *
   * Returns an empty, `unconfigured: false` result when PCO is not connected or
   * no plan is selected — there is nothing to configure yet in either case, and
   * telling somebody to pick a note category before they have connected PCO is
   * advice they cannot act on.
   */
  async listPlanChecklist(): Promise<PlanChecklistDTO> {
    const planId = this.state.planId;
    const empty: PlanChecklistDTO = { planId, rows: [], unconfigured: false };
    if (!pcoHttp.configured) return empty;
    if (!this.state.serviceTypeId || !planId) return empty;

    const settings = await settingsStore.get();
    const categories = settings.checklistNoteCategories ?? [];
    const teams = settings.checklistNoteTeams ?? [];
    if (categories.length === 0 && teams.length === 0) {
      return { planId, rows: [], unconfigured: true };
    }

    const notes = await pcoServicesApi.listPlanNotes(
      this.state.serviceTypeId,
      planId,
    );
    const ticked = new Set(checklistTicksStore.get(planId));
    const rows = planChecklistItems(selectNotes(notes, categories, teams)).map((item) => ({
      ...item,
      done: ticked.has(item.key),
    }));
    return { planId, rows, unconfigured: false };
  }

  /**
   * Tick or untick one row, and hand back the whole list as it now stands.
   *
   * Returning the list rather than void is what stops the UI having to guess:
   * the caller renders what the server says instead of applying its own optimism
   * and hoping the two agree. The store's write is awaited, so a failed save
   * reaches the operator instead of looking saved until the next restart.
   */
  async setChecklistTick(key: string, done: boolean): Promise<PlanChecklistDTO> {
    const planId = this.state.planId;
    if (!planId) throw new Error("No plan is selected, so there is nothing to tick");
    await checklistTicksStore.set(planId, key, done);
    return this.listPlanChecklist();
  }

  /** Clear every tick on the active plan — "start this week over". */
  async clearChecklistTicks(): Promise<PlanChecklistDTO> {
    const planId = this.state.planId;
    if (!planId) throw new Error("No plan is selected, so there is nothing to clear");
    await checklistTicksStore.clear(planId);
    return this.listPlanChecklist();
  }

  /**
   * Choose which plan notes feed the checklist.
   *
   * Stored as NAMES because that is what a note carries. A category renamed in
   * PCO stops matching, which is the right behaviour: the operator renamed the
   * thing they were pointing at, and silently following a rename would be a
   * guess about intent this app is not entitled to make.
   *
   * Two independent lists, and each is optional — an omitted one is KEPT, the
   * way setBarItems keeps the set it was not given. `[]` is a real value
   * meaning "match nothing", so it must stay distinguishable from "not sent":
   * this took both lists positionally and cleared whichever the caller could
   * not name.
   */
  async setChecklistSources(next: { categories?: string[]; teams?: string[] }): Promise<StageState> {
    const clean = (xs: string[]) => [...new Set(xs.map((x) => x.trim()).filter(Boolean))];
    // An OMITTED list is kept, not cleared: a body naming only one of the two
    // used to wipe the other and answer 200. And each list is cleaned ONCE and
    // reused for both the patch and the state — calling clean() per destination
    // made what is saved and what is broadcast two independent computations of
    // the same thing, which is only harmless while they agree.
    const categories = next.categories === undefined
      ? this.state.checklistNoteCategories
      : clean(next.categories);
    const teams = next.teams === undefined ? this.state.checklistNoteTeams : clean(next.teams);
    await settingsStore.patch({
      checklistNoteCategories: categories,
      checklistNoteTeams: teams,
    });
    this.state = {
      ...this.state,
      checklistNoteCategories: categories,
      checklistNoteTeams: teams,
    };
    console.log(
      `[stage-controller] setChecklistSources categories=${scrub(categories.length)} teams=${scrub(teams.length)}`,
    );
    this.broadcast();
    return this.state;
  }

  /**
   * The plan-note categories and team names this service type actually offers,
   * for the settings picker.
   *
   * Read live rather than stored: a category renamed in PCO must show up under
   * its new name, and a picker built from a stale copy is how somebody ends up
   * choosing an option that matches nothing.
   */
  async listChecklistSources(): Promise<{ categories: string[]; teams: string[] }> {
    const none = { categories: [], teams: [] };
    if (!pcoHttp.configured || !this.state.serviceTypeId) return none;
    const [categories, teams] = await Promise.all([
      pcoServicesApi.listPlanNoteCategories(this.state.serviceTypeId),
      pcoServicesApi.listTeamNames(this.state.serviceTypeId),
    ]);
    return { categories, teams };
  }

  /**
   * This month's Planning Center Calendar, already bucketed into squares.
   *
   * Built here, never in the browser. The squares are calendar DAYS, and which
   * day an instant falls on is a question only the app time zone can answer —
   * see calendar-grid.ts. The renderer gets days and a zone, not instants and a
   * guess.
   *
   * `monthOffset` 0 — the default and the only value the broadcaster ever uses —
   * is the CURRENT month in the app's zone, so the grid rolls over by itself with
   * no state to go stale on a display nobody touches for a year. A non-zero
   * offset is a one-shot answer to an operator paging back or forward; nothing
   * subscribes to it, because a past month is not going to change under them.
   *
   * A failure to reach PCO PROPAGATES — the route answers 502 and the display
   * says it could not read the calendar. An empty grid would be a lie, and a
   * month that quietly empties itself is exactly the kind of absence nobody
   * reports.
   */
  async getCalendarGrid(viewId: string | null, monthOffset = 0): Promise<CalendarGrid> {
    const zone = appTimeZone();
    // Throws on an offset outside the paging bound, which the route turns into a
    // 400. A silent clamp would draw a different month than the one asked for and
    // say nothing about it.
    const anchorIso = monthAnchor(monthOffset, zone);
    // Not configured is not an error: a display routed to a calendar before
    // Planning Center is connected should draw an empty month, and the renderer
    // reads pcoConfigured off the state it already has to say which it is.
    if (!pcoHttp.configured) return buildGrid([], anchorIso, zone);

    // Empty is NOT an empty filter — it is no filter, and PCO is asked for
    // everything. See View.calendarSources for why that is the opposite of the
    // checklist's rule.
    // No re-filtering of the ids: setViewCalendarFilters is the only writer and
    // it trims, drops blanks and de-duplicates on the way in.
    const view = viewId ? this.state.views.find((v) => v.id === viewId) ?? null : null;
    const calendarIds = (view?.calendarSources ?? []).map((s) => s.id);
    const tagIds = (view?.calendarTags ?? []).map((s) => s.id);

    const { fromIso, toIso } = gridWindow(anchorIso, zone);
    const events = await pcoCalendarService.listEventInstances({
      fromIso,
      toIso,
      calendarIds,
      tagIds,
    });
    return buildGrid(events, anchorIso, zone);
  }

  /**
   * The org's calendars and tags, for the two pickers.
   *
   * Read live rather than stored, for the reason listChecklistSources is: a tag
   * renamed in Planning Center must appear under its new name, and a picker
   * built from a remembered copy is how somebody chooses an option that matches
   * nothing and cannot tell why their calendar is empty.
   */
  async listCalendarSources(): Promise<{ calendars: CalendarSourceDTO[]; tags: CalendarTagDTO[] }> {
    if (!pcoHttp.configured) return { calendars: [], tags: [] };
    const [calendars, tags] = await Promise.all([
      pcoCalendarService.listCalendars(),
      pcoCalendarService.listCalendarTags(),
    ]);
    return { calendars, tags };
  }

  /**
   * Which calendars and tags a calendar View draws.
   *
   * Both lists are stored WHOLE — an id with the name it read as when it was
   * chosen. Unlike setViewServiceCueLayout, an id PCO no longer offers is NOT
   * refused: a tag deleted in Planning Center would then either silently widen
   * the filter or fail every save the operator makes afterwards. It is kept, and
   * the picker shows it marked, so the choice is visible and theirs to remove.
   */
  async setViewCalendarFilters(
    id: string,
    calendarSources: CalendarSelection[],
    calendarTags: CalendarSelection[],
  ): Promise<StageState> {
    const clean = (list: CalendarSelection[]): CalendarSelection[] => {
      const seen = new Set<string>();
      const out: CalendarSelection[] = [];
      for (const s of list) {
        const sid = typeof s?.id === "string" ? s.id.trim() : "";
        if (!sid || seen.has(sid)) continue;
        seen.add(sid);
        out.push({ id: sid, name: typeof s.name === "string" ? s.name : "" });
      }
      return out;
    };
    return this.patchViewInTurn(
      id,
      "views:setCalendarFilters",
      { calendarSources: clean(calendarSources), calendarTags: clean(calendarTags) },
      `[stage-controller] setViewCalendarFilters id=${scrub(id)} calendars=${scrub(calendarSources.length)} tags=${scrub(calendarTags.length)}`,
    );
  }

  // ── ServiceCue ──────────────────────────────────────────────────────────

  async listServiceCueLayouts(): Promise<ServiceCueLayout[]> {
    return serviceCueLayoutsStore.load();
  }

  /**
   * Bulk replace — the settings UI manages the whole array and saves it.
   *
   * Views referencing a preset that this save removes are cleared to "all
   * columns" rather than left pointing at nothing. A dangling id degrades in the
   * worst way available: `resolveServiceCueSpec` treats an unresolved preset the
   * same as none and renders EVERY note category, so a display configured for
   * one department quietly starts showing every other department's notes — and
   * the settings picker shows a blank trigger, because the stored value matches
   * no option, so there is nothing on screen to explain it.
   */
  async saveServiceCueLayouts(layouts: ServiceCueLayout[]): Promise<ServiceCueLayout[]> {
    try {
      layouts = await serviceCueLayoutsStore.save(layouts);
    } catch (err) {
      if (err instanceof LayoutNameRefused) console.log(`[servicecue] refused a layout save: ${scrubCause(err.message)}`);
      throw err;
    }
    // A stored layout the reader skips is still the operator's, so a view pinned to it keeps its pin.
    const live = new Set([...layouts.map((l) => l.id), ...(await serviceCueLayoutsStore.unreadableIds())]);
    await this.viewWrites.enqueue(async () => {
      const orphaned = this.state.views.filter(
        (v) => v.serviceCueLayoutId && !live.has(v.serviceCueLayoutId),
      );
      if (orphaned.length > 0) {
        console.log(
          `[stage-controller] ${scrub(orphaned.length)} view(s) referenced a deleted ServiceCue layout — ` +
            `cleared to all columns: ${scrub(orphaned.map((v) => v.name).join(", "), 600)}`,
        );
        const views = this.state.views.map((v) =>
          v.serviceCueLayoutId && !live.has(v.serviceCueLayoutId) ? { ...v, serviceCueLayoutId: null } : v,
        );
        await this.commitViews(views);
        this.recomputeResolved();
        this.broadcast();
      }
    });
    return layouts;
  }

  async getServiceCueConfig(): Promise<ServiceCueConfig> {
    return readableConfig(await serviceCueConfigStore.load());
  }

  /** Ids the caller has checked (serviceTypeIdsRefusal); a repeat is stored once. */
  async setServiceCueConfig(serviceTypeIds: string[]): Promise<ServiceCueConfig> {
    const config: ServiceCueConfig = { serviceTypeIds: [...new Set(serviceTypeIds)] };
    await serviceCueConfigStore.save(config);
    return config;
  }

  /** All note-category names PCO knows for a service type (drives the column
   *  picker). Unlike the rundown's `noteCategories`, this is NOT pruned to
   *  categories currently in use, so authors can pre-add a column. */
  async listServiceCueRoles(): Promise<CategoryRole[]> {
    return serviceCueRolesStore.load();
  }

  /** Replace the roles with the settings page's list, checked (rolesRefusal) against the
   *  roles committed when the save runs, inside the store's queue: a check against a read
   *  taken before it judged a list another save had since replaced. Throws RolesRefused,
   *  having written nothing. */
  async saveServiceCueRoles(roles: unknown): Promise<CategoryRole[]> {
    const clean = await serviceCueRolesStore.update((current) => {
      const refusal = rolesRefusal(roles, current);
      if (refusal) throw new RolesRefused(refusal);
      return cleanRoles(roles as CategoryRole[]);
    });
    this.broadcast();
    return clean;
  }

  /**
   * Add a role for any category this service type defines that no role covers yet.
   *
   * Only ever ADDS. Never merges (that guess is the operator's to make) and never
   * removes (a role may cover a category from a different service type).
   *
   * `cats` is what the service type defines, read by the caller so that a failed
   * Planning Center read is told apart from a failed save.
   */
  async seedServiceCueRoles(serviceTypeId: string, cats: string[]): Promise<CategoryRole[]> {
    if (!pcoHttp.configured) {
      // Said, because "Make a role for each" doing nothing is otherwise silent.
      console.log(`[servicecue] made no roles for service type ${scrub(serviceTypeId)}: Planning Center is not connected`);
      return serviceCueRolesStore.load();
    }
    let added: CategoryRole[] = [];
    const next = await serviceCueRolesStore.update((roles) => {
      const covered = new Set(roles.flatMap((r) => r.members.map((m) => m.trim().toLowerCase())));
      const missing = cats.filter((c) => !covered.has(c.trim().toLowerCase()));
      added = missing.length ? seedRoles(missing, roles.map((r) => r.id)) : [];
      return added.length ? [...roles, ...added] : roles;
    });
    if (added.length === 0) {
      // Said, because "Make a role for each" doing nothing is otherwise silent.
      console.log(`[servicecue] made no roles for service type ${scrub(serviceTypeId)}: ${scrub(cats.length ? `all ${cats.length} of its categories are in a role` : "Planning Center listed no categories for it")}`);
      return next;
    }
    console.log(`[servicecue] made ${scrub(added.length)} role(s) for service type ${scrub(serviceTypeId)}: ${scrub(added.map((r) => r.name).join(", "), 600)}`);
    this.broadcast();
    return next;
  }

  async listServiceCueNoteCategories(serviceTypeId: string): Promise<string[]> {
    if (!pcoHttp.configured || !serviceTypeId) return [];
    return pcoServicesApi.listItemNoteCategories(serviceTypeId);
  }

  /** Resolve the rundown for a ServiceCue page. planId picks a specific plan;
   *  otherwise the live plan (when this IS the active type) or the nearest
   *  upcoming plan. `isLive` gates the live-item highlight in the renderer. */
  async getServiceCueRundown(serviceTypeId: string, planId?: string | null): Promise<ServiceCueRundownDTO> {
    const empty: ServiceCueRundownDTO = {
      serviceTypeId, planId: null, planTitle: null, planSeriesTitle: null,
      planDates: null, items: [], noteCategories: [], serviceTimes: [], timeZone: null, isActivePlan: false, isDefaultPlan: true,
    };
    if (!pcoHttp.configured || !serviceTypeId) return empty;
    // One account for every read below, as the live reading takes one.
    const acct = pcoHttp.account();

    const plans = await pcoServicesApi.listUpcomingPlans(serviceTypeId, acct);
    const isActiveType = serviceTypeId === this.state.serviceTypeId;

    /**
     * Resolve a specific plan, looking BEYOND the upcoming list.
     *
     * `listUpcomingPlans` is `filter=future`, so a plan the operator selected by
     * hand from the recent list is not in it. Falling through to `plans[0]` there
     * silently swapped last Sunday's rundown for next week's — on the stage
     * monitor, with the live highlight and countdown gone because the resolved
     * plan was no longer the active one. Nobody would read that as "wrong plan";
     * it just looks like the service has not started.
     */
    const resolve = (id: string): Promise<PlanDTO | null> => this.findPlan(serviceTypeId, id, plans, acct);

    // The plan this page follows when nothing is asked for: the app's own plan on
    // the active type, if it still resolves. When it does not, the default falls
    // to the nearest upcoming plan, and so must the flag below.
    //
    // It only LABELS the page when a planId was asked for (the plan itself is the
    // one named), so a read that fails then must not fail the request: a browse
    // step to a plan in the upcoming list answered without touching the recent
    // list before the label followed the default, and has to keep answering. The
    // label degrades to the comparison it made against the app's own plan, and the
    // failure is said once on /log. With no planId the plan IS the followed one, so
    // there the failure propagates to the caller as it always did.
    let followed: PlanDTO | null = null;
    let followedUnresolved = false;
    if (isActiveType && this.state.planId) {
      try {
        followed = await resolve(this.state.planId);
        const recovered = this.reads.outages.ok(`followed:${serviceTypeId}`, Date.now());
        if (recovered.log) console.log(`[plans] the followed plan can be read again${scrub(recovered.note)}`);
      } catch (err) {
        if (!planId) throw err;
        followedUnresolved = true;
        const decision = this.reads.outages.fail(`followed:${serviceTypeId}`, errorMessage(err), Date.now());
        if (decision.log) {
          console.warn(
            `[plans] could not resolve the followed plan to label a rundown; comparing against the app's own plan instead: ${scrubCause(errorMessage(err))}${scrub(decision.note)}`,
          );
        }
      }
    }
    const plan = planId ? await resolve(planId) : (followed ?? plans[0] ?? null);
    if (!plan) return empty;

    // serviceTypes is cached for 15 minutes, so pulling the item row colors here
    // costs nothing — the colors ride along on a request already being made.
    const [items, categories, serviceTimes, timeZone, serviceTypes] = await Promise.all([
      pcoServicesApi.listPlanItems(serviceTypeId, plan.id, acct),
      this.noteCategoryOrder(serviceTypeId, acct),
      this.rundownPart({
        acct,
        what: "service times",
        serviceTypeId,
        keep: plan.id,
        read: () => pcoLive.listPlanServiceTimes(serviceTypeId, plan.id, acct),
        none: { value: [] as string[], without: "with no service times to anchor the projected clock" },
      }),
      // Org-wide, so one outage however many types ask. Never read: the app's own zone.
      this.rundownPart<string | null>({
        acct,
        what: "the time zone",
        serviceTypeId: null,
        read: () => pcoServicesApi.listOrgTimeZone(acct),
        none: { value: appTimeZone(), without: "in this server's time zone" },
      }),
      this.rundownPart({
        acct,
        what: "service types",
        serviceTypeId: null,
        read: () => pcoServicesApi.listServiceTypes(acct),
        none: { value: [] as ServiceTypeDTO[], without: "with no item row colours" },
      }),
    ]);
    return {
      serviceTypeId,
      planId: plan.id,
      planTitle: plan.title,
      planSeriesTitle: plan.seriesTitle,
      planDates: plan.dates,
      items,
      noteCategories: columnsInOrder(items, categories),
      itemTypeColors: serviceTypes.find((t) => t.id === serviceTypeId)?.itemTypeColors ?? [],
      serviceTimes,
      timeZone,
      isActivePlan: isActiveType && plan.id === this.state.planId,
      isDefaultPlan: isDefaultRundownPlan({
        requestedPlanId: planId ?? null,
        resolvedPlanId: plan.id,
        activeTypePlanId: followedUnresolved ? this.state.planId : (followed?.id ?? null),
        nextUpcomingPlanId: plans[0]?.id ?? null,
      }),
    };
  }

  /**
   * Pick the active plan's attachment matching `match` (case-insensitive filename
   * substring). An empty match falls back to the first PDF, then the first file.
   * Matching by NAME (not id) is what lets a layout object track the stage plot
   * week to week — each plan gets fresh attachment ids.
   */
  async findPlanAttachment(match: string): Promise<PcoAttachmentDTO | null> {
    const list = await this.listPlanAttachments();
    if (list.length === 0) return null;
    const q = match.trim().toLowerCase();
    if (q) {
      // Match the filename OR the item it's attached to (e.g. a generically-named
      // file under an item titled "Stage Plot").
      return (
        list.find(
          (a) =>
            a.filename.toLowerCase().includes(q) || (a.sourceLabel ?? "").toLowerCase().includes(q),
        ) ?? null
      );
    }
    // Empty match → best guess: first PDF, then any image, then any non-audio file.
    const notAudio = (a: PcoAttachmentDTO) => {
      const ct = (a.contentType ?? "").toLowerCase();
      return !ct.startsWith("audio") && ct !== "application/octet-stream";
    };
    return (
      list.find((a) => (a.contentType ?? "").toLowerCase().includes("pdf")) ??
      list.find((a) => (a.contentType ?? "").toLowerCase().startsWith("image")) ??
      list.find(notAudio) ??
      null
    );
  }

  /** Temporary download link for one of the active plan's attachments. */
  async openPlanAttachment(
    attachmentId: string,
    opts?: { fresh?: boolean; version?: string },
  ): Promise<{ url: string; contentType: string | null }> {
    const acct = pcoHttp.account();
    if (!this.state.serviceTypeId || !this.state.planId) throw new Error("No plan selected");
    return pcoServicesApi.openAttachment(this.state.serviceTypeId, this.state.planId, attachmentId, opts, acct);
  }

  /** Plan id we've already auto-advanced away from, so rollover fires once. */
  private autoAdvancedFromPlanId: string | null = null;
  /** Grace period after a plan's service end before auto-mode rolls to the next. */
  private static readonly ROLLOVER_GRACE_MS = 60 * 60 * 1000;
  /** First wait before a rollover that moved nothing is tried again, doubling to
   *  ROLLOVER_RETRY_MAX_MS. The live poller ticks every second. */
  private static readonly ROLLOVER_RETRY_MS = 60 * 1000;
  private static readonly ROLLOVER_RETRY_MAX_MS = 15 * 60 * 1000;
  /** The plan the "auto rollover waits" line was last said for. */
  private rolloverWaitSaidFor: string | null = null;
  /** A rollover from `planId` that moved nothing, and when to try it again. */
  private rolloverRetry: { planId: string; at: number; delayMs: number } | null = null;

  /**
   * Auto mode only: once the current plan's service has ended (+1h grace), roll
   * to the globally-nearest upcoming plan. Called from the live poller. No-op in
   * manual mode, when unconfigured, or when already advanced from this plan.
   */
  async maybeAutoAdvance(): Promise<void> {
    const planId = this.state.planId;
    // A hold is about the plan it was set for. Cleared here, before any return below:
    // an end that cannot be read keeps a hold, but only this plan's.
    if (this.state.rolloverHeld && this.state.rolloverHeld.planId !== planId) this.setRolloverHeld(null);
    if (this.state.planMode !== "auto" || !pcoHttp.configured || !this.state.serviceTypeId || !planId) {
      return this.setRolloverHeld(null);
    }
    if (this.autoAdvancedFromPlanId === planId) return this.setRolloverHeld(null);
    const retry = this.rolloverRetry?.planId === planId ? this.rolloverRetry : null;
    if (retry && Date.now() < retry.at) return this.setRolloverHeld(null);
    // The rollover's scan is as old as the rollover: a pick made while the end
    // is read is newer, and a scan never replaces a newer pick. Nor one pressed just
    // before it that lands while it scans: the plan it was leaving is left.
    const turn = ++this.planTurns;
    const keepSince = this.applied.choice;
    const ended = await this.planEnd(this.state.serviceTypeId, planId);
    // The followed plan can change while its end is read. What came back is about a
    // plan no longer followed: no hold for it, no rollover off the one chosen since.
    if (this.state.planId !== planId) return;
    // An end that cannot be read changes nothing: a held plan stays said, and none is
    // said on a guess.
    if (!ended) return;
    if (!ended.over) return this.setRolloverHeld(null);
    const end = ended.at;

    // A service Planning Center still reports running is not over, however long
    // past its planned end it runs: nothing time-based may stop it. No time limit,
    // as the recorders have none. Said once per plan on the log, and on Home's Needs
    // attention for as long as it holds, with the way to pick another plan.
    if (this.followedPlanLive()) {
      this.setRolloverHeld({ planId, planTitle: this.state.planTitle, planDates: this.state.planDates, endsAt: new Date(end).toISOString() });
      if (this.rolloverWaitSaidFor !== planId) {
        this.rolloverWaitSaidFor = planId;
        const live = this.lastLive!;
        const item = live.currentItemTitle ?? live.label ?? live.currentItemId;
        console.log(
          `[stage-controller] auto rollover waits: plan ${scrub(planId)} ended ${scrub(Math.round((Date.now() - end) / 60_000))} min ago, Planning Center still reports it live (item ${scrub(item)})`,
        );
      }
      return;
    }

    this.setRolloverHeld(null);
    console.log(
      `[stage-controller] auto rollover — plan ${scrub(planId)} ended >1h ago, selecting next`,
    );
    this.autoAdvancedFromPlanId = planId;
    await this.selectGlobalNextPlan({ turn, keepSince }).catch((err) => {
      // Not spent, even with the plan cleared: a scan that cannot read when it ended
      // may follow it again.
      this.autoAdvancedFromPlanId = null;
      console.error("[stage-controller] auto rollover error:", scrubError(err));
    });
    // Auto mode turned off while it scanned: nothing was applied, and the rollover
    // is not spent, so turning it back on rolls over from this plan.
    if (this.state.planMode !== "auto") {
      this.autoAdvancedFromPlanId = null;
      return;
    }
    // A retry is keyed to its plan, so one left behind by a plan that moved is
    // never read again: nothing to clear here.
    if (this.state.planId !== planId) return;
    // Nothing moved: Planning Center could not be read, so the rollover is not
    // spent. Tried again after a wait that doubles, not on the next 1 s tick.
    this.autoAdvancedFromPlanId = null;
    const delayMs = retry ? Math.min(retry.delayMs * 2, StageController.ROLLOVER_RETRY_MAX_MS) : StageController.ROLLOVER_RETRY_MS;
    this.rolloverRetry = { planId, at: Date.now() + delayMs, delayMs };
    console.warn(`[stage-controller] auto rollover — still on plan ${scrub(planId)}; trying again in ${scrub(Math.round(delayMs / 1000))} s`);
  }

  /** What Home's Needs attention says about a held plan. Broadcast only when it changes:
   *  the poller asks every tick. */
  private setRolloverHeld(next: RolloverHeld | null): void {
    const cur = this.state.rolloverHeld;
    if (cur === next) return;
    if (cur && next && cur.planId === next.planId && cur.endsAt === next.endsAt && cur.planTitle === next.planTitle && cur.planDates === next.planDates) return;
    this.state = { ...this.state, rolloverHeld: next };
    this.broadcast();
  }

  /** Whether Planning Center reports the followed plan live: in one of its
   *  items, from a current reading, or from a stale one while its service is near
   *  now (a failing read is not evidence the service stopped). */
  private followedPlanLive(): boolean {
    return this.lastLive !== null && serviceRunning(this.lastLive, { stale: this.liveStale });
  }

  /** Whether the followed plan's service ended more than the rollover grace ago.
   *  An end that cannot be read is not over: the plan is not dropped on a guess. */
  private async followedPlanOver(acct?: PcoAccount): Promise<boolean> {
    if (!this.state.serviceTypeId || !this.state.planId) return false;
    if (this.followedPlanLive()) return false;
    return (await this.planEnd(this.state.serviceTypeId, this.state.planId, acct))?.over === true;
  }

  /**
   * When a plan's service ends, and whether that was more than the rollover grace
   * ago. Null when Planning Center cannot say: no `ends_at`, a failed read, or a
   * time that does not parse. The one reading behind the rollover, the scan it
   * runs and followedPlanOver: three copies disagreed at exactly end + grace, so
   * the rollover fired, the scan picked the same plan back, and a retry was armed.
   * Not the live check: each caller asks that in its own place.
   */
  private async planEnd(serviceTypeId: string, planId: string, acct?: PcoAccount): Promise<{ at: number; over: boolean } | null> {
    // A failed read is "cannot say", which every caller reads as not over: the
    // plan is kept rather than dropped on a guess. Said once per outage of the
    // type, not once per live tick.
    const key = `end:${serviceTypeId}`;
    let endIso: string | null;
    try {
      endIso = await this.reads.read(key, () => pcoLive.getServiceEnd(serviceTypeId, planId, acct), {
        outage: {
          key,
          back: (note) => `[plans] plan service ends can be read again${note}`,
          down: (cause, note) => `[plans] could not read when a plan's service ends, so it is not treated as over: ${cause}${note}`,
        },
      });
    } catch {
      return null;
    }
    const at = endIso ? Date.parse(endIso) : NaN;
    if (!Number.isFinite(at)) return null;
    return { at, over: Date.now() > at + StageController.ROLLOVER_GRACE_MS };
  }

  async setPlan(id: string): Promise<StageState> {
    const acct = pcoHttp.account();
    if (!this.state.serviceTypeId) throw new Error("No service type selected");
    const turn = ++this.planTurns;
    const type = this.followedType();
    // Any plan the manual picker offers, the last 30 days included.
    const found = await this.findPlan(type.id, id, undefined, acct);
    if (!found) throw new Error(`Plan ${id} not found`);
    if (this.planTurnSuperseded(turn, "choice", `setPlan ${id}`)) return this.state;
    this.planTurnApplied(turn, "pick");

    console.log(`[stage-controller] setPlan → ${scrub(id)} (${scrub(found.title)})`);
    await this.applyPicked(type, found, `setPlan ${id}`);
    return this.state;
  }

  async selectNextPlan(): Promise<StageState> {
    const acct = pcoHttp.account();
    if (!this.state.serviceTypeId) throw new Error("No service type selected");

    const turn = ++this.planTurns;
    // Next after the plan followed when it was pressed, of that plan's type.
    const type = this.followedType();
    const from = this.state.planId;
    const plans = await pcoServicesApi.listUpcomingPlans(type.id, acct);
    if (this.planTurnSuperseded(turn, "choice", "selectNextPlan")) return this.state;

    if (plans.length === 0) {
      console.log("[stage-controller] selectNextPlan: no upcoming plans");
      this.planTurnApplied(turn, "pick");
      await this.applyPicked(type, null, "selectNextPlan");
      return this.state;
    }

    // Advance RELATIVE to the current plan, not just plans[0]. PCO's filter=future
    // keeps today's (already-selected) plan in the list, so picking plans[0] left
    // "Next plan" stuck on the current plan. Find the current plan and step to the
    // one after it; if it isn't in the upcoming list (it's already past), jump to
    // the nearest upcoming.
    const idx = from ? plans.findIndex((p) => p.id === from) : -1;
    const next = idx >= 0 ? plans[idx + 1] : plans[0];
    if (!next) {
      console.log("[stage-controller] selectNextPlan: already at the last upcoming plan");
      return this.state;
    }
    console.log(`[stage-controller] selectNextPlan → ${scrub(next.id)} (${scrub(next.title)})`);
    this.planTurnApplied(turn, "pick");
    await this.applyPicked(type, next, "selectNextPlan");
    return this.state;
  }

  /** The service type followed now, as a pick remembers what it looked up. */
  private followedType(): { id: string; name: string } {
    const id = this.state.serviceTypeId!;
    return { id, name: this.state.serviceTypeName ?? id };
  }

  /**
   * Apply a pick (setPlan, Next plan): its plan, or no plan, under the service
   * type it was looked up in. An auto-mode scan that started after the pick can
   * move the type while the pick reads Planning Center; the pick still wins (it
   * applied later), and brings its type back in the SAME write as its plan, with
   * no await between the pick's last turn check and that write: a newer scan or
   * pick landing during the loads and the save that follow finds a whole choice
   * to supersede, never a type put back without its plan.
   */
  private async applyPicked(type: { id: string; name: string }, plan: PlanDTO | null, what: string): Promise<void> {
    if (this.state.serviceTypeId !== type.id) {
      console.log(
        `[stage-controller] ${scrub(what)} puts back its service type ${scrub(type.id)}: a scan moved to ${scrub(this.state.serviceTypeId ?? "none")} while it read Planning Center`,
      );
    }
    await this.applyFollowed(type, plan);
  }

  /** Whether something that started after `turn` has applied: an operator
   *  choice, for a choice; anything, for a scan. Said when it has. */
  private planTurnSuperseded(turn: number, of: "scan" | "choice", what: string): boolean {
    const [newest, by] = of === "scan" ? [this.applied.scan, this.applied.scanBy] : [this.applied.choice, this.applied.choiceBy];
    if (newest <= turn) return false;
    console.log(`[stage-controller] ${scrub(what)} dropped: superseded by ${scrub(PLAN_TURN_SAID[by])} (now plan ${scrub(this.state.planId ?? "none")})`);
    return true;
  }

  /** `turn` is applying now: it supersedes every older scan, and a pick or a
   *  service type also every older pick. */
  private planTurnApplied(turn: number, by: PlanTurnKind): void {
    if (turn > this.applied.scan) this.applied = { ...this.applied, scan: turn, scanBy: by };
    // A mode change is not a choice of plan: a pick still being looked up survives it.
    if ((by === "pick" || by === "service type") && turn > this.applied.choice) this.applied = { ...this.applied, choice: turn, choiceBy: by };
  }

  /**
   * Cross-service-type auto-follow: finds the nearest upcoming plan across all
   * allowed service types and switches to it. Empty allowedServiceTypeIds = all
   * service types are candidates.
   *
   * The scan reads Planning Center for seconds (12.7 s measured on a large
   * account), and a newer scan, an operator's pick or a mode change can land
   * meanwhile: it applies nothing once anything that started after it has
   * applied, or auto mode is off (planTurns). A scan is as old as what caused
   * it: the hourly timer or Refresh now (a turn taken here, as they call it),
   * or, passed in as `turn`, the press of Auto, a change of the allowed types,
   * or the rollover, each taken when it began, never after an await.
   */
  async selectGlobalNextPlan(opts: ScanOptions = {}): Promise<StageState> {
    const { failed } = await this.scan(opts);
    if (failed) throw failed.err;
    return this.state;
  }

  /** The scan, and how it ended. One that leaves Auto with no plan is tried again each
   *  minute (retryFirstRefresh): there is no plan left to roll over from. */
  private async scan(opts: ScanOptions): Promise<ScanEnd> {
    const scan = await this.scanForPlan(opts.turn ?? ++this.planTurns, opts).catch((err: unknown): ScanEnd => ({ end: "unread", failed: { err } }));
    // The start says its own.
    if (this.planOwed(scan) && this.firstRefreshFailedAt === null && !this.firstRefreshRunning) {
      this.firstRefreshFailedAt = Date.now();
      console.warn("[stage-controller] no plan is followed, as the scan for one did not finish; trying again every minute until one does");
    }
    return scan;
  }

  /** Whether a scan left Auto with no plan and no answer. "None" is no choice to keep. */
  private planOwed({ end }: ScanEnd): boolean {
    return (end === "unread" || end === "dropped") && this.state.planMode === "auto" && !this.state.planId;
  }

  private async scanForPlan(turn: number, { surfaceHold = false, keepSince }: ScanOptions): Promise<ScanEnd> {
    const acct = pcoHttp.account();
    const what = `plan scan from plan ${this.state.planId ?? "none"}`;
    const overtaken = (): boolean => {
      // Thrown, not dropped: a restore that fails leaves this scan still to be made.
      if (this.backgroundPaused) throw new Error("a config restore is landing, so no plan was chosen");
      if (this.state.planMode !== "auto") {
        console.log(`[stage-controller] ${scrub(what)} dropped: auto mode was turned off while Planning Center was read`);
        return true;
      }
      return this.planTurnSuperseded(turn, "scan", what) || (keepSince !== undefined && this.state.planId !== null && this.planTurnSuperseded(keepSince, "choice", what));
    };
    // What fails here failed after Planning Center answered.
    const follow = (end: ScanEnd["end"], type: { id: string; name: string } | null, plan: PlanDTO | null): Promise<ScanEnd> => {
      this.planTurnApplied(turn, "scan");
      return this.applyFollowed(type, plan).then(
        () => ({ end }),
        (err: unknown) => ({ end, failed: { err } }),
      );
    };
    // While Planning Center cannot be read a scan runs every minute, and says nothing new.
    const scans = (line: string): void => {
      if (this.firstRefreshFailedAt === null && !this.reads.outages.failing("scan")) console.log(`[stage-controller] selectGlobalNextPlan — ${scrub(line, Infinity)}`);
    };
    scans("scanning allowed service types");

    const allTypes = await pcoServicesApi.listServiceTypes(acct);
    const allowed = this.state.allowedServiceTypeIds;
    const candidates =
      allowed.length === 0
        ? allTypes
        : allTypes.filter((t) => allowed.includes(t.id));

    scans(`${candidates.length} candidate types: ${candidates.map((c) => c.id).join(", ")}`);

    // For each candidate, fetch its nearest upcoming plan.
    let best: Candidate | null = null;
    let failed = 0;
    // Every type's nearest plan, for the hold below, and why each type that
    // failed did.
    const answered: Candidate[] = [];
    const failures = new Map<string, string>();
    const unread: string[] = [];

    for (const type of candidates) {
      try {
        const plans = await pcoServicesApi.listUpcomingPlans(type.id, acct);
        const recovered = this.reads.outages.ok(`hold:${type.id}`, Date.now());
        if (recovered.log) {
          console.log(`[plans] ${scrub(type.name)}'s plans can be read again; auto mode follows the nearest plan again${scrub(recovered.note)}`);
        }
        if (plans.length === 0) continue;

        // PCO's `filter=future` keeps a plan in the list for the WHOLE service day,
        // even after its service has already ended — so `plans[0]` is frequently the
        // plan that just finished this morning. Walk past any plan whose service
        // ended more than the grace window ago and take the first still-upcoming one.
        // Without this, auto-mode "advances" right back onto the finished plan (its
        // sort_date is the earliest in `future`) and never reaches the real next one.
        // Resolve service ends LAZILY, stopping at the first plan still upcoming.
        // Only the plans that finished today get skipped, so this is normally one
        // lookup and at worst a handful. Resolving all ~25 up front turned every
        // cold cache — which is exactly what a restart after an update leaves —
        // into a burst of concurrent /plan_times calls that PCO answered with 429s.
        let nearest: PlanDTO | null = null;
        for (const p of plans) {
          if ((await this.planEnd(type.id, p.id, acct))?.over) {
            // Never the followed plan while Planning Center reports it live: a
            // service running long is not finished, whatever its planned end.
            const liveNow = p.id === this.state.planId && type.id === this.state.serviceTypeId && this.followedPlanLive();
            if (!liveNow) continue; // finished plan still lingering in filter=future — skip it
          }
          nearest = p; // service still upcoming / within grace, or end unknown
          break;
        }
        if (!nearest) continue; // every future plan for this type has already ended
        answered.push({ type, plan: nearest });

        if (
          best === null ||
          (nearest.sortDate !== null &&
            (best.plan.sortDate === null || nearest.sortDate < best.plan.sortDate))
        ) {
          best = { type, plan: nearest };
        }
      } catch (err) {
        failed++;
        failures.set(type.id, errorMessage(err));
        unread.push(`${scrub(type.name)} (${type.id})`);
      }
    }
    if (failed > 0) {
      const why = [...new Set(failures.values())].join("; ");
      this.reads.outages.fail("scan", why, Date.now(), (note) =>
        console.error(`[plans] could not read the upcoming plans of ${scrub(failed)} of ${scrub(candidates.length)} service types: ${scrub(unread.join(", "), Infinity)}: ${scrubCause(why)}${scrub(note)}`),
      );
    } else this.reads.outages.ok("scan", Date.now(), (note) => console.log(`[plans] auto mode reads every service type's plans again${scrub(note)}`));

    // No plan found while any type failed to read is a failed read, not an
    // empty week: the type that failed may be the one whose plan the screens
    // follow. The plan stays, as it does when the service types themselves
    // cannot be read (that throws above). Clearing it here flipped every
    // plan-following page (/patch, /stageplots, the slot boards) to its default
    // on one failed poll, and back on the next good one. The caller logs the throw.
    // Not for a plan already over: keeping it would hold last Sunday on screen
    // until every type answered. That one clears, and the scan has failed all the
    // same: it is tried again.
    if (!best && failed > 0) {
      if (await this.followedPlanOverSaid(acct)) {
        if (overtaken()) return { end: "dropped" };
        await follow("unread", this.followedType(), null);
      }
      throw new Error(`could not read the upcoming plans of ${failed} of ${candidates.length} service types; ${this.state.planId ? "keeping the current plan" : "no plan is followed"}`);
    }

    // The followed plan's own type failed and another answered with a plan. That
    // answer says nothing about the followed plan, which may well be sooner: the
    // plan holds, and moves only to one another type reports live now.
    const heldReason = this.state.planId && this.state.serviceTypeId ? failures.get(this.state.serviceTypeId) : undefined;
    if (best && heldReason !== undefined && !(await this.followedPlanOverSaid(acct))) {
      const live = await this.liveElsewhere(answered, acct);
      if (!live.candidate) {
        if (overtaken()) return { end: "dropped" };
        this.holdFollowedPlan(candidates, heldReason, live.why, surfaceHold);
        return { end: "held" };
      }
      console.log(
        `[plans] following ${scrub(live.candidate.type.name)}'s plan ${scrub(live.candidate.plan.id)} (${scrub(live.candidate.plan.title)}), live in Planning Center, while the followed plan's service type cannot be read`,
      );
      best = live.candidate;
    }

    if (!best) {
      // No candidate has any upcoming plans — clear plan, keep service type or set null.
      console.log("[stage-controller] selectGlobalNextPlan — no upcoming plans found across all candidates");
      if (overtaken()) return { end: "dropped" };
      return follow("empty", this.state.serviceTypeId ? this.followedType() : null, null);
    }

    if (overtaken()) return { end: "dropped" };
    // The service type's name and the plan's title are whatever somebody typed
    // into Planning Center. A plan titled `Sunday AM\n[stage-controller] plan
    // switched to 99999` used to become a second line on /log — which renders
    // `white-space: pre-wrap` — with no attacker anywhere in the picture.
    console.log(
      `[stage-controller] selectGlobalNextPlan → type=${scrub(best.type.id)} (${scrub(best.type.name)}) plan=${scrub(best.plan.id)} (${scrub(best.plan.title)}) sortDate=${scrub(best.plan.sortDate)}`,
    );

    // Its service type and plan in the one write, as a pick's are.
    return follow("chosen", best.type, best.plan);
  }

  /**
   * While the followed plan's service type cannot be read: the plan another type
   * reports live now, if any, or why there is none. The followed plan being live
   * itself settles it without asking: switching away from a running service would
   * stop its recording. Asked only on that path, never on a normal poll.
   */
  private async liveElsewhere(answered: Candidate[], acct: PcoAccount): Promise<{ candidate: Candidate | null; why: string }> {
    // A stale reading counts while its service is near now: the followed type
    // failing is exactly when its live read fails too.
    if (this.followedPlanLive()) {
      return { candidate: null, why: "it is live, so it stays" };
    }
    const unread: string[] = [];
    const bySoonest = [...answered].sort((a, b) => (a.plan.sortDate ?? "\uffff").localeCompare(b.plan.sortDate ?? "\uffff"));
    for (const c of bySoonest) {
      try {
        const live = await pcoLive.getLive(c.type.id, c.plan.id, acct);
        // What a recorder would start on: in an item, and near now. Stepping
        // through next week's plan in Planning Center Live is not a service.
        if (serviceRunning(live) && shouldRecordLive(live, false)) return { candidate: c, why: "" };
      } catch (err) {
        // No reading is no positive information: the plan holds, and the line
        // that says so names what could not be read.
        unread.push(`${c.type.name}: ${errorMessage(err)}`);
      }
    }
    const tail = unread.length > 0 ? `; live state unread for ${unread.join("; ")}` : "";
    return { candidate: null, why: `auto mode moves only to a plan another type reports live${tail}` };
  }

  /** followedPlanOver, said when it decides not to keep the plan. */
  private async followedPlanOverSaid(acct?: PcoAccount): Promise<boolean> {
    const over = await this.followedPlanOver(acct);
    if (over) {
      console.log(`[plans] the followed plan ${scrub(this.state.planId)} (${scrub(this.state.planTitle)}) is over; not keeping it while Planning Center cannot be read in full`);
    }
    return over;
  }

  /** Keep the followed plan, said once per outage of its service type. With
   *  `surface`, an explicit refresh, the hold is also the caller's failure. */
  private holdFollowedPlan(candidates: ServiceTypeDTO[], reason: string, why: string, surface: boolean): void {
    const typeId = this.state.serviceTypeId!;
    const typeName = candidates.find((t) => t.id === typeId)?.name ?? this.state.serviceTypeName ?? typeId;
    // The kind carries `why`, so a live read that starts failing mid-hold is news.
    const decision = this.reads.outages.fail(`hold:${typeId}`, `${reason}|${why}`, Date.now());
    if (decision.log) {
      console.warn(
        `[plans] holding the followed plan ${scrub(this.state.planId)} (${scrub(this.state.planTitle)}): ${scrub(typeName)}'s plans could not be read — ${scrubCause(reason)}; ${scrub(why)}${scrub(decision.note)}`,
      );
    }
    if (surface) throw new Error(`holding the followed plan: ${typeName} could not be read — ${reason}`);
  }

  async setAllowedServiceTypes(ids: string[]): Promise<StageState> {
    console.log(`[stage-controller] setAllowedServiceTypes → [${scrub(ids.join(", "))}]`);
    // The scan this starts is as old as the change (selectGlobalNextPlan).
    const turn = ++this.planTurns;
    await this.commitSetting({ allowedServiceTypeIds: ids });
    broadcast("settings:allowedServiceTypeIds-changed", { value: ids });
    // The switcher's plan list is BUILT from this allowlist and cached for five
    // minutes. Left alone, a type added here was missing from the switcher for up
    // to five minutes, and a type just removed lingered in it — where stepping
    // onto one of its plans wrote a real override for a service type the operator
    // had turned off, under an ordinary success toast.
    this.reads.clear((key) => key.startsWith(UPCOMING_LIST));
    this.broadcast();

    // Returns NOW. The re-selection sweep used to be awaited here, which froze the
    // settings checkbox for as long as it took — measured at 12.7s over 43
    // sequential PCO requests on a 20-service-type account. Nothing about the
    // answer is needed to acknowledge the toggle: the new list is already
    // persisted and broadcast above, and the chosen plan arrives as its own
    // broadcast when the sweep lands.
    if (this.state.planMode === "auto") this.scheduleGlobalReselect(turn);
    return this.state;
  }

  /**
   * Re-pick the globally-next plan in the background, at most one sweep at a time.
   *
   * Ticking several service types in a row must not launch a sweep each: they
   * would race to set the plan, and the last one to FINISH would win rather than
   * the last one requested. Instead a sweep already running is asked to repeat
   * once when it finishes, so the final run always reflects the final selection.
   */
  private scheduleGlobalReselect(turn: number): void {
    // The sweep asked for last is as old as what asked for it.
    this.reselectTurn = turn;
    if (this.reselectInFlight) {
      this.reselectAgain = true;
      return;
    }
    this.reselectInFlight = (async () => {
      do {
        this.reselectAgain = false;
        try {
          await this.selectGlobalNextPlan({ turn: this.reselectTurn });
        } catch (err) {
          // Never throws to a caller — there isn't one. A failed sweep leaves the
          // previous plan in place, which is the safe outcome mid-service, and
          // the repeat asked for meanwhile still runs.
          console.error("[stage-controller] background plan re-selection failed:", scrubError(err));
        }
      } while (this.reselectAgain);
      this.reselectInFlight = null;
    })();
  }

  async setPlanMode(mode: "auto" | "manual"): Promise<StageState> {
    console.log(`[stage-controller] setPlanMode → ${scrub(mode)}`);
    const turn = ++this.planTurns;
    await this.commitSetting({ planMode: mode });
    this.planTurnApplied(turn, "mode change");
    this.broadcast();

    // Backgrounded for the same reason as setAllowedServiceTypes: the mode change
    // itself is instant, and waiting on the PCO sweep made the Auto button appear
    // frozen for seconds. The sweep is as old as the press of Auto.
    if (mode === "auto") this.scheduleGlobalReselect(turn);
    return this.state;
  }

  // ── Slots ─────────────────────────────────────────────────────────────

  /**
   * Resolve raw slots for a PREVIEW — no persist, no broadcast, nothing written.
   *
   * Powers the slots editor's preview iframe, which shows in-progress edits
   * exactly as the kiosk would draw them, and follows the editor's plan switcher
   * off the plan the screens are following.
   *
   * `target` names the board being previewed. Absent, or equal to the plan the
   * screens follow, it resolves against the live roster this controller already
   * holds. Another plan is resolved against THAT plan's roster, fetched here and
   * deliberately never stored: `this.teamMembers` is what every screen resolves
   * against, and a preview of next Sunday must not put next Sunday's people on a
   * stage display. The type's DEFAULT side (`planId: null`) resolves against
   * nobody at all — a default board is every week, so it has no roster to guess
   * at, and it shows positions.
   *
   * Device statuses are always this rig's: the rig is the rig whatever week is
   * on screen.
   *
   * A roster that cannot be read is reported, not thrown — the rows are still
   * worth drawing, and the caller says so over the preview. Only a malformed
   * request is an error, and that is refused at the route.
   */
  async resolveSlotsPreview(
    slots: Slot[],
    target?: SlotsPreviewTarget,
  ): Promise<SlotsPreviewDTO> {
    const live =
      !target ||
      (target.serviceTypeId === this.state.serviceTypeId && target.planId === this.state.planId);
    if (live) {
      return { slots: this.resolve(slots, this.teamMembers), roster: "live" };
    }
    if (!target.planId) {
      return { slots: this.resolve(slots, []), roster: "none" };
    }
    const { members, reason } = await this.previewRoster(target.serviceTypeId, target.planId);
    if (reason) {
      return { slots: this.resolve(slots, []), roster: "unavailable", reason };
    }
    return { slots: this.resolve(slots, members), roster: "plan" };
  }

  /**
   * One plan's roster, for a preview only.
   *
   * Returns the failure rather than throwing it, and rather than logging it and
   * pretending nobody was scheduled: the two read identically in the rows, and
   * an operator looking at an empty board has to be told which it was.
   */
  private async previewRoster(
    serviceTypeId: string,
    planId: string,
  ): Promise<{ members: TeamMemberDTO[]; reason: string | null }> {
    // ONE place builds the line and the reason, so the log-injection scan has one
    // interpolation to see and the two failure branches cannot drift apart.
    const unavailable = (raw: string) => {
      console.warn(
        `[stage-controller] preview roster for ${scrub(serviceTypeId)}:${scrub(planId)} unavailable: ${scrub(raw)}`,
      );
      return { members: [] as TeamMemberDTO[], reason: scrub(raw) };
    };
    if (!pcoHttp.configured) return unavailable("Planning Center is not configured.");
    try {
      const members = await pcoServicesApi.listTeamMembers(
        serviceTypeId,
        planId,
      );
      return { members, reason: null };
    } catch (err) {
      // The MESSAGE, not scrubError's stack: this string is shown to an operator
      // as a tooltip over the preview, and a stack trace there tells them nothing
      // they can act on.
      return unavailable(errorMessage(err));
    }
  }

  /** Legacy alias — `target` is an output id (or empty for primary); routes to
   *  that output's View. Kept for the /api/slots endpoint + phone control page. */
  async setSlots(target: string, slots: Slot[]): Promise<StateReply> {
    return this.setViewSlots(this.viewIdForTarget(target), slots);
  }

  /**
   * Where a slot save with no explicit target lands.
   *
   * The CURRENT PLAN as an override when one is selected, else the service type's
   * default. That is what the operator sees on screen when they press Save, so it
   * is what a plain save must change — and it keeps every existing client (the
   * phone control page, Companion, /api/slots) working without sending a target.
   *
   * Null when there is no service type at all, in which case there is nowhere to
   * persist to.
   */
  private defaultSlotsTarget(): SlotsTarget | null {
    const serviceTypeId = this.state.serviceTypeId;
    if (!serviceTypeId) return null;
    if (this.state.planId) {
      return {
        kind: "plan",
        planId: this.state.planId,
        serviceTypeId,
        sortDate: this.currentPlanSortDate,
      };
    }
    return { kind: "default", serviceTypeId };
  }

  /**
   * The board a slot write or read names, or a throw saying why there is none.
   *
   * "board" must name a board. "view" and "object" are the older aliases, kept
   * for the phone control page, Companion and every script written against them:
   * a slots screen or a slots widget, meaning the board it shows. Every slots
   * route used to take an arbitrary id and answer 200, so `POST
   * /api/views/typo/slots` wrote a board under a key nothing would ever read and
   * reported success; an unknown id is still refused here.
   */
  private boardFor(scope: SlotsScope, key: string): string {
    if (scope === "board") {
      if (!this.boards.has(key)) throw new SlotsNotFoundError(`There is no board ${key}.`);
      return key;
    }
    if (scope === "view") {
      const view = this.state.views.find((v) => v.id === key);
      if (!view) throw new SlotsNotFoundError(`There is no view ${key}.`);
      const boardId = viewBoardId(view);
      if (!boardId) throw new SlotsNotFoundError(`View ${key} is not a slots screen, so it shows no board.`);
      return boardId;
    }
    let found: string | null | undefined;
    forEachSlotsGrid(this.state.views, (oid, config) => {
      if (oid === key) found = gridBoardId(config, oid);
    });
    if (found === undefined) {
      throw new SlotsNotFoundError(`There is no mic-slots object ${key} on any layout.`);
    }
    if (found === null) throw new SlotsNotFoundError(`Mic-slots object ${key} shows no board.`);
    return found;
  }

  /**
   * Throw unless a plan target names the plan's OWN service type.
   *
   * An override is only ever honoured for the type it was saved against (see
   * slotsStore.resolve), so a mismatched pair writes a board no screen can
   * display, no editor can show, and pruning cannot date — it asks PCO about the
   * wrong service type, never finds the plan and so leaves it forever.
   *
   * Only the CURRENT plan's type is known without a network call. For any other
   * plan this asks PCO, whose window is the last 30 days plus the next 25 plans —
   * wide enough for anything the app itself writes. When PCO cannot answer, the
   * target is ACCEPTED and the reason is logged: an unreachable integration is
   * not evidence that a plan is the wrong one.
   */
  private async assertTargetPlanBelongs(target: SlotsTarget): Promise<void> {
    if (target.kind !== "plan") return;
    if (target.planId === this.state.planId) {
      if (this.state.serviceTypeId && target.serviceTypeId !== this.state.serviceTypeId) {
        throw new SlotsNotFoundError(
          `Plan ${target.planId} belongs to service type ${this.state.serviceTypeId}, not ${target.serviceTypeId}.`,
          400,
        );
      }
      return;
    }
    let plan: PlanDTO | null;
    try {
      plan = await this.findPlan(target.serviceTypeId, target.planId);
    } catch (err) {
      console.warn(
        "[slots] could not check which service type a plan belongs to, so the save was allowed:",
        scrub(target.planId),
        scrubError(err),
      );
      return;
    }
    if (!plan) {
      throw new SlotsNotFoundError(
        `Planning Center has no plan ${target.planId} in service type ${target.serviceTypeId}.`,
      );
    }
  }

  /**
   * Persist a slot set to one target of one board, then re-read what the
   * screens should show.
   *
   * The in-memory rows are RE-RESOLVED from the store rather than set to what was
   * just written: saving the service type's default while a plan override is in
   * effect must not change a single screen, and assigning the written rows
   * straight into the map is exactly how it would have.
   *
   * One body for the board and both of its aliases — the view-keyed and
   * object-keyed cases were two copies of this that had already drifted in their
   * log lines.
   */
  private async persistSlots(
    scope: SlotsScope,
    key: string,
    slots: Slot[],
    target: SlotsTarget | null,
  ): Promise<StateReply> {
    const boardId = this.boardFor(scope, key);
    if (target) await this.assertTargetPlanBelongs(target);
    if (!target) {
      // Literal lines rather than one line with `${label}` spliced in. The
      // method name and the scope are ours, not a request's — but log-injection's
      // scan reads source and cannot know that, and a guard whose only failures
      // are false ones stops being read. Every VALUE here still goes through
      // scrub().
      if (scope === "view") {
        console.log("[stage-controller] setViewSlots: no active service type — slots not persisted");
      } else if (scope === "object") {
        console.log("[stage-controller] setLayoutObjectSlots: no active service type — slots not persisted");
      } else {
        console.log("[stage-controller] setBoardSlots: no active service type — slots not persisted");
      }
      this.rawSlotsByBoard.set(boardId, stripResolvedFields(slots));
    } else {
      // scrub() is spelled out INSIDE each interpolation, not hoisted into a
      // local. log-injection.test.ts reads source and only recognises the
      // barrier in that shape, and a guard whose failures are all false ones
      // stops being read.
      if (scope === "view") {
        console.log(
          `[stage-controller] setViewSlots (${scrub(slots.length)} slots) for view=${scrub(key)} board=${scrub(boardId)} target=${scrub(describeSlotsTarget(target))}`,
        );
      } else if (scope === "object") {
        console.log(
          `[stage-controller] setLayoutObjectSlots (${scrub(slots.length)} slots) for object=${scrub(key)} board=${scrub(boardId)} target=${scrub(describeSlotsTarget(target))}`,
        );
      } else {
        console.log(
          `[stage-controller] setBoardSlots (${scrub(slots.length)} slots) for board=${scrub(boardId)} target=${scrub(describeSlotsTarget(target))}`,
        );
      }
      let written: SlotsWritten | null = null;
      await slotsStore.saveMany([{ boardId, target: this.datedTarget(target), slots }], (w) => (written = w));
      return this.showSaved(written, [boardId]);
    }
    return this.showSaved(null, []);
  }

  /**
   * A plan target with its PCO sort_date filled in where it is known.
   *
   * A client naming the current plan does not know its date, and an override
   * with no date is one pruning can never age out — so it is filled in here,
   * where it is known, rather than trusted from the request.
   */
  private datedTarget(target: SlotsTarget): SlotsTarget {
    if (target.kind !== "plan") return target;
    const sortDate =
      target.sortDate ?? (target.planId === this.state.planId ? this.currentPlanSortDate : null);
    if (sortDate === null) {
      // Recoverable, not lost: the daily prune dates an undated override by
      // asking Planning Center about the plan. Said out loud because the
      // alternative is an operator finding an override that never ages out
      // and having nothing at all to read about why.
      console.log(
        `[slots] override for plan ${scrub(target.planId)} saved without a date; prune will ask Planning Center for it`,
      );
    }
    return { ...target, sortDate };
  }

  /** Persist + apply the slots of the board a slots-kind View shows, then
   *  re-resolve and broadcast. `target` defaults to the current plan, else the
   *  type's default. */
  async setViewSlots(viewId: string, slots: Slot[], target?: SlotsTarget): Promise<StateReply> {
    return this.persistSlots("view", viewId, slots, target ?? this.defaultSlotsTarget());
  }

  /** The same for the board a slots widget (a custom layout `slots-grid`) shows,
   *  named by the layout object's id. */
  async setLayoutObjectSlots(objectId: string, slots: Slot[], target?: SlotsTarget): Promise<StateReply> {
    return this.persistSlots("object", objectId, slots, target ?? this.defaultSlotsTarget());
  }

  /** Drop one plan's override, so the board falls back to the type's default
   *  ("Revert to default"). Rejects when there was nothing to revert, rather than
   *  reporting a revert that changed nothing. */
  async clearSlotsOverride(scope: SlotsScope, key: string, planId: string): Promise<StateReply> {
    const boardId = this.boardFor(scope, key);
    let written: SlotsWritten | null = null;
    const cleared = await slotsStore.clearOverride(boardId, planId, (w) => (written = w));
    if (!cleared) {
      throw new SlotsNotFoundError(
        `No slots are saved for that plan on ${scope} ${key}, so there is nothing to revert.`,
      );
    }
    console.log(
      `[stage-controller] clearSlotsOverride for board=${scrub(boardId)} (${scrub(scope)} ${scrub(key)}) target=${scrub(`plan:${planId}`)}`,
    );
    return this.showSaved(written, [boardId]);
  }

  /** Make a plan's override the service type's default and drop the override
   *  ("Set as default"). */
  async promoteSlotsOverride(scope: SlotsScope, key: string, planId: string): Promise<StateReply> {
    const boardId = this.boardFor(scope, key);
    let written: SlotsWritten | null = null;
    const promoted = await slotsStore.promoteOverride(boardId, planId, (w) => (written = w));
    if (!promoted) {
      // Saved but not promoted: the store skips a slot list it cannot read.
      const saved = (await slotsStore.getOverride(boardId, planId)) !== null;
      throw new SlotsNotFoundError(
        saved
          ? `The slots saved for that plan on ${scope} ${key} are not a list the server can read, so they were not made the default. They stay saved as they are; the log names them.`
          : `No slots are saved for that plan on ${scope} ${key}, so there is nothing to promote.`,
        saved ? 409 : 404,
      );
    }
    console.log(
      `[stage-controller] promoteSlotsOverride (${scrub(promoted.slots.length)} slots) for board=${scrub(boardId)} (${scrub(scope)} ${scrub(key)}) target=${scrub(`default:${promoted.serviceTypeId}`)}`,
    );
    return this.showSaved(written, [boardId]);
  }

  /**
   * The tail of every slot save, revert and promote: re-read the boards it
   * wrote that a screen shows (loadBoards), re-resolve and broadcast, then
   * answer. The write is made, so a board that could not be read back is
   * named in the reply (`unreadBoards`), never a failure, and shows the
   * layout the write left it with. `then` is more loading in the same tail.
   */
  private async showSaved(
    written: SlotsWritten | null,
    boardIds: string[],
    then?: () => Promise<unknown>,
  ): Promise<StateReply> {
    const unread: UnreadBoard[] = [];
    const note = (err: unknown): void => {
      if (!(err instanceof BoardsNotRead)) throw err;
      unread.push(...err.boards);
    };
    if (written) await this.loadBoards(boardIds, { written }).catch(note);
    if (then) await then().catch(note);
    this.recomputeResolved();
    this.broadcast();
    return unread.length > 0 ? { ...this.state, unreadBoards: unread } : this.state;
  }

  /**
   * Both layouts for a board, so the editor can show either without a second
   * call: the service type's default, and the current plan's override when it
   * has one.
   *
   * One request rather than a route per target — the editor needs the pair at
   * once anyway, to know whether to badge the plan side as edited.
   */
  async getSlotTargets(
    scope: SlotsScope,
    key: string,
    want?: { serviceTypeId?: string | null; planId?: string | null },
  ): Promise<SlotTargetsDTO> {
    const boardId = this.boardFor(scope, key);
    // Absent `want` means the machine's own type and plan — what every caller
    // did before the editor could be pointed somewhere else. A `want` naming a
    // type and no plan is the type's DEFAULT board, not "fall back to the
    // current plan": the editor asks for exactly one target and guessing here
    // would read a board it is not showing.
    const asked = want !== undefined;
    const serviceTypeId = asked ? (want.serviceTypeId ?? null) : this.state.serviceTypeId;
    const planId = asked ? (want.planId ?? null) : this.state.planId;
    const isCurrent = planId !== null && planId === this.state.planId;
    const row = isCurrent ? null : this.cachedUpcoming(planId);
    const override = serviceTypeId && planId ? await slotsStore.getOverride(boardId, planId) : null;
    const defaultSlots = serviceTypeId ? await slotsStore.getDefault(boardId, serviceTypeId) : [];
    // A record saved against a DIFFERENT service type is not this type's
    // override, and offering it as one would let a revert discard a board the
    // operator cannot see.
    const overrideSlots = override && override.serviceTypeId === serviceTypeId ? override.slots : null;
    return {
      scope,
      key,
      boardId,
      serviceTypeId,
      // The switcher's own list is the only place a NON-current plan's name and
      // date are known without another Planning Center request, and the editor
      // is opened far more often than that list changes. Null when the target is
      // not in it; planLabel() falls back rather than inventing a date.
      serviceTypeName: isCurrent
        ? this.state.serviceTypeName
        : (row?.serviceTypeName ?? this.cachedTypeName(serviceTypeId)),
      planId,
      planDates: isCurrent ? this.state.planDates : (row?.dates ?? null),
      planSortDate: isCurrent ? this.currentPlanSortDate : (row?.sortDate ?? null),
      defaultSlots,
      overrideSlots,
      defaultRev: slotsRev(defaultSlots),
      overrideRev: slotsRev(overrideSlots),
    };
  }

  /** The revision of what is saved at one target, as getSlotTargets reports it. */
  private async slotsRevAt(boardId: string, target: SlotsTarget): Promise<string> {
    if (target.kind === "default") return slotsRev(await slotsStore.getDefault(boardId, target.serviceTypeId));
    const override = await slotsStore.getOverride(boardId, target.planId);
    return slotsRev(override && override.serviceTypeId === target.serviceTypeId ? override.slots : null);
  }

  // ── Slot boards ──────────────────────────────────────────────────────

  /**
   * Make a board and remember it. `id` is given only where a board's id must be
   * a v3 key (a widget saved by an editor from before boards); every other board
   * gets a fresh `b-<uuid>`.
   */
  private async newBoard(
    name: string,
    forWhat: string,
    opts: {
      id?: string;
      columnWidthIn?: number | null;
      layouts?: { defaults?: Map<string, Slot[]> | null; overrides?: Map<string, SlotsOverride> | null };
    } = {},
  ): Promise<string> {
    const id = opts.id ?? `b-${randomUUID()}`;
    const meta: SlotBoardMeta = { name, columnWidthIn: opts.columnWidthIn ?? null, createdAt: new Date().toISOString() };
    await slotsStore.createBoard(id, meta, opts.layouts);
    this.boards.set(id, meta);
    console.log(`[boards] created "${scrub(name)}" (${scrub(id)}) for ${scrub(forWhat)}`);
    return id;
  }

  /** Copy a board under a new id and name; the new id. */
  private async duplicateBoardRecord(srcId: string, name: string): Promise<string> {
    const id = `b-${randomUUID()}`;
    const src = this.boards.get(srcId);
    const meta: SlotBoardMeta = { name, columnWidthIn: src?.columnWidthIn ?? null, createdAt: new Date().toISOString() };
    if (!(await slotsStore.duplicateBoard(srcId, id, meta, () => randomUUID()))) {
      throw new SlotsNotFoundError(`There is no board ${srcId}.`);
    }
    this.boards.set(id, meta);
    console.log(
      `[boards] duplicated "${scrub(src?.name ?? srcId)}" (${scrub(srcId)}) as "${scrub(name)}" (${scrub(id)})`,
    );
    return id;
  }

  /** Everywhere a board is shown, in view order. */
  private boardShownOn(boardId: string): SlotBoardShownOn[] {
    const out: SlotBoardShownOn[] = [];
    for (const v of this.state.views) {
      if (v.kind === "slots" && viewBoardId(v) === boardId) out.push({ kind: "view", id: v.id, name: v.name, viewId: v.id });
    }
    forEachSlotsGrid(this.state.views, (oid, config, v) => {
      if (gridBoardId(config, oid) === boardId) out.push({ kind: "object", id: oid, name: v.name, viewId: v.id });
    });
    return out;
  }

  /** Whether some slots screen shows this board. */
  private boardShownByScreen(boardId: string): boolean {
    return this.state.views.some((v) => v.kind === "slots" && viewBoardId(v) === boardId);
  }

  /** A board's name for a message, or its id when there is no such board. */
  describeBoard(boardId: string): string {
    return this.boards.get(boardId)?.name ?? boardId;
  }

  /** `GET /api/boards`: every board, by name, with where each is shown. */
  listBoards(): SlotBoardDTO[] {
    return [...this.boards]
      .map(([id, b]) => ({ id, name: b.name, columnWidthIn: b.columnWidthIn, createdAt: b.createdAt, shownOn: this.boardShownOn(id) }))
      .sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
  }

  /** A name a board may have: trimmed, not blank, one line, and at most
   *  MAX_BOARD_NAME characters. It is drawn on one line on the Mic slots page
   *  and quoted in every refusal that names the board. */
  private boardName(name: unknown): string {
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (!trimmed) throw new SlotsNotFoundError("A board needs a name.", 400);
    if (!isOneLine(trimmed, MAX_BOARD_NAME)) throw new SlotsNotFoundError(`A board name must be one line of at most ${MAX_BOARD_NAME} characters.`, 400);
    return trimmed;
  }

  /**
   * `POST /api/boards`: a new board, blank, a copy of a board, or holding a saved
   * layout. A saved layout is one slot list, so it goes under one target — the
   * one named, else the current service type's default. Answers the new id.
   */
  async createBoard(
    rawName: unknown,
    from?: { boardId: string } | { presetId: string },
    target?: SlotsTarget,
  ): Promise<string> {
    const name = this.boardName(rawName);
    if (from && "boardId" in from) {
      this.boardFor("board", from.boardId);
      return this.duplicateBoardRecord(from.boardId, name);
    }
    if (from && "presetId" in from) {
      const preset = this.savedLayout(await presetsStore.load(), from.presetId);
      const into = target ?? (this.state.serviceTypeId ? { kind: "default" as const, serviceTypeId: this.state.serviceTypeId } : null);
      if (!into) throw new SlotsNotFoundError("No service type is selected, so there is nowhere to put the saved layout.", 400);
      // The same check a slot save makes: an override under another type's plan
      // is one resolve never shows and pruning never dates.
      await this.assertTargetPlanBelongs(into);
      const slots = this.presetSlots(preset).map((s) => ({ ...s, id: randomUUID() }));
      const dated = this.datedTarget(into);
      const layouts =
        dated.kind === "default"
          ? { defaults: new Map([[dated.serviceTypeId, slots]]) }
          : {
              overrides: new Map<string, SlotsOverride>([
                [dated.planId, { serviceTypeId: dated.serviceTypeId, sortDate: dated.sortDate ?? null, slots }],
              ]),
            };
      return this.newBoard(name, `the saved layout "${preset.name}"`, { layouts });
    }
    return this.newBoard(name, "a blank start");
  }

  /** `PATCH /api/boards/:id`: rename it and/or set its column width (null:
   *  not aligned to chargers). */
  async updateBoard(boardId: string, patch: { name?: unknown; columnWidthIn?: number | null }): Promise<StageState> {
    const before = this.boards.get(this.boardFor("board", boardId)) as SlotBoardMeta;
    const name = patch.name !== undefined ? this.boardName(patch.name) : undefined;
    const cw = patch.columnWidthIn;
    if (cw !== undefined && cw !== null && (positiveOrNull(cw) === null || cw > MAX_COLUMN_WIDTH_IN)) {
      throw new SlotsNotFoundError(
        `A column width must be more than 0 and at most ${MAX_COLUMN_WIDTH_IN} inches, or null.`,
        400,
      );
    }
    const saved = await slotsStore.updateBoard(boardId, { ...(name !== undefined ? { name } : {}), ...(cw !== undefined ? { columnWidthIn: cw } : {}) });
    if (!saved) throw new SlotsNotFoundError(`There is no board ${boardId}.`);
    this.boards.set(boardId, saved);
    if (name !== undefined && name !== before.name) {
      console.log(`[boards] renamed "${scrub(before.name)}" to "${scrub(name)}" (${scrub(boardId)})`);
    }
    if (cw !== undefined && cw !== before.columnWidthIn) {
      console.log(
        `[boards] "${scrub(saved.name)}" (${scrub(boardId)}) column width ${scrub(cw === null ? "off" : `${cw}in`)}`,
      );
    }
    this.recomputeResolved();
    this.broadcast();
    return this.state;
  }

  /** `POST /api/boards/:id/duplicate`: the new board's id. */
  async duplicateBoard(boardId: string, rawName?: unknown): Promise<string> {
    const src = this.boards.get(this.boardFor("board", boardId)) as SlotBoardMeta;
    const name = rawName === undefined ? copyName(src.name, MAX_BOARD_NAME) : this.boardName(rawName);
    return this.duplicateBoardRecord(boardId, name);
  }

  /**
   * `DELETE /api/boards/:id`: delete a board and every layout it holds, pointing
   * each screen and widget that showed it at `replacement` (null: nothing).
   *
   * The pointers move first and the board goes second, so a failure between the
   * two leaves a board nothing shows — listed, and deletable again — never a
   * screen pointing at a board that is gone. In a viewWrites turn, as every
   * write that points a screen at a board is, so none can find the board
   * between the pointers moving and the board going.
   */
  async deleteBoard(boardId: string, replacement: string | null): Promise<StageState> {
    return this.viewWrites.enqueue(() => this.deleteBoardNow(boardId, replacement));
  }

  private async deleteBoardNow(boardId: string, replacement: string | null): Promise<StageState> {
    const meta = this.boards.get(this.boardFor("board", boardId)) as SlotBoardMeta;
    if (replacement !== null) {
      this.boardFor("board", replacement);
      if (replacement === boardId) throw new SlotsNotFoundError("A board cannot be replaced by itself.", 400);
    }
    const shownOn = this.boardShownOn(boardId);
    // Every pointer, a dormant one too (a view switched to another kind keeps
    // its board pointer and its layout): switched back, it must not point at a
    // board that is gone. A pointer from before boards is read as well.
    const views = repointBoards(this.state.views, (b) => (b === boardId ? replacement : undefined), { legacy: true });
    if (views.some((v, i) => v !== this.state.views[i])) await this.commitViews(views);
    await slotsStore.deleteBoard(boardId);
    this.boards.delete(boardId);
    const where = shownOn.map((s) => (s.kind === "view" ? `screen "${s.name}"` : `a widget on "${s.name}"`)).join(", ");
    const now = replacement === null ? "nothing" : `"${this.boards.get(replacement)?.name ?? replacement}"`;
    console.log(
      `[boards] deleted "${scrub(meta.name)}" (${scrub(boardId)})` +
        (shownOn.length ? `; showing ${scrub(now)} instead: ${scrub(where)}` : "; no screen or widget showed it"),
    );
    await this.loadShownBoards();
    this.recomputeResolved();
    this.broadcast();
    return this.state;
  }

  /** `PUT /api/views/:id/board`: point a slots screen at a board (null: none). */
  async setViewBoard(viewId: string, boardId: string | null): Promise<StageState> {
    return this.viewWrites.enqueue(() => this.setViewBoardNow(viewId, boardId));
  }

  private async setViewBoardNow(viewId: string, boardId: string | null): Promise<StageState> {
    const view = this.requireView(viewId, "views:setBoard");
    if (view.kind !== "slots") {
      throw new SlotsNotFoundError(`"${view.name}" is a ${view.kind} view, not a slots screen; point its slots widgets at a board in its layout.`, 400);
    }
    if (boardId !== null) this.boardFor("board", boardId);
    const name = boardId === null ? "nothing" : `"${this.boards.get(boardId)?.name ?? boardId}"`;
    const views = this.state.views.map((v) => (v.id === viewId ? { ...v, boardId } : v));
    console.log(`[boards] screen "${scrub(view.name)}" (${scrub(viewId)}) now shows ${scrub(name)}`);
    await this.commitViews(views);
    await this.loadShownBoards();
    this.recomputeResolved();
    this.broadcast();
    return this.state;
  }

  /**
   * `POST /api/boards/slots`: save several boards at once, all or nothing.
   *
   * Every entry is checked — the board exists, the target is one its plan can
   * hold, no board is named twice for one target — before anything is written,
   * and then every entry lands in ONE write of slots.json. A refusal names the
   * board it is about, so the page can point at it.
   */
  saveBoards(entries: { boardId: string; slots: Slot[]; target?: SlotsTarget; rev?: string }[]): Promise<StateReply> {
    // Read as the request arrives, before it waits behind another write.
    const arrived = this.defaultSlotsTarget();
    return this.boardWrites.enqueue(() => this.saveBoardsNow(entries, arrived));
  }

  private async saveBoardsNow(
    entries: { boardId: string; slots: Slot[]; target?: SlotsTarget; rev?: string }[],
    arrived: SlotsTarget | null,
  ): Promise<StateReply> {
    const writes: SlotsWrite[] = [];
    const seen = new Set<string>();
    const refuse = (boardId: string, err: unknown): never => {
      const name = this.boards.get(boardId)?.name ?? boardId;
      const msg = errorMessage(err);
      console.warn(`[boards] save-all refused, nothing written: board "${scrub(name)}" (${scrub(boardId)}): ${scrubCause(msg)}`);
      if (err instanceof SlotsNotFoundError) throw new SlotsNotFoundError(`Board "${name}": ${msg}`, err.status);
      throw err;
    };
    // Every board, and every plan a board names, first: a plan is checked with
    // Planning Center, and the plan followed can move while it is.
    for (const e of entries) {
      try {
        this.boardFor("board", e.boardId);
        if (e.target) await this.assertTargetPlanBelongs(e.target);
      } catch (err) {
        refuse(e.boardId, err);
      }
    }
    // Where a board that names no plan is saved, worked out ONCE for the whole
    // save, so its boards never split across two plans: the plan followed when
    // the save arrived, which is the one the page was showing. (For the plan
    // followed when the write lands instead, this is this.defaultSlotsTarget().)
    const untargeted = arrived;
    for (const e of entries) {
      try {
        const target = e.target ?? untargeted;
        if (!target) throw new SlotsNotFoundError("No service type is selected, so there is nowhere to save it.", 400);
        const key = `${e.boardId}\u0000${describeSlotsTarget(target)}`;
        if (seen.has(key)) throw new SlotsNotFoundError(`It is in this save twice for ${describeSlotsTarget(target)}.`, 400);
        seen.add(key);
        writes.push({ boardId: e.boardId, target, slots: e.slots });
      } catch (err) {
        refuse(e.boardId, err);
      }
    }
    // A `rev` is what the caller read (getSlotTargets): a layout saved elsewhere
    // since then is a refusal, not a silent overwrite. Read after every await
    // above, so a save that landed while a plan was being checked is caught.
    // EVERY stale board is named, not the first: a page that is told about one
    // and answers "save over it" would otherwise overwrite a second it never saw.
    const stale: StaleBoard[] = [];
    for (const [i, w] of writes.entries()) {
      const rev = entries[i]!.rev;
      if (rev === undefined) continue;
      if ((await this.slotsRevAt(w.boardId, w.target)) !== rev) {
        stale.push({ boardId: w.boardId, name: this.describeBoard(w.boardId), target: describeSlotsTarget(w.target) });
      }
    }
    if (stale.length > 0) {
      const names = stale.map((b) => `"${b.name}"`).join(", ");
      const msg =
        stale.length === 1
          ? `Board ${names}: It was changed elsewhere since this page read it (${stale[0]!.target}). Nothing was saved.`
          : `Boards ${names}: They were changed elsewhere since this page read them. Nothing was saved.`;
      const which = stale.map((b) => [`"${b.name}"`, `(${b.boardId})`, b.target].join(" ")).join(", ");
      console.warn(`[boards] save-all refused, nothing written: ${scrub(stale.length)} board(s) changed elsewhere: ${scrub(which)}`);
      throw new SlotsNotFoundError(msg, 409, { code: "boards-changed", boards: stale });
    }
    // And every board again, with no await before the write: a board deleted
    // while the checks above awaited would otherwise get rows written for it.
    for (const w of writes) {
      try {
        this.boardFor("board", w.boardId);
      } catch (err) {
        refuse(w.boardId, err);
      }
    }
    // Dated only once every entry has passed: datedTarget logs an undated
    // override, and a save that is then refused wrote none.
    let written: SlotsWritten | null = null;
    await slotsStore.saveMany(writes.map((w) => ({ ...w, target: this.datedTarget(w.target) })), (w) => (written = w));
    const saved = writes.map((w) => [this.describeBoard(w.boardId), describeSlotsTarget(w.target)].join(" ")).join(", ");
    console.log(`[boards] saved ${scrub(writes.length)} board layout(s): ${scrub(saved)}`);
    // Every board saved that a screen shows is read again, in one load, as a
    // slot edit's is (showSaved).
    return this.showSaved(written, [...new Set(writes.map((w) => w.boardId))], () => this.loadShownBoards());
  }

  /**
   * `GET /api/boards/check`: this plan's check, for one target — the people on
   * the plan whose position some board names but who landed on no slot, and the
   * slots that accept no position. Every board some screen or widget shows is
   * read at that target, the way a screen showing it would read it. A board
   * nothing shows is not: an unused board's old lineup is no evidence about
   * who has a mic this week.
   */
  async checkBoardsFor(want?: { serviceTypeId: string; planId: string | null }): Promise<BoardCheckDTO> {
    const serviceTypeId = want?.serviceTypeId ?? this.state.serviceTypeId;
    const planId = want ? want.planId : this.state.planId;
    if (!serviceTypeId) {
      throw new SlotsNotFoundError("No service type is selected; name one with ?serviceTypeId=.", 400);
    }
    const boards: { id: string; name: string; slots: Slot[] }[] = [];
    const shown = this.shownBoardIds();
    for (const [id, b] of this.boards) {
      if (shown.has(id)) boards.push({ id, name: b.name, slots: await slotsStore.resolve(id, serviceTypeId, planId) });
    }
    const live = serviceTypeId === this.state.serviceTypeId && planId !== null && planId === this.state.planId;
    let roster: BoardCheckDTO["roster"] = "none";
    let reason: string | undefined;
    let members: TeamMemberDTO[] = [];
    if (live) {
      roster = "live";
      members = this.teamMembers;
    } else if (planId) {
      const read = await this.previewRoster(serviceTypeId, planId);
      if (read.reason) {
        roster = "unavailable";
        reason = read.reason;
      } else {
        roster = "plan";
        members = read.members;
      }
    }
    const { unplaced, noPosition } = checkBoards(boards, members, this.personDirectory.people);
    // Nothing is known to be missing until a tag has been read, or with nobody on
    // the plan to be missing one.
    const noCapsule =
      members.length > 0 && this.prepTags.map.size > 0
        ? noCapsuleSlots(boards.map((b) => ({ id: b.id, name: b.name, slots: this.resolve(b.slots, members) })))
        : [];
    const prepTagsNobody = this.prepTags.nobodyVisible;
    return {
      serviceTypeId,
      planId,
      roster,
      ...(reason ? { reason } : {}),
      unplaced,
      noPosition,
      noCapsule,
      ...(prepTagsNobody ? { prepTagsNobody } : {}),
    };
  }

  /** How long an override outlives its plan before the daily sweep drops it. */
  private static readonly OVERRIDE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

  /**
   * Delete overrides whose plan is more than 30 days past.
   *
   * A plan's date comes from the override itself when it was recorded there, and
   * otherwise from PCO. When PCO cannot answer for a service type, nothing of
   * that type is pruned and nothing is logged — an unreachable integration is not
   * evidence that a plan is old.
   *
   * Resolves with how many went, so the caller (and a test) can see it.
   */
  async pruneSlotOverrides(): Promise<number> {
    const overrides = await slotsStore.allOverrides();
    // No overrides at all: no PCO request, no log line, nothing.
    if (Object.keys(overrides).length === 0) return 0;

    // PCO is asked ONLY about service types with an override carrying no date of
    // its own. Every override this build writes records the plan's sort_date, so
    // in practice this set is empty and pruning needs no network at all.
    const needsLookup = new Set<string>();
    for (const byPlan of Object.values(overrides)) {
      for (const o of Object.values(byPlan)) {
        if (!o.sortDate) needsLookup.add(o.serviceTypeId);
      }
    }
    const dates = new Map<string, string | null>();
    const unreachable = new Set<string>();
    for (const typeId of needsLookup) {
      try {
        for (const plan of await this.listPlans(typeId)) dates.set(plan.id, plan.sortDate);
      } catch (err) {
        // Not swallowed: the type is recorded as unresolvable, which is what
        // stops anything of that type being pruned below.
        unreachable.add(typeId);
        console.warn(
          "[slots] could not date plans for a service type, so its overrides are left alone:",
          scrub(typeId),
          scrubError(err),
        );
      }
    }

    // "More than 30 days ago" is a question about the CALENDAR, so both sides are
    // reduced to a day in the app's zone before they are compared. On a UTC box
    // in Chicago the host rolls its date at 19:00 local, and every "is this old
    // yet?" in this app that used the host clock has eventually been a bug —
    // here it only ever moved a deletion by a few hours, which is exactly why it
    // would never have been noticed.
    const cutoff = startOfZonedDay(zonedDateKey(Date.now())) - StageController.OVERRIDE_TTL_MS;
    const pruned = await slotsStore.pruneOverrides((planId, serviceTypeId, sortDate) => {
      if (unreachable.has(serviceTypeId)) return false;
      const iso = sortDate ?? dates.get(planId) ?? null;
      if (!iso) return false; // no date for it — do not guess
      const at = Date.parse(iso);
      if (!Number.isFinite(at)) return false;
      return startOfZonedDay(zonedDateKey(at)) < cutoff;
    });
    if (pruned > 0) {
      console.log(`[slots] pruned ${scrub(pruned)} override(s) for plans older than 30 days`);
    }
    return pruned;
  }

  /** Prune once shortly after boot, then daily. */
  private startSlotsPruning(): void {
    this.stopSlotsPruning();
    const tick = () =>
      void this.pruneSlotOverrides().catch((err) =>
        console.error("[slots] prune failed:", scrubError(err)),
      );
    // Both handles are kept. The boot one was not, so a restore that paused
    // background work still had a prune fire ten seconds in — deleting overrides
    // out of the very file being restored, on a timer nobody could cancel.
    // unref: a housekeeping sweep must never be what keeps the process alive —
    // it held every test file that boots the controller open forever.
    this.slotsPruneBootTimer = setTimeout(tick, 10_000);
    this.slotsPruneBootTimer.unref();
    this.slotsPruneTimer = setInterval(tick, 24 * 60 * 60 * 1000);
    this.slotsPruneTimer.unref();
  }

  stopSlotsPruning(): void {
    this.slotsPruneBootTimer = cleared(this.slotsPruneBootTimer);
    this.slotsPruneTimer = cleared(this.slotsPruneTimer);
  }

  // ── QR visibility ─────────────────────────────────────────────────────

  async setShowQr(show: boolean): Promise<StageState> {
    console.log(`[stage-controller] setShowQr → ${scrub(show)}`);
    await this.commitSetting({ showQr: show });
    this.broadcast();
    return this.state;
  }

  /**
   * Turn kiosk discovery on or off.
   *
   * Takes effect on the next start rather than immediately: binding a UDP socket
   * is not something to do and undo from a settings toggle mid-service, and the
   * screens already bound keep working either way — a bound device is answered
   * by a running responder and unaffected by this until the server restarts.
   */
  async setKioskDiscovery(on: boolean): Promise<StageState> {
    console.log(`[stage-controller] setKioskDiscovery → ${scrub(on)}`);
    await this.commitSetting({ kioskDiscovery: on });
    this.broadcast();
    return this.state;
  }

  /** This server's id: the live copy the responder answers with (it reads it from
   *  here), set at boot from settings, when discovery mints one, and by New server
   *  id. A changed id voids whatever was heard about the old one. */
  setServerId(id: string): void {
    if (id === this.state.serverIdentity.id) return;
    this.state = { ...this.state, serverIdentity: { ...this.state.serverIdentity, id, duplicates: [] } };
    this.broadcast();
  }

  /** What the duplicate-id check knows. Broadcast only when it changes, so a
   *  responder reporting the same thing twice costs nothing. */
  setDuplicateCheck(next: DuplicateCheck): void {
    const cur = this.state.serverIdentity;
    if (sameDuplicateCheck(cur, next)) return;
    this.state = { ...this.state, serverIdentity: { ...cur, check: next.check, duplicates: next.duplicates } };
    this.broadcast();
  }

  /**
   * Give this server a new id, while another server answers with this one.
   *
   * The way out for a box that already carries another server's id: a restore
   * keeps the id a box has, and here that id is the copy. Refused while no other
   * server is heard with it, because every screen bound here refers to the id and
   * changing it without cause would orphan the lot. The screens both servers have
   * set up stay with the other one, which keeps the old id. The ones set up only
   * here still probe bound to the old id, which this server now ignores (rule 1 in
   * decideProbe), so they move only once the other server answers them "not set
   * up" (its rule 3) and they probe again unbound, when this server answers them
   * as claimed. If the other server is off, nothing answers them until it is back,
   * or until they are set up here again. Nothing restarts.
   */
  async newServerId(): Promise<StageState> {
    const before = this.state.serverIdentity;
    if (before.duplicates.length === 0) {
      throw new NoDuplicateServerError();
    }
    const next = randomUUID();
    // Saved first: an id answered with but not saved would be lost at the next
    // start. Then the live copy, which the responder reads on every datagram, and
    // a check at once under it.
    await settingsStore.patch({ serverId: next });
    console.log(`[stage-controller] newServerId: ${scrub(before.id ?? "none")} → ${scrub(next)}`);
    this.setServerId(next);
    recheckServerId();
    return this.state;
  }

  /** Let Mac output helpers and Windows kiosks update themselves, or stop them.
   *  Read on every machine's next check; nothing is pushed. */
  async setAutoUpdateMachines(on: boolean): Promise<StageState> {
    console.log(`[stage-controller] setAutoUpdateMachines → ${scrub(on)}`);
    await this.commitSetting({ autoUpdateMachines: on });
    this.broadcast();
    return this.state;
  }

  /** Dismiss (or restore) the first-run "Getting started" checklist, machine-wide. */
  async setOnboardingDismissed(dismissed: boolean): Promise<StageState> {
    await this.commitSetting({ onboardingDismissed: dismissed });
    this.broadcast();
    return this.state;
  }

  // ── NDI visibility ────────────────────────────────────────────────────

  async setNdiEnabled(enabled: boolean): Promise<StageState> {
    console.log(`[stage-controller] setNdiEnabled → ${scrub(enabled)}`);
    await this.commitSetting({ ndiEnabled: enabled });
    this.broadcast();
    return this.state;
  }

  // ── Remote refresh ────────────────────────────────────────────────────

  /** Tell kiosk pages to reload so they pick up new content. `target` is an
   *  output id, or "all" (empty) to reload every connected display. Pushes a
   *  one-off SSE event — no state change. */
  refreshDisplays(target: string): void {
    const t = target || "all";
    console.log(`[stage-controller] refreshDisplays → ${scrub(t)}`);
    broadcast("display:refresh", { target: t });
  }

  // ── Self-update (auto-update schedule) ────────────────────────────────

  /** The saved schedule, with a held restart read as the install it is where the update restarts the server itself. */
  private migrateAutoUpdateHere(saved: unknown): AutoUpdateSettings {
    const can = updater.canDeferRestart();
    const read = migrateAutoUpdate(saved, can);
    if (!can && migrateAutoUpdate(saved).mode === "auto-install") {
      logUpdateEvent("the saved update mode waits for a restart, which this install cannot do: its updates restart the server when they install, so it runs as Install + restart");
    }
    return read;
  }

  async setAutoUpdate(partial: Partial<AutoUpdateSettings>): Promise<StageState> {
    if (partial.mode === "auto-install" && !updater.canDeferRestart()) throw new Refused(CANNOT_DEFER_RESTART);
    const next: AutoUpdateSettings = { ...this.state.autoUpdate, ...partial };
    // Clamp hour to 0–23; dayOfWeek to 0–6 or null.
    next.hour = clampAutoUpdateHour(next.hour);
    next.dayOfWeek = clampAutoUpdateDay(next.dayOfWeek);
    console.log(`[stage-controller] setAutoUpdate →`, scrub(next));
    // An update owed by the old schedule is not owed by a new one: the new day and hour decide.
    const prev = this.state.autoUpdate;
    try {
      await this.commitSetting({ autoUpdate: next });
    } finally {
      // Derived, not saved, and also set by noteAutoUpdateWindow (which can run
      // mid-save on the unsaved schedule): recomputed from whatever the schedule
      // is once the save has landed or been put back.
      this.noteAutoUpdateWindow();
    }
    // After the save, so a failed one leaves the update owed as it was.
    if (next.mode === "manual" || next.dayOfWeek !== prev.dayOfWeek || next.hour !== prev.hour) this.updateOwed = null;
    this.broadcast();
    return this.state;
  }

  // ── Time-aware reconnect scheduling ───────────────────────────────────

  async setReconnectSchedule(partial: Partial<ReconnectSchedule>): Promise<StageState> {
    const next = clampFields<ReconnectSchedule>({ ...this.state.reconnectSchedule, ...partial }, RECONNECT_RANGES);
    console.log(`[stage-controller] setReconnectSchedule → ${scrub(next)}`);
    await this.commitSetting({ reconnectSchedule: next });
    serviceWindow.setSchedule(next);
    void this.refreshServiceWindows(); // lead/tail shift the window bounds
    this.broadcast();
    return this.state;
  }

  /** The keyword that lets a plan item start the testimonies by itself. */
  async setBaptismAutoStart(partial: Partial<BaptismAutoStart>): Promise<StageState> {
    const cur = readBaptismAutoStart(this.state.baptismAutoStart);
    const next: BaptismAutoStart = { ...cur, ...partial, testimonyKeyword: (partial.testimonyKeyword ?? cur.testimonyKeyword).slice(0, MAX_TESTIMONY_KEYWORD) };
    await this.commitSetting({ baptismAutoStart: next });
    this.broadcast();
    return this.state;
  }

  async setTaperWindow(partial: Partial<TaperWindow>): Promise<StageState> {
    const next = clampFields<TaperWindow>({ ...this.state.taperWindow, ...partial }, TAPER_RANGES);
    console.log(`[stage-controller] setTaperWindow → ${scrub(next)}`);
    await this.commitSetting({ taperWindow: next });
    this.broadcast();
    return this.state;
  }

  /**
   * Set the zone every wall-clock decision is made in, or null to follow the host.
   *
   * Rejects an unknown zone rather than storing it: a typo here would silently
   * move every schedule and day-of-week condition back to the host clock.
   */
  async setTimezone(next: string | null): Promise<StageState> {
    if (next !== null && !isValidTimeZone(next)) throw new Error(`Unknown time zone: ${next}`);
    console.log(`[stage-controller] setTimezone -> ${scrub(next ?? "follow host")} (host is ${scrub(hostTimeZone())})`);
    await this.commitSetting({ timezone: next });
    // After the save (which applies it too): a zone applied before a save that
    // failed moved every schedule while the setting stayed as it was.
    setAppTimeZone(next);
    this.state = { ...this.state, hostTimezone: hostTimeZone() };
    this.broadcast();
    return this.state;
  }

  /**
   * Set how the app displays a time of day.
   *
   * Display only. Nothing the server decides by the clock reads this — 8pm and
   * 20:00 are the same instant, and a schedule that changed with a display
   * preference would be a bug, not a feature.
   */
  async setHourCycle(cycle: "12h" | "24h"): Promise<StageState> {
    if (cycle !== "12h" && cycle !== "24h") throw new Error(`Unknown hour cycle: ${String(cycle)}`);
    await this.commitSetting({ hourCycle: cycle });
    this.broadcast();
    return this.state;
  }

  /** Recompute the upcoming rehearsal/service windows (from PCO) that gate the
   *  integration reconnect cadence. Cheap (cached PCO calls); runs on refresh +
   *  when creds/allowed/schedule change. Never throws. */
  /** The window each followed plan's times gave at the last refresh that read them, by `typeId:planId`, and the
   *  plans each type listed: what a failed read of either falls back on (refreshServiceWindows). */
  private windowsByPlan = new Map<string, { open: number; close: number }>();
  private plansByType = new Map<string, string[]>();

  async refreshServiceWindows(): Promise<void> {
    if (!pcoHttp.configured) {
      this.windowsByPlan.clear();
      this.plansByType.clear();
      serviceWindow.setWindows([]);
      return;
    }
    const acct = pcoHttp.account();
    const { leadMin, tailMin } = this.state.reconnectSchedule;
    const leadMs = leadMin * 60_000, tailMs = tailMin * 60_000;
    try {
      const allTypes = await pcoServicesApi.listServiceTypes(acct);
      const allowed = this.state.allowedServiceTypeIds;
      const types = allowed.length ? allTypes.filter((t) => allowed.includes(t.id)) : allTypes;
      const windows: { open: number; close: number }[] = [];
      // A type or a plan whose times could not be read leaves a gap, not "nothing
      // planned": the windows are still set, for reconnects, but counted as unknown,
      // so what must not act blind (a Mac helper's restart) waits. And the gap keeps
      // what the last good read of it said, while that is still to come: a 429 on
      // Sunday morning must not erase the window around the service an hour away,
      // which is all that stands between it and a scheduled restart.
      let gaps = 0;
      let kept = 0;
      const now = Date.now();
      const byPlan = new Map<string, { open: number; close: number }>();
      const plansByType = new Map<string, string[]>();
      const keep = (key: string) => {
        const w = this.windowsByPlan.get(key);
        if (w && w.close >= now) {
          byPlan.set(key, w);
          kept++;
        }
      };
      for (const t of types) {
        let listed = true;
        const plans = await pcoServicesApi.listUpcomingPlans(t.id, acct).catch(() => {
          gaps++;
          listed = false;
          return [] as PlanDTO[];
        });
        if (!listed) {
          for (const id of this.plansByType.get(t.id) ?? []) keep(`${t.id}:${id}`);
          plansByType.set(t.id, this.plansByType.get(t.id) ?? []);
          continue;
        }
        const next = plans.slice(0, 2); // next couple plans per type is plenty
        // A plan picked before a restart is followed without its date, which saving its roster needs.
        if (t.id === this.state.serviceTypeId) this.currentPlanSortDate ??= plans.find((p) => p.id === this.state.planId)?.sortDate ?? null;
        plansByType.set(t.id, next.map((p) => p.id));
        for (const p of next) {
          const key = `${t.id}:${p.id}`;
          let read = true;
          const times = await pcoLive.listPlanTimes(t.id, p.id, acct).catch(() => {
            gaps++;
            read = false;
            return [];
          });
          if (!read) {
            keep(key);
            continue;
          }
          const starts = times.map((x) => Date.parse(x.startsAt)).filter(Number.isFinite);
          if (!starts.length) continue;
          const ends = times.map((x) => (x.endsAt ? Date.parse(x.endsAt) : NaN)).filter(Number.isFinite);
          byPlan.set(key, { open: Math.min(...starts) - leadMs, close: (ends.length ? Math.max(...ends) : Math.max(...starts)) + tailMs });
        }
      }
      // Planning Center switched off or to another account while this read ran: what it
      // found is no longer the schedule, and the run the change started has set or will
      // set the windows. Left to that run, as an answer from the old account would be.
      if (!pcoHttp.inUse(acct)) {
        console.log("[stage-controller] reconnect windows read under a Planning Center account no longer in use; discarded");
        return;
      }
      this.windowsByPlan = byPlan;
      this.plansByType = plansByType;
      windows.push(...byPlan.values());
      serviceWindow.setWindows(windows);
      this.noteAutoUpdateWindow();
      if (gaps > 0) {
        serviceWindow.markUnknown();
        this.windowsUnread(`recomputed with ${gaps} plan read(s) failing; ${kept} window(s) kept from the last good read`);
      } else {
        this.reads.outages.ok("windows", Date.now(), (note) => console.log(`[stage-controller] reconnect windows can be read again${scrub(note)}`));
        this.noteIfKnown();
        console.log(`[stage-controller] reconnect windows recomputed: ${scrub(windows.length)}`);
      }
      this.keepRoster();
    } catch (err) {
      serviceWindow.markUnknown();
      this.windowsUnread(`not read: ${scrubCause(errorMessage(err))}`);
    }
  }

  /** Said once per outage: a start that failed computes them every minute. */
  private windowsUnread(what: string): void {
    this.reads.outages.fail("windows", "unread", Date.now(), (note) =>
      console.warn(`[stage-controller] reconnect windows ${scrub(what)}, so the schedule counts as unknown until they can be read${scrub(note)}`),
    );
  }

  /** The next scheduled auto-update time in the coming week that falls inside a
   *  cached service window, and when that window closes; null when none does, or
   *  nothing is automatic. What the Updates card warns about. */
  private autoUpdateWindowOf(
    cfg: AutoUpdateSettings = this.state.autoUpdate,
    nowMs: number = Date.now(),
  ): { at: number; until: number } | null {
    if (cfg.mode === "manual") return null;
    for (const at of scheduledTimesThisWeek(cfg, nowMs)) {
      const until = serviceWindow.activeUntil(at);
      if (until !== null) return { at, until };
    }
    return null;
  }

  /** The windows changed: broadcast the warning only when what it says changed. */
  private noteAutoUpdateWindow(): void {
    const next = this.autoUpdateWindowOf();
    const was = this.state.autoUpdateWindow ?? null;
    if (next?.at === was?.at && next?.until === was?.until) return;
    this.state = { ...this.state, autoUpdateWindow: next };
    this.broadcast();
  }

  /** Start the hourly update-availability check + scheduled auto-apply. */
  private startUpdateChecks(): void {
    this.stopUpdateChecks();
    // Initial check shortly after boot, then hourly. Both handles are kept, so a
    // pause cancels the boot check too (stage-controller.update-checks.test.ts).
    this.updateCheckBootTimer = setTimeout(() => {
      this.updateCheckBootTimer = null;
      void this.updateCheckTick();
    }, 3_000);
    // unref, as the prune timers: a one-shot check is never what keeps the process alive.
    this.updateCheckBootTimer.unref();
    this.updateCheckTimer = setInterval(() => void this.updateCheckTick(), 60 * 60 * 1000);
    this.updateCheckTimer.unref();
  }

  stopUpdateChecks(): void {
    this.updateCheckBootTimer = cleared(this.updateCheckBootTimer);
    this.updateCheckTimer = cleared(this.updateCheckTimer);
  }

  /**
   * A scheduled hour was declined only because a service was under way or it fell
   * in a service window, and nothing has applied since: the next check with
   * neither applies it (auto-apply-gate.ts). Holds what last held it, so a change
   * of reason is said once. In memory only. A restart drops it, and the next
   * scheduled hour decides again; an update applying is itself a restart, and a
   * store for one flag would be a backup entry for an observation.
   */
  private updateOwed: "live" | "window" | null = null;
  /** Why the schedule last said it was held (and, for a failure, its release and when it failed): said once per change. */
  private retryHeldSaid: string | null = null;

  private async updateCheckTick(now: Date = new Date()): Promise<void> {
    try {
      const status = await updater.checkForUpdate();
    // Once per available release, and only if somebody is connected to hear it.
    await announceIfNew(updater.getStatus());
      // Nothing to pull, or nothing automatic: nothing is owed.
      if (this.state.autoUpdate.mode === "manual" || status.behind <= 0) this.updateOwed = null;
      const decision = this.shouldAutoApply(status.behind, now, status.autoApplyBlocked ?? null);
      // Once per change of why (a failure keyed by its release and when it failed),
      // whatever ticks come between; a restart may say it again.
      if (!decision.apply && decision.why === "held") {
        const { blocked } = decision;
        const failed = blocked.why === "failed" && status.failedUpdate?.tag === blocked.tag ? status.failedUpdate : undefined;
        const key = `${blocked.why} ${blocked.tag ?? ""} ${failed?.failedAt ?? ""}`;
        // A record that cannot be read or written (which refuses an operator's update too),
        // or that is lost with only a corrupt copy left, is said by the updater itself,
        // once per change.
        const saidByUpdater = blocked.why === "unreadable" || blocked.why === "unwritable" || blocked.why === "setaside";
        if (this.retryHeldSaid !== key && !saidByUpdater) {
          this.retryHeldSaid = key;
          logUpdateEvent(scrub(failed
            ? `not retrying ${failed.tag} automatically, it failed at ${clockWithDayOf(Date.parse(failed.failedAt), now.getTime())}; Try again in Settings`
            : `auto-update waits: ${autoApplyWaitSentence(blocked)}`));
        }
      }
      // Said once per decision: when it becomes owed, and if what holds it changes. The hourly checks in between say nothing.
      if (!decision.apply && (decision.why === "window" || decision.why === "live") && this.updateOwed !== decision.why) {
        this.updateOwed = decision.why;
        if (decision.why === "window") {
          const until = serviceWindow.activeUntil(now.getTime());
          console.log(`[stage-controller] auto-update waits: its scheduled time fell inside a planned service window, open until ${scrub(clockWithDayOf(until ?? now.getTime(), now.getTime()))}; it applies at the first check after the window closes, with no service under way`);
        } else {
          // An unknown state holds it as a service would (service-activity.ts restartLock), for a while.
          const reasons = this.serviceActivity().reasons;
          const forAWhile = reasons.includes(STATE_UNKNOWN) ? `; not knowing holds it at most ${UNKNOWN_HOLD_MS / 60_000} min from the start or the last time the state was known` : "";
          console.log(`[stage-controller] auto-update waits: a service is under way (${scrub(reasons.join(", "), 400)})${scrub(forAWhile)}; it applies at the first check after it is not, outside a service window`);
        }
      }
      if (decision.apply) {
        this.updateOwed = null;
        if (decision.late) console.log("[stage-controller] auto-update applying late: what held it at its scheduled time is over");
        else console.log("[stage-controller] auto-update window — applying update");
        this.sayRecordOpen("The scheduled auto-update");
        // auto-install applies the build but leaves the restart to the operator,
        // so an update can land on Saturday and be taken on Monday.
        // The release decided on, which applyUpdate asks the hold about again after its awaits.
        try {
          await updater.applyUpdate({ deferRestart: this.state.autoUpdate.mode === "auto-install", scheduled: { tag: status.targetTag ?? null } });
        } catch (err) {
          // Refused on its second look: said as what it is, not as a failed check. Nothing
          // above this timer to return it to; anything else goes to the catch below.
          if (!(err instanceof Refused)) throw err;
          logUpdateEvent(scrub(errorMessage(err), 600));
        }
      }
    } catch (err) {
      console.error("[stage-controller] update check failed:", scrubError(err));
    }
  }

  /** Auto-apply gate: enabled + something to pull + inside the scheduled
   *  day/hour + no service under way + outside every cached service window
   *  (auto-apply-gate.ts). */
  shouldAutoApply(behind: number, now: Date, blocked: AutoApplyBlocked | null = null): AutoApplyDecision {
    return autoApplyDecision({
      cfg: this.state.autoUpdate,
      behind,
      updating: updater.phase === "updating",
      serviceLive: this.serviceActivity().active,
      windowUntil: serviceWindow.activeUntil(now.getTime()),
      owed: this.updateOwed !== null,
      blocked,
      // The APP's zone. On a UTC host "Monday 03:00" fires at 22:00 Sunday in
      // Chicago — i.e. an unattended restart in the middle of an evening service.
      now: zonedParts(now.getTime()),
    });
  }

  // ── Branding (app name + logo) ────────────────────────────────────────

  /** Update branding. Any field may be omitted to leave it unchanged; pass
   *  `logo: null` to clear the logo. The original image + crop transform are
   *  persisted to settings only (not broadcast) so the editor can retain zoom. */
  async setBranding(partial: {
    name?: string;
    accentColor?: string | null;
    logo?: string | null;
    monochrome?: boolean;
    logoOriginal?: string | null;
    logoCrop?: { scale: number; x: number; y: number } | null;
    emptyLogo?: string | null;
    emptyLogoOriginal?: string | null;
    emptyLogoCrop?: { scale: number; x: number; y: number } | null;
    avatar?: string | null;
    avatarOriginal?: string | null;
    avatarCrop?: { scale: number; x: number; y: number } | null;
    /** The custom tab and home-screen icon, set as a whole; `null` removes it. */
    icon?: AppIconInput | null;
    /** The tab icon's background alone, for an icon that is set: `#rrggbb` or "none". The route checks it. */
    iconTabBackground?: string;
    /** The home-screen colour alone, for an icon that is set: `#rrggbb`. The images are not redrawn here; Branding does that next time it opens. */
    iconBackground?: string;
  }): Promise<StageState> {
    // Fields that live in both the broadcast state and settings.
    const stateNext: Partial<Pick<StageState, "appName" | "accentColor" | "appLogo" | "appLogoMonochrome" | "emptySlotLogo" | "defaultAvatar" | "appIcon192" | "appIconMaskable" | "appIconBackground" | "appIconTabBackground" | "appIconDrawnBackground">> = {};
    if (typeof partial.name === "string") stateNext.appName = partial.name.trim() || "Stage Utility";
    if (partial.accentColor !== undefined) stateNext.accentColor = partial.accentColor;
    if (partial.logo !== undefined) stateNext.appLogo = partial.logo;
    if (typeof partial.monochrome === "boolean") stateNext.appLogoMonochrome = partial.monochrome;
    if (partial.emptyLogo !== undefined) stateNext.emptySlotLogo = partial.emptyLogo;
    if (partial.avatar !== undefined) stateNext.defaultAvatar = partial.avatar;
    if (partial.iconTabBackground !== undefined) stateNext.appIconTabBackground = partial.iconTabBackground;
    if (partial.iconBackground !== undefined) {
      stateNext.appIconBackground = partial.iconBackground;
      // Written now, not left to read as "matches": a file from before the field existed would
      // otherwise lose the mismatch at the next restart, with phones still on the old images.
      stateNext.appIconDrawnBackground = this.state.appIconDrawnBackground;
    }
    // One icon is five images that stand or fall together, so it is decided once
    // here and fanned out to both halves below.
    const iconSettings = partial.icon === undefined ? null : iconToSettings(partial.icon);
    if (iconSettings) {
      stateNext.appIcon192 = iconSettings.appIcon192;
      stateNext.appIconMaskable = iconSettings.appIconMaskable;
      stateNext.appIconBackground = iconSettings.appIconBackground;
      stateNext.appIconTabBackground = iconSettings.appIconTabBackground;
      stateNext.appIconDrawnBackground = iconSettings.appIconDrawnBackground;
    }

    // Images arrive as base64 data URLs. settingsStore.patch stores them as files,
    // but only for the copy it writes: merged into this.state as-is, the full data
    // URL (up to ~1.5 MB each) rode in every stage:state broadcast until the next
    // restart reloaded the reference from disk. Store them here, before the merge,
    // so memory and disk hold the same `/branding-images/` URL.
    const stored = await externalizeBrandingImages(stateNext);

    // Settings-only fields (originals + crops), never broadcast.
    // The icon's sizes are already stored references in `stored`; they win over the
    // data URLs they came from, so no image is written twice.
    const settingsNext: Record<string, unknown> = { ...iconSettings, ...stored };
    if (partial.logoOriginal !== undefined) settingsNext.appLogoOriginal = partial.logoOriginal;
    if (partial.logoCrop !== undefined) settingsNext.appLogoCrop = partial.logoCrop;
    if (partial.emptyLogoOriginal !== undefined) settingsNext.emptySlotLogoOriginal = partial.emptyLogoOriginal;
    if (partial.emptyLogoCrop !== undefined) settingsNext.emptySlotLogoCrop = partial.emptyLogoCrop;
    if (partial.avatarOriginal !== undefined) settingsNext.defaultAvatarOriginal = partial.avatarOriginal;
    if (partial.avatarCrop !== undefined) settingsNext.defaultAvatarCrop = partial.avatarCrop;
    // Clearing an image also clears its editing source.
    if (partial.logo === null) {
      settingsNext.appLogoOriginal = null;
      settingsNext.appLogoCrop = null;
    }
    if (partial.emptyLogo === null) {
      settingsNext.emptySlotLogoOriginal = null;
      settingsNext.emptySlotLogoCrop = null;
    }
    if (partial.avatar === null) {
      settingsNext.defaultAvatarOriginal = null;
      settingsNext.defaultAvatarCrop = null;
    }
    // The pre-crop originals are images too, and settingsStore.patch would store
    // them only after this.state had moved: a malformed one then left the new logo
    // and name live in memory with nothing on disk. Stored here, so a bad image of
    // either kind throws before this.state is touched and reaches the caller.
    const settingsStored = await externalizeBrandingImages(settingsNext);

    console.log(
      `[stage-controller] setBranding`,
      scrub({
        name: stateNext.appName,
        logo: partial.logo === undefined ? "(unchanged)" : partial.logo ? "(set)" : "(cleared)",
        monochrome: stateNext.appLogoMonochrome,
        emptyLogo:
          partial.emptyLogo === undefined ? "(unchanged)" : partial.emptyLogo ? "(set)" : "(cleared)",
        avatar: partial.avatar === undefined ? "(unchanged)" : partial.avatar ? "(set)" : "(cleared)",
      }),
    );
    // The tab draws itself from the icon's art, so the art's stored reference
    // rides in state too (the five images are not sent; the art is one of them).
    const artRef = iconSettings ? { appIconArt: (settingsStored.appIcon as string | null) ?? null } : {};
    await this.commitState({ ...stored, ...artRef }, () => settingsStore.patch(settingsStored));
    // After the write, so the line is only ever true. One per change, never per request.
    if (partial.icon) {
      console.log(
        `[branding] custom tab and home-screen icon set, home-screen background ${scrub(partial.icon.background)}, tab background ${scrub(partial.icon.tabBackground ?? NO_TAB_BACKGROUND)}`,
      );
    } else if (partial.iconTabBackground !== undefined || partial.iconBackground !== undefined) {
      const said: string[] = [];
      if (partial.iconTabBackground !== undefined) said.push(`tab icon background set to ${partial.iconTabBackground}`);
      if (partial.iconBackground !== undefined) {
        said.push(`home-screen icon colour set to ${partial.iconBackground} without redrawing the images; Branding redraws them when it next opens`);
      }
      console.log(`[branding] ${scrub(said.join("; "))}`);
    } else if (partial.icon === null) {
      console.log("[branding] custom tab and home-screen icon removed; the tab follows the logo and phones show the built-in icon");
    }
    this.broadcast();
    return this.state;
  }

  /** Set (or clear, with color=null) a user-assigned caption color for a ProdCom
   *  channel label. Persisted + broadcast so kiosks recolor live. */
  async setCaptionChannelColor(channel: string, color: string | null): Promise<StageState> {
    const key = channel.trim();
    // The route holds both to their rules (a channel name, a hex color or null); these
    // are for a caller that did not, and refuse rather than answer ok having saved nothing.
    // A restore refuses these keys, so a save must never write one.
    if (!key || !isSafeKey(key)) throw new Refused("a caption channel needs a name");
    if (color !== null && !CAPTION_COLOR.test(color.trim())) throw new Refused("a caption color is a hex color, or null to go back to automatic");
    const colors = new Map(Object.entries(this.state.captionChannelColors));
    if (color !== null) colors.set(key, normalizeCaptionColor(color));
    else colors.delete(key);
    const next = Object.fromEntries(colors);
    await this.commitSetting({ captionChannelColors: next });
    this.broadcast();
    return this.state;
  }

  /** Turn "follow ProdCom's channel colors" on or off. A per-channel custom
   *  pick (captionChannelColors above) always wins over either default;
   *  clearing one returns that channel to whichever default is active now. */
  async setFollowProdcomColors(on: boolean): Promise<StageState> {
    await this.commitSetting({ followProdcomColors: on });
    this.broadcast();
    return this.state;
  }

  /** Original upload + saved crop transform for a brand image, for re-editing. */
  async getBrandingSource(target: "app" | "empty" | "avatar" | "icon" = "app"): Promise<{
    original: string | null;
    crop: { scale: number; x: number; y: number } | null;
    /** The icon only: the square art its sizes are drawn from, so a new background
     *  can redraw them without the operator uploading again. */
    art?: string | null;
  }> {
    const settings = await settingsStore.load();
    if (target === "empty") {
      return {
        original: settings.emptySlotLogoOriginal ?? null,
        crop: settings.emptySlotLogoCrop ?? null,
      };
    }
    if (target === "avatar") {
      return {
        original: settings.defaultAvatarOriginal ?? null,
        crop: settings.defaultAvatarCrop ?? null,
      };
    }
    if (target === "icon") {
      return {
        original: settings.appIconOriginal ?? null,
        crop: settings.appIconCrop ?? null,
        art: settings.appIcon ?? null,
      };
    }
    return { original: settings.appLogoOriginal ?? null, crop: settings.appLogoCrop ?? null };
  }

  // ── Presets ───────────────────────────────────────────────────────────

  /** The saved layout (slot preset) with this id, or a 404 (the id logged): recall,
   *  rename, overwrite, delete and a board made from one all refuse the same way. */
  private savedLayout(presets: readonly SlotPreset[], id: string): SlotPreset {
    const preset = presets.find((p, i, all) => isSavedLayout(p, i, all) && p.id === id);
    if (!preset) {
      // The reply names it as the page does; the id is for whoever reads the log.
      console.warn(`[stage-controller] saved layout refused: ${scrub(id)} not found`);
      throw new SlotsNotFoundError("That saved layout no longer exists.");
    }
    return preset;
  }

  /** Refuses as a write to it would when there is no saved layout with this id:
   *  a PATCH that changes nothing still says the layout is gone. */
  async requirePreset(id: string): Promise<void> {
    this.savedLayout(await presetsStore.load(), id);
  }

  async listPresets(): Promise<SlotPreset[]> {
    return presetsStore.load();
  }

  /**
   * The board an arrangement captures for a view: the one a slots view shows,
   * or, on a custom view, the one its single slots widget shows. With several
   * widgets "the view's slots" has no one meaning, and the caller names the
   * board instead.
   */
  private boardForPresetTarget(viewId: string): string | null {
    const view = this.state.views.find((v) => v.id === viewId);
    if (!view) return null;
    if (view.kind === "slots") return viewBoardId(view);
    if (view.kind === "custom") {
      const boards: (string | null)[] = [];
      forEachSlotsGrid([view], (oid, config) => boards.push(gridBoardId(config, oid)));
      if (boards.length === 1) return boards[0] ?? null;
    }
    return null;
  }

  async savePreset(target: string, name: string): Promise<SlotPreset[]> {
    const viewId = this.viewIdForTarget(target);
    console.log(`[stage-controller] savePreset "${scrub(name)}" for view=${scrub(viewId)}`);
    const boardId = this.boardForPresetTarget(viewId);
    return this.savePresetOf(boardId, viewId, name);
  }

  /** Save the layout a board shows now as a named layout, recalled into that
   *  board by default. */
  async savePresetFromBoard(boardId: string, name: string): Promise<SlotPreset[]> {
    this.boardFor("board", boardId);
    console.log(`[stage-controller] savePreset "${scrub(name)}" for board=${scrub(boardId)}`);
    return this.savePresetOf(boardId, `board ${boardId}`, name);
  }

  private async savePresetOf(boardId: string | null, what: string, name: string): Promise<SlotPreset[]> {
    const rawSlots = boardId ? (this.rawSlotsByBoard.get(boardId) ?? (await this.rawFor(boardId))) : [];
    // REFUSE rather than save nothing. This used to be `?? []`, so a target with
    // no entry in rawSlotsByView — every custom view, whose slots live per layout
    // object — silently produced an empty arrangement, saved and toasted as a
    // success. An arrangement that captures nothing is never what was meant.
    if (rawSlots.length === 0) {
      throw new Error(
        `Nothing to save: ${what} has no slots. A saved layout captures a board's current slots.`,
      );
    }
    const newPreset: SlotPreset = {
      id: randomUUID(),
      name,
      // Deep-clone with fresh slot ids so preset slots are independent.
      slots: stripResolvedFields(rawSlots).map((s) => ({ ...s, id: randomUUID() })),
      createdAt: new Date().toISOString(),
      ...(boardId ? { boardId } : {}),
    };
    return presetsStore.update((presets) => [...presets, newPreset]);
  }

  /**
   * Apply a saved arrangement to a view.
   *
   * Returns the view it actually wrote to, not just the new state. The caller
   * reads the applied slots back by that id: assuming it matched the id passed in
   * is what let a misdirected apply look like a success — nine slots written to
   * another view, and a toast saying "Arrangement applied".
   */
  async applyPreset(
    target: string,
    id: string,
    slotsTarget?: SlotsTarget,
  ): Promise<{ state: StateReply; viewId: string }> {
    const viewId = this.viewIdForTarget(target);
    const preset = this.savedLayout(await presetsStore.load(), id);

    // Refuse rather than write somewhere nothing reads. A custom view's slots live
    // per layout object, and a view that owns no slots at all (one embedding
    // another view's grid) can never show what we would write here.
    const view = this.state.views.find((v) => v.id === viewId);
    if (view && view.kind !== "slots") {
      throw new Error(
        `"${view.name}" is a ${view.kind} view and has no slots of its own. ` +
          "Recall the arrangement on the Mic Slots view it shows instead.",
      );
    }

    console.log(`[stage-controller] applyPreset "${scrub(preset.name)}" (${scrub(id)}) for view=${scrub(viewId)}`);

    // Deep-clone with fresh slot ids so applied slots are independent of the preset.
    const slots: Slot[] = this.presetSlots(preset).map((s) => ({ ...s, id: randomUUID() }));
    // Lands on whichever target the editor is showing: recalling an arrangement
    // while looking at this week's board must not rewrite the type's default.
    const state = await this.setViewSlots(viewId, slots, slotsTarget);
    return { state, viewId };
  }

  /**
   * A saved layout's slots, to recall. Refused (400) when any of them cannot
   * be read: recalling the rest would report success having placed less than
   * the layout holds. The preset stays saved as it is, and the log names each
   * slot (readableSlots); saving over it replaces them.
   */
  private presetSlots(preset: SlotPreset): Slot[] {
    const stored: unknown = preset.slots;
    const slots = readableSlots(stored, `saved layout "${preset.name}"`);
    const unreadable = Array.isArray(stored) ? stored.length - slots.length : 1;
    if (unreadable > 0) {
      throw new SlotsNotFoundError(
        `The saved layout "${preset.name}" has ${unreadable === 1 ? "a slot" : `${unreadable} slots`} the server cannot read, so it was not recalled. The log names ${unreadable === 1 ? "it" : "them"}; save over the layout to replace ${unreadable === 1 ? "it" : "them"}.`,
        400,
      );
    }
    return slots;
  }

  async deletePreset(id: string): Promise<SlotPreset[]> {
    // Checked on the list the write is built on: a delete of one already gone is a 404.
    const presets = await presetsStore.update((presets) => {
      this.savedLayout(presets, id);
      return presets.filter((p, i, all) => !isSavedLayout(p, i, all) || p.id !== id);
    });
    console.log(`[stage-controller] deletePreset ${scrub(id)}`);
    return presets;
  }

  /** Add a saved layout from data. `boardId` records the board it came from, so
   *  recalling it defaults there; an unknown board is refused rather than stored
   *  as a pointer at nothing. */
  async importPreset(name: string, slots: Slot[], boardId?: string): Promise<SlotPreset[]> {
    if (boardId !== undefined) this.boardFor("board", boardId);
    const newPreset: SlotPreset = {
      id: randomUUID(),
      name: name.trim() || "Imported",
      slots: stripResolvedFields(slots).map((s, i) => ({ ...s, id: randomUUID(), order: i })),
      createdAt: new Date().toISOString(),
      ...(boardId !== undefined ? { boardId } : {}),
    };
    console.log(`[stage-controller] importPreset "${scrub(newPreset.name)}" (${scrub(newPreset.slots.length)} slots)`);
    return presetsStore.update((presets) => [...presets, newPreset]);
  }

  /** Reorder the preset bank to match `orderedIds` (unknown ids ignored, missing
   *  ones after, in the order they were) — mirrors reorderViews. An entry that is
   *  not a saved layout keeps its place in the file. */
  async reorderPresets(orderedIds: string[]): Promise<SlotPreset[]> {
    const rank = new Map<unknown, number>();
    for (const id of orderedIds) if (!rank.has(id)) rank.set(id, rank.size);
    const reordered = await presetsStore.update((presets) => {
      const layouts = presets.filter(isSavedLayout);
      const sorted = layouts.map((p, at) => ({ p, at, r: rank.get(p.id) ?? rank.size })).sort((a, b) => a.r - b.r || a.at - b.at);
      let next = 0;
      return presets.map((p, i, all) => (isSavedLayout(p, i, all) ? sorted[next++]!.p : p));
    });
    console.log(`[stage-controller] reorderPresets → ${scrub(reordered.filter(isSavedLayout).map((p) => p.id).join(", "))}`);
    return reordered;
  }

  async renamePreset(id: string, name: string): Promise<SlotPreset[]> {
    const trimmed = name.trim();
    if (!trimmed) return presetsStore.load();
    const presets = await presetsStore.update((presets) => {
      this.savedLayout(presets, id);
      return presets.map((p, i, all) => (isSavedLayout(p, i, all) && p.id === id ? { ...p, name: trimmed } : p));
    });
    console.log(`[stage-controller] renamePreset ${scrub(id)} → "${scrub(trimmed)}"`);
    return presets;
  }

  /** Replace a preset's slots with the target view's current slots (a "save over"
   *  this preset). Reuses the savePreset snapshot logic. */
  // `explicitSlots` overwrites with the given slots directly (used by inline
  // mic-slots objects, which aren't view-keyed); otherwise read the target view's.
  //
  // `boardId` records the board the layout now comes from, so recalling it defaults
  // there; an unknown board is refused, and so is overwriting with no slots (that
  // would empty a saved layout the operator meant to keep) — whether they were
  // sent empty or read from a view that shows none. A view's slots are read the
  // way savePreset reads them, so a custom view's one widget counts.
  async overwritePreset(id: string, target: string, explicitSlots?: Slot[], newBoardId?: string): Promise<SlotPreset[]> {
    if (newBoardId !== undefined) this.boardFor("board", newBoardId);
    let rawSlots: Slot[];
    if (explicitSlots !== undefined) {
      rawSlots = explicitSlots;
    } else {
      const boardId = this.boardForPresetTarget(this.viewIdForTarget(target));
      rawSlots = boardId ? (this.rawSlotsByBoard.get(boardId) ?? (await this.rawFor(boardId))) : [];
    }
    if (rawSlots.length === 0) {
      throw new SlotsNotFoundError("A saved layout cannot be overwritten with no slots.", 400);
    }
    console.log(`[stage-controller] overwritePreset ${scrub(id)} (${scrub(rawSlots.length)} slots)`);
    const slots = stripResolvedFields(rawSlots).map((s) => ({ ...s, id: randomUUID() }));
    // Checked on the list the write is built on: a delete landing first is a 404.
    return presetsStore.update((presets) => {
      this.savedLayout(presets, id);
      return presets.map((p, i, all) => (isSavedLayout(p, i, all) && p.id === id ? { ...p, slots, ...(newBoardId !== undefined ? { boardId: newBoardId } : {}) } : p));
    });
  }

  // ── Views (content) ─────────────────────────────────────────────────

  getViews(): View[] {
    return [...this.state.views];
  }

  async createView(
    name: string,
    kind: ViewKind = "slots",
    surface: ViewSurface = "display",
  ): Promise<StageState> {
    await this.viewWrites.enqueue(() => this.createViewRecord(name, kind, surface));
    return this.state;
  }

  /**
   * createView, returning the View it made. A caller that needs the new id must
   * not read it back as the last entry of `state.views`: that is read after an
   * await, and a second create landing in between hands both callers the later
   * one (the same trap addOutput's comment describes).
   */
  private async createViewRecord(
    name: string | undefined,
    kind: ViewKind = "slots",
    surface: ViewSurface = "display",
    /** Told the view in the same synchronous turn it enters the state, BEFORE the
     *  write that can fail. See addOutput's `onAssigned`. */
    onAssigned?: (view: View) => void,
  ): Promise<View> {
    const id = await this.allocateViewId();
    // A kind with nothing to operate asked for as a console would be a console
    // that cannot carry a control: a promise the screen could not keep.
    const effectiveSurface: ViewSurface = viewCanBeControlSurface({ kind }) ? surface : "display";
    const viewName = name?.trim() || defaultViewName(kind);
    // A new slots screen gets a board of its own, named after it, before the view
    // is saved: a view pointing at a board that failed to be made would show
    // nothing and could not be saved to, where a board whose view failed to save
    // is listed on the Mic slots page as unused.
    const boardId = kind === "slots" ? await this.newBoard(viewName, `screen ${id}`) : undefined;
    const view: View = {
      id,
      name: viewName,
      kind,
      surface: effectiveSurface,
      ndiSource: null,
      createdAt: new Date().toISOString(),
      layout: kind === "custom" ? defaultCustomLayout() : null,
      ...(boardId ? { boardId } : {}),
    };
    console.log(`[stage-controller] createView id=${scrub(id)} name="${scrub(view.name)}" kind=${scrub(kind)}`);
    const views = [...this.state.views, view];
    await this.commitState({ views }, () => {
      onAssigned?.(view);
      return viewsStore.save(views);
    }, { resolve: true });
    if (boardId) this.rawSlotsByBoard.set(boardId, []);
    this.recomputeResolved();
    this.broadcast();
    return view;
  }

  /** The view with this id, or a throw naming the operation (`views:rename`) that asked. */
  private requireView(id: string, what: string): View {
    const view = this.state.views.find((v) => v.id === id);
    if (!view) {
      console.log(`[stage-controller] ${scrub(what)} refused: view ${scrub(id)} not found`);
      throw new ViewNotFoundError();
    }
    return view;
  }

  /**
   * The one write behind every setter that changes fields on a single view: patch
   * it, log, assign the state, save, recompute, broadcast. The views twin of
   * patchOutput, for the setters with nothing of their own to do between the
   * save and the broadcast. The caller has already refused what it refuses and
   * built `logLine` with scrub() on every value it carries.
   */
  private async commitViewPatch(id: string, patch: Partial<View>, logLine: string): Promise<StageState> {
    const views = this.state.views.map((v) => (v.id === id ? { ...v, ...patch } : v));
    console.log(scrub(logLine, 400));
    await this.commitViews(views);
    this.recomputeResolved();
    this.broadcast();
    return this.state;
  }

  /** commitViewPatch for a setter whose patch is its arguments alone, in a viewWrites turn of its
   *  own, the view looked up in that turn: a delete queued first refuses it rather than answering
   *  200 and keeping nothing. */
  private patchViewInTurn(id: string, what: string, patch: Partial<View>, logLine: string): Promise<StageState> {
    return this.viewWrites.enqueue(async () => {
      this.requireView(id, what);
      return this.commitViewPatch(id, patch, logLine);
    });
  }

  async renameView(id: string, name: string): Promise<StageState> {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("views:rename — name must be non-empty");
    return this.patchViewInTurn(id, "views:rename", { name: trimmed }, `[stage-controller] renameView id=${scrub(id)} name="${scrub(trimmed)}"`);
  }

  /** Change a View's kind (used by the legacy /api/displays kind alias). */
  /**
   * Change what a View is for.
   *
   * A view's surface is the role of every screen showing it, so changing one a
   * screen shows changes that screen: a read-only screen on a view that becomes a
   * console goes live, and a control surface on one that becomes a wall view stops
   * working. That is refused here, naming the screens, rather than done silently
   * (an unbinding nobody was told about is how an operator discovers on Sunday
   * morning that a screen changed on Thursday). setViewRole is the call that
   * changes a view with screens on it, once the operator has been asked.
   */
  async setViewSurface(
    id: string,
    surface: ViewSurface,
    /** The caller has told the operator which screens this changes. */
    opts: { screensConfirmed?: boolean } = {},
  ): Promise<StageState> {
    return this.viewWrites.enqueue(() => this.setViewSurfaceNow(id, surface, opts));
  }

  private async setViewSurfaceNow(id: string, surface: ViewSurface, opts: { screensConfirmed?: boolean }): Promise<StageState> {
    const view = this.requireView(id, "setViewSurface");
    if (surface === "console" && viewSurface(view) !== "console") this.assertCanBeControlSurface(view);

    if (!opts.screensConfirmed) {
      const refusal = this.surfaceChangeRefusal(view, surface);
      if (refusal) throw new Error(refusal);
    }

    const views = this.state.views.map((v) => (v.id === id ? { ...v, surface } : v));
    console.log(`[stage-controller] setViewSurface view=${scrub(id)} → ${scrub(surface)}`);
    await this.commitViews(views);
    this.recomputeResolved();
    this.broadcast();
    return this.state;
  }

  /** Why a view with screens on it may not change to `surface` without the
   *  operator being asked, or null. The view's role is every screen's role. */
  private surfaceChangeRefusal(view: View, surface: ViewSurface): string | null {
    const shownOn = screensShowing(view.id, this.state.outputs);
    if (viewSurface(view) === surface || shownOn.length === 0) return null;
    const names = shownOn.map((o) => `"${screenName(o)}"`).join(", ");
    const them = shownOn.length === 1 ? "that screen" : "those screens";
    const consequence =
      surface === "console"
        ? `making it a control surface would make ${them} one too: its buttons would go live. `
        : `making it a wall view would make ${them} read-only: its buttons would stop working. `;
    return (
      `"${view.name}" is showing on ${names}, so ${consequence}` +
      `Point ${shownOn.length === 1 ? "it" : "them"} at a different view first, or use POST /api/views/:id/surface, which asks.`
    );
  }

  async setViewKind(id: string, kind: ViewKind): Promise<StageState> {
    return this.viewWrites.enqueue(() => this.setViewKindNow(id, kind));
  }

  private async setViewKindNow(id: string, kind: ViewKind): Promise<StageState> {
    const current = this.requireView(id, "views:setKind");
    // A console is live on every screen showing it, so it may only become a kind
    // that still has something to operate.
    if (viewSurface(current) === "console") this.assertCanBeControlSurface({ ...current, kind });
    // Becoming a slots screen needs a board. One it pointed at before is kept
    // (the pointer stays, dormant, through a kind change); a view from before
    // boards whose own id is a board shows that one, as the migration would
    // have pointed it; otherwise it gets a new board named after it.
    const boardId =
      kind === "slots" && current.boardId === undefined
        ? this.boards.has(id)
          ? id
          : await this.newBoard(current.name, `screen ${id}`)
        : current.boardId;
    const views = this.state.views.map((v) =>
      v.id === id
        ? {
            ...v,
            kind,
            layout: kind === "custom" ? (v.layout ?? defaultCustomLayout()) : v.layout,
            ...(boardId ? { boardId } : {}),
          }
        : v,
    );
    console.log(`[stage-controller] setViewKind id=${scrub(id)} kind=${scrub(kind)}`);
    await this.commitViews(views);
    await this.loadShownBoards();
    this.recomputeResolved();
    this.broadcast();
    return this.state;
  }

  /** Assign (or clear) the NDI source a View should show. Empty → null. */
  async setViewNdiSource(id: string, source: string | null): Promise<StageState> {
    const ndiSource = source?.trim() ? source.trim() : null;
    return this.patchViewInTurn(
      id,
      "views:setNdiSource",
      { ndiSource },
      `[stage-controller] setViewNdiSource id=${scrub(id)} source=${scrub(ndiSource ?? "(none)")}`,
    );
  }

  /**
   * Set (or clear) a slots screen's half of charger alignment: its display
   * width. A body that also carries `columnWidthIn` — the shape before boards,
   * which the screen editor still sends — sets that on the screen's board, which
   * every screen showing the board shares. Clearing it clears only this screen's
   * display width; the board keeps its column width for the others.
   */
  async setViewSlotsLayout(id: string, slotsLayout: ViewSlotsLayout | null): Promise<StageState> {
    return this.viewWrites.enqueue(() => this.setViewSlotsLayoutNow(id, slotsLayout));
  }

  /**
   * The column width a screen's or widget's old `slotsLayout` sets on its board:
   * a positive number, held to the ceiling a PATCH is (MAX_COLUMN_WIDTH_IN, as a
   * restore and an import hold it). Anything else sets nothing, as a
   * non-positive one never did, rather than failing a save half-way through.
   */
  private async adoptColumnWidth(boardId: string | null, raw: unknown): Promise<void> {
    const sent = positiveOrNull(raw);
    const columnWidthIn = fitColumnWidth(sent);
    if (columnWidthIn === null || !boardId || !this.boards.has(boardId) || this.boards.get(boardId)?.columnWidthIn === columnWidthIn) return;
    if (sent !== columnWidthIn) {
      console.log(`[boards] "${scrub(this.boards.get(boardId)!.name)}" (${scrub(boardId)}): a column width of ${scrub(sent)}in was held to ${scrub(MAX_COLUMN_WIDTH_IN)}in, the widest a board may be`);
    }
    await this.updateBoard(boardId, { columnWidthIn });
  }

  private async setViewSlotsLayoutNow(id: string, slotsLayout: ViewSlotsLayout | null): Promise<StageState> {
    const view = this.requireView(id, "views:setSlotsLayout");
    const displayWidthIn = slotsLayout ? positiveOrNull(slotsLayout.displayWidthIn) : null;
    await this.adoptColumnWidth(viewBoardId(view), slotsLayout?.columnWidthIn);
    return this.commitViewPatch(
      id,
      { slotsLayout: displayWidthIn !== null ? { displayWidthIn } : null },
      `[stage-controller] setViewSlotsLayout id=${scrub(id)} ${displayWidthIn !== null ? `${scrub(displayWidthIn)}in` : "(off)"}`,
    );
  }

  /**
   * Why a view could not be given this ServiceCue layout, or null. Refused rather
   * than stored: an unknown id renders as ALL columns, which looks like a working
   * display showing the wrong thing, so failing the write is the only outcome the
   * operator can act on. For a route that must refuse before it writes anything.
   */
  async serviceCueLayoutRefusal(serviceCueLayoutId: string | null): Promise<string | null> {
    if (!serviceCueLayoutId) return null;
    const known = await serviceCueLayoutsStore.load();
    return known.some((l) => l.id === serviceCueLayoutId) ? null : `no ServiceCue layout ${serviceCueLayoutId}`;
  }

  /** Pick which saved ServiceCue layout a "script" View renders. */
  async setViewServiceCueLayout(id: string, serviceCueLayoutId: string | null): Promise<StageState> {
    return this.viewWrites.enqueue(() => this.setViewServiceCueLayoutNow(id, serviceCueLayoutId));
  }

  private async setViewServiceCueLayoutNow(id: string, serviceCueLayoutId: string | null): Promise<StageState> {
    this.requireView(id, "views:setServiceCueLayout");
    const refused = await this.serviceCueLayoutRefusal(serviceCueLayoutId);
    if (refused) throw new Error(`views:setServiceCueLayout — ${refused}`);
    return this.commitViewPatch(
      id,
      { serviceCueLayoutId },
      `[stage-controller] setViewServiceCueLayout id=${scrub(id)} → ${scrub(serviceCueLayoutId)}`,
    );
  }

  /**
   * Hide or show the operator app's chrome while this View is open as a console.
   *
   * Stored on any View rather than refused for a display: the flag is dormant
   * there (a display has no shell), and refusing it would lose the setting every
   * time a console was flipped to a display and back.
   */
  async setViewHideChrome(id: string, hideChrome: boolean): Promise<StageState> {
    return this.patchViewInTurn(
      id,
      "views:setHideChrome",
      { hideChrome },
      `[stage-controller] setViewHideChrome id=${scrub(id)} → ${scrub(hideChrome ? "HIDDEN" : "shown")}`,
    );
  }

  /**
   * List a console in the operator app's sidebar, or take it out of the list.
   *
   * Stored on any View rather than refused for a display, like the chrome flag:
   * it is dormant there, and refusing it would lose the choice every time a
   * console was flipped to a display and back. Nothing else reads it — a hidden
   * console keeps its live controls, its page and its URL.
   */
  async setViewShowInSidebar(id: string, showInSidebar: boolean): Promise<StageState> {
    return this.patchViewInTurn(id, "views:setShowInSidebar", { showInSidebar }, showInSidebarLine(id, showInSidebar));
  }

  /**
   * Replace a custom View's layout (visual editor save).
   *
   * `expectedRev` is the revision the editor opened. When it no longer matches,
   * someone else has saved this view in the meantime and this save would erase
   * their work, so it is REFUSED and the caller decides. Omitting it forces the
   * save through — that is the deliberate "overwrite anyway" path.
   *
   * A refused save writes nothing. Pointing an old editor's widgets can make or
   * copy a board and change a column width, and converting a Run an action
   * Button adds a cue; all of that awaits, so two saves opened at the same
   * revision used to both pass the check, and the one refused after its writes
   * left them behind. Saves now queue, and the revision is checked first thing
   * in the queue, before any write: only a layout save moves `layoutRev`, so
   * nothing can change it between that check and this save's own write.
   */
  async setViewLayout(id: string, layout: LayoutDTO, expectedRev?: number): Promise<StageState> {
    return this.viewWrites.enqueue(() => this.setViewLayoutNow(id, layout, expectedRev));
  }

  private async setViewLayoutNow(id: string, layout: LayoutDTO, expectedRev?: number): Promise<StageState> {
    const current = this.requireView(id, "views:setLayout");
    const rev = layoutRevOf(current.layoutRev);
    if (expectedRev !== undefined && expectedRev !== rev) {
      console.log(`[stage-controller] setViewLayout id=${scrub(id)} refused: the editor opened rev=${scrub(expectedRev)}, it is at rev=${scrub(rev)}`);
      throw new LayoutConflictError(id, expectedRev, rev);
    }
    const pointedGrids = await this.pointLayoutGrids(current, layout);
    // A Run an action Button saved back by an older tab becomes a Button with a command of its own
    // here too, not only at start-up and on import: nothing presses the old type, and the next
    // start may be weeks away. A failure is logged and the layout saves as sent.
    const converted = await runActionButtonMigration([{ ...current, layout: pointedGrids }], { onSave: true, deps: await liveRulesDeps() });
    if (converted.failure) console.error(scrub(converted.failure));
    const sent = converted.views[0]!.layout!;
    // What the editor never showed (an entry that is not a layout object) is
    // kept: see keepUnreadableObjects.
    const pointed = { ...sent, objects: keepUnreadableObjects(current.layout?.objects, sent.objects) };
    const views = this.state.views.map((v) => (v.id === id ? { ...v, layout: pointed, layoutRev: rev + 1 } : v));
    const objectCount = Array.isArray(layout.objects) ? layout.objects.length : 0;
    console.log(`[stage-controller] setViewLayout id=${scrub(id)} (${scrub(objectCount)} objects) rev=${scrub(rev + 1)}`);
    try {
      await this.commitViews(views);
    } catch (err) {
      // The cues are on disk and their Buttons are not: named, as an import names
      // them, since the Automation page shows them as ownerless. Rethrown with the
      // save's own reason.
      if (converted.cuesWritten.length > 0) {
        console.error(
          `[automation] layout save failed after its cues were written; kept ${scrub(converted.cuesWritten.join(", "))} with no Button, delete them from Automation`,
        );
      }
      throw err;
    }
    // After the save: a conversion whose layout did not land is not one to announce.
    if (converted.line) console.log(scrub(converted.line));
    // Rows for any board a new or repointed widget shows, and none kept for a
    // board nothing shows any more.
    await this.loadShownBoards();
    this.recomputeResolved();
    this.broadcast();
    return this.state;
  }

  /**
   * Point a stored Button at the command just written for it (POST
   * /api/automation/owned-press), in the same request, so the bind lands when the page
   * that asked has closed and never reads the reply. It changes the layout, so `layoutRev`
   * moves and an editor that opened it before is told it changed elsewhere; the new
   * revision is returned so the editor that picked can move past its own bind. Nothing is
   * written, and null returned, when the stored view has no such Button (one only in an
   * unsaved draft, which its editor binds) or it names the command already.
   */
  async bindButtonCue(owner: OwnedBy, cue: string): Promise<number | null> {
    return this.viewWrites.enqueue(async () => {
      const view = this.state.views.find((v) => v.id === owner.viewId);
      if (!view?.layout) return null;
      const objects = mapLayoutObjects(view.layout.objects, (o) =>
        o.id === owner.objectId && o.config.type === "cue-button" && o.config.cue !== cue
          ? { ...o, config: { ...o.config, cue } }
          : o,
      );
      if (objects === view.layout.objects) return null;
      const layoutRev = layoutRevOf(view.layoutRev) + 1;
      await this.commitViewPatch(
        view.id,
        { layout: { ...view.layout, objects }, layoutRev },
        `[automation] button ${scrub(owner.objectId)} on view ${scrub(owner.viewId)} now presses ${scrub(cue)} rev=${scrub(layoutRev)}`,
      );
      return layoutRev;
    });
  }

  /**
   * The layout as it is saved: every slots widget pointing at a board.
   *
   * A widget naming a board refers to one that exists, or the save is refused —
   * a pointer at nothing would draw an empty grid that looks deliberately so.
   *
   * A widget still in the shape before boards (`source`, `sourceViewId`,
   * `slotsLayout`) comes from an editor that predates them, and is read the way
   * the migration reads one: "inline" keeps the board it shows (or gets one of
   * its own, under its object id), "view" shows that view's board, and a column
   * width moves onto the board. Those fields are not stored.
   */
  private async pointLayoutGrids(current: View, layout: LayoutDTO): Promise<LayoutDTO> {
    const stored = new Map<string, string | null>();
    if (current.layout) {
      walkLayoutObjects(current.layout.objects, (o) => {
        if (o.config.type === "slots-grid") stored.set(o.id, gridBoardId(o.config, o.id));
      });
    }
    const objects = structuredClone(layout.objects);
    const pending: { objectId: string; config: Extract<LayoutObject["config"], { type: "slots-grid" }> }[] = [];
    walkLayoutObjects(objects, (o) => {
      if (o.config.type !== "slots-grid") return;
      const c = o.config;
      if (!hasLegacyGridFields(c)) {
        if (typeof c.boardId === "string" && c.boardId && !this.boards.has(c.boardId)) {
          throw new SlotsNotFoundError(`There is no board ${c.boardId} for mic-slots object ${o.id} to show.`, 400);
        }
        return;
      }
      pending.push({ objectId: o.id, config: c });
    });
    if (pending.length === 0) return { ...layout, objects };
    const byObject = new Map(pending.map((p) => [p.objectId, p.config]));
    const replace = new Map<string, LayoutObject["config"]>();
    for (const { objectId, config: c } of pending) {
      let boardId: string | null;
      if (c.source === "inline") {
        // "Define here" is a board of the widget's own. One it showed that a
        // slots screen also shows is that screen's live wall: the widget gets
        // its own copy of it, as a pre-boards inline widget had its own rows.
        const was = stored.get(objectId) ?? null;
        if (was !== null && this.boards.has(was) && this.boardShownByScreen(was)) {
          boardId = await this.duplicateBoardRecord(was, `${current.name} · widget`);
          console.log(
            `[boards] a widget (${scrub(objectId)}) on "${scrub(current.name)}" was set to Define here over screen board "${scrub(this.describeBoard(was))}"; it now has its own copy (${scrub(boardId)})`,
          );
        } else {
          boardId = was ?? objectId;
          if (!this.boards.has(boardId)) {
            await this.newBoard(`${current.name} · widget`, `widget ${objectId}`, { id: boardId });
          }
        }
      } else if (c.source === "view") {
        // Only a slots screen's rows were ever drawn through an embed.
        const src = this.state.views.find((v) => v.id === c.sourceViewId);
        boardId = src?.kind === "slots" ? viewBoardId(src) : null;
      } else {
        boardId = typeof c.boardId === "string" && c.boardId ? c.boardId : (stored.get(objectId) ?? null);
      }
      await this.adoptColumnWidth(boardId, c.slotsLayout?.columnWidthIn);
      const displayWidthIn = "slotsLayout" in c ? positiveOrNull(c.slotsLayout?.displayWidthIn) : gridDisplayWidthIn(c);
      replace.set(objectId, pointedGrid(c, boardId, displayWidthIn));
    }
    walkLayoutObjects(objects, (o) => {
      const next = byObject.has(o.id) ? replace.get(o.id) : undefined;
      if (next) o.config = next;
    });
    return { ...layout, objects };
  }

  /**
   * Copy a view. Answers the state and the copy this call made, so a caller need
   * not look for "the newest view" in a state another operator may have added to.
   *
   * The copy gets boards of its own, each a duplicate of the one it showed, as
   * a duplicate did before boards: sharing would silently tie the copy to the
   * original's live wall. `copyBoards: false` points it at the SAME boards — a
   * second screen over the same charger.
   */
  async duplicateView(id: string, name?: string, opts: { copyBoards?: boolean } = {}): Promise<{ state: StageState; view: View }> {
    const view = await this.viewWrites.enqueue(() => this.copyViewRecord(id, name, opts.copyBoards ?? true));
    return { state: this.state, view };
  }

  /**
   * The record a copy of `src` starts as, and the old-to-new object ids its inline
   * mic-slots follow.
   *
   * SPREADS the source, then overrides only what must differ. Listing the fields
   * to keep is how this silently dropped `surface`, `slotsLayout` and
   * `serviceCueLayoutId` — a duplicated console became a display, its buttons
   * rendering and doing nothing. A list of what to keep goes stale every time
   * View grows a field; a list of what to change does not.
   */
  private cloneViewRecord(src: View, newId: string, name: string): { copy: View; cloned: ReturnType<typeof cloneLayoutWithMap> | null } {
    // Deep-clone the layout, recording old→new object ids so inline mic-slots can
    // be carried over to the copy.
    const cloned = src.layout ? cloneLayoutWithMap(src.layout) : null;
    // A widget in the shape before boards finds its board by its OWN object id,
    // which the clone just changed. Pointed explicitly here, at the board the
    // original shows, so the copy shows it too.
    if (cloned) {
      const oldIdOf = new Map([...cloned.idMap].map(([from, to]) => [to, from]));
      walkLayoutObjects(cloned.layout.objects, (o) => {
        if (o.config.type !== "slots-grid" || !hasLegacyGridFields(o.config)) return;
        o.config = pointedGrid(o.config, gridBoardId(o.config, oldIdOf.get(o.id) ?? o.id));
      });
    }
    const srcBoard = src.kind === "slots" ? viewBoardId(src) : null;
    const copy: View = {
      ...src,
      ...(srcBoard ? { boardId: srcBoard } : {}),
      id: newId,
      name,
      ndiSource: src.ndiSource ?? null,
      createdAt: new Date().toISOString(),
      layout: cloned?.layout ?? null,
      // Deliberately NOT inherited: it is an optimistic-concurrency token, and a
      // fresh view starts at its own revision. Carrying the source's would make
      // the next save compare against a number that means nothing here.
      layoutRev: undefined,
    };
    return { copy, cloned };
  }

  /**
   * Give a copy boards of its own: each board it shows duplicated (every service
   * type's default and every plan's override, with fresh slot ids), and the copy
   * pointed at the duplicates. A board shown twice on the copy is duplicated
   * once, so the copy's widgets still share it with each other.
   */
  private async giveCopyItsOwnBoards(copy: View): Promise<View> {
    const fresh = new Map<string, string>();
    const dup = async (boardId: string | null): Promise<string | null> => {
      if (!boardId || !this.boards.has(boardId)) return boardId;
      let id = fresh.get(boardId);
      if (!id) {
        id = await this.duplicateBoardRecord(boardId, copyName(this.boards.get(boardId)?.name ?? boardId, MAX_BOARD_NAME));
        fresh.set(boardId, id);
      }
      return id;
    };
    let next: View = copy;
    if (copy.kind === "slots") {
      const b = await dup(viewBoardId(copy));
      if (b) next = { ...next, boardId: b };
    }
    if (next.layout) {
      const objects = structuredClone(next.layout.objects);
      const grids: LayoutObject[] = [];
      walkLayoutObjects(objects, (o) => {
        if (o.config.type === "slots-grid") grids.push(o);
      });
      for (const o of grids) {
        if (o.config.type !== "slots-grid") continue;
        o.config = { ...o.config, boardId: await dup(gridBoardId(o.config, o.id)) };
      }
      next = { ...next, layout: { ...next.layout, objects } };
    }
    return next;
  }

  /** duplicateView, returning the copy — see createViewRecord for why. */
  private async copyViewRecord(id: string, name: string | undefined, copyBoards: boolean): Promise<View> {
    const src = this.requireView(id, "views:duplicate");
    const newId = await this.allocateViewId();
    const cloned = this.cloneViewRecord(src, newId, name?.trim() || copyName(src.name, MAX_VIEW_NAME));
    const copy = copyBoards ? await this.giveCopyItsOwnBoards(cloned.copy) : cloned.copy;
    console.log(
      `[stage-controller] duplicateView ${scrub(id)} → ${scrub(newId)} "${scrub(copy.name)}"${scrub(copyBoards ? " with its own boards" : "")}`,
    );
    const views = [...this.state.views, copy];
    await this.commitViews(views);
    await this.loadShownBoards();
    this.recomputeResolved();
    this.broadcast();
    return copy;
  }

  /**
   * Copy another View's slot config into this one, onto ONE board.
   *
   * `target` is the board the editor is showing, the same one a slot save takes,
   * and both sides of the copy use it: the source is read from that board and
   * the destination is written to that board. Nothing else is read and NOTHING
   * is deleted.
   *
   * It used to write the source's DEFAULT into the destination's default
   * whichever side the editor was on, and then `clearOverride` the destination's
   * board for the current plan — an unconfirmed, unlogged delete of an
   * operator's week, next to a Revert action that confirms and logs the very
   * same deletion.
   *
   * On the plan side with no override on the source, the source's default is
   * copied into the destination's OVERRIDE: the point of the action is that the
   * destination ends up showing what the source shows, and rewriting the
   * destination's standing board to get there is not something the operator
   * asked for.
   */
  async copyViewSlots(targetViewId: string, fromViewId: string, target?: SlotsTarget): Promise<StateReply> {
    this.boardFor("view", targetViewId);
    const src = this.boardFor("view", fromViewId);
    return this.copyBetweenBoards(src, {}, target, "view", targetViewId);
  }

  /**
   * Copy a layout into one target of a board — POST /api/boards/:id/copy-from.
   *
   * The source is a board (this one when none is named) and one of its layouts:
   * a named plan's override, a named service type's default, or — named neither
   * — the same target as the destination. On a plan target with no override on
   * the source, that is the source's default for the plan's type, copied INTO
   * the destination's override: the point is that the destination ends up
   * showing what the source shows, without rewriting its standing layout.
   */
  async copyIntoBoard(
    boardId: string,
    from: { fromBoardId?: string; fromServiceTypeId?: string; fromPlanId?: string },
    target?: SlotsTarget,
  ): Promise<StateReply> {
    this.boardFor("board", boardId);
    const src = from.fromBoardId ? this.boardFor("board", from.fromBoardId) : boardId;
    return this.copyBetweenBoards(src, from, target, "board", boardId);
  }

  /** The body behind both: read the source layout, write it with fresh ids
   *  through the same save as any other, to the board `scope`/`key` names. */
  private async copyBetweenBoards(
    src: string,
    from: { fromServiceTypeId?: string; fromPlanId?: string },
    target: SlotsTarget | undefined,
    scope: SlotsScope,
    key: string,
  ): Promise<StateReply> {
    const effective = target ?? this.defaultSlotsTarget();
    const fresh = (rows: Slot[]) => rows.map((s) => ({ ...s, id: randomUUID() }));
    // No service type means nothing is persisted anywhere, so there is only the
    // in-memory board to copy — the same thing this did before targets existed.
    if (!effective) {
      return this.persistSlots(scope, key, fresh(this.rawSlotsByBoard.get(src) ?? []), null);
    }
    let rows: Slot[];
    if (from.fromPlanId) {
      const override = await slotsStore.getOverride(src, from.fromPlanId);
      if (override) rows = override.slots;
      else if (from.fromServiceTypeId) rows = await slotsStore.getDefault(src, from.fromServiceTypeId);
      else throw new SlotsNotFoundError(`Board ${src} has no layout saved for plan ${from.fromPlanId}.`);
    } else if (from.fromServiceTypeId) {
      rows = await slotsStore.getDefault(src, from.fromServiceTypeId);
    } else if (effective.kind === "plan") {
      const override = await slotsStore.getOverride(src, effective.planId);
      rows =
        override && override.serviceTypeId === effective.serviceTypeId
          ? override.slots
          : await slotsStore.getDefault(src, effective.serviceTypeId);
    } else {
      rows = await slotsStore.getDefault(src, effective.serviceTypeId);
    }
    // A source with no layout has nothing to copy. Writing its empty list would
    // blank a live wall and report a copy, so the target is left as it was.
    if (rows.length === 0) {
      const what = from.fromPlanId ? `plan:${from.fromPlanId}` : from.fromServiceTypeId ? `default:${from.fromServiceTypeId}` : "the same target";
      console.warn(
        `[boards] copy into "${scrub(this.describeBoard(key))}" (${scrub(key)}) ${scrub(describeSlotsTarget(effective))} skipped: "${scrub(this.describeBoard(src))}" (${scrub(src)}) ${scrub(what)} has no layout, so the target was left as it was`,
      );
      return this.state;
    }
    if (scope === "board") {
      const what = from.fromPlanId ? `plan:${from.fromPlanId}` : from.fromServiceTypeId ? `default:${from.fromServiceTypeId}` : "the same target";
      console.log(
        `[boards] copied into "${scrub(this.describeBoard(key))}" (${scrub(key)}) ${scrub(describeSlotsTarget(effective))} from "${scrub(this.describeBoard(src))}" (${scrub(src)}) ${scrub(what)}: ${scrub(rows.length)} slots`,
      );
    }
    return this.persistSlots(scope, key, fresh(rows), effective);
  }

  /**
   * `ifUnshown`: delete only a view no screen shows. Checked in the same
   * synchronous turn that reserves the view for deletion, and a view so reserved is
   * refused to every write that would point a screen at it (setOutputView,
   * addOutput), so a screen pointed at it while its inline slots are being cleaned
   * up cannot be left with a view that is gone. ViewShownError, nothing written, when
   * a screen shows it.
   */
  async deleteView(id: string, opts: { ifUnshown?: boolean } = {}): Promise<StageState> {
    // Judged in its turn, after any write to a view in flight: a second delete of the
    // same view, or one of the last two, is refused by what the first left, not by what
    // it found when it asked.
    return this.viewWrites.enqueue(() => this.deleteViewNow(id, opts));
  }

  private async deleteViewNow(id: string, opts: { ifUnshown?: boolean }): Promise<StageState> {
    this.requireView(id, "views:delete");
    // Home does not count. It is seeded on every install and invisible in every
    // list, so counting it turned "you cannot delete your last view" into "you
    // cannot delete Home" — a fresh install reads as 2 views, and deleting the
    // real one left the operator with nothing and an empty Screens page.
    if (screensListViews(this.state.views).length <= 1) {
      throw new Error("views:delete — cannot remove the last view");
    }
    if (opts.ifUnshown) {
      const showing = screensShowing(id, this.state.outputs);
      if (showing.length > 0) throw new ViewShownError(id, namedScreens(showing));
    }
    this.viewsBeingDeleted.add(id);
    try {
      return await this.dropViewNow(id);
    } finally {
      this.viewsBeingDeleted.delete(id);
    }
  }

  /** Views whose deletion is under way: no screen may be pointed at one. */
  private readonly viewsBeingDeleted = new Set<string>();

  private assertViewNotBeingDeleted(viewId: string): void {
    if (this.viewsBeingDeleted.has(viewId)) throw new Error(`view ${viewId} is being deleted`);
  }

  /**
   * Remove a view and everything keyed to it, without deleteView's "not the last
   * view" refusal. For undoing a view this controller itself just created: on an
   * install whose only view is that one, deleteView would refuse, and the
   * rollback would leave behind the very view it was asked to take back. Runs in
   * a viewWrites turn already (deleteView's, or createScreen's).
   */
  private async dropViewNow(id: string): Promise<StageState> {
    console.log(`[stage-controller] deleteView id=${scrub(id)}`);
    const removed = this.state.views.find((v) => v.id === id);
    // The boards this view and its widgets showed are NOT deleted. A board is
    // the operator's work and may be shown elsewhere; one nothing shows any
    // more is listed on the Mic slots page, where it can be deleted on purpose.
    if (removed) {
      // Notes/checklist content its objects held: keyed by object id, and
      // without this notes.json accumulates the text of every object ever
      // deleted — carried into every backup, forever.
      const objectIds: string[] = [];
      walkLayoutObjects(removed.layout?.objects ?? [], (o) => objectIds.push(o.id));
      if (objectIds.length > 0) {
        await notesStore.forget(objectIds);
        this.state = { ...this.state, notesByObject: notesStore.all() };
      }
    }
    await this.commitViews(this.state.views.filter((v) => v.id !== id));
    // Unroute any outputs pointing at this view (render placeholder, never fail).
    // views.json is still written first, so a crash between the two leaves an
    // output pointing at a view that is gone — which renders a placeholder —
    // rather than a view nothing routes to that comes back on the next boot.
    await this.outputWrites.enqueue(async () => {
      // A control surface that loses its view stops working: say which screens,
      // as every other write that flips a screen's role does.
      const stopped = viewIsConsole(removed) ? screensShowing(id, this.state.outputs) : [];
      const outputs = this.state.outputs.map((o) =>
        o.viewId === id ? { ...o, viewId: null } : o,
      );
      await this.commitOutputs(outputs);
      for (const o of stopped) this.logRoleFlip(screenName(o), false, undefined);
    });
    await this.loadShownBoards();
    this.recomputeResolved();
    this.broadcast();
    return this.state;
  }

  /** Reorder views to match the given id order (drag-and-drop). Ids not present
   *  are appended in their existing order; unknown ids are ignored. */
  async reorderViews(orderedIds: string[]): Promise<StageState> {
    return this.viewWrites.enqueue(async () => {
      const byId = new Map(this.state.views.map((v) => [v.id, v]));
      const reordered: View[] = [];
      for (const id of orderedIds) {
        const v = byId.get(id);
        if (v) {
          reordered.push(v);
          byId.delete(id);
        }
      }
      for (const v of byId.values()) reordered.push(v);
      console.log(`[stage-controller] reorderViews → ${scrub(reordered.map((v) => v.id).join(", "))}`);
      await this.commitViews(reordered);
      this.recomputeResolved();
      this.broadcast();
      return this.state;
    });
  }

  // ── Outputs (physical screens + routing) ─────────────────────────────

  getOutputs(): Output[] {
    return [...this.state.outputs];
  }

  /**
   * Returns the created output as well as the state.
   *
   * Reading `state.outputs[state.outputs.length - 1]` after this resolves is NOT
   * a way to find it: `this.state` is mutated synchronously but read back after
   * an await, so two concurrent adds each see the later one. Two devices then
   * claim the same screen and the second silently displaces the first.
   */
  async addOutput(
    /** What a new screen is born with. Every field is optional: no name is
     *  "Display N" from the id, no view is unrouted. `slug`
     *  must already have passed validateSlug against the ids and slugs in use;
     *  only the new id, which does not exist until the allocation below, is
     *  checked here. */
    fields: Partial<Pick<Output, "name" | "viewId" | "slug">> & {
      /** The kind `viewId` was when the caller asked the operator: checked in the
       *  same turn as the write, ViewSurfaceChangedError and nothing made if not. */
      expectSurface?: ViewSurface;
    } = {},
    /**
     * Told the new screen in the same synchronous turn it enters the state, and
     * BEFORE the write that can fail. For a caller that has to take back what it
     * did around it: a caller that learns the id only when this resolves never
     * learns it at all when the write fails. A failed write takes the screen back
     * out of memory itself (rollBack), so the caller's undo finds nothing to do.
     */
    onAssigned?: (output: Output) => void,
  ): Promise<{ state: StageState; output: Output }> {
    const { name, viewId, slug, expectSurface } = fields;
    // One write: the id, the floor that stops it ever coming back, and the
    // outputs list that could not be built until the id existed. The whole
    // read-allocate-write happens inside the settings write queue, so two
    // concurrent adds cannot be handed the same id.
    const output = await this.outputWrites.enqueue(async () => {
      // commitState's bookkeeping by hand: here the assignment is inside the write.
      const claim: { token: symbol | null; outputs: Output[] | null } = { token: null, outputs: null };
      try {
        const allocated = await settingsStore.allocateIds(
          "output",
          (next): { output: Output; outputs: Output[] } => {
            const id = this.nextOutputId(next);
            const num = parseInt(id.replace("display-", ""), 10);
            // Thrown before `this.state` is touched, so nothing has been assigned
            // or written when it fires.
            // Every check that depends on other screens or views is made HERE, in
            // the same synchronous turn as the assignment below: createScreen
            // checks the same things first so a refusal costs nothing, but by the
            // time this runs another write may have taken the slug or turned the
            // view into something else. See patchOutput.
            if (slug) {
              const verdict = validateSlug(slug, [...this.takenSlugs(), id]);
              if (!verdict.ok) throw new Error(verdict.reason);
            }
            if (viewId) this.assertViewIsExpectedKind(this.requireViewToShow(viewId), expectSurface);
            const created: Output = {
              id,
              name: name?.trim() || `Display ${Number.isFinite(num) ? num : this.state.outputs.length + 1}`,
              viewId: viewId ?? null,
              ...(slug ? { slug } : {}),
            };
            const outputs = [...this.state.outputs, created];
            // State FIRST, in the same synchronous turn as the read above and
            // before the write — what createView, duplicateView and
            // patchOutput all do. Assigning it after the await instead let
            // this line clobber, in memory, an edit that landed while the write
            // was in flight. The queue above is what stops the disk half: that
            // edit's patch used to land AFTER this write and replace the whole
            // array, so settings.json lost the new display and the screen was
            // gone at the next restart.
            claim.token = this.claimFields({ outputs });
            claim.outputs = outputs;
            this.state = { ...this.state, outputs };
            onAssigned?.(created);
            return { output: created, outputs };
          },
          (a) => ({ outputs: a.outputs }),
        );
        if (claim.token && claim.outputs) this.landFields({ outputs: claim.outputs });
        return allocated.output;
      } catch (err) {
        if (claim.token && claim.outputs) this.rollBack(claim.token, { outputs: claim.outputs }, err, { resolve: true });
        throw err;
      }
    });
    console.log(`[stage-controller] addOutput id=${scrub(output.id)} name="${scrub(output.name)}" viewId=${scrub(output.viewId ?? "(none)")}`);
    this.recomputeResolved();
    this.broadcast();
    return { state: this.state, output };
  }

  /**
   * The next free screen id, for allocateIds' callback. Not another screen's address
   * either: `/<id>` and `/<address>` are one namespace, so an id equal to one would answer
   * for two screens. A taken number is skipped, and the floor moves past it.
   */
  private nextOutputId(next: (existingIds: readonly string[]) => string): string {
    const ids = this.state.outputs.map((o) => o.id);
    const addresses = new Set(this.state.outputs.flatMap((o) => (o.slug ? [o.slug.toLowerCase()] : [])));
    let id = next(ids);
    while (addresses.has(id)) id = next(ids);
    return id;
  }

  /** `count` screen ids for an import to give its screens, never to be handed out again.
   *  Before the screens exist, because the views that embed them are written first. */
  allocateOutputIds(count: number): Promise<string[]> {
    return settingsStore.allocateIds("output", (next) => Array.from({ length: count }, () => this.nextOutputId(next)));
  }

  /**
   * Add the screens an import built, under ids allocateOutputIds gave, in one write: all
   * of them or none. A friendly link in use here, wanted twice, or one of the app's own is
   * left off its screen and answered, judged in the same synchronous turn as the
   * assignment: the review the operator read was of screens that may have changed since.
   */
  async addImportedOutputs(list: Output[]): Promise<{ added: Output[]; slugsLeftOff: { id: string; slug: string }[] }> {
    const slugsLeftOff: { id: string; slug: string }[] = [];
    const added = await this.outputWrites.enqueue(async () => {
      const inUse = this.takenSlugs();
      const clash = list.find((o) => inUse.includes(o.id));
      if (clash) throw new Error(`"/${clash.id}" was given to another screen while this was importing`);
      const taken = [...inUse, ...list.map((o) => o.id)];
      const views = new Set(this.state.views.map((v) => v.id));
      const outputs = list.map(({ slug, ...screen }): Output => {
        // A view deleted since it was added a moment ago is not one to point at.
        const o = screen.viewId !== null && views.has(screen.viewId) ? screen : { ...screen, viewId: null };
        if (!slug) return o;
        if (!validateSlug(slug, taken).ok) {
          slugsLeftOff.push({ id: o.id, slug });
          return o;
        }
        taken.push(slug);
        return { ...o, slug };
      });
      await this.commitOutputs([...this.state.outputs, ...outputs]);
      return outputs;
    });
    this.recomputeResolved();
    this.broadcast();
    return { added, slugsLeftOff };
  }

  /** The output with this id, or a throw naming the operation (`outputs:setView`) that asked. */
  private requireOutput(id: string, what: string): Output {
    const output = this.state.outputs.find((o) => o.id === id);
    if (!output) throw new Error(`${what} — output ${id} not found`);
    return output;
  }

  async renameOutput(id: string, name: string): Promise<StageState> {
    return this.patchOutput(id, { name });
  }

  /**
   * Set any of a screen's fields in ONE write: every field is checked before any
   * lands, so refusing one leaves the screen as it was. PATCH /api/outputs/:id
   * used to write them one at a time, and a rotation refused after a blackout
   * answered 400 with the screen already black.
   *
   * A value refused whatever the state (a rotation of 45, an empty name) is
   * refused before the queue. One judged against the state (a slug another
   * screen holds, a group or view deleted meanwhile, the view's kind against
   * `expectSurface`) is judged in the write's turn, before anything is assigned.
   * Each field that changes logs its own line. A field already set that way
   * (text size, rotation, video mode, video quality) writes nothing, and a patch of only those
   * writes nothing at all.
   */
  async patchOutput(id: string, fields: OutputPatch): Promise<StageState> {
    this.requireOutput(id, "outputs:update");
    const steps: OutputStep[] = [];
    let roleBefore: { controlSurface: boolean; screen: string } | undefined;
    const { viewId } = fields;
    if (viewId !== undefined) {
      if (viewId !== null) this.requireView(viewId, "outputs:setView");
      // Home has no geometry: it is a stack of cards sized for a browser column,
      // edited in its own tab, so on a screen it would render as exactly that. The
      // picker does not offer it, but an API call or a restored config still can.
      if (viewId === HOME_VIEW_ID) {
        throw new Error(
          `"Home" is the operator's front page, not a screen. Make a view for this screen instead.`,
        );
      }
      // Either kind of view may go on any screen: the view decides whether the
      // screen's buttons work, so there is no pairing to refuse. Asking the
      // operator before a screen goes live is the client's job; `expectSurface` is
      // how it makes the server hold the answer to what it asked about.
      steps.push({
        // Against the views as they are in the write's turn: a view deleted while
        // this waited its turn must not be pointed at.
        build: (current) => {
          const view = viewId === null ? undefined : this.requireView(viewId, "outputs:setView");
          if (viewId !== null) this.assertViewNotBeingDeleted(viewId);
          if (view) this.assertViewIsExpectedKind(view, fields.expectSurface);
          roleBefore = { controlSurface: screenIsControlSurface(current, this.state.views), screen: screenName(current) };
          return { viewId };
        },
        log: () => `[stage-controller] setOutputView output=${scrub(id)} → view=${scrub(viewId ?? "(none)")}`,
      });
    }
    if (fields.name !== undefined) {
      const name = fields.name.trim();
      if (!name) throw new Error("outputs:rename — name must be non-empty");
      steps.push({ build: () => ({ name }), log: () => `[stage-controller] renameOutput id=${scrub(id)} name="${scrub(name)}"` });
    }
    const { blackout, locked, hideTopBar, allowHls } = fields;
    if (blackout !== undefined) {
      steps.push({ build: () => ({ blackout }), log: () => `[stage-controller] setOutputBlackout output=${scrub(id)} → ${scrub(blackout ? "ON" : "off")}` });
    }
    if (locked !== undefined) {
      steps.push({ build: () => ({ locked }), log: () => `[stage-controller] setOutputLocked output=${scrub(id)} → ${scrub(locked ? "LOCKED" : "unlocked")}` });
    }
    if (hideTopBar !== undefined) {
      steps.push({ build: () => ({ hideTopBar }), log: () => `[stage-controller] setOutputHideTopBar output=${scrub(id)} → ${scrub(hideTopBar ? "HIDDEN" : "shown")}` });
    }
    if (allowHls !== undefined) {
      steps.push({ build: () => ({ allowHls }), log: () => `[stage-controller] setOutputAllowHls output=${scrub(id)} → ${scrub(allowHls ? "allowed" : "WebRTC only")}` });
    }
    // The fields typed `unknown` count as sent when their key is there, whatever
    // the value: setOutputGroups(id, undefined) is a refusal, not a no-op.
    const sent = (k: keyof OutputPatch): boolean => Object.hasOwn(fields, k);
    const { groups } = fields;
    if (sent("groups")) {
      if (!isStringList(groups)) {
        throw new Error("outputs:setGroups — groups must be an array of group ids");
      }
      let names = "";
      steps.push({
        // Against the groups as they are in the write's turn: one deleted while this
        // waited would be written on dangling, after the strip a delete runs.
        build: () => {
          const config = messagingStore.get().groups;
          const known = new Set(config.map((g) => g.id));
          const missing = groups.find((g) => !known.has(g));
          if (missing !== undefined) {
            throw new Error(`outputs:setGroups — no message group has the id ${missing}`);
          }
          const chosen = config.filter((g) => groups.includes(g.id));
          names = chosen.map((g) => g.name).join(", ");
          return { groups: chosen.map((g) => g.id) };
        },
        log: () => `[stage-controller] setOutputGroups output=${scrub(id)} → ${scrub(names || "no groups")}`,
      });
    }
    if (sent("textSize")) {
      // A display opened with `?text=` on every boot sends the size it already has;
      // writing it each time would rewrite the settings file and log a line.
      if (!isStorableTextSize(fields.textSize)) {
        throw new Error(`outputs:setTextSize — textSize must be a number from ${MIN_TEXT_SIZE} to ${MAX_TEXT_SIZE}`);
      }
      const textSize = clampTextSize(fields.textSize);
      steps.push({
        build: (current) => (current.textSize === textSize ? null : { textSize }),
        log: () => `[stage-controller] setOutputTextSize output=${scrub(id)} → ${scrub(textSize)}%`,
      });
    }
    const { rotation } = fields;
    if (sent("rotation")) {
      if (!isRotation(rotation)) {
        throw new Error(`outputs:setRotation — rotation must be one of ${ROTATIONS.join(", ")}`);
      }
      steps.push({
        build: (current) => ((current.rotation ?? 0) === rotation ? null : { rotation }),
        log: () => `[stage-controller] setOutputRotation output=${scrub(id)} → ${scrub(rotation)}`,
      });
    }
    const { videoMode } = fields;
    if (sent("videoMode")) {
      if (!isVideoMode(videoMode)) {
        throw new Error(`outputs:setVideoMode — videoMode must be one of ${VIDEO_MODES.join(", ")}`);
      }
      steps.push({
        build: (current) => ((current.videoMode ?? DEFAULT_VIDEO_MODE) === videoMode ? null : { videoMode }),
        log: () => `[stage-controller] setOutputVideoMode output=${scrub(id)} → ${scrub(videoMode)}`,
      });
    }
    const { videoQuality } = fields;
    if (sent("videoQuality")) {
      if (!isVideoQuality(videoQuality)) {
        throw new Error(`outputs:setVideoQuality — videoQuality must be one of ${VIDEO_QUALITIES.join(", ")}`);
      }
      steps.push({
        build: (current) => ((current.videoQuality ?? "auto") === videoQuality ? null : { videoQuality }),
        log: () => `[stage-controller] setOutputVideoQuality output=${scrub(id)} → ${scrub(videoQuality)}`,
      });
    }
    if (fields.slug !== undefined) {
      const slug = fields.slug.trim().toLowerCase();
      steps.push({
        build: () => {
          const verdict = validateSlug(slug, this.takenSlugs(id));
          if (!verdict.ok) throw new Error(verdict.reason);
          return { slug: slug === "" ? undefined : slug };
        },
        log: () => `[stage-controller] setOutputSlug id=${scrub(id)} slug="${scrub(slug)}"`,
      });
    }
    if (sent("groups")) await messagingStore.init();
    const changed: OutputStep[] = [];
    await this.outputWrites.enqueue(async () => {
      // Looked up in the write's turn: a rename queued behind a remove of the same
      // screen logged the rename and answered 200 having written nothing.
      const current = this.state.outputs.find((o) => o.id === id);
      if (!current) throw new Error(`output ${id} not found`);
      // Every step builds, and so refuses, before the one assignment, in the same
      // synchronous turn: a check made before the queue is a check on a state that
      // may be gone by the time the write lands (two screens both found /wing free
      // and both took it).
      let next: Partial<Output> = {};
      for (const step of steps) {
        const part = step.build(current);
        if (!part) continue;
        next = { ...next, ...part };
        changed.push(step);
      }
      if (changed.length === 0) return;
      for (const step of changed) console.log(scrub(step.log(), 400));
      await this.commitOutputs(this.state.outputs.map((o) => (o.id === id ? { ...o, ...next } : o)));
    });
    // Not optional: an Output field the kiosk reads lives on ResolvedOutput too,
    // so skipping the re-resolve leaves every display rendering the previous value.
    if (changed.length > 0) {
      this.recomputeResolved();
      this.broadcast();
    }
    const state = this.state;
    if (roleBefore && changed.length > 0) {
      const view = viewId === null ? undefined : state.views.find((v) => v.id === viewId);
      const isControlSurface = viewIsConsole(view);
      if (isControlSurface !== roleBefore.controlSurface) this.logRoleFlip(roleBefore.screen, isControlSurface, view?.name);
    }
    return state;
  }

  /**
   * Set (or clear, with "") an output's optional friendly URL slug.
   *
   * The id is never touched — `/{id}` keeps resolving forever, so a Pi or printed
   * QR pointed at it cannot break, and nothing is rekeyed so slots stay intact.
   * Validation is authoritative here rather than in the UI: a slug that collides
   * with a built-in page would not error at request time, it would silently render
   * that page instead of the display.
   */
  async setOutputSlug(id: string, slug: string): Promise<StageState> {
    return this.patchOutput(id, { slug });
  }

  /** Every screen id and friendly link in use, except `exceptId`'s own: re-saving
   *  a screen's slug must not collide with itself. */
  private takenSlugs(exceptId?: string): string[] {
    return this.state.outputs.filter((o) => o.id !== exceptId).flatMap((o) => (o.slug ? [o.id, o.slug] : [o.id]));
  }

  /**
   * Route an output to a View (or null to unroute). The recall operation.
   *
   * `expectSurface` is the kind of view the caller believes it is routing to: a
   * client that asked the operator before a screen went live sends the kind it
   * asked about. When the view is the other kind by the time the write runs (the
   * same turn as the check), nothing is written and ViewSurfaceChangedError says
   * what the view is now. Absent, the write is allowed whatever the kind: a
   * Companion recall, a script.
   */
  async setOutputView(id: string, viewId: string | null, opts: { expectSurface?: ViewSurface } = {}): Promise<StageState> {
    return this.patchOutput(id, { viewId, expectSurface: opts.expectSurface });
  }

  /** One `[screens]` line for a screen whose role just changed, so the log answers
   *  "why did that screen start (or stop) working". */
  private logRoleFlip(screen: string, nowControlSurface: boolean, viewName: string | undefined): void {
    console.log(
      `[screens] "${scrub(screen)}" is now ${scrub(nowControlSurface ? "a control surface" : "read-only")} ` +
        `(${scrub(viewName === undefined ? "shows nothing" : `shows "${viewName}"`)})`,
    );
  }

  /**
   * Run a screen write that is several writes, in order, and undo what landed if
   * one of them fails.
   *
   * Each step names itself, so the failure can say WHICH step it was and which
   * were put back; an undo that itself fails is reported as not rolled back
   * rather than swallowed. The undos run newest first, because the guards that
   * make the order of the steps matter make the order of the undos matter too.
   */
  private async runScreenSteps(
    what: string,
    steps: ScreenStep[],
  ): Promise<void> {
    const done: ScreenStep[] = [];
    for (const step of steps) {
      done.push(step);
      try {
        await step.run();
      } catch (err) {
        // The step that failed is undone too, FIRST: a write can land in memory
        // and fail on disk, and every undo here is safe to run when its step did
        // nothing (it answers `false`, and is not reported as having undone it).
        const rolledBack: string[] = [];
        const notRolledBack: string[] = [];
        for (const prior of done.reverse()) {
          if (!prior.undo) continue;
          try {
            if ((await prior.undo()) !== false) rolledBack.push(prior.label);
          } catch (undoErr) {
            notRolledBack.push(`${prior.label} (${errorMessage(undoErr)})`);
          }
        }
        console.warn(
          `[stage-controller] ${scrub(what)} failed at "${scrub(step.label)}": ${scrubCause(errorMessage(err))}; ` +
            `rolled back: ${scrub(rolledBack.join(", ") || "nothing")}` +
            (notRolledBack.length > 0 ? `; COULD NOT roll back: ${scrub(notRolledBack.join(", "))}` : ""),
        );
        // A caller's expectation that did not hold is the caller's to ask again
        // with, not the server failing part-way: it keeps its own type.
        if (err instanceof ViewSurfaceChangedError) throw err;
        throw new ScreenWriteError(what, step.label, errorMessage(err), rolledBack, notRolledBack);
      }
    }
  }

  /**
   * Make a screen, completely, or not at all.
   *
   * ONE path for the Screens page's guided creation, `POST /api/outputs` and a
   * device being claimed as a new screen. They used to be three things that
   * happened to call addOutput: the claim route had its own rollback, and neither
   * of the others validated anything.
   *
   * Validated BEFORE anything is written, so an answer the server would refuse
   * (a view that does not exist, a slug that is taken) costs nothing and leaves
   * nothing. What can only fail while writing is rolled back, and the failure says
   * what was and was not put back.
   *
   * The screen is a control surface when the view it shows is a console, so the
   * choice is the view: `viewId` names an existing one of either kind, or `newView`
   * makes one: a "wall" view (read-only) of any `viewKind`, custom by default, or a
   * "control" surface, which is always a custom layout. A custom view starts from
   * `layout`, or blank. With neither the screen shows nothing yet.
   *
   * `last` is a caller's own write that belongs to the same screen (a device to
   * bind to it), run as the final step. If it fails, everything before it is put
   * back by the same rollback, including a sidebar listing written on a view
   * that existed before: a caller undoing the parts it knows about after the
   * fact missed that one.
   */
  async createScreen(
    input: CreateScreenInput,
    last?: { label: string; run: (output: Output) => Promise<unknown> },
  ): Promise<CreateScreenResult> {
    // The whole sequence is one view write: a delete that reached the view between
    // the checks and the steps below answered 500, naming the step it broke.
    return this.viewWrites.enqueue(() => this.createScreenNow(input, last));
  }

  private async createScreenNow(
    input: CreateScreenInput,
    last?: { label: string; run: (output: Output) => Promise<unknown> },
  ): Promise<CreateScreenResult> {
    const { newView } = input;
    if (newView !== undefined && newView !== "wall" && newView !== "control") {
      throw new Error('outputs:add — newView must be "wall" or "control"');
    }
    if (typeof input.viewId === "string" && newView !== undefined) {
      throw new Error("outputs:add — viewId and newView are alternatives: name an existing view, or ask for a new one");
    }
    if (newView === undefined && (input.viewKind !== undefined || input.layout !== undefined)) {
      throw new Error("outputs:add — viewKind and layout describe a view being made, so they need newView");
    }
    // A control surface is made only as a custom layout, the kind with a layout to
    // put controls on. Refused rather than made a wall view: a caller asking for a
    // Mic Slots control surface would otherwise get a screen whose buttons do nothing.
    const viewKind: ViewKind = input.viewKind ?? "custom";
    if (newView === "control" && viewKind !== "custom") {
      throw new Error(`outputs:add — a control surface is made only as a custom layout, not "${viewKind}"`);
    }
    if (input.layout !== undefined && viewKind !== "custom") {
      throw new Error(`outputs:add — layout is the starting layout of a custom view, and this one is "${viewKind}"`);
    }
    const existing = typeof input.viewId === "string" ? this.requireViewToShow(input.viewId) : undefined;
    if (input.expectSurface !== undefined) {
      if (!existing) throw new Error("outputs:add — expectSurface is checked against viewId, which must name a view");
      this.assertViewIsExpectedKind(existing, input.expectSurface);
    }
    // The listing is written on a control surface's view. Anywhere else there is
    // nothing to write it on, and accepting it would be dropping it silently.
    const showsControlSurface = newView === "control" || viewIsConsole(existing);
    if (input.showInSidebar !== undefined && !showsControlSurface) {
      throw new Error(
        'outputs:add — showInSidebar is the listing of a control surface\'s view: send it with newView "control", or a viewId that names a control surface',
      );
    }
    const slug = (input.slug ?? "").trim().toLowerCase();
    if (slug !== "") {
      const verdict = validateSlug(slug, this.takenSlugs());
      if (!verdict.ok) throw new Error(verdict.reason);
    }
    const name = input.name?.trim() || undefined;

    let createdViewId: string | null = null;
    let output: Output | undefined;
    let viewId: string | null = typeof input.viewId === "string" ? input.viewId : null;
    let sidebarWas: boolean | undefined;
    await this.runScreenSteps("createScreen", [
      ...(newView
        ? [{
            label: "make the view",
            run: async () => {
              await this.createViewRecord(name, viewKind, newView === "control" ? "console" : "display", (view) => {
                createdViewId = view.id;
                viewId = view.id;
              });
            },
            // Nothing to undo when the view's own failed save already took it back out.
            undo: async () => {
              if (!createdViewId || !this.state.views.some((v) => v.id === createdViewId)) return false;
              await this.dropViewNow(createdViewId);
            },
          }]
        : []),
      // Its own step, after the view: the layout write also loads the raw slots of an
      // inline Mic Slots object. The view's undo above drops it whole, layout and all.
      ...(input.layout
        ? [{
            label: "lay out the view",
            run: async () => { await this.setViewLayoutNow(createdViewId!, input.layout!); },
          }]
        : []),
      {
        label: "add the screen",
        // `expectSurface` again, in addOutput's own turn: the check above costs
        // nothing when it fails, this one holds against a write that lands between.
        run: () => this.addOutput({ name, viewId, slug: slug || undefined, ...(existing ? { expectSurface: input.expectSurface } : {}) }, (made) => { output = made; }),
        undo: async () => (output ? this.dropOutput(output.id) : false),
      },
      // Decided here from the INPUT, not from `viewId`: that is still null while
      // this list is built, because a view made for the screen does not exist yet.
      // The listing was refused above unless it has a control surface's view.
      ...(input.showInSidebar !== undefined
        ? [{
            label: "set the sidebar listing",
            run: async () => {
              const view = this.state.views.find((v) => v.id === viewId);
              if (view && viewShownInSidebar(view) !== input.showInSidebar) {
                // A view made here is dropped whole on rollback, so only an
                // existing view's listing has anything to put back.
                if (!createdViewId) sidebarWas = viewShownInSidebar(view);
                await this.commitViewPatch(viewId!, { showInSidebar: input.showInSidebar! }, showInSidebarLine(viewId!, input.showInSidebar!));
              }
            },
            undo: async () => { if (sidebarWas === undefined || !viewId) return false; await this.commitViewPatch(viewId, { showInSidebar: sidebarWas }, showInSidebarLine(viewId, sidebarWas)); },
          }]
        : []),
      ...(last ? [{ label: last.label, run: () => last.run(output!) }] : []),
    ]);
    const made = createdViewId ? ` (made for it: kind=${viewKind})` : "";
    console.log(
      `[stage-controller] createScreen id=${scrub(output!.id)} name="${scrub(output!.name)}" ` +
        `view=${scrub(viewId ?? "(none)")}${scrub(made)}${scrub(slug ? ` slug="${slug}"` : "")}`,
    );
    return { state: this.state, output: output!, createdViewId };
  }

  /** Refuse, writing nothing, a view that is not the kind the caller expected. */
  private assertViewIsExpectedKind(view: View, expectSurface: ViewSurface | undefined): void {
    if (expectSurface !== undefined && viewSurface(view) !== expectSurface) {
      throw new ViewSurfaceChangedError(view.id, expectSurface, viewSurface(view));
    }
  }

  /** The view a screen is about to be pointed at: refused unless it exists and is
   *  not Home. Either kind will do. */
  private requireViewToShow(viewId: string): View {
    if (viewId === HOME_VIEW_ID) {
      throw new Error(`"Home" is the operator's front page, not a screen. Choose another view.`);
    }
    const view = this.requireView(viewId, "outputs:showView");
    this.assertViewNotBeingDeleted(viewId);
    return view;
  }

  /**
   * Why `setViewKind` and `setViewSurface`, applied in that body's order, would
   * refuse a PATCH carrying `kind` and/or `surface`, or null. For a route that
   * must refuse before it writes anything else in the body: the view is judged as
   * it will be once the whole body is applied (a console may take any kind in the
   * same body that makes it a wall view), so a refusal here is the only one the
   * two writes can raise, and neither runs when it is returned.
   */
  viewPatchRefusal(id: string, change: { kind?: ViewKind; surface?: ViewSurface }): string | null {
    const view = this.state.views.find((v) => v.id === id);
    if (!view || (change.kind === undefined && change.surface === undefined)) return null;
    const final: View = { ...view, kind: change.kind ?? view.kind };
    const surface = change.surface ?? viewSurface(view);
    try {
      if (surface === "console") this.assertCanBeControlSurface(final);
    } catch (err) {
      return errorMessage(err);
    }
    return change.surface === undefined ? null : this.surfaceChangeRefusal(view, change.surface);
  }

  /** Refuse, with the reason, a view whose kind has nothing to operate. */
  private assertCanBeControlSurface(view: View): void {
    if (viewCanBeControlSurface(view)) return;
    throw new Error(
      `"${view.name}" is a ${defaultViewName(view.kind)} view, which draws nothing a screen could operate, ` +
        `so it cannot be a control surface.`,
    );
  }

  /**
   * Change what a view is for, and with it the role of every screen showing it,
   * as one call.
   *
   * A screen's buttons work exactly when its view is a console, so there is one
   * write: the view's surface. This is the view card's deliberate "all of them"
   * path (setViewSurface alone refuses a view that screens are showing), and the
   * screens it changes are the ones showing the view.
   *
   * `screens` is the ids of the screens the operator was shown before agreeing
   * (`[]` when they were asked nothing). When it is not, as a set, the screens
   * showing the view now, nothing is written and ViewScreensChangedError carries
   * the list as it is: a screen pointed at the view, or away from it, while the
   * question was open is the one the question exists to protect. The check and
   * the write share a turn, so nothing can land between them. Absent, whatever
   * screens show the view are changed: the call a script makes.
   *
   * A view already as asked is not an error and writes nothing. Only a view whose
   * kind has something to operate may become a console.
   */
  async setViewRole(id: string, surface: ViewSurface, opts: { screens?: string[] } = {}): Promise<StageState> {
    return this.viewWrites.enqueue(() => this.setViewRoleNow(id, surface, opts));
  }

  private async setViewRoleNow(id: string, surface: ViewSurface, opts: { screens?: string[] }): Promise<StageState> {
    if (surface !== "display" && surface !== "console") throw new Error('views:setRole — surface must be "display" or "console"');
    const view = this.requireViewToShow(id);
    if (viewSurface(view) === surface) return this.state;
    if (surface === "console") this.assertCanBeControlSurface(view);

    const changing = screensShowing(id, this.state.outputs);
    if (opts.screens !== undefined) {
      const shown = new Set(opts.screens);
      if (shown.size !== changing.length || changing.some((o) => !shown.has(o.id))) {
        console.log(
          `[stage-controller] setViewRole view=${scrub(id)} → ${scrub(surface)} not made: the screens changed since the operator was asked ` +
            `(asked about: ${scrub([...shown].join(", ") || "none")}; now: ${scrub(changing.map((o) => o.id).join(", ") || "none")})`,
        );
        throw new ViewScreensChangedError(id, namedScreens(changing));
      }
    }

    const step = `make the view a ${surface === "console" ? "control surface" : "wall view"}`;
    try {
      await this.setViewSurfaceNow(id, surface, { screensConfirmed: true });
    } catch (err) {
      // Everything refusable was checked above, so what reaches here is the save
      // failing, and setViewSurfaceNow has put the view back by then.
      console.warn(
        `[stage-controller] setViewRole failed at "${scrub(step)}": ${scrubCause(errorMessage(err))}; rolled back: ${scrub(step)}`,
      );
      throw new ScreenWriteError("setViewRole", step, errorMessage(err), [step], []);
    }
    console.log(
      `[stage-controller] setViewRole view=${scrub(id)} → ${scrub(surface)}, screens: ` +
        `${scrub(changing.map((o) => `"${screenName(o)}"`).join(", ") || "(none)")}`,
    );
    for (const o of changing) this.logRoleFlip(screenName(o), surface === "console", view.name);
    return this.state;
  }

  /**
   * Save what an operator typed into a notes/checklist object.
   *
   * Awaited before broadcasting: "it looked saved until the next restart" is a
   * failure this repository has already had with a config write, and this is
   * somebody's pre-service checklist.
   */
  async setNotes(objectId: string, content: NotesContent): Promise<StageState> {
    await notesStore.set(objectId, content);
    this.state = { ...this.state, notesByObject: notesStore.all() };
    this.broadcast();
    return this.state;
  }

  /**
   * Set which context-bar items appear, and in what order. Global config.
   *
   * Two independent sets: the bar above a desktop page and the one a phone
   * shows. Each is optional and an omitted one is left alone — the bar editor
   * edits one at a time, so a save from a phone must not carry a stale copy of
   * the desktop order back over somebody else's edit.
   */
  async setBarItems(next: { items?: string[]; mobileItems?: string[] }): Promise<StageState> {
    const saved = await barConfigStore.set(next);
    // Counted where the state changes, after the write, so the answer and the
    // broadcast carry the number in the order the saves landed.
    const listRevisions = { ...this.state.listRevisions, bar: this.state.listRevisions.bar + 1 };
    this.state = { ...this.state, barItems: saved.items, barMobileItems: saved.mobileItems, listRevisions };
    console.log(
      `[stage-controller] setBarItems desktop=${scrub(saved.items.length)} mobile=${scrub(
        saved.mobileItems.length === 0 ? "(follows desktop)" : saved.mobileItems.length,
      )}`,
    );
    this.broadcast();
    return this.state;
  }

  /**
   * Save how the sidebar is arranged. Global config, like the bar. `next` has
   * already been through validateSidebarArrangement, in the route.
   */
  async setSidebar(next: SidebarArrangement): Promise<StageState> {
    // Console ids are taken on their prefix by validation, which a restore shares
    // and which cannot see the views; here they are held to the consoles that exist.
    const consoles = sidebarConsolesOf(this.state.views);
    const { arrangement, dropped } = keepKnownConsoles(next, consoles);
    const saved = await sidebarConfigStore.set(arrangement);
    // Counted where the state changes, as setBarItems does.
    const listRevisions = { ...this.state.listRevisions, sidebar: this.state.listRevisions.sidebar + 1 };
    this.state = { ...this.state, sidebar: saved, listRevisions };
    // A save is the moment a dropped id leaves the file, so the ids reported
    // before it are forgotten, which also keeps this set from growing for ever.
    this.sidebarDropsReported.clear();
    this.reportDroppedSidebarIds(saved, dropped);
    this.broadcast();
    return this.state;
  }

  /** Ids already reported as dropped, so a page removed by an update, or a
   *  console deleted, is said once rather than on every broadcast. Cleared on a
   *  save. */
  private readonly sidebarDropsReported = new Set<string>();

  /**
   * Say which ids a saved arrangement names that this server no longer has: a page
   * a release removed, or a console since deleted. They are left out of the
   * sidebar, and out of the file from the next save.
   */
  private reportDroppedSidebarIds(arrangement: SidebarArrangement, alsoDropped: readonly string[] = []): void {
    const { dropped } = resolveSidebar(arrangement, sidebarConsolesOf(this.state.views));
    const fresh = [...alsoDropped, ...dropped].filter((id) => !this.sidebarDropsReported.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) this.sidebarDropsReported.add(id);
    console.log(
      `[sidebar] left ${scrub(fresh.length)} id(s) out of the sidebar that this server no longer has: ${scrub(fresh.join(", "))}`,
    );
  }

  /** Keep a colour, or forget one. Global config, like the bar — see the store. */
  async setSavedColor(color: string, keep: boolean): Promise<StageState> {
    const colors = keep ? (await savedColorsStore.add(color)).colors : await savedColorsStore.remove(color);
    this.state = { ...this.state, savedColors: colors };
    this.broadcast();
    return this.state;
  }

  /** Toggle (or set) a full black blackout on an output, independent of its View. */
  async setOutputBlackout(id: string, blackout: boolean): Promise<StageState> {
    return this.patchOutput(id, { blackout });
  }


  /** Lock/unlock an output's kiosk chrome (hides the QR/settings + home logo links
   *  so a handed-out display link can't navigate away). */
  async setOutputLocked(id: string, locked: boolean): Promise<StageState> {
    return this.patchOutput(id, { locked });
  }


  /** Show or hide an output's kiosk top bar (brand, plan context and QR). Per
   *  display: a stage-facing wall wants the strip back, another screen wants the
   *  context. Independent of the lock, which keeps the bar and strips its links. */
  async setOutputHideTopBar(id: string, hideTopBar: boolean): Promise<StageState> {
    return this.patchOutput(id, { hideTopBar });
  }


  /** Allow or refuse HLS playback on this output's Video widgets. Off keeps a
   *  struggling Pi on WebRTC only, at the cost of any feed that needs HLS
   *  (B-frames) refusing to play here at all. */
  async setOutputAllowHls(id: string, allowHls: boolean): Promise<StageState> {
    return this.patchOutput(id, { allowHls });
  }


  /**
   * Put a screen in message groups. Every id must be a group that exists in the
   * messaging config; the answer is deduplicated and kept in that config's order,
   * so the stored list does not depend on the order a client happened to click.
   * The output is checked first, so an id naming no screen answers "not found"
   * whatever else is in the body.
   */
  async setOutputGroups(id: string, groups: unknown): Promise<StageState> {
    return this.patchOutput(id, { groups });
  }


  /**
   * How many screens hold each message group that is not in `known`. Read only:
   * what stripUnknownOutputGroups would take off, for a caller that has to decide
   * whether to run it and say so.
   */
  unknownOutputGroups(known: ReadonlySet<string>): Map<string, number> {
    const found = new Map<string, number>();
    for (const o of this.state.outputs) {
      for (const g of new Set(o.groups?.filter((x) => !known.has(x)))) found.set(g, (found.get(g) ?? 0) + 1);
    }
    return found;
  }

  /**
   * Take every message group that is not in `known` off every screen, in ONE
   * settings write. Returns, per group id taken off, how many screens it was
   * taken off; empty when nothing was dangling, and then nothing is written or
   * broadcast.
   *
   * Derived from the screens rather than told which groups were deleted, so it
   * can be run again after it failed (or at boot, over a settings file edited by
   * hand) and finish the job: a list of "the groups that just went" is empty on
   * the retry and would leave the ids on the screens for good.
   *
   * One write rather than one per group per screen: the outputs list is rewritten
   * whole each time (see outputWrites), so a loop of setOutputGroups calls would
   * be a write and a broadcast per screen. Counted inside the queue, against the
   * outputs the write is actually made from.
   *
   * A write that fails puts the in-memory outputs back, so the next call finds the
   * same ids still there and tries the write again; leaving them stripped in
   * memory would report the job done while the file still held them.
   */
  async stripUnknownOutputGroups(known: ReadonlySet<string>): Promise<Map<string, number>> {
    const stripped = new Map<string, number>();
    await this.outputWrites.enqueue(async () => {
      const outputs = this.state.outputs.map((o) => {
        const dangling = new Set(o.groups?.filter((g) => !known.has(g)));
        if (dangling.size === 0) return o;
        for (const g of dangling) stripped.set(g, (stripped.get(g) ?? 0) + 1);
        return { ...o, groups: o.groups?.filter((g) => known.has(g)) };
      });
      if (stripped.size === 0) return;
      try {
        await this.commitOutputs(outputs);
      } catch (err) {
        stripped.clear();
        throw err;
      }
    });
    if (stripped.size > 0) {
      this.recomputeResolved();
      this.broadcast();
    }
    return stripped;
  }

  /** Keep the ServiceCue text size this output's display shows. Refuses anything
   *  that is not a number from MIN_TEXT_SIZE to MAX_TEXT_SIZE (the caller turns
   *  that into a 400), and writes nothing when the size is already the one kept —
   *  a display opened with `?text=` on every boot would otherwise rewrite the
   *  settings file and log a line each time. */
  async setOutputTextSize(id: string, textSize: unknown): Promise<StageState> {
    return this.patchOutput(id, { textSize });
  }


  /**
   * Set how far the Mac output helper turns this screen's picture. Refuses
   * anything but 0, 90, 180 or 270 (the caller turns that into a 400), and
   * writes nothing when the screen is already turned that far, 0 counting for
   * absent.
   */
  async setOutputRotation(id: string, rotation: unknown): Promise<StageState> {
    return this.patchOutput(id, { rotation });
  }


  /**
   * Set the video mode a DeckLink port sends this screen in. Refuses a name that
   * is not in VIDEO_MODES (the caller turns that into a 400), and writes nothing
   * when the screen already has that mode, the default counting for absent.
   */
  async setOutputVideoMode(id: string, videoMode: unknown): Promise<StageState> {
    return this.patchOutput(id, { videoMode });
  }


  /** Reorder outputs to match the given id order (drag-and-drop). */
  async reorderOutputs(orderedIds: string[]): Promise<StageState> {
    await this.outputWrites.enqueue(async () => {
      const byId = new Map(this.state.outputs.map((o) => [o.id, o]));
      const reordered: Output[] = [];
      for (const id of orderedIds) {
        const o = byId.get(id);
        if (o) {
          reordered.push(o);
          byId.delete(id);
        }
      }
      for (const o of byId.values()) reordered.push(o);
      console.log(`[stage-controller] reorderOutputs → ${scrub(reordered.map((o) => o.id).join(", "))}`);
      await this.commitOutputs(reordered);
    });
    this.recomputeResolved();
    this.broadcast();
    return this.state;
  }

  async removeOutput(id: string): Promise<StageState> {
    if (!(await this.dropOutput(id))) throw new Error(`outputs:remove — output ${id} not found`);
    return this.state;
  }

  /**
   * Remove a screen, judged in its outputs turn: two removes on a two-screen
   * install both passed a check made before the queue, and left none. False, and
   * nothing written, when the screen is already gone, which is createScreen's
   * undo finding nothing to put back.
   */
  private async dropOutput(id: string): Promise<boolean> {
    const dropped = await this.outputWrites.enqueue(async () => {
      if (!this.state.outputs.some((o) => o.id === id)) return false;
      if (this.state.outputs.length <= 1) throw new Error("outputs:remove — cannot remove the last output");
      console.log(`[stage-controller] removeOutput id=${scrub(id)}`);
      await this.commitOutputs(this.state.outputs.filter((o) => o.id !== id));
      return true;
    });
    if (dropped) {
      this.recomputeResolved();
      this.broadcast();
    }
    return dropped;
  }

  // ── Legacy display aliases (back-compat for /api/displays + Apple app) ──
  // The old model conflated a screen and its content. Each alias maps onto the
  // new View/Output verbs so older clients keep working unchanged.






  // ── Refresh ───────────────────────────────────────────────────────────

  /**
   * Add views an importer built to the stored list. The list is read here, in a view-writes
   * turn, and not by the importer before its own awaits: a rename or a delete that landed
   * in between would be written back over.
   */
  async addViews(added: View[]): Promise<void> {
    return this.viewWrites.enqueue(() => this.commitViews([...this.state.views, ...added]));
  }

  /**
   * Re-read views from disk into the in-memory state, and broadcast.
   *
   * For a writer that legitimately bypasses this controller — the view importer
   * merges a bundle into several stores at once, which is not a shape any
   * controller method has. The importer's views go through addViews; what it
   * writes straight to disk (slot boards, notes) reaches memory here. Without
   * this every open page still shows the old list, because `broadcast()` sends
   * `this.state`.
   *
   * In a viewWrites turn: every views write holds one from its read of the list
   * to its save landing, so the file read here is the list in memory.
   */
  async reloadViews(): Promise<StageState> {
    return this.viewWrites.enqueue(async () => {
      // The notes too: an import writes an imported view's notes and
      // checklists through notesStore, and a console shows what this state
      // holds, so without them the imported objects read empty until the next
      // edit, and typing into one replaced what the file carried.
      this.state = { ...this.state, views: await viewsStore.load(), notesByObject: notesStore.all() };
      // An import adds boards as well as views, and the rows of every board an
      // imported screen or widget shows are on disk but not yet in memory.
      // recomputeResolved reads rawSlotsByBoard, so without this an imported
      // screen resolves to nothing.
      this.boards = await slotsStore.listBoards();
      await this.loadShownBoards();
      this.recomputeResolved();
      this.broadcast();
      return this.state;
    });
  }

  async refresh(full = true): Promise<StageState> {
    const { failed } = await this.counted(() => this.pullPlan(full));
    if (failed) throw failed.err;
    return this.state;
  }

  private async counted<T>(refresh: () => Promise<T>): Promise<T> {
    this.refreshesRunning++;
    try {
      return await refresh();
    } finally {
      this.refreshesRunning--;
    }
  }

  private async pullPlan(full: boolean, keepSince?: number): Promise<ScanEnd> {
    if (this.firstRefreshFailedAt === null) console.log(`[stage-controller] refresh (${scrub(full ? "full" : "targeted")})`);
    // Manual "Refresh now" (full) drops the whole cache for a clean re-pull. The
    // unattended periodic tick only invalidates the active plan, so static
    // metadata (service types, note categories, team positions, other plans'
    // service times) stays cached instead of being re-fetched every interval.
    if (full) {
      pcoServicesApi.clearCache();
      // The Calendar client keeps its own cache (calendar and tag names, events)
      // and nothing else clears it, so a rename would otherwise show for 15 min.
      pcoCalendarService.clearCache();
      // Cleared first: the walls' read below must not see the stale entries.
      // Refresh now is a clean re-pull: the walls take it too.
      this.calendarInputsChanged("refresh now");
    } else if (this.state.planId) pcoServicesApi.clearPlanCache(this.state.planId);

    void this.refreshServiceWindows(); // keep reconnect windows current with PCO

    if (this.state.planMode === "auto") {
      // An operator's Refresh now is told about a hold; the unattended tick is not,
      // or it would log the hold on every interval.
      return this.scan({ surfaceHold: full, keepSince });
    }

    if (this.state.serviceTypeId && this.state.planId) {
      await this.fetchTeamMembers(this.state.serviceTypeId, this.state.planId);
    }

    await this.reResolveAll();
    this.state = { ...this.state, lastRefreshedAt: new Date().toISOString() };
    this.broadcast();
    return { end: "chosen" };
  }

  /**
   * The refresh a start makes. Until one succeeds the slots have the names saved
   * before the restart (restoreRoster) or none, and the next refresh may be a day
   * away: a failure is retried every minute (retryFirstRefresh).
   */
  async firstRefresh(): Promise<void> {
    this.firstRefreshRunning = true;
    this.retryChoice = this.applied.choice;
    const failed = await this.counted(() => this.refreshFailure(true)).finally(() => (this.firstRefreshRunning = false));
    if (!failed) return;
    this.firstRefreshFailedAt = Date.now();
    console.warn("[stage-controller] the first Planning Center refresh failed; trying again every minute until one succeeds:", scrubError(failed.err));
  }

  /**
   * Refresh, and hand back what Planning Center did not answer, if anything: the
   * scan that chooses the plan, or the followed plan's roster. A failed roster read
   * does not throw, so the roster is asked for by its key. What failed here (a save,
   * a board) is said, and is no reason to ask Planning Center again.
   */
  private async refreshFailure(full: boolean): Promise<{ err: unknown } | null> {
    // Only Manual throws here, having read: its plan is the operator's.
    const scan = await this.pullPlan(full, this.retryChoice).catch((err: unknown): ScanEnd => ({ end: "chosen", failed: { err } }));
    const read = scan.end === "chosen" || scan.end === "empty";
    if (read && scan.failed) console.error("[stage-controller] Planning Center was read, but the refresh did not finish:", scrubError(scan.failed.err));
    const failed = read ? null : (scan.failed ?? (this.planOwed(scan) ? { err: "no plan was chosen" } : null));
    const { serviceTypeId, planId } = this.state;
    if (!serviceTypeId || !planId) return failed;
    const key = `${serviceTypeId}:${planId}`;
    if (!read) {
      // The followed plan stays, held or because the scan failed, and nothing read its
      // roster. Every time, not once: the roster's own minute is this retry's meanwhile.
      await this.fetchTeamMembers(serviceTypeId, planId);
      this.recomputeResolved();
      this.broadcast();
    }
    return failed ?? (this.teamMembersKey === key && !this.rosterIsSaved ? null : { err: "the plan's team could not be read" });
  }

  /** One retry, from the roster timer's minute. Its failures are not said again: that
   *  the retrying began was, and the reads say what they could not read. */
  private async retryFirstRefresh(failedAt: number): Promise<void> {
    if (this.refreshesRunning > 0 || !this.state.pcoConfigured) return;
    // With Auto off and no plan there is nothing to read until one is picked.
    const idle = (): boolean => this.state.planMode === "manual" && !this.state.planId;
    if (!idle() && (await this.counted(() => this.refreshFailure(false)))) return;
    this.firstRefreshFailedAt = null;
    if (!idle()) console.log(`[stage-controller] Planning Center refreshed, ${scrub(Math.round((Date.now() - failedAt) / 60_000))} min after the retries began`);
  }

  /**
   * Show the names saved before the restart until Planning Center answers, if they are
   * the followed plan's, read with this account, and its day is not over. Whether they
   * are shown: without them a start reads Planning Center before it serves a screen.
   */
  async restoreRoster(): Promise<boolean> {
    const saved = await lastRoster.load();
    if (!saved) return false;
    if (!pcoHttp.configured || saved.appId !== pcoHttp.account().appId) {
      this.savingRoster(lastRoster.forget());
      return false;
    }
    if (!isReadFor(saved, this.state) || zonedDateKey(Date.parse(saved.sortDate)) < zonedDateKey(Date.now())) return false;
    this.teamMembers = saved.members;
    this.teamMembersKey = `${saved.serviceTypeId}:${saved.planId}`;
    this.rosterIsSaved = true;
    this.prepTags.restore(new Map(saved.prep.map(({ personId, capsule, ownIems }) => [personId, { capsule, ownIems }])));
    this.personDirectory.restore(new Map(saved.people.map(({ personId, name, photoUrl }) => [personId, { name, photoUrl }])));
    this.recomputeResolved();
    console.log(`[last-roster] the slots show the ${scrub(saved.members.length + saved.people.length)} names saved at ${scrub(saved.readAt)} until Planning Center answers`);
    return true;
  }

  /** Save the roster the slots show, once Planning Center has answered for the plan followed. */
  private keepRoster(): void {
    const { serviceTypeId, planId } = this.state;
    const [sortDate, acct] = [this.currentPlanSortDate, this.rosterReadWith];
    if (!serviceTypeId || !planId || !sortDate || !acct || !pcoHttp.inUse(acct)) return;
    if (this.rosterIsSaved || this.teamMembersKey !== `${serviceTypeId}:${planId}`) return;
    const slots = [...this.rawSlotsByBoard.values()].flat();
    const others = unrosteredPersonIds(slots, this.teamMembers);
    const shown = new Set([...this.teamMembers.flatMap((m) => m.personId ?? []), ...others]);
    const having = <T extends object>(ids: Iterable<string>, by: ReadonlyMap<string, T>) =>
      [...ids].flatMap((personId) => (by.has(personId) ? [{ personId, ...by.get(personId)! }] : []));
    this.savingRoster(
      lastRoster.keep({
        serviceTypeId,
        planId,
        sortDate,
        appId: acct.appId,
        readAt: new Date().toISOString(),
        members: notesForPins(this.teamMembers, slots),
        prep: having(shown, this.prepTags.map),
        people: having(others, this.personDirectory.people),
      }),
    );
  }

  /** Nobody waits on these saves, so a failure is said here: once while it lasts. */
  private savingRoster(save: Promise<void>): void {
    save.then(
      () => {
        const { line } = this.rosterSaveErrors.ok(Date.now());
        if (line) console.log(scrub(line));
      },
      (err: unknown) => {
        const { line } = this.rosterSaveErrors.fail(scrubCause(errorMessage(err)), Date.now());
        if (line) console.error(scrub(line));
      },
    );
  }

  // ── Auto-refresh ───────────────────────────────────────────────────────

  startAutoRefresh(intervalMs = 60 * 60 * 1000): void {
    this.stopAutoRefresh();
    console.log(`[stage-controller] auto-refresh every ${scrub(Math.round(intervalMs / 60000))} min`);
    this.autoRefreshIntervalMs = intervalMs;
    this.autoRefreshTimer = armInterval(
      () => void this.autoRefreshTick(),
      intervalMs,
      // A value saved before the route held it to a range runs at the nearer end.
      { min: PCO_REFRESH_MIN.min * 60_000, max: PCO_REFRESH_MIN.max * 60_000, what: "[stage-controller] auto-refresh" },
    );
    // A background poll is never what keeps the process alive, as the prune and update-check timers.
    this.autoRefreshTimer.unref();
    // The roster timer ticks at a fixed cadence but only does work inside a
    // service window, so it costs nothing the rest of the week (see
    // rosterRefreshTick), or while the start's refresh is still owed.
    this.rosterRefreshTimer = setInterval(() => {
      // The process boundary, where autoRefreshTick and updateCheckTick also
      // report and continue. There is no caller to hand a failure back to, and an
      // unhandled rejection out of a timer would take the server down mid-service.
      // The roster read itself already reports its own failure and keeps the
      // last-known names on screen rather than blanking them.
      const owedSince = this.firstRefreshFailedAt;
      void (owedSince === null ? this.rosterRefreshTick() : this.retryFirstRefresh(owedSince)).catch((err) => {
        console.error("[stage-controller] roster refresh failed:", scrubError(err));
      });
    }, ROSTER_WINDOW_INTERVAL_MS);
    this.rosterRefreshTimer.unref();
  }

  /**
   * Quiet this controller's periodic writers, and hand back the undo.
   *
   * A config restore has to stop everything that writes config before it lays
   * the snapshot down, or the live poller's next tick reads a still-warm cache
   * and writes it back over the file just restored. Stopping was the easy half;
   * a restore that then FAILED left the box serving with nothing polling PCO —
   * displays frozen, recorders never ticking again, and no way back but a
   * restart. On success nothing calls the undo, because the process exits.
   *
   * A scan already reading Planning Center is not waited for, as a read can hang:
   * it applies nothing while paused.
   *
   * Restores exactly what was running: the interval is whatever
   * integration-manager last chose, not the default, and neither timer is
   * started if it was not going in the first place.
   */
  pauseBackgroundWork(): () => void {
    const refreshMs = this.autoRefreshTimer ? this.autoRefreshIntervalMs : null;
    const hadUpdateChecks = this.updateCheckTimer !== null;
    const hadSlotsPruning = this.slotsPruneTimer !== null;
    this.backgroundPaused = true;
    this.stopAutoRefresh();
    this.stopUpdateChecks();
    // A prune mid-restore would delete overrides out of the very file being
    // restored, and it fires on a timer nobody is watching.
    this.stopSlotsPruning();
    return () => {
      this.backgroundPaused = false;
      if (refreshMs != null) this.startAutoRefresh(refreshMs);
      if (hadUpdateChecks) this.startUpdateChecks();
      if (hadSlotsPruning) this.startSlotsPruning();
    };
  }

  stopAutoRefresh(): void {
    this.autoRefreshTimer = cleared(this.autoRefreshTimer);
    this.rosterRefreshTimer = cleared(this.rosterRefreshTimer);
  }

  private async autoRefreshTick(): Promise<void> {
    if (this.refreshesRunning > 0) return;
    if (!this.state.pcoConfigured || !this.state.serviceTypeId) return;
    try {
      console.log("[stage-controller] auto-refresh tick");
      await this.refresh(false);
    } catch (err) {
      console.error("[stage-controller] auto-refresh failed:", scrubError(err));
    }
  }

  /**
   * Re-pull JUST the roster, and only while a service window is open.
   *
   * The roster was the stalest thing the app showed. It moved only on the plan
   * refresh, which an operator may have set to two hours — so a last-minute
   * substitution could take two hours to reach a stage display, and the display is
   * the whole reason the name is there. Everything else the app reads from PCO is
   * either cached in minutes or, for the live timer, not cached at all.
   *
   * Gated on `serviceWindow`, the app's ONE definition of "near a service": PCO
   * plan times widened by the operator's configured lead and tail. Deliberately
   * not a second definition. It compares instants against plan times, so there is
   * no calendar-date or hour-of-day question and no host-vs-app-time-zone trap.
   *
   * It ignores `reconnectSchedule.enabled`, which governs integration reconnect
   * back-off rather than how fresh PCO data is. Turning that switch off does not
   * stale the roster back out; the lead and tail under it still shape the window.
   *
   * Outside a window this returns having made no request, so the cost away from a
   * service is one no-op timer callback a minute and zero PCO traffic. That also
   * means it fails CLOSED where the window set is unknown (no credentials, or a
   * failed schedule fetch): the roster then moves on the operator's configured
   * interval, exactly as it did before this existed.
   */
  private async rosterRefreshTick(): Promise<void> {
    if (!serviceWindow.isActive()) return;
    // A full refresh is already re-pulling the roster, and a previous tick may
    // still be in flight — listTeamMembers paginates and backs off on a 429, so a
    // slow window can outlast the 60s cadence. Either way, two writers racing over
    // this.teamMembers is what we are avoiding.
    if (this.refreshesRunning > 0 || this.rosterRefreshing) return;
    if (!this.state.pcoConfigured || !pcoHttp.configured) return;
    const { serviceTypeId, planId } = this.state;
    if (!serviceTypeId || !planId) return;

    this.rosterRefreshing = true;
    try {
      const before = JSON.stringify(this.teamMembers);
      const prepBefore = this.prepTags.map;
      await this.fetchTeamMembers(serviceTypeId, planId, { fresh: true });
      // The plan moved while this read was out, and the roster read was dropped:
      // the roster held now is the new plan's, applied and re-resolved by its
      // own switch, not a change this tick found. The prep tags are nobody's
      // plan: a change this tick's read brought is the followed plan's too, and
      // the next tick compares against the map it left, so it is shown here.
      const followed = isReadFor({ serviceTypeId, planId }, this.state);
      const rosterChanged = followed && JSON.stringify(this.teamMembers) !== before;
      const prepChanged = this.prepTags.map !== prepBefore;
      if (!rosterChanged && !prepChanged) return;
      // broadcast() already drops an identical state, so the saving here is
      // recomputeResolved(), which re-resolves every view, every inline slots grid
      // and every view-sourced grid. That runs every minute for hours inside a
      // window, and almost every one of those minutes the roster has not changed.
      const what = rosterChanged && prepChanged ? "roster and prep tags" : rosterChanged ? "roster" : "prep tags";
      console.log(`[stage-controller] ${scrub(what)} changed mid-window — re-resolving`);
      this.recomputeResolved();
      this.broadcast();
    } finally {
      this.rosterRefreshing = false;
    }
  }

  // ── Device status ──────────────────────────────────────────────────────

  /** Update the connectionId→name map (called when connections change), so
   *  charger bays can be labeled by the user's connection name. Recomputes so
   *  the new labels surface immediately. */
  setConnectionNames(names: Map<string, string>): void {
    this.connectionNames = names;
    this.recomputeResolved();
    this.broadcast();
    this.broadcastChargerBays();
  }

  applyDeviceStatus(channelId: string, status: DeviceStatus): void {
    // Store immediately so any later read sees the freshest value...
    this.deviceStatuses.set(channelId, status);
    // ...but coalesce the expensive re-resolve + full-state broadcast. Wireless
    // providers emit metering ~1/sec PER channel; doing a full recomputeResolved()
    // + broadcast() on every sample re-resolves all views and re-serialises the
    // entire state several times a second, starving the event loop (this also
    // stalled unrelated requests like switching a display's View). Debouncing onto
    // a short trailing timer keeps the RF bars visually live (sub-200ms) while
    // collapsing N-per-second-per-channel into a handful of cycles per second.
    if (this.deviceStatusFlushTimer !== null) return;
    this.deviceStatusFlushTimer = setTimeout(() => {
      this.deviceStatusFlushTimer = null;
      // Skip the expensive re-resolve + full-state broadcast when nothing is
      // consuming it (idle). Mark dirty so the next connecting client gets fresh
      // state via ensureResolvedFresh() before hydration.
      //
      // channelInDemand, not channelHasSubscribers: "slots:devices" is the channel
      // the wireless.battery-below and wireless.rf-below triggers read, and the
      // automation engine reads it in-process where no SSE check can see it. Asking
      // only about browsers meant those two rules could never fire on an unattended
      // box — the state an appliance is in for most of the week.
      if (
        channelInDemand("stage:state-changed") ||
        channelInDemand("slots:devices") ||
        channelInDemand(WIRELESS_STATUS_CHANNEL) ||
        channelInDemand(CHARGER_BAYS_CHANNEL)
      ) {
        this.recomputeResolved();
        this.broadcastDevices();
        this.broadcastWirelessChannels();
        this.broadcastChargerBays();
      } else {
        this.deviceStatusDirty = true;
      }
    }, DEVICE_STATUS_FLUSH_MS);
  }

  /** Re-resolve views if device statuses changed while no client was connected, so a
   *  freshly-connecting display hydrates with current RF/battery state. Called by the
   *  SSE connect handler before sending the stage:state-changed snapshot. */
  ensureResolvedFresh(): void {
    if (!this.deviceStatusDirty) return;
    this.deviceStatusDirty = false;
    this.recomputeResolved();
  }

  /**
   * Every wireless RF channel's live telemetry, for the wireless widgets.
   *
   * They used to read `/api/integrations/wireless/channels`, which returns
   * `{id, label}` for a picker — no battery, no RF, no `channelId`. The hook
   * declared the result as `DeviceStatus[]` and nothing complained, so
   * `d.online` was undefined on every row: the summary counted zero of N online
   * for good, and a channel tile that had been given a channel found no match
   * and drew a dash. Both widgets shipped reading fields the endpoint has never
   * sent.
   *
   * Chargers are excluded. A bay is not a mic: an empty one would drag "lowest
   * battery" to zero and cry wolf, and a shelf of docked spares would pad the
   * online count. `charger-battery` is the widget for those.
   */
  wirelessChannelStatuses(): DeviceStatus[] {
    return [...this.deviceStatuses.values()]
      .filter((d) => d.deviceType !== "charger")
      .sort((a, b) => a.channelId.localeCompare(b.channelId));
  }

  /**
   * Push wireless telemetry, on change and only while a browser is watching.
   *
   * Deliberately `channelHasSubscribers` and not `channelInDemand`, unlike the
   * gate in applyDeviceStatus that reaches this: nothing in-process reads
   * "wireless:channels". Automation's wireless triggers read "slots:devices", so
   * a rule keeps THAT flowing without also paying for a channel only the wireless
   * widgets render.
   */
  private broadcastWirelessChannels(): void {
    if (!channelHasSubscribers(WIRELESS_STATUS_CHANNEL)) return;
    const channels = this.wirelessChannelStatuses();
    // `updatedAt` moves on every sample even when nothing an operator can see
    // did, so it is excluded from the comparison — otherwise "broadcast on
    // change" would broadcast several times a second, for ever.
    const sig = JSON.stringify(channels.map(({ updatedAt: _updatedAt, ...rest }) => rest));
    if (sig === this.lastWirelessSig) return;
    this.lastWirelessSig = sig;
    broadcast(WIRELESS_STATUS_CHANNEL, channels);
  }

  private lastWirelessSig: string | null = null;

  /** Every charger bay, as the charger widget and the Mic slots previews draw them. */
  chargerBayStatuses(): ChargerBayDTO[] {
    return this.computeChargerBays();
  }

  /**
   * Push the charger bays, on change and only while a browser is watching.
   *
   * Bays are in stage state too, but the device-status path above re-resolves
   * without re-sending that state, so a bay's level changing used to reach no
   * screen until something structural did. The channel is the bays alone: a
   * charge creeping up does not re-send the whole state.
   */
  private broadcastChargerBays(): void {
    if (!channelHasSubscribers(CHARGER_BAYS_CHANNEL)) return;
    const bays = this.computeChargerBays();
    const sig = JSON.stringify(bays);
    if (sig === this.lastChargerSig) return;
    this.lastChargerSig = sig;
    broadcast(CHARGER_BAYS_CHANNEL, bays, sig);
  }

  private lastChargerSig: string | null = null;

  /** Cancel any pending coalesced device-status broadcast (used on shutdown). */
  stopDeviceStatusUpdates(): void {
    this.deviceStatusFlushTimer = cleared(this.deviceStatusFlushTimer);
  }

  // ── Committing a change ───────────────────────────────────────────────

  /**
   * Assign `next` into the state, then run the write that persists it. When the
   * write fails, each field it set goes back to what last landed on disk, every
   * page is sent the state again, and the failure is rethrown to the caller.
   *
   * Memory follows the disk. The store drops its own cache when a write fails
   * (data-store.ts); a state left holding the new value would publish it on the
   * next broadcast and serve it to every hydrate, as saved, until a restart
   * reverted it.
   *
   * A field goes back only while this write is the latest one on it (see
   * fieldWrites) and still holds what it set. Saves of one field overlap on a
   * double click, and on a full disk all of them fail: each restoring what it
   * found put the first value back, which the disk never had, and with one value
   * written twice the first failure undid the second, which landed.
   *
   * State first, then the write, on purpose: a read in the same turn (another
   * setter, a check inside the output queue) sees the change, as addOutput's
   * comment explains. `write` is called in that same turn.
   *
   * @param opts.resolve re-resolve the screens on a rollback, for views and outputs.
   */
  private async commitState(
    next: Partial<StageState>,
    write: () => Promise<unknown>,
    opts: { resolve?: boolean } = {},
  ): Promise<void> {
    const token = this.claimFields(next);
    this.state = { ...this.state, ...next };
    try {
      await write();
    } catch (err) {
      this.rollBack(token, next, err, opts);
      throw err;
    }
    this.landFields(next);
  }

  /**
   * Per field with a write in flight: the latest write's token, what last landed
   * on disk, and how many writes are still out. Dropped when none is.
   *
   * Assumes writes to one field finish in the order they were issued: each
   * store's queue runs its writes in order (write-queue.ts), and every outputs
   * write also goes through outputWrites. A later write failing before an
   * earlier one landed would put the field back past the earlier one.
   */
  private readonly fieldWrites = new Map<keyof StageState, { owner: symbol; landed: unknown; out: number }>();

  /** Make a new write the latest on each of its fields, remembering what the
   *  disk holds for any field nothing was writing yet. */
  private claimFields(next: Partial<StageState>): symbol {
    const token = Symbol("write");
    for (const key of Object.keys(next) as (keyof StageState)[]) {
      const entry = this.fieldWrites.get(key);
      if (entry) {
        entry.owner = token;
        entry.out++;
      } else {
        this.fieldWrites.set(key, { owner: token, landed: this.state[key], out: 1 });
      }
    }
    return token;
  }

  /** A write landed: what it set is what the disk holds now. */
  private landFields(wrote: Partial<StageState>): void {
    for (const key of Object.keys(wrote) as (keyof StageState)[]) {
      const entry = this.fieldWrites.get(key);
      if (!entry) continue;
      entry.landed = wrote[key];
      if (--entry.out === 0) this.fieldWrites.delete(key);
    }
  }

  /** commitState's undo: each field this write is still the latest on goes back
   *  to what last landed, unless something outside commitState changed it since. */
  private rollBack(
    token: symbol,
    wrote: Partial<StageState>,
    err: unknown,
    opts: { resolve?: boolean } = {},
  ): void {
    const restore: Partial<Record<keyof StageState, unknown>> = {};
    const back: (keyof StageState)[] = [];
    for (const key of Object.keys(wrote) as (keyof StageState)[]) {
      const entry = this.fieldWrites.get(key);
      if (!entry) continue;
      if (entry.owner === token && this.state[key] === wrote[key]) {
        restore[key] = entry.landed;
        back.push(key);
      }
      if (--entry.out === 0) this.fieldWrites.delete(key);
    }
    if (back.length === 0) return;
    this.state = { ...this.state, ...(restore as Partial<StageState>) };
    console.warn(`[stage-controller] a save failed, so ${scrub(back.join(", "))} went back to what is saved: ${scrubCause(errorMessage(err))}`);
    if (opts.resolve) this.recomputeResolved();
    // Sent even when it matches the last broadcast, which broadcast() would skip:
    // a page that loaded while the save was in flight was served the new value
    // in its snapshot, and only a frame takes it back. Once per failed save.
    this.lastBroadcastSig = null;
    this.broadcast();
  }

  /** A setting named the same in the state and in settings.json, committed. */
  private commitSetting<K extends keyof StageState & keyof SettingsData>(
    patch: Pick<StageState, K> & Pick<SettingsData, K>,
  ): Promise<void> {
    return this.commitState(patch, () => settingsStore.patch(patch));
  }

  /** The views list, committed to views.json. */
  private commitViews(views: View[]): Promise<void> {
    return this.commitState({ views }, () => viewsStore.save(views), { resolve: true });
  }

  /** The outputs list, committed to settings.json. Only inside outputWrites (see patchOutput). */
  private commitOutputs(outputs: Output[]): Promise<void> {
    return this.commitState({ outputs }, () => settingsStore.patch({ outputs }), { resolve: true });
  }

  // ── Internals ─────────────────────────────────────────────────────────

  /** The View id routed to the primary output, falling back to the first slots
   *  View (or the primary id) so legacy slot writes always land somewhere. */
  private primaryViewId(): string {
    const primary = this.state.outputs[0];
    if (primary?.viewId) return primary.viewId;
    const firstSlots = this.state.views.find((v) => v.kind === "slots");
    return firstSlots?.id ?? PRIMARY_DISPLAY_ID;
  }

  /** Resolve a legacy target (output id, empty for primary, or a raw view id)
   *  to a View id for slot writes. */
  /**
   * Resolve a caller's target to a view id.
   *
   * VIEWS WIN. Output ids and view ids live in one namespace and can collide —
   * an install with an output `display-2` routed to view `view-2`, plus a view
   * also called `display-2`, is not hypothetical: it is what shipped. Resolving
   * outputs first meant the Views page asking for view `display-2` silently got
   * `view-2`, so recalling an arrangement wrote nine slots into a different view
   * and reported success. Nineteen times, in one log.
   *
   * Every modern caller passes a view id. Output resolution stays for the legacy
   * output-shaped callers, but only when nothing owns that id as a view.
   */
  private viewIdForTarget(target: string): string {
    if (!target) return this.primaryViewId();
    const view = this.state.views.find((v) => v.id === target);
    const output = this.state.outputs.find((o) => o.id === target);
    if (view) {
      // Ambiguity is never silent: it is exactly the condition that hid this bug.
      if (output && output.viewId && output.viewId !== target) {
        console.warn(
          `[stage-controller] target "${scrub(target)}" names both a view and an output ` +
            `routed to "${scrub(output.viewId)}" — using the VIEW. Pass viewId to be explicit.`,
        );
      }
      return view.id;
    }
    if (output) return output.viewId ?? this.primaryViewId();
    return target; // already a view id, or an id we do not know
  }

  /**
   * Allocate a view id, recording the floor BEFORE the view exists.
   *
   * The floor lives in settings.json and views live in views.json, so there is
   * no save here to fold it into — it is its own write, and an AWAITED one. A
   * fire-and-forget floor that never reached disk would hand the same id out
   * again after a restart, which is the whole bug this exists to stop.
   *
   * Written first on purpose: if the floor write fails, nothing is created; if
   * the view save afterwards fails, the only cost is a number nobody used. Ids
   * are permanent, not contiguous.
   */
  private allocateViewId(existing: readonly View[] = this.state.views): Promise<string> {
    return settingsStore.allocateIds("view", (next) => next(existing.map((v) => v.id)));
  }

  /** The service type and plan the screens follow, as one pair. */
  private followed(): FollowedPair {
    return { serviceTypeId: this.state.serviceTypeId, planId: this.state.planId };
  }

  /**
   * THE write of what the screens follow, after boot: the service type and the
   * plan (or no plan) together, in one assignment, synchronously. Every change of
   * either goes through here (applyFollowed): a pick, Next plan, a service type
   * picked by hand, every auto-mode scan and the rollover. A caller does not
   * await between its last turn check and this call, so nothing can land in
   * between; whatever lands after it finds a whole pair to supersede.
   *
   * What hangs off the pair goes with it: the live reading of a plan left and
   * the plan's date at once; a new service type, or no plan, also empties the
   * roster, and a new type every shown board, until their own reads land, so a
   * broadcast in between never shows another type's names or rows. A new plan
   * of the same type keeps the roster and rows it had until its own land.
   */
  private follow(type: { id: string; name: string } | null, plan: PlanDTO | null): FollowedPair {
    const typeChanged = (type?.id ?? null) !== this.state.serviceTypeId;
    this.state = {
      ...this.state,
      serviceTypeId: type?.id ?? null,
      serviceTypeName: type?.name ?? null,
      ...(plan ? { planId: plan.id, planTitle: plan.title, planSeriesTitle: plan.seriesTitle, planDates: plan.dates } : NO_PLAN),
    };
    this.dropLiveOfLeftPlan();
    // Recorded so an override saved for this plan carries the plan's date, which
    // is the only thing pruning can judge a stale override by without asking PCO.
    this.currentPlanSortDate = plan?.sortDate ?? null;
    if (typeChanged || !plan) this.teamMembers = [];
    if (typeChanged) {
      this.rawSlotsByBoard = new Map([...this.shownBoardIds()].map((id) => [id, []]));
      this.recomputeResolved();
    }
    return this.followed();
  }

  /**
   * THE save of what the screens follow: the pair just written by follow, type
   * and plan always together, called straight after it (the settings queue
   * keeps call order, so a newer pair's save always lands after an older one's).
   * A save that fails is said and handed back, not thrown here: the caller still
   * loads, re-resolves and broadcasts what memory follows, so the displays and
   * memory never disagree, then throws it, so the caller (and the operator,
   * through the route) hears it failed. A restart follows what settings.json
   * holds (docs/ops/reliability.md).
   */
  private async saveFollowed(what: string): Promise<unknown> {
    const s = this.state;
    try {
      await settingsStore.patch({
        serviceTypeId: s.serviceTypeId,
        serviceTypeName: s.serviceTypeName,
        planId: s.planId,
        planTitle: s.planTitle,
        planSeriesTitle: s.planSeriesTitle,
        planDates: s.planDates,
      });
      return null;
    } catch (err) {
      console.error("[stage-controller] followed, but settings.json could not record it, so a restart follows what it holds:", scrub(what), scrubError(err));
      return err ?? new Error("settings.json could not be written");
    }
  }

  /**
   * Follow `plan` (or no plan) of `type`: write the pair (follow), save it
   * (saveFollowed), then read what hangs off it (showFollowed). A failed save
   * is thrown once the screens show what memory follows.
   */
  private async applyFollowed(type: { id: string; name: string } | null, plan: PlanDTO | null): Promise<void> {
    this.follow(type, plan);
    const pair = this.followed();
    const what = plan ? `plan ${plan.id} of type ${type?.id ?? "none"}` : `no plan of type ${type?.id ?? "none"}`;
    const failed = await this.saveFollowed(what);
    // A board that could not be read is part of the change's answer; a save
    // that failed is the worse news, and is the one thrown.
    const shown = await this.showFollowed(pair, plan).then(
      () => null,
      (err: unknown) => ({ err }),
    );
    if (failed) throw failed;
    if (shown) throw shown.err;
  }

  /** The roster and boards of `pair`, each applied only while it is still
   *  followed (whileFollowed), then everything re-resolved and broadcast. A newer
   *  pair landing meanwhile does its own. */
  private async showFollowed(pair: FollowedPair, plan: PlanDTO | null): Promise<void> {
    if (plan && pair.serviceTypeId) await this.fetchTeamMembers(pair.serviceTypeId, plan.id);
    // A board can be saved against one plan, so the rows every screen shows are
    // plan-dependent and have to be re-read here — not only when the SERVICE TYPE
    // changes. Without this, moving to next week's plan kept showing the board
    // saved for last week's.
    // A board that could not be read keeps what it showed; the rest are shown,
    // then the failure is handed back, as a failed save is.
    let boardFailed: { err: unknown } | null = null;
    const held = await this.loadAllViewRawSlots(pair.serviceTypeId, pair.planId).catch((err: unknown) => {
      boardFailed = { err };
      return true;
    });
    if (held) {
      this.recomputeResolved();
      this.state = { ...this.state, lastRefreshedAt: new Date().toISOString() };
      this.broadcast();
    }
    if (boardFailed) throw (boardFailed as { err: unknown }).err;
  }

  /**
   * THE guarded load of anything that hangs off the followed pair (the roster,
   * the boards): read into local values, one per key (a board, the roster),
   * then apply them only if `pair` is still followed. A newer pair landing
   * while it read has its own load; this one changes nothing (no apply, no
   * re-resolve, no broadcast) and says so through `dropped`.
   *
   * Per key, the newest load that SUCCEEDED wins: a key already applied by a
   * load that began after this one (a slot edit's read of its board, a newer
   * roster read) is left as it is, so an older read finishing late never puts
   * back what was there before a newer one; a read that failed applies
   * nothing and wins nothing, so an older good read still lands after it.
   *
   * A failure no newer success covers goes to `failed` when given (the
   * roster's). A board's is decided here, and never blanks rows known to be
   * the pair's: one just saved (`saved`) shows the rows the save left it with;
   * one holding rows read for the pair followed keeps them; only one holding
   * another plan's rows shows nothing until it is read again. Each is said on
   * [slots] and thrown, once the rest are applied, as BoardsNotRead. Resolves
   * to whether the pair held.
   *
   * `saved` holds keys just written, each with the rows the write left
   * `pair` resolving to. Every load begun before this one read the key as it
   * was, whatever pair it read for, so the key is stamped as this load's now:
   * none of those may apply it after this, and the rows it holds are no
   * longer known to be any pair's. If this read fails, the key shows the
   * rows the write left, under that same stamp.
   */
  private async whileFollowed<T>(
    pair: FollowedPair,
    domain: "board" | "roster",
    load: () => Promise<Map<string, KeyRead<T>>>,
    apply: (key: string, value: T) => void,
    opts: {
      failed?: (key: string, err: unknown) => void;
      dropped?: (reads: Map<string, KeyRead<T>>) => void;
      empty?: T;
      saved?: Map<string, T>;
    } = {},
  ): Promise<boolean> {
    const began = ++this.loadsBegun;
    const followed = `${pair.serviceTypeId}:${pair.planId}`;
    for (const key of opts.saved?.keys() ?? []) {
      this.loadedBy.set(`${domain}:${key}`, began);
      this.loadedFor.delete(`${domain}:${key}`);
    }
    const reads = await load();
    if (!isReadFor(pair, this.state)) {
      opts.dropped?.(reads);
      return false;
    }
    const unread: UnreadBoard[] = [];
    for (const [key, read] of reads) {
      const stamp = `${domain}:${key}`;
      const newer = (this.loadedBy.get(stamp) ?? 0) > began;
      if ("err" in read) {
        if (newer) continue;
        if (opts.failed) {
          opts.failed(key, read.err);
          continue;
        }
        const savedRows = opts.saved?.get(key);
        const shows: UnreadBoard["shows"] =
          savedRows !== undefined ? "saved" : this.loadedFor.get(stamp) === followed ? "kept" : "nothing";
        const instead = shows === "saved" ? savedRows : shows === "nothing" ? opts.empty : undefined;
        if (instead !== undefined) {
          apply(key, instead);
          this.loadedFor.set(stamp, followed);
        }
        const which = `"${this.describeBoard(key)}" (${key}) ${followed}`;
        if (shows === "saved") console.warn("[slots] a board could not be read back after a save, so it shows the layout the save left it with:", scrub(which), scrubError(read.err));
        else if (shows === "kept") console.warn("[slots] a board could not be read again for the plan followed, so it keeps the rows it had:", scrub(which), scrubError(read.err));
        else console.warn("[slots] a board could not be read for the plan followed, so it shows nothing until it is read again:", scrub(which), scrubError(read.err));
        unread.push({ name: this.describeBoard(key), why: replyMessage(read.err), shows });
        continue;
      }
      if (newer) continue;
      this.loadedBy.set(stamp, began);
      this.loadedFor.set(stamp, followed);
      apply(key, read.value);
    }
    if (unread.length > 0) throw new BoardsNotRead(unread);
    return true;
  }
  /** Loads begun (whileFollowed), counted: each key remembers the one its value came from, and the pair it was read for. */
  private loadsBegun = 0;
  private readonly loadedBy = new Map<string, number>();
  private readonly loadedFor = new Map<string, string>();

  /** One board's rows for the pair followed now, kept only while it still is. */
  private loadBoard(boardId: string): Promise<boolean> {
    return this.loadBoards([boardId]);
  }

  /**
   * These boards' rows for the pair followed now, in one load.
   *
   * `written`: they were just written to disk. Every one a screen shows is
   * read again, whether or not the write changed it, and none other: a board
   * nothing shows is read when something does (loadShownBoards). Every one,
   * shown or not, is stamped so no read begun before this one puts its old
   * rows back (an unshown board can be shown again while such a read is out);
   * a shown one that cannot be read shows the rows the write left for the
   * pair followed (whileFollowed `saved`). Asked for the pair followed NOW,
   * not when the write began: the pair can move while it is written.
   */
  private loadBoards(boardIds: string[], opts: { written?: SlotsWritten } = {}): Promise<boolean> {
    const pair = this.followed();
    const written = opts.written;
    const shown = written ? this.shownBoardIds() : null;
    for (const id of written ? boardIds : []) {
      if (shown!.has(id)) continue;
      this.loadedBy.set(`board:${id}`, ++this.loadsBegun);
      this.loadedFor.delete(`board:${id}`);
    }
    const ids = shown ? [...new Set(boardIds)].filter((id) => shown.has(id)) : boardIds;
    if (ids.length === 0) return Promise.resolve(true);
    const saved = written ? new Map(ids.map((id) => [id, written.rowsFor(id, pair.serviceTypeId, pair.planId)])) : undefined;
    return this.whileFollowed(
      pair,
      "board",
      async () => {
        const reads = new Map<string, KeyRead<Slot[]>>();
        for (const id of ids) reads.set(id, await keyRead(slotsStore.resolve(id, pair.serviceTypeId, pair.planId)));
        return reads;
      },
      (id, rows) => this.rawSlotsByBoard.set(id, rows),
      { empty: [], saved },
    );
  }

  /**
   * @param opts.fresh drop this plan's cached roster first, so the read is a real
   * request. The in-window roster tick needs that: its cadence must be its own,
   * not an accident of whatever the cache TTL happens to be that release.
   */
  private async fetchTeamMembers(
    serviceTypeId: string,
    planId: string,
    opts: { fresh?: boolean } = {},
  ): Promise<void> {
    const key = `${serviceTypeId}:${planId}`;
    const acct = pcoHttp.configured ? pcoHttp.account() : null;
    if (opts.fresh) pcoServicesApi.clearTeamMembersCache(serviceTypeId, planId);
    // Rides along with the roster, read CONCURRENTLY: a cold cache or a 429
    // backoff on the tags must not hold the roster up. Every caller re-resolves
    // straight after, and the service caches the tags on its LONG tier, so this is
    // usually no request. It reports its own failure and never throws, so the
    // roster cannot be failed by it; both are awaited before this returns.
    const tagRead = this.prepTags.refresh();
    try {
      // The plan can move WHILE this request is in flight — auto plan-mode rolls
      // from the 9am plan to the 11am one, and inside a service window the roster
      // tick is firing every minute, so the two overlap by design. A late answer
      // either way is about a plan the screens no longer follow: a success would
      // put the previous service's names on every stage display, and a failure
      // blanked the new plan's. Discarded, not applied.
      await this.whileFollowed(
        { serviceTypeId, planId },
        "roster",
        async () => new Map([["roster", await keyRead(pcoServicesApi.listTeamMembers(serviceTypeId, planId))]]),
        (_roster, fetched) => {
          this.takeRoster(key, { fetched });
          this.rosterReadWith = acct;
        },
        {
          failed: (_roster, err) => this.takeRoster(key, { err }),
          dropped: (reads) => {
            const read = reads.get("roster")!;
            // A failure still says why: a Planning Center outage during a plan
            // switch is otherwise invisible on /log.
            if ("err" in read) {
              console.warn("[stage-controller] discarding a failed roster read for a plan that is no longer selected:", scrub(key), scrubError(read.err));
            } else {
              console.log(`[stage-controller] discarding a roster read for a plan that is no longer selected (${scrub(key)})`);
            }
          },
        },
      );
    } finally {
      await tagRead;
    }
  }

  /** A roster read for the pair followed, applied. */
  private takeRoster(key: string, read: { fetched: TeamMemberDTO[] } | { err: unknown }): void {
    if ("fetched" in read) {
      this.teamMembers = read.fetched;
      this.teamMembersKey = key;
      this.rosterIsSaved = false;
      this.reads.outages.ok("roster", Date.now());
      console.log(`[stage-controller] fetched ${scrub(this.teamMembers.length)} team members`);
      return;
    }
    const err = read.err;
    // Offline is not "nobody is scheduled". This used to clear the roster, and
    // the caller re-resolves every slot straight afterwards — so a 30-second
    // network blip during the hourly refresh blanked every name and photo on
    // every stage display at once, and left them blank until the next refresh
    // an hour later. Keep the last-known roster when it belongs to this same
    // plan; only a roster for some OTHER plan is worse than nothing. A saved one is
    // not kept for a plan that is not there: see the end.
    const gone = err instanceof PcoNotFoundError;
    if (this.teamMembersKey === key && this.teamMembers.length > 0 && !(gone && this.rosterIsSaved)) {
      this.reads.outages.fail("roster", `kept ${key} ${errorMessage(err)}`, Date.now(), (note) =>
        console.error("[stage-controller] fetchTeamMembers failed — keeping known member(s):", scrub(this.teamMembers.length), scrubError(err), scrub(note)),
      );
      return;
    }
    this.reads.outages.fail("roster", `${key} ${errorMessage(err)}`, Date.now(), (note) => console.error("[stage-controller] fetchTeamMembers error:", scrubError(err), scrub(note)));
    this.teamMembers = [];
    // A plan that is not there is an answer: nobody is on it, and asking again changes nothing.
    this.teamMembersKey = gone ? key : null;
    this.rosterIsSaved = false;
  }

  /**
   * Load raw slots for every board a slots screen or slots widget shows.
   *
   * Both the service type AND the plan are arguments rather than read off
   * `this.state`: the callers that switch either one call this while the state is
   * mid-change, and reading the half-updated state is how a reload would land on
   * the previous week's board.
   *
   * The plan matters because a board can have a layout saved against ONE plan
   * (see slots-store), so this must re-run when the plan changes even though the
   * service type did not. The primary View's board additionally adopts the
   * legacy "default" bucket if present.
   */
  private async loadAllViewRawSlots(serviceTypeId: string | null, planId: string | null): Promise<boolean> {
    const pair = { serviceTypeId, planId };
    const held = await this.whileFollowed(
      pair,
      "board",
      () => this.readShownBoards(pair),
      (id, rows) => this.rawSlotsByBoard.set(id, rows),
      { empty: [] },
    );
    // A board nothing shows any more is not kept.
    if (held) {
      const shown = this.shownBoardIds();
      for (const id of [...this.rawSlotsByBoard.keys()]) if (!shown.has(id)) this.dropBoardRows(id);
    }
    return held;
  }

  /** Every shown board's rows for `pair`, read into a map of their own. */
  private async readShownBoards({ serviceTypeId, planId }: FollowedPair): Promise<Map<string, KeyRead<Slot[]>>> {
    const rows = new Map<string, KeyRead<Slot[]>>();
    if (!serviceTypeId) {
      for (const id of this.shownBoardIds()) rows.set(id, { value: [] });
      return rows;
    }
    const primary = this.state.views.find((v) => v.id === this.primaryViewId());
    const primaryBoard = primary && primary.kind === "slots" ? viewBoardId(primary) : null;
    for (const id of this.shownBoardIds()) {
      rows.set(
        id,
        await keyRead(
          id === primaryBoard ? slotsStore.adoptDefaultInto(id, serviceTypeId, planId) : slotsStore.resolve(id, serviceTypeId, planId),
        ),
      );
    }
    return rows;
  }

  /** Every board a slots screen or a slots widget shows. */
  private shownBoardIds(): Set<string> {
    const ids = new Set<string>();
    for (const v of this.state.views) {
      if (v.kind !== "slots") continue;
      const b = viewBoardId(v);
      if (b) ids.add(b);
    }
    forEachSlotsGrid(this.state.views, (oid, config) => {
      const b = gridBoardId(config, oid);
      if (b) ids.add(b);
    });
    return ids;
  }

  /**
   * Load the rows of every shown board not yet in memory, and drop those of a
   * board nothing shows any more. For every write that can change which boards
   * are shown: a layout save, a kind change, a new or deleted view, a repoint.
   */
  private async loadShownBoards(): Promise<void> {
    const shown = this.shownBoardIds();
    for (const id of shown) {
      if (!this.rawSlotsByBoard.has(id)) await this.loadBoard(id);
    }
    for (const id of [...this.rawSlotsByBoard.keys()]) if (!shown.has(id)) this.dropBoardRows(id);
  }

  /** A board no screen shows any more: its rows leave memory, and with them
   *  the pair they were read for, so a failed read when it is shown again says
   *  it shows nothing, not that it keeps rows it no longer holds. */
  private dropBoardRows(id: string): void {
    this.rawSlotsByBoard.delete(id);
    this.loadedFor.delete(`board:${id}`);
  }

  /** One board's rows for the pair followed when it is called, the plan's
   *  override if it has one, else the type's default. Only a saved layout's
   *  capture of a board not in memory uses it, and keeps what was followed when
   *  the operator asked; it never writes the rows the screens show (loadBoard). */
  private rawFor(boardId: string): Promise<Slot[]> {
    return slotsStore.resolve(boardId, this.state.serviceTypeId, this.state.planId);
  }

  /** @deprecated Async shim kept for the many `await this.reResolveAll()` call
   *  sites; the actual work is synchronous (no I/O). */
  private async reResolveAll(): Promise<void> {
    this.recomputeResolved();
  }

  /** resolveSlots with the person directory, asking it for any by-person ID the
   *  roster does not have. Every slot resolution goes through here, so none can
   *  leave a by-person slot empty for want of the lookup. */
  private resolve(raw: Slot[], members: TeamMemberDTO[], avatarFit: AvatarFit = "column"): Slot[] {
    this.personDirectory.want(unrosteredPersonIds(raw, members));
    return resolveSlots(raw, members, this.deviceStatuses, avatarFit, this.personDirectory.people, this.prepTags.map);
  }

  /** Whether a service is under way (service-activity.ts serviceActivity), the
   *  same answer the update lock and the ServiceCue deploy read. Wired when that
   *  module loads: it reads every recorder, and each recorder imports this
   *  controller, so importing it here would be a cycle. Unwired, it throws, and
   *  the update check that asked logs the failure and installs nothing. */
  private serviceActivity: () => ServiceActivity = () => {
    throw new Error("the service activity check is not wired (service-activity.ts was never loaded)");
  };

  /** Says the update lock let an update through with a record still open (service-activity.ts sayRecordOpen), wired with the source. */
  private sayRecordOpen: (action: string) => void = () => {};

  setServiceActivitySource(source: () => ServiceActivity, sayRecordOpen: (action: string) => void): void {
    this.serviceActivity = source;
    this.sayRecordOpen = sayRecordOpen;
  }

  /** A board's column width: its own, or, on a boot still running on the shapes
   *  before boards, the one the screen or widget still carries. */
  private columnWidthOf(boardId: string | null, legacy: number | null | undefined): number | null {
    const board = boardId ? this.boards.get(boardId) : undefined;
    if (board) return board.columnWidthIn;
    return positiveOrNull(legacy);
  }

  /** Resolve every slots screen and slots widget from the board it shows, then
   *  derive the per-output descriptors and the legacy compat shim
   *  (displays/slotsByDisplay/slots) from outputs + views. */
  private recomputeResolved(): void {
    const slotsByView: Record<string, Slot[]> = {};
    const slotsLayoutByView: Record<string, SlotsLayout | null> = {};
    for (const view of this.state.views) {
      if (view.kind !== "slots") continue;
      const boardId = viewBoardId(view);
      const raw = (boardId ? this.rawSlotsByBoard.get(boardId) : undefined) ?? [];
      slotsByView[view.id] = this.resolve(raw, this.teamMembers);
      slotsLayoutByView[view.id] = effectiveSlotsLayout(
        positiveOrNull(view.slotsLayout?.displayWidthIn),
        this.columnWidthOf(boardId, view.slotsLayout?.columnWidthIn),
      );
    }

    // Every slots widget, keyed by its OBJECT, from the board it points at. A
    // widget is a free-dragged box on a custom layout, so nothing server-side
    // knows the shape its photos will be drawn at: it asks for the whole image
    // and lets `object-fit: cover` crop it in the one place that does. A slots
    // screen keeps the column crop above — a display's box genuinely IS that
    // shape, even when it shows the same board. See AvatarFit.
    const slotsByLayoutObject: Record<string, Slot[]> = {};
    const slotsLayoutByLayoutObject: Record<string, SlotsLayout | null> = {};
    forEachSlotsGrid(this.state.views, (oid, config) => {
      const boardId = gridBoardId(config, oid);
      const raw = (boardId ? this.rawSlotsByBoard.get(boardId) : undefined) ?? [];
      slotsByLayoutObject[oid] = this.resolve(raw, this.teamMembers, "whole");
      // A widget from before boards that embedded a view was drawn with that
      // view's alignment; on a boot still on those shapes it still is.
      const embedded =
        config.source !== "inline" && typeof config.sourceViewId === "string"
          ? this.state.views.find((v) => v.id === config.sourceViewId)
          : undefined;
      slotsLayoutByLayoutObject[oid] = embedded
        ? (slotsLayoutByView[embedded.id] ?? null)
        : effectiveSlotsLayout(gridDisplayWidthIn(config), this.columnWidthOf(boardId, config.slotsLayout?.columnWidthIn));
    });

    const resolvedByOutput: Record<string, ResolvedOutput> = {};
    for (const output of this.state.outputs) {
      const view = output.viewId ? this.state.views.find((v) => v.id === output.viewId) ?? null : null;
      const kind = view?.kind ?? "slots";
      const ndiSource = view?.ndiSource ?? null;
      resolvedByOutput[output.id] = {
        viewId: view?.id ?? null,
        kind,
        ndiSource,
        viewName: view?.name ?? null,
        blackout: output.blackout ?? false,
        locked: output.locked ?? false,
        hideTopBar: output.hideTopBar ?? false,
        allowHls: output.allowHls ?? true,
        videoQuality: output.videoQuality ?? "auto",
        groups: output.groups ?? [],
        textSize: output.textSize ?? null,
      };
    }
    this.state = {
      ...this.state,
      slotsByView,
      slotsByLayoutObject,
      slotsLayoutByView,
      slotsLayoutByLayoutObject,
      resolvedByOutput,
      chargerBays: this.computeChargerBays(),
    };
  }

  /** Derive charger battery bays from any charger-kind device statuses. The
   *  device channelId is namespaced "connectionId::bay"; chargers are indexed
   *  stably (sorted connectionId) so default bay labels stay consistent. */
  private computeChargerBays(): ChargerBayDTO[] {
    const charger = [...this.deviceStatuses.values()].filter((d) => d.deviceType === "charger");
    const connIds = [...new Set(charger.map((d) => d.channelId.split("::")[0]))].sort();
    return charger
      .map((d): ChargerBayDTO => {
        const [connectionId, bayStr] = d.channelId.split("::");
        return {
          id: d.channelId,
          connectionId: connectionId ?? d.channelId,
          bay: parseInt(bayStr ?? "0", 10) || 0,
          chargerIndex: connIds.indexOf(connectionId ?? "") + 1,
          connectionName: this.connectionNames.get(connectionId ?? "") ?? null,
          name: d.name,
          online: d.online,
          battery: d.battery,
          charging: d.charging,
          cycles: d.cycles ?? null,
          health: d.health ?? null,
          tempC: d.tempC ?? null,
          timeToFullMinutes: d.timeToFullMinutes ?? null,
          fault: d.fault ?? null,
          storageMode: d.storageMode ?? null,
        };
      })
      .sort((a, b) => a.chargerIndex - b.chargerIndex || a.bay - b.bay);
  }

  private lastBroadcastSig: string | null = null;
  /**
   * Push only the volatile per-slot telemetry.
   *
   * RF and audio level move constantly while mics are live, and they live on the
   * slots inside stage:state — so a meter twitch used to re-send the whole 36.6 KB
   * document up to ~6.7 times a second, of which 88% (views, slot config, layouts,
   * outputs) had not changed. This sends the ~4.5 KB that did.
   *
   * `recomputeResolved()` has already refreshed `this.state`, so a client
   * connecting mid-service still hydrates complete — the two are consistent, this
   * is purely about not repeating the static half down the wire.
   */
  private broadcastDevices(): void {
    const devices: Record<string, SlotDevice> = {};
    for (const slots of Object.values(this.state.slotsByView)) {
      for (const s of slots) devices[s.id] = s.device;
    }
    for (const slots of Object.values(this.state.slotsByLayoutObject)) {
      for (const s of slots) devices[s.id] = s.device;
    }
    const sig = JSON.stringify(devices);
    if (sig === this.lastDeviceSig) return; // nothing actually moved
    this.lastDeviceSig = sig;
    broadcast("slots:devices", devices, sig);
  }

  private broadcast(): void {
    // Skip when nothing actually changed — a setter called with its current value
    // (same mode, unchanged settings save) still runs the mutating method. State is
    // change-driven and fires rarely, so a full-record delta protocol isn't worth its
    // client-merge risk; this dedupe removes the redundant full-state pushes cheaply.
    const sig = JSON.stringify(this.state);
    if (sig === this.lastBroadcastSig) return;
    this.lastBroadcastSig = sig;
    // Reuse the dedupe serialization as the SSE frame body so the fan-out doesn't
    // re-stringify the full state once per client.
    broadcast("stage:state-changed", this.state, sig);
    this.keepRoster();
  }
}

export const stageController = new StageController();
