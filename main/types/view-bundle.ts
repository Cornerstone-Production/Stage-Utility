// What a view points at, what travels with it, and what came back.
//
// A custom layout is not self-contained: its objects reference other views,
// images, targets and hardware. These types name the three outcomes — travels,
// resolves anyway, needs rebinding — so no caller has to re-derive them.

import type { Output, View, LayoutObjectType } from "./views.js";
import type { Slot, ServiceCueLayout, SlotPreset } from "./pco.js";
import type { PatchVariant } from "./patch.js";
import type { OscTargetConfig } from "./osc.js";
import type { RossTalkTargetConfig } from "./rosstalk.js";
import type { VideoFeedsBundle } from "./video.js";

/** A binding that names something — hardware, or a screen — the destination will
 *  not have. */
export interface UnresolvableRef {
  kind: "wireless" | "charger" | "spl" | "sensource" | "propresenter" | "output" | "video-feed";
  /** The view whose layout holds it — without this the rebind list cannot link
   *  anywhere, since an object id alone does not say which editor to open. */
  viewId: string;
  /** The layout object holding it. */
  objectId: string;
  /** The name of the view that holds it, for "<object>, in <view>". */
  viewName: string;
  /** The kind of object it is, which names it when it has no name of its own. */
  objectType: LayoutObjectType;
  /** The object's own name, or a plain description of it ("Handheld 3",
   *  "Charger bay"); "" when it has neither. Never an id. */
  label: string;
  /** The id it points at, shown so an operator can recognise it. */
  value: string;
}

export interface ViewRefs {
  /** Views this one embeds, transitively. Excludes the root. */
  embeddedViewIds: string[];
  /** Every layout object id across every collected view. */
  objectIds: string[];
  /** `layout-images/<file>` paths referenced by image objects. */
  imageFiles: string[];
  oscTargetIds: string[];
  rosstalkTargetIds: string[];
  /** Slot boards the slots views and slots widgets show. */
  boardIds: string[];
  /** Video feeds the Video widgets play. */
  feedIds: string[];
  /** Device-level bindings, for the rebind work list. */
  unresolvable: UnresolvableRef[];
}

/**
 * A screen in a file: what it shows and how it is set, never what it is doing now
 * (blackout) or the port of the machine it is on (videoMode). SCREEN_FIELDS in
 * main/services/screen-bundle.ts decides which of a screen's fields are here.
 */
export interface BundleScreen
  extends Pick<Output, "id" | "name" | "slug" | "viewId" | "hideTopBar" | "locked" | "allowHls" | "videoQuality" | "rotation" | "textSize"> {
  /** Message groups by NAME: a group's id means nothing on another server. */
  groups?: string[];
}

/** A feed in a file of views: as the feeds' own export writes it, never with its password.
 *  `needsPassword` says the source had one, so the import can name the feed. */
export type BundleFeed = Omit<VideoFeedsBundle["feeds"][number], "password"> & { needsPassword?: true };

/** What to bring in from a file: the screens, and the views in their own right. A view a
 *  chosen screen shows, or a kept view embeds, comes with it. */
export interface BundleInclude {
  screens: string[];
  views: string[];
}

export interface ViewBundle {
  /** The second kind is a file with at least one screen in it: a release that cannot
   *  import screens refuses it, where it would have dropped them from the first. */
  kind: "stage-utility-view" | "stage-utility-screens";
  version: 1;
  appVersion: string;
  createdAt: string;
  source: { server: string };
  /**
   * Present only on a PLAN export — one service type's whole setup rather than
   * one layout. Absent on a view export, and every field below that a plan
   * export adds is optional for the same reason: a view export is byte for byte
   * what it always was, and an older install's importer ignores what it does
   * not know.
   */
  plan?: {
    serviceTypeId: string;
    serviceTypeName: string;
    /** "type": slot boards for this type only. "all": every type's board on the
     *  exported views. */
    slotsScope: "type" | "all";
  };
  /** Ids of the top-level views. Absent on a view export, where `views[0]` is
   *  the one root and everything after it is embedded. */
  roots?: string[];
  /** Only in a "stage-utility-screens" file. Each names a view in `views`, or none. */
  screens?: BundleScreen[];
  /** The video feeds the views' Video widgets play, on an export that asks for whole
   *  screens or views (GET /api/outputs/export). */
  feeds?: BundleFeed[];
  views: View[];
  sideData: {
    /** board id -> serviceTypeId -> rows: the DEFAULTS of every board the
     *  bundle's views show. In a file from before boards, the key is a view id
     *  or a slots widget's object id instead, and `boards` is absent. */
    slots: Record<string, Record<string, Slot[]>>;
    /** The boards the views point at, by the id `slots` is keyed by. Absent in a
     *  file from before boards, which import migrates as a boot would. */
    boards?: Record<string, { name: string; columnWidthIn: number | null }>;
    /** layout object id -> notes content. Left loose because NotesContent lives
     *  in a service module, and this type is imported by the renderer. */
    notes: Record<string, unknown>;
    serviceCueLayouts: ServiceCueLayout[];
    /** The patch variant this service type is assigned to, per sheet that
     *  assigns one. The RIG — devices, endpoints, the default patch — is not
     *  exported: it is the building's, and a variant is an overlay of overrides
     *  on top of whatever the destination's own patch says. */
    patchVariants?: { sheetId: string; sheetName: string; variant: PatchVariant }[];
    /** Saved slot arrangements. Global rather than per type, so they travel by
     *  choice and not because the type was picked. */
    presets?: SlotPreset[];
  };
  targets: { osc: OscTargetConfig[]; rosstalk: RossTalkTargetConfig[] };
  /** `<dir>/<file>` -> base64, matching ConfigSnapshot.images. */
  images: Record<string, string>;
  /** Images the layout references that the EXPORT could not read. Carried so the
   *  import can say so — otherwise neither end ever tells a human that the
   *  layout points at a picture which did not travel. */
  missingImages?: string[];
  /** Images the export left out because the file would otherwise be past what an
   *  import reads. Named for the same reason as missingImages. */
  omittedImages?: string[];
}

export interface ImportReport {
  views: { id: string; name: string; renamedFrom?: string }[];
  screens: { id: string; name: string; slug?: string; renamedFrom?: string }[];
  /** Friendly links the file's screens had that are in use here, or are one of the app's
   *  own pages. The screen was made without it. */
  linksLeftOff: { id: string; name: string; slug: string }[];
  /** Message groups a screen was in that this server has none of, by name. */
  groupsMissing: { screen: string; group: string }[];
  feeds: {
    added: { id: string; name: string; renamedFrom?: string }[];
    /** Feeds that were here already and the imported widgets now play. */
    used: { id: string; name: string }[];
    /** Added feeds whose password, or login in the address, has to be typed in here. */
    needPassword: { id: string; name: string }[];
    /** Added push feeds, by name: each got a password made here, for its device. */
    newPushPasswords: string[];
  };
  targetsAdded: { kind: "osc" | "rosstalk"; id: string; name: string }[];
  targetsKept: { kind: "osc" | "rosstalk"; id: string; name: string }[];
  images: { written: number; shared: number; failed: string[] };
  /** Keys in the file that could not be used — a hostile or corrupt bundle.
   *  Dropped rather than fatal, and named rather than swallowed. */
  skipped: string[];
  /** The work list. Objects whose bindings name absent hardware. */
  rebind: UnresolvableRef[];
  /** Present only when the file was a plan export. `retypedFrom` is set when the
   *  importer landed the boards under a different service type than the file
   *  named — the id they came from, so the report can say so. */
  plan?: { serviceTypeId: string; serviceTypeName: string; retypedFrom?: string };
  /** How many slot boards the import made (each a new board, so none clash —
   *  see the note in view-import.ts), and how many rows landed across them. */
  slotBoards: number;
  slotRows: number;
  /**
   * What happened to each patch variant in the file. One entry per variant, one
   * outcome each:
   *
   *   added          not here; added to the sheet and this type assigned to it
   *   assigned       already here and left as it is; this type now points at it
   *   kept           nothing written — the sheet and its assignment are untouched
   *   replaced       overwritten with the file's copy and this type assigned to it
   *   reassigned     the type pointed at <previousVariantName>; it now uses the
   *                  file's variant, which was added or overwritten
   *   no-such-sheet  no sheet here matches by id or by name; nothing written
   *
   * "kept" and "reassigned" are the two halves of a clash: the type already has
   * a DIFFERENT variant on that sheet, and the operator chose Keep or Replace.
   * Under Keep the variant is not even added, because a variant nothing points
   * at is clutter in the patch editor rather than a useful spare. Under Replace
   * the assignment moves, and the outcome names what it moved OFF — "added"
   * alone never told the operator their assignment had been taken away.
   */
  patchVariants: (
    | {
      sheetName: string;
      variantName: string;
      outcome: "added" | "assigned" | "kept" | "replaced" | "no-such-sheet";
    }
    | {
      sheetName: string;
      variantName: string;
      outcome: "reassigned";
      /** What this service type pointed at before the import moved it. */
      previousVariantName: string;
    }
  )[];
  presets: { added: number; kept: number; replaced: number };
}
