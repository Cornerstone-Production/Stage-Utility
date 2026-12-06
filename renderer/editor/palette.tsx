// The widget palette: every object as a card you can drag onto the canvas.
//
// This REPLACED the toolbar's Add-object dropdown: the "Add object" button now
// opens the palette, and dragging, resizing and marquee selection are unchanged.
// It exists because a dropdown of 41 names in 13 groups is a list you read, and a
// wall of cards with a line of description each is something you browse —
// different jobs. The right-click menu still carries the flat list, for an
// operator who knows what they want and should not have to browse for it.
//
// Icons and accents live here rather than on the object spec: they are how the
// palette PRESENTS a type, not part of what the type is. The spec carries the
// label, group and blurb, which every surface needs.

import { useEffect, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
  BoxIcon, SquareIcon, ImageIcon, SparklesIcon, TypeIcon, ClockIcon, TimerIcon,
  TagIcon, ListIcon, ListOrderedIcon, GaugeIcon, PaperclipIcon, MonitorIcon,
  CaptionsIcon, FileTextIcon, ImagePlayIcon, PercentIcon, LayoutGridIcon,
  RadioIcon, SignalIcon, BatteryChargingIcon, AudioLinesIcon, MicIcon,
  UsersIcon, TrendingUpIcon, LayoutPanelTopIcon, DropletIcon, VideoIcon,
  DiscIcon, CircleDotIcon, PlugIcon, SendIcon, TvIcon, LayersIcon, TrophyIcon,
  SkipForwardIcon, StickyNoteIcon, CheckSquareIcon, FrameIcon, CastIcon,
  MonitorPlayIcon,
  MessageSquareTextIcon,
  MessageSquarePlusIcon,
  TextQuoteIcon,
  ToggleRightIcon,
  SlidersVerticalIcon,
  ActivityIcon,
  VolumeXIcon,
  type LucideIcon,
  RadioTowerIcon,
  TriangleAlertIcon,
} from "lucide-react";

import { LAYOUT_OBJECTS, PALETTE_GROUP_ORDER, widgetMatchesQuery, type PaletteGroup } from "../main/layout-objects";
import { cn } from "../lib/cn";
import { bindGesture, TOUCH_SLOP_PX, type GestureHandle } from "../lib/pointer-gesture";
import { Checkbox } from "../components/ui/checkbox";

/** Icon per type. A full Record so a new object cannot appear as a blank tile. */
export const ICONS: Record<LayoutObjectType, LucideIcon> = {
  container: BoxIcon,
  shape: SquareIcon,
  image: ImageIcon,
  "brand-logo": SparklesIcon,
  video: VideoIcon,
  text: TypeIcon,
  clock: ClockIcon,
  "countdown-timer": TimerIcon,
  timer: TimerIcon,
  "section-chip": TagIcon,
  "current-service-item": ListIcon,
  "next-service-item": SkipForwardIcon,
  "service-order": ListOrderedIcon,
  "service-pacing": GaugeIcon,
  "plan-attachment": PaperclipIcon,
  "pp-timer": TimerIcon,
  "current-slide-text": MonitorIcon,
  "next-slide-text": CaptionsIcon,
  lyrics: TextQuoteIcon,
  "current-slide-notes": FileTextIcon,
  "slide-thumbnail": ImagePlayIcon,
  "slide-progress": PercentIcon,
  "slots-grid": LayoutGridIcon,
  "wireless-channel": RadioIcon,
  "wireless-summary": SignalIcon,
  "charger-battery": BatteryChargingIcon,
  "spl-meter": AudioLinesIcon,
  "transcript-strip": MicIcon,
  "people-counter": UsersIcon,
  "people-graph": TrendingUpIcon,
  "people-panel": LayoutPanelTopIcon,
  "baptism-timer": DropletIcon,
  "obs-status": VideoIcon,
  "reaper-status": DiscIcon,
  "pvp-layers": LayersIcon,
  "home-pvp": LayersIcon,
  "pvp-now": LayersIcon,
  "home-pvp-now": LayersIcon,
  scores: TrophyIcon,
  "home-scores": TrophyIcon,
  "record-status": CircleDotIcon,
  "integration-status": PlugIcon,
  "osc-button": SendIcon,
  "rosstalk-button": TvIcon,
  "cue-button": ToggleRightIcon,
  "qsys-fader": SlidersVerticalIcon,
  "qsys-meter": ActivityIcon,
  "qsys-mute": VolumeXIcon,
  "qsys-button": CircleDotIcon,
  "qsys-switch": ToggleRightIcon,
  "qsys-presets": ListIcon,
  "qsys-selector": ListIcon,
  "qsys-label": TypeIcon,
  "qsys-strip": SlidersVerticalIcon,
  "qsys-status": PlugIcon,
  messages: MessageSquareTextIcon,
  "message-composer": MessageSquarePlusIcon,
  "live-controls": SkipForwardIcon,
  notes: StickyNoteIcon,
  checklist: CheckSquareIcon,
  "view-embed": FrameIcon,
  "screen-embed": MonitorPlayIcon,
  "ndi-video": CastIcon,
  "home-attention": TriangleAlertIcon,
  "home-readiness": CheckSquareIcon,
  "home-next-service": ListIcon,
  "home-live-status": GaugeIcon,
  "home-recent-services": TrendingUpIcon,
  "home-recording": CircleDotIcon,
  "home-recording-obs": VideoIcon,
  "home-streaming": RadioTowerIcon,
  "home-streaming-resi": RadioTowerIcon,
  "home-streaming-youtube": RadioTowerIcon,
  "stream-status": RadioTowerIcon,
  "home-recording-reaper": DiscIcon,
  "home-spl": AudioLinesIcon,
  "home-screens": MonitorIcon,
};

/**
 * Accent per GROUP, not per type.
 *
 * Fourteen colours to maintain rather than forty-one, and the colour means
 * something: it is the group. This is editor chrome — it tints the icon tile so
 * a type can be found in a long list. It never reaches a display, where the cull
 * left widgets with a plain outline and no colour at all.
 */
export const GROUP_ACCENT: Record<PaletteGroup, string> = {
  Layout: "var(--gray-9)",
  "Text & time": "var(--amber-9)",
  "PCO / service": "var(--green-9)",
  ProPresenter: "var(--blue-9)",
  "Mics & RF": "var(--red-9)",
  "Audio (SPL)": "var(--red-9)",
  Transcription: "var(--blue-9)",
  People: "var(--green-9)",
  OBS: "var(--gray-9)",
  REAPER: "var(--gray-9)",
  ProVideoPlayer: "var(--blue-9)",
  Control: "var(--amber-9)",
  "Q-SYS": "var(--blue-9)",
  Status: "var(--gray-9)",
};

export interface PaletteProps {
  /** Types to offer. The caller filters (hide-unconfigured, superseded types). */
  types: LayoutObjectType[];
  /** Adding by click, for anyone who would rather not drag. */
  onAdd: (t: LayoutObjectType) => void;
  /** A drag has begun; the canvas listens for the drop. */
  onDragStart: (t: LayoutObjectType) => void;
  onDragEnd: () => void;
  /**
   * A widget dragged onto the canvas with a FINGER, released at this client
   * point.
   *
   * HTML5 drag and drop — which is what `onDragStart`/`onDragEnd` above serve —
   * has no touch implementation in any browser, so on an iPad the palette could
   * only ever be tapped. This is the same gesture done in pointer events; the
   * caller turns the point into canvas fractions and runs the SAME placement
   * code the drop handler runs, so a finger and a mouse land a widget in the
   * same place with the same size and the same container nesting.
   *
   * Absent → the palette is tap-only (the picker over a drawn box, which has no
   * canvas to drop onto).
   */
  onDropAt?: (t: LayoutObjectType, clientX: number, clientY: number) => void;
  /** Types whose integration is not set up — dimmed, still usable. */
  dimmed?: Set<LayoutObjectType>;
  /** Hide types whose integration is not set up. Lives here rather than on the
   *  toolbar: a filter belongs beside the list it filters, and the toolbar had
   *  three controls all answering "what can I add?". */
  hideUnconfigured?: boolean;
  onToggleHideUnconfigured?: () => void;
}

/** The drag half of a palette tile: HTML5 drag for a mouse, pointer events for a
 *  finger, and the click that a finger drag must not also fire. Shared by the
 *  list Palette and the editor's widget shelf so a tile behaves the same on both. */
export interface PaletteDragHandlers {
  onDragStart: (t: LayoutObjectType) => void;
  onDragEnd: () => void;
  onDropAt?: (t: LayoutObjectType, clientX: number, clientY: number) => void;
}

export function usePaletteDrag({ onDragStart, onDragEnd, onDropAt }: PaletteDragHandlers) {
  // What is under the finger right now, so a touch drag is visible. A mouse drag
  // gets the browser's own drag image from HTML5 DnD; a pointer drag gets nothing
  // unless it is drawn, and a widget that travels invisibly is a gesture the
  // operator cannot aim.
  const [ghost, setGhost] = useState<{ label: string; x: number; y: number } | null>(null);
  // A finger drag ends with a pointerup on the button, and the browser follows it
  // with a click. Without this the widget is placed at the drop point AND added
  // again at the default spot.
  const dragged = useRef(false);
  // The drag in flight, so it can be unbound if the palette closes under it —
  // which it does: dropping a widget can collapse a narrow layout's palette, and
  // a popover picker is dismissed while the finger is still down. Left bound, the
  // next move would setGhost into an unmounted component.
  const paletteGesture = useRef<GestureHandle | null>(null);
  useEffect(() => () => {
    paletteGesture.current?.cancel();
    paletteGesture.current = null;
  }, []);

  /**
   * Press → drag → drop, in pointer events, for a finger.
   *
   * Mouse is left alone: it already has HTML5 drag and drop, which carries a
   * drag image and a copy cursor that this cannot reproduce. A press that never
   * travels `TOUCH_SLOP_PX` is not a drag at all — nothing is captured, nothing
   * is drawn, and the click that follows adds the widget the way a tap always
   * has.
   */
  function startTouchDrag(e: ReactPointerEvent<HTMLElement>, t: LayoutObjectType) {
    // Cleared on every press, not only by the click that consumes it. A drag the
    // system cancels is followed by no click at all, and a flag left standing
    // would swallow the next tap on any tile in the list.
    dragged.current = false;
    if (!onDropAt || e.pointerType === "mouse" || e.button !== 0 || !e.isPrimary) return;
    const el = e.currentTarget;
    const startX = e.clientX;
    const startY = e.clientY;
    let moved = false;
    paletteGesture.current = bindGesture(el, e.pointerId, {
      move: (ev) => {
        if (!moved) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < TOUCH_SLOP_PX) return;
          moved = true;
          dragged.current = true;
          onDragStart(t);
        }
        setGhost({ label: LAYOUT_OBJECTS[t].label, x: ev.clientX, y: ev.clientY });
      },
      end: (ev, cancelled) => {
        paletteGesture.current = null;
        setGhost(null);
        if (!moved) return;
        onDragEnd();
        // A cancelled drag places nothing. The caller ignores a point outside the
        // canvas, so letting go over the palette or the inspector is a no-op too.
        if (!cancelled) onDropAt(t, ev.clientX, ev.clientY);
      },
    });
  }

  /** Everything a tile button needs to be clicked, dragged and touch-dragged. */
  function tileProps(t: LayoutObjectType, onAdd: (t: LayoutObjectType) => void) {
    return {
      draggable: true as const,
      // Click adds, drag places. Both reach the same code, so a
      // keyboard user is not stuck with a gesture they cannot make.
      onClick: (e: ReactMouseEvent<HTMLElement>) => {
        // The click that trails a finger drag. See `dragged`. A keyboard activation
        // (detail 0) is never that click, whatever the flag says — the same rule as
        // use-press-drag's claimClick.
        if (dragged.current) {
          dragged.current = false;
          if (e.detail !== 0) return;
        }
        onAdd(t);
      },
      onPointerDown: (e: ReactPointerEvent<HTMLElement>) => startTouchDrag(e, t),
      onDragStart: (e: DragEvent<HTMLElement>) => {
        // Firefox refuses to start a drag without data on the transfer.
        e.dataTransfer.setData("text/plain", t);
        e.dataTransfer.effectAllowed = "copy";
        onDragStart(t);
      },
      onDragEnd,
      // pan-y, not none: the list must still scroll under a finger. A drag onto
      // the canvas travels sideways out of a side list, which this leaves to us.
      // Where the list sits ABOVE or BELOW the canvas the drag is vertical and
      // the browser scrolls instead; tapping to add is the way in.
      style: { touchAction: onDropAt ? ("pan-y" as const) : undefined },
    };
  }

  /** What the finger is carrying. Fixed to the viewport and pointer-events
   *  none, so it never becomes the drop target for its own gesture. */
  const ghostEl = ghost ? (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed z-50 rounded-md border border-line-strong bg-popover px-2 py-1 text-caption2 text-fg shadow-lg"
      style={{ left: ghost.x, top: ghost.y, transform: "translate(-50%, -140%)" }}
    >
      {ghost.label}
    </div>
  ) : null;

  return { tileProps, ghostEl };
}

/** The tinted icon tile, in the colour of the widget's group. */
export function WidgetIcon({ type, className, iconClassName }: { type: LayoutObjectType; className?: string; iconClassName?: string }) {
  const spec = LAYOUT_OBJECTS[type];
  const Icon = ICONS[type];
  const accent = GROUP_ACCENT[spec.group ?? "Layout"];
  return (
    <span
      aria-hidden="true"
      className={cn("flex shrink-0 items-center justify-center rounded-md", className)}
      style={{ background: `color-mix(in srgb, ${accent} 18%, transparent)`, color: accent }}
    >
      <Icon className={iconClassName ?? "size-4"} />
    </span>
  );
}

export function Palette({ types, onAdd, onDragStart, onDragEnd, onDropAt, dimmed, hideUnconfigured, onToggleHideUnconfigured }: PaletteProps) {
  // The palette is a browse, and browsing every group is the wrong job when you
  // already know the widget's name — which is most of the time, after the first
  // week. Home's add-widget sheet already had this box; the predicate behind it
  // is shared (widgetMatchesQuery), so the same words find the same widgets on
  // both surfaces rather than two filters drifting apart.
  const [q, setQ] = useState("");
  const { tileProps, ghostEl } = usePaletteDrag({ onDragStart, onDragEnd, onDropAt });

  const byGroup = PALETTE_GROUP_ORDER.map((g) => ({
    group: g,
    items: types.filter((t) => LAYOUT_OBJECTS[t]?.group === g && widgetMatchesQuery(t, q)),
  })).filter((s) => s.items.length > 0);

  return (
    <div className="flex flex-col gap-0.5 p-1">
      {/* The filters stay put when nothing matches. They used to sit BELOW an
          early return, so a filter that emptied the list took its own off switch
          with it — with a search box that is a dead end: you cannot clear a query
          whose input has vanished. */}
      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        type="search"
        placeholder="Search widgets…"
        aria-label="Search widgets"
        className={cn(
          "mx-1 mb-1 rounded-md border border-line bg-surface px-2 py-1.5 text-caption2 text-fg",
          "placeholder:text-fg-subtle outline-none focus-visible:ring-2 focus-visible:ring-focus",
        )}
      />
      {onToggleHideUnconfigured && (
        <label className="flex cursor-pointer items-center gap-2 px-2 py-1.5 text-caption2 text-fg-muted">
          <Checkbox
            checked={hideUnconfigured ?? false}
            onCheckedChange={() => onToggleHideUnconfigured()}
            className="size-3.5"
          />
          Hide widgets whose integration is not set up
        </label>
      )}
      {byGroup.length === 0 && (
        <p className="p-3 text-caption2 text-fg-subtle">
          Nothing matches the current filter.
        </p>
      )}
      {byGroup.map(({ group, items }) => (
        <div key={group}>
          <p className="px-2 pb-1 pt-2 text-caption2 font-semibold uppercase tracking-wider text-fg-subtle">
            {group}
          </p>
          {items.map((t) => {
            const spec = LAYOUT_OBJECTS[t];
            return (
              <button
                key={t}
                type="button"
                {...tileProps(t, onAdd)}
                title={spec.blurb}
                className={cn(
                  "flex w-full cursor-grab items-start gap-2.5 rounded-md px-2 py-1.5 text-left",
                  "transition-colors duration-(--motion-instant) hover:bg-fill active:cursor-grabbing",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
                  dimmed?.has(t) && "opacity-50",
                )}
              >
                <WidgetIcon type={t} className="mt-0.5 size-7" />
                <span className="min-w-0">
                  <span className="block text-footnote font-medium leading-tight text-fg">
                    {spec.label}
                  </span>
                  <span className="block text-caption2 leading-snug text-fg-subtle">
                    {spec.blurb}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      ))}
      {ghostEl}
    </div>
  );
}
