import { useState, useEffect, useRef, useCallback, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { useBlocker } from "@tanstack/react-router";
import { Tooltip } from "../components/ui/tooltip";
import { toast } from "../components/ui/toast";
import { errorMessage } from "@main/services/errors";
import { logToServer } from "../lib/client-log";
import { UnsavedChangesDialog } from "./unsaved-changes-dialog";
import { useLatestRef } from "../lib/use-latest-ref";
import { ContextMenu, type ContextMenuItem } from "../components/ui/context-menu";
import {
  UndoIcon,
  Trash2Icon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  ChevronDownIcon,
  Grid3x3Icon,
  AlignHorizontalDistributeCenterIcon,
  MonitorSmartphoneIcon,
  LockOpenIcon,
  PencilIcon,
  PlusIcon,
  SaveIcon,
  DownloadIcon,
  CheckIcon,
  LayoutTemplateIcon,
  CornerLeftUpIcon,
  LockIcon,
  UnlockIcon,
  FilePlusIcon,
  EllipsisIcon,
  XCircleIcon,
} from "lucide-react";
import { DropdownMenu, Popover, Dialog as DialogPrimitive } from "radix-ui";
import {
  Button,
  Input,
  ButtonGroup,
  Separator,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  UnsavedBanner,
  MENU_ITEM,
  menuContent,
} from "../components/ui";
import { ObjectContent, boxStyle, statusCtx, useLayoutData, type LayoutRenderCtx } from "../main/layout-renderer";
import {
  findById,
  mapById,
  removeById,
  getParentOf,
  getSiblings,
  insertChild,
  depthOf,
  forEachWithRect,
  composeRect,
  localizeRect,
  isLockedInTree,
  type FracRect,
} from "../main/layout-tree";
import {
  GRID,
  HANDLES,
  applyResize,
  clamp,
  gridUnits,
  handleCursor,
  snapRectToGrid,
  snapTo,
  type Handle,
} from "../settings/sections/layout-geometry.js";
import { listFailed, listLoadState, type ListRead } from "../components/integration-row-list";
import { useConfiguredIntegrations } from "../main/use-integration-states";
import {
  LAYOUT_OBJECTS,
  PALETTE_GROUPS,
  SUPERSEDED_ON_WALL,
  defaultConfig,
  defaultStyleFor,
  objectIntegration,
  typeLabel,
} from "../main/layout-objects";
import { displayType, readTimerObject } from "../main/timer-config";
import { invoke } from "../lib/api";
import { fitFor } from "../main/console-fit";
import { HOME_VIEW_ID } from "@main/services/home-view";
import { cloneWithFreshIds, walkLayoutObjects } from "@main/services/layout-walk";
import { useInspectorWidth } from "../lib/use-sidebar-width";
import { cn } from "../lib/cn";
import { bindGesture, TOUCH_SLOP_PX, type GestureHandle } from "../lib/pointer-gesture";
import { useContextMenuState, useContextMenuTrigger } from "../components/ui/context-menu-trigger";
import { useCoarsePointer } from "../lib/use-media-query";
import { isMod, isTypingTarget, modalOpen } from "../lib/keyboard-target";
import { viewSurface } from "@main/types/views";
import { alignRect, type Guide } from "./alignment";
import { adoptSavedGridPointers } from "./slots-grid-source";
import { Palette } from "./palette";
import { WidgetShelf, opensShelfSearch } from "./widget-shelf";
import { readShelfFolded, writeShelfFolded } from "./shelf-folded";
import { rectForDrop, localiseToParent, defaultSizeFor, nestedGeometry } from "./drag-to-place";
import { rectFrom } from "./draw-to-create";
import { ShapePreview, PREVIEW_SHAPES, type PreviewShape } from "./preview-shape";
import { AlignmentGuides } from "./alignment-guides";

import { uid, dashboardTemplate, confidenceMonitorTemplate, ultritouchTemplate, ultritouchCanvas, type UltritouchModel, CANVAS_PRESETS, isUltritouchCanvas, canvasAfterPreset } from "./layout-templates";
import { PressSettles } from "./button-presses";
import { VisualScale } from "../lib/visual-scale";
import { Inspector } from "./inspector";
import { SavedGroupsLibrary, useSavedGroups } from "./saved-groups";
import { NumberField } from "./inspector-rows";
import { readHideUnconfigured, writeHideUnconfigured } from "./hide-unconfigured";
import { observeResize } from "../lib/use-element-size";

/** How close an edge must come before it snaps, in rendered pixels. Small enough
 *  that deliberate placement is never fought, large enough to catch a hand. */
const ALIGN_TOLERANCE_PX = 8;

// ── object metadata ──────────────────────────────────────────────────────────

// Deepest allowed object depth (top-level = 0). A container holding objects = 1;
// a container holding containers holding leaves = 2. Keeps the editor sane.
const MAX_DEPTH = 2;

// The canvas occupies the whole coordinate space; top-level objects are fractions of it.
const CANVAS_FRAC: FracRect = { x: 0, y: 0, w: 1, h: 1 };

/**
 * Where a new top-level widget of this type starts. A widget with its own
 * `defaultSize` arrives centred at it; a container a card-sized box; everything
 * else the old default, to the digit.
 */

function startingRect(type: LayoutObjectType): FracRect {
  const own = LAYOUT_OBJECTS[type].defaultSize;
  if (own) return { x: (1 - own.w) / 2, y: (1 - own.h) / 2, ...own };
  if (type === "container") return { x: 0.3, y: 0.32, w: 0.4, h: 0.32 };
  return { x: 0.35, y: 0.42, w: 0.3, h: 0.16 };
}

export function makeObject(
  type: LayoutObjectType,
  z: number,
  geom?: Partial<Pick<LayoutObject, "x" | "y" | "w" | "h">>,
  /** True only on Home, whose grid frames every tile. See defaultStyleFor. */
  hostDrawsFrame = false,
): LayoutObject {
  // (Top-level adds are snapped to the square grid by the caller via snapRectToGrid.)
  return {
    id: uid(),
    ...startingRect(type),
    ...geom,
    z,
    config: defaultConfig(type),
    style: defaultStyleFor(type, { hostDrawsFrame }),
  };
}

function EditorObject({ o, ctx }: { o: LayoutObject; ctx: LayoutRenderCtx }) {
  const kids = o.children?.length ? [...o.children].sort((a, b) => a.z - b.z) : null;
  return (
    <div
      style={{
        position: "absolute",
        left: `${o.x * 100}%`, top: `${o.y * 100}%`,
        width: `${o.w * 100}%`, height: `${o.h * 100}%`,
        ...boxStyle(o, ctx.H),
        // Hidden objects are shown faintly IN THE EDITOR so they can be found
        // and brought back. Nothing else dims an object any more.
        opacity: o.hidden ? 0.25 : 1,
      }}
    >
      {kids ? kids.map((c) => <EditorObject key={c.id} o={c} ctx={ctx} />) : <ObjectContent o={o} ctx={ctx} />}
    </div>
  );
}

/**
 * Reorder one sibling scope by dropping `id` above or below `targetId`.
 *
 * Works in the order the Layers panel SHOWS — z descending, topmost first — and
 * only converts back to z at the end. Reordering in z-ascending order and calling
 * it "insert before the target" is what made the top of the list unreachable:
 * there is no row above the first one to drop before, so the only way to promote
 * something to the top was to drop it under the current top and then drag that
 * one down past it. An explicit edge has a slot at both ends by construction.
 *
 * z is reassigned across the whole scope so it stays a dense 1..n with no ties —
 * a tie makes paint order depend on array order, which is exactly the kind of
 * "it moved on its own" that is impossible to reproduce later.
 *
 * Exported for the guard; the index arithmetic is the part worth pinning.
 */
export function reorderLayerScope(
  list: LayoutObject[],
  id: string,
  targetId: string,
  edge: "above" | "below",
): LayoutObject[] {
  // Display order: topmost (highest z) first, matching flattenLayers.
  const display = [...list].sort((a, b) => b.z - a.z);
  const from = display.findIndex((o) => o.id === id);
  if (from === -1 || !display.some((o) => o.id === targetId)) return list;
  const [moved] = display.splice(from, 1);
  // Index AFTER removal, so dragging downward does not land one slot short.
  const at = display.findIndex((o) => o.id === targetId);
  if (at === -1) return list;
  display.splice(edge === "above" ? at : at + 1, 0, moved);
  // First in display order is the topmost, so it takes the highest z.
  const n = display.length;
  return display.map((o, i) => ({ ...o, z: n - i }));
}

function inScope(tree: LayoutObject[], id: string, fn: (list: LayoutObject[]) => LayoutObject[]): LayoutObject[] {
  const parent = getParentOf(tree, id);
  return parent ? mapById(tree, parent.id, (p) => ({ ...p, children: fn(p.children ?? []) })) : fn(tree);
}

// Flatten the tree (parents before children, each scope by z desc) into rows with
// a depth, for the indented Layers panel.
function flattenLayers(nodes: LayoutObject[], depth = 0): { o: LayoutObject; depth: number }[] {
  const out: { o: LayoutObject; depth: number }[] = [];
  for (const o of [...nodes].sort((a, b) => b.z - a.z)) {
    out.push({ o, depth });
    if (o.children?.length) out.push(...flattenLayers(o.children, depth + 1));
  }
  return out;
}

// A container drop target captured at drag start (containers don't move while a
// single object is dragged, so a start snapshot is valid for the whole drag).
interface DropTarget {
  id: string;
  abs: FracRect;
  depth: number;
}

// Pick the most specific (smallest) container whose box contains the point and
// that can legally accept the dragged object without exceeding the depth cap.
function findDropContainer(targets: DropTarget[], draggedIsContainer: boolean, cx: number, cy: number): string | null {
  const hits = targets.filter((t) => {
    const inside = cx >= t.abs.x && cx <= t.abs.x + t.abs.w && cy >= t.abs.y && cy <= t.abs.y + t.abs.h;
    if (!inside) return false;
    // A leaf may nest under a depth-0 or depth-1 container (child ends at depth ≤2).
    // A container may only nest under a depth-0 container (its leaves end at depth ≤2).
    return draggedIsContainer ? t.depth === 0 : t.depth <= 1;
  });
  hits.sort((a, b) => a.abs.w * a.abs.h - b.abs.w * b.abs.h);
  return hits[0]?.id ?? null;
}

function absRectOf(objects: LayoutObject[], id: string): FracRect | null {
  let abs: FracRect | null = null;
  forEachWithRect(objects, (n) => { if (n.o.id === id) abs = n.abs; });
  return abs;
}

function dropTargets(objects: LayoutObject[], excluded?: Set<string>): DropTarget[] {
  const targets: DropTarget[] = [];
  forEachWithRect(objects, (n) => {
    if (n.o.config.type === "container" && !excluded?.has(n.o.id) && !isLockedInTree(objects, n.o.id)) targets.push({ id: n.o.id, abs: n.abs, depth: n.depth });
  });
  return targets;
}

// ── canvas with interactive overlay ──────────────────────────────────────────

interface DragState {
  id: string;
  mode: "move" | Handle;
  start: LayoutObject;
  px: number;
  py: number;
  /** The pointer that owns this gesture. A second finger landing mid-drag has a
   *  different id, and its moves must not steer an object it never picked up. */
  pointerId: number;
  /** Pointer travel, in rendered px, before the object starts following.
   *  Zero for a mouse (a click is a click, and a mouse does not wobble); a few
   *  px for a finger, which always does — without it every tap nudged whatever
   *  it landed on and marked the layout dirty. */
  slop: number;
  /** Rendered px size of the dragged object's PARENT box (canvas for top-level). */
  parentW: number;
  parentH: number;
  /** Absolute (canvas-space) rect of the parent — for snapping in canvas space. */
  parentAbs: FracRect;
  /** Only top-level objects can be dropped into a container. */
  canReparent: boolean;
  /** Container drop targets captured at drag start. */
  targets: DropTarget[];
  /** Absolute canvas rects of everything the dragged object may align to,
   *  snapshotted at drag start. Excludes the dragged object, its own subtree
   *  (an object cannot line up with its own child) and, in a group move, the
   *  rest of the group — which is moving with it and would drag the guides along. */
  siblings: FracRect[];
  /** For a multi-selection move: start rects of all selected top-level objects
   *  (incl. the dragged one). Present → move the whole group by the same delta. */
  group?: { id: string; x: number; y: number; w: number; h: number }[];
  /** The dragged object's OWN long-press timer (`useContextMenuTrigger` in
   *  `OverlayNode`), called the instant this drag crosses ITS OWN slop — not
   *  merely on the object's separate long-press movement threshold. The two
   *  thresholds are passed the same `TOUCH_SLOP_PX`, but a finger that drifts
   *  past this drag's slop while still under the long-press hook's own cancel
   *  distance would otherwise leave that timer running under a live drag; see
   *  `startCardDrag`'s identical `cancelPress` on Home for the reproduction. */
  cancelPress?: () => void;
}

/** The minimum an `onContextMenu` callback needs, satisfied by a real
 *  `MouseEvent` (a right-click) or a synthesized stand-in built from a long
 *  press's `{x, y}` — `LayoutEditor`'s `openContextMenu` reads only these four
 *  members to find the object under the point and place the menu. */
export interface ContextMenuLikeEvent {
  target: EventTarget | null;
  clientX: number;
  clientY: number;
  preventDefault: () => void;
}

/**
 * How big a transparent hit pad the resize handles may hang off themselves, in
 * rendered CSS px, for an object drawn `objW` x `objH` px on screen.
 *
 * A flat 9.5px pad on all eight handles (28px total, the coarse-pointer target)
 * is right for a big object and wrong for a small one: on a 40x30 widget the
 * eight pads meet in the middle, every touch lands on a handle, and the object
 * has no move region left at all — it can be resized and never dragged.
 *
 * So the pad is sized from the object, on one rule: the pads may claim at most
 * 40% of the SHORTER side, leaving the middle 60% to the move gesture.
 *
 * - Under 48px on the shorter side there is no room to spend: no pads, and the
 *   9px visual square is the whole target. Aim at it, or resize from the
 *   inspector's W/H fields, which is the accessible path anyway.
 * - Edge pads (n/s/e/w) go first when the budget is tight. They sit in the
 *   MIDDLE of a side — exactly where a finger aims to move the thing — so they
 *   only earn their place once the shorter side can afford both of them at full
 *   size inside the budget: 2 x (4.5 + 9.5) = 28px, and 28 / 0.4 = 70px.
 * - Corner pads then take whatever the budget allows, up to the full 9.5.
 *
 * Pure, and exported, because this is the only part of the coarse-pointer hit
 * area a test can see: the pads themselves are a `@media (pointer: coarse)`
 * pseudo-element, and jsdom parses no stylesheet and measures every box as 0.
 */
export function handlePadPx(objW: number, objH: number): { corner: number; edge: number } {
  const HALF = 4.5; // half the 9px visual square
  const FULL = 9.5; // 9 + 2 x 9.5 = 28px, the coarse-pointer target
  const MIN_SIDE = 48;
  const COVER = 0.4;
  const s = Math.min(objW, objH);
  if (!(s >= MIN_SIDE)) return { corner: 0, edge: 0 };
  const corner = Math.max(0, Math.min(FULL, (COVER * s) / 2 - HALF));
  const edge = s * COVER >= 2 * (HALF + FULL) ? corner : 0;
  return { corner, edge };
}

// One overlay box (selection outline + move/resize handles), positioned in % of
// its parent overlay node so nested children resolve correctly. Recurses for a
// container's children.
function OverlayNode({
  o, parentAbs, depth, selectedId, selectedIds, draggingId = null, onStart, onContextMenu, parentLocked = false, canvasLocked = false, boxW, boxH,
}: {
  o: LayoutObject;
  parentAbs: FracRect;
  depth: number;
  selectedId: string | null;
  selectedIds: Set<string>;
  /** Id of the object currently being dragged, for a "lifting" cue. */
  draggingId?: string | null;
  onStart: (e: ReactPointerEvent, o: LayoutObject, mode: "move" | Handle, parentAbs: FracRect, depth: number, cancelPress?: () => void) => void;
  /** Opens the right-click/long-press menu on THIS object. Undefined when the
   *  canvas offers no menu at all (read-only preview never reaches here). */
  onContextMenu?: (e: ContextMenuLikeEvent) => void;
  /** True when an ancestor container is locked, so this node is locked too. */
  parentLocked?: boolean;
  /** The whole canvas is locked. Distinct from the per-object padlock: this one
   *  is about how you are working right now, not about the layout. */
  canvasLocked?: boolean;
  /** The rendered canvas box, so the handles can size their touch pads from how
   *  big this object actually is on screen. See handlePadPx. */
  boxW: number;
  boxH: number;
}) {
  const sel = o.id === selectedId; // single "primary" → resize handles
  const inSel = selectedIds.has(o.id); // any selected → highlight outline
  const dragging = o.id === draggingId;
  // Hovered, so an object can still be FOUND without every object being boxed.
  // Outlining them all turned a design canvas into a wireframe of itself: the
  // layout you were building was never visible while you built it. But an
  // object showing nothing — a readout with no data, an empty shape — has no
  // edges of its own, so with nothing at all it becomes a thing you can only
  // find by clicking where you remember leaving it.
  const [hovered, setHovered] = useState(false);
  const shown = inSel || dragging || hovered;
  const locked = parentLocked || !!o.locked;
  const abs = depth === 0 ? { x: o.x, y: o.y, w: o.w, h: o.h } : composeRect(parentAbs, o);
  const kids = o.children?.length ? [...o.children].sort((a, b) => a.z - b.z) : null;
  const nodeRef = useRef<HTMLDivElement | null>(null);
  const isCoarse = useCoarsePointer();
  // `cancelPx` matches `TOUCH_SLOP_PX`, the drag's own movement threshold, so
  // the two gestures reading the same finger agree on "did this move" — but
  // `startDrag` is ALSO handed `trigger.cancel` below and calls it the instant
  // its OWN slop is crossed, which is what actually closes the gap between a
  // long press and a drag. See `DragState.cancelPress` and `HomeCardCell`.
  const trigger = useContextMenuTrigger(
    (pt) => onContextMenu?.({ target: nodeRef.current, clientX: pt.x, clientY: pt.y, preventDefault: () => {} }),
    { cancelPx: TOUCH_SLOP_PX },
  );
  return (
    <div
      ref={nodeRef}
      data-obj-id={o.id}
      onPointerDown={(e) => {
        trigger.onPointerDown(e);
        onStart(e, o, "move", parentAbs, depth, trigger.cancel);
      }}
      onPointerMove={trigger.onPointerMove}
      onPointerUp={trigger.onPointerUp}
      onPointerCancel={trigger.onPointerCancel}
      onClickCapture={trigger.onClickCapture}
      className="absolute"
      style={{
        left: `${o.x * 100}%`, top: `${o.y * 100}%`,
        width: `${o.w * 100}%`, height: `${o.h * 100}%`,
        cursor: locked ? "default" : "move",
        outline: dragging
          ? "2px dashed #3b82f6"
          : inSel
            ? "2px solid #3b82f6"
            : hovered
              ? "1px solid rgba(125,170,255,0.55)"
              : "none",
        outlineOffset: 0,
        opacity: dragging ? 0.7 : 1,
        boxShadow: inSel ? "0 0 0 1px rgba(0,0,0,0.4)" : "none",
        ...trigger.style,
      }}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      {/* The name rides with the outline. On its own it was the louder half of
          the same problem: a row of blue tags across the top of the canvas, over
          the layout, none of them about what you were working on. */}
      {shown && (
        <span
          style={{
            position: "absolute", top: 0, left: 0, transform: "translateY(-100%)",
            display: "inline-flex", alignItems: "center", gap: 3,
            fontSize: 10, lineHeight: "14px", padding: "0 5px", maxWidth: "100%",
            whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
            background: inSel ? "#3b82f6" : "rgba(125,170,255,0.55)", color: "#fff",
            borderRadius: "4px 4px 0 0", pointerEvents: "none",
          }}
        >
          {locked && <LockIcon style={{ width: 9, height: 9 }} />}
          {typeLabel(displayType(o.config))}
        </span>
      )}
      {/* On a coarse pointer, the menu's only other way in is a 500ms hold —
       *  nothing on screen says to do that. Placed on the object itself, top
       *  right, the same corner Home's card ellipsis already uses for this
       *  exact pattern — not the floating label above it, which is 14px tall
       *  and cannot host a 44px target, and can run off the top of the canvas
       *  for an object docked at the very top; not the layers panel row
       *  either, which stacks BELOW the canvas at narrow widths
       *  (`@max-4xl:w-full` on the inspector) and needs a scroll to reach.
       *  Mouse users see nothing: they already have the right-click they
       *  always had. */}
      {isCoarse && inSel && onContextMenu && (
        <button
          type="button"
          aria-label={`${typeLabel(displayType(o.config))} options`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            onContextMenu({ target: nodeRef.current, clientX: r.right, clientY: r.bottom, preventDefault: () => {} });
          }}
          // 16 px in from the corner, not 4: the NE resize handle's coarse-pointer
          // pad reaches 14 px into the object, and this 44 px box sits above it in
          // z-order, so any overlap would turn a corner resize into a menu.
          className="absolute right-4 top-4 z-[12] grid size-11 shrink-0 place-items-center rounded-md text-white opacity-80 hover:opacity-100"
        >
          <span className="grid size-8 place-items-center rounded-md bg-black/40 backdrop-blur">
            <EllipsisIcon className="size-4" />
          </span>
        </button>
      )}
      {sel && !locked && !canvasLocked &&
        (() => {
          const pad = handlePadPx(abs.w * boxW, abs.h * boxH);
          return HANDLES.map((h) => {
          // Above every sibling overlay node. Nodes render in z order with no
          // z-index of their own, so an object stacked higher than the selected
          // one covered its handles — and since those nodes carry the pointerdown
          // that starts a MOVE, grabbing a corner dragged the wrong object
          // instead of resizing. An object behind anything simply could not be
          // resized, however clearly it was selected.
          //
          // Only the 9px handles are raised, deliberately. Lifting the whole node
          // would also hand it every click over its area, so selecting the object
          // visually on top of it would stop working — trading one unreachable
          // object for another. This node creates no stacking context of its own
          // (opacity 1, no transform), so the handles compete directly with the
          // sibling nodes and win.
          // Corners above edges. With equal z-index DOM order decided the
          // overlap, and `w` sat over the nw corner — so the one gesture an
          // operator reaches for most on a small object (drag the corner,
          // change both axes) came out as a width-only resize.
          const corner = h.length === 2;
          const pos: CSSProperties = { position: "absolute", width: 9, height: 9, background: "#3b82f6", borderRadius: 2, zIndex: corner ? 11 : 10 };
          if (h.includes("n")) pos.top = -5;
          if (h.includes("s")) pos.bottom = -5;
          if (h.includes("w")) pos.left = -5;
          if (h.includes("e")) pos.right = -5;
          if (h === "n" || h === "s") pos.left = "calc(50% - 4.5px)";
          if (h === "e" || h === "w") pos.top = "calc(50% - 4.5px)";
          // The 9px square is the VISUAL, and it stays 9px: it is a mark on a
          // design canvas, and growing it would cover the object it belongs to.
          // `editor-handle` hangs a transparent 28px hit area off it on a coarse
          // pointer (see styles.css) — a pseudo-element, so neither the square
          // nor the selection outline moves by a pixel. How big that pad is comes
          // from the OBJECT (handlePadPx) and travels as a CSS variable, because
          // the rule that draws it lives in a media query and cannot compute it.
          const padPx = corner ? pad.corner : pad.edge;
          return (
            <div
              key={h}
              className="editor-handle"
              onPointerDown={(e) => onStart(e, o, h, parentAbs, depth)}
              style={{ ...pos, cursor: handleCursor(h), ["--handle-pad" as string]: `${padPx}px` } as CSSProperties}
            />
          );
          });
        })()}
      {kids?.map((c) => (
        <OverlayNode key={c.id} o={c} parentAbs={abs} depth={depth + 1} selectedId={selectedId} selectedIds={selectedIds} draggingId={draggingId} onStart={onStart} onContextMenu={onContextMenu} parentLocked={locked} canvasLocked={canvasLocked} boxW={boxW} boxH={boxH} />
      ))}
    </div>
  );
}

/**
 * The canvas, exported for the guard that pins its coordinate space — see
 * editor-canvas-space.test.tsx. Nothing else outside this file renders it.
 */
export function EditorCanvas({
  canvas, objects, selectedId, selectedIds, gridOn, alignOn, locked, ctx, ndiSource, interactive,
  onSelect, onMarqueeSelect, onGeom, onGeomMany, onCommitStart, onReparent, onBoxSize,
  onContextMenu, onDropType, onDrawn, boxElRef,
}: {
  canvas: LayoutCanvas;
  objects: LayoutObject[];
  selectedId: string | null;
  selectedIds: Set<string>;
  gridOn: boolean;
  /** Snap to the other objects' edges, centres and spacing. Independent of the
   *  grid: both can be on, and grid runs first so alignment only refines. */
  alignOn: boolean;
  /** Nothing on the canvas can be moved or resized. Objects still SELECT and
   *  the inspector still edits them — this is about not knocking a layout out
   *  of shape while reaching for the thing next to it. */
  locked: boolean;
  ctx: Omit<LayoutRenderCtx, "H" | "ndiSource" | "interactive">;
  ndiSource: string | null;
  /** When false the canvas is a read-only preview (no overlay, handles, or drag). */
  interactive: boolean;
  /** A widget was dropped from the palette, at this point in canvas fractions.
   *  Optional: the canvas works exactly as before without it. */
  onDropType?: (point: { x: number; y: number }) => void;
  /** The rendered canvas box, handed back to the caller. The touch drag out of
   *  the palette ends at a client point and needs this rect to turn it into
   *  canvas fractions — the HTML5 drop path gets the same rect for free from its
   *  own currentTarget. */
  boxElRef?: React.MutableRefObject<HTMLDivElement | null>;
  /** A box was drawn; the caller asks what to put in it. */
  onDrawn?: (rect: FracRect) => void;
  onSelect: (id: string | null, additive?: boolean) => void;
  /** Marquee drag on empty canvas → select all top-level objects it intersects. */
  onMarqueeSelect: (ids: string[], additive: boolean) => void;
  onGeom: (id: string, geom: Pick<LayoutObject, "x" | "y" | "w" | "h">) => void;
  /** Apply geometry to several objects at once (group move). */
  onGeomMany: (updates: { id: string; geom: Pick<LayoutObject, "x" | "y" | "w" | "h"> }[]) => void;
  onCommitStart: () => void;
  /** Reports the rendered canvas box size so the parent's snap actions (Snap all /
   *  Snap to grid) use the same grid aspect as the canvas. */
  onBoxSize?: (w: number, h: number) => void;
  /** Drop a top-level object into a container (reparent on drag release).
   *  `objAbs` is the object's final absolute canvas rect; `containerAbs` the
   *  container's absolute rect — together they give the new parent-local geom. */
  onReparent: (id: string, containerId: string, objAbs: FracRect, containerAbs: FracRect) => void;
  /** Right-click, OR a long press (500ms hold, touch/pen only — see
   *  `useContextMenuTrigger`), anywhere on the canvas. The handler works out
   *  which object (if any) was under the point from `data-obj-id` on the
   *  event target; a long press hands it a synthesized stand-in built from the
   *  press's own point rather than a real `MouseEvent`. */
  onContextMenu?: (e: ContextMenuLikeEvent) => void;
}) {
  // Measure the available area (this wrapper), then letterbox the design canvas to
  // fit BOTH axes so it never overflows on ultrawide/portrait/short screens.
  const [wrap, setWrap] = useState<HTMLDivElement | null>(null);
  const [avail, setAvail] = useState({ w: 0, h: 0 });
  useEffect(() => {
    if (!wrap) return;
    // Measure from the live bounding rect (not clientWidth, which can lag a
    // responsive reflow). Re-measure on the next frame + after a short settle, and
    // on window resize, so boxW always tracks the REAL column width — otherwise a
    // stale (too-wide) value makes the grid/content/overlay layers size larger than
    // the box and drift off the grid.
    const m = () => {
      const r = wrap.getBoundingClientRect();
      setAvail((prev) =>
        Math.abs(prev.w - r.width) < 0.5 && Math.abs(prev.h - r.height) < 0.5
          ? prev
          : { w: r.width, h: r.height },
      );
    };
    m();
    const raf = requestAnimationFrame(m);
    const t = setTimeout(m, 80);
    const stop = observeResize(wrap, m);
    window.addEventListener("resize", m);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(t);
      stop();
      window.removeEventListener("resize", m);
    };
  }, [wrap]);

  // A responsive layout and a letterboxed one are drawn the SAME way here.
  //
  // The canvas already used one box for both — a preview cannot know the shape of
  // the screen this ends up on, so it models the one shape it does know, the
  // design canvas. What differed was the pixels the content was drawn in:
  // responsive layouts rendered into the live box (~29px tall for a status
  // widget in a half-size pane) instead of design space (58px), and everything
  // sized in real pixels rather than fractions then came out wrong. The readout
  // idiom has pixel FLOORS — a caption never goes below 9px, so it cannot shrink
  // with the pane — and at 29px that floor took a third of the box, leaving the
  // value at 7px where the display draws it at 19. Measured, both ways. Reported
  // as the small widgets in a custom layout not looking like what they are.
  //
  // So the content is always design space + a transform, and the scale model is
  // true at every size. Only the grid's line width still cares about the scale.
  const scale = avail.w > 0 && avail.h > 0 ? Math.min(avail.w / canvas.width, avail.h / canvas.height) : 0;
  const boxW = canvas.width * scale;
  const boxH = canvas.height * scale;
  // Report the box size up so parent snap actions use the same grid aspect.
  useEffect(() => {
    if (boxW > 0 && boxH > 0) onBoxSize?.(boxW, boxH);
    // onBoxSize is a stable useCallback from the parent; deps are the sizes only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boxW, boxH]);
  const [drag, setDrag] = useState<DragState | null>(null);
  // Marquee (rubber-band) selection on empty canvas: fractional rect while dragging.
  const boxRef = useRef<HTMLDivElement | null>(null);
  // The canvas BACKGROUND's own long-press menu — objects stopPropagation on
  // their own pointerdown (see startDrag/OverlayNode), so this only ever fires
  // for a press that lands on bare canvas. `cancelPx` matches the marquee's own
  // `TOUCH_SLOP_PX`, and `startMarquee` below calls `bgTrigger.cancel()` the
  // instant a marquee (or a shift-drag draw) actually starts, for the same
  // reason `startDrag` does for an object — see `DragState.cancelPress`.
  const bgTrigger = useContextMenuTrigger(
    (pt) => onContextMenu?.({ target: boxRef.current, clientX: pt.x, clientY: pt.y, preventDefault: () => {} }),
    { cancelPx: TOUCH_SLOP_PX },
  );
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  // The marquee/draw gesture in flight, so it can be unbound if the canvas goes
  // away under it. A route change or a layout switch mid-drag otherwise left the
  // window listeners bound to a dead tree: the next move called setMarquee and
  // the next release called onSelect on an unmounted component.
  const marqueeGesture = useRef<GestureHandle | null>(null);
  // The container the dragged object would drop into right now (for the live
  // highlight). Null when not hovering a valid target.
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  // Latest local geom set during the active drag (so pointerup can hit-test the
  // drop without depending on the parent's async state update).
  const dragGeom = useRef<Pick<LayoutObject, "x" | "y" | "w" | "h"> | null>(null);
  // The element the drag's pointer is captured on, so capture is released in the
  // same place the listeners come off. Without capture a finger that leaves the
  // object — which it does immediately, because a finger is 40px wide and the
  // object is under it — stops delivering pointermove to anything at all.
  const dragCapture = useRef<{ el: Element; pointerId: number } | null>(null);
  // Has this gesture travelled past its slop yet? A ref, not state: it changes on
  // a pointermove and must not re-render, and the effect below reads it live.
  const dragMoved = useRef(false);
  // The undo push, through a ref. The parent's onCommitStart closes over the
  // object tree, so its identity changes on every frame of a drag; listing it as
  // a dependency of the drag effect would re-subscribe the window listeners each
  // frame, which the other callbacks are all []-stable specifically to avoid.
  const onCommitStartRef = useRef(onCommitStart);
  useEffect(() => { onCommitStartRef.current = onCommitStart; }, [onCommitStart]);
  /** Release whatever the current gesture captured. Safe to call twice. */
  const releaseDragCapture = useCallback(() => {
    const held = dragCapture.current;
    dragCapture.current = null;
    if (!held) return;
    // A pointer that has already been cancelled or lost is no longer captured,
    // and releasing it throws NotFoundError in some engines.
    if (typeof held.el.hasPointerCapture === "function" && !held.el.hasPointerCapture(held.pointerId)) return;
    held.el.releasePointerCapture?.(held.pointerId);
  }, []);
  // Guides for the CURRENT drag only. Mirrored into a ref so the move handler can
  // check "are any drawn?" without listing guides as an effect dependency, which
  // would rebind the window listeners on every frame of a drag.
  const [guides, setGuidesState] = useState<Guide[]>([]);
  const guidesRef = useRef<Guide[]>([]);
  const setGuides = useCallback((g: Guide[]) => {
    guidesRef.current = g;
    setGuidesState(g);
  }, []);

  // Window-level move/up while dragging.
  //
  // Hand-rolled rather than bindGesture: this one is driven by an EFFECT keyed on
  // the drag state, and its handlers close over live deps (the box size, the grid
  // and align toggles) that change mid-drag, so it re-subscribes where a
  // bindGesture call binds once at pointerdown. It also must not release capture
  // on every re-subscribe. Now that bindGesture returns a cancel handle the two
  // could be reconciled — bind once, read the deps through refs — but that is a
  // rewrite of the drag effect, not a cleanup, and it is not this change.
  useEffect(() => {
    if (!drag || boxW <= 0) return;
    // Deltas are fractions of the dragged object's PARENT box. Snapping is done in
    // ABSOLUTE canvas space (snapRectToGrid), so objects nested in a container land
    // on the same visible grid as top-level ones.
    const onMove = (e: globalThis.PointerEvent) => {
      // One gesture, one pointer. A palm or a second finger landing on the canvas
      // mid-drag reports its own pointerId, and steering the object from it makes
      // the object jump to wherever the other contact is.
      if (e.pointerId !== drag.pointerId) return;
      if (!dragMoved.current) {
        if (Math.hypot(e.clientX - drag.px, e.clientY - drag.py) <= drag.slop) return;
        dragMoved.current = true;
        // The instant THIS gesture is a real drag, not merely on its own slop —
        // see `DragState.cancelPress`. Without this a finger that drifts less
        // than `TOUCH_SLOP_PX` and then holds still still has the object's
        // long-press timer running underneath it, and 500ms later the menu opens
        // on top of a live drag.
        drag.cancelPress?.();
        // The undo entry is pushed HERE, not at pointerdown. A tap is a
        // selection, and a selection is not an edit: pushing at pointerdown gave
        // every tap on the canvas its own history entry, so the first ⌘Z after
        // ten taps undid nothing visible ten times. Pushed before the first
        // onGeom below, so the snapshot is still the pre-drag geometry.
        onCommitStartRef.current();
      }
      const dx = (e.clientX - drag.px) / drag.parentW;
      const dy = (e.clientY - drag.py) / drag.parentH;
      // Alt is the escape hatch from every kind of snapping. Read live from the
      // event rather than captured at drag start, so it can be pressed and
      // released mid-drag.
      const free = e.altKey;
      let geom: Pick<LayoutObject, "x" | "y" | "w" | "h">;
      if (drag.mode === "move") {
        const local = { x: drag.start.x + dx, y: drag.start.y + dy, w: drag.start.w, h: drag.start.h };
        const snapped = gridOn && !free ? snapRectToGrid(local, drag.parentAbs, boxW, boxH, false) : local;
        geom = { x: clamp(snapped.x, 0, 1 - drag.start.w), y: clamp(snapped.y, 0, 1 - drag.start.h), w: drag.start.w, h: drag.start.h };
      } else {
        const g = applyResize(drag.start, drag.mode, dx, dy);
        // The HANDLE, not `true`: a resize snaps the edges being dragged and
        // leaves the opposite ones exactly where they were.
        geom = gridOn && !free ? snapRectToGrid(g, drag.parentAbs, boxW, boxH, drag.mode) : g;
      }

      // Alignment runs AFTER the grid and in absolute canvas space, so a nested
      // object lines up with the lines actually drawn rather than with a grid
      // relative to its own parent. A group move is excluded: the group has no
      // single edge to align, and snapping the primary would shear the others.
      if (alignOn && !free && !drag.group) {
        const abs = composeRect(drag.parentAbs, geom);
        const { rect, guides } = alignRect(
          abs,
          drag.siblings,
          { w: boxW, h: boxH },
          ALIGN_TOLERANCE_PX,
          drag.mode === "move" ? null : drag.mode,
        );
        const back = localizeRect(drag.parentAbs, rect);
        geom = {
          x: clamp(back.x, 0, 1 - back.w),
          y: clamp(back.y, 0, 1 - back.h),
          w: back.w,
          h: back.h,
        };
        setGuides(guides);
      } else if (guidesRef.current.length) {
        setGuides([]);
      }

      dragGeom.current = geom;
      // Group move: shift every selected top-level object by the same delta as the
      // dragged (primary) one. No reparenting while moving a group.
      if (drag.group) {
        const ddx = geom.x - drag.start.x;
        const ddy = geom.y - drag.start.y;
        onGeomMany(
          drag.group.map((g) => ({
            id: g.id,
            geom: { x: clamp(g.x + ddx, 0, 1 - g.w), y: clamp(g.y + ddy, 0, 1 - g.h), w: g.w, h: g.h },
          })),
        );
        return;
      }
      // Live drop-target highlight while moving a reparentable object.
      if (drag.mode === "move" && drag.canReparent) {
        const target = findDropContainer(drag.targets, drag.start.config.type === "container", geom.x + geom.w / 2, geom.y + geom.h / 2);
        setDropTargetId((prev) => (prev === target ? prev : target));
      }
      onGeom(drag.id, geom);
    };
    /**
     * End the gesture.
     *
     * `commit` is false for a pointercancel — an interrupted gesture. The object
     * KEEPS where the last move put it (the same thing a mouse drag does when the
     * window loses focus; undo is right there if it is not wanted), but it does
     * not reparent: a drop into a container is a change to the layout's structure
     * and needs a deliberate release, not a system gesture stealing the pointer
     * with the object happening to be over a container at the time.
     */
    const finish = (commit: boolean) => {
      const g = dragGeom.current;
      // A gesture that never crossed its slop is a TAP: it selected something and
      // nothing else. `dragMoved` is the gate, not `g` — dragGeom is seeded at
      // pointerdown with the object's own rect, so a tap on an object whose
      // centre already sits inside a container reparented it into that container
      // on the way back up. Nothing had been dragged anywhere; the object simply
      // overlapped a container, and tapping it to select it moved it in the tree
      // (and, on a tablet, tapping is how you select).
      // Only a lone top-level object dropped onto a container reparents into it.
      if (commit && dragMoved.current && drag.mode === "move" && drag.canReparent && !drag.group && g) {
        const cx = g.x + g.w / 2;
        const cy = g.y + g.h / 2;
        const target = findDropContainer(drag.targets, drag.start.config.type === "container", cx, cy);
        const t = target ? drag.targets.find((x) => x.id === target) : null;
        // A top-level object's local geom IS its absolute canvas rect.
        if (t) onReparent(drag.id, t.id, { x: g.x, y: g.y, w: g.w, h: g.h }, t.abs);
      }
      dragGeom.current = null;
      dragMoved.current = false;
      releaseDragCapture();
      setDropTargetId(null);
      setGuides([]);
      setDrag(null);
    };
    const onUp = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== drag.pointerId) return;
      finish(true);
    };
    // A cancelled pointer is the normal way a touch gesture ends badly: iOS takes
    // the pointer for a system edge swipe, the browser decides mid-gesture that it
    // was a scroll, a call comes in. Without this the drag never ends — the object
    // stays "lifted", the next stray pointermove keeps moving it, and the only way
    // out is a reload.
    const onCancel = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== drag.pointerId) return;
      finish(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      // Capture is NOT released here. This cleanup also runs whenever a dependency
      // changes mid-drag (the box is re-measured, the grid is toggled), and
      // dropping capture then would hand the rest of the gesture back to whatever
      // is under the finger. It is released in finish(), and on unmount below.
      // A drag that ends by unmount (route change, undo, the object deleted from
      // under it) never reaches onUp, and a stale guide would hang on the canvas
      // with nothing dragging.
      setGuides([]);
    };
    // releaseDragCapture is a []-dep useCallback, so it never re-runs this.
  }, [drag, boxW, boxH, gridOn, alignOn, canvas, onGeom, onGeomMany, onReparent, setGuides, releaseDragCapture]);

  // The canvas leaving with a pointer still captured on one of its children.
  useEffect(() => releaseDragCapture, [releaseDragCapture]);

  // The canvas leaving mid-marquee. Unbind, do not end: nothing was decided, and
  // the end handler would select into a tree that is gone.
  useEffect(() => () => {
    marqueeGesture.current?.cancel();
    marqueeGesture.current = null;
  }, []);

  function startDrag(e: ReactPointerEvent, o: LayoutObject, mode: "move" | Handle, parentAbs: FracRect, depth: number, cancelPress?: () => void) {
    e.stopPropagation();
    // PRIMARY BUTTON ONLY, and one contact at a time — the same two gates
    // startMarquee has carried since a right-click left a marquee bound to the
    // window. A right-click on an OBJECT had neither: it started a real drag, the
    // context menu swallowed the matching pointerup, and the object then followed
    // the mouse with no button down. A second finger had neither either: its
    // pointerdown replaced the drag state wholesale, so the object jumped to the
    // new contact and the first finger's gesture was orphaned. openContextMenu
    // does its own selecting, so returning here costs the right-click nothing.
    // Middle-click's default action is Chrome/Windows' autoscroll widget, and it
    // is armed by the compatibility mousedown this pointerdown produces — so it
    // has to be prevented BEFORE the button gate returns, or the editor sprouts a
    // scroll compass over the canvas. The right button is left alone on purpose:
    // preventing its default here can suppress the contextmenu event, and the
    // right-click menu is a real feature.
    if (e.button === 1) e.preventDefault();
    if (e.button !== 0 || !e.isPrimary) return;
    if (drag) return;
    e.preventDefault();
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    // Shift/Cmd-click toggles selection only — don't start a drag.
    if (additive) { onSelect(o.id, true); return; }
    // Plain click: keep the selection if this object is already part of a multi-
    // selection (so we drag the whole group); otherwise select just this one.
    const inGroup = selectedIds.has(o.id) && selectedIds.size > 1;
    if (!inGroup) onSelect(o.id, false);
    // Two locks, one decision point. The per-object padlock has always been
    // here; the canvas-wide lock joins it rather than living somewhere else
    // where the two could disagree.
    //
    // Returning here is what makes the handles INERT rather than merely
    // hidden. Hiding them and leaving the drag live is the version of this
    // that looks fixed and is not.
    if (locked) return;
    // Locked objects (and anything inside a locked container) select but never move.
    if (isLockedInTree(objects, o.id)) return;
    // No onCommitStart() here: the undo entry is pushed by the first pointermove
    // that crosses the slop (see the drag effect). A tap is not an edit.
    // Snapshot container drop targets, excluding the dragged object and its own
    // subtree (can't drop a container into itself or its descendant) and any locked
    // container (so nothing can be dropped INTO a locked container either).
    const excluded = new Set<string>();
    const dragged = findById(objects, o.id);
    if (dragged) walkLayoutObjects([dragged], (n) => excluded.add(n.id));
    const targets = dropTargets(objects, excluded);
    dragGeom.current = { x: o.x, y: o.y, w: o.w, h: o.h };
    const group = mode === "move" && depth === 0 && inGroup
      ? objects
          .filter((obj) => selectedIds.has(obj.id) && !isLockedInTree(objects, obj.id))
          .map((obj) => ({ id: obj.id, x: obj.x, y: obj.y, w: obj.w, h: obj.h }))
      : undefined;
    // Alignment targets, in the same walk. Hidden objects are skipped: an
    // invisible thing must not pull a visible one, and the operator would have
    // no way to see why it jumped.
    const movingIds = new Set(excluded);
    group?.forEach((g) => movingIds.add(g.id));
    const siblings: FracRect[] = [];
    forEachWithRect(objects, (n) => {
      if (!movingIds.has(n.o.id) && !n.o.hidden) siblings.push(n.abs);
    });
    // Capture on the element that received the pointerdown — the overlay node for
    // a move, the 9px square for a resize. A finger covers both, so pointermove
    // stops being delivered the instant the contact drifts off the element; with
    // capture the whole sequence keeps coming here until it ends. The id comes
    // from a live pointerdown, so it is always a capturable pointer; the only
    // reason for the guard is an engine (jsdom) that does not implement it.
    const target = e.currentTarget;
    if (typeof target.setPointerCapture === "function") {
      target.setPointerCapture(e.pointerId);
      dragCapture.current = { el: target, pointerId: e.pointerId };
    }
    dragMoved.current = false;
    setDrag({
      id: o.id, mode, start: o, px: e.clientX, py: e.clientY,
      pointerId: e.pointerId, slop: e.pointerType === "mouse" ? 0 : TOUCH_SLOP_PX,
      parentW: parentAbs.w * boxW, parentH: parentAbs.h * boxH,
      parentAbs, canReparent: depth === 0, targets, siblings, group, cancelPress,
    });
  }

  // Rubber-band select: pointerdown on empty canvas (objects stopPropagation, so
  // only the background reaches here) drags a rectangle; on release, select every
  // top-level object it intersects. A plain click (no drag) clears the selection.
  function startMarquee(e: ReactPointerEvent) {
    // PRIMARY BUTTON ONLY. A right-click also fires pointerdown, and the context
    // menu that follows swallows the matching pointerup — so the move/up listeners
    // below stayed bound to the window and the next mouse movement drew a marquee
    // out of nowhere. Same for middle-click and stylus barrel taps.
    //
    // Middle-click still gets its default prevented first: the gate returns
    // before anything else runs, and the default here is Chrome/Windows'
    // autoscroll widget. Same reasoning as startDrag.
    if (e.button === 1) e.preventDefault();
    if (e.button !== 0 || !e.isPrimary) return;
    const box = boxRef.current;
    if (!box) { onSelect(null); return; }
    const rect = box.getBoundingClientRect();
    const x0 = (e.clientX - rect.left) / boxW;
    const y0 = (e.clientY - rect.top) / boxH;

    // Draw mode takes the same gesture and means something else by it. Handled
    // by returning early rather than by threading a flag through the marquee
    // below: the marquee is existing behaviour and this phase does not touch it.
    // Shift-drag on EMPTY canvas draws a new widget's box. Shift is free here:
    // on an object it extends the selection, but there is no selection to extend
    // on bare canvas. No toolbar mode, so nothing is armed and forgotten.
    if (e.shiftKey && onDrawn) {
      let drew = false;
      marqueeGesture.current = bindGesture(box, e.pointerId, {
        move: (ev) => {
          if (!drew) bgTrigger.cancel();
          drew = true;
          setMarquee({ x0, y0, x1: (ev.clientX - rect.left) / boxW, y1: (ev.clientY - rect.top) / boxH });
        },
        end: (ev, cancelled) => {
          marqueeGesture.current = null;
          setMarquee(null);
          // A click that never moved is a click. Opening the picker on it is how a
          // stray click on the canvas turned into an add-widget menu. A cancelled
          // gesture is not a click either — it asks for nothing.
          if (!drew || cancelled) return;
          onDrawn(rectFrom({ x: x0, y: y0 }, {
            x: (ev.clientX - rect.left) / boxW,
            y: (ev.clientY - rect.top) / boxH,
          }));
        },
      });
      return;
    }

    // A finger wobbles; see TOUCH_SLOP_PX. Without a pixel floor here a tap on
    // bare canvas dragged a marquee a few px wide and selected nothing, instead
    // of clearing the selection the way a click does.
    const slop = e.pointerType === "mouse" ? 0 : TOUCH_SLOP_PX;
    const downX = e.clientX;
    const downY = e.clientY;
    let moved = false;
    marqueeGesture.current = bindGesture(box, e.pointerId, {
      move: (ev) => {
        const x1 = (ev.clientX - rect.left) / boxW;
        const y1 = (ev.clientY - rect.top) / boxH;
        if (
          !moved &&
          (Math.abs(x1 - x0) > 0.004 || Math.abs(y1 - y0) > 0.004) &&
          Math.hypot(ev.clientX - downX, ev.clientY - downY) > slop
        ) {
          moved = true;
          bgTrigger.cancel();
        }
        setMarquee({ x0, y0, x1, y1 });
      },
      end: (ev, cancelled) => {
        marqueeGesture.current = null;
        setMarquee(null);
        // A cancelled marquee selects nothing new — and does not clear the
        // selection either. The operator never finished asking for anything.
        if (cancelled) return;
        if (!moved) { onSelect(null); return; }
        const x1 = (ev.clientX - rect.left) / boxW;
        const y1 = (ev.clientY - rect.top) / boxH;
        const rx0 = Math.min(x0, x1), rx1 = Math.max(x0, x1);
        const ry0 = Math.min(y0, y1), ry1 = Math.max(y0, y1);
        const hits = objects
          .filter((o) => o.x < rx1 && o.x + o.w > rx0 && o.y < ry1 && o.y + o.h > ry0)
          .map((o) => o.id);
        onMarqueeSelect(hits, ev.shiftKey);
      },
    });
  }

  const sorted = [...objects].sort((a, b) => a.z - b.z);
  // Editor canvas is never interactive — live-control objects render as static
  // previews here so editing can't fire real PCO commands.
  const fullCtx: LayoutRenderCtx = { ...ctx, H: canvas.height, ndiSource, interactive: false, editing: true };

  // The grid lives INSIDE the content layer (see below) so it shares the object's
  // EXACT box + transform: drawn once in fixed design-space px, with only the
  // transform scale changing on resize (GPU composited, no per-frame reflow) —
  // and Safari can't rasterize the grid on a different pixel grid than the
  // objects. The old sibling boxW×boxH layer used CSS background tiling in screen
  // px while objects were transform-scaled, so the two diverged in Safari
  // (objects off the grid) and jittered while resizing. Cells are SQUARE (same px
  // on both axes) so lines match the snap step exactly.
  const contentCell = canvas.width / GRID;
  // Keep lines ~1px on screen after the transform scales the layer down.
  const gridLine = scale <= 0 ? 1 : 1 / scale;
  const gridLayer: CSSProperties = {
    position: "absolute",
    top: 0,
    left: 0,
    width: canvas.width,
    height: canvas.height,
    pointerEvents: "none",
    backgroundImage:
      `linear-gradient(rgba(255,255,255,0.06) ${gridLine}px, transparent ${gridLine}px), linear-gradient(90deg, rgba(255,255,255,0.06) ${gridLine}px, transparent ${gridLine}px)`,
    backgroundSize: `${contentCell}px ${contentCell}px`,
  };

  return (
    <div ref={setWrap} className="relative w-full h-full flex items-start justify-center select-none">
      {boxW > 0 && boxH > 0 && (
        <div
          ref={(el) => {
            boxRef.current = el;
            if (boxElRef) boxElRef.current = el;
          }}
          // kiosk-surface, the same class LayoutRenderer puts on the live
          // container. NOT decoration: the class is what re-declares --color-fg
          // and friends to the kiosk's white foregrounds, and a canvas that
          // painted `var(--kiosk-bg)` without it left every widget resolving the
          // APP's tokens. In light mode that is #161b22 text on #0a0a0a —
          // measured in a browser at 1.05–1.14:1 on thirty of the forty-eight
          // object types that draw text, which is invisible. Setting --su-* here
          // would not work; see the rule in styles.css for why the class has to
          // carry the Tailwind variables itself.
          data-editor-canvas=""
          className="relative overflow-hidden rounded-xl kiosk-surface"
          style={{
            width: boxW,
            height: boxH,
            // The single most important line for using this on a tablet. Without
            // it Safari watches the first few pixels of every gesture and decides
            // they were a scroll or a pinch, takes the pointer, and the object
            // stops following the finger a moment after it started. Only while
            // interactive: a read-only preview is a thing you scroll past.
            touchAction: interactive ? "none" : undefined,
            // A press-and-hold on iOS otherwise raises the copy/share callout over
            // whatever is being dragged, and a drag across the canvas selects the
            // text inside the widgets it passes.
            WebkitUserSelect: "none",
            userSelect: "none",
            WebkitTouchCallout: "none",
            // Frame drawn as an INSET shadow, not a border: a real border + the
            // global border-box sizing would shrink the padding box, so the
            // `inset-0` overlay (selection boxes + resize handles) would sit in a
            // box 2px narrower than the grid/content layers and drift off the grid
            // toward the right/bottom. An inset shadow frames it without changing
            // the box, so overlay, grid, and content share one coordinate space.
            boxShadow: "inset 0 0 0 1px var(--gray-a4)",
            // ONLY a background the operator actually chose. Default and legacy
            // canvases fall through to .kiosk-surface, which is on this same
            // element and already paints var(--kiosk-bg) — so the token has one
            // source rather than a class and an inline copy that can drift.
            background:
              canvas.background != null &&
              !["#000", "#000000", "#080810", "#0a0a0a"].includes(canvas.background)
                ? canvas.background
                : undefined,
            ...(interactive ? bgTrigger.style : undefined),
          }}
          onPointerDown={interactive ? (e) => { bgTrigger.onPointerDown(e); startMarquee(e); } : undefined}
          onPointerMove={interactive ? bgTrigger.onPointerMove : undefined}
          onPointerUp={interactive ? bgTrigger.onPointerUp : undefined}
          onPointerCancel={interactive ? bgTrigger.onPointerCancel : undefined}
          onClickCapture={interactive ? bgTrigger.onClickCapture : undefined}
          onContextMenu={interactive && onContextMenu ? onContextMenu : undefined}
          // Palette drops. dragover must preventDefault or the browser refuses
          // the drop entirely. Nothing else about the canvas changes: pointer
          // drags, resizing and marquee selection are untouched.
          onDragOver={interactive && onDropType ? (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } : undefined}
          onDrop={interactive && onDropType ? (e) => {
            e.preventDefault();
            const r = e.currentTarget.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return;
            onDropType({ x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height });
          } : undefined}
        >
          {/* Content layer (visual only): design dimensions, scaled. Objects sit
              at percentages of it, so this is the same geometry a responsive
              layout had when it was drawn into the live box — and the pixels
              everything is sized in are now the ones the display will use. The
              grid is the first child so it shares this layer's exact box +
              transform, and objects can never drift off it, in any browser. */}
          <div
            style={{
              width: canvas.width, height: canvas.height,
              transform: `scale(${scale})`, transformOrigin: "top left",
              position: "absolute", top: 0, left: 0, pointerEvents: "none",
            }}
          >
            <VisualScale scale={scale}>
              {gridOn && <div style={gridLayer} />}
              {sorted.map((o) => (
                <EditorObject key={o.id} o={o} ctx={fullCtx} />
              ))}
            </VisualScale>
          </div>

          {/* Interaction overlay (rendered px) — edit mode only. Recursive so a
              container's children are individually selectable/draggable; the
              overlay is unclipped so name-tags and handles stay visible. MUST use
              the same explicit boxW×boxH as the grid + content layers (NOT
              `inset-0`): if the outer box is ever flex-shrunk below boxW, inset-0
              would fill the shrunk box and the overlay would scale differently
              from the grid/content, so selection boxes + handles would drift off
              the grid. */}
          {interactive && (
            <div style={{ position: "absolute", top: 0, left: 0, width: boxW, height: boxH }}>
              {/* Alignment guides. In the overlay, which shares the grid and
                  content layers' explicit box, so a guide sits exactly on the
                  edge it claims to mark. */}
              <AlignmentGuides guides={guides} />
              {/* Live drop-target highlight: the container the dragged object would
                  land in, drawn behind the selection boxes. */}
              {dropTargetId && drag && (() => {
                const t = drag.targets.find((x) => x.id === dropTargetId);
                if (!t) return null;
                return (
                  <div
                    style={{
                      position: "absolute",
                      left: `${t.abs.x * 100}%`, top: `${t.abs.y * 100}%`,
                      width: `${t.abs.w * 100}%`, height: `${t.abs.h * 100}%`,
                      borderRadius: 6, pointerEvents: "none",
                      outline: "2px dashed var(--green-9)", outlineOffset: -2,
                      background: "rgba(45,212,150,0.12)",
                    }}
                  />
                );
              })()}
              {sorted.map((o) => (
                <OverlayNode
                  key={o.id}
                  o={o}
                  parentAbs={CANVAS_FRAC}
                  depth={0}
                  selectedId={selectedId}
                  selectedIds={selectedIds}
                  draggingId={drag?.id ?? null}
                  onStart={startDrag}
                  onContextMenu={onContextMenu}
                  canvasLocked={locked}
                  boxW={boxW}
                  boxH={boxH}
                />
              ))}
            </div>
          )}
          {interactive && marquee && (
            <div
              style={{
                position: "absolute",
                left: `${Math.min(marquee.x0, marquee.x1) * 100}%`,
                top: `${Math.min(marquee.y0, marquee.y1) * 100}%`,
                width: `${Math.abs(marquee.x1 - marquee.x0) * 100}%`,
                height: `${Math.abs(marquee.y1 - marquee.y0) * 100}%`,
                border: "1px solid #3b82f6",
                background: "rgba(59,130,246,0.12)",
                pointerEvents: "none",
                zIndex: 20,
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}

// ── small inspector row helpers ──────────────────────────────────────────────

export function LayoutEditor({
  view,
  templates,
  templatesRead,
  onSave,
  onSaveTemplate,
  onUpdateTemplate,
  onDeleteTemplate,
  startEditing = false,
  onExit,
  onServerBound,
}: {
  view: View;
  templates: LayoutTemplate[];
  /** How reading `templates` is going: an empty list whose read failed is said, not hidden. */
  templatesRead?: ListRead;
  /** Tells the operator, and logs, when it fails, then rejects: the Save pill reports nothing itself. */
  onSave: (layout: LayoutDTO) => Promise<void>;
  /** Resolves false when the save failed (already told): the dialog stays open on the name. */
  onSaveTemplate: (name: string, layout: LayoutDTO) => Promise<boolean | void>;
  onUpdateTemplate: (id: string, patch: { name?: string; layout?: LayoutDTO }) => Promise<void>;
  /** Open straight into editing, for callers that arrived to edit. */
  startEditing?: boolean;
  /**
   * Leaving edit mode, for a caller that mounted this editor INSTEAD of its own
   * content — a console, which is a live page in its own right.
   *
   * Without it, "Done" only put this component into its own preview, and the
   * caller went on rendering an editor: the console came back framed, with an
   * "Edit layout" button where its own quiet "Edit" had been, and no way back to
   * the live page short of navigating away. A caller whose page IS this editor
   * (the view detail panel) passes nothing and keeps the preview.
   */
  onExit?: () => void;
  onDeleteTemplate: (id: string) => Promise<void>;
  /** The server moved the layout's revision by binding a Button this editor picked for. */
  onServerBound?: (layoutRev: number) => void;
}) {
  const data = useLayoutData();
  const templatesFailed = templatesRead && listFailed(templatesRead) ? templatesRead : null;
  // background: null → inherits the shared kiosk surface (matches every other view).
  const initial = view.layout ?? { version: 1 as const, canvas: { width: 1920, height: 1080, background: null }, objects: [] };
  const [canvas, setCanvas] = useState<LayoutCanvas>(initial.canvas);
  const [objects, setObjects] = useState<LayoutObject[]>(initial.objects);
  // Joined by every Button's Presses control, the selected one and any with a write still out:
  // what Save waits on before it reads the layout.
  const [pressSettles] = useState(() => new PressSettles());
  // Multi-selection is the source of truth; `selectedId` is the single primary
  // (for the inspector + resize handles) and is null unless exactly one is picked.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(initial.objects[0] ? [initial.objects[0].id] : []),
  );
  const selectedId = selectedIds.size === 1 ? [...selectedIds][0] : null;
  // Select an object; additive (shift/ctrl/cmd) toggles it in/out of the selection.
  function selectObject(id: string | null, additive = false) {
    if (id === null) {
      setSelectedIds(new Set());
      return;
    }
    setSelectedIds((prev) => {
      if (!additive) return new Set([id]);
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  // Select several objects at once (marquee). Additive (shift) keeps the current set.
  function selectMany(ids: string[], additive: boolean) {
    setSelectedIds((prev) => {
      if (!additive) return new Set(ids);
      const next = new Set(prev);
      ids.forEach((id) => next.add(id));
      return next;
    });
  }
  // In-editor clipboard for Cmd/Ctrl-C / -V (stores fresh-id clones).
  const clipboard = useRef<LayoutObject[]>([]);
  // Right-click menu: where it opened, and which object was under the cursor.
  // Items are captured when the menu OPENS, not rebuilt on render: they depend on
  // the clipboard, which is a ref, and a menu should describe the moment it was
  // summoned rather than quietly re-deciding underneath the cursor.
  const { menu, open: openMenu, close: closeMenu } = useContextMenuState();
  // Layers-panel drag-to-reorder: where the dragged row would land — a row and
  // which SIDE of it, not just which row. Highlighting the row itself could not
  // say whether the drop lands above or below it, and the old "always insert
  // before the target" rule left the top of the list unreachable: you had to drop
  // below the second row and then drag the former top one down past it.
  const [dragLayerOver, setDragLayerOver] = useState<{ id: string; edge: "above" | "below" } | null>(null);
  // An Undo step holds everything Undo puts back: a starter replaces the canvas with the
  // objects, and a canvas edit is an edit like any other.
  const [history, setHistory] = useState<{ objects: LayoutObject[]; canvas: LayoutCanvas }[]>([]);
  const [dirty, setDirty] = useState(false);
  // Once this editor's save is back in the view (its revision past the one the
  // save started from), a slots widget sent as "Define here" or "Embed a view"
  // takes the board the server pointed it at (see slots-grid-source.ts). Keyed
  // on the revision so the layout from BEFORE the save is never adopted.
  const [adoptAfterRev, setAdoptAfterRev] = useState<number | null>(null);
  if (adoptAfterRev !== null && !dirty && view.layout && (view.layoutRev ?? 0) > adoptAfterRev) {
    setAdoptAfterRev(null);
    const adopted = adoptSavedGridPointers(objects, view.layout.objects);
    if (adopted !== objects) setObjects(adopted);
  }
  // The effective fit, not just the stored one: a console with nothing set is
  // responsive, and a toolbar showing "Letterbox" selected would tell the
  // operator the opposite of what they see.
  const effectiveFit = fitFor(view, canvas.fit);
  const [gridOn, setGridOn] = useState(true);
  // On by default: lining an object up with its neighbours is the common case,
  // and Alt suppresses it for the drag where it is not.
  const [alignOn, setAlignOn] = useState(true);
  // Unlocked by default: an editor that does nothing on the first drag is a
  // puzzle. Per session rather than per view - it is about how you are working
  // right now, not a property of the layout.
  const [layoutLocked, setLayoutLocked] = useState(false);
  // Inspector width, dragged from its left edge and remembered. Same hook the
  // sidebar uses, so there is one resize implementation rather than two that
  // drift apart.
  const {
    width: inspectorWidth,
    dragging: inspectorDragging,
    startResize: startInspectorResize,
    reset: resetInspectorWidth,
  } = useInspectorWidth();
  // A drawn box waiting to be told what it is. Null when nothing is pending —
  // and dismissing the picker clears it WITHOUT creating anything, so a
  // cancelled draw costs neither an object nor an undo step.
  const [pendingRect, setPendingRect] = useState<FracRect | null>(null);
  // The widget shelf under the canvas. Open by default and remembered per
  // browser once folded. "Add object" and Cmd/Ctrl+F both unfold it and put the
  // cursor in its search: the signal is a counter because the SAME request
  // twice in a row must still focus the box.
  const [shelfFolded, setShelfFolded] = useState(() => readShelfFolded());
  const [shelfFocusSignal, setShelfFocusSignal] = useState(0);
  const shelfSearchRef = useRef<HTMLInputElement | null>(null);
  const changeShelfFolded = useCallback((folded: boolean) => {
    setShelfFolded(folded);
    writeShelfFolded(folded);
  }, []);
  const openShelfSearch = useCallback(() => {
    setShelfFolded(false);
    writeShelfFolded(false);
    setShelfFocusSignal((n) => n + 1);
  }, []);
  // The type mid-drag from the palette. A ref as well as state: the drop
  // handler runs from a DOM event and would otherwise read a stale closure.
  const paletteDragType = useRef<LayoutObjectType | null>(null);
  // The rendered canvas box, for the palette's TOUCH drag, which ends at a client
  // point rather than at a drop event that already knows its own target.
  const canvasBoxRef = useRef<HTMLDivElement | null>(null);
  const [saving, setSaving] = useState(false);
  const [tplName, setTplName] = useState("");
  // Rendered canvas box size (reported by EditorCanvas) — so the Snap actions use
  // the same grid aspect the canvas actually draws (matters in fill mode).
  const [editorBox, setEditorBox] = useState({ w: 0, h: 0 });
  const handleBoxSize = useCallback(
    (w: number, h: number) => setEditorBox((prev) => (prev.w === w && prev.h === h ? prev : { w, h })),
    [],
  );
  // View-only by default: a custom view opens as a clean preview until "Edit" is
  // clicked, so a stray drag on a live display's layout can't mutate it.
  // Starts in preview unless the caller arrived specifically to edit. Reaching
  // this from a screen's "Edit layout" and then having to press "Edit layout"
  // again is the same button twice for one intent.
  const [isEditing, setIsEditing] = useState(startEditing);
  const [confirmLeave, setConfirmLeave] = useState(false);

  // Navigating away with unsaved work — the rail, a link, the browser's own Back
  // button. Leaving EDIT MODE already asked; this did not, and a layout could be
  // lost by pressing Back out of habit.
  //
  // enableBeforeUnload covers closing the tab as well, which no in-app dialog
  // can: the browser's own prompt is the only thing that fires there.
  const leaveBlocker = useBlocker({
    shouldBlockFn: () => dirty,
    enableBeforeUnload: () => dirty,
    withResolver: true,
  });
  // Reusable object/container groups (loaded from the global library).
  const savedGroups = useSavedGroups();
  const [groupDlgOpen, setGroupDlgOpen] = useState(false);
  const [groupName, setGroupName] = useState("");

  // Which integrations are set up — drives the add-object palette's setup-aware
  // dimming. Reflects "configured" (creds/config saved), NOT the live connection,
  // so a set-up-but-disconnected integration's objects stay available.
  const configuredIntegrations = useConfiguredIntegrations();
  // Opt-in: hide palette objects whose integration isn't set up (default off).
  const [hideUnconfigured, setHideUnconfigured] = useState(() => readHideUnconfigured());

  // The palette and the right-click menu's "Add object" submenu offer the SAME
  // set, filtered by the same rule. Two lists that could disagree about which
  // objects exist is how an operator finds a widget in one place and not the
  // other.
  /**
   * Does this editor offer that type at all?
   *
   * ONE predicate, because the palette and the right-click "Add object" submenu
   * are the same set — the comment above the submenu already says two lists that
   * could disagree is how an operator finds a widget in one place and not the
   * other, and they each carried their own copy of this filter, so the first
   * rule below would have gone into one of them and not the other.
   *
   * A Home card whose wall twin exists is not offered here; the twin is. Six of
   * them. The streaming three stay — they ARE the wall widget for Resi and
   * YouTube and there is no other — and the five with no wall equivalent stay,
   * because hiding those would remove the reading rather than relocate it.
   */
  const offersType = useCallback(
    (t: LayoutObjectType) => {
      if (SUPERSEDED_ON_WALL.has(t)) return false;
      const need = objectIntegration(t);
      return !(hideUnconfigured && need && !configuredIntegrations.has(need.id));
    },
    [hideUnconfigured, configuredIntegrations],
  );

  const paletteTypes = PALETTE_GROUPS.flatMap((g) => g.types.filter(offersType));
  // Dimmed, not hidden: the object works, its data source just is not set up yet.
  const dimmedTypes = new Set(
    paletteTypes.filter((t) => {
      const need = objectIntegration(t);
      return !!need && !configuredIntegrations.has(need.id);
    }),
  );
  const toggleHideUnconfigured = useCallback(() => {
    setHideUnconfigured((v) => {
      const next = !v;
      writeHideUnconfigured(next);
      return next;
    });
  }, []);

  // Size the canvas to its own aspect-ratio height, derived from the canvas cell's
  // WIDTH (capped at the viewport). This gives the canvas a definite height — so it
  // can't collapse inside the Radix ScrollArea (whose content-sized wrapper breaks
  // `h-full`) and can't jump when a taller inspector grows the row — while keeping
  // the row only as tall as the preview, so anything below it (the inline mic-slots
  // editor) sits right underneath instead of after a viewport-tall gap. Width/top
  // don't depend on the height we set, so this isn't circular.
  const canvasCellRef = useRef<HTMLDivElement>(null);
  const [canvasH, setCanvasH] = useState<number | null>(null);
  // Which shape the canvas cell is showing. Design is the editor; the others are
  // read-only renders of another viewport (see preview-shape.tsx).
  const [previewShape, setPreviewShape] = useState<PreviewShape>(PREVIEW_SHAPES[0]);
  // The cell's own rendered size, so a preview can scale itself to fit. Measured
  // rather than derived: at a non-design shape the cell's height comes from the
  // DESIGN aspect, which tells a phone preview nothing about the room it has.
  const [previewAvail, setPreviewAvail] = useState({ w: 0, h: 0 });
  // Available height from the canvas/panel row's top to the viewport bottom — the
  // inspector panel is capped to this so it scrolls INTERNALLY (see the side panel
  // below) instead of growing the editor and scrolling the preview out of view.
  const [availH, setAvailH] = useState<number | null>(null);
  useEffect(() => {
    const el = canvasCellRef.current;
    if (!el) return;
    const aspect = canvas.width / canvas.height;
    const measure = () => {
      const width = el.clientWidth;
      const top = el.getBoundingClientRect().top;
      const maxH = Math.max(240, window.innerHeight - top - 16);
      const fit = width > 0 ? width / aspect : maxH;
      // Only clamp to the viewport while editing — there the inline slots editor
      // must sit right below the canvas. When just viewing, fill the width like
      // the read-only ViewPreview so a custom preview isn't shrunk vs other kinds.
      const cap = isEditing ? maxH : Infinity;
      // Aspect-derived in BOTH fit modes. Fill mode used to take the full
      // available height, which gave the preview a shape the design never has —
      // see the box sizing above for why that made the preview disagree with the
      // display about what fits on screen.
      setCanvasH(Math.round(Math.min(fit, cap)));
      setPreviewAvail({ w: width, h: Math.round(Math.min(fit, cap)) });
      // A touch shorter than the raw available height so the section's own bottom
      // padding doesn't tip the page into a few px of scroll.
      setAvailH(Math.max(240, Math.round(maxH) - 12));
    };
    measure();
    window.addEventListener("resize", measure);
    // Observe the row (parent) for width changes; not `el` itself (we set its height).
    const stop = el.parentElement ? observeResize(el.parentElement, measure) : undefined;
    return () => { window.removeEventListener("resize", measure); stop?.(); };
  }, [isEditing, canvas.width, canvas.height, canvas.fit]);

  const currentLayout = (): LayoutDTO => ({ version: 1, canvas, objects });

  function discardChanges() {
    setObjects(initial.objects);
    setCanvas(initial.canvas);
    setSelectedIds(new Set(initial.objects[0] ? [initial.objects[0].id] : []));
    setHistory([]);
    setDirty(false);
  }

  // Every way out of edit mode goes through here, so a caller that replaces its
  // own content with this editor is told every time — including from the unsaved
  // dialog, which is the exit an operator with real work in hand actually takes.
  function exitEditing() {
    setIsEditing(false);
    onExit?.();
  }

  // Leaving edit mode: confirm if there are unsaved changes, else just exit.
  function leaveEditMode() {
    if (dirty) setConfirmLeave(true);
    else exitEditing();
  }
  function replaceLayout(next: LayoutObject[], nextCanvas?: LayoutCanvas) {
    pushHistory();
    if (nextCanvas) setCanvas(nextCanvas);
    setObjects(next);
    setSelectedIds(new Set());
  }
  function loadTemplate(t: LayoutTemplate) {
    replaceLayout(t.layout.objects.map((o) => cloneWithFreshIds(o, uid)));
  }
  // Clear to an empty canvas. Blank is the default for a new custom view; this is
  // the explicit way back to it (templates are optional, not a required start).
  function startFromBlank() {
    replaceLayout([]);
  }
  // Replace the layout with the built-in dashboard starter (editable nested tiles).
  function startFromDashboard() {
    replaceLayout(dashboardTemplate());
  }
  // Replace the layout with the built-in "Confidence Monitor" starter (the stage
  // mockup: CURRENT hero + huge countdown on the left, NEXT card + 2×2 tiles right).
  function startFromConfidenceMonitor() {
    replaceLayout(confidenceMonitorTemplate());
  }
  // Replace the layout and canvas with one of the three Ultritouch strip
  // starters: unlike the other starters, the panel's canvas is part of what
  // "starting from" this template means — a strip laid out on the wrong
  // canvas is not this starter, it is a stack of unreadable labels.
  function startFromUltritouch(model: UltritouchModel) {
    replaceLayout(ultritouchTemplate(model), ultritouchCanvas(model));
  }

  // Snap EVERY object (position + size, recursively) onto the grid in one click —
  // for cleaning up existing layouts whose objects predate grid snapping. Locked
  // objects/subtrees are left untouched.
  function snapAllToGrid() {
    const { xUnit, yUnit } = gridUnits(editorBox.w || canvas.width, editorBox.h || canvas.height);
    const snapNode = (o: LayoutObject, parentAbs: FracRect, ancestorLocked: boolean): LayoutObject => {
      if (ancestorLocked || o.locked) return o; // respect locks
      const abs = composeRect(parentAbs, { x: o.x, y: o.y, w: o.w, h: o.h });
      const snappedAbs = {
        x: snapTo(abs.x, xUnit),
        y: snapTo(abs.y, yUnit),
        w: Math.max(xUnit, snapTo(abs.w, xUnit)),
        h: Math.max(yUnit, snapTo(abs.h, yUnit)),
      };
      const local = localizeRect(parentAbs, snappedAbs);
      return {
        ...o,
        x: local.x, y: local.y, w: local.w, h: local.h,
        children: o.children?.map((c) => snapNode(c, snappedAbs, false)),
      };
    };
    pushHistory();
    setObjects((prev) => prev.map((o) => snapNode(o, CANVAS_FRAC, false)));
    setDirty(true);
  }

  // ── Reusable groups (save the selected container; insert a saved group) ──
  async function saveSelectedAsGroup() {
    const sel = findById(objects, selectedId);
    if (!sel) return;
    try {
      const list = await invoke<LayoutGroup[]>("layoutGroups:save", { name: groupName.trim() || "Group", object: sel });
      savedGroups.replace(list);
    } catch (err) {
      // The name dialog stays open on a failed save — closing it read as
      // saved while the library gained nothing, with nothing on /log to say
      // why. The sibling READ (saved-groups.tsx) already surfaces a failure
      // this way; the two writes beside it, edited in the same release,
      // still swallowed theirs.
      toast.error(`Couldn't save the group: ${errorMessage(err)}`);
      logToServer("layout-editor", `couldn't save a group: ${errorMessage(err)}`);
      return;
    }
    setGroupDlgOpen(false);
    setGroupName("");
  }
  async function deleteGroup(id: string) {
    try {
      const list = await invoke<LayoutGroup[]>("layoutGroups:delete", { id });
      savedGroups.replace(list);
    } catch (err) {
      toast.error(`Couldn't delete the group: ${errorMessage(err)}`);
      logToServer("layout-editor", `couldn't delete a group: ${errorMessage(err)}`);
    }
  }
  function insertGroup(g: LayoutGroup) {
    pushHistory();
    const copy = { ...cloneWithFreshIds(g.object, uid), z: zTop + 1 };
    setObjects((prev) => [...prev, copy]);
    setSelectedIds(new Set([copy.id]));
    setDirty(true);
  }

  const selected = findById(objects, selectedId);
  // Max z among the TOP-LEVEL scope (for adding/duplicating top-level objects).
  const zTop = objects.reduce((m, o) => Math.max(m, o.z), 0);

  // Absolute (canvas-space) rect of the selected object's PARENT — the canvas for
  // a top-level object, or the containing container's box for a nested child. Used
  // to show position/size in parent-relative px and to reparent the child out.
  let selParentAbs: FracRect = { x: 0, y: 0, w: 1, h: 1 };
  const selDepth = selected ? depthOf(objects, selected.id) : 0;
  if (selected && selDepth > 0) {
    const parent = getParentOf(objects, selected.id);
    if (parent) selParentAbs = absRectOf(objects, parent.id) ?? selParentAbs;
  }

  // The snapshot is read when pushHistory is CALLED, not when the callback was made: an
  // async caller (a Button pick, an image upload, Fit box to file) holds the pushHistory
  // of the click and would otherwise push the layout as it was then, over edits made since.
  const objectsNow = useLatestRef(objects);
  const canvasNow = useLatestRef(canvas);
  const pushHistory = useCallback(() => {
    const step = { objects: objectsNow.current, canvas: canvasNow.current };
    setHistory((h) => [...h.slice(-49), step]);
    setDirty(true);
    return step;
  }, [objectsNow, canvasNow]);
  // One Undo step for a run of changes to one field. Each keystroke in a label and each
  // tick of a held stepper is a change, and a step apiece pushed every earlier edit off
  // the 50-step history. The run ends when another field changes, a second passes with
  // no change, or anything else takes the top of the history (another step, Undo, a save).
  const historyNow = useLatestRef(history);
  const historyRun = useRef<{ field: string; step: unknown; at: number } | null>(null);
  const pushHistoryFor = useCallback((field: string) => {
    const now = Date.now();
    const run = historyRun.current;
    if (run && run.field === field && now - run.at < 1000 && historyNow.current.at(-1) === run.step) {
      run.at = now;
      setDirty(true);
      return;
    }
    historyRun.current = { field, step: pushHistory(), at: now };
  }, [pushHistory, historyNow]);

  function update(id: string, patch: Partial<LayoutObject>) {
    setObjects((prev) => mapById(prev, id, (o) => ({ ...o, ...patch })));
  }
  function updateStyle(id: string, patch: Partial<LayoutStyle>) {
    setObjects((prev) => mapById(prev, id, (o) => ({ ...o, style: { ...o.style, ...patch } })));
  }
  /**
   * Put an object's look back to the default for its type.
   *
   * REPLACES the style rather than patching it — every other style edit is a
   * merge, and a merge cannot clear a field, so "reset" via onStyle would leave
   * behind exactly the hand-tuning it was meant to undo.
   *
   * Style only. Geometry, configuration and the responsive settings are the
   * operator's separate decisions and are not this button's business.
   */
  function resetLook(id: string) {
    setObjects((prev) => mapById(prev, id, (o) => ({ ...o, style: defaultStyleFor(displayType(o.config), { hostDrawsFrame: view.id === HOME_VIEW_ID }) })));
  }
  /**
   * A pick's command, which the server has also bound in the stored layout. Not an edit of
   * this draft (nothing to mark unsaved, no Undo step): every snapshot takes it, so an Undo
   * cannot put the old command back and have the next Save unbind the Button.
   */
  function bindButton(id: string, cue: string | null, layoutRev: number | undefined) {
    if (cue !== null) {
      const bind = (list: LayoutObject[]) => mapById(list, id, (o) => ({ ...o, config: { ...o.config, cue } as LayoutObjectConfig }));
      setObjects(bind);
      setHistory((h) => h.map((e) => ({ ...e, objects: bind(e.objects) })));
    }
    if (layoutRev !== undefined) onServerBound?.(layoutRev);
  }
  function updateConfig(id: string, config: LayoutObjectConfig) {
    // A retired timer is written as a Timer, with the Home slot it held pinned.
    setObjects((prev) => mapById(prev, id, (o) => ({ ...readTimerObject(o, view.id === HOME_VIEW_ID), config })));
  }
  // Geometry for several objects at once (group move) — one state update.
  const onGeomMany = useCallback((updates: { id: string; geom: Pick<LayoutObject, "x" | "y" | "w" | "h"> }[]) => {
    setObjects((prev) => updates.reduce((tree, u) => mapById(tree, u.id, (o) => ({ ...o, ...u.geom })), prev));
    setDirty(true);
  }, []);
  // Geometry updates during a drag don't each push history (startDrag already did).
  const onGeom = useCallback((id: string, geom: Pick<LayoutObject, "x" | "y" | "w" | "h">) => onGeomMany([{ id, geom }]), [onGeomMany]);

  /**
   * A widget dropped from the palette, at a point in canvas fractions.
   *
   * Deliberately NOT routed through addObject: that function places at a fixed
   * default spot and, when a container is selected, nests into it. A drop says
   * where it goes, and nesting follows the pointer rather than the selection —
   * dropping onto a container puts it in that container, dropping on open canvas
   * does not, regardless of what happened to be selected.
   */
  function dropObject(type: LayoutObjectType, point: { x: number; y: number }) {
    const isContainer = type === "container";
    const abs = rectForDrop(point, defaultSizeFor(type));

    // Which container, if any, is under the drop point. Same rule the drag path
    // uses, so dropping and dragging agree about where things land.
    const targets = dropTargets(objects);
    const intoId = findDropContainer(targets, isContainer, point.x, point.y);
    const into = intoId ? targets.find((t) => t.id === intoId) : null;

    pushHistory();
    const geom = into ? localiseToParent(abs, into.abs) : abs;
    const o = makeObject(type, zTop + 1, geom, view.id === HOME_VIEW_ID);
    if (into) {
      setObjects((prev) => insertChild(prev, into.id, o));
    } else {
      setObjects((prev) => [...prev, o]);
    }
    setSelectedIds(new Set([o.id]));
    setDirty(true);
  }

  /**
   * The same drop, from a client point.
   *
   * The HTML5 path gets its rect off the drop event's currentTarget. A finger
   * drag has no drop event, so the canvas box is read from the ref and the point
   * converted here — then into dropObject, so both routes place, size and nest a
   * widget identically. Releasing outside the canvas places nothing: a drag
   * abandoned back over the palette should not dump a widget in the corner.
   */
  function dropObjectAtClient(type: LayoutObjectType, clientX: number, clientY: number) {
    const el = canvasBoxRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    if (clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom) return;
    dropObject(type, { x: (clientX - r.left) / r.width, y: (clientY - r.top) / r.height });
  }

  function addObject(type: LayoutObjectType) {
    pushHistory();
    // If a container is selected (and nesting stays within the depth cap), add the
    // new object INTO it; otherwise add at the top level.
    const intoId = selected && selected.config.type === "container" ? selected.id : null;
    const targetDepth = intoId ? depthOf(objects, intoId) + 1 : 0;
    const canNest =
      intoId != null && targetDepth <= MAX_DEPTH && !(type === "container" && targetDepth >= MAX_DEPTH);
    if (canNest && intoId) {
      const siblingMaxZ = (selected?.children ?? []).reduce((m, o) => Math.max(m, o.z), 0);
      // Default a new child inside the container's local space (see nestedGeometry).
      const geom = nestedGeometry(type, absRectOf(objects, intoId) ?? CANVAS_FRAC);
      const child = makeObject(type, siblingMaxZ + 1, geom, view.id === HOME_VIEW_ID);
      setObjects((prev) => insertChild(prev, intoId, child));
      setSelectedIds(new Set([child.id]));
    } else {
      const o = makeObject(type, zTop + 1, undefined, view.id === HOME_VIEW_ID);
      // Snap a new top-level object onto the square grid so its edges land on lines.
      const sn = snapRectToGrid({ x: o.x, y: o.y, w: o.w, h: o.h }, CANVAS_FRAC, editorBox.w || canvas.width, editorBox.h || canvas.height, true);
      setObjects((prev) => [...prev, { ...o, ...sn }]);
      setSelectedIds(new Set([o.id]));
    }
  }
  /** Snap the selected object's existing position + size onto the grid. */
  function snapObjectToGrid(id: string) {
    const o = findById(objects, id);
    if (!o) return;
    const p = getParentOf(objects, id);
    const pAbs = (p && absRectOf(objects, p.id)) ?? CANVAS_FRAC;
    const sn = snapRectToGrid({ x: o.x, y: o.y, w: o.w, h: o.h }, pAbs, editorBox.w || canvas.width, editorBox.h || canvas.height, true);
    pushHistory();
    update(id, sn);
  }
  // Clone the given objects (fresh ids, offset) into a working tree; returns the
  // new tree + the fresh ids. Preserves each object's parent when duplicating.
  function cloneInto(tree: LayoutObject[], srcs: LayoutObject[], keepParent: boolean): { tree: LayoutObject[]; ids: Set<string> } {
    let out = tree;
    const ids = new Set<string>();
    for (const s of srcs) {
      const siblings = keepParent ? getSiblings(out, s.id) : out;
      const z = siblings.reduce((m, o) => Math.max(m, o.z), 0) + 1;
      const copy: LayoutObject = {
        ...cloneWithFreshIds(s, uid),
        x: clamp(s.x + 0.03, 0, 1 - s.w),
        y: clamp(s.y + 0.03, 0, 1 - s.h),
        z,
      };
      const parent = keepParent ? getParentOf(out, s.id) : null;
      out = parent ? insertChild(out, parent.id, copy) : [...out, copy];
      ids.add(copy.id);
    }
    return { tree: out, ids };
  }
  // Bulk actions. The *Ids forms take the selection explicitly, because the
  // right-click menu decides what it is acting on BEFORE setSelectedIds has
  // landed — reading state there would act on the previous selection.
  const pick = (selection: Set<string>) => [...selection].map((id) => findById(objects, id)).filter((o): o is LayoutObject => !!o);
  function removeIds(selection: Set<string>) {
    const ids = [...selection].filter((id) => !isLockedInTree(objects, id));
    if (ids.length === 0) return;
    pushHistory();
    setObjects((prev) => ids.reduce((tree, id) => removeById(tree, id).tree, prev));
    setSelectedIds(new Set());
    setDirty(true);
  }
  function duplicateIds(selection: Set<string>) {
    const srcs = pick(selection);
    if (srcs.length === 0) return;
    pushHistory();
    const { tree, ids } = cloneInto(objects, srcs, true);
    setObjects(tree);
    setSelectedIds(ids);
    setDirty(true);
  }
  // Cmd/Ctrl-C / -V. Copy snapshots the selection; paste drops fresh clones at the
  // top level (offset) and selects them.
  function copySelected() {
    copyIds(selectedIds);
  }
  function copyIds(selection: Set<string>) {
    const srcs = pick(selection);
    if (srcs.length) clipboard.current = srcs.map((o) => cloneWithFreshIds(o, uid));
  }
  function pasteClipboard() {
    if (clipboard.current.length === 0) return;
    pushHistory();
    const { tree, ids } = cloneInto(objects, clipboard.current, false);
    setObjects(tree);
    setSelectedIds(ids);
    setDirty(true);
  }
  /** Right-click, or a long press, on the canvas: select what is under the
   *  point, then open the menu. */
  function openContextMenu(e: ContextMenuLikeEvent) {
    e.preventDefault();
    const el = (e.target as HTMLElement | null)?.closest?.("[data-obj-id]") as HTMLElement | null;
    const objectId = el?.dataset.objId ?? null;
    // Right-clicking an object that is not in the selection selects it first, so
    // the menu always acts on what was actually clicked. Right-clicking one that
    // IS selected keeps the whole selection, so "Delete" can act on all of it.
    // The selection the menu will act on. Computed here rather than read back
    // from state, which has not updated yet inside this handler.
    let selection = selectedIds;
    if (objectId && !selectedIds.has(objectId)) selection = new Set([objectId]);
    else if (!objectId) selection = new Set();
    if (selection !== selectedIds) setSelectedIds(selection);
    openMenu({ x: e.clientX, y: e.clientY }, contextMenuItems(selection));
  }

  /** Items for the current right-click, built fresh so counts and enablement are
   *  right at the moment it opens. */
  function contextMenuItems(selection: Set<string>): ContextMenuItem[] {
    const count = selection.size;
    const many = count > 1 ? ` (${count})` : "";
    const addSub: ContextMenuItem[] = PALETTE_GROUPS.flatMap((g) => {
      const types = g.types.filter(offersType);
      if (types.length === 0) return [];
      return [
        { separator: true } as ContextMenuItem,
        ...types.map((t) => ({ label: typeLabel(t), onSelect: () => addObject(t) })),
      ];
    }).slice(1); // drop the leading separator

    return [
      { label: "Add object", items: addSub },
      { separator: true },
      { label: `Copy${many}`, shortcut: "⌘C", disabled: count === 0, onSelect: () => copyIds(selection) },
      { label: "Paste", shortcut: "⌘V", disabled: clipboard.current.length === 0, onSelect: pasteClipboard },
      { label: `Duplicate${many}`, shortcut: "⌘D", disabled: count === 0, onSelect: () => duplicateIds(selection) },
      { separator: true },
      { label: `Delete${many}`, shortcut: "⌫", danger: true, disabled: count === 0, onSelect: () => removeIds(selection) },
    ];
  }

  // Keyboard: Delete/Backspace removes the selection; Cmd/Ctrl-D duplicates,
  // -C copies, -V pastes. Ignored while typing in a form field.
  //
  // Cmd/Ctrl-F is the exception to "ignored in a field": it opens the widget
  // shelf's search from anywhere in the editor, and stands aside only for a text
  // field that is not that search (opensShelfSearch), so finding a word in a
  // textarea keeps the browser's find. Cmd/Ctrl-A is not bound: Select all stays
  // the browser's.
  useEffect(() => {
    if (!isEditing) return;
    const onKey = (e: KeyboardEvent) => {
      // A dialog, or an open list or menu, over the editor owns the keyboard: Backspace in
      // the Companion pane's large grid must not delete the Button selected behind it.
      if (modalOpen({ listbox: true })) return;
      if (opensShelfSearch(e, shelfSearchRef.current)) {
        e.preventDefault();
        openShelfSearch();
        return;
      }
      if (isTypingTarget(e.target)) return;
      const mod = isMod(e);
      if ((e.key === "Delete" || e.key === "Backspace") && selectedIds.size > 0) { e.preventDefault(); removeIds(selectedIds); }
      else if (mod && (e.key === "d" || e.key === "D")) { e.preventDefault(); duplicateIds(selectedIds); }
      else if (mod && (e.key === "c" || e.key === "C") && selectedIds.size > 0) { e.preventDefault(); copySelected(); }
      else if (mod && (e.key === "v" || e.key === "V") && clipboard.current.length > 0) { e.preventDefault(); pasteClipboard(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // Handlers close over selectedIds/objects; re-bind when those change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEditing, selectedIds, objects, openShelfSearch]);
  // Move a nested object out to the top level, keeping its on-screen position by
  // converting its parent-local rect to an absolute canvas rect.
  function reparentToRoot(id: string) {
    const abs = absRectOf(objects, id);
    if (!abs) return;
    pushHistory();
    setObjects((prev) => {
      const { tree, removed } = removeById(prev, id);
      if (!removed) return prev;
      const z = tree.reduce((m, o) => Math.max(m, o.z), 0) + 1;
      return [...tree, { ...removed, x: abs.x, y: abs.y, w: abs.w, h: abs.h, z }];
    });
  }
  // Drop a top-level object into a container, converting its absolute canvas rect
  // to a parent-local rect so it stays put. Stable identity (no deps) so the
  // canvas drag effect doesn't re-subscribe its window listeners mid-drag. The
  // move gesture already pushed history at drag start, so this doesn't push again.
  const reparentIntoContainer = useCallback((id: string, containerId: string, objAbs: FracRect, contAbs: FracRect) => {
    setObjects((prev) => {
      const { tree, removed } = removeById(prev, id);
      if (!removed) return prev;
      const local = localizeRect(contAbs, objAbs);
      const w = Math.min(local.w, 1);
      const h = Math.min(local.h, 1);
      const cont = findById(tree, containerId);
      const z = (cont?.children ?? []).reduce((m, o) => Math.max(m, o.z), 0) + 1;
      return insertChild(tree, containerId, { ...removed, x: clamp(local.x, 0, 1 - w), y: clamp(local.y, 0, 1 - h), w, h, z });
    });
    setDirty(true);
    setSelectedIds(new Set([id]));
  }, []);
  function reorder(id: string, dir: "front" | "back" | "up" | "down") {
    pushHistory();
    const reorderScope = (list: LayoutObject[]): LayoutObject[] => {
      const sorted = [...list].sort((a, b) => a.z - b.z);
      const idx = sorted.findIndex((o) => o.id === id);
      if (idx === -1) return list;
      if (dir === "front") sorted.push(sorted.splice(idx, 1)[0]);
      else if (dir === "back") sorted.unshift(sorted.splice(idx, 1)[0]);
      else if (dir === "up" && idx < sorted.length - 1) [sorted[idx], sorted[idx + 1]] = [sorted[idx + 1], sorted[idx]];
      else if (dir === "down" && idx > 0) [sorted[idx], sorted[idx - 1]] = [sorted[idx - 1], sorted[idx]];
      return sorted.map((o, i) => ({ ...o, z: i + 1 }));
    };
    setObjects((prev) => inScope(prev, id, reorderScope));
  }

  // Drag-to-reorder in the Layers panel: drop `id` above or below `targetId`,
  // within the same sibling scope (a cross-parent drop is ignored, keeping z sane).
  function moveLayer(id: string, targetId: string, edge: "above" | "below") {
    if (id === targetId) return;
    const pa = getParentOf(objects, id);
    const pb = getParentOf(objects, targetId);
    if ((pa?.id ?? null) !== (pb?.id ?? null)) return; // different scopes — no-op
    pushHistory();
    setObjects((prev) => inScope(prev, id, (list) => reorderLayerScope(list, id, targetId, edge)));
  }
  function undo() {
    const prev = history.at(-1);
    if (!prev) return;
    setHistory(history.slice(0, -1));
    setObjects(prev.objects);
    setCanvas(prev.canvas);
    setDirty(true);
  }

  /**
   * Save. False when it failed, and the operator has been told: onSave reports its
   * own failure (handleSetViewLayout toasts and logs, and asks about a conflict), and
   * a refused press write is toasted and logged here, where it is decided. Nothing
   * above this tells the operator again, and nothing that waited on the save may go
   * ahead on a false: closing the editor or navigating away would throw the work
   * away while appearing to keep it.
   */
  async function save(): Promise<boolean> {
    setSaving(true);
    try {
      // A Button pick, or an action field still waiting out its typing delay, is written and
      // bound first: a Save that raced it stored the Button unbound, and the command's own
      // onConfig then landed on an editor that had left edit mode.
      const failed = await pressSettles.settle();
      if (failed) {
        // A Button's command write failed, so the layout is not saved: its reason is the message.
        toast.error(failed);
        logToServer("layout-editor", `couldn't save the layout: ${failed}`);
        return false;
      }
      // That bind is a state update that has not rendered yet, so `objects` here is the layout
      // from before it. An updater reads the state after every update queued ahead of it.
      const latest = await new Promise<LayoutObject[]>((resolve) => setObjects((prev) => { resolve(prev); return prev; }));
      const savedCanvas = canvasNow.current;
      const startRev = view.layoutRev ?? 0;
      try {
        await onSave({ version: 1, canvas: savedCanvas, objects: latest });
      } catch {
        // onSave has told the operator (see above); the editor stays as it is.
        return false;
      }
      // Only a save that landed has a revision of its own to adopt from.
      setAdoptAfterRev(startRev);
      // Editing stays live while the save is out. An edit made in that window is not in
      // what was saved: it stays unsaved, and its Undo steps stay with it.
      if (objectsNow.current === latest && canvasNow.current === savedCanvas) {
        setDirty(false);
        setHistory([]);
      }
      return true;
    } finally {
      setSaving(false);
    }
  }

  /** Save, and only then do the thing that was waiting on it. */
  async function saveThen(after: () => void): Promise<void> {
    if (await save()) after();
  }

  /** The keys of a config or style that an edit changed: which field a run of edits is in. */
  function changedKeys(before: object, after: object): string {
    const a = before as Record<string, unknown>;
    const b = after as Record<string, unknown>;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort().join(",");
  }

  const layerRows = flattenLayers(objects);

  return (
    <div className="relative flex flex-col gap-3 @container/editor h-full min-h-0">
      {/* Unsaved-changes banner — a compact pill in a zero-height, right-aligned
          STICKY anchor: it stays pinned to the top as the editor scrolls (always
          visible) yet reserves no layout space, so it never shifts content down.
          pointer-events pass through the empty anchor; only the pill is clickable. */}
      {dirty && (
        <div className="sticky top-1 z-30 h-0 flex justify-end pr-1 pointer-events-none">
          <div className="pointer-events-auto">
            <UnsavedBanner
              compact
              saving={saving}
              onSave={() => void save()}
              onDiscard={discardChanges}
            />
          </div>
        </div>
      )}

      {/* View-only bar — a custom view opens as a clean preview until "Edit". */}
      {!isEditing && (
        <div className="flex items-center gap-2">
          <div className="flex-1" />
          <Button variant="accent" size="small" onClick={() => setIsEditing(true)}>
            <PencilIcon className="size-3.5" /> Edit layout
          </Button>
        </div>
      )}

      {/* Toolbar (edit mode) */}
      {isEditing && (
      <div
        className={cn(
          "flex flex-wrap items-center gap-2",
          // The unsaved pill floats ABOVE this row (see the sticky anchor
          // above) at a fixed right-aligned x — not merely at narrow
          // viewports: `flex-1` pushes "Done" flush to this row's own right
          // edge at ANY width, which sits in the exact column the pill
          // claims, and measured overlapping in a browser at 1024px, 1366px
          // AND 1920px alike (1366/1024 hid "Save as layout"/"Undo" under
          // it; 1920 hid "Done" itself). Reserving this row's own right edge
          // while dirty keeps every row's wrap point clear of that column,
          // for whichever buttons land there.
          dirty && "pr-64",
        )}
      >
        {/* One button for one job: the same as Cmd/Ctrl-F. The widgets themselves
            sit in the shelf under the canvas; this unfolds it and puts the
            cursor in its search. */}
        <Button
          variant="filled"
          size="small"
          onClick={openShelfSearch}
          aria-label="Add an object"
          tooltip="Search every widget in the shelf under the canvas. Drag one onto the canvas, or click to add it."
        >
          <PlusIcon className="size-3.5" /> Add object
        </Button>
        <Button variant={gridOn ? "accent" : "filled"} size="small" onClick={() => setGridOn((v) => !v)} aria-label="Toggle snap grid">
          <Grid3x3Icon className="size-3.5" /> Grid
        </Button>
        <Button
          variant={layoutLocked ? "accent" : "filled"}
          size="small"
          onClick={() => setLayoutLocked((v) => !v)}
          aria-label="Lock the layout"
          aria-pressed={layoutLocked}
          tooltip={layoutLocked
            ? "Locked: nothing can be moved or resized. Objects still select and their settings still edit."
            : "Lock the layout so reaching for one object cannot resize another."}
        >
          {layoutLocked ? <LockIcon className="size-3.5" /> : <LockOpenIcon className="size-3.5" />}
          {layoutLocked ? "Locked" : "Lock"}
        </Button>
        <Button
          variant={alignOn ? "accent" : "filled"}
          size="small"
          onClick={() => setAlignOn((v) => !v)}
          aria-label="Toggle align to objects"
          aria-pressed={alignOn}
          tooltip="Snap to other objects' edges, centers and spacing. Hold Alt while dragging to place freely."
        >
          <AlignHorizontalDistributeCenterIcon className="size-3.5" /> Align
        </Button>
        {/* Shape preview. Only Design is editable; the rest render the same
            LayoutRenderer the kiosk mounts, read-only, at that viewport. */}
        <Popover.Root>
          <Popover.Trigger asChild>
            <Button
              variant={previewShape.vp ? "accent" : "filled"}
              size="small"
              tooltip="See this layout on a window of a different shape"
            >
              <MonitorSmartphoneIcon className="size-3.5" />
              {previewShape.label}
              <ChevronDownIcon className="size-3.5 text-fg-muted" />
            </Button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content sideOffset={6} className="z-50 rounded-lg border border-line bg-popover p-1 shadow-lg">
              <div className="flex flex-col">
                {PREVIEW_SHAPES.map((s) => (
                  <Button
                    key={s.id}
                    variant={previewShape.id === s.id ? "accent" : "transparent"}
                    size="small"
                    className="justify-start"
                    onClick={() => setPreviewShape(s)}
                  >
                    {s.label}
                    {s.vp ? (
                      <span className="ml-2 text-caption2 text-fg-subtle tabular-nums">
                        {s.vp.w}&times;{s.vp.h}
                      </span>
                    ) : (
                      <span className="ml-2 text-caption2 text-fg-subtle">editable</span>
                    )}
                  </Button>
                ))}
              </div>
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
        <Button variant="filled" size="small" onClick={snapAllToGrid} aria-label="Snap all objects to grid" tooltip="Snap every object's position + size to the grid">
          Snap all
        </Button>
        {/* Canvas size + fit, collapsed into a popover to keep the bar lean. */}
        <Popover.Root>
          <Popover.Trigger asChild>
            <Button variant="filled" size="small" tooltip="Canvas size & fit">
              Canvas <ChevronDownIcon className="size-3.5 text-fg-muted" />
            </Button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content align="start" sideOffset={4} className="z-50 flex w-64 flex-col gap-3 rounded-md border border-line-strong bg-popover p-3 shadow-md backdrop-blur-xl">
              <div className="flex flex-col gap-1.5">
                <span className="text-caption2 font-semibold uppercase tracking-wider text-fg-subtle">Shape</span>
                <div className="flex flex-wrap gap-1">
                  {CANVAS_PRESETS.map((p) => {
                    const active = p.w === canvas.width && p.h === canvas.height;
                    return (
                      // The key goes on the RETURNED element, not the button
                      // inside it — see history-calendar.tsx.
                      <Tooltip key={p.id} label={p.label}>
                        <button
                          type="button"
                          onClick={() => { pushHistory(); setCanvas(canvasAfterPreset(canvas, p)); }}
                          className={`rounded-md px-2 py-1 text-caption2 tabular-nums transition-colors ${active ? "bg-accent text-on-accent" : "bg-fill text-fg-muted hover:bg-fill-hover hover:text-fg"}`} aria-label={p.label}>
                          {p.id}
                        </button>
                      </Tooltip>
                    );
                  })}
                </div>
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-caption2 font-semibold uppercase tracking-wider text-fg-subtle">Size (px)</span>
                {/* Two fields share the popover's width. The themed input is
                    w-full and a flex item's min-width defaults to its content,
                    so without min-w-0 the second field ran off the popover's
                    right edge. */}
                <div className="flex items-center gap-1">
                  <NumberField aria-label="Canvas width" className="min-w-0 flex-1" value={canvas.width} step={10} min={100} onChange={(w) => { if (w >= 100) { pushHistoryFor("canvas:width"); setCanvas({ ...canvas, width: Math.round(w) }); } }} />
                  <span className="text-caption2 text-fg-subtle">×</span>
                  <NumberField aria-label="Canvas height" className="min-w-0 flex-1" value={canvas.height} step={10} min={100} onChange={(h) => { if (h >= 100) { pushHistoryFor("canvas:height"); setCanvas({ ...canvas, height: Math.round(h) }); } }} />
                </div>
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-caption2 font-semibold uppercase tracking-wider text-fg-subtle">Fit</span>
                {/* Locked on an Ultritouch canvas: the panel's pixels are known, so the
                    layout keeps its shape and scales evenly. See canvasAfterPreset. */}
                <ButtonGroup>
                  {/* Letterbox or Responsive. "Fill" was the old name for the
                      right-hand option and only reflowed proportionally; it is
                      still accepted from a stored layout and reads as
                      Responsive, so an old file selects the right button. */}
                  <Button
                    variant={effectiveFit === "contain" ? "accent" : "filled"}
                    size="small"
                    disabled={isUltritouchCanvas(canvas.width, canvas.height)}
                    onClick={() => { pushHistory(); setCanvas({ ...canvas, fit: "contain" }); }}
                    tooltip="Letterbox: keep the design's shape exactly, with bars on a screen of a different shape. Right for a wall screen, and locked on for an Ultritouch panel."
                  >
                    Letterbox
                  </Button>
                  <Button
                    variant={effectiveFit === "responsive" ? "accent" : "filled"}
                    size="small"
                    disabled={isUltritouchCanvas(canvas.width, canvas.height)}
                    onClick={() => { pushHistory(); setCanvas({ ...canvas, fit: "responsive" }); }}
                    tooltip="Responsive: use the whole window. Objects hold their anchors, keep their shape where asked, and stack into a column when the window is a very different shape."
                  >
                    Responsive
                  </Button>
                </ButtonGroup>
              </div>
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
        <Button variant="filled" size="small" onClick={undo} disabled={history.length === 0}>
          <UndoIcon className="size-3.5" /> Undo
        </Button>
        {/* Replace the current layout wholesale — starters + saved layouts. */}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <Button variant="filled" size="small" tooltip="Replace the current layout with a starter or a saved layout">
              <LayoutTemplateIcon className="size-3.5" /> Replace
              <ChevronDownIcon className="size-3.5 text-fg-muted" />
            </Button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content align="start" sideOffset={4} className={menuContent("min-w-52")}>
              <DropdownMenu.Label className="px-2 pb-1 pt-1.5 text-caption2 font-semibold uppercase tracking-wider text-fg-subtle">Replace with…</DropdownMenu.Label>
              <DropdownMenu.Item onSelect={startFromBlank} className={MENU_ITEM}>
                <FilePlusIcon className="size-3.5 text-fg-subtle" /> Blank canvas
              </DropdownMenu.Item>
              <DropdownMenu.Item onSelect={startFromDashboard} className={MENU_ITEM}>
                <LayoutTemplateIcon className="size-3.5 text-fg-subtle" /> Dashboard template
              </DropdownMenu.Item>
              <DropdownMenu.Item onSelect={startFromConfidenceMonitor} className={MENU_ITEM}>
                <LayoutTemplateIcon className="size-3.5 text-fg-subtle" /> Confidence Monitor template
              </DropdownMenu.Item>
              <DropdownMenu.Item onSelect={() => startFromUltritouch("ultritouch-2")} className={MENU_ITEM}>
                <LayoutTemplateIcon className="size-3.5 text-fg-subtle" /> Ultritouch-2 strip
              </DropdownMenu.Item>
              <DropdownMenu.Item onSelect={() => startFromUltritouch("ultritouch-2-hr")} className={MENU_ITEM}>
                <LayoutTemplateIcon className="size-3.5 text-fg-subtle" /> Ultritouch-2-HR strip
              </DropdownMenu.Item>
              <DropdownMenu.Item onSelect={() => startFromUltritouch("ultritouch-4")} className={MENU_ITEM}>
                <LayoutTemplateIcon className="size-3.5 text-fg-subtle" /> Ultritouch-4 strip
              </DropdownMenu.Item>
              {templates.length > 0 && (
                <>
                  <DropdownMenu.Separator className="my-1 h-px bg-line" />
                  <DropdownMenu.Label className="px-2 pb-1 pt-0.5 text-caption2 font-semibold uppercase tracking-wider text-fg-subtle">Saved layouts</DropdownMenu.Label>
                  {templates.map((t) => (
                    <DropdownMenu.Item key={t.id} onSelect={() => loadTemplate(t)} className={MENU_ITEM}>
                      {t.name}
                    </DropdownMenu.Item>
                  ))}
                </>
              )}
              {templatesFailed && (
                <>
                  <DropdownMenu.Separator className="my-1 h-px bg-line" />
                  <DropdownMenu.Label className="px-2 pb-1 pt-0.5 text-caption2 font-semibold uppercase tracking-wider text-fg-subtle">Saved layouts</DropdownMenu.Label>
                  <DropdownMenu.Item
                    // The menu stays open, so the layouts appear where they were looked for.
                    onSelect={(e) => {
                      e.preventDefault();
                      templatesFailed.onRetry();
                    }}
                    className={MENU_ITEM}
                  >
                    <XCircleIcon className="size-3.5 text-red-10" /> Couldn’t load the saved layouts. Retry
                  </DropdownMenu.Item>
                </>
              )}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
        {/* Export lives HERE, with the layout it exports, rather than in a menu
            on the Screens page two clicks away from the thing being exported.
            An anchor, not a fetch-and-blob: the browser takes the filename from
            Content-Disposition and middle-click behaves.
            (Import stays on Screens. It CREATES a view, so there is no editor
            to put it in — the asymmetry is real, not an oversight.) */}
        <Button variant="filled" size="small" asChild>
          <a href={`/api/views/${encodeURIComponent(view.id)}/export`} download>
            <DownloadIcon className="size-3.5" /> Export
          </a>
        </Button>
        <Dialog
          trigger={<Button variant="filled" size="small"><SaveIcon className="size-3.5" /> Save as layout</Button>}
          title="Save layout to library"
          description="Save this design by name so you can reuse it on other custom displays."
          confirmLabel="Save"
          confirmDisabled={tplName.trim().length === 0}
          onConfirm={async () => { if ((await onSaveTemplate(tplName.trim(), currentLayout())) === false) return false; setTplName(""); }}
        >
          <Input
            aria-label="Layout name"
            value={tplName}
            onChange={(e) => setTplName(e.target.value)}
            placeholder="Layout name (e.g. Lyrics + Timer)"
            className="text-fg"
            autoFocus
          />
        </Dialog>

        <div className="flex-1" />
        {/* Save/Discard live in the floating unsaved pill when dirty — no separate
            toolbar Save button (it duplicated the pill's Save). "Done" exits (and
            prompts to save if there are unsaved changes). */}
        <Button variant="filled" size="small" onClick={leaveEditMode}>
          <CheckIcon className="size-3.5" /> Done
        </Button>
      </div>
      )}

      {/* Fill the editor height so the side panel can use the full window height. */}
      <div className="flex flex-1 gap-3 @max-4xl/editor:flex-col min-h-0">
        {/* Canvas — height derived from its width + the design aspect (capped at
            the viewport), so it has a definite size, never jumps, and the inline
            slots editor sits right below it. */}
        {/* The centre column: the canvas, and under it the widget shelf. The canvas
            cell keeps its measured height; the page scrolls before either is
            squashed. */}
        <div className="flex min-w-0 flex-1 flex-col gap-3 @max-4xl/editor:flex-none">
        <div ref={canvasCellRef} className="min-w-0 shrink-0" style={{ height: canvasH ?? undefined }}>
          {previewShape.vp ? (
            // The live edit state, not the saved view: the point is to check the
            // change you just made against another shape before saving it.
            <ShapePreview
              shape={previewShape}
              layout={{ version: 1, canvas, objects }}
              viewId={view.id}
              ndiSource={view.ndiSource ?? null}
              surface={viewSurface(view)}
              avail={previewAvail}
            />
          ) : data.state ? (
            <EditorCanvas
              canvas={canvas}
              objects={objects}
              selectedId={selectedId}
              selectedIds={selectedIds}
              alignOn={alignOn}
              locked={layoutLocked}
              onDrawn={(rect) => setPendingRect(rect)}
              gridOn={gridOn && isEditing}
              interactive={isEditing}
              // `home` is the VIEW's identity, not the editor's: editing Home's
              // own layout must preview Home's cards, and editing anything else
              // must preview what that surface will draw.
              // The editor's own canvas is never the real screen a switched-off
              // display would refuse HLS on, so a Video widget here always may.
              ctx={{ ...data, ...statusCtx(data), state: data.state, propresenter: data.propresenterStatus.value, propresenterKnown: data.propresenterStatus.known, home: view.id === HOME_VIEW_ID, embedChain: [view.id], insideEmbedTile: false, servicePeak: data.servicePeaks.occupancy, servicePeakAttendance: data.servicePeaks.attendance, allowHls: true, screen: null }}
              ndiSource={view.ndiSource ?? null}
              onSelect={selectObject}
              onMarqueeSelect={selectMany}
              onGeomMany={onGeomMany}
              onGeom={onGeom}
              onCommitStart={pushHistory}
              onReparent={reparentIntoContainer}
              onBoxSize={handleBoxSize}
              boxElRef={canvasBoxRef}
              onContextMenu={isEditing ? openContextMenu : undefined}
              onDropType={isEditing ? (point) => {
                const t = paletteDragType.current;
                paletteDragType.current = null;
                if (t) dropObject(t, point);
              } : undefined}
            />
          ) : (
            <div className="w-full h-full rounded-xl border border-line flex items-center justify-center text-fg-subtle">
              Loading…
            </div>
          )}
        </div>
        {isEditing && (
          <WidgetShelf
            types={paletteTypes}
            dimmed={dimmedTypes}
            hideUnconfigured={hideUnconfigured}
            onToggleHideUnconfigured={toggleHideUnconfigured}
            onAdd={addObject}
            onDragStart={(t) => { paletteDragType.current = t; }}
            onDragEnd={() => { paletteDragType.current = null; }}
            onDropAt={dropObjectAtClient}
            folded={shelfFolded}
            onFoldedChange={changeShelfFolded}
            focusSignal={shelfFocusSignal}
            searchRef={shelfSearchRef}
          />
        )}
        </div>

        {/* Right-click menu. Positioned fixed to the viewport, so it lives outside
            the canvas box rather than inside its ternary. */}
        {/* What goes in the box you drew. The SAME palette as the sidebar - one
            list of widgets, not two that could disagree. Dismissing creates
            nothing and costs no undo step. */}
        {pendingRect && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
            onClick={() => setPendingRect(null)}
            role="presentation"
          >
            <div
              className="max-h-[70vh] w-80 overflow-y-auto rounded-xl border border-line-strong bg-popover shadow-lg"
              onClick={(e) => e.stopPropagation()}
            >
              <p className="border-b border-line px-3 py-2 text-caption2 font-semibold uppercase tracking-wider text-fg-subtle">
                What goes here?
              </p>
              <Palette
                types={paletteTypes}
                dimmed={dimmedTypes}
                onAdd={(t) => {
                  const rect = pendingRect;
                  setPendingRect(null);
                  pushHistory();
                  const o = makeObject(t, zTop + 1, rect, view.id === HOME_VIEW_ID);
                  setObjects((prev) => [...prev, o]);
                  setSelectedIds(new Set([o.id]));
                  setDirty(true);
                }}
              />
            </div>
          </div>
        )}

        {menu && (
          <ContextMenu
            x={menu.x}
            y={menu.y}
            items={menu.items}
            onClose={closeMenu}
          />
        )}

        {/* Side panel: layers + inspector (edit mode only). Capped to the canvas
            height (which is measured to reach the viewport bottom) and scrolls
            INTERNALLY, so paging through inspector options never scrolls the whole
            editor and pushes the preview out of view. */}
        {/* Inspector, draggable from its left edge. Same hook as the sidebar
            (usePanelWidth) rather than a second implementation, so both get the
            rAF batching and pointercancel handling that drag needs. */}
        {isEditing && (
        // A CONTAINER, so the controls inside can answer to the panel's own
        // width rather than the window's. Dragging it narrow used to leave the
        // rows at their full size and the panel scrolling sideways, which is
        // how a swatch row ended up half off the edge.
        // The dragged width is a variable, not an inline `width`: an inline width beat
        // `@max-4xl/editor:w-full`, so a stacked inspector sat at its dragged width in
        // a corner of a full-width row with the rest of the row empty.
        <div className="relative w-(--insp-w) shrink-0 @container/insp @max-4xl/editor:w-full" style={{ ["--insp-w" as string]: `${inspectorWidth}px` } as CSSProperties}>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize the inspector"
            onPointerDown={startInspectorResize}
            onDoubleClick={resetInspectorWidth}
            className={cn(
              // `/editor`, NOT the bare `@max-4xl:`. This handle sits inside the
              // panel, and the panel is itself a container (`@container/insp`,
              // ~320px), so an unnamed query resolved against IT, was always
              // under 4xl, and hid the handle at every window size. The
              // inspector read as no longer resizable; it was, blind.
              "absolute inset-y-0 left-0 z-10 w-[7px] cursor-col-resize @max-4xl/editor:hidden",
              "after:absolute after:inset-y-0 after:left-0 after:w-px after:transition-colors",
              inspectorDragging ? "after:bg-accent" : "after:bg-transparent hover:after:bg-line-strong",
            )}
          />
        <div className="flex h-full flex-col gap-3 min-h-0 overflow-y-auto overflow-x-hidden quiet-scroll pl-2" style={{ maxHeight: availH ?? undefined }}>
          {/* Layers */}
          <div className="flex flex-col gap-1">
            <span className="text-caption2 font-semibold uppercase tracking-wider text-fg-muted">Layers</span>
            {layerRows.length === 0 && <span className="text-caption2 text-fg-subtle">No objects yet — add one above.</span>}
            {layerRows.map(({ o, depth }) => (
              <button
                key={o.id}
                type="button"
                draggable
                onClick={(e) => selectObject(o.id, e.shiftKey || e.metaKey || e.ctrlKey)}
                onDragStart={(e) => { e.dataTransfer.setData("text/plain", o.id); e.dataTransfer.effectAllowed = "move"; }}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  // Which half of the row the pointer is in decides the side. The
                  // line then sits exactly where the row will land, so the gap you
                  // aim at is the gap you get.
                  const r = e.currentTarget.getBoundingClientRect();
                  const edge = e.clientY < r.top + r.height / 2 ? "above" : "below";
                  if (dragLayerOver?.id !== o.id || dragLayerOver.edge !== edge) setDragLayerOver({ id: o.id, edge });
                }}
                onDragLeave={() => setDragLayerOver((cur) => (cur?.id === o.id ? null : cur))}
                onDrop={(e) => {
                  e.preventDefault();
                  const src = e.dataTransfer.getData("text/plain");
                  const edge = dragLayerOver?.id === o.id ? dragLayerOver.edge : "above";
                  setDragLayerOver(null);
                  if (src) moveLayer(src, o.id, edge);
                }}
                style={{ paddingLeft: 8 + depth * 14 }}
                className={`relative flex items-center gap-1.5 rounded-md pr-2 py-1 text-left cursor-grab active:cursor-grabbing ${selectedIds.has(o.id) ? "bg-fill-active" : "hover:bg-fill"}`}
              >
                {/* The insertion line. Drawn on the row's own edge rather than in
                    the gap between rows: the gap is not a drop target of its own,
                    so a line living there would flicker as the pointer crossed it.
                    `pointer-events: none` so it cannot swallow the drop it marks. */}
                {dragLayerOver?.id === o.id && (
                  <span
                    aria-hidden
                    className="absolute left-0 right-0 h-0.5 rounded-full bg-focus"
                    style={{ [dragLayerOver.edge === "above" ? "top" : "bottom"]: -1, pointerEvents: "none" }}
                  />
                )}
                <span className="text-caption1 text-fg flex-1 min-w-0 truncate">
                  {typeLabel(displayType(o.config)) + (o.config.type === "container" ? ` (${o.children?.length ?? 0})` : "")}
                </span>
                {depth > 0 && (
                  <Tooltip label="Move out of container">
                    <span
                      role="button"
                      tabIndex={-1}
                      onClick={(e) => { e.stopPropagation(); reparentToRoot(o.id); }}
                      className="text-fg-muted hover:text-fg"
                      aria-label="Move out of container"
                    >
                      <CornerLeftUpIcon className="size-3.5" />
                    </span>
                  </Tooltip>
                )}
                <span
                  role="button"
                  tabIndex={-1}
                  onClick={(e) => { e.stopPropagation(); pushHistory(); update(o.id, { locked: !o.locked }); }}
                  className={o.locked ? "text-amber-10" : "text-fg-muted hover:text-fg"}
                  aria-label={o.locked ? "Unlock" : "Lock"}
                >
                  {o.locked ? <LockIcon className="size-3.5" /> : <UnlockIcon className="size-3.5" />}
                </span>
                <span
                  role="button"
                  tabIndex={-1}
                  onClick={(e) => { e.stopPropagation(); pushHistory(); update(o.id, { hidden: !o.hidden }); }}
                  className="text-fg-muted hover:text-fg"
                  aria-label={o.hidden ? "Show" : "Hide"}
                >
                  {o.hidden ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
                </span>
              </button>
            ))}
          </div>

          {selectedIds.size > 1 && (
            <>
              <Separator />
              <div className="flex flex-col gap-2 p-3">
                <span className="text-caption1 font-medium text-fg">{selectedIds.size} objects selected</span>
                <span className="text-caption2 text-fg-subtle">Shift-click to add or remove · drag a marquee on the canvas to select.</span>
                <div className="flex gap-2">
                  <Button variant="filled" size="small" onClick={() => duplicateIds(selectedIds)}>
                    <CopyIcon className="size-3.5" /> Duplicate
                  </Button>
                  <Button variant="filled" size="small" onClick={() => removeIds(selectedIds)}>
                    <Trash2Icon className="size-3.5 text-red-10" /> Delete
                  </Button>
                </div>
              </div>
            </>
          )}

          {selected && (
            <>
              <Separator />
              <Inspector
                key={selected.id}
                o={selected}
                viewId={view.id}
                viewName={view.name}
                draftObjects={objects}
                pressSettles={pressSettles}
                onBound={(cue, rev) => bindButton(selected.id, cue, rev)}
                canvas={canvas}
                parentW={selParentAbs.w * canvas.width}
                parentH={selParentAbs.h * canvas.height}
                nested={selDepth > 0}
                locked={isLockedInTree(objects, selected.id)}
                onGeom={(g) => { /* numeric position edits */ pushHistoryFor(`${selected.id}:geom:${changedKeys(selected, { ...selected, ...g })}`); update(selected.id, g); }}
                onStyle={(patch: Partial<LayoutStyle>) => { pushHistoryFor(`${selected.id}:style:${Object.keys(patch).sort().join(",")}`); updateStyle(selected.id, patch); }}
                onResetLook={() => { pushHistory(); resetLook(selected.id); }}
                onConfig={(config: LayoutObjectConfig) => { pushHistoryFor(`${selected.id}:config:${changedKeys(selected.config, config)}`); updateConfig(selected.id, config); }}
                onReorder={(d) => reorder(selected.id, d)}
                onDuplicate={() => duplicateIds(new Set([selected.id]))}
                onRemove={() => removeIds(new Set([selected.id]))}
                onReparentOut={() => reparentToRoot(selected.id)}
                onToggleLock={() => { pushHistory(); update(selected.id, { locked: !selected.locked }); }}
                onSaveGroup={() => { setGroupName(""); setGroupDlgOpen(true); }}
                onSnapToGrid={() => snapObjectToGrid(selected.id)}
              />
            </>
          )}

          {templatesFailed && (
            <>
              <Separator />
              <div className="flex flex-col gap-1">
                <span className="text-caption2 font-semibold uppercase tracking-wider text-fg-muted">Saved layouts</span>
                {listLoadState({ ...templatesFailed, noun: "the saved layouts" })}
              </div>
            </>
          )}

          {/* Saved layout library */}
          {templates.length > 0 && (
            <>
              <Separator />
              <div className="flex flex-col gap-1">
                <span className="text-caption2 font-semibold uppercase tracking-wider text-fg-muted">Saved layouts</span>
                {templates.map((t) => (
                  <div key={t.id} className="flex items-center gap-0.5 rounded-md px-2 py-1 hover:bg-fill">
                    <span className="text-caption1 text-fg flex-1 min-w-0 truncate">{t.name}</span>
                    <Button variant="transparent" size="small" iconOnly onClick={() => loadTemplate(t)} aria-label="Load into editor" tooltip="Load into editor">
                      <DownloadIcon className="size-3.5 text-fg-muted" />
                    </Button>
                    <Button variant="transparent" size="small" iconOnly onClick={() => onUpdateTemplate(t.id, { layout: currentLayout() })} aria-label="Overwrite with current" tooltip="Overwrite with current layout">
                      <SaveIcon className="size-3.5 text-fg-muted" />
                    </Button>
                    <Button variant="transparent" size="small" iconOnly onClick={() => onDeleteTemplate(t.id)} aria-label="Delete layout">
                      <Trash2Icon className="size-3.5 text-red-10" />
                    </Button>
                  </div>
                ))}
              </div>
            </>
          )}

          {/* Saved groups library (reusable containers) */}
          <Separator />
          <SavedGroupsLibrary saved={savedGroups} onInsert={insertGroup} onDelete={(id) => void deleteGroup(id)} />
        </div>
        </div>
        )}
      </div>

      {/* Leaving edit mode with unsaved changes. */}
      <UnsavedChangesDialog
        open={confirmLeave}
        saving={saving}
        description="This layout has unsaved changes. Save them before leaving edit mode?"
        saveLabel="Save & close"
        onCancel={() => setConfirmLeave(false)}
        onDiscard={() => { discardChanges(); setConfirmLeave(false); exitEditing(); }}
        onSave={() => void saveThen(() => { setConfirmLeave(false); exitEditing(); })}
      />

      {/* Navigating away with unsaved changes — the same question, so the same
          dialog. proceed() is only called once the work is safe. */}
      <UnsavedChangesDialog
        open={leaveBlocker.status === "blocked"}
        saving={saving}
        description="This layout has unsaved changes. Save them before leaving?"
        saveLabel="Save & leave"
        onCancel={() => leaveBlocker.reset?.()}
        onDiscard={() => { discardChanges(); leaveBlocker.proceed?.(); }}
        onSave={() => void saveThen(() => leaveBlocker.proceed?.())}
      />

      {/* Save the selected container as a reusable group. */}
      <DialogPrimitive.Root open={groupDlgOpen} onOpenChange={setGroupDlgOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Save as group</DialogTitle>
            <DialogDescription>
              Save this container and its objects as a reusable group you can insert into other custom views.
            </DialogDescription>
          </DialogHeader>
          <Input
            aria-label="Group name"
            value={groupName}
            onChange={(e) => setGroupName(e.target.value)}
            placeholder="Group name (e.g. Vocal notes panel)"
            className="text-fg"
            autoFocus
          />
          <DialogFooter>
            <Button variant="transparent" size="small" onClick={() => setGroupDlgOpen(false)}>Cancel</Button>
            <Button variant="accent" size="small" disabled={groupName.trim().length === 0} onClick={saveSelectedAsGroup}>Save</Button>
          </DialogFooter>
        </DialogContent>
      </DialogPrimitive.Root>
    </div>
  );
}

// ── inspector ────────────────────────────────────────────────────────────────
