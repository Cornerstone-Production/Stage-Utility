// Home, at the root URL.
//
// Replaces the display picker, which was a list of links. Two states, chosen by
// whether PCO reports a service running — see home-mode.ts for why "none" is a
// payload rather than an absence.
//
// The plan picker is NOT here any more. It lived on Home while Home was a fixed
// page; once Home became a grid the operator arranges, a block of PCO controls
// they could neither move nor remove was furniture. It has its own page at
// /plan — its original URL — under Services.
//
// The cards are Home's View (main/services/home-view.ts), read for presence,
// ORDER and grid size — Home has no canvas, and editing happens right here.
//
// Nothing else lives on this page any more. The plan picker moved to /plan, and
// the "use this screen as a display" panel went entirely: Screens already lists
// every display with its URL, which is the same job done in the place you go to
// think about screens.

import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Loader2Icon, PencilIcon, CheckIcon, PlusIcon, LayoutGridIcon } from "lucide-react";
import { useRouter } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerClock } from "@renderer/lib/server-clock";
import { useDashboardState } from "../../main/use-dashboard-state";
import { useStageSettings } from "../use-stage-settings";
import { GettingStarted } from "../../settings/getting-started";
import { usePageActions } from "../page-actions";
import { Button } from "../../components/ui/button";
import { flashTarget } from "../flash";
import { HOME_VIEW_ID, defaultHomeLayout } from "@main/services/home-view";
import type { LayoutObject } from "@main/types/views";
import { homeMode } from "./home-mode";
import { COLUMNS, cardsForNow, removeCard, replaceCard, setWhen, withUniqueIds } from "./home-cards";
import { pickedValue } from "./card-toggles";
import { buildCardMenu } from "./card-menu";
import { ButtonPressSheet, buttonConfigOf } from "./button-press-sheet";
import { useCueLive } from "../../main/use-cue-live";
import { isResiObject } from "../../main/resi-object-config";
import { useResiDevices } from "../../main/use-resi-devices";
import { useSplState } from "../../main/use-spl-state";
import { invoke } from "../../lib/api";
import { logToServer } from "../../lib/client-log";
import { reportFailure } from "../../lib/report-failure";
import { useLatestRef } from "../../lib/use-latest-ref";
import { useListSaves, type ListIo } from "../../lib/use-list-saves";
import { STAGE_STATE_KEY, reloadStageState } from "../../main/use-stage-state";
import { readableObjects } from "@main/services/layout-walk";
import { bindGesture, type GestureHandle } from "../../lib/pointer-gesture";
import { ContextMenu, type ContextMenuItem } from "../../components/ui/context-menu";
import {
  addNewCard, boxesOf, newCardId, clampCol, isPlaced, placeAt, pushAway, resetPlacement, resizeCard, type Box,
} from "./home-placement";
import { ROW_PX, GRID_GAP_PX, HomeGrid } from "./home-grid";
import { AddWidgetSheet, CardChrome } from "./home-editor";
import { editorNote } from "./attention/editor-note";

/** The pointer distance, in CSS px, a card drag must travel before it counts
 *  as a drag rather than a press on the chrome underneath it — see
 *  `startCardDrag` below, and `HomeCardCell` in home-grid.tsx for why the
 *  long-press hook is handed this same number as its own cancel threshold. */
export const DRAG_START_PX = 4;

/** What `startCardDrag` needs from the component to actually move a card,
 *  injected rather than closed over so the gesture-detection code below can
 *  be exercised directly in a test, against the SAME function the app runs —
 *  not a copy of its movement-threshold logic. */
export interface CardDragCallbacks {
  cellAt: (clientX: number, clientY: number) => { col: number; row: number } | null;
  onDragStart: (id: string) => void;
  onDropCell: (cell: { col: number; row: number }) => void;
  onDrop: (id: string, clientX: number, clientY: number) => void;
  onEnd: () => void;
}

/**
 * Press, move, drop — the whole gesture, in pointer events.
 *
 * A drag only begins once the pointer has actually travelled: the chrome
 * carries the size and remove controls, and a press that never moves has to
 * stay a click on those. The pointer is captured, so a drag that leaves the
 * grid still reports where it went and still ends.
 *
 * `cancelPress`, if given, is called the INSTANT this drag actually starts —
 * not merely on a card's own movement threshold, on the same card's separate
 * long-press-to-open-menu timer (`useContextMenuTrigger` in home-grid.tsx).
 * That hook cancels itself past its own movement threshold, but a finger that
 * drifts past THIS gesture's 4px start without yet clearing the hook's own
 * cancel distance would otherwise leave the long-press timer running under a
 * live drag — reproduced by moving 5px and then holding still for 500ms, which
 * opened the card's menu on top of a drag already under way. Calling
 * `cancelPress()` here closes that gap without depending on the two
 * thresholds ever being kept numerically equal.
 */
export function startCardDrag(
  e: ReactPointerEvent<HTMLElement>,
  id: string,
  cb: CardDragCallbacks,
  cancelPress?: () => void,
): GestureHandle | null {
  if (e.button !== 0) return null;
  // The chrome carries the size buttons, the visibility select and the remove
  // X. A press on one of those is a press on a CONTROL, and the drag gesture
  // must not touch it — capturing the pointer here retargets the rest of the
  // sequence to the card, so the button never saw its own pointerup and the
  // click never happened. Delete stopped working the day dragging moved to
  // pointer events.
  if ((e.target as HTMLElement).closest("button, select, input, [role='combobox']")) return null;

  const el = e.currentTarget;
  const startX = e.clientX;
  const startY = e.clientY;
  let moved = false;

  // On the window and filtered to this pointer, so a second finger cannot steer
  // the drag and a release off the card still ends it. bindGesture also captures the
  // pointer, so the drag keeps reporting where it went when it leaves the grid; the
  // controls that need their own click were already refused above.
  return bindGesture(el, e.pointerId, {
    move: (ev) => {
      if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_START_PX) return;
      if (!moved) {
        moved = true;
        cancelPress?.();
        cb.onDragStart(id);
      }
      const cell = cb.cellAt(ev.clientX, ev.clientY);
      if (cell) cb.onDropCell(cell);
    },
    // A cancelled pointer (a system gesture, a lost capture) must not leave the
    // page frozen mid-drag with a card half-moved, and drops nothing.
    end: (ev, cancelled) => {
      if (moved && !cancelled) cb.onDrop(id, ev.clientX, ev.clientY);
      else cb.onEnd();
    },
  });
}

export function HomeRoute() {
  const { pcoLive, pcoLiveKnown } = useDashboardState();
  const s = useStageSettings();
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  /** The cell the drag is currently over, so the page can show what dropping
   *  here would do before the operator commits to it. */
  const [dropCell, setDropCell] = useState<{ col: number; row: number } | null>(null);
  /**
   * The right-click menu on a card, if one is open.
   *
   * The CARD ID and a position — never the built items. Items built once and
   * kept in state close over the object list from the render that built them,
   * and the optimistic copy is dropped the moment the save comes back: the second click on
   * a checkable item then computed its new value from a stale card and wrote the
   * value that was already there. The tick moved and nothing else did.
   *
   * Rebuilt from the live list on every render instead, so the ticks and the
   * writes can never disagree.
   */
  const [menu, setMenu] = useState<{ x: number; y: number; cardId: string } | null>(null);
  // The Button whose Presses sheet is open: chosen from its menu, or by tapping it unset.
  const [pressingId, setPressingId] = useState<string | null>(null);
  const gridEl = useRef<HTMLDivElement | null>(null);
  // The card drag in flight, so it lets go of the window if Home goes away under it.
  const cardGesture = useRef<GestureHandle | null>(null);
  useEffect(() => () => cardGesture.current?.cancel(), []);

  // The SERVER's clock, ticking once a second — see renderer/lib/server-clock.ts.
  // Every card below reads against a server-stamped instant, so a console whose
  // own clock has drifted must not report the drift as the time.
  const now = useServerClock(pcoLive?.serverNow);

  // ABOVE the loading return, because the hooks below need it and a hook cannot
  // be called conditionally. Read straight off the (possibly absent) state.
  // ONE lookup, for presence, the placed check and the save queue.
  const homeView = s.stageState?.views?.find((v) => v.id === HOME_VIEW_ID);

  // Two cards under one id (stored before ids were unique) are drawn and saved
  // as two: Remove on one would otherwise remove both.
  const storedObjects = homeView?.layout?.objects;
  const uniqueObjects = useMemo(() => storedObjects && withUniqueIds(storedObjects), [storedObjects]);
  const reidLogged = useRef(false);
  useEffect(() => {
    if (!storedObjects || uniqueObjects === storedObjects || reidLogged.current) return;
    reidLogged.current = true;
    const repeated = uniqueObjects!.filter((o, i) => o.id !== storedObjects[i]?.id).length;
    logToServer("home", `the stored Home layout repeats ${repeated} card id(s); each later copy has a new id, stored at the next edit`);
  }, [storedObjects, uniqueObjects]);

  // Home's edits, one save out at a time (see `save`). The io reads the newest
  // handlers and layout through a ref, because useListSaves needs it stable.
  const queryClient = useQueryClient();
  const homeIo = useLatestRef({ handlers: s.handlers, layout: homeView?.layout ?? defaultHomeLayout() });
  const io = useMemo<ListIo<LayoutObject>>(() => {
    // What the server stored, which can differ from what was sent (it converts
    // an old Button), so the next edit builds on that. Read as the page draws it:
    // the cache holds the raw state, and the server appends any entry that is not
    // a layout object to what it is sent, so sending one back would double it.
    const stored = (sent: LayoutObject[]) => {
      const raw = queryClient.getQueryData<StageState>(STAGE_STATE_KEY)?.views?.find((v) => v.id === HOME_VIEW_ID)?.layout?.objects;
      return raw ? withUniqueIds(readableObjects(raw)) : sent;
    };
    return {
      save: async (list) => {
        const { handlers, layout } = homeIo.current;
        // handleSetViewLayout tells the operator and /log when this is refused.
        // No layoutRev: Home has one editor, this one, so passing a rev would
        // raise a conflict dialog with itself.
        await handlers.handleSetViewLayout(HOME_VIEW_ID, { ...layout, objects: list });
        return stored(list);
      },
      // After a refused save. Its own failure is told here, then returned to
      // useListSaves, which keeps the waiting edits on the page it last had.
      read: async () => {
        if (await reloadStageState()) return stored(defaultHomeLayout().objects);
        const err = new Error("the server did not answer");
        reportFailure("home", "read Home's layout back after a refused save", err);
        throw err;
      },
    };
  }, [queryClient, homeIo]);
  const { list: queued, adopt, edit, pending: saving } = useListSaves(io);

  const hasHome = homeView != null;
  // The card the open menu belongs to, read fresh. A card removed from under an
  // open menu closes it rather than leaving a menu of dead actions.
  const menuCard = menu ? (((saving > 0 ? queued : uniqueObjects) ?? []).find((o) => o.id === menu.cardId) ?? null) : null;
  // The commands, for the name beside Presses… in a Button's menu. Read only while that
  // menu is open on a Button: Home with no Button on it opens no cue channel at all.
  const menuCues = useCueLive(!!menuCard && buttonConfigOf(menuCard) !== null);
  // Resi's devices likewise: only while the menu of a card that can name one is open.
  const { value: resiDevices } = useResiDevices(!!menuCard && isResiObject(menuCard.config));
  /**
   * The followed teams, for the "Game" submenu on a scores card.
   *
   * The SAME query key the settings panel and the layout inspector use, so
   * following a team in Settings populates this menu without a reload.
   *
   * Only fetched once a card that can use it is on the page. Home is the front
   * page every operator lands on, and firing an integration read there for a
   * widget nobody placed is exactly the kind of always-on request this app tries
   * not to make. Read from the operator's optimistic copy first so a scores card
   * added a moment ago counts immediately.
   */
  const wantsFavourites = ((saving > 0 ? queued : uniqueObjects) ?? []).some(
    (o) => pickedValue(o, "game") != null,
  );
  const { data: scoresConfig } = useQuery({
    queryKey: ["scores:getFavourites"],
    queryFn: () => invoke<ScoresConfig>("scores:getFavourites"),
    enabled: wantsFavourites,
    retry: 1,
  });
  /**
   * The Smaart meters, for the "Meter" and "Metric" submenus on an SPL card.
   *
   * Gated exactly like the favourites above, and for the same reason: Home is
   * the page every operator lands on, and opening an SPL subscription for a card
   * nobody placed is the always-on traffic this app tries not to make.
   */
  const wantsMeters = ((saving > 0 ? queued : uniqueObjects) ?? []).some(
    (o) => pickedValue(o, "meterId") != null,
  );
  const spl = useSplState(wantsMeters);
  /**
   * The metrics history actually has, for the "Metric" submenu on the Recent
   * services card. Gated like the two above: a summary read for a card nobody
   * has switched the line on for is traffic for nothing.
   */
  const wantsSplMetrics = ((saving > 0 ? queued : uniqueObjects) ?? []).some(
    (o) => pickedValue(o, "splMetric") != null,
  );
  const { data: splSummary } = useQuery({
    queryKey: ["spl:getSummary"],
    queryFn: () => invoke<SplServiceSummary[]>("spl:getSummary"),
    enabled: wantsSplMetrics,
    retry: 1,
  });

  /** Has anything been placed by hand? */
  const arranged = (homeView?.layout?.objects ?? []).some((o) => isPlaced(o));
  // The controls live in the page HEADER, not on a row of their own — that row
  // held one link and cost a whole band of the page that most wants the height.
  // Icon squares, matching the object controls in the custom-view editor.
  usePageActions(
    hasHome ? (
      <>
        {editing && (
          <Button
            variant="filled"
            size="medium"
            iconOnly
            touchTargetY
            onClick={() => setAdding(true)}
            aria-label="Add widget"
          >
            <PlusIcon className="size-4" />
          </Button>
        )}
        {/* The way back from an arrangement that got away from you: drop every
            hand placement and let the page pack itself again. Only offered once
            something HAS been placed, so it is never a button that does nothing. */}
        {editing && arranged && (
          <Button
            variant="filled"
            size="medium"
            iconOnly
            touchTargetY
            onClick={() => save((objs) => resetPlacement(objs))}
            aria-label="Pack widgets tight, clearing any gaps"
            tooltip="Pack tight — clears the gaps"
          >
            <LayoutGridIcon className="size-4" />
          </Button>
        )}
        <Button
          variant={editing ? "accent" : "filled"}
          size="medium"
          iconOnly
          touchTargetY
          onClick={() => setEditing((e) => !e)}
          aria-label={editing ? "Done editing widgets" : "Edit widgets"}
        >
          {editing ? <CheckIcon className="size-4" /> : <PencilIcon className="size-4" />}
        </Button>
      </>
    ) : null,
    [hasHome, editing, arranged],
  );

  if (s.stageLoading || !s.stageState) {
    return (
      <div className="flex items-center justify-center h-full py-16">
        <Loader2Icon className="size-5 text-fg-subtle animate-spin" />
      </div>
    );
  }

  const state = s.stageState;
  // The same call, with the same clock, as the Needs attention card inside the
  // grid (attention-card.tsx), so the page cannot draw two moods.
  const mode = homeMode(pcoLiveKnown, pcoLive, now);

  // The same view homeView already found — that lookup runs before the loading
  // guard, which is the only reason it needs the optional chaining and this
  // did not. One find(), not two.
  const home = homeView;
  // A Home whose layout was cleared (a hand-edited views.json, a kind change)
  // gets this build's default rather than an editor whose switches do nothing.
  const layout = home?.layout ?? defaultHomeLayout();
  // While a save is queued or out, the page draws the server's last answer with
  // every waiting edit on top; once none is, what the server holds.
  const objects = saving > 0 ? queued : (uniqueObjects ?? layout.objects);

  /**
   * Apply a change to the card list and store it, through useListSaves.
   *
   * Takes an updater, not a finished array: it is applied to the list as it is
   * when its turn to save comes, so two edits inside one round trip build on
   * each other rather than on the pre-edit array (switching two cards off
   * otherwise brought the first back). One save is out at a time, so a late
   * reply cannot land over a newer one; a refused save is dropped alone, the
   * layout is read back, and the edits after it are applied to that.
   */
  function save(update: (objs: readonly LayoutObject[]) => LayoutObject[]) {
    // Idle, the queue starts from what the page shows. A second save in the
    // same batch adopts again, harmlessly: the first's answer replaces it.
    if (saving === 0) adopt(objects);
    // Not a swallowed failure: io.save and io.read each tell the operator, and an
    // edit that throws is told here, once (the queue also runs it to redraw).
    let told = false;
    void edit((objs) => {
      try {
        return update(objs);
      } catch (err) {
        if (!told) reportFailure("home", "apply that change to Home", err);
        told = true;
        throw err;
      }
    });
  }

  /** The right-click menu for one card — see buildCardMenu. */
  function cardMenu(card: LayoutObject): ContextMenuItem[] {
    return buildCardMenu(card, {
      scoresFavourites: scoresConfig?.favourites ?? [],
      spl,
      splSummary,
      resiDevices: resiDevices?.devices ?? null,
      choosePress: (c) => setPressingId(c.id),
      cues: menuCues,
      save,
      close: () => setMenu(null),
    });
  }

  // Editing shows EVERY card, including ones whose mood is not the current one —
  // you cannot arrange what the page is hiding from you. Off the editor, Home
  // shows only what belongs to right now, and may draw nothing at all until the
  // live channel has answered: see cardsForNow, which is where that third
  // outcome and the reason it is not a default are written down.
  const cards: LayoutObject[] | null = editing ? objects : cardsForNow(objects, mode);

  // The Button the Presses sheet is open on, read fresh: a card removed under an open sheet closes it.
  const pressingCard = pressingId ? (objects.find((o) => o.id === pressingId && buttonConfigOf(o) !== null) ?? null) : null;

  /**
   * The grid cell under a pointer.
   *
   * Column and row are read off the grid's own box rather than from the element
   * underneath, so the empty space between and below the cards is a place you
   * can drop into — which is the entire point of being able to leave a gap.
   */
  function cellAt(clientX: number, clientY: number): { col: number; row: number } | null {
    const el = gridEl.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const colW = (r.width - GRID_GAP_PX * (COLUMNS - 1)) / COLUMNS;
    const col = Math.floor((clientX - r.left) / (colW + GRID_GAP_PX)) + 1;
    const row = Math.floor((clientY - r.top) / (ROW_PX + GRID_GAP_PX)) + 1;
    return {
      col: Math.max(1, Math.min(col, COLUMNS)),
      row: Math.max(1, row),
    };
  }

  /** The layout as it would be if the drag landed here — what the page draws
   *  while dragging, so the cards move out of the way before the drop rather
   *  than after it. */
  const previewBoxes: Box[] | undefined = (() => {
    if (!dragId || !dropCell || !cards) return undefined;
    const boxes = boxesOf(cards);
    const moving = boxes.find((b) => b.id === dragId);
    if (!moving) return undefined;
    return pushAway(boxes, {
      ...moving,
      col: clampCol(dropCell.col, moving.w),
      row: dropCell.row,
    });
  })();

  /** Wires the pure gesture logic above to this component's own state. See
   *  `startCardDrag` for the gesture itself and why it takes callbacks rather
   *  than reading this closure directly. */
  function startDrag(e: ReactPointerEvent<HTMLElement>, id: string, cancelPress?: () => void) {
    // One drag at a time: a second finger's press is not a second drag.
    if (cardGesture.current) return;
    cardGesture.current = startCardDrag(
      e,
      id,
      {
        cellAt,
        onDragStart: setDragId,
        onDropCell: (cell) =>
          setDropCell((prev) => (prev && prev.col === cell.col && prev.row === cell.row ? prev : cell)),
        onDrop: (...args) => {
          cardGesture.current = null;
          dropOnGrid(...args);
        },
        onEnd: () => {
          cardGesture.current = null;
          endDrag();
        },
      },
      cancelPress,
    );
  }

  function endDrag() {
    setDragId(null);
    setDropCell(null);
  }

  /**
   * Drop where the pointer is, gaps and all.
   *
   * The id is an ARGUMENT, not read from state. The gesture's handlers are
   * created on pointerdown, so they close over the render where nothing was
   * being dragged yet — reading `dragId` there gave null, and every drop
   * silently did nothing while the preview had been moving the whole time.
   */
  function dropOnGrid(id: string, clientX: number, clientY: number) {
    const cell = cellAt(clientX, clientY);
    if (cell) save((objs) => placeAt(objs, id, cell.col, cell.row));
    endDrag();
  }


  return (
    <div className="pt-1 pb-[50vh] max-sm:pb-24 flex flex-col gap-3">
      {!state.onboardingDismissed && (
        <GettingStarted
          stageState={state}
          onNavigate={(path: string, flash?: string) => {
            router.navigate({ to: path });
            if (flash) flashTarget(flash);
          }}
          onDismiss={s.handleDismissOnboarding}
        />
      )}

      {home?.layout && cards && (
        <HomeGrid
          layout={{ ...home.layout, objects: cards }}
          cards={cards}
          gridRef={(el) => { gridEl.current = el; }}
          onCardContextMenu={(o, point) => {
            setMenu({ x: point.x, y: point.y, cardId: o.id });
          }}
          menuCardId={menu?.cardId ?? null}
          onChoosePress={setPressingId}
          boxes={previewBoxes}
          animate={!!dragId}
          chrome={
            editing
              ? (o, cancelPress) => (
                  <CardChrome
                    card={o}
                    note={editorNote(o, objects)}
                    dragging={dragId === o.id}
                    onSize={(size) => save((objs) => resizeCard(objs, o.id, size))}
                    onWhen={(when) => save((objs) => setWhen(objs, o.id, when))}
                    onRemove={() => save((objs) => removeCard(objs, o.id))}
                    onDragPointerDown={(e) => startDrag(e, o.id, cancelPress)}
                  />
                )
              : undefined
          }
        />
      )}

      {menuCard && (
        <ContextMenu x={menu!.x} y={menu!.y} items={cardMenu(menuCard)} onClose={() => setMenu(null)} />
      )}

      {pressingCard && (
        <ButtonPressSheet
          card={pressingCard}
          cards={objects}
          onClose={() => setPressingId(null)}
          onSave={(next) => {
            save((objs) => replaceCard(objs, next));
            setPressingId(null);
          }}
        />
      )}

      <AddWidgetSheet
        open={adding}
        onClose={() => setAdding(false)}
        onAdd={(type, size) => {
          setAdding(false);
          const id = newCardId(type);
          save((objs) => addNewCard(objs, type, size, id));
        }}
      />

    </div>
  );
}
