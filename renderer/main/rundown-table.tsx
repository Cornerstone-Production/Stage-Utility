import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { clamp } from "@main/services/clamp";
import { useResyncOn } from "../lib/use-resync-on";
import type { PcoItemTypeColor } from "../../main/types/stage.js";
import { resolveItemColor, mapPcoColor, washFor, stripeFor } from "./item-color";
import { categoryColor } from "./category-color";
import { resolveRole } from "./role-resolve";
import type { CategoryRole } from "../../main/types/servicecue-roles.js";
import { contentBox, observeResize } from "../lib/use-element-size";

// Shared PCO plan rundown table. Both the "script" View-kind (ServiceCue on a
// display) and the standalone ServiceCue pages render through this so column
// behavior, section-header rows, live-item highlight, and auto-scroll live in
// one place. Callers supply the column spec; this owns the row structure.

const tintStyle = (tint: string | null) =>
  tint ? { background: washFor(tint), boxShadow: `inset 3px 0 0 0 ${stripeFor(tint)}` } : undefined;

/** SERVICE START / END headers get a stronger band than ordinary section rows.
 *  Mirrors the server-side detection in pco-plan-markers (kept loose on purpose). */
export function rundownHeaderKind(title: string): "start" | "end" | null {
  const t = title.trim().toUpperCase();
  if (/\bSERVICE\s+(START|BEGIN)\b|\bSTART OF SERVICE\b/.test(t)) return "start";
  if (/\bSERVICE\s+(END|DISMISS)\b|\bEND OF SERVICE\b/.test(t)) return "end";
  return null;
}

// Department → accent hue for row tinting. Keyword-matched (categories are named
// freely per org) with a NEUTRAL fallback, drawn from the same palette the patch
// sheet offers (PATCH_COLORS in main/types/patch.ts) so departments and devices read
// as one system. Hues are spread amber/green/blue/teal/red for separation at the
// 12%-alpha tint these are used at; no purple or magenta, per the palette rule.
// Must stay 6-digit hex — callers concatenate an alpha suffix (`${color}1f`).
// Row color has ONE source: PCO's item row colors. There is deliberately no
// per-category accent — PCO has no color for a note category (item_note_categories
// carries only name/sequence/frequently_used), so any category color would have been
// invented here rather than read from the plan.

/** Below this the rows stop being readable, and a scrollbar is the lesser evil. */
const MIN_FIT_SCALE = 0.55;
/**
 * Aim a half-percent inside the box rather than exactly at its edge.
 *
 * Cell padding is `px-3` — rem-based, so it does NOT shrink with the type, and
 * the natural width back-derived from the scroll width therefore overstates how
 * much scaling actually buys. Landing exactly on the edge left ~9px of a 1920px
 * table outside the box, which is a horizontal scrollbar for nine pixels: the
 * whole defect, in miniature. Undershooting costs nothing visible.
 */
const FIT_UNDERSHOOT = 0.995;

/**
 * One step of the width fit: the scale to render at next, given what the last
 * render measured. Returns `scale` unchanged when there is nothing to do.
 *
 * Pure, and separated from the hook, because the subtle part is not the DOM work
 * — it is that the step must STRICTLY DECREASE or stop. A draft that applied the
 * undershoot unconditionally made a table that already fit measure 0.995 of
 * itself every pass, so it ratcheted down for ever and the no-op case quietly
 * became a shrink. That is invisible in a screenshot and obvious in a test.
 */
export function nextFitScale(
  { availW, scrollW, scale }: { availW: number; scrollW: number; scale: number },
): number {
  if (availW <= 1) return scale;
  // Fits (within a pixel of rounding): the only exit, and the reason the
  // standalone page with a handful of columns is untouched by any of this.
  if (scrollW <= availW + 1) return scale;
  const natural = scrollW / scale;
  if (natural <= 0) return scale;
  const desired = clamp((availW / natural) * FIT_UNDERSHOOT, MIN_FIT_SCALE, 1);
  return desired < scale - 0.002 ? desired : scale;
}

/**
 * Shrink the rundown's type until the columns fit the box left-to-right.
 *
 * A `w-full` table still lays out `table-layout: auto`, which cannot go narrower
 * than its columns' min-content width — so past a certain column count it
 * overflows however wide the box is. Tailwind's `overflow-y-auto` leaves
 * `overflow-x: visible`, which CSS then COMPUTES to `auto`, so the overflow
 * showed up as a horizontal scrollbar on a stage display: the last department
 * columns simply were not on screen, and nobody scrolls a wall monitor.
 *
 * Fitting the type rather than the columns is deliberate. `table-layout: fixed`
 * would also guarantee the fit, but it hands every column an equal share of the
 * leftover, so the Item column — titles, key/BPM, and the description — would get
 * the same width as "Video". Auto layout's content-proportional sizing is what
 * makes the rundown readable; this keeps it and scales the whole thing down.
 *
 * The base size is MEASURED, never assumed, because the two surfaces set it
 * differently: the page through a viewport clamp on the table, an embedded view
 * through an inherited font-size on its wrapper. Measuring means this is a no-op
 * — no inline size at all — whenever the table already fits, so the standalone
 * page with a handful of columns renders exactly as it did before.
 *
 * Back-derives the natural width from the live scroll width. Its own measurement,
 * not fit-to-box.ts: this scales a whole table's width to its container, where that
 * one sizes text by bisection.
 */
function useFitWidth(wrapRef: React.RefObject<HTMLDivElement | null>, width: number, deps: unknown[], enabled = true): number {
  const [scale, setScale] = useState(1);

  // Start every fit from unscaled. A `w-full` table always fills its box, so once
  // it fits there is NO slack left to measure — nothing would ever tell the fit it
  // could grow back, and a scale chosen for a narrow settings preview would stick
  // for ever after the box got wider. Resetting on change is what makes it
  // reversible without needing to detect slack that does not exist.
  //
  // During render, not in an effect: an effect would paint one frame at the old
  // scale before correcting, which on a stage display is the rundown visibly
  // jumping size on every resize.
  useResyncOn([width, ...deps], () => setScale(1));

  // Shrink one step per render, and only ever DOWNWARD. An earlier draft let the
  // scale move either way and applied the undershoot unconditionally — so a table
  // that already fit still measured 0.995 of itself every pass and ratcheted down
  // for ever, quietly turning the no-op case into a 4% shrink. Monotone descent
  // from a known start cannot oscillate: it stops when the table fits, or at the
  // floor.
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || !enabled) return;
    const next = nextFitScale({ availW: wrap.clientWidth, scrollW: wrap.scrollWidth, scale });
    if (next !== scale) setScale(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wrapRef, scale, width, enabled, ...deps]);

  return enabled ? scale : 1;
}

/** The nearest ancestor that actually scrolls vertically, or null. */
export function nearestScroller(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (p.scrollHeight <= p.clientHeight) continue;
    const oy = getComputedStyle(p).overflowY;
    if (oy === "auto" || oy === "scroll" || oy === "overlay") return p;
  }
  return null;
}

/**
 * Centre a row in its own scroll container, and move nothing else.
 *
 * `Element.scrollIntoView` adjusts EVERY scrollable ancestor, which is fine on a
 * page that owns the screen and wrong inside a layout object: an embedded rundown
 * scrolling itself would also scroll the page around it. Computing the offset
 * against one container keeps the effect where it belongs.
 *
 * `scale` is what an ancestor's transform does to every rect (a layout's canvas
 * scaled to its screen): rects come back scaled, while scrollTop and clientHeight
 * are in the scroller's own pixels. 1 is no transform.
 *
 * Exported for the guard — the arithmetic is the part worth pinning.
 */
export function rowScrollTop(rowTop: number, rowHeight: number, scrollerTop: number, scrollerScrollTop: number, scrollerHeight: number, scale = 1): number {
  const offsetWithin = (rowTop - scrollerTop) / scale + scrollerScrollTop;
  return Math.max(0, offsetWithin - (scrollerHeight - rowHeight / scale) / 2);
}

/**
 * Centre `row` in its scroller: animated when `smooth`, at once otherwise.
 *
 * At once is a scrollTop write rather than `scrollTo({ behavior })`: an old panel
 * engine has no Element.scrollTo, and one that has it may not know every
 * behavior value. Smooth asks for scrollTo only where there is one.
 */
function scrollRowIntoView(row: HTMLElement, smooth: boolean): void {
  const scroller = nearestScroller(row);
  if (!scroller) return;
  const r = row.getBoundingClientRect();
  const s = scroller.getBoundingClientRect();
  // The rect is the border box, scaled; offsetHeight is the same box, unscaled.
  // jsdom, or a box with no layout, answers 0/0: no scale.
  const k = s.height / scroller.offsetHeight;
  const top = rowScrollTop(r.top, r.height, s.top, scroller.scrollTop, scroller.clientHeight, Number.isFinite(k) && k > 0 ? k : 1);
  if (smooth && typeof scroller.scrollTo === "function") scroller.scrollTo({ top, behavior: "smooth" });
  else scroller.scrollTop = top;
}

/** Keys that scroll whatever has the focus. */
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

/**
 * Keep the live row centred, and leave a person who scrolled by hand alone.
 *
 * Two kinds of change move the row.
 *
 * `resume` is what auto-scroll has always followed: the live item, the rows (a
 * refetch hands over new ones, which is also how a display opened mid-service
 * finds its row once the rundown lands after mount) and the text size. Each
 * scrolls whatever the person did, as it always has: a new live item is the
 * moment to follow again. The first scroll after mount is at once (the page
 * opens on the live row rather than animating down from the top of the plan);
 * every later one animates.
 *
 * `layout` is the rundown settling under a row that has not changed: the box's
 * width (and so the shape it picks), the department columns arriving in a read of
 * their own, the width fit shrinking the type a step per render, a web font
 * loading (the measured height). Measured once, the row was scrolled to where a
 * layout about to change had put it, and on a wall it was often off screen when
 * the layout landed. These re-centre at once, and never over a hand scroll. Both
 * in one commit (a refetch that brings columns with the item that went live) is
 * a `resume`: its animation is not overwritten by the instant one.
 *
 * A hand scroll is told by its input, not by watching scrollTop: this hook's own
 * smooth scroll moves scrollTop too, and the browser's scroll anchoring moves it
 * when rows above grow. A wheel or touch drag over the rundown's scroller, a
 * press on the scroller itself (its scrollbar; a press on a row is not one), or a
 * scrolling key. The next `resume` change clears it.
 */
function useKeepLiveRowCentred(
  rowRef: React.RefObject<HTMLElement | null>,
  wrapRef: React.RefObject<HTMLDivElement | null>,
  enabled: boolean,
  resume: { currentItemId: string | null | undefined; items: unknown; textScale: number },
  layout: { width: number; height: number; fitScale: number; columnKeys: string; textSizeClass: string },
): void {
  const scrolledRef = useRef(false);
  const byHandRef = useRef(false);

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!enabled || !wrap) return;
    const doc = wrap.ownerDocument;
    // Every wheel and touchmove in the document lands here, nearly all of them
    // nowhere near the rundown, and finding the scroller reads layout and computed
    // style up the ancestors. It is found per event and never kept: the nearest
    // scroller changes (a plan that grows until its own body scrolls, under a
    // canvas that scrolled first), and a kept one would be the wrong object from
    // then on. What spares the reads is the early return once a hand scroll is noted.
    const scroller = () => nearestScroller(wrap);
    const within = (t: EventTarget | null) => {
      const s = scroller();
      return !!s && !!t && s.contains(t as Node);
    };
    // Nothing to learn once a hand scroll is noted: the next `resume` clears it.
    const onDrag = (e: Event) => { if (!byHandRef.current && within(e.target)) byHandRef.current = true; };
    const onPress = (e: Event) => { if (!byHandRef.current && e.target != null && e.target === scroller()) byHandRef.current = true; };
    const onKey = (e: KeyboardEvent) => {
      if (byHandRef.current) return;
      if (SCROLL_KEYS.has(e.key) && (within(e.target) || e.target === doc.body)) byHandRef.current = true;
    };
    const listen: [string, (e: Event) => void][] = [["wheel", onDrag], ["touchmove", onDrag], ["mousedown", onPress], ["keydown", onKey as (e: Event) => void]];
    // Passive: they only note that a person is scrolling, and never stop it. An
    // engine that predates the options object reads it as `capture`, which it is.
    const opts = { capture: true, passive: true };
    for (const [type, fn] of listen) doc.addEventListener(type, fn, opts);
    return () => { for (const [type, fn] of listen) doc.removeEventListener(type, fn, opts); };
  }, [wrapRef, enabled]);

  const { currentItemId, items, textScale } = resume;
  const { width, height, fitScale, columnKeys, textSizeClass } = layout;
  // What the last scroll followed, to tell a `resume` change from a `layout` one
  // when both land in one commit: the resume wins, its smooth scroll is not
  // overwritten by an instant one. null while disabled, so enabling is a resume.
  const followedRef = useRef<typeof resume | null>(null);
  useLayoutEffect(() => {
    if (!enabled) { followedRef.current = null; return; }
    const prev = followedRef.current;
    followedRef.current = { currentItemId, items, textScale };
    const resumed = !prev || prev.currentItemId !== currentItemId || prev.items !== items || prev.textScale !== textScale;
    if (resumed) byHandRef.current = false;
    else if (byHandRef.current) return;
    const row = rowRef.current;
    if (!row) return;
    scrollRowIntoView(row, resumed && scrolledRef.current);
    scrolledRef.current = true;
  }, [rowRef, enabled, currentItemId, items, textScale, width, height, fitScale, columnKeys, textSizeClass]);
}

export interface RundownColumn {
  key: string;
  header: string;
  align?: "left" | "right";
  /** CSS width (e.g. "4rem"). */
  width?: string;
  headerClassName?: string;
  cellClassName?: string;
  /** The column's ink, split from `cellClassName` because both shapes draw it: the
   *  table puts it on the cell, the stacked shape on the value beside the column's
   *  label. Absent = the stacked shape's default, `text-fg-muted`. */
  textClassName?: string;
  render: (item: PlanItemDTO, ctx: RundownCellContext) => ReactNode;
}

/** The three shapes the rundown takes, by the width of its box. */
export type RundownShape = "stacked" | "compact" | "full";

export interface RundownCellContext {
  isCurrent: boolean;
  /** Which shape this cell is drawn in. The stacked shape sets every column's value
   *  in `text-caption2`, so a cell that must read at the same size as the other
   *  columns' values (the item's notes) has to know. */
  shape: RundownShape;
}

export function RundownTable({
  items,
  columns,
  currentItemId,
  itemTypeColors,
  rowColor,
  accentRole,
  roles,
  footer,
  autoScroll = true,
  everyColumn = false,
  textSizeClass = "text-[clamp(0.8rem,1.6vmin,1.1rem)]",
  textScale = 1,
}: {
  items: PlanItemDTO[];
  columns: RundownColumn[];
  currentItemId?: string | null;
  /** Tint a row when this note category has content for the item (department focus). */
  /** PCO's item row colors for this service type (see item-color.ts). */
  itemTypeColors?: PcoItemTypeColor[];
  /** What colors this layout's rows. Absent = "pco". */
  rowColor?: "pco" | "category" | "none";
  /** Role whose presence tints a row, when rowColor === "category". */
  accentRole?: string | null;
  /** Category roles, needed to resolve accentRole against this item's notes. */
  roles?: CategoryRole[];
  /** Optional sticky bottom band (e.g. total time), spanning all columns. */
  footer?: import("react").ReactNode;
  autoScroll?: boolean;
  /** Draw every column at any width, Clock included. The layouts editor's preview
   *  shows exactly what the layout's chips say; everywhere else a narrow table
   *  drops the Clock first. */
  everyColumn?: boolean;
  textSizeClass?: string;
  /**
   * The operator's text size as a multiplier (1.5 = 150%), on top of
   * `textSizeClass`. 1 changes nothing at all.
   *
   * Above 1 the width fit stands down. The fit shrinks the type until the
   * columns fit, which would hand back exactly what the operator just asked
   * for: with it running, A+ on a wide layout would do nothing. A size past
   * 100% is a choice to read bigger text, and a layout too wide for it scrolls
   * sideways. At or below 1 the fit still applies, to the already-reduced size.
   */
  textScale?: number;
}) {
  const currentRef = useRef<HTMLTableRowElement | null>(null);

  // Measured on the table's own wrapper, not the viewport: this also renders inside
  // the settings live preview, which is a narrow container on a wide screen — a
  // viewport media query would get that case exactly backwards.
  const wrapRef = useRef<HTMLDivElement>(null);
  // Measured before the first paint, so the first frame already has the shape
  // its box calls for: a 1280 placeholder drew the wide table on a narrow box for
  // a frame, and the live row was scrolled to where that table put it. The height
  // is followed too: it is how a web font, or anything else outside React,
  // moving the rows reaches the auto-scroll.
  const [box, setBox] = useState({ width: 1280, height: 0 });
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = (entry?: ResizeObserverEntry) => {
      const { width: w, height: h } = contentBox(el, entry);
      // A box with no width yet (no layout, or not shown) keeps the default shape.
      const next = { width: w || 1280, height: h };
      setBox((prev) => (prev.width === next.width && prev.height === next.height ? prev : next));
    };
    measure();
    return observeResize(el, measure);
  }, []);
  const width = box.width;
  // No page max-width anywhere: a centerd column leaves dead margins on a stage panel
  // and shrinks the text relative to the viewport. The SHAPE changes instead.
  // From the width the table actually has: inside a zoomed element the wrapper's
  // own width is `textScale` times what the table can use, so 150% on a 1100px
  // screen is laid out as 733px and must pick the shape for 733.
  const usable = width / textScale;
  const shape: RundownShape = usable < 640 ? "stacked" : usable < 1024 ? "compact" : "full";
  // Re-fit whenever the column set or the row content changes: both move the
  // natural width, and neither is a resize the observer would see.
  const fitScale = useFitWidth(wrapRef, width, [shape, columns.length, items.length, textSizeClass, textScale], textScale <= 1);
  // Applied by CSS `zoom` on an element inside the measured wrapper, not by a
  // font-size: the rundown's chrome (section headers, the key/BPM line, item
  // notes, the footer) is sized in fixed px tokens that a font-size multiplier
  // never reaches, and the operator asked for every column, the clock and the
  // item details to grow together. Zoom also scales the cell padding with the
  // text, as browser zoom does. No style at all at 1.
  const zoomStyle = textScale === 1 ? undefined : { zoom: textScale };
  // Compact drops the clock (a projected time, the least load-bearing column) before
  // it touches anything an operator reads off the page.
  const shownColumns = shape === "full" || everyColumn ? columns : columns.filter((c) => c.key !== "clock");

  const source = rowColor ?? "pco";
  /** The color for one row, from whichever source this layout selected. */
  const tintFor = (it: PlanItemDTO): string | null => {
    if (source === "none") return null;
    if (source === "category") {
      // Tinted only where this layout's role actually has something to say — resolved
      // through the role so it works whatever this service type calls the category.
      const role = roles?.find((r) => r.id === accentRole);
      if (!role || !resolveRole(role, it.notesByCategory)) return null;
      return categoryColor(role.name);
    }
    const pco = resolveItemColor(it, itemTypeColors);
    return pco ? mapPcoColor(pco) : null;
  };
  // Keep the live item in view. It scrolls the rundown's OWN scroller rather
  // than calling scrollIntoView, which walks every scrollable ancestor: embedded
  // in a layout that can drag the whole page, moving objects that have nothing to
  // do with the rundown.
  useKeepLiveRowCentred(currentRef, wrapRef, autoScroll,
    { currentItemId, items, textScale },
    // The columns by their keys, not the array: a caller rebuilds the array when a
    // column's values change (the SPL history lands as an item ends), and that is
    // no new column. Keyed on the array, that push cut the item change's smooth
    // scroll short with a jump. A value that does move the rows moves the height.
    { width, height: box.height, fitScale, columnKeys: columns.map((c) => c.key).join(" "), textSizeClass });

  if (shape === "stacked") {
    return (
      <div ref={wrapRef} className={textSizeClass}>
      <div className="flex flex-col" style={zoomStyle}>
        {items.map((it) => {
          const isCurrent = currentItemId != null && currentItemId === it.id;
          if (it.itemType === "header") {
            const kind = rundownHeaderKind(it.title);
            return (
              <div
                key={it.id}
                className={`px-3 py-1.5 text-caption1 font-semibold uppercase tracking-wider ${kind ? "bg-white/[0.1] text-fg" : "bg-white/[0.06] text-fg-muted"}`}
              >
                {it.title}
              </div>
            );
          }
          const rowTint = isCurrent ? null : tintFor(it);
          return (
            <div
              key={it.id}
              ref={isCurrent ? (currentRef as unknown as React.Ref<HTMLDivElement>) : undefined}
              className={`flex flex-col gap-0.5 border-b border-line px-3 py-2 ${isCurrent ? "bg-live-9/10" : ""}`}
              style={tintStyle(rowTint)}
            >
              {shownColumns.map((c) => {
                const body = c.render(it, { isCurrent, shape });
                if (body == null || body === "") return null;
                // Every column keeps its header as a label, since the columns are gone.
                return c.key === "title" ? (
                  <div key={c.key}>{body}</div>
                ) : (
                  <div key={c.key} className="flex gap-1.5 text-caption2">
                    <span className="shrink-0 text-fg-subtle">{c.header}</span>
                    <span className={`min-w-0 whitespace-pre-line ${c.textClassName ?? "text-fg-muted"}`}>{body}</span>
                  </div>
                );
              })}
            </div>
          );
        })}
        {footer && <div className="px-3 py-2 text-caption1 text-fg-muted">{footer}</div>}
      </div>
      </div>
    );
  }

  return (
    // The size lives on the WRAPPER so the table can express its fit as a plain
    // percentage of it. Setting an inline px size on the table instead would mean
    // measuring the class's computed size first and re-deriving it on every
    // resize; a percentage resolves against the inherited size by itself, and is
    // exactly a no-op at scale 1.
    <div ref={wrapRef} className={textSizeClass}>
    <div style={zoomStyle}>
    <table className="w-full border-collapse" style={{ fontSize: `${fitScale * 100}%` }}>
      <thead className="sticky top-0 z-10 bg-[var(--kiosk-surface-1)] text-fg-subtle">
        <tr className="text-left">
          {shownColumns.map((c) => (
            <th
              key={c.key}
              className={`px-3 py-2 font-medium ${c.align === "right" ? "text-right" : ""} ${c.headerClassName ?? ""}`}
              style={c.width ? { width: c.width } : undefined}
            >
              {c.header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {items.map((it) => {
          if (it.itemType === "header") {
            const kind = rundownHeaderKind(it.title);
            return (
              <tr key={it.id} className={kind ? "bg-white/[0.1]" : "bg-white/[0.06]"}>
                <td
                  colSpan={shownColumns.length}
                  className={`px-3 py-1.5 text-caption1 font-semibold uppercase tracking-wider ${kind ? "text-fg" : "text-fg-muted"}`}
                >
                  {it.title}
                </td>
              </tr>
            );
          }
          const isCurrent = currentItemId != null && currentItemId === it.id;
          // Row tint when the accent department has content here (not while the
          // live-item highlight already owns the row).
          // ONE source per row, chosen by the layout — never both. A row carrying two
          // colors is more information than a line on a stage display can hold.
          // A live item outranks either: a running item stays the most prominent row.
          const rowTint = isCurrent ? null : tintFor(it);
          return (
            <tr
              key={it.id}
              ref={isCurrent ? currentRef : undefined}
              className={`border-b border-line align-top ${isCurrent ? "bg-live-9/10" : ""}`}
              // Stripe carries the hue at full strength (legible at distance); the
              // wash groups the row without lifting the background into the text.
              // PCO's palette is authored for a white table, so both are needed.
              style={tintStyle(rowTint)}
            >
              {shownColumns.map((c) => (
                <td
                  key={c.key}
                  className={`px-3 py-2 ${c.align === "right" ? "text-right tabular-nums" : ""} ${c.cellClassName ?? ""} ${c.textClassName ?? ""}`}
                >
                  {c.render(it, { isCurrent, shape })}
                </td>
              ))}
            </tr>
          );
        })}
      </tbody>
      {footer != null && (
        <tfoot className="sticky bottom-0 z-10 bg-[var(--kiosk-surface-1)]">
          <tr>
            <td colSpan={shownColumns.length} className="px-3 py-2 border-t border-line text-caption1 font-semibold uppercase tracking-wider text-fg-muted">
              {footer}
            </td>
          </tr>
        </tfoot>
      )}
    </table>
    </div>
    </div>
  );
}
