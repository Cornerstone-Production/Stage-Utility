import { useCallback, useEffect, useRef, useState } from "react";

import { PVP_TIME_CHANNEL, type PvpStatusDTO, type PvpTimeDTO } from "@main/types/pvp";
import { onNotification, pushDelayMs } from "../lib/api";
import { logToServer } from "../lib/client-log";
import { monotonicNow } from "../lib/server-clock";
import { useResyncOn } from "../lib/use-resync-on";
import { PvpClipClock, type PvpView } from "./pvp-clip-clock";
import { usePvpState } from "./use-pvp-state";

/** Past the instant a digit changes, so the redraw reads the new one. */
const REDRAW_MARGIN_MS = 5;

/** When the last time arrived before this page's countdowns were held, or null. The
 *  page's, not a widget's: they share one stream, so a silence is said once. */
let silentSince: number | null = null;

function noteSilence(view: PvpView | null, atMs: number, staleMs: number): void {
  const silent = view !== null && [...view.clips.values()].some((c) => c.stale === "server");
  if (silent && silentSince === null) {
    silentSince = atMs - staleMs;
    logToServer("pvp", `no clip time has reached this page for ${staleMs / 1000} s: its countdown is held and marked stale`);
  } else if (!silent && silentSince !== null && view?.status.connected) {
    logToServer("pvp", `clip times are reaching this page again after ${Math.round((atMs - silentSince) / 1000)} s without`);
    silentSince = null;
  }
}

/**
 * ProVideoPlayer's layers with each clip's time left, for a widget that counts one.
 *
 * Opening this asks the server for `pvp:time`, which it sends once a second while
 * a clip plays. A page that only reads layer names and states wants `usePvpState`.
 */
export function usePvpView(enabled = true): PvpView | null {
  const [clock] = useState(() => new PvpClipClock(pushDelayMs()));
  const [view, setView] = useState<PvpView | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // Redraws as a reading lands, and then only when the view is due to change.
  const redraw = useCallback(() => {
    const at = monotonicNow();
    const next = clock.view(at);
    setView(next);
    noteSilence(next, at, clock.staleMs);

    clearTimeout(timer.current);
    const due = clock.nextChangeAt(at);
    if (due !== null) timer.current = setTimeout(() => redrawRef.current(), due - at + REDRAW_MARGIN_MS);
  }, [clock]);
  const redrawRef = useRef(redraw);

  const onValue = useCallback(
    (status: PvpStatusDTO) => {
      clock.noteStatus(status, monotonicNow());
      redraw();
    },
    [clock, redraw],
  );
  usePvpState(enabled, { skipReplay: true, onValue });

  useResyncOn([enabled], () => setView(null));
  useEffect(() => {
    if (!enabled) return;
    const off = onNotification(PVP_TIME_CHANNEL, (time) => {
      clock.noteTime(time as PvpTimeDTO, monotonicNow());
      redraw();
    });
    return () => {
      off();
      clearTimeout(timer.current);
      clock.reset();
    };
  }, [enabled, clock, redraw]);

  return view;
}
