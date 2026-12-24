// The Mic slots page's state: every board, the unsaved edits to each, and what
// the operator can do to them.
//
// ONE EDIT BUFFER, ONE SAVE. `edits` holds the slot list of every board that has
// unsaved work, and nothing else; a board with no entry shows what the server
// holds. Save all sends every entry in a single request, which the server checks
// as a whole and writes as a whole. Nothing the operator does to a layout here
// (drag, stack, type in the inspector, recall a saved layout) reaches a screen
// before that.
//
// What the server writes at once is the board's own bookkeeping: its name, its
// column width, which screens show it, and copying one board's layout over
// another. Those are not layouts-in-progress, and each asks first when it would
// replace a board that has unsaved work.
//
// THE BUFFER KNOWS WHERE IT WAS MADE. The first edit records the target (type,
// plan, side) and, per board, the revision of what was saved there. When the
// target moves without asking (an unpinned editor following the live plan
// forward over SSE, or the live plan clearing), the editor is pinned back to the
// recorded target and the operator is told: a Save all never lands on a target
// the edits were not made against. Save all sends each board's revision, and a
// board saved elsewhere since is a 409 the operator decides about, never a
// silent overwrite.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";

import { confirm, toast } from "../../components/ui";
import { applyReplyUnlessPushed, invoke as ipc, onNotification, type IpcChannel } from "../../lib/api";
import { installReply } from "../../lib/optimistic";
import { joinWithAnd } from "../../lib/join-with-and";
import { logFailure, unreadBoardsSentence } from "../../lib/report-failure";
import { BOARDS_CHANGED_CHANNEL, type BoardsChanged } from "@main/types/boards-changed";
import { useStageState } from "../../main/use-stage-state";
import { useWirelessTelemetryStatus } from "../../main/use-wireless-telemetry";
import { useChargerBays } from "../../main/use-charger-bays";
import type { ChargerBayDTO, UnreadBoard } from "@main/types/state";
import type { DeviceStatus } from "@main/types/devices";
import { useEditingTarget, registerTargetGuard, requestEditingTarget } from "../../settings/sections/editing-target";
import { boardTargetsKey, confirmDiscardSlotEdits, namedType, useSlotsTarget, type SlotsTargetSide } from "../../settings/sections/slots-target-pill";
import { errorMessage } from "@main/services/errors";
import { walkLayoutObjects } from "@main/services/layout-walk";
import { gridBoardId, gridDisplayWidthIn, forEachSlotsGrid, pointedGrid, positiveOrNull, viewBoardId } from "@main/services/slot-boards";
import { plural } from "@main/services/plural";
import {
  append,
  findSlot,
  insertAfter,
  locate,
  nudge,
  removeSlot,
  stackIntoPrevious,
  toggleStacked,
  unstack,
  type Boards,
} from "./board-model";
import { duplicateOf, newSlot, newSpacer } from "./slot-factory";
import { boardsToReread, rereadBoards } from "./boards-changed";
import { QUERY_KEYS } from "../queries";

export const BOARDS_KEY = ["boards:list"] as const;
const TARGETS_PREFIX = ["boards:targets"] as const;
const listBoards = () => ipc<SlotBoardDTO[]>("boards:list");
const toastDropped = (names: string[]): void => {
  toast.error(`${names.join(", ")} ${names.length === 1 ? "was" : "were"} deleted elsewhere, so ${names.length === 1 ? "its" : "their"} unsaved changes were dropped.`);
};
export const checkKey = (serviceTypeId: string | null, planId: string | null) => ["boards:check", serviceTypeId, planId] as const;

const NO_SLOTS: Slot[] = [];

/** The wire target for a write: the type's default, or one plan's own layout. */
export type WireTarget =
  | { kind: "default"; serviceTypeId: string }
  | { kind: "plan"; planId: string; serviceTypeId: string; sortDate: string | null };

/** Where a board can be shown: a slots screen, or a slots widget on a custom layout. */
export interface ShowTarget {
  kind: "view" | "object";
  /** The view id, or the layout object id. */
  id: string;
  /** The view that holds it (the view itself for a screen). */
  viewId: string;
  name: string;
  /** The board it shows now. */
  boardId: string | null;
}

/** Every slots screen and slots widget, whichever board each shows. */
export function showTargets(views: readonly View[]): ShowTarget[] {
  const out: ShowTarget[] = [];
  for (const v of views) {
    if (v.kind === "slots") out.push({ kind: "view", id: v.id, viewId: v.id, name: v.name, boardId: viewBoardId(v) });
  }
  forEachSlotsGrid(views, (oid, config, v) => {
    out.push({ kind: "object", id: oid, viewId: v.id, name: v.name, boardId: gridBoardId(config, oid) });
  });
  return out;
}

export interface CopyFrom {
  fromBoardId?: string;
  fromServiceTypeId?: string;
  fromPlanId?: string;
}

/** The display width a screen or widget has set, or null for none. */
export function displayWidthOf(t: ShowTarget, views: readonly View[]): number | null {
  const v = views.find((x) => x.id === t.viewId);
  if (!v) return null;
  if (t.kind === "view") return positiveOrNull(v.slotsLayout?.displayWidthIn);
  let found: number | null = null;
  forEachSlotsGrid([v], (oid, config) => {
    if (oid === t.id) found = gridDisplayWidthIn(config);
  });
  return found;
}

/** A charger bay as the device status the resolver reads a charge bar from. */
function bayAsDevice(b: ChargerBayDTO): DeviceStatus {
  return {
    channelId: b.id, name: b.name, deviceType: "charger", online: b.online, rfBars: null, rfLevelDbm: null,
    battery: b.battery, batteryMinutes: null, charging: b.charging, frequencyLabel: null, audioLevel: null,
    cycles: b.cycles, health: b.health, tempC: b.tempC, updatedAt: "",
  };
}

/** The newer of two copies of a view: a higher layoutRev, else the later one. */
function newerView(a: View | undefined, b: View): View {
  return a && (a.layoutRev ?? 0) > (b.layoutRev ?? 0) ? a : b;
}

/** Where the unsaved buffer was made: a Save all writes here, wherever the page has moved. */
interface BufferTarget {
  serviceTypeId: string | null;
  planId: string | null;
  side: SlotsTargetSide;
  /** What to call it when telling the operator the editor stayed on it. */
  label: string;
  /** What Save all sends as its target, built when the buffer was. */
  wire: Record<string, unknown> | undefined;
}

/** The boards a 409 from Save all lists, or null when the answer lists none. */
function staleNamed(err: unknown): string[] | null {
  const listed = (err as { body?: { boards?: unknown } }).body?.boards;
  if (!Array.isArray(listed)) return null;
  return listed.flatMap((b) => (b && typeof (b as { boardId?: unknown }).boardId === "string" ? [(b as { boardId: string }).boardId] : []));
}

export interface Selection {
  boardId: string;
  slotId: string;
}

export function useMicSlots() {
  const { state } = useStageState();
  const qc = useQueryClient();
  const editing = useEditingTarget();
  const { serviceTypeId, planId } = editing.target;

  // ── boards ───────────────────────────────────────────────────────────
  const boardsQ = useQuery({ queryKey: BOARDS_KEY, queryFn: listBoards });
  const boards = useMemo(() => boardsQ.data ?? [], [boardsQ.data]);

  // Where each board is shown is the server's answer, and it changes when a
  // screen is pointed somewhere else from elsewhere. Re-read when the set of
  // screens and widgets, or what they point at, changes: a signature, because the
  // views array is a new object on every state frame.
  const views = state?.views ?? [];
  const pointers = JSON.stringify(showTargets(views).map((t) => [t.id, t.name, t.boardId]));
  useEffect(() => {
    void qc.invalidateQueries({ queryKey: BOARDS_KEY });
  }, [pointers, qc]);

  // ── live device readings, for every board's preview ──────────────────
  // ONE subscription each for the page (mics and packs, charger bays), keyed by
  // channel id: each preview lays them over its cards by binding, so a meter
  // moving asks the server nothing.
  const telemetry = useWirelessTelemetryStatus();
  const chargers = useChargerBays();
  const liveDevices = useMemo<ReadonlyMap<string, DeviceStatus> | null>(() => {
    // A read that failed with nothing pushed yet is not "no devices": the
    // resolve's readings stand until both channels have spoken.
    if (!telemetry.known || (telemetry.failed && telemetry.channels.length === 0) || !chargers.known) return null;
    const map = new Map<string, DeviceStatus>(telemetry.channels.map((d) => [d.channelId, d]));
    for (const b of chargers.bays) map.set(b.id, bayAsDevice(b));
    return map;
  }, [telemetry.known, telemetry.failed, telemetry.channels, chargers.known, chargers.bays]);

  // ── every board's two layouts at the target being edited ─────────────
  const targetQs = useQueries({
    queries: boards.map((b) => ({
      queryKey: boardTargetsKey(b.id, serviceTypeId, planId),
      queryFn: () => ipc<SlotTargetsDTO>("boards:targets", { id: b.id, serviceTypeId, planId }),
      enabled: !!serviceTypeId,
      // A board saved from another browser is re-read when boards:changed says
      // so, and again when this tab is looked at; the save's revision check is
      // what makes a missed one safe.
      refetchOnWindowFocus: true,
    })),
  });
  /** A board's layouts, only while the last read of them succeeded. A board with
   *  none is not editable: what it shows is not what is saved. */
  const targetsById = new Map<string, SlotTargetsDTO | undefined>(
    boards.map((b, i) => [b.id, targetQs[i]?.isError ? undefined : targetQs[i]?.data]),
  );
  /** Why a board's layouts could not be read, by board. */
  const targetsErrorById = new Map<string, unknown>(
    boards.flatMap((b, i) => (targetQs[i]?.isError ? [[b.id, targetQs[i]!.error] as [string, unknown]] : [])),
  );
  const dataVersion = targetQs.map((q) => `${q.dataUpdatedAt}:${q.isError ? 1 : 0}`).join(",");
  const targetsFailed = targetQs.find((q) => q.isError)?.error ?? null;
  const isReady = (boardId: string) => !!targetsById.get(boardId);

  // ── which plan, and which side of it ─────────────────────────────────
  // One target for the whole page, read off the first board whose layouts were
  // read: the plan's date and the service type's name are the same whichever
  // board they are asked of, and a board that could not be read has neither (a
  // plan save would carry no date).
  const pageTarget = useSlotsTarget(boards.find((b) => isReady(b.id))?.id ?? boards[0]?.id ?? "");
  const { hasPlan, side: effectiveSide, setSide: setOwnSide, label, typeName, wireTarget } = pageTarget;

  // A board written from anywhere (another browser, a screen's own editor, a
  // preset recall, the nightly prune) is named on boards:changed, and exactly
  // its layouts are re-read: a board no screen shows, or a plan this page is not
  // on, included. A stage-state frame is not a signal for this: it carries
  // telemetry many times a second, and nothing at all for a board no screen shows.
  useEffect(() => {
    let last: BoardsChanged | null = null;
    return onNotification(BOARDS_CHANGED_CHANNEL, (payload, replayed) => {
      const next = payload as BoardsChanged;
      const what = boardsToReread(last, next, replayed);
      last = next;
      if (what === "all") console.info("[mic-slots] a boards:changed frame was missed; re-reading every board");
      if (what && (what === "all" || what.length > 0)) void rereadBoards(qc, what, { boards: BOARDS_KEY });
    });
  }, [qc]);

  // ── unsaved work ─────────────────────────────────────────────────────
  const [edits, setEdits] = useState<Record<string, Slot[]>>({});
  /** `edits` as of now, for code that runs between renders (an await, a guard). */
  const editsRef = useRef(edits);
  /** Per board, the revision of what was saved at the target when its first edit
   *  was made. Save all sends it; the server refuses it once the board moves on. */
  const bases = useRef(new Map<string, string | undefined>());
  /** Where the buffer was made, or null while it is empty. */
  const bufferAt = useRef<BufferTarget | null>(null);
  const dirtyIds = Object.keys(edits).filter((id) => boards.some((b) => b.id === id));
  const dirty = dirtyIds.length > 0;
  /** Boards this page is writing now: its own write changing their revision is
   *  not somebody else's. */
  const writing = useRef(new Set<string>());
  /** Writes out now (Save all, a copy, a revert, a promote). One at a time: a
   *  second would send a revision the first is about to replace. */
  const [writes, setWrites] = useState(0);
  async function whileWriting<T>(ids: readonly string[], run: () => Promise<T>): Promise<T> {
    const mine = ids.filter((id) => !writing.current.has(id));
    for (const id of mine) writing.current.add(id);
    setWrites((n) => n + 1);
    try {
      return await run();
    } finally {
      for (const id of mine) writing.current.delete(id);
      setWrites((n) => n - 1);
    }
  }
  /** Refuse an action that writes layouts while another write is out, and say so. */
  function refuseWhileWriting(): boolean {
    if (writing.current.size === 0) return false;
    toast.info("Wait for the change being saved to finish, then try again.");
    return true;
  }

  /** The revision of what is saved at the target being edited, for one board. */
  function savedRev(boardId: string): string | undefined {
    const t = qc.getQueryData<SlotTargetsDTO>(boardTargetsKey(boardId, serviceTypeId, planId));
    if (!t) return undefined;
    return effectiveSide === "plan" ? t.overrideRev : t.defaultRev;
  }

  /** Every write into the buffer goes through here, so the first edit to a board
   *  records its revision, and the first edit at all records the target. */
  function putEdits(changed: Record<string, Slot[]>): void {
    const ids = Object.keys(changed);
    if (ids.length === 0) return;
    for (const id of ids) if (!Object.hasOwn(editsRef.current, id)) bases.current.set(id, savedRev(id));
    bufferAt.current ??= { serviceTypeId, planId, side: effectiveSide, label: effectiveSide === "plan" ? label : `${namedType(typeName)} default`, wire: wireTarget() };
    editsRef.current = { ...editsRef.current, ...changed };
    setEdits(editsRef.current);
  }

  /** Drop these boards' edits (all of them with null). With `onlyIf`, a board's
   *  edits go only while they are still the list given: an edit made since stays. */
  function removeEdits(ids: readonly string[] | null, onlyIf?: Readonly<Record<string, Slot[]>>): void {
    const next = { ...editsRef.current };
    for (const id of ids ?? Object.keys(next)) {
      if (onlyIf && onlyIf[id] !== next[id]) continue;
      delete next[id];
      bases.current.delete(id);
    }
    editsRef.current = next;
    if (Object.keys(next).length === 0) bufferAt.current = null;
    setEdits(next);
  }

  /** What each board shows now: its unsaved edit, else the saved rows for the
   *  side being edited. Stable between renders, because the previews resolve on
   *  the identity of these arrays. */
  const boardsMap: Boards = useMemo(() => {
    const out: Boards = {};
    for (const b of boards) {
      const t = targetsById.get(b.id);
      const saved = !t ? NO_SLOTS : [...(effectiveSide === "plan" ? (t.overrideSlots ?? t.defaultSlots) : t.defaultSlots)].sort((a, c) => a.order - c.order);
      out[b.id] = edits[b.id] ?? saved;
    }
    return out;
    // `targetsById` is rebuilt every render; `dataVersion` says when it changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boards, dataVersion, effectiveSide, edits]);
  // Boards with unsaved edits whose saved layout moved on since the first edit:
  // somebody saved over the work in progress. Marked now, before Save all is
  // refused for it.
  const [changedElsewhere, setChangedElsewhere] = useState<readonly string[]>([]);
  useEffect(() => {
    const now = Object.keys(edits).filter((id) => {
      if (writing.current.has(id)) return false;
      const base = bases.current.get(id);
      const rev = savedRev(id);
      return base !== undefined && rev !== undefined && rev !== base;
    });
    setChangedElsewhere((prev) => (prev.length === now.length && prev.every((id, i) => id === now[i]) ? prev : now));
    // savedRev reads the query cache, which `dataVersion` says has moved.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [edits, dataVersion, writes, effectiveSide]);

  const latest = useRef(boardsMap);
  // After render, before any handler can run: a handler reads what was drawn.
  useLayoutEffect(() => {
    latest.current = boardsMap;
  }, [boardsMap]);

  const hasOverride = boards.some((b) => targetsById.get(b.id)?.overrideSlots != null);

  /** Say a board cannot be edited because its layouts are not in hand. */
  function refuseUnread(boardId: string): void {
    const name = boards.find((b) => b.id === boardId)?.name ?? boardId;
    toast.error(`${name}'s saved layout has not been read, so it cannot be edited yet.`);
  }

  /** Apply a move to every board at once; boards it did not change stay clean.
   *  Refused whole when it would change a board whose layouts are not read. */
  function mutate(fn: (b: Boards) => Boards): void {
    const base = latest.current;
    const next = fn(base);
    if (next === base) return;
    const changed: Record<string, Slot[]> = {};
    for (const id of Object.keys(next)) if (next[id] !== base[id]) changed[id] = next[id]!;
    const unread = Object.keys(changed).find((id) => !isReady(id));
    if (unread) {
      refuseUnread(unread);
      return;
    }
    latest.current = { ...base, ...changed };
    putEdits(changed);
  }

  // ── selection ────────────────────────────────────────────────────────
  const [picked, setPicked] = useState<string | null>(null);
  const at = picked ? locate(boardsMap, picked) : null;
  const selection: Selection | null = picked && at ? { boardId: at.boardId, slotId: picked } : null;
  const selectedSlot = selection ? findSlot(boardsMap, selection.slotId) : null;

  // ── refreshing ───────────────────────────────────────────────────────
  async function refresh(): Promise<void> {
    await Promise.all([
      qc.invalidateQueries({ queryKey: BOARDS_KEY }),
      qc.invalidateQueries({ queryKey: TARGETS_PREFIX }),
      qc.invalidateQueries({ queryKey: ["boards:check"] }),
    ]);
  }
  /**
   * Every view at its newest: the state frame, or a write's own answer when that
   * is newer. `state` is the frame from the render that started an action, so a
   * second widget rewritten in the same view (applying charger widths to two, or
   * showing a new board on two) would otherwise send the revision the first write
   * already used, and be refused.
   */
  const latestViews = useRef(new Map<string, View>());
  useLayoutEffect(() => {
    for (const v of state?.views ?? []) latestViews.current.set(v.id, newerView(latestViews.current.get(v.id), v));
  }, [state]);
  /** Every write here: install the state it answers with, and, when it was
   *  made but a board could not be read back (`unreadBoards`), say what that
   *  board shows instead. */
  async function sendState(channel: IpcChannel, params: Record<string, unknown>): Promise<StageState> {
    const next = await installReply(qc, QUERY_KEYS.stageState, () => ipc<StageState & { unreadBoards?: UnreadBoard[] }>(channel, params));
    for (const v of next.views ?? []) latestViews.current.set(v.id, newerView(latestViews.current.get(v.id), v));
    const unread = unreadBoardsSentence(next.unreadBoards);
    if (unread) toast.error(unread);
    return next;
  }

  // ── leaving with unsaved work ────────────────────────────────────────
  // The plan switcher asks this question from its own header, so the page
  // registers while dirty and withdraws when clean.
  /** True while the page itself is pinning the editor back to the buffer's target. */
  const holdingBack = useRef(false);
  useEffect(() => {
    if (!dirty) return;
    registerTargetGuard("mic-slots", async () => {
      if (holdingBack.current) return true;
      if (!(await confirmDiscardSlotEdits())) return false;
      removeEdits(null);
      return true;
    });
    return () => registerTargetGuard("mic-slots", null);
  }, [dirty]);

  // The target moved under unsaved work without asking: the live plan advanced
  // (an editor that has not touched the switcher follows it) or cleared. Stay on
  // the target the edits were made against, and say so. Saving them to whatever
  // the page moved to would write one week's edits onto another.
  useEffect(() => {
    const at = bufferAt.current;
    if (!at || Object.keys(editsRef.current).length === 0) return;
    const moved = at.serviceTypeId !== serviceTypeId || at.planId !== planId;
    if (moved) {
      holdingBack.current = true;
      void requestEditingTarget({ serviceTypeId: at.serviceTypeId, planId: at.planId }).finally(() => {
        holdingBack.current = false;
      });
      console.info(`[mic-slots] target moved under unsaved edits; editor held on ${at.label}`);
      toast.info(`The plan moved on. The editor stays on ${at.label} until your unsaved changes are saved or discarded; Now follows the live plan again.`);
    }
    if (at.side !== effectiveSide) setOwnSide(at.side);
    // setOwnSide is a state setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serviceTypeId, planId, effectiveSide, dirty]);

  /** Move to the other side. False when it did not move (already there, or the
   *  operator kept their unsaved work). */
  async function setSide(next: SlotsTargetSide): Promise<boolean> {
    if (next === effectiveSide) return false;
    if (dirty) {
      if (!(await confirmDiscardSlotEdits())) return false;
      removeEdits(null);
    }
    setOwnSide(next);
    return true;
  }

  // ── Save all ─────────────────────────────────────────────────────────
  const [saving, setSaving] = useState(false);
  /** The refusal from the last Save all, and the boards it named. */
  const [saveError, setSaveError] = useState<{ message: string; boardIds: string[] } | null>(null);

  async function saveAll(): Promise<boolean> {
    return (await submitSave(dirtyIds, false)).length > 0;
  }

  /**
   * Write these boards' edits in one request.
   *
   * A board deleted from another tab makes the whole request a 404 (it is all or
   * nothing). The page then re-reads the boards, drops what vanished, says whose
   * edits went, and saves the rest once, so one dead board does not strand the
   * others' work.
   *
   * Resolves to the boards it saved. A board whose edits were dropped while a
   * dialog was up (deleted elsewhere) has nothing to send and is left out, so it
   * cannot take the others down with it.
   */
  async function submitSave(ids: string[], retried: boolean): Promise<string[]> {
    const live = ids.filter((id) => Object.hasOwn(editsRef.current, id));
    if (live.length === 0) return [];
    return whileWriting(live, () => submitSaveNow(live, retried));
  }

  async function submitSaveNow(ids: string[], retried: boolean): Promise<string[]> {
    setSaving(true);
    setSaveError(null);
    // What is sent, by board: an edit made while this is in flight is a different
    // list, and stays in the buffer when this lands.
    const sent: Record<string, Slot[]> = {};
    for (const id of ids) sent[id] = editsRef.current[id]!;
    try {
      // Where the buffer was made, not where the page is now: the pin-back to it
      // can still be waiting on another editor's question.
      const target = bufferAt.current?.wire;
      await sendState("boards:saveAll", {
        boards: ids.map((id) => {
          const rev = bases.current.get(id);
          return {
            boardId: id,
            slots: sent[id]!.map((s, i) => ({ ...s, order: i })),
            ...(target ? { target } : {}),
            ...(rev !== undefined ? { rev } : {}),
          };
        }),
      });
      // The saved layouts are read BEFORE the edits go, so the board never draws
      // the old layout in between.
      await refresh();
      removeEdits(ids, sent);
      // A board edited again while saving keeps those edits, made on top of what
      // just saved: its revision is the new one.
      for (const id of ids) if (Object.hasOwn(editsRef.current, id)) bases.current.set(id, savedRev(id));
      pageTarget.announceSaved(plural(ids.length, "board"));
      return ids;
    } catch (err) {
      const message = errorMessage(err);
      if ((err as { status?: number }).status === 409 && !retried) return resolveConflict(ids, message, staleNamed(err));
      if (!retried) {
        const fresh = await qc.fetchQuery({ queryKey: BOARDS_KEY, queryFn: listBoards, staleTime: 0 }).catch(() => null);
        const gone = fresh ? ids.filter((id) => !fresh.some((b) => b.id === id)) : [];
        if (gone.length > 0) {
          const names = gone.map((id) => boards.find((b) => b.id === id)?.name ?? id);
          dropEditsOf(gone);
          toastDropped(names);
          return submitSave(ids.filter((id) => !gone.includes(id)), true);
        }
      }
      // The server names the boards it refused: a 409's body lists them, any
      // other refusal starts `Board "Left wall": …`.
      const named = staleNamed(err) ?? boards.filter((b) => message.startsWith(`Board "${b.name}"`)).map((b) => b.id);
      setSaveError({ message, boardIds: named });
      toast.error(`Nothing was saved. ${message}`);
      logFailure("mic-slots", "save all", err, plural(ids.length, "board"));
      return [];
    } finally {
      setSaving(false);
    }
  }

  /**
   * Boards were saved elsewhere since this page read them. Nothing was written.
   * Say which (every one the server named, so "Save over it" overwrites nothing
   * the question did not name), show what is saved now underneath the edits, and
   * let the operator choose: save over them, or keep the edits unsaved (Discard
   * then shows theirs).
   */
  async function resolveConflict(ids: string[], message: string, staleIds: string[] | null): Promise<string[]> {
    const named = staleIds ?? boards.filter((b) => message.startsWith(`Board "${b.name}"`)).map((b) => b.id);
    console.warn(`[mic-slots] save-all refused, ${plural(named.length, "board")} changed elsewhere: ${message}`);
    await refresh();
    const names = named.length > 0 ? joinWithAnd(named.map(nameOf)) : "A board";
    const one = named.length <= 1;
    const ok = await confirm({
      title: `${names} ${one ? "was" : "were"} changed elsewhere`,
      message: `Someone saved ${names} after you started editing ${one ? "it" : "them"}, so nothing was saved. Save yours over theirs, or keep your changes unsaved and look first (Discard shows what they saved).`,
      confirmLabel: "Save over it",
      destructive: true,
    });
    if (!ok) {
      setSaveError({ message, boardIds: named });
      toast.error(`Nothing was saved. ${message}`);
      return [];
    }
    // Over what is saved NOW, for every board in the save still edited: the read above has it.
    for (const id of ids) if (Object.hasOwn(editsRef.current, id)) bases.current.set(id, savedRev(id));
    return submitSave(ids, true);
  }

  function dropEditsOf(boardIds: readonly string[]): void {
    removeEdits(boardIds);
  }

  // A board deleted elsewhere while it has unsaved work: its edits go, and the
  // operator is told whose, rather than the work quietly vanishing from the count.
  const knownNames = useRef(new Map<string, string>());
  useEffect(() => {
    for (const b of boards) knownNames.current.set(b.id, b.name);
    if (!boardsQ.isSuccess) return;
    const gone = Object.keys(edits).filter((id) => !boards.some((b) => b.id === id));
    if (gone.length === 0) return;
    dropEditsOf(gone);
    const names = gone.map((id) => knownNames.current.get(id) ?? id);
    toastDropped(names);
    // dropEditsOf works on refs and a state setter; it is a new function each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boards, boardsQ.isSuccess, edits]);

  function discardAll(): void {
    removeEdits(null);
    setSaveError(null);
  }

  /** Throw away every board's unsaved edits, after asking. */
  async function discard(): Promise<boolean> {
    if (dirtyIds.length === 0) return true;
    const names = dirtyIds.map((id) => boards.find((b) => b.id === id)?.name ?? id).join(", ");
    const ok = await confirm({
      title: "Discard unsaved changes?",
      message: `The edits to ${names} that are not saved yet are lost, and each board goes back to what is saved.`,
      confirmLabel: "Discard",
      destructive: true,
    });
    if (ok) discardAll();
    return ok;
  }

  // ── layout edits ─────────────────────────────────────────────────────
  /** Slots the check asked to show (its "Show them"); cleared by the next selection. */
  const [highlighted, setHighlighted] = useState<ReadonlySet<string>>(new Set());
  function select(slotId: string | null): void {
    setPicked(slotId);
    setHighlighted((prev) => (prev.size === 0 ? prev : new Set()));
  }
  /** Mark these slots and select the first, so the inspector and the preview agree. */
  function showSlots(slotIds: readonly string[]): void {
    setPicked(slotIds[0] ?? null);
    setHighlighted(new Set(slotIds));
  }

  function updateSlot(slotId: string, fn: (s: Slot) => Slot): void {
    const where = locate(latest.current, slotId);
    if (!where) return;
    if (!isReady(where.boardId)) return refuseUnread(where.boardId);
    const list = latest.current[where.boardId]!;
    const next = list.map((s) => (s.id === slotId ? fn(s) : s));
    latest.current = { ...latest.current, [where.boardId]: next };
    putEdits({ [where.boardId]: next });
  }

  /** A new slot at the end of a board. `init` fills it in (the check's "Add to"
   *  starts it on the position that had nobody to take it). */
  function addSlot(boardId: string, init?: Partial<Slot>): void {
    const base = latest.current[boardId] ?? NO_SLOTS;
    const slot = { ...newSlot(base), ...init };
    mutate((b) => append(b, boardId, slot));
    setPicked(slot.id);
  }
  function addSpacer(boardId: string): void {
    const base = latest.current[boardId] ?? NO_SLOTS;
    const slot = newSpacer(base);
    mutate((b) => append(b, boardId, slot));
    setPicked(slot.id);
  }
  function duplicateSlot(slotId: string): void {
    const where = locate(latest.current, slotId);
    const slot = findSlot(latest.current, slotId);
    if (!where || !slot) return;
    const copy = duplicateOf(slot, latest.current[where.boardId]!);
    mutate((b) => insertAfter(b, slotId, copy));
    setPicked(copy.id);
  }
  function removeSelected(slotId: string): void {
    const where = locate(latest.current, slotId);
    mutate((b) => removeSlot(b, slotId));
    if (picked === slotId) {
      const first = where ? latest.current[where.boardId]?.find((s) => s.link.kind !== "spacer") : undefined;
      setPicked(first?.id ?? null);
    }
  }
  function toggleStack(slotId: string): void {
    mutate((b) => toggleStacked(b, slotId));
  }
  function stackSlot(slotId: string): void {
    mutate((b) => stackIntoPrevious(b, slotId));
  }
  function unstackSlot(slotId: string): void {
    mutate((b) => unstack(b, slotId));
  }
  function nudgeSlot(slotId: string, dir: Parameters<typeof nudge>[2]): void {
    mutate((b) => nudge(b, slotId, dir));
  }
  /** A saved layout recalled into a board: the editor only, nothing saved. */
  function replaceBoard(boardId: string, slots: Slot[]): void {
    if (!isReady(boardId)) return refuseUnread(boardId);
    const next = slots.map((s, i) => ({ ...s, order: i }));
    latest.current = { ...latest.current, [boardId]: next };
    putEdits({ [boardId]: next });
    setPicked(null);
  }

  /** Ask before a write that would replace a board's rows, when it has unsaved
   *  work. True to go ahead, with that work dropped. */
  async function confirmReplace(boardId: string, what: string): Promise<boolean> {
    if (!isReady(boardId)) {
      refuseUnread(boardId);
      return false;
    }
    if (!Object.hasOwn(editsRef.current, boardId)) return true;
    const name = boards.find((b) => b.id === boardId)?.name ?? "This board";
    const ok = await confirm({
      title: `Replace the unsaved changes to ${name}?`,
      message: `${what} The edits to ${name} that are not saved yet are lost.`,
      confirmLabel: "Replace",
      destructive: true,
    });
    if (ok) removeEdits([boardId]);
    return ok;
  }

  // ── what the server does at once ─────────────────────────────────────
  /** Run a write; a failure is a toast naming it, and `undefined` to the caller. */
  async function attempt<T>(what: string, run: () => Promise<T>): Promise<T | undefined> {
    try {
      return await run();
    } catch (err) {
      toast.error(`Couldn't ${what}: ${errorMessage(err)}`);
      logFailure("mic-slots", what, err);
      return undefined;
    }
  }

  /** A write that answers the board list: installed, unless boards:changed (sent before the answer) already had the page re-read it. */
  const writeBoards = (write: () => Promise<SlotBoardDTO[]>) =>
    applyReplyUnlessPushed(BOARDS_CHANGED_CHANNEL, write, (list) => qc.setQueryData(BOARDS_KEY, list));

  async function createBoard(input: {
    name: string;
    from?: { boardId: string } | { presetId: string };
    showOn: ShowTarget[];
  }): Promise<string | null> {
    const target = wireTarget();
    const made = await attempt("create the board", () =>
      ipc<{ id: string; boards: SlotBoardDTO[] }>("boards:create", { name: input.name, from: input.from, target }),
    );
    if (!made) return null;
    for (const t of input.showOn) await showOn(t, made.id);
    await refresh();
    setPicked(null);
    return made.id;
  }

  async function renameBoard(boardId: string, name: string): Promise<void> {
    await attempt("rename the board", () => writeBoards(() => ipc<SlotBoardDTO[]>("boards:update", { id: boardId, name })));
  }

  async function duplicateBoard(boardId: string): Promise<string | null> {
    // The copy is made on the server, from what is SAVED: unsaved edits are not in it.
    if (Object.hasOwn(editsRef.current, boardId)) {
      const name = nameOf(boardId);
      const ok = await confirm({
        title: `Duplicate ${name} without its unsaved changes?`,
        message: `The copy is made from ${name}'s saved layout. Its unsaved changes stay on ${name} and are not in the copy; Save all first to include them.`,
        confirmLabel: "Duplicate saved layout",
      });
      if (!ok) return null;
    }
    const made = await attempt("duplicate the board", () =>
      ipc<{ id: string; boards: SlotBoardDTO[] }>("boards:duplicate", { id: boardId }),
    );
    if (!made) return null;
    await refresh();
    return made.id;
  }

  async function deleteBoard(boardId: string, replacement: string | null): Promise<boolean> {
    if (!(await attempt("delete the board", () => sendState("boards:delete", { id: boardId, replacement })))) return false;
    removeEdits([boardId]);
    // Out of the list first, so nothing still mounted asks for its layouts again.
    qc.setQueryData<SlotBoardDTO[]>(BOARDS_KEY, (old) => old?.filter((b) => b.id !== boardId));
    // The board is gone: asking for its layouts again is a 404 in the console.
    qc.removeQueries({ queryKey: ["boards:targets", boardId] });
    qc.removeQueries({ queryKey: ["boards:contents", boardId] });
    await refresh();
    return true;
  }

  async function setColumnWidth(boardId: string, columnWidthIn: number | null): Promise<boolean> {
    return !!(await attempt("set the charger layout", () => writeBoards(() => ipc<SlotBoardDTO[]>("boards:update", { id: boardId, columnWidthIn }))));
  }

  /**
   * Change a widget's config in its view's layout and save that layout. `layoutRev`
   * makes a layout somebody else changed a refusal instead of an overwrite.
   */
  async function rewriteGrid(
    t: ShowTarget,
    what: string,
    change: (c: Extract<LayoutObjectConfig, { type: "slots-grid" }>) => LayoutObjectConfig,
  ): Promise<boolean> {
    const view = latestViews.current.get(t.viewId);
    if (!view?.layout) {
      toast.error(`Couldn't ${what}: its layout is not available.`);
      return false;
    }
    const layout = structuredClone(view.layout);
    walkLayoutObjects(layout.objects, (o) => {
      if (o.id === t.id && o.config.type === "slots-grid") o.config = change(o.config);
    });
    return !!(await attempt(what, () => sendState("views:setLayout", { id: t.viewId, layout, layoutRev: view.layoutRev ?? 0 })));
  }

  /** Point a screen, or a widget, at a board. */
  async function showOn(t: ShowTarget, boardId: string | null): Promise<boolean> {
    if (t.kind === "view") {
      return !!(await attempt(`show the board on ${t.name}`, () => sendState("views:setBoard", { id: t.id, boardId })));
    }
    return rewriteGrid(t, `show the board on ${t.name}`, (c) => pointedGrid(c, boardId));
  }

  /** A screen's or a widget's own display width, the other half of charger alignment. */
  async function setDisplayWidth(t: ShowTarget, displayWidthIn: number): Promise<boolean> {
    if (t.kind === "view") {
      return !!(await attempt(`set the display width of ${t.name}`, () =>
        sendState("views:setSlotsLayout", { id: t.id, slotsLayout: { displayWidthIn } }),
      ));
    }
    return rewriteGrid(t, `set the display width of ${t.name}`, (c) => pointedGrid(c, gridBoardId(c, t.id), displayWidthIn));
  }

  /**
   * Copy a layout over boards, at the target being edited. Written at once.
   *
   * What each copy would do is READ first: a source with no layout is skipped and
   * named (writing its empty list would blank a live wall), and the operator is
   * asked before anything replaces saved or unsaved rows, with the boards and the
   * target named. Edits are dropped only for a board whose copy landed.
   */
  async function copyLayouts(boardIds: string[], from: CopyFrom, sourceName: string): Promise<boolean> {
    const targetName = effectiveSide === "plan" ? `${label} only` : `${namedType(typeName)} default`;
    const copies: SlotBoardDTO[] = [];
    const skipped: string[] = [];
    const replaces: string[] = [];
    try {
      for (const id of boardIds) {
        const b = boards.find((x) => x.id === id);
        if (!b) continue;
        const asked: { serviceTypeId: string | null; planId: string | null } = from.fromPlanId
          ? { serviceTypeId: from.fromServiceTypeId ?? serviceTypeId, planId: from.fromPlanId }
          : from.fromServiceTypeId
            ? { serviceTypeId: from.fromServiceTypeId, planId: null }
            : { serviceTypeId, planId: effectiveSide === "plan" ? planId : null };
        const t = await ipc<SlotTargetsDTO>("boards:targets", { id: from.fromBoardId ?? b.id, ...asked });
        const rows = asked.planId ? (t.overrideSlots ?? t.defaultSlots) : t.defaultSlots;
        if (rows.length === 0) {
          skipped.push(`${b.name}: ${sourceName} has no layout, left as it was`);
          continue;
        }
        copies.push(b);
        const here = targetsById.get(b.id);
        const saved = effectiveSide === "plan" ? (here?.overrideSlots ?? here?.defaultSlots ?? []) : (here?.defaultSlots ?? []);
        if (Object.hasOwn(edits, b.id)) replaces.push(`${b.name} (unsaved changes)`);
        else if (saved.length > 0) replaces.push(`${b.name} (its saved layout)`);
      }
    } catch (err) {
      toast.error(`Couldn't read what to copy: ${errorMessage(err)}`);
      logFailure("mic-slots", "read what to copy", err, sourceName);
      return false;
    }
    if (copies.length === 0) {
      toast.info(`Nothing copied. ${skipped.join("; ")}.`);
      return false;
    }
    if (replaces.length > 0) {
      const ok = await confirm({
        title: `Copy ${sourceName} over ${plural(copies.length, "board")}?`,
        message:
          `${targetName} on ${copies.map((c) => c.name).join(", ")} is replaced. That throws away: ${replaces.join(", ")}.` +
          (skipped.length > 0 ? ` Left as they are: ${skipped.join("; ")}.` : ""),
        confirmLabel: "Copy",
        destructive: true,
      });
      if (!ok) return false;
    }
    // Checked here, not first: the reads above leave the page live, and Save all
    // may have started since.
    if (refuseWhileWriting()) return false;
    const failed: { name: string; message: string }[] = [];
    const landed: string[] = [];
    // The edits the operator agreed to lose: one made while the copies are
    // written is not, and stays.
    const asked = editsRef.current;
    await whileWriting(copies.map((b) => b.id), async () => {
      for (const b of copies) {
        try {
          await sendState("boards:copyFrom", { id: b.id, ...from, target: wireTarget() });
          landed.push(b.id);
        } catch (err) {
          failed.push({ name: b.name, message: errorMessage(err) });
        }
      }
      removeEdits(landed, asked);
    });
    reportPartial("Copy", { done: landed.length, failed });
    await refresh();
    if (failed.length === 0) {
      toast.success(`Copied onto ${plural(landed.length, "board")}.`);
      if (skipped.length > 0) toast.info(`${skipped.join("; ")}.`);
    }
    return failed.length === 0;
  }

  async function copyInto(boardId: string, from: CopyFrom, sourceName: string): Promise<boolean> {
    return copyLayouts([boardId], from, sourceName);
  }

  async function copyIntoAll(from: CopyFrom, sourceName: string): Promise<boolean> {
    return copyLayouts(boards.map((b) => b.id), from, sourceName);
  }

  /** Every board that has a layout of its own for this plan, as the plan-level
   *  actions act on it. */
  const overridden = boards.filter((b) => targetsById.get(b.id)?.overrideSlots != null);

  /** Run a write per board; which landed, and which did not. */
  async function eachBoard(
    ids: readonly string[],
    run: (id: string) => Promise<StageState>,
  ): Promise<{ landed: string[]; failed: { name: string; message: string }[] }> {
    const failed: { name: string; message: string }[] = [];
    const landed: string[] = [];
    for (const id of ids) {
      try {
        await run(id);
        landed.push(id);
      } catch (err) {
        failed.push({ name: boards.find((b) => b.id === id)?.name ?? id, message: errorMessage(err) });
      }
    }
    return { landed, failed };
  }

  function reportPartial(what: string, r: { done: number; failed: { name: string; message: string }[] }): void {
    if (r.failed.length === 0) return;
    const names = r.failed.map((f) => `${f.name} (${f.message})`).join("; ");
    toast.error(`${what}: ${r.done} of ${r.done + r.failed.length} boards done. Not done: ${names}`);
    logFailure("mic-slots", `${what.toLowerCase()} every board`, names, `${r.done} of ${r.done + r.failed.length} done`);
  }

  const nameOf = (id: string) => boards.find((b) => b.id === id)?.name ?? id;

  /** Revert plans to the default for these boards. Their unsaved edits go with the
   *  plan's layout, but only once the request has landed: a refused revert loses
   *  nothing. */
  async function revertBoards(ids: string[], what: string): Promise<boolean> {
    // Only from the plan side: from Default, "unsaved changes" are the default's,
    // and a revert would throw them away with a plan layout they are not part of.
    if (!planId || effectiveSide !== "plan" || ids.length === 0) return false;
    if (refuseWhileWriting()) return false;
    const unsaved = ids.filter((id) => Object.hasOwn(edits, id));
    const ok = await confirm({
      title: `Revert ${what} to the default?`,
      message:
        `The layout saved for ${label} on ${ids.map(nameOf).join(", ")} is deleted, and ${ids.length === 1 ? "it goes" : "they go"} back to ${namedType(typeName)} default.` +
        (unsaved.length > 0 ? ` Unsaved changes to ${unsaved.map(nameOf).join(", ")} are thrown away with it.` : ""),
      confirmLabel: unsaved.length > 0 ? "Revert and discard changes" : "Revert",
      destructive: true,
    });
    if (!ok) return false;
    // As copyLayouts: an edit made while the reverts are written stays.
    const asked = editsRef.current;
    const r = await whileWriting(ids, async () => {
      const done = await eachBoard(ids, (id) => sendState("boards:clearOverride", { id, planId }));
      removeEdits(done.landed, asked);
      return done;
    });
    reportPartial("Revert", { done: r.landed.length, failed: r.failed });
    // Other boards' unsaved plan edits keep the page on the plan side.
    if (r.landed.length > 0 && ids.length > 1 && Object.keys(editsRef.current).length === 0) setOwnSide("default");
    await refresh();
    if (r.failed.length === 0) toast.success(`Reverted ${label} to the default.`);
    return r.failed.length === 0;
  }

  async function revertBoard(boardId: string): Promise<boolean> {
    return revertBoards([boardId], nameOf(boardId));
  }

  async function revertPlan(): Promise<boolean> {
    return revertBoards(overridden.map((b) => b.id), label);
  }

  /**
   * Make plan layouts the default for these boards. The plan's layout is the SAVED
   * one, so unsaved edits are saved first (the confirm says so), and nothing is
   * promoted if that save is refused.
   */
  async function promoteBoards(ids: string[], what: string): Promise<boolean> {
    // Only from the plan side: from Default, unsaved DEFAULT edits would be saved
    // on the next Save all over the promotion they predate.
    if (!planId || effectiveSide !== "plan") return false;
    if (refuseWhileWriting()) return false;
    const unsaved = ids.filter((id) => Object.hasOwn(edits, id));
    const targets = [...new Set([...ids.filter((id) => overridden.some((b) => b.id === id)), ...unsaved])];
    if (targets.length === 0) return false;
    const ok = await confirm({
      title: `Make ${what} the default?`,
      message:
        `${namedType(typeName, true)} default is replaced by the layouts saved for ${label} on ${targets.map(nameOf).join(", ")}, and ${label} stops being an exception.` +
        (unsaved.length > 0 ? ` Unsaved changes to ${unsaved.map(nameOf).join(", ")} are saved first.` : ""),
      confirmLabel: unsaved.length > 0 ? "Save, then set as default" : "Set as default",
      destructive: true,
    });
    if (!ok) return false;
    // One write from the save to the last promote, so nothing starts in between.
    const r = await whileWriting(targets, async () => {
      // Promoted only over a real save of every one of them: a board left out of it
      // (refused, or deleted elsewhere meanwhile) would promote its old layout.
      if (unsaved.length > 0) {
        const saved = await submitSave(unsaved, false);
        if (unsaved.some((id) => !saved.includes(id))) return null;
      }
      return eachBoard(targets, (id) => sendState("boards:promote", { id, planId }));
    });
    if (!r) return false;
    reportPartial("Set as default", { done: r.landed.length, failed: r.failed });
    if (r.landed.length > 0 && Object.keys(editsRef.current).length === 0) setOwnSide("default");
    await refresh();
    if (r.failed.length === 0) toast.success(`${label} is now ${namedType(typeName)} default.`);
    return r.failed.length === 0;
  }

  async function promoteBoard(boardId: string): Promise<boolean> {
    return promoteBoards([boardId], nameOf(boardId));
  }

  async function promotePlan(): Promise<boolean> {
    return promoteBoards(boards.map((b) => b.id), label);
  }

  return {
    // data
    boards,
    boardsLoading: boardsQ.isLoading,
    boardsError: boardsQ.error ?? null,
    targetsFailed,
    targetsErrorById,
    isReady,
    views,
    boardsMap,
    targetsById,
    liveDevices,
    // the target
    editing,
    serviceTypeId,
    planId,
    hasPlan,
    side: effectiveSide,
    setSide,
    hasOverride,
    label,
    typeName,
    wireTarget,
    // unsaved work
    dirty,
    dirtyIds,
    saving,
    /** A write is out: Save all, Discard, copy, revert and promote wait for it. */
    busy: writes > 0,
    saveError,
    changedElsewhere,
    saveAll,
    discard,
    discardAll,
    // layout edits
    selection,
    selectedSlot,
    select,
    highlighted,
    showSlots,
    mutate,
    updateSlot,
    addSlot,
    addSpacer,
    duplicateSlot,
    removeSelected,
    toggleStack,
    stackSlot,
    unstackSlot,
    nudgeSlot,
    replaceBoard,
    // board-level writes
    createBoard,
    renameBoard,
    duplicateBoard,
    deleteBoard,
    setColumnWidth,
    showOn,
    setDisplayWidth,
    copyInto,
    copyIntoAll,
    revertBoard,
    promoteBoard,
    revertPlan,
    promotePlan,
    confirmReplace,
    refresh,
  };
}

export type MicSlots = ReturnType<typeof useMicSlots>;
