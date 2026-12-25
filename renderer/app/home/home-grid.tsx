// Home's widget grid.
//
// Three columns, four preset tile shapes, and no canvas — see home-cards.ts for
// why those four and not a width field.
//
// Every card is drawn by the SHARED renderer (ObjectContent), so a clock on Home
// and a clock on a wall are the same component with the same styling. That is
// what makes "add any widget to Home" a real sentence rather than a promise
// about a second widget set.

import { type CSSProperties, type ReactNode } from "react";
import { EllipsisIcon } from "lucide-react";
import type { LayoutDTO, LayoutObject } from "@main/types/views";
import { HOME_VIEW_ID } from "@main/services/home-view";

import { ObjectContent, boxStyle, statusCtx, useLayoutData } from "../../main/layout-renderer";
import type { LayoutRenderCtx } from "../../main/layout-renderer";
import { COLUMNS, SIZES, cardLabel, sizeOf } from "./home-cards";
import { boxesForPage, rowsNeeded, type Box } from "./home-placement";
import { useSlideOnMove } from "../../lib/use-slide-on-move";
import { useContextMenuTrigger } from "../../components/ui/context-menu-trigger";
import { useCoarsePointer } from "../../lib/use-media-query";
import { ExpandableTile } from "./expanded/expandable-tile";

/**
 * The widget's own styling MINUS everything Home supplies itself: the frame AND
 * the ground.
 *
 * ON HOME, A WIDGET WEARS HOME'S CARD. A display widget's styling is written for
 * a black wall — a dark ground, a canvas-relative radius, and white text. Every
 * one of those is wrong on an app page that can be light:
 *
 *  - Radius and hairline are fractions of CANVAS height, so two tiles of the
 *    same size came out with different corners: 10.656px against Home's 12px.
 *  - The ground is dark. On a light page that is a black slab in a white grid,
 *    and Home's own cards — which use the app's translucent surface token —
 *    went fully transparent with white text on them, about 1.07:1. Invisible.
 *
 * So Home supplies radius, hairline and ground from the app's card tokens, and
 * the widget supplies its content. Padding, opacity, shadow and alignment are
 * still the object's.
 *
 * Colour that carries STATE still comes through: a recording widget's red is
 * painted by Readout's filled variant, inside the card, not by this background.
 * Colour that is decoration does not survive onto Home — one grid of tiles that
 * reads in both themes beats per-widget tinting that only works in one.
 *
 * Subtracts, with two additions: `position: relative`, which is what makes
 * "inside the card" true rather than aspirational, and the theme's ink for a
 * widget that names no colour. See the notes on each below.
 */
export function cardFrame(o: LayoutObject, H: number): CSSProperties {
  const {
    borderRadius: _fromCanvas,
    border: _alsoFromCanvas,
    background: _writtenForABlackWall,
    ...rest
  } = boxStyle(o, H);
  // POSITIONED, so that "inside the card" above is true rather than aspirational.
  //
  // Readout lays its whole composition out `position: absolute; inset: 0`, and
  // paints the filled ground inset:0 inside THAT — so the pair reach whatever
  // box the composition resolves against, which is the nearest POSITIONED
  // ancestor. On a canvas that is the object's own wrapper, so the ground lands
  // in the wrapper's PADDING box and the card's hairline stays drawn outside it.
  //
  // This frame was static, so on Home the composition resolved against the grid
  // cell OUTSIDE it — the frame's BORDER box — and the ground covered the
  // border on all four sides: a recording widget lost the edge its unfilled
  // neighbour in the next tile still had. Measured in a browser: frame and
  // ground both 437x120 at the same origin, against 435x118 after this.
  //
  // The frame's own `overflow: hidden` did not save it. An absolutely positioned
  // element whose containing block is an ANCESTOR of the clipping box is not
  // clipped by it.
  //
  // Every child of the frame moves, not only the filled ones — an unfilled
  // composition was simply overlapping a 1px border invisibly.
  //
  // Home's OWN cards get this from a Tailwind class instead — see STAT_CARD in
  // cards.tsx, whose comment says the same thing. It is an inline style here
  // because that is the half a test can read: jsdom loads no stylesheet, so a
  // `relative` in the className resolves to "static" and a containing-block
  // guard over it would pass on the bug.
  // And the ink a widget without a colour of its own draws: the theme's, not
  // the wall's white. See DEFAULT_INK in layout-renderer.tsx.
  return { ...rest, position: "relative", ["--layout-ink" as string]: "var(--color-fg)" };
}

/**
 * The element a Home widget's card is drawn on, and the containing block for
 * everything the widget draws inside it.
 *
 * A component rather than a div spelled out in the grid, so the guard in
 * card-frame-containing-block.test.tsx renders the REAL frame. Written inline,
 * the only thing tying `cardFrame` to the element that needs it was a spread
 * somebody could drop with every test still green.
 *
 * boxStyle is what paints a widget's frame — background, hairline, radius. On a
 * canvas the object wrapper applies it; rendering ObjectContent alone left every
 * Home card transparent and edge-to-edge, which read as "the card look did not
 * ship" rather than "Home forgot the box".
 *
 * The FRAME itself comes from Home, not from the object. Radius and border width
 * on a canvas are fractions of canvas height, so a widget landed at 10.66px
 * radius and a 0.08 hairline while Home's own cards used the app's 12px and
 * 0.09 — measured, and visible as tiles whose edges do not agree. Colour still
 * comes from the object, so a red-preset widget stays red.
 */
export function CardFrame({ o, children }: { o: LayoutObject; children: ReactNode }) {
  return (
    <div
      className="rounded-xl border border-line bg-surface"
      style={{ ...cardFrame(o, NOMINAL_H), width: "100%", height: "100%", overflow: "hidden" }}
    >
      {children}
    </div>
  );
}

/** One grid row, in pixels. Two of these plus a gap is a Large or an XL. */
/**
 * One grid row, in pixels.
 *
 * 120, not 104: a Small tile holds a caption, a value and a sub-line, and at 104
 * the shortest of those — 'SCREENS / 4/5 / one or more offline' — stood 14px
 * proud of its box. A widget cannot scroll and must not clip, so the row is
 * sized to the smallest complete widget rather than the widget trimmed to fit.
 */
export const ROW_PX = 120;

/**
 * The gutter between cards, in px.
 *
 * ONE constant, exported, because two of them existed: the CSS below read a
 * file-local `GAP_PX` while home-route's pointer-to-cell hit-testing imported a
 * separate `GRID_GAP_PX`. They held the same 12 and nothing tied them together,
 * so changing the gutter in one place would have left dropped cards landing in
 * the wrong cell with nothing to show for it.
 */
export const GRID_GAP_PX = 12;

/**
 * The nominal canvas height a Home card's styling is measured against.
 *
 * Every layout style is a fraction of canvas height — a readout's font is 0.06,
 * a card's radius 0.0148 — so Home has to name a height for those fractions to
 * mean anything. Six rows: a default 0.06 readout lands at about a third of a
 * one-row tile, which is the proportion the canvas already produces at a normal
 * dashboard size. The value's own auto-fit takes it from there.
 */
const NOMINAL_H = ROW_PX * 6;

/**
 * The render context, built once for the whole grid.
 *
 * useLayoutData gates its subscriptions on the types actually present in the
 * layout, so a Home with no SPL meter never opens an SPL subscription — the same
 * efficiency rule every other surface follows.
 */
function useHomeCtx(
  layout: LayoutDTO,
  menuCardId: string | null | undefined,
  choosePress: ((objectId: string) => void) | undefined,
): LayoutRenderCtx | null {
  // HOME_VIEW_ID, matching `embedChain` below: the gate walks embedded layouts
  // under the same cycle/depth limiter the renderer uses, so seeding it with
  // nothing would give the gate one more level of budget than the render and
  // subscribe for a tile Home refuses to draw.
  const d = useLayoutData(layout, HOME_VIEW_ID);
  // No state yet — the caller renders nothing rather than a grid of dashes.
  if (!d.state) return null;
  // Assembled exactly as LayoutRenderer assembles it — the renamed fields, the
  // status channels statusCtx unpacks, and the four Home supplies itself.
  // Spelled out rather than spread-and-cast, so a new context field is a compile
  // error here instead of an undefined at runtime on somebody's front page.
  return {
    ...statusCtx(d),
    state: d.state,
    propresenter: d.propresenterStatus.value,
    propInstances: d.propInstances,
    pcoLive: d.pcoLive,
    pcoLiveKnown: d.pcoLiveKnown,
    propresenterKnown: d.propresenterStatus.known,
    transcript: d.transcript,
    spl: d.spl,
    pvp: d.pvp,
    osc: d.osc,
    peopleCount: d.peopleCount,
    serviceLow: d.serviceLow,
    serviceAttendance: d.serviceAttendance,
    servicePeak: d.servicePeaks.occupancy,
    servicePeakAttendance: d.servicePeaks.attendance,
    serviceTimeline: d.serviceTimeline,
    wireless: d.wireless,
    now: d.now,
    ndiSource: null,
    // Home is a page of tiles, not a real kiosk display — a card's Video widget
    // must never refuse to play a B-frame feed because of a WALL's own "Use HLS
    // on this screen" switch.
    allowHls: true,
    // Home is not a screen, so it is in no message group.
    screen: null,
    H: NOMINAL_H,
    // Home is the operator's own screen: controls fire and drill-downs work.
    // HomeGridView turns this off while the page is being arranged.
    interactive: true,
    // And it IS Home — the flag the streaming cards read to know they are tiles
    // on a page of tiles rather than widgets on a wall.
    home: true,
    // Home IS the outermost view, so it is ON the chain rather than absent from
    // it: a card embedding Home would otherwise draw a second Home inside itself
    // and only the depth cap would stop it.
    embedChain: [HOME_VIEW_ID],
    // Home is a page of tiles, not a tile inside somebody else's, so a card that
    // embeds a view carries its own expand control.
    insideEmbedTile: false,
    placed: undefined,
    // The one caller that actually populates this — see LayoutRenderCtx. Read
    // by a card's own chart to stop tracking the pointer under the menu that
    // right-clicking that same card just opened.
    activeCardMenuId: menuCardId,
    // Home has no inspector, so a Button with nothing chosen is chosen from here.
    choosePress,
  };
}

/**
 * One card's cell — its own component, not inline in `.map()`, because it
 * needs its OWN long-press timer. A shared hook called once for the whole
 * grid could not tell which card a press landed on.
 *
 * The long press and the drag in home-route's `startCardDrag` are two
 * different gestures reading the SAME pointer sequence, and closing the gap
 * between them takes two things working together, not one number: the hook's
 * own cancel threshold is passed 4px here to MATCH the drag's own start
 * threshold, and — because a finger that drifts 5-7px and then holds still
 * would otherwise clear this hook's cancel check while still being under a
 * live drag, reproduced by moving 5px and holding 500ms — `startCardDrag`
 * is handed this hook's `cancel()` and calls it the instant ITS gesture
 * actually starts, so the invariant does not depend on the two thresholds
 * staying numerically equal.
 */
export function HomeCardCell({
  card,
  w,
  h,
  box,
  onCardContextMenu,
  chrome,
  children,
}: {
  card: LayoutObject;
  w: number;
  h: number;
  box: Box | undefined;
  onCardContextMenu?: (card: LayoutObject, point: { x: number; y: number }) => void;
  /** The editor's per-card overlay, given this cell's own `cancel()` so a drag
   *  starting under the overlay can kill a long press already being timed. */
  chrome?: (card: LayoutObject, cancelPress: () => void) => ReactNode;
  children: ReactNode;
}) {
  const trigger = useContextMenuTrigger((pt) => onCardContextMenu?.(card, pt), { cancelPx: 4 });
  const isCoarse = useCoarsePointer();

  return (
    <div
      className="home-card group/card relative min-w-0"
      style={{
        // Explicit cells, so a gap the operator left stays a gap. The narrow
        // breakpoints below throw both away and let it flow — a column chosen
        // on a three-wide page is not a column on a phone.
        gridColumn: box ? `${box.col} / span ${w}` : `span ${w}`,
        gridRow: box ? `${box.row} / span ${h}` : `span ${h}`,
        ["--card-w" as string]: String(w),
        ["--card-h" as string]: String(h),
        ...trigger.style,
      }}
      data-card-id={card.id}
      onContextMenu={onCardContextMenu ? trigger.onContextMenu : undefined}
      onPointerDown={onCardContextMenu ? trigger.onPointerDown : undefined}
      onPointerMove={onCardContextMenu ? trigger.onPointerMove : undefined}
      onPointerUp={onCardContextMenu ? trigger.onPointerUp : undefined}
      onPointerCancel={onCardContextMenu ? trigger.onPointerCancel : undefined}
      onClickCapture={onCardContextMenu ? trigger.onClickCapture : undefined}
    >
      {children}
      {chrome?.(card, trigger.cancel)}
      {/* The ⋯ button: on touch, this menu's only other way in is a 500ms
       *  hold, which nothing on screen says to do. Mouse users see nothing —
       *  useCoarsePointer is false for them, and they already have the
       *  right-click they always had. */}
      {isCoarse && onCardContextMenu && (
        <button
          type="button"
          aria-label={`${cardLabel(card)} options`}
          className="absolute right-1 top-1 z-[1] grid size-11 shrink-0 place-items-center rounded-md text-fg-subtle opacity-80 hover:bg-fill-active hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          onClick={(e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            onCardContextMenu(card, { x: r.right, y: r.bottom });
          }}
        >
          <span className="grid size-8 place-items-center rounded-md bg-bg/80 backdrop-blur">
            <EllipsisIcon className="size-4" />
          </span>
        </button>
      )}
    </div>
  );
}

/** What HomeGrid takes: everything the grid draws from, minus the context it builds. */
export interface HomeGridProps {
  layout: LayoutDTO;
  /** The cards to draw, already filtered and ordered by the caller. */
  cards: readonly LayoutObject[];
  /** Per-card overlay — the editor's controls. Absent when not editing. Given
   *  the card's own `cancel()` — see `HomeCardCell` — so a drag starting under
   *  the overlay can kill a long press already being timed on the same cell. */
  chrome?: (o: LayoutObject, cancelPress: () => void) => ReactNode;
  /** Placements to draw INSTEAD of the stored ones — the live preview of a drag
   *  in progress, so the page shows what dropping here would do. */
  boxes?: readonly Box[];
  /** Slide cards between cells rather than jumping. On during a drag. */
  animate?: boolean;
  /** The grid element itself, for turning a pointer position into a cell. */
  gridRef?: (el: HTMLDivElement | null) => void;
  /** Right-click, long-press, or a tap of the card's ⋯ button. On the WRAPPER,
   *  not on the widget: a widget is drawn by the shared renderer and some of
   *  them are interactive, so putting the handler inside would mean each one
   *  had to remember to forward it. A POINT, not the triggering event — a
   *  long press and a button tap have no shared event shape, only a place the
   *  menu should open. */
  onCardContextMenu?: (card: LayoutObject, point: { x: number; y: number }) => void;
  /** The id of the card whose menu `onCardContextMenu` opened, so its own
   *  widget can be told to stop tracking the pointer under it. The caller owns
   *  the menu's whole lifecycle (position, items, close) — this is only the
   *  one bit of that state a widget underneath needs to see. */
  menuCardId?: string | null;
  /** Open the sheet that chooses what a Button with nothing chosen presses, from
   *  tapping its tile. Absent where Home cannot be edited. */
  onChoosePress?: (objectId: string) => void;
}

/**
 * The grid as HomeGridView draws it, over a render context already built.
 *
 * HomeGrid itself needs the whole Home data context (stage state from the SSE
 * stream) before it draws anything, so the placement decisions made here —
 * which rows exist while editing and while reading — could not be reached by a
 * test. They can through this, with a context the test supplies.
 */
export function HomeGrid(props: HomeGridProps) {
  const ctx = useHomeCtx(props.layout, props.menuCardId, props.onChoosePress);
  return ctx ? <HomeGridView {...props} ctx={ctx} /> : null;
}

export function HomeGridView({
  cards,
  chrome,
  boxes: boxesOverride,
  animate = false,
  gridRef,
  onCardContextMenu,
  ctx,
}: HomeGridProps & { ctx: LayoutRenderCtx }) {
  // Outside edit mode a row with no card in it is a blank band, so it closes up.
  // The editor (chrome present) draws the full grid, spare rows included, so a
  // card can still be dropped into one. A drag preview is only ever drawn there.
  const editing = !!chrome;
  // While arranging, a card is a picture of itself. The editor's overlay stops a
  // pointer only: Tab still reached a card's Next, its Start and its buttons
  // underneath, and Enter sent them.
  const cardCtx = editing ? { ...ctx, interactive: false } : ctx;
  const boxes = boxesOverride ?? boxesForPage(cards, editing);
  const byId = new Map(boxes.map((b) => [b.id, b]));
  // A signature rather than the array: the effect must run when a card MOVES,
  // and an array identity changes on every render.
  const signature = boxes.map((b) => `${b.id}:${b.col}:${b.row}`).join("|");
  const { setHost } = useSlideOnMove(signature, animate);
  return (
    <div
      // NO kiosk-surface. Home is an app page, and its widgets wear the app's
      // colours — see cardFrame below for the whole argument. The class was here
      // to remap foregrounds for display widgets, and remapping them to WHITE on
      // a light page is how Home came out invisible: white text on #f7f8fa, about
      // 1.07:1, over cards that resolved to fully transparent.
      // A CONTAINER query, not a viewport one: Home sits beside the sidebar, so
      // window width is the wrong signal and collapsed the grid to two columns
      // on a laptop that had room for three.
      style={{ containerType: "inline-size", containerName: "home" } as CSSProperties}
    >
      <div
        className="home-grid"
        ref={(el) => {
          setHost(el);
          gridRef?.(el);
        }}
        // Enough rows to reach past the last card, so the empty space below the
        // page is somewhere a widget can actually be dropped. Without it the
        // grid ends at its content and "leave a gap at the bottom" had no
        // surface to land on.
        style={{ gridTemplateRows: `repeat(${rowsNeeded(boxes, editing ? 2 : 0)}, ${ROW_PX}px)` }}
      >
        {cards.map((o) => {
          const { w, h } = SIZES[sizeOf(o)];
          const box = byId.get(o.id);
          return (
            <HomeCardCell
              key={o.id}
              card={o}
              w={w}
              h={h}
              box={box}
              onCardContextMenu={onCardContextMenu}
              chrome={chrome}
            >
              <CardFrame o={o}>
                <ExpandableTile o={o} ctx={cardCtx}>
                  <ObjectContent o={o} ctx={cardCtx} />
                </ExpandableTile>
              </CardFrame>
            </HomeCardCell>
          );
        })}
      </div>
      <style>{`
        /* A widget is a fixed box. It does not scroll — a tile you can scroll
           is a panel, and a dashboard you have to scroll inside to read is not a
           glance. Content that does not fit is the WIDGET's problem to solve at
           that size, not the grid's to paper over. */
        .home-grid {
          display: grid;
          grid-template-columns: repeat(${COLUMNS}, minmax(0, 1fr));
          grid-auto-rows: ${ROW_PX}px;
          gap: ${GRID_GAP_PX}px;
          /* A Small drops into the gap a Large leaves beside it. Still here for
             a card with no placement of its own — the placements above are
             resolved before this ever sees them. */
          grid-auto-flow: row dense;
        }
        @container home (max-width: 520px) {
          /* A widget is a fixed box. It does not scroll — a tile you can scroll
           is a panel, and a dashboard you have to scroll inside to read is not a
           glance. Content that does not fit is the WIDGET's problem to solve at
           that size, not the grid's to paper over. */
        .home-grid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
            /* Placements are for the full-width page. Here the rows are whatever
               the flow makes them. */
            grid-template-rows: none !important;
          }
          .home-card {
            grid-column: span 2 !important;
            grid-row: span var(--card-h, 1) !important;
          }
        }
        @container home (max-width: 340px) {
          /* A widget is a fixed box. It does not scroll — a tile you can scroll
           is a panel, and a dashboard you have to scroll inside to read is not a
           glance. Content that does not fit is the WIDGET's problem to solve at
           that size, not the grid's to paper over. */
        .home-grid {
            grid-template-columns: minmax(0, 1fr);
            grid-template-rows: none !important;
          }
          .home-card {
            grid-column: span 1 !important;
            grid-row: span var(--card-h, 1) !important;
          }
        }
      `}</style>
    </div>
  );
}
