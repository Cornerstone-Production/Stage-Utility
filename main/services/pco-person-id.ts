// pco-person-id.ts — the Planning Center person ID a by-person slot matches on.
//
// The API identifies a person by a bare number (100000001). Planning Center's own
// pages show the same person as AC100000001 in the URL
// (services.planningcenteronline.com/people/AC100000001), and that is where an
// operator copies it from. Reduces the AC form, a pasted URL or stray spaces to the
// bare number; anything else comes back trimmed (isPcoPersonId says whether it can
// be an id). A value that is not text (a hand-edited or old file) reads as "",
// which is no id, rather than throwing inside every resolve.

export function normalizePcoPersonId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  const m = /\/people\/(?:AC)?(\d+)/i.exec(s) ?? /^AC(\d+)$/i.exec(s);
  return m ? m[1] : s;
}

/** True for a normalised value that can be a person ID at all. */
export function isPcoPersonId(id: string): boolean {
  return /^\d+$/.test(id);
}
