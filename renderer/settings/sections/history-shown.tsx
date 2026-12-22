// What History last showed, kept in memory while the app stays open so going
// back to it draws at once; the page still re-reads everything on each visit.
// A reload empties it, so an update never hands the page a shape it no longer
// reads. A context, not a module variable, so it lives as long as the app; with
// no provider (every test that renders History alone) nothing is kept.

import { createContext, useContext, useState, type ReactNode } from "react";

/** One row's sound record: the record, `null` for no sound recorded, `"error"` when the read failed. */
export type RowSpl = ServiceSplHistory | null | "error";

export interface HistoryShown {
  /** `null` until a read has succeeded, and again after one fails. */
  timeline: ServiceTimeline[] | null;
  attendance: ServiceAttendanceSummary[] | null;
  spl: SplServiceSummary[] | null;
  /** The rows' sound records, by service key. */
  rowSpl: ReadonlyMap<string, RowSpl>;
}

export interface HistoryKeeper {
  /** What the page showed when it last kept it. */
  readonly last: HistoryShown;
  keep: (shown: HistoryShown) => void;
}

const HistoryShownContext = createContext<HistoryKeeper | null>(null);

export function HistoryShownProvider({ children }: { children: ReactNode }) {
  const [keeper] = useState<HistoryKeeper>(() => {
    let last: HistoryShown = { timeline: null, attendance: null, spl: null, rowSpl: new Map() };
    return {
      get last() {
        return last;
      },
      keep(shown) {
        last = shown;
      },
    };
  });
  return <HistoryShownContext.Provider value={keeper}>{children}</HistoryShownContext.Provider>;
}

/** The app's kept History lists, or `null` outside the provider. */
export function useHistoryShown(): HistoryKeeper | null {
  return useContext(HistoryShownContext);
}
