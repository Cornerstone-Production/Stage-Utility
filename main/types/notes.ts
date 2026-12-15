// notes.ts — what an operator typed into a notes or checklist object, and the
// one test of its shape: the route that saves it, a restore and an import that
// carry it, and the page that draws it all ask readNotes, so none of them can
// take a shape the others would choke on. Text that is not text once made a
// notes object throw while drawing, and blanked the screen it was on.
//
// Lives in main/types: the renderer reads it too.

import { isRecord } from "./is-record.js";

/** One checklist row. `done` is the operator's tick; text is theirs to edit. */
export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

export interface NotesContent {
  /** Free text for a `notes` object. */
  text?: string;
  /** Rows for a `checklist` object. */
  items?: ChecklistItem[];
}

function isChecklistItem(v: unknown): v is ChecklistItem {
  return isRecord(v) && typeof v.id === "string" && typeof v.text === "string" && typeof v.done === "boolean";
}

/**
 * `v` as notes content a reader can draw, and the fields left out of it: `text`
 * when it is not text, `items` when it is not a list of `{ id, text, done }`
 * rows. A value that is not an object reads as empty content, with `content`
 * named. No length bound beyond the request's: a note is free text, and one
 * longer than a keepalive request is expected (renderer/lib/api.ts).
 */
export function readNotes(v: unknown): { content: NotesContent; dropped: string[] } {
  if (!isRecord(v)) return { content: {}, dropped: ["content"] };
  const content: NotesContent = {};
  const dropped: string[] = [];
  if (typeof v.text === "string") content.text = v.text;
  else if (v.text !== undefined) dropped.push("text");
  if (Array.isArray(v.items) && v.items.every(isChecklistItem)) content.items = v.items;
  else if (v.items !== undefined) dropped.push("items");
  return { content, dropped };
}

/** What POST /api/notes says of a body's `content` that readNotes would not take whole. */
export const NOTES_CONTENT_ERROR = "body.content must be an object whose text, if any, is text and whose items, if any, are rows of { id: text, text: text, done: true or false }";
