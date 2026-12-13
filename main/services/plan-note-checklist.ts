// A PCO plan note as checklist rows, so the list is the note. Pure.
// Ticks never go back to PCO, so the UI must not imply the team sees them.

/** One note on a plan, flattened from PCO's JSON:API. */
export interface PlanNoteDTO {
  id: string;
  /** PCO puts this on the note's own attributes — no second request. */
  categoryName: string;
  content: string;
  /** Teams the note is assigned to. Empty = assigned to nobody in particular. */
  teamNames: string[];
}

export interface PlanChecklistItem {
  /** Identity, and what a tick is stored against: from the folded wording, not position,
   *  so inserting a line keeps ticks and rewording a row clears its tick. */
  key: string;
  text: string;
  categoryName: string;
  teamNames: readonly string[];
}

/** Bracket forms too, because people type checkboxes. */
const BULLET = /^\s*(?:[-*•·]|\[\s*[xX]?\s*\])\s+/;

/** Whitespace-only, or a horizontal rule somebody used as a separator. */
const SKIP = /^\s*(?:[-*_=]{3,})?\s*$/;

/** If any line is bulleted, only bulleted lines are rows; else every non-blank line. */
export function noteLines(content: string): string[] {
  const lines = content.split(/\r?\n/).filter((l) => !SKIP.test(l));
  const bulleted = lines.filter((l) => BULLET.test(l));
  const chosen = bulleted.length > 0 ? bulleted : lines;
  return chosen.map((l) => l.replace(BULLET, "").trim()).filter(Boolean);
}

/** Case and spacing changes do not untick a row. */
function fold(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Rows across `notes` (already selected by selectNotes), in note then line order. */
export function planChecklistItems(notes: readonly PlanNoteDTO[]): PlanChecklistItem[] {
  const out: PlanChecklistItem[] = [];
  // The same wording twice in a category gets an occurrence suffix.
  const seen = new Map<string, number>();

  for (const note of notes) {
    for (const text of noteLines(note.content)) {
      const base = `${note.categoryName} ${fold(text)}`;
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      out.push({
        key: n === 1 ? base : `${base} ${n}`,
        text,
        categoryName: note.categoryName,
        teamNames: note.teamNames,
      });
    }
  }
  return out;
}

/** One row as the UI receives it: the note's wording plus this plan's tick. */
export interface PlanChecklistRow extends PlanChecklistItem {
  done: boolean;
}

export interface PlanChecklistDTO {
  /** The plan these ticks belong to. Null when no plan is selected. */
  planId: string | null;
  rows: PlanChecklistRow[];
  /** Nothing chosen to read from, distinct from chosen-but-empty: they need opposite copy. */
  unconfigured: boolean;
}

/** The notes chosen by category and/or team name. Nothing chosen means no notes, never all of them. */
export function selectNotes(
  notes: readonly PlanNoteDTO[],
  categories: readonly string[],
  teams: readonly string[],
): PlanNoteDTO[] {
  const cats = new Set(categories.map((c) => c.toLowerCase()));
  const tms = new Set(teams.map((t) => t.toLowerCase()));
  return notes.filter((n) => cats.has(n.categoryName.toLowerCase()) || n.teamNames.some((t) => tms.has(t.toLowerCase())));
}
