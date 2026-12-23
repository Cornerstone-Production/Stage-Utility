// Persists non-secret settings: service type/plan selection, planMode,
// integration configs (non-secret fields), display options.

import type { AutoUpdateSettings, BaptismAutoStart, BaptismMode, DisplayInfo, Output, ReconnectSchedule, TaperWindow, UpdateMode } from "../types/stage.js";
import { NO_APP_ICON, type AppIconSettings } from "./app-icon.js";
import { setAppTimeZone } from "./app-timezone.js";
import { externalizeBrandingImages } from "./branding-image-store.js";
import { DEFAULT_BAPTISM_AUTO_START } from "./baptism-autostart.js";
import { DataStore, keepUnreadableEntriesIn } from "./data-store.js";
import { ID_KINDS, initialFloor, isUsableFloor, MAX_ID_NUMBER, nextId, type IdKind } from "./id-allocator.js";
import { scrub } from "./scrub.js";
import { screenProblem, settingsRestoreCheck } from "./settings-restore-check.js";

/** AppIconSettings is spread into settings so the icon fields stay in sync. */
export interface SettingsData extends AppIconSettings {
  /** Whether and how the baptism timer starts itself from the plan. */
  baptismAutoStart?: BaptismAutoStart;
  baptismDefaultMode?: BaptismMode;
  serviceTypeId: string | null;
  serviceTypeName: string | null;
  planMode: "auto" | "manual";
  planId: string | null;
  planTitle: string | null;
  planSeriesTitle: string | null;
  planDates?: string | null;
  backupSchedule?: import("./backup-scheduler.js").BackupSchedule;
  integrationConfigs: Record<string, Record<string, unknown>>;
  integrationEnabled: Record<string, boolean>;
  showQr: boolean;
  /** @deprecated Legacy per-display config. Read once during migration to seed
   *  `outputs` + views.json, then no longer the source of truth. */
  displays: DisplayInfo[];
  /** Physical screens + their View routing (canonical once migrated). */
  outputs?: Output[];
  /** Persist the id floors because a deleted id leaves no trace in the live list. */
  idFloors?: { view?: number; output?: number };
  /** Allowlisted service type IDs for auto mode. Empty = all allowed. */
  allowedServiceTypeIds: string[];
  /** How the slot editor's plan switcher steps. Editor-only; changes nothing the
   *  screens follow. See docs/slots.md. */
  planSwitcherMode: "within-type" | "upcoming";
  /** Polling/metering interval (ms) applied to all wireless gear. */
  wirelessMeterRateMs: number;
  /** Customizable brand name shown in the sidebar header and on the kiosk. */
  appName: string;
  /** Discovery defaults off so a test box cannot claim a screen. Bound devices still get replies. */
  kioskDiscovery: boolean;
  /** Mac output helpers and Windows kiosks install this server's version on their
   *  own when it updates (machine-updates.ts). On unless switched off: a helper
   *  behind its server is the failure this exists to end. */
  autoUpdateMachines: boolean;
  /** Port for the discovery exchange. Adjustable because AV gear is fond of odd
   *  UDP ports and a collision should be a settings change, not a rebuild. */
  kioskDiscoveryPort: number;
  /** Stable per install; a device uses it to tell two servers apart. Generated
   *  on first use. Every binding on every device refers to it, so it changes only
   *  when the operator says so: a restore that takes the config's id (this box
   *  replaces that one), or New server id while another server answers with it. */
  serverId: string | null;
  /** Themeable brand accent as a #rrggbb hex, or null to use the built-in default. */
  accentColor: string | null;
  /** Rendered (cropped) brand logo as a data URL, shown everywhere. */
  appLogo: string | null;
  /** Recolor a single-color logo to match the theme (mask with currentColor). */
  appLogoMonochrome: boolean;
  /** Original uploaded image (settings-only; used to re-open the crop editor). */
  appLogoOriginal: string | null;
  /** Saved crop transform so re-editing retains zoom/position. */
  appLogoCrop: { scale: number; x: number; y: number } | null;
  /** Rendered (cropped) image centered in empty slots on the kiosk. */
  emptySlotLogo: string | null;
  /** Original upload + crop transform for the empty-slot image (settings-only). */
  emptySlotLogoOriginal: string | null;
  emptySlotLogoCrop: { scale: number; x: number; y: number } | null;
  /** Rendered (cropped) avatar shown for matched people with no PCO photo. */
  defaultAvatar: string | null;
  /** Original upload + crop transform for the default avatar (settings-only). */
  defaultAvatarOriginal: string | null;
  defaultAvatarCrop: { scale: number; x: number; y: number } | null;
  /** Dormant until the Apple client lands. Keep the field for its migration path. */
  ndiEnabled: boolean;
  /** Public base URL (e.g. a DNS name behind a reverse proxy) used for the connect
   *  QR code and display links instead of the LAN IP. Null = use the LAN IP. */
  publicUrl: string | null;
  iconColors?: Record<string, string>;
  iconGlyphs?: Record<string, string>;
  /** User-assigned caption colors, keyed by ProdCom channel label (channelName,
   *  or channelId when unnamed). Overrides the auto/ProdCom color. */
  captionChannelColors: Record<string, string>;
  /** When true, a channel with no entry above uses ProdCom's own color for it
   *  instead of the distinct auto color. Off by default. */
  followProdcomColors?: boolean;
  /** Scheduled in-app auto-update window. */
  autoUpdate: Omit<AutoUpdateSettings, "mode"> & { mode?: UpdateMode };
  /** Time-aware integration reconnect tunables (leadMin/tailMin/dormantMin). */
  reconnectSchedule?: ReconnectSchedule;
  /** Attendance ramp/taper capture windows in minutes (preMin/postMin). */
  taperWindow?: TaperWindow;
  /** IANA zone every wall-clock decision is made in (schedules, day-of-week and
   *  time-of-day automation conditions, which day a service files under). Null =
   *  follow the host clock — fine on a machine set to local time, wrong on the
   *  UTC default most servers and containers ship with. */
  timezone?: string | null;
  /** How a time of DAY is displayed — "12h" or "24h". Display only: it changes
   *  nothing the server decides, because 12h and 24h are the same instant. */
  hourCycle?: "12h" | "24h";
  /** Local UDP port the OSC integration listens on for device feedback. */
  oscFeedbackPort: number;
  /** Kept only so a backup from an older build restores; nothing reads or writes it. */
  splVisibleMetrics: string[];
  /** Operator dismissed the first-run "Getting started" checklist (machine-wide). */
  onboardingDismissed: boolean;
  /** Records the styling strip because stored styling cannot distinguish registry defaults from operator choices. */
  layoutDefaultsCleaned?: boolean;
  /** Records the hairline pass separately because the styling strip may already have run. */
  cardHairlineRaised?: boolean;
  /** Records the role migration because a missing role means different things before and after the pass. */
  screenRolesFromView?: boolean;
  oscTargetsSwitchedOn?: boolean;
  /** Match note categories and teams by name so a rename in Planning Center stops the match. */
  checklistNoteCategories?: string[];
  checklistNoteTeams?: string[];
}

export const DEFAULT_SETTINGS: SettingsData = {
  // Off until someone turns it on: a timer that starts itself unasked during a
  // service is worse than one that has to be started.
  baptismAutoStart: { ...DEFAULT_BAPTISM_AUTO_START },
  baptismDefaultMode: "grouped",
  serviceTypeId: null,
  serviceTypeName: null,
  planMode: "auto",
  planId: null,
  planTitle: null,
  planSeriesTitle: null,
  planDates: null,
  integrationConfigs: {},
  integrationEnabled: {},
  showQr: true,
  displays: [{ id: "display-1", name: "Display 1" }],
  idFloors: {},
  // Empty, which every reader treats as "all allowed". Seeding it with ids
  // restricts a fresh install to service types that exist in no other org.
  allowedServiceTypeIds: [],
  // Dates, not types. Most installs run two or three service types in the same
  // week, so walking the week is the shorter path to the board being edited.
  planSwitcherMode: "upcoming",
  wirelessMeterRateMs: 1000,
  appName: "Stage Utility",
  kioskDiscovery: false,
  autoUpdateMachines: true,
  kioskDiscoveryPort: 8789,
  serverId: null,
  accentColor: null,
  appLogo: null,
  appLogoMonochrome: true,
  appLogoOriginal: null,
  appLogoCrop: null,
  emptySlotLogo: null,
  emptySlotLogoOriginal: null,
  emptySlotLogoCrop: null,
  defaultAvatar: null,
  defaultAvatarOriginal: null,
  defaultAvatarCrop: null,
  ...NO_APP_ICON,
  ndiEnabled: false,
  publicUrl: null,
  iconColors: {},
  iconGlyphs: {},
  captionChannelColors: {},
  followProdcomColors: false,
  autoUpdate: { mode: "manual", dayOfWeek: null, hour: 3 },
  oscFeedbackPort: 9000,
  splVisibleMetrics: [],
  onboardingDismissed: false,
  checklistNoteCategories: [],
  checklistNoteTeams: [],
};

/** Default attendance capture windows (minutes). Shared by the recorder (fallback
 *  when unset) and the stage state the Advanced tab reads. */
export const DEFAULT_TAPER_WINDOW = { preMin: 60, postMin: 60 };

const store = new DataStore<SettingsData>("settings.json", DEFAULT_SETTINGS, "config", {
  // Key by key, each with what its settings route applies: see the table there.
  restoreCheck: settingsRestoreCheck,
  // A screen is found by its text id: a null one made every boot exit.
  keep: keepUnreadableEntriesIn("settings.json", "stage-controller", { outputs: screenProblem }),
});

/** Keep the process-wide zone in step with what was just read or written. Every
 *  path in and out of settings funnels through here so no caller can forget, and
 *  a sync `appTimeZone()` (automation conditions, schedules) is always current. */
function syncTimeZone(data: SettingsData): SettingsData {
  setAppTimeZone(data.timezone ?? null);
  return data;
}

/**
 * The stored floor of `kind`, or 0 when it is not one the allocator can count on from:
 * a hand edit's text, or a number past MAX_ID_NUMBER, which a restore from an older
 * build let in. Said on a line, and replaced by the next floor written.
 */
function storedFloor(floors: SettingsData["idFloors"], kind: IdKind): number {
  const v: unknown = floors?.[kind];
  if (v === undefined || isUsableFloor(v)) return v ?? 0;
  console.warn(
    `[stage-controller] the stored ${kind} id floor in settings.json ${scrub(JSON.stringify(v) ?? String(v))} is not a whole number from 0 to ${MAX_ID_NUMBER}; ` +
      "ignored, and new ids fall back to the collision walk",
  );
  return 0;
}

export const settingsStore = {
  /** Whether settings.json holds screens kept aside: see DataStore.keepsAside. */
  keepsAside(): boolean {
    return store.keepsAside();
  },
  /** Whether the read found no settings.json: see DataStore.foundNoFile. */
  foundNoFile(): boolean {
    return store.foundNoFile;
  },
  /** Whether this process found settings.json unparseable and set it aside: see DataStore.loadedFromCorrupt. */
  loadedFromCorrupt(): boolean {
    return store.loadedFromCorrupt;
  },
  async load(): Promise<SettingsData> {
    return syncTimeZone(await store.load());
  },

  /** Why saves to settings.json are refused: see DataStore.refusingSaves(). */
  refusingSaves() {
    return store.refusingSaves();
  },

  // A whole-object save could overwrite newer idFloors, so callers use patch.

  async get(): Promise<SettingsData> {
    return syncTimeZone(await store.load());
  },

  async patch(partial: Partial<SettingsData>): Promise<SettingsData> {
    // Store image bytes as files so settings and state carry only references.
    const clean = (await externalizeBrandingImages(partial as Record<string, unknown>)) as Partial<SettingsData>;
    // Patch inside the write queue so concurrent patches keep each other's fields.
    return syncTimeZone(await store.update((current) => ({ ...current, ...clean })));
  },

  /** One key changed from what is committed when `change` runs, in the write
   *  queue, so a save of that key landing meanwhile is built on, not undone. */
  async updateKey<K extends keyof SettingsData>(key: K, change: (current: SettingsData[K]) => SettingsData[K]): Promise<SettingsData[K]> {
    const saved = syncTimeZone(await store.update((current) => ({ ...current, [key]: change(current[key]) })));
    return saved[key];
  },

  /** Merge inside the write queue and return that merge so callers avoid a separate, racing read. */
  async patchIntegrationConfig(
    id: string,
    config: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return (await settingsStore.swapIntegrationConfig(id, config)).merged;
  },

  /** Read both sides of the swap in the same queued write so callers compare one change. */
  async swapIntegrationConfig(
    id: string,
    config: Record<string, unknown>,
  ): Promise<{ before: Record<string, unknown>; merged: Record<string, unknown> }> {
    let before: Record<string, unknown> = {};
    let merged: Record<string, unknown> = {};
    syncTimeZone(await store.update((current) => {
      before = { ...(current.integrationConfigs?.[id] ?? {}) };
      merged = { ...before, ...config };
      return { ...current, integrationConfigs: { ...current.integrationConfigs, [id]: merged } };
    }));
    return { before, merged };
  },

  /** Restore the previous config in the write queue if clearing an old credential fails. */
  async putIntegrationConfig(id: string, config: Record<string, unknown>): Promise<void> {
    syncTimeZone(await store.update((current) => ({
      ...current,
      integrationConfigs: { ...current.integrationConfigs, [id]: { ...config } },
    })));
  },

  /** Remove keys inside the write queue so obsolete credential keys stay out of snapshots. */
  async removeIntegrationConfigKeys(id: string, keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    syncTimeZone(await store.update((current) => {
      const cfg = { ...(current.integrationConfigs?.[id] ?? {}) };
      // The removal keys come from fixed tables.
      for (const key of keys) delete cfg[key];
      return { ...current, integrationConfigs: { ...current.integrationConfigs, [id]: cfg } };
    }));
  },

  /** One integration's enabled flag, merged inside the write queue — see
   *  patchIntegrationConfig for why the nested spread cannot sit outside it. */
  async patchIntegrationEnabled(id: string, enabled: boolean): Promise<void> {
    syncTimeZone(await store.update((current) => ({
      ...current,
      integrationEnabled: { ...current.integrationEnabled, [id]: enabled },
    })));
  },

  /**
   * Run allocate synchronously so it cannot block the write queue awaiting I/O.
   * alsoWrite joins the same save and must omit branding images because this path skips externalization.
   */
  async allocateIds<R>(
    kind: IdKind,
    allocate: (next: (existingIds: readonly string[]) => string) => R,
    alsoWrite: (allocated: R) => Partial<SettingsData> = () => ({}),
  ): Promise<R> {
    const { prefix, first } = ID_KINDS[kind];
    let allocated!: R;
    syncTimeZone(await store.update((current) => {
      const stored = storedFloor(current.idFloors, kind);
      let floor = Math.max(stored, first);
      allocated = allocate((existingIds) => {
        const minted = nextId(prefix, existingIds, floor);
        floor = minted.nextFloor;
        return minted.id;
      });
      return {
        ...current,
        ...alsoWrite(allocated),
        // Monotonic against `current`, not against the floor read above: a floor
        // that went backwards is the id-reuse bug again.
        idFloors: { ...current.idFloors, [kind]: Math.max(stored, floor) },
      };
    }));
    return allocated;
  },

  /** Only raise floors, since a stored floor also covers ids that have been deleted. */
  async seedIdFloors(seeds: Record<IdKind, readonly string[]>): Promise<void> {
    syncTimeZone(await store.update((current) => {
      const floors = { ...current.idFloors };
      let changed = false;
      for (const kind of Object.keys(seeds) as IdKind[]) {
        const raised = Math.max(storedFloor(floors, kind), initialFloor(kind, seeds[kind]));
        if (raised === floors[kind]) continue;
        floors[kind] = raised;
        changed = true;
      }
      return changed ? { ...current, idFloors: floors } : current;
    }));
  },
};
