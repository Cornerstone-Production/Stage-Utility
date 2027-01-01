// use-draft-keeper.ts — the plot editor keeps its unsaved items on the server as a draft
// (PUT /api/stageplots/plots/:id/draft), so a reload, a closed tab or a crash loses nothing.
//
// A change is stored a second after the last one, and on leaving the page (a keepalive
// request on pagehide). Every draft write, every Save and every answer that drops the draft runs
// one after another (`inTurn`), and a Save or a drop has changed what the editor shows before the
// next one starts, so a draft write can never land after it and leave a draft of what was just
// saved or dropped; the keepalive cannot wait its turn, so it is not sent while one of those is on
// its way with the same items. A draft is kept on a version of the plot: when that moves and the items
// did not (a rename or a fade, here or elsewhere), it is stored again on the new one, so it
// never opens as saved elsewhere. A store that fails is tried again after 2 s, then 4,
// 8… up to 30, said once on the client log when it starts failing and once when it is kept
// again. A draft turned clean again (undo back to the saved plot) is deleted; a delete that
// fails is shown (`dropError`) and the draft opens again next time.
//
// Every write, delete and Save says which draft this editor knows (`known`): the one its items
// came from, and any it kept itself. While the server holds another (`held`, which another desk
// kept), nothing here replaces or deletes it: this editor waits, keeping its items on the page,
// and stores them once that draft has gone. Only a flush or the page closing asks the server
// again meanwhile, and the server refuses it. Its own draft going from the server while its
// items are still unsaved (another desk had opened it, and saved or discarded it) is stored again.
//
// A page that only shows a draft another page kept (`showing`) stores nothing, sends nothing as
// it closes, and deletes the draft only when the operator discards it. What it shows when that
// draft goes or changes is the editor's to do (use-plot-draft.ts).
//
// An answer can arrive once the page shows another plot. Every job is for the plot it began on,
// and one that finds another open changes nothing of what is held here.
//
// What the editor shows follows from what is held here: nothing to keep, being kept, kept
// at a time, or not kept (and why, or whose draft is in the way). Only kept is safe to leave; see `unstored`.

import { useEffect, useMemo, useRef, useState } from "react";

import { errorMessage } from "@main/services/errors";
import { knowsDraft } from "@main/services/stageplots-doc";
import type { DraftKnown, PlotDraft, PlotItem } from "@main/types/stageplots";

import type { ApiError } from "../../lib/api";
import { logToServer } from "../../lib/client-log";
import { useLatestRef } from "../../lib/use-latest-ref";
import { nextRetryDelay, withJitter } from "../../lib/retry-delay";
import { fittedItems, sameItems } from "./editor-state";
import { stageplotsApi } from "./stageplots-api";

/** How long after the last change the draft is stored. */
export const KEEP_DELAY_MS = 1000;
/** A failed store is tried again after this, doubling up to RETRY_MAX_MS. */
export const RETRY_FIRST_MS = 2000;
export const RETRY_MAX_MS = 30_000;

export type KeepStatus =
  /** Nothing unsaved. */
  | { kind: "idle" }
  /** The newest change is on its way. */
  | { kind: "keeping" }
  /** The newest change is on the server, as of `savedAt`. */
  | { kind: "kept"; savedAt: string }
  /** Another desk's draft, kept at `savedAt`, holds the plot's one place: this page's waits until it has gone. */
  | { kind: "blocked"; savedAt: string }
  /** The last store failed, for `reason`; it is being tried again. */
  | { kind: "failed"; reason: string };

/** Why a request failed, in the banner's words. */
function failure(err: unknown): string {
  const status = (err as ApiError).status;
  return typeof status === "number" ? `the server refused it: ${errorMessage(err)}` : "the server did not answer";
}

export interface DraftKeeper {
  status: KeepStatus;
  /** The draft the open plot's items came from, or the last this editor kept of it. */
  kept: PlotDraft | null;
  /** The items are the draft another page kept, as it kept it, and this page has kept none since. */
  showing: boolean;
  /** The newest change is not on the server: leaving now would lose it. */
  unstored: boolean;
  /** Why the server still holds a draft that was meant to go, or null. */
  dropError: string | null;
  /** Store the newest change now, after anything queued; true once it is on the server (or there is nothing to store). */
  flush: () => Promise<boolean>;
  /**
   * Run a job that ends the draft of `items` (a Save of them, or dropping them) once every draft
   * write before it has finished, and before any after it starts. `fn` has to draw what it did
   * (flushSync) before it resolves: the draft write after it reads what the editor shows. While
   * it is on its way, the page closing sends no draft of those items: one landing after it would
   * put the draft back.
   */
  inTurn: <T>(items: PlotItem[], fn: () => Promise<T>) => Promise<T>;
  /** The operator discarded the draft: once nothing is unsaved it goes from the server too, whoever kept it. */
  letGo: () => void;
  /** Delete plot `forPlot`'s draft from the server, from inside a job of `inTurn`: null once it has gone, else why it has not, and it is still kept. */
  remove: (forPlot: string) => Promise<string | null>;
  /** The plot changed: what the server keeps for it now (its draft, or none). Call during render. */
  reset: (kept: PlotDraft | null) => void;
  /** The server no longer has this plot's draft (it was saved). */
  forget: () => void;
  /** Which draft of plot `forPlot` this editor knows, for a Save: read as it is sent. */
  known: (forPlot: string) => DraftKnown;
}

interface Keeping {
  plotId: string | null;
  items: PlotItem[];
  baseVersion: number;
  kept: PlotDraft | null;
  held: PlotDraft | null;
}

/** Whether `kept` is this plot's items, on this version, and still the draft the server holds. Anything else is not on the server. */
function isKept({ kept, held, plotId, items, baseVersion }: Keeping): boolean {
  return kept !== null && kept.savedAt === held?.savedAt && kept.plotId === plotId && kept.baseVersion === baseVersion && sameItems(kept.items, items);
}

/** What this editor knows of the plot's draft on the server. */
const knownBy = ({ kept, plotId, editor }: { kept: PlotDraft | null; plotId: string | null; editor: string }): DraftKnown => ({
  drawnFrom: kept?.plotId === plotId ? (kept?.savedAt ?? null) : null,
  editor,
});

export function useDraftKeeper({
  plotId,
  items,
  dirty,
  baseVersion,
  baseItems,
  height,
  held,
  editor,
  busy,
  onKept,
  onDropped,
  onWriting,
}: {
  plotId: string | null;
  items: PlotItem[];
  /** The items are neither the saved ones they are drawn on nor the plot's now. */
  dirty: boolean;
  baseVersion: number;
  /** What the plot held at baseVersion, while a save has gone past it; the server keeps the same with the draft. */
  baseItems: PlotItem[] | undefined;
  /** The plot's height: a kept draft is shown fitted to it. */
  height: number;
  /** The draft of the plot the server holds, as last read, whoever kept it. */
  held: PlotDraft | null;
  /** This editor's id. */
  editor: string;
  /** A Save, or a draft being deleted for the saved plot, is on its way: what it does to the draft is not news. */
  busy: boolean;
  /** The server's draft of the plot is this one: kept here, or another desk's that a write was refused for. */
  onKept: (draft: PlotDraft) => void;
  onDropped: (plotId: string, known: DraftKnown) => void;
  /** A write of the plot's draft is going out; call what it answers once it is done. */
  onWriting: (plotId: string) => () => void;
}): DraftKeeper {
  const [stored, setKept] = useState<PlotDraft | null>(null);
  const kept = useMemo(() => stored && { ...stored, items: fittedItems(stored.items, height) }, [stored, height]);
  const [failed, setFailed] = useState<string | null>(null);
  const [dropError, setDropError] = useState<string | null>(null);
  const showing = kept !== null && kept.plotId === plotId && kept.editor !== editor && held?.editor !== editor && sameItems(kept.items, items);
  /** This page's own work is none of it: it stores and deletes nothing, and leaving loses nothing. */
  const viewing = dirty && showing;
  const latest = useLatestRef({ plotId, items, dirty, baseVersion, baseItems, kept, held, viewing, editor, onKept, onDropped, onWriting });
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryMs = useRef(0);
  const failing = useRef(false);
  /** The items whose draft a job on its way is ending, or null: the page closing sends no draft of them. */
  const ending = useRef<PlotItem[] | null>(null);
  /** The plot whose draft this page was only viewing when it was last unsaved: turning clean there is that draft's doing, or the plot's, and deletes nothing. */
  const viewed = useRef<string | null>(null);
  /** Unmounted: a store that fails after this sets no retry. */
  const gone = useRef(false);

  // Plain functions: every one reads what changes through `latest` and the refs above, never
  // from the render that made it, so a timer or an answer that outlives that render still acts
  // on the newest state.

  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.current.then(fn, fn);
    queue.current = run.catch(() => undefined);
    return run;
  }

  function hold(): void {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }

  /** Whether the page still shows plot `id`: asked after every wait. */
  const isOpen = (id: string) => latest.current.plotId === id;

  function store(forPlot: string): Promise<boolean> {
    return serial(async () => {
      const now = latest.current;
      // The plot was left (its draft stored first, or let go), or there is nothing of this page's to store.
      if (now.plotId !== forPlot || !now.dirty || now.viewing) return true;
      const sent = now.items;
      if (isKept(now)) return true;
      const done = now.onWriting(forPlot);
      try {
        const r = await stageplotsApi.keepDraft(forPlot, now.baseVersion, sent, knownBy(now));
        const draft: PlotDraft = { plotId: forPlot, items: sent, baseVersion: r.baseVersion, savedAt: r.savedAt, editor: now.editor, ...(now.baseItems ? { baseItems: now.baseItems } : {}) };
        latest.current.onKept(draft);
        retryMs.current = 0;
        if (isOpen(forPlot)) {
          setKept(draft);
          setFailed(null);
        }
        if (failing.current) {
          failing.current = false;
          logToServer("stageplots", `the unsaved draft of plot ${forPlot} is kept again`);
        }
        // Discarded (or undone back to the saved plot) while it was on its way: it goes again.
        if (isOpen(forPlot) && !latest.current.dirty) void drop(forPlot);
        return true;
      } catch (err) {
        const theirs = (err as ApiError).status === 409 ? (err as ApiError).body?.draft : undefined;
        if (theirs) {
          // Another desk's draft is in the way, said by the server on /log. Not tried again on a
          // timer: the effect below stores these items once that draft has gone.
          latest.current.onKept(theirs as PlotDraft);
          if (isOpen(forPlot)) {
            hold();
            setFailed(null);
          }
          return false;
        }
        const reason = failure(err);
        if (!isOpen(forPlot)) {
          logToServer("stageplots", `could not keep the unsaved draft of plot ${forPlot} (${reason}); its editor shows another plot now`);
          return false;
        }
        setFailed(reason);
        if (!failing.current) {
          failing.current = true;
          logToServer("stageplots", `could not keep the unsaved draft of plot ${forPlot} (${reason}); trying again`);
        }
        retryMs.current = nextRetryDelay(retryMs.current, RETRY_FIRST_MS, RETRY_MAX_MS);
        hold();
        // Not once the editor is gone: its last chance was the keepalive on pagehide.
        if (!gone.current) timer.current = setTimeout(() => void store(forPlot), withJitter(retryMs.current));
        return false;
      } finally {
        done();
      }
    });
  }

  const known = (forPlot: string): DraftKnown => knownBy({ ...latest.current, plotId: forPlot });

  async function remove(forPlot: string): Promise<string | null> {
    const by = known(forPlot);
    const done = latest.current.onWriting(forPlot);
    try {
      await stageplotsApi.discardDraft(forPlot, by);
      if (isOpen(forPlot)) {
        setKept(null);
        setDropError(null);
      }
      latest.current.onDropped(forPlot, by);
      return null;
    } catch (err) {
      const reason = failure(err);
      logToServer("stageplots", `could not delete the unsaved draft of plot ${forPlot} (${reason}); it opens again next time`);
      return reason;
    } finally {
      done();
    }
  }

  async function drop(forPlot: string): Promise<void> {
    const reason = await serial(() => remove(forPlot));
    if (reason && isOpen(forPlot)) setDropError(reason);
  }

  /** Another desk's draft, which these items were not drawn from. */
  const theirs = held && !knowsDraft(held, knownBy({ kept, plotId, editor })) ? held : null;

  // A change, or the plot's version moving under unchanged items, or its draft going from the
  // server while its items are still unsaved here: stored a second after the last one, unless
  // another desk's draft is in the way. Clean again (undo back to the saved plot): the server's draft goes.
  useEffect(() => {
    if (!plotId || busy) return;
    if (!dirty) {
      hold();
      if (latest.current.kept?.plotId === plotId && viewed.current !== plotId) void drop(plotId);
      return;
    }
    viewed.current = viewing ? plotId : null;
    if (viewing || isKept(latest.current)) return;
    hold();
    if (theirs) return;
    timer.current = setTimeout(() => void store(plotId), KEEP_DELAY_MS);
    // hold, drop and store read only refs, whichever render made them; `latest` is a ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plotId, items, dirty, baseVersion, busy, viewing, held?.savedAt, theirs === null]);

  // Leaving the page: the newest change goes as a keepalive request, which outlives the page,
  // unless a job on its way is saving or dropping those very items.
  useEffect(() => {
    const onHide = () => {
      const now = latest.current;
      if (!now.plotId || !now.dirty || now.viewing || isKept(now)) return;
      if (ending.current && sameItems(ending.current, now.items)) return;
      stageplotsApi.keepDraftOnLeave(now.plotId, now.baseVersion, now.items, knownBy(now));
    };
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, [latest]);

  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      hold();
    };
  }, []);

  const flush = (): Promise<boolean> => {
    const forPlot = latest.current.plotId;
    if (!forPlot) return Promise.resolve(true);
    hold();
    return store(forPlot);
  };

  const inTurn = <T,>(ends: PlotItem[], fn: () => Promise<T>): Promise<T> => {
    hold();
    ending.current = ends;
    return serial(fn).finally(() => {
      if (ending.current === ends) ending.current = null;
    });
  };

  const letGo = () => {
    hold();
    viewed.current = null;
  };

  const reset = (next: PlotDraft | null) => {
    setKept(next);
    setFailed(null);
    setDropError(null);
  };
  const forget = () => {
    setKept(null);
    setFailed(null);
  };

  const safe = !dirty || viewing || isKept({ plotId, items, baseVersion, kept, held });
  let status: KeepStatus = { kind: "keeping" };
  if (!dirty) status = { kind: "idle" };
  else if (safe && kept) status = { kind: "kept", savedAt: kept.savedAt };
  else if (theirs) status = { kind: "blocked", savedAt: theirs.savedAt };
  else if (failed !== null) status = { kind: "failed", reason: failed };
  return { status, kept, showing, unstored: !safe, dropError, flush, inTurn, letGo, remove, reset, forget, known };
}
