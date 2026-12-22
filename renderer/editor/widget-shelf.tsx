// The widget shelf: every widget, under the canvas, for as long as the editor is open.
//
// It replaced a popover over the canvas. A popover covers the thing you are
// placing widgets onto and did not close when you clicked it; a shelf below the
// preview never covers anything. The groups run down the left and the widgets
// fill the right, so one group is a click and the 57 are one scroll.
//
// What a tile looks like and how it drags is WidgetIcon's (palette.tsx) and
// usePaletteDrag's (below): the shelf is a second layout of the same tiles, not a second
// implementation of them.

import { useEffect, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";

import { widgetMatchRank, LAYOUT_OBJECTS, PALETTE_GROUP_ORDER, widgetMatchesQuery, type PaletteGroup } from "../main/layout-objects";
import { cn } from "../lib/cn";
import { bindGesture, TOUCH_SLOP_PX, type GestureHandle } from "../lib/pointer-gesture";
import { isMod, isTypingTarget } from "../lib/keyboard-target";
import { Checkbox } from "../components/ui/checkbox";
import { searchShortcutLabel } from "../components/page-tabs";
import { GROUP_ACCENT, WidgetIcon } from "./palette";

/** The drag half of a palette tile: HTML5 drag for a mouse, pointer events for a
 *  finger, and the click that a finger drag must not also fire. */
export interface PaletteDragHandlers {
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

/**
 * Should this keydown open the shelf's search?
 *
 * Cmd/Ctrl+F, with no other modifier. It works from anywhere in the editor --
 * the canvas, a toolbar button, a checkbox -- except from inside a text field
 * that is not the shelf's own search, so someone finding a word inside a
 * textarea or a name box keeps the browser's find.
 */
export function opensShelfSearch(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "target">, searchEl: HTMLElement | null): boolean {
  if (!isMod(e) || e.shiftKey || e.altKey) return false;
  if (e.key !== "f" && e.key !== "F") return false;
  if (!e.target || e.target === searchEl) return true;
  // A text field keeps the browser's find, so finding a word in it is not stolen; a checkbox does not.
  return !isTypingTarget(e.target, { textOnly: true });
}

export interface WidgetShelfProps extends PaletteDragHandlers {
  /** Types to offer. The caller filters (superseded types, hide-unconfigured). */
  types: LayoutObjectType[];
  onAdd: (t: LayoutObjectType) => void;
  /** Types whose integration is not set up: dimmed, still usable. */
  dimmed: Set<LayoutObjectType>;
  /** Hide types whose integration is not set up. Lives here rather than on the
   *  toolbar: a filter belongs beside the list it filters, and the toolbar had
   *  three controls all answering "what can I add?". */
  hideUnconfigured: boolean;
  onToggleHideUnconfigured: () => void;
  folded: boolean;
  onFoldedChange: (folded: boolean) => void;
  /** Bumped by the caller to put the cursor in the search box. The caller
   *  unfolds in the same update, so the box exists by the time this is read. */
  focusSignal: number;
  /** Handed to the caller so its keyboard handler can tell the box from any other field. */
  searchRef: React.RefObject<HTMLInputElement | null>;
  /** Escape from an empty search: back to the canvas. */
  onLeave?: () => void;
}

export function WidgetShelf({
  types, onAdd, dimmed, hideUnconfigured, onToggleHideUnconfigured, folded, onFoldedChange,
  focusSignal, searchRef, onLeave, onDragStart, onDragEnd, onDropAt,
}: WidgetShelfProps) {
  const [q, setQ] = useState("");
  // The widget under the pointer or the keyboard, for the readout.
  const [hover, setHover] = useState<LayoutObjectType | null>(null);
  const [current, setCurrent] = useState<PaletteGroup>(PALETTE_GROUP_ORDER[0]);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const shelfRef = useRef<HTMLElement | null>(null);
  // A click on a group scrolls the pane, and every frame of that scroll would
  // otherwise move `current` through the groups on the way. Held until it settles.
  const jumping = useRef(false);
  const jumpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (jumpTimer.current) clearTimeout(jumpTimer.current); }, []);
  const { tileProps, ghostEl } = usePaletteDrag({ onDragStart, onDragEnd, onDropAt });

  // The signal outlives the shelf: it unmounts when editing ends and remounts on the
  // next edit, and a signal already handled must not grab focus on that remount.
  const handledSignal = useRef(focusSignal);
  useEffect(() => {
    if (focusSignal === handledSignal.current) return;
    handledSignal.current = focusSignal;
    // The whole shelf, not just the box: focus alone scrolls only the search into
    // view, and on a short window the widgets would stay below the fold.
    shelfRef.current?.scrollIntoView?.({ block: "nearest" });
    searchRef.current?.focus({ preventScroll: true });
  }, [focusSignal, searchRef]);

  const needle = q.trim();
  const sections = PALETTE_GROUP_ORDER.map((group) => ({
    group,
    items: types.filter((t) => LAYOUT_OBJECTS[t]?.group === group && widgetMatchesQuery(t, needle)),
  }));
  const visible = sections.filter((s) => s.items.length > 0);
  const total = types.length;
  // What Enter adds: the best match, and among equals the first DRAWN. A name match
  // beats a group match, so "text" adds Text rather than whatever leads Text & time.
  let first: LayoutObjectType | null = null;
  let best = Infinity;
  for (const s of visible) for (const t of s.items) {
    const r = widgetMatchRank(t, needle) ?? Infinity;
    if (r < best) { best = r; first = t; }
  }

  function jumpTo(group: PaletteGroup) {
    // An empty group has nothing to jump to, and highlighting it would point at nothing.
    if (!sections.some((s) => s.group === group && s.items.length > 0)) return;
    setCurrent(group);
    const pane = paneRef.current;
    // Compared rather than put in a selector: a group name carries "/" and "&".
    const sec = pane ? [...pane.querySelectorAll<HTMLElement>("[data-section]")].find((el) => el.dataset.section === group) : undefined;
    if (!pane || !sec) return;
    jumping.current = true;
    if (jumpTimer.current) clearTimeout(jumpTimer.current);
    jumpTimer.current = setTimeout(() => { jumping.current = false; }, 500);
    pane.scrollTop = sec.offsetTop - pane.offsetTop;
  }

  function followScroll() {
    const pane = paneRef.current;
    if (!pane || jumping.current) return;
    let best: PaletteGroup | null = null;
    pane.querySelectorAll<HTMLElement>("[data-section]").forEach((sec) => {
      if (sec.offsetTop - pane.offsetTop <= pane.scrollTop + 8) best = sec.dataset.section as PaletteGroup;
    });
    if (best) setCurrent(best);
  }

  if (folded) {
    return (
      <div className="flex items-center gap-2.5 rounded-lg border border-line bg-surface px-2 py-1.5">
        <button
          type="button"
          onClick={() => onFoldedChange(false)}
          aria-expanded={false}
          className="flex items-center gap-1 rounded-md border border-line-strong bg-field px-2.5 py-1 text-caption1 font-medium text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          Widgets <ChevronUpIcon className="size-3.5" />
        </button>
        <span className="text-caption1 text-fg-muted">
          <span className="font-mono">{total}</span> widgets · <kbd className="rounded border border-line-strong px-1 font-mono text-caption2">{searchShortcutLabel()}</kbd> to search
        </span>
      </div>
    );
  }

  return (
    <section ref={shelfRef} aria-label="Widgets" className="@container/shelf flex min-w-0 flex-col rounded-lg border border-line bg-surface">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-2 py-1.5">
        <div className="relative min-w-36 max-w-65 flex-[0_1_260px]">
          <input
            ref={searchRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              // A key that ends an IME composition belongs to the composition.
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") {
                if (needle && first) onAdd(first);
              } else if (e.key === "Escape") {
                e.preventDefault();
                // Clear first; a second Escape hands the keyboard back.
                if (q) setQ("");
                else { e.currentTarget.blur(); onLeave?.(); }
              }
            }}
            type="search"
            placeholder="Search widgets"
            aria-label="Search widgets"
            aria-keyshortcuts="Meta+F Control+F"
            className={cn(
              "h-7.5 w-full rounded-md border border-line-strong bg-field pl-2.5 pr-12 text-footnote text-fg",
              "placeholder:text-fg-subtle outline-none focus-visible:ring-2 focus-visible:ring-focus",
              // Our own hint sits in this corner; the native clear button would
              // sit under it.
              "[&::-webkit-search-cancel-button]:hidden",
            )}
          />
          <kbd className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border border-line-strong bg-surface px-1 font-mono text-caption2 text-fg-muted">
            {searchShortcutLabel()}
          </kbd>
        </div>
        <label className="flex cursor-pointer items-center gap-1.5 whitespace-nowrap text-caption1 text-fg-muted">
          <Checkbox checked={hideUnconfigured} onCheckedChange={() => onToggleHideUnconfigured()} className="size-3.5" />
          Hide what is not set up
        </label>
        <button
          type="button"
          onClick={() => onFoldedChange(true)}
          aria-expanded
          className="ml-auto flex items-center gap-1 rounded-md border border-line-strong bg-field px-2.5 py-1 text-caption1 font-medium text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          Fold <ChevronDownIcon className="size-3.5" />
        </button>
      </div>

      <div className="flex h-[206px] min-w-0">
        <nav aria-label="Widget groups" className="flex w-42.5 shrink-0 flex-col gap-px overflow-y-auto border-r border-line p-1 quiet-scroll @max-[640px]/shelf:w-30">
          {sections.map(({ group, items }) => (
            <button
              key={group}
              type="button"
              onClick={() => jumpTo(group)}
              aria-current={current === group}
              data-empty={items.length === 0}
              className={cn(
                "flex items-center gap-1.5 rounded-md px-2 py-1 text-left text-caption1 font-medium text-fg-muted coarse:min-h-11",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
                current === group && "bg-accent/15 text-fg",
                items.length === 0 && "opacity-40",
              )}
            >
              <i aria-hidden="true" className="size-2 shrink-0 rounded-xs" style={{ background: GROUP_ACCENT[group] }} />
              <span className="truncate">{group}</span>
              <span className="ml-auto font-mono text-caption2 text-fg-subtle">{items.length}</span>
            </button>
          ))}
        </nav>
        <div ref={paneRef} onScroll={followScroll} className="min-w-0 flex-1 overflow-y-auto px-1.5 py-1 quiet-scroll motion-safe:scroll-smooth">
          {visible.length === 0 && <p className="p-3 text-footnote text-fg-muted">No widget matches.</p>}
          {visible.map(({ group, items }) => (
            <div key={group} data-section={group} className="mb-1.5">
              <div className="flex items-center gap-1.5 px-1.5 py-1 text-caption2 font-semibold uppercase tracking-wider text-fg-muted">
                <i aria-hidden="true" className="size-2 shrink-0 rounded-xs" style={{ background: GROUP_ACCENT[group] }} />
                {group}
                <span className="ml-auto font-mono normal-case tracking-normal text-fg-subtle">{items.length}</span>
              </div>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(170px,1fr))] gap-x-1.5 gap-y-px">
                {items.map((t) => {
                  const spec = LAYOUT_OBJECTS[t];
                  return (
                    <button
                      key={t}
                      type="button"
                      {...tileProps(t, onAdd)}
                      aria-label={`${spec.label}: ${spec.blurb}`}
                      onMouseEnter={() => setHover(t)}
                      onMouseLeave={() => setHover((h) => (h === t ? null : h))}
                      onFocus={() => setHover(t)}
                      onBlur={() => setHover((h) => (h === t ? null : h))}
                      className={cn(
                        "flex w-full min-w-0 cursor-grab items-center gap-2 rounded-md px-1.5 py-1 text-left coarse:min-h-11",
                        "transition-colors duration-(--motion-instant) hover:bg-fill active:cursor-grabbing",
                        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
                        dimmed.has(t) && "opacity-45",
                        // Enter will add this one, so say so.
                        needle && t === first && "ring-1 ring-inset ring-accent",
                      )}
                    >
                      <WidgetIcon type={t} className="size-5.5" iconClassName="size-3.5" />
                      <span className="truncate text-footnote font-medium text-fg">{spec.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div aria-live="polite" className="flex min-h-7 items-center gap-2 border-t border-line px-2.5 py-1 text-caption1 text-fg-muted">
        {hover ? (
          <>
            <b className="font-semibold text-fg">{LAYOUT_OBJECTS[hover].label}</b>
            <span className="truncate">
              {LAYOUT_OBJECTS[hover].blurb}
              {dimmed.has(hover) && " · its integration is not set up, so it will show nothing yet"}
            </span>
          </>
        ) : needle && first ? (
          <>
            <span>Enter adds</span>
            <b className="font-semibold text-fg">{LAYOUT_OBJECTS[first].label}</b>
          </>
        ) : (
          <span>Hover a widget to read what it shows.</span>
        )}
      </div>
      {ghostEl}
    </section>
  );
}
