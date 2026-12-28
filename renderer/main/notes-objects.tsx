// The two editable objects: a free-text note and a checklist.
//
// Their content is NOT in the layout. A layout is a design that many screens can
// share; the text an operator types is theirs, changes weekly, and belongs in a
// store of its own — keyed by object id, so it survives the view being renamed
// or rearranged, and a duplicated view starts empty rather than silently sharing
// text with the original.
//
// `editable` is a capability, so these are read-only on a wall display exactly
// as controls are inert there. A note still SHOWS on a wall — that is the point
// of a note — it just cannot be typed into by a passer-by.

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { invoke } from "../lib/api";
import { errorMessage } from "@main/services/errors";
import { usePlanChecklist } from "./use-plan-checklist";
import { reportFailure } from "../lib/report-failure";
import { useTrailingCommit } from "../lib/use-trailing-commit";
import { readNotes, type NotesContent } from "@main/types/notes";

/** Debounce so a save is a sentence, not a keystroke. What is still waiting when
 *  the object goes away (a view switch, leaving the page in the app) is sent then,
 *  by useTrailingCommit, rather than dropped with the timer. */
const SAVE_DEBOUNCE_MS = 600;

function useSavedContent(objectId: string, all: Record<string, NotesContent> | undefined) {
  const server = all?.[objectId];
  const [local, setLocal] = useState<NotesContent | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** Every keystroke's number, and the newest one a settled save carried. Equal
   *  when nothing typed is still waiting or in flight: a save that settles while
   *  later typing waits behind it does not count that typing as saved. */
  const typed = useRef(0);
  const settled = useRef(0);

  // Follow the server unless this operator is mid-edit, or a save FAILED —
  // otherwise a broadcast triggered by their own save would yank the cursor
  // back, and a failed save would silently replace what they wrote with the
  // older server copy.
  useEffect(() => {
    if (settled.current === typed.current && !saveError) setLocal(null);
  }, [server, saveError]);

  // The object id travels with the content: the commit runs after the render that
  // scheduled it, and must write to the object the text was typed into.
  const commit = useTrailingCommit<{ objectId: string; content: NotesContent; keystroke: number }>(({ keystroke, ...next }) => {
    // The catch REPORTS rather than swallowing. api.ts throws and does not
    // toast, so an empty catch here would lose the operator's typing in
    // silence — "it looked saved until the next restart" is precisely the
    // failure this repository has a rule against.
    //
    // setSaveError also stops the local copy being dropped on the next server
    // broadcast, so what they typed stays on screen instead of reverting
    // under them while an error toast explains why. After an unmount there is
    // no screen; the toast still says the note was not saved.
    void invoke("notes:set", next)
      .then(() => { setSaveError(null); })
      .catch((e: unknown) => {
        setSaveError(errorMessage(e));
        reportFailure("notes", "save that note", e);
      })
      .finally(() => { settled.current = Math.max(settled.current, keystroke); });
  }, SAVE_DEBOUNCE_MS);

  function save(next: NotesContent) {
    setLocal(next);
    commit({ objectId, content: next, keystroke: ++typed.current });
  }

  // Read through readNotes: content stored before the server checked it (text
  // that is not text) would otherwise throw while drawing and blank the screen.
  return [local ?? readNotes(server).content, save] as const;
}

export function NotesObject({
  objectId,
  config,
  editable,
  all,
  ts,
}: {
  objectId: string;
  config: { placeholder?: string };
  editable: boolean;
  all: Record<string, NotesContent> | undefined;
  ts: CSSProperties;
}) {
  const [content, save] = useSavedContent(objectId, all);

  if (!editable) {
    return (
      <div style={{ ...ts, width: "100%", height: "100%", overflow: "hidden", whiteSpace: "pre-wrap" }}>
        {content.text || ""}
      </div>
    );
  }
  return (
    <textarea
      value={content.text ?? ""}
      onChange={(e) => save({ ...content, text: e.target.value })}
      placeholder={config.placeholder ?? "Notes"}
      aria-label={config.placeholder ?? "Notes"}
      style={{
        ...ts,
        width: "100%",
        height: "100%",
        resize: "none",
        border: "none",
        outline: "none",
        background: "transparent",
        color: "inherit",
        fontFamily: "inherit",
        padding: 0,
      }}
    />
  );
}

/** One row as the checklist draws it, whichever source it came from. */
export interface ChecklistRow {
  id: string;
  text: string;
  done: boolean;
}

/**
 * Which list the object shows.
 *
 * The plan's notes, unless this object has items of its own — a path nothing in
 * the app can create, kept because the store is config-classified and this app
 * does not delete an operator's data to tidy something up.
 *
 * Pulled out of the component so the CHOICE can be tested without a DOM. The
 * component was shipped once with no source at all and rendered "No items yet"
 * for its whole life; that is a decision, and a decision is worth a test.
 */
export function checklistRows(
  own: readonly ChecklistRow[],
  planRows: readonly { key: string; text: string; done: boolean }[],
): { rows: ChecklistRow[]; fromPlan: boolean } {
  // Returns WHICH LIST as well as the rows, because the caller needs the same
  // answer to route a tick and was re-deriving it: `own.length === 0`, computed
  // a second time two lines below. One of them changing without the other means
  // the rows come from the plan while the tick writes to the object's own store,
  // which is a checkbox that moves and then moves back — and this function was
  // extracted precisely so the choice could be tested in one place.
  if (own.length > 0) return { rows: [...own], fromPlan: false };
  return { rows: planRows.map((r) => ({ id: r.key, text: r.text, done: r.done })), fromPlan: true };
}

/**
 * A checklist on a custom layout.
 *
 * Its rows come from the PLAN's notes in Planning Center — the same source, and
 * the same hook, as the readiness card on Home. Ticking here shows there and the
 * other way round, because there is one list and one store behind both.
 *
 * Before this, the object had no source at all: it rendered `content.items` and
 * NOTHING in the app ever created one, so it read "No items yet" forever. The
 * only write was the toggle below. Rather than build a second place to author a
 * checklist, it now draws the one an operator already keeps in PCO.
 *
 * An object that somehow HAS its own items still renders them. That path is
 * unreachable through the UI, but the store is config-classified and this app
 * does not delete an operator's data to tidy something up — if bytes exist, they
 * are shown.
 */
export function ChecklistObject({
  objectId,
  config,
  editable,
  all,
  ts,
}: {
  objectId: string;
  config: { title?: string };
  editable: boolean;
  all: Record<string, NotesContent> | undefined;
  ts: CSSProperties;
}) {
  const [content, save] = useSavedContent(objectId, all);
  const own = content.items ?? [];
  const plan = usePlanChecklist();

  const { rows, fromPlan } = checklistRows(own, plan.rows);

  function toggle(id: string) {
    if (!editable) return;
    if (fromPlan) { void plan.toggle(id, !rows.find((r) => r.id === id)?.done); return; }
    save({ ...content, items: own.map((i) => (i.id === id ? { ...i, done: !i.done } : i)) });
  }

  return (
    <div style={{ ...ts, width: "100%", height: "100%", overflow: "auto" }}>
      {config.title && <div style={{ fontWeight: 600, marginBottom: "0.35em" }}>{config.title}</div>}
      {rows.length === 0 && (
        <div style={{ opacity: 0.5 }}>
          {/* Says which thing is missing. "Empty" for a wall display, because a
              passer-by cannot act on it and a settings instruction on a screen
              in the auditorium is noise.

              A FAILED READ outranks both, and only because the hook now says so:
              it used to answer a failure with an empty DTO, so the operator was
              sent to a Plan setting that was already correct while Planning
              Center being unreachable went unmentioned anywhere. */}
          {plan.error
            ? editable
              ? `Could not read the plan's notes: ${plan.error}`
              : "Plan notes unavailable"
            : editable
              ? "No plan notes chosen — pick them on the Plan page, under Pre-service checklist"
              : "Empty"}
        </div>
      )}
      {rows.map((i) => (
        <label
          key={i.id}
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: "0.5em",
            marginBottom: "0.2em",
            cursor: editable ? "pointer" : "default",
            opacity: i.done ? 0.55 : 1,
          }}
        >
          <input
            type="checkbox"
            checked={i.done}
            disabled={!editable}
            onChange={() => toggle(i.id)}
            style={{ marginTop: "0.25em" }}
          />
          <span style={{ textDecoration: i.done ? "line-through" : "none" }}>{i.text}</span>
        </label>
      ))}
    </div>
  );
}
