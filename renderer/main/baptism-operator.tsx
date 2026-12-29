import { useCallback, useEffect, useRef, useState } from "react";

import { errorMessage } from "@main/services/errors";
import { invoke } from "../lib/api";
import { logToServer } from "../lib/client-log";
import { listLoadState } from "../components/integration-row-list";
import { toast } from "../components/ui";
import { useBaptismStatus } from "./use-baptism-state";
import { BaptismHeader } from "../settings/sections/baptisms/header";
import { SessionChart } from "../settings/sections/baptisms/session-chart";
import { TimerCard } from "../settings/sections/baptisms/timer-card";
import { PeopleCard } from "../settings/sections/baptisms/people-table";
import { PastSessionsCard } from "../settings/sections/baptisms/past-sessions";
import { TrendsCard } from "../settings/sections/baptisms/trends-card";
import { reloadOnBaptismChange } from "../settings/sections/baptisms/reload-on-baptism-change";
import type { StatFigure } from "../settings/sections/history-chart";

/**
 * Baptisms — an operator stopwatch for baptism services. Each person has a
 * testimony then a baptism; the panel times the current segment, logs each
 * person's splits, and shows running totals + averages. Drives the shared
 * baptism-timer service, so every surface that renders this controls the SAME
 * live session — they stay in sync via the "baptism:state" SSE channel. Also
 * surfaced read-only on a display via the "Baptism timer" layout object.
 *
 * The page shell (BaptismHeader: title, recording pill, service sub-line,
 * actions, stat strip, section nav), the Timer card and the Session chart live
 * in ../settings/sections/baptisms/ — reusing the History module's StatStrip,
 * RecordingPill, lane geometry and section-nav pattern rather than bespoke ones
 * for one more page. This component composes them, and lifts the Session
 * chart's hover up into the header's own strip: the two are siblings here, not
 * parent and child, so hovering a segment has to travel back up through this
 * component to reach the strip it replaces.
 *
 * The People, Past sessions and Trends cards live beside the Timer and
 * Session cards in the same module, and replace the inline per-person log
 * and expandable past-sessions list this component used to carry directly —
 * see git history for the shape they superseded. `sessions` and its load
 * failure are still owned here rather than in either card, because BOTH Past
 * sessions and Trends read the identical fetch and must agree about whether it
 * failed.
 */
export function BaptismOperator() {
  const { value: state, failed, error, retry } = useBaptismStatus();
  const [sessions, setSessions] = useState<BaptismSession[]>([]);
  const [sessionsError, setSessionsError] = useState(false);
  const [hoverFigures, setHoverFigures] = useState<StatFigure[] | null>(null);

  // Reloads overlap (the mount read, a push, a Finish), so only the reply to the
  // LAST one asked for is applied: an older reply landing after it is stale.
  const reloadSeq = useRef(0);
  const reloadSessions = useCallback(() => {
    const seq = ++reloadSeq.current;
    invoke<BaptismSession[]>("baptism:sessions")
      .then((list) => {
        if (seq !== reloadSeq.current) return;
        setSessions(list);
        setSessionsError(false);
      })
      .catch((err: unknown) => {
        if (seq !== reloadSeq.current) return;
        // Distinct from "sessions: []", which is what zero recorded sessions
        // actually looks like — a network blip must not read as an empty
        // list to either the Past sessions or the Trends card.
        setSessionsError(true);
        logToServer("baptism", `could not load past sessions: ${errorMessage(err)}`);
      });
  }, []);

  useEffect(() => {
    reloadSessions();
    // The header's and the Timer card's own onRebuilt cover a rebuild (or a
    // Finish) done FROM this page; this page can just as easily be open while
    // a session finishes or a Rebuild runs somewhere ELSE — a second tab, the
    // display's operator panel, or Companion's baptism.advance/baptism.finish
    // actions, whose own help text says "one button runs the whole service".
    // Only the server-side push reaches this tab in that case, so it is
    // subscribed unconditionally, not only via those props. Shared with
    // service-history-section.tsx's identical need — see
    // reload-on-baptism-change.ts.
    return reloadOnBaptismChange(reloadSessions);
  }, [reloadSessions]);

  async function deleteSession(id: string) {
    setSessions((cur) => cur.filter((s) => s.id !== id));
    try {
      await invoke("baptism:deleteSession", { id });
    } catch (err) {
      // Put the row back by asking the server, not by restoring a snapshot taken
      // at the click, which would wipe whatever a reload added since.
      reloadSessions();
      toast.error(`Couldn't delete that session: ${errorMessage(err)}`);
      logToServer("baptism", `delete session ${id} failed: ${errorMessage(err)}`);
    }
  }

  if (!state) {
    if (failed) return listLoadState({ loading: false, error, hasRows: false, onRetry: retry, noun: "the baptism timer" });
    return <p className="text-caption1 text-fg-muted py-6">Loading…</p>;
  }

  return (
    <div className="flex flex-col gap-4">
      <BaptismHeader
        state={state}
        hoverFigures={hoverFigures}
        sessions={sessions}
        sessionsLoadFailed={sessionsError}
        onRebuilt={reloadSessions}
      />
      <TimerCard state={state} onFinished={reloadSessions} onRebuilt={reloadSessions} />
      <SessionChart state={state} onHover={setHoverFigures} />
      <PeopleCard state={state} />
      <PastSessionsCard sessions={sessions} loadError={sessionsError} onDelete={(id) => void deleteSession(id)} />
      <TrendsCard sessions={sessions} loadError={sessionsError} />
    </div>
  );
}
