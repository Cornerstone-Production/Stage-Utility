import { useState, useEffect, useCallback } from "react";
import { applyReplyUnlessPushed, invoke, onNotification } from "../lib/api";
import { useStageState } from "./use-stage-state";
import { useStatusChannel, type StatusChannelResult } from "./use-status-channel";

interface UseDashboardStateResult {
  state: StageState | null;
  isLoading: boolean;
  error: string | null;
  pcoLive: PcoLiveDTO | null;
  /**
   * Has the pco:live channel answered yet?
   *
   * `pcoLive === null` cannot carry this. Null is also the settled answer when
   * Planning Center is not configured, and it is literally what the server
   * hydrates with, so by value alone "no service" and "no answer yet" are the
   * same thing. A consumer that has to act on the difference — Home, which
   * hides cards by mood — needs to be told.
   */
  pcoLiveKnown: boolean;
}

/**
 * The base StageState (branding/displays) plus the PCO Services Live countdown
 * ("pco:live") — what every surface built on the stage state needs.
 *
 * ProPresenter's status is NOT here, although it used to be: most of the
 * surfaces that call this never draw it, and every one of them still read it
 * and held its channel. That channel is the one whose subscribers keep the
 * server's ProPresenter fallback poll at full rate. The surfaces that draw it
 * call useProPresenterStatus themselves.
 */
export function useDashboardState(): UseDashboardStateResult {
  const { state, isLoading, error } = useStageState();
  const [pcoLive, setPcoLive] = useState<PcoLiveDTO | null>(null);
  const [pcoLiveKnown, setPcoLiveKnown] = useState(false);

  // pco:live comes from the live controller, not an integration, and carries no
  // rev, so it keeps the plain hydrate-then-subscribe shape rather than
  // useStatusChannel's.
  //
  // Either half answers the "is it known yet?" question, and so does the read
  // FAILING: an unreachable server is the answer "we are not going to know",
  // and a consumer waiting for a certainty that cannot arrive is a page that
  // never finishes loading. apiFetch caps the read at 15s, so this settles one
  // way or the other whatever the server does. (The failure itself is still not
  // reported here — it never was; a PCO that is down is surfaced on the
  // Integrations page, which is where an operator can act on it.)
  //
  // With no rev, the read is ordered against the pushes by when it went out: a
  // live push that lands while it is out is as new as its answer or newer, so
  // the answer is then dropped (a replay, an older cached frame, does not count).
  useEffect(() => {
    let cancelled = false;
    // Known is set here or by the push that kept this answer out.
    applyReplyUnlessPushed("pco:live", () => invoke<PcoLiveDTO | null>("pco:getLive"), (l) => {
      if (cancelled) return;
      if (l) setPcoLive(l);
      setPcoLiveKnown(true);
    })
      .catch(() => { if (!cancelled) setPcoLiveKnown(true); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => onNotification("pco:live", (p) => {
    setPcoLive(p as PcoLiveDTO);
    setPcoLiveKnown(true);
  }), []);

  return { state, isLoading, error, pcoLive, pcoLiveKnown };
}

/**
 * ProPresenter's live status for the default instance ("propresenter:status").
 *
 * ProPresenter is a StatusIntegration, so its hydrate and its pushes are
 * version-stamped and ordered by useStatusChannel — see the note there.
 *
 * @param enabled false where nothing on screen draws it. Off, it neither reads
 *   nor subscribes, which is what lets the server's fallback poll drop to its
 *   idle cadence (propresenter-service.ts, IDLE_INTERVAL_MS).
 */
export function useProPresenterStatus(enabled = true): StatusChannelResult<ProPresenterStatusDTO> {
  const read = useCallback(() => invoke<ProPresenterStatusDTO>("propresenter:getStatus"), []);
  return useStatusChannel<ProPresenterStatusDTO>(read, "propresenter:status", enabled);
}

/**
 * All configured ProPresenter instances + their live status (for custom layouts
 * that pick which auditorium an object reads from). Hydrates once, then stays
 * live on the "propresenter:instances" channel. Always includes id "default".
 *
 * @param enabled false where nothing on screen draws it. Off, it neither reads
 *   nor subscribes; the last list it had is kept, so a widget added back paints
 *   at once and the read that re-runs corrects it.
 */
export function usePropInstances(enabled = true): PropInstancesDTO | null {
  const [instances, setInstances] = useState<PropInstancesDTO | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    // Ordered against the pushes as pco:live is, above: no rev on either.
    applyReplyUnlessPushed("propresenter:instances", () => invoke<PropInstancesDTO>("propresenter:getInstances"), (d) => {
      if (!cancelled && d) setInstances(d);
    })
      .catch(() => { /* not configured yet — ignore */ });
    return () => { cancelled = true; };
  }, [enabled]);
  useEffect(() => {
    if (!enabled) return;
    return onNotification("propresenter:instances", (p) => setInstances(p as PropInstancesDTO));
  }, [enabled]);
  return instances;
}
