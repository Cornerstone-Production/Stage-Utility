// use-plot-draft.ts — the plot editor's draft of the open plot beside the plot as the server has
// it: what is unsaved, whether the plot was saved elsewhere since the draft began, and the ways
// to end that. The items and their history are editor-state.ts's; keeping them on the server is
// use-draft-keeper.ts's.
//
// Three item lists, and everything follows from them. BASE, the saved items the draft is drawn
// on (draft.savedItems, at version base.version). SAVED, the plot's items now. And the draft's
// own. Unsaved: they are neither BASE nor SAVED. A conflict: unsaved, and SAVED is no longer
// BASE. The items decide, not the version: a rename, a fade or a background that moved no item
// changes the version alone, and a restore can bring other items under the same one. Nor does a
// device renamed in the patch count (sameItems leaves the names of linked points out). Nothing
// sets a conflict; every save, discard and switch asks whether there is one.
//
// A page that only shows a draft another page kept (keeper.viewing) follows the server: a newer
// draft is shown in its place, and one that went leaves the saved plot and a note of why.
//
// Both answers to a conflict hold to what was on screen when they were asked. The save goes out
// on that version, so one that landed since refuses it (409); the saved plot is read again before
// the draft is deleted, and the draft is deleted before the saved plot is shown. Either way a
// plot with other items than the ones shown is asked about again.
//
// Each of these is for the plot that was open when it was pressed. Whatever follows a wait asks
// whether that plot is still open (isOpen) before it touches what is on screen, and what a job
// did is drawn before the next one in the queue reads it (flushSync).

import { useCallback, useMemo, useReducer, useState } from "react";
import { flushSync } from "react-dom";

import { errorMessage } from "@main/services/errors";
import { plotHeight } from "@main/services/stageplots-doc";
import { keepNewerLinks, resolveItems, stampLinks, type PatchContext, type PatchRead, type ResolvedItems } from "@main/services/stageplots-patch-link";
import type { Plot, PlotDraft, PlotItem, StagePlotsView } from "@main/types/stageplots";

import { confirm } from "../../components/ui/confirm-dialog";
import type { ApiError } from "../../lib/api";
import { useLatestRef } from "../../lib/use-latest-ref";
import { useResyncOn } from "../../lib/use-resync-on";
import { differingIds, replacesLine } from "../../main/stageplots/compare-plots";
import { backgroundOf } from "../../main/stageplots/doc-helpers";
import { editorReducer, fittedItems, initialEditorState, isDirty, sameItems, type EditorAction, type EditorState } from "../../main/stageplots/editor-state";
import { stageplotsApi } from "../../main/stageplots/stageplots-api";
import { useDraftKeeper, type DraftKeeper } from "../../main/stageplots/use-draft-keeper";
import type { PlotDraftsState } from "../../main/stageplots/use-plot-drafts";
import { savedWhen } from "./stageplots-banners";

/** Which of the two the canvas shows while the plot was saved elsewhere. */
export type PlotView = "mine" | "saved";

/** What became of the draft, said until something changes: this page's was saved over the plot, or dropped for it; or another page's, kept at `savedAt`, went. */
type Note = { kind: "mine"; items: PlotItem[] } | { kind: "saved"; items: PlotItem[] } | { kind: "gone"; savedAt: string };

type Banner = "none" | "viewing" | "unsaved" | "conflict" | "note";

export interface PlotDraftEditor {
  draft: EditorState;
  /** Every edit goes through here: none is made while the saved plot is showing. */
  edit: (action: EditorAction) => void;
  /** The draft as drawn: linked points with their devices' names and colours. */
  shown: ResolvedItems;
  dirty: boolean;
  /** The plot was saved elsewhere, other items than this draft was drawn on. Nothing saves, discards or switches around it. */
  conflict: boolean;
  /** The saved plot, set while the canvas shows it instead of the draft. */
  savedShown: ResolvedItems | null;
  /** The plot as the server has it. */
  saved: Plot | null;
  view: PlotView;
  setView: (v: PlotView) => void;
  /** The items that differ between the draft and the saved plot, while there is a conflict on screen. */
  differing: ReadonlySet<string> | undefined;
  banner: Banner;
  /** When the draft this plot opened with was kept. */
  restored: string | null;
  note: Note | null;
  clearNote: () => void;
  /** A save, or the draft's delete, is on its way. */
  busy: boolean;
  error: string | null;
  keeper: DraftKeeper;
  /** Save the draft; true when it landed. */
  saveDraft: () => Promise<boolean>;
  /** Drop the draft, here and on the server; false when a conflict has to be answered first. */
  discard: () => boolean;
  /** Ask, then save the draft over the plot saved elsewhere. */
  keepMine: () => Promise<void>;
  /** Ask, then delete the draft and show the plot saved elsewhere. */
  useSaved: () => Promise<void>;
  /** Before anything that leaves this plot: true to go on. */
  confirmLeave: () => Promise<boolean>;
}

async function readPlot(id: string): Promise<Plot | null> {
  return (await stageplotsApi.get()).plots.find((p) => p.id === id) ?? null;
}

export function usePlotDraft({
  doc,
  plot,
  where,
  drafts,
  keptDrafts,
  patch,
  patchContext,
  timeZone,
  refresh,
  onDraftNote,
}: {
  doc: StagePlotsView;
  plot: Plot | null;
  /** The plot in a sentence: "Main room · Standard". */
  where: string;
  drafts: PlotDraftsState;
  /** Every kept draft by plot, read before the editor was drawn. */
  keptDrafts: ReadonlyMap<string, PlotDraft>;
  patch: PatchRead | null;
  patchContext: PatchContext;
  timeZone: string;
  refresh: () => void;
  /** What the drafts file could not do after a save that landed, or null. */
  onDraftNote: (note: string | null) => void;
}): PlotDraftEditor {
  const height = plotHeight(backgroundOf(doc, plot));
  const [draft, dispatch] = useReducer(editorReducer, null, () => initialEditorState(plot?.items ?? [], height));
  /** The version the draft is drawn on: what Save sends. Not `known`: what the plot held then is not, and draft.savedItems is the plot as it was when the draft opened. */
  const [base, setBase] = useState({ version: plot?.version ?? 0, known: true });
  /** The plot as this page's own last request answered it, until the document catches up. */
  const [answered, setAnswered] = useState<Plot | null>(null);
  /** The plot as it stood when a request of this page's went out, until that is answered: what the server announces of it meanwhile is this page's doing, not news. */
  const [sending, setSending] = useState<Plot | null>(null);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<PlotView>("mine");
  const [note, setNote] = useState<Note | null>(null);
  const [restored, setRestored] = useState<string | null>(null);
  /** The plot the draft was loaded for: the render that picks another still holds the one before, and the first render none. */
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  useResyncOn([plot], () => {
    if (answered && plot?.id === answered.id && plot.version >= answered.version) setAnswered(null);
  });

  const busy = sending !== null;
  const ahead = answered && plot && answered.id === plot.id && answered.version > plot.version ? answered : plot;
  const saved = sending && sending.id === plot?.id ? sending : ahead;
  const past = useMemo(() => saved !== null && !(base.known && sameItems(saved.items, draft.savedItems)), [saved, base.known, draft.savedItems]);
  const dirty = useMemo(() => isDirty(draft) && !(past && saved && sameItems(draft.items, saved.items)), [draft, past, saved]);
  const conflict = dirty && past && plot?.id === loadedFor;
  const gesturing = draft.gesture !== null;
  const held = plot ? (keptDrafts.get(plot.id) ?? null) : null;
  const keeper = useDraftKeeper({
    plotId: plot?.id ?? null,
    items: draft.items,
    dirty,
    baseVersion: base.version,
    baseItems: past && base.known ? draft.savedItems : undefined,
    height,
    held,
    editor: drafts.editor,
    busy,
    onKept: drafts.kept,
    onDropped: drafts.dropped,
    onWriting: drafts.writing,
  });

  /** Show the saved plot, with nothing unsaved. */
  const showSaved = (now: Plot | null) => {
    dispatch({ type: "load", items: now?.items ?? [], height });
    setBase({ version: now?.version ?? 0, known: true });
    setRestored(null);
  };
  /** Show the plot with its kept draft over it, drawn on what the plot held at the draft's version. */
  const open = (kept: PlotDraft | null) => {
    showSaved(saved);
    keeper.reset(kept);
    if (!kept || !saved || sameItems(fittedItems(kept.items, height), saved.items)) return;
    const baseItems = kept.baseVersion === saved.version ? saved.items : kept.baseItems;
    dispatch({ type: "restore", items: kept.items, base: baseItems ?? saved.items });
    setBase({ version: baseItems && sameItems(baseItems, saved.items) ? saved.version : kept.baseVersion, known: baseItems !== undefined });
    setRestored(kept.savedAt);
  };

  // Another plot: its items, or its kept draft over them, and nothing said of the last one.
  useResyncOn([plot?.id], () => {
    open(held);
    setError(null);
    setNote(null);
    setLoadedFor(plot?.id ?? null);
  });
  // The same plot, changed, and again when the draft turns clean (Discard, or undo back to its
  // base), so a save from elsewhere that landed meanwhile is taken then. Never under a drag.
  useResyncOn([saved, dirty, gesturing], () => {
    if (!saved || saved.id !== loadedFor || gesturing) return;
    if (!past) setBase({ version: saved.version, known: true });
    else if (!dirty) showSaved(saved);
    // The document caught up with a draft drawn on a version it did not have yet.
    else if (!base.known && base.version === saved.version) {
      dispatch({ type: "base", items: saved.items });
      setBase({ version: saved.version, known: true });
    }
  });
  // A draft this page only shows went from the server, or its editor kept it again. Not while
  // this page is asking what to do with it, or doing it.
  const settled = !asking && !busy && !gesturing && plot?.id === loadedFor;
  useResyncOn([held, keeper.showing, settled], () => {
    if (!keeper.showing || !keeper.kept || !settled) return;
    if (!held) {
      showSaved(saved);
      keeper.reset(null);
      setError(null);
      setNote({ kind: "gone", savedAt: keeper.kept.savedAt });
    } else if (held.savedAt !== keeper.kept.savedAt) open(held);
  });
  useResyncOn([dirty, gesturing, saved], () => {
    if (note && ((dirty && !gesturing) || (note.kind !== "gone" && saved && !sameItems(note.items, saved.items)))) setNote(null);
  });
  useResyncOn([plot?.id, conflict], () => setView("mine"));
  useResyncOn([height], () => dispatch({ type: "height", height }));

  // The banner pushes the page down when it appears or grows. Mid-drag that would move the canvas
  // under the pointer and the item would jump across the plot, so it waits for the gesture to end.
  const opened = restored !== null && keeper.status.kind === "kept" && keeper.status.savedAt === restored;
  const wanted: Banner = conflict ? "conflict" : dirty ? (opened ? "viewing" : "unsaved") : note ? "note" : "none";
  const [banner, setBanner] = useState<Banner>("none");
  useResyncOn([wanted, gesturing], () => {
    if (!gesturing || (wanted === "unsaved" && banner === "viewing")) setBanner(wanted);
  });
  const comparing = conflict && banner === "conflict";
  const showingSaved = comparing && view === "saved";

  // A linked point whose device cannot be read shows its last name, and the stored plot has the newest.
  const savedItems = saved?.items;
  const shown = useMemo(() => resolveItems(savedItems ? keepNewerLinks(draft.items, savedItems, null) : draft.items, patch, patchContext), [draft.items, savedItems, patch, patchContext]);
  const savedDrawn = useMemo(() => (comparing && saved ? resolveItems(saved.items, patch, patchContext) : null), [comparing, saved, patch, patchContext]);
  const differing = useMemo(() => (savedDrawn ? differingIds(shown.items, savedDrawn.items) : undefined), [shown.items, savedDrawn]);

  const latest = useLatestRef({ plotId: plot?.id ?? null, draft, shown, base, saved, dirty, conflict, busy, held, keeper, showingSaved });
  const edit = useCallback(
    (action: EditorAction) => {
      if (!latest.current.showingSaved) dispatch(action);
    },
    [latest],
  );

  /** Whether the page still shows plot `id`: asked after every wait. */
  const isOpen = (id: string) => latest.current.plotId === id;
  /** Say what could not be done to plot `id`: over its banner, or by its name once the page shows another. */
  const fail = (id: string, why: string) => (isOpen(id) ? setError(why) : onDraftNote(`${where}: ${why}`));

  /**
   * Save the draft over `over`, the plot as the operator last saw it: what landed, or `news`, the
   * plot when it has other items than that now and nothing was saved, or why it failed. A 409
   * over a plot with the same items (a rename, a fade or a background that landed before its
   * broadcast did) is sent once more on the new version.
   */
  const put = async (over: Pick<Plot, "id" | "version" | "items">): Promise<{ landed: Plot } | { news: Plot } | null> => {
    const now = latest.current;
    const sent = now.draft.items;
    // Each linked point saves the name and colour it shows now. `sent` stays the draft's own
    // list, so the saved reducer still knows the draft is the one that was saved.
    const stamped = stampLinks(sent, now.shown.links);
    setSending(now.saved);
    try {
      // After any draft write already on its way, and before any after: the server deletes this
      // editor's draft as the save lands, and no draft write may land after that and bring it back.
      const r = await keeper.inTurn(sent, async (): Promise<{ landed: Plot; draftNotice: string | null } | { news: Plot }> => {
        const by = keeper.known(over.id);
        for (let version = over.version, again = false; ; again = true) {
          try {
            const answer = await stageplotsApi.saveItems(over.id, version, stamped, by);
            flushSync(() => {
              setSending(null);
              setAnswered(answer.plot);
              drafts.dropped(over.id, by);
              if (!isOpen(over.id)) return;
              dispatch({ type: "saved", sent, items: answer.plot.items });
              setBase({ version: answer.plot.version, known: true });
              setRestored(null);
              setError(null);
              keeper.forget();
            });
            return { landed: answer.plot, draftNotice: answer.draftNotice ?? null };
          } catch (err) {
            if ((err as ApiError).status !== 409) throw err;
            const fresh = await readPlot(over.id);
            if (!fresh) throw err;
            if (!sameItems(fresh.items, over.items)) return { news: fresh };
            if (again) throw err;
            version = fresh.version;
          }
        }
      });
      if ("news" in r) {
        setAnswered(r.news);
        if (isOpen(over.id)) setError(null);
        return r;
      }
      onDraftNote(r.draftNotice);
      // Changed again while the save was on its way: that is a draft on the saved version.
      if (isOpen(over.id)) void keeper.flush();
      return r;
    } catch (err) {
      fail(over.id, errorMessage(err));
      return null;
    } finally {
      setSending(null);
      refresh();
    }
  };

  const saveDraft = async (): Promise<boolean> => {
    const now = latest.current;
    if (!now.plotId || now.conflict || now.busy) return false;
    const r = await put({ id: now.plotId, version: now.base.version, items: now.draft.savedItems });
    return r !== null && "landed" in r;
  };

  const discard = (): boolean => {
    if (latest.current.conflict || latest.current.busy) return false;
    keeper.letGo();
    dispatch({ type: "discard" });
    setRestored(null);
    setError(null);
    return true;
  };

  /** Ask about the plot on screen, do it, and ask again for as long as `act` answers with a plot that is not the one asked about. */
  const settle = async (question: (over: Plot) => Parameters<typeof confirm>[0], act: (over: Plot) => Promise<Plot | null>): Promise<void> => {
    let over = latest.current.saved;
    if (!over || asking || busy) return;
    setAsking(true);
    try {
      while (over && (await confirm(question(over)))) {
        const now = latest.current;
        // The plot or the draft asked about is no longer what this page shows.
        if (!isOpen(over.id) || !now.dirty) return;
        if (now.keeper.showing && now.held && now.held.savedAt !== now.keeper.kept?.savedAt) return;
        const news: Plot | null = await act(over);
        if (!isOpen(over.id)) return;
        const { draft: mine, base: on } = latest.current;
        if (!news || sameItems(news.items, mine.items) || (on.known && sameItems(news.items, mine.savedItems))) return;
        over = news;
      }
    } finally {
      setAsking(false);
    }
  };

  const keepMine = () =>
    settle(
      (over) => {
        const now = latest.current;
        const drawn = (items: PlotItem[]) => resolveItems(keepNewerLinks(items, over.items, null), patch, patchContext).items;
        return {
          title: "Save your draft instead?",
          message: replacesLine({
            when: savedWhen(over.itemsSavedAt, timeZone),
            base: now.base.known ? drawn(now.draft.savedItems) : null,
            mine: now.shown.items,
            saved: drawn(over.items),
          }),
          confirmLabel: "Save my draft",
        };
      },
      async (over) => {
        const r = await put(over);
        if (r && "landed" in r && isOpen(over.id)) setNote({ kind: "mine", items: r.landed.items });
        return r && "news" in r ? r.news : null;
      },
    );

  const useSaved = () =>
    settle(
      () => ({ title: "Use the saved plot?", message: "Your draft is deleted. This cannot be undone.", confirmLabel: "Use the saved plot" }),
      async (over) => {
        setSending(latest.current.saved);
        try {
          return await keeper.inTurn(latest.current.draft.items, async () => {
            const fresh = await readPlot(over.id);
            // Nothing of this plot's is deleted, and nothing of another's touched, once the page has left it.
            if (!fresh || !isOpen(over.id)) return null;
            setAnswered(fresh);
            if (!sameItems(fresh.items, over.items)) return fresh;
            const failed = await keeper.remove(over.id);
            if (failed) {
              fail(over.id, `Your draft could not be deleted (${failed}), so it is still here. Try again.`);
              // An answer that was lost may have deleted it all the same.
              void drafts.refresh();
              return null;
            }
            flushSync(() => {
              setSending(null);
              if (!isOpen(over.id)) return;
              showSaved(fresh);
              setError(null);
              setNote({ kind: "saved", items: fresh.items });
            });
            return null;
          });
        } catch (err) {
          fail(over.id, `The saved plot could not be read (${errorMessage(err)}), so your draft is still here. Try again.`);
          return null;
        } finally {
          setSending(null);
          refresh();
        }
      },
    );

  /**
   * Unsaved changes are stored as the plot's draft first and it goes on without asking; only a
   * draft that could not be stored asks, and is dropped on yes. With nothing unsaved it still
   * waits for what is on its way, so a draft discarded while it was being stored goes too.
   */
  const confirmLeave = async (): Promise<boolean> => {
    const leaving = latest.current.plotId;
    if (leaving === null || (await keeper.flush()) || !isOpen(leaving)) return true;
    const ok = await confirm({
      title: "Discard unsaved changes?",
      message: `The draft of ${where} could not be kept on the server, so going on loses your changes.`,
      confirmLabel: "Discard changes",
      destructive: true,
    });
    if (ok && isOpen(leaving)) {
      keeper.letGo();
      dispatch({ type: "discard" });
    }
    return ok;
  };

  return {
    draft,
    edit,
    shown,
    dirty,
    conflict,
    savedShown: showingSaved ? savedDrawn : null,
    saved,
    view,
    setView,
    differing,
    banner,
    restored,
    note,
    clearNote: () => setNote(null),
    busy: busy || asking,
    error,
    keeper,
    saveDraft,
    discard,
    keepMine,
    useSaved,
    confirmLeave,
  };
}
