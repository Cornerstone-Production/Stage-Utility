// The Baptisms tab's Timer card: the readout and controls an operator touches
// during a live service. The old Totals grid is superseded by the header's stat strip.

import { useState } from "react";
import { DropletIcon, RotateCcwIcon, Undo2Icon, FlagIcon, PauseIcon, PlayIcon, WrenchIcon } from "lucide-react";

import { segmentElapsedMs } from "@main/services/baptism-elapsed";
import { sessionIdStartedAt, type BaptismSaveError } from "@main/types/stage";
import { invoke, type IpcChannel } from "../../../lib/api";
import { Button, confirm, toast } from "../../../components/ui";
import { cn } from "../../../lib/cn";
import { summarizeBaptism, fmtClock, fmtDate } from "../../../main/use-baptism-state";
import { useServerNow } from "../../../lib/server-clock";
import { BaptismTriggersPanel } from "../../../main/baptism-triggers-panel";
import { useServiceLive } from "./use-service-live";
import { baptismRebuildDisabledReason, rebuildTargetLabel, runBaptismRebuild } from "./rebuild";
import { errorMessage } from "@main/services/errors";
import { logFailure } from "../../../lib/report-failure";

/**
 * Invoke a channel with a busy flag, toasting a failure. Keep this a top-level
 * `function` declaration: api-channels.test.ts's source scan attributes an
 * `invoke` nested inside TimerCard to the wrong declaration.
 */
async function act(
  setBusy: (busy: boolean) => void,
  channel: IpcChannel,
  after?: () => void,
  payload?: Record<string, unknown>,
): Promise<void> {
  setBusy(true);
  try {
    await invoke(channel, payload);
  } catch (err) {
    toast.error(`Action failed: ${errorMessage(err)}`);
    logFailure("baptism", `run ${channel}`, err);
    return;
  } finally {
    setBusy(false);
  }
  // The server accepted the action: a failing reload is logged, never toasted.
  try {
    after?.();
  } catch (err) {
    logFailure("baptism", `reload after ${channel}`, err);
  }
}

/**
 * One save-failure entry's "Rebuild from raw". It targets THIS entry's serviceKey,
 * not `state.serviceKey` (the next session's once one starts). A separate component
 * because each entry needs its own useServiceLive() and a Hook cannot run inside the
 * `.map()` callback. It reuses the header's live check, disabled reasons and
 * confirm/POST/report flow. A successful rebuild clears
 * the entry on the server; the next `baptism:state` push removes it here.
 */
function SaveErrorRebuild({ entry, onRebuilt }: { entry: BaptismSaveError; onRebuilt: () => void }) {
  const liveCheck = useServiceLive(entry.serviceKey ?? null);
  const disabledReason = entry.serviceKey == null
    ? "This session ran with no service open — there are no raw rows to rebuild it from"
    : baptismRebuildDisabledReason({
      targetServiceKey: entry.serviceKey,
      liveStatus: liveCheck.status,
      sessionsLoadFailed: false,
      mostRecentSession: null,
    });

  async function onClick() {
    if (!entry.serviceKey || disabledReason) return;
    await runBaptismRebuild({
      serviceKey: entry.serviceKey,
      targetLabel: rebuildTargetLabel(null, sessionIdStartedAt(entry.sessionId)),
      liveCheck,
      onRebuilt,
      sessionId: entry.sessionId,
    });
  }

  return (
    <Button
      size="small"
      disabled={disabledReason != null}
      onClick={() => void onClick()}
      className="shrink-0"
      tooltip={disabledReason ?? "Recompute this session from the raw rows in the data archive"}
    >
      <WrenchIcon className="size-3.5" /> Rebuild from raw
    </Button>
  );
}

export interface TimerCardProps {
  state: BaptismState;
  /** Called after a Finish succeeds, so Past sessions and Trends pick up the session. */
  onFinished: () => void;
  /** Called after a save-failure entry's Rebuild reaches the server, so Past sessions and Trends re-read the store. */
  onRebuilt: () => void;
}

export function TimerCard({ state, onFinished, onRebuilt }: TimerCardProps) {
  const [busy, setBusy] = useState(false);

  // The SERVER's clock: segmentStartedAt is server-stamped, so a drifted console clock would read as elapsed time.
  const segStart = state.segmentStartedAt ?? null;
  const now = useServerNow(250, !!segStart);

  async function resetAll() {
    if (!(await confirm({ title: "Reset baptism timer?", message: "Clear the current session and all splits. This can't be undone.", confirmLabel: "Reset", destructive: true }))) return;
    void act(setBusy, "baptism:reset");
  }

  const phase = state.phase;
  // Armed (grouped, before the first press) has no clock either but is NOT paused:
  // nothing is banked to resume, so it must not offer "Resume". The readout keeps
  // showing what was banked, so a paused timer looks stopped, not broken.
  const paused = phase !== "idle" && !state.armed && !state.segmentStartedAt;
  // Includes time banked before a pause, or a paused clock reads 0:00.
  const liveMs = segmentElapsedMs(state, now);
  const sum = summarizeBaptism(state);
  const justFinished = phase === "idle" && state.finishedAt != null && state.people.length > 0;

  const grouped = state.mode === "grouped";
  const lastBaptism = grouped && phase === "baptism" && state.baptismIndex >= state.people.length - 1;
  // Armed is muted: not the active colour (nothing is running yet) and not a paused
  // clock's either (nothing is banked, so it must not read as "stopped mid-segment").
  const phaseColor = state.armed ? "text-fg-subtle" : phase === "testimony" ? "text-accent" : phase === "baptism" ? "text-live-11" : "text-fg-muted";
  // The big clock: dimmed while armed (the mockup's rule: the number is not real yet),
  // amber when paused. Independent of phaseColor, which is the label above it.
  const clockColor = state.armed ? "text-fg-subtle" : paused ? "text-warn-11" : "text-fg";

  // Phase-aware primary action (label + channel), per workflow.
  let primaryLabel: string;
  // Typed as IpcChannel so a misspelled channel fails `tsc`; api-channels.test.ts reads each assignment.
  let primaryChannel: IpcChannel;
  if (state.armed) {
    // Grouped only: advance() starts person 1 without banking the intro (BaptismState.armed).
    primaryLabel = "First person in";
    primaryChannel = "baptism:advance";
  } else if (phase === "idle") {
    primaryLabel = grouped ? "Start testimonies" : "Start";
    primaryChannel = "baptism:start";
  } else if (phase === "testimony") {
    primaryLabel = grouped ? "Next testimony" : "Mark baptized";
    primaryChannel = grouped ? "baptism:next" : "baptism:baptized";
  } else {
    // baptism
    if (grouped) {
      // Each press marks a boundary; "Last person out" also finishes the session.
      primaryLabel = lastBaptism ? "Last person out" : "Next person in";
      primaryChannel = lastBaptism ? "baptism:finish" : "baptism:next";
    } else {
      primaryLabel = "Next person";
      primaryChannel = "baptism:next";
    }
  }

  // Armed overrides every other label, so it is not mistaken for a baptism under way.
  let readoutLabel: string;
  if (state.armed) readoutLabel = "Baptisms · armed";
  else if (phase === "idle") readoutLabel = justFinished ? "Finished" : "Ready";
  else if (grouped && phase === "testimony") readoutLabel = `Testimony · Person ${state.personNumber}`;
  else if (grouped && phase === "baptism") readoutLabel = `Baptism · Person ${state.baptismIndex + 1} of ${state.people.length}`;
  else readoutLabel = `Person ${state.personNumber} · ${phase === "testimony" ? "Testimony" : "Baptism"}`;

  return (
    <div id="s-timer" className="su-card flex flex-col">
      <div className="flex items-center gap-2 border-b border-line px-4 py-3">
        <h2 className="text-body font-semibold text-fg">Timer</h2>
        <span className="flex-1" />
        <span className="text-caption1 text-fg-subtle">Workflow</span>
        <div className="inline-flex rounded-md border border-line overflow-hidden">
          {([["per-person", "Per person"], ["grouped", "Grouped"]] as const).map(([m, label]) => (
            <button
              key={m}
              disabled={busy || phase !== "idle"}
              onClick={() => void act(setBusy, "baptism:setMode", undefined, { mode: m })}
              className={cn("px-2.5 py-1 text-caption1 transition-colors", state.mode === m ? "bg-accent text-on-accent" : "text-fg-muted enabled:hover:bg-fill", "disabled:opacity-50")}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 p-4 lg:grid-cols-[minmax(300px,380px)_minmax(0,1fr)]">
        <div className="flex flex-col gap-3">
          <div className="flex flex-col items-center gap-1 rounded-xl border border-line bg-surface-raised py-6">
            <span className={`text-caption1 font-medium uppercase tracking-wide ${phaseColor}`}>
              {readoutLabel}
            </span>
            <span className={`text-[3.5rem] leading-none font-bold tabular-nums ${clockColor}`}>
              {phase === "idle" ? (justFinished ? fmtClock(sum.totalMs) : "0:00") : fmtClock(liveMs)}
            </span>
            <span className="text-caption2 text-fg-subtle">
              {state.armed
                ? "waiting for the first person to step in"
                : phase === "baptism" && state.pendingTestimonyMs != null
                  ? `testimony ${fmtClock(state.pendingTestimonyMs)}`
                  : justFinished
                    ? `${sum.count} baptized · total time`
                    : " "}
            </span>
          </div>

          {/* Directly under the readout, which says "Finished" either way. Not gated on
              the finished readout: Start and the workflow toggle carry every entry
              (BaptismState.saveErrors) until THAT session saves, Reset clears the list or
              Dismiss does; another session saving cleanly clears only its own entry.
              A LIST, not the latest failure: A failing, then B failing, then B saving
              must not read as A resolved. One Dismiss clears all, because after the
              workflow toggle the state can hold nobody, where neither Reset nor Undo
              renders. Each entry's Rebuild is SaveErrorRebuild above. */}
          {!!state.saveErrors?.length && (
            <div role="alert" className="flex items-start gap-2 rounded-lg border border-danger-9/40 bg-danger-9/10 px-3 py-2 text-footnote text-danger-11">
              <div className="flex-1">
                <p className="font-semibold">
                  {state.saveErrors.length === 1 ? "A session did not save." : `${state.saveErrors.length} sessions did not save.`}
                </p>
                <ul className="mt-1 flex flex-col gap-1">
                  {state.saveErrors.map((e) => {
                    const startedAt = sessionIdStartedAt(e.sessionId);
                    return (
                      <li key={e.sessionId} className="flex flex-wrap items-center gap-2">
                        <span>
                          {startedAt ? `${fmtDate(startedAt)}: ` : ""}
                          Finish could not write it to Past sessions ({e.reason}).
                        </span>
                        <SaveErrorRebuild entry={e} onRebuilt={onRebuilt} />
                      </li>
                    );
                  })}
                </ul>
                <p className="mt-1">
                  Its presses are usually still in the service&rsquo;s raw archive, baptism.csv, if a service was
                  open while it ran — Rebuild from raw says so if the row that would close the session is
                  missing too.
                </p>
              </div>
              <Button
                size="small"
                disabled={busy}
                onClick={() => void act(setBusy, "baptism:dismissSaveError")}
                className="shrink-0 text-danger-11 hover:bg-danger-9/15"
              >
                Dismiss
              </Button>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="accent" disabled={busy} onClick={() => void act(setBusy, primaryChannel, primaryChannel === "baptism:finish" ? onFinished : undefined)} className="px-6 py-2 text-body">
              {primaryLabel}
            </Button>
            {phase !== "idle" && !state.armed && (
              <Button
                variant="filled"
                disabled={busy}
                onClick={() => void act(setBusy, paused ? "baptism:resume" : "baptism:pause")}
                tooltip={
                  paused
                    ? "Start the clock again from where it stopped"
                    : "Stop the clock — vows, prayer and talking between people should not land on someone's time"
                }
              >
                {paused ? <PlayIcon className="size-4 text-fg-muted" /> : <PauseIcon className="size-4 text-fg-muted" />}
                {paused ? "Resume" : "Pause"}
              </Button>
            )}
            {grouped && phase === "testimony" && (
              <Button variant="filled" disabled={busy} onClick={() => void act(setBusy, "baptism:startBaptisms")} tooltip="Done with testimonies — start timing baptisms">
                Start baptisms →
              </Button>
            )}
            {phase !== "idle" && primaryChannel !== "baptism:finish" && (
              <Button variant="filled" disabled={busy} onClick={() => void act(setBusy, "baptism:finish", onFinished)} tooltip="End the session and log it">
                <FlagIcon className="size-4 text-fg-muted" /> Finish
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {(phase !== "idle" || justFinished) && (
              <Button variant="transparent" disabled={busy} onClick={() => void act(setBusy, "baptism:undo")} tooltip="Undo the last step">
                <Undo2Icon className="size-4 text-fg-muted" /> Undo
              </Button>
            )}
            {(state.people.length > 0 || phase !== "idle") && (
              <Button variant="transparent" disabled={busy} onClick={resetAll} tooltip="Clear the session">
                <RotateCcwIcon className="size-4 text-fg-muted" /> Reset
              </Button>
            )}
          </div>

          {state.autoStartedFrom && phase !== "idle" && (
            <div className="rounded-lg border border-line bg-fill px-3.5 py-2.5 text-caption2 text-fg-muted">
              Started automatically from &ldquo;{state.autoStartedFrom}&rdquo; — reset if that was wrong.
            </div>
          )}

          <span className="inline-flex items-center gap-1.5 text-caption2 text-fg-subtle">
            <DropletIcon className="size-3.5" /> Tip: leave this open during baptisms; the timer keeps running even if you navigate away.
          </span>
        </div>

        {/* Renders nothing on a plan nobody has bound (most weekends), leaving this column empty. */}
        <BaptismTriggersPanel />
      </div>
    </div>
  );
}
