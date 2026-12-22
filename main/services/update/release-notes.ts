/** Fixed section order decides which changes survive the cap. */
export const SECTION_ORDER = ["Breaking", "New", "Changed", "Improved", "Fixed"] as const;

export type SectionName = (typeof SECTION_ORDER)[number];

export interface ReleaseSection {
  section: SectionName;
  lines: string[];
  /** Count lines cut by the notes generator or parser so omissions stay visible. */
  omitted: number;
  /** Prose under the heading, such as why fixes were held back. */
  note?: string;
}

/** Heading -> canonical name, so `## BREAKING` and `## breaking` render alike. */
const CANONICAL = new Map<string, SectionName>(
  SECTION_ORDER.map((s) => [s.toLowerCase(), s]),
);

const TRUNCATION_MARKER = /^(?:…|\.\.\.)and (\d+) more$/;

/** One `## Heading` line, if it names a section we show. */
function sectionOf(line: string): SectionName | null {
  const m = /^##\s+([a-z]+)\b/i.exec(line);
  return m ? CANONICAL.get(m[1].toLowerCase()) ?? null : null;
}

/** What one section collected, before the cap is spent on it. */
interface Collected {
  lines: string[];
  /** From the notes body's own `- …and N more` markers. */
  omitted: number;
  /** Prose lines, "" marking a paragraph break. */
  note: string[];
}

/** The prose lines of one section, as paragraphs the dialog can render. */
function noteText(parts: string[]): string {
  return parts
    .join("\n")
    .split(/\n{2,}/)
    .map((para) => para.split("\n").filter(Boolean).join(" "))
    .filter(Boolean)
    .join("\n\n")
    .trim();
}

/** A section still renders when the cap leaves it with only an omitted count. */
function takeInOrder(bySection: Map<SectionName, Collected>, cap: number): ReleaseSection[] {
  const out: ReleaseSection[] = [];
  let budget = Math.max(0, cap);
  for (const section of SECTION_ORDER) {
    const got = bySection.get(section);
    if (!got) continue;
    const note = noteText(got.note);
    if (!got.lines.length && !got.omitted && !note) continue;

    const take = Math.min(got.lines.length, budget);
    out.push({
      section,
      lines: got.lines.slice(0, take),
      omitted: got.omitted + (got.lines.length - take),
      ...(note ? { note } : {}),
    });
    budget -= take;
  }
  return out;
}

export const INTRO_CAP = 900;

/** Stop at the first heading to keep install commands out of the intro.
 *  A headingless git changelog returns null.
 *  Callers can raise the cap to measure the full intro length. */
export function parseReleaseIntro(body: string | null | undefined, cap = INTRO_CAP): string | null {
  if (!body) return null;
  if (!/^#{1,6}\s/m.test(body)) return null;

  const out: string[] = [];
  for (const raw of body.split("\n")) {
    // Strip > before testing for a fence so quoted commands stay out of the intro.
    const line = raw.trim().replace(/^>\s?/, "").trim();
    if (/^#{1,6}\s/.test(line)) break;
    // A fenced block before the first heading is a command, not a sentence.
    if (line.startsWith("```")) break;
    if (!line) {
      // Blank line: a paragraph break, kept only between text we already have.
      if (out.length && out[out.length - 1] !== "") out.push("");
      continue;
    }
    if (line.startsWith("- ") || line.startsWith("* ")) continue;
    // Emphasis markers are markdown furniture; the dialog styles its own text.
    out.push(line.replace(/\*\*/g, "").replace(/`/g, ""));
  }

  const text = out.join("\n").trim().replace(/\n{3,}/g, "\n\n");
  if (!text) return null;
  return text.length > cap ? `${text.slice(0, cap).trimEnd()}…` : text;
}

export function parseReleaseSections(body: string | null | undefined, cap = 40): ReleaseSection[] {
  if (!body) return [];

  // Collected by section first, so a heading used twice merges instead of
  // rendering as two identical headings.
  const bySection = new Map<SectionName, Collected>();
  let current: SectionName | null = null;
  let inFence = false;

  const at = (section: SectionName): Collected => {
    const got = bySection.get(section);
    if (got) return got;
    const made: Collected = { lines: [], omitted: 0, note: [] };
    bySection.set(section, made);
    return made;
  };

  for (const raw of body.split("\n")) {
    const line = raw.trim();
    // A fence inside a blockquote is still a fence: its commands are not prose.
    if (line.replace(/^>\s?/, "").trim().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    // Markdown's own heading syntax: 1-6 hashes then a space. "#42 was fixed" is prose.
    if (/^#{1,6}\s/.test(line)) {
      current = sectionOf(line);
      continue;
    }
    if (!current) continue;

    if (line.startsWith("- ") || line.startsWith("* ")) {
      const text = line.slice(2).trim().replace(/\*\*/g, "").replace(/`/g, "").trim();
      if (!text) continue;
      // The generator's own truncation marker. Counted, not discarded — it is
      // the only record of how much the release page itself left out.
      const cut = TRUNCATION_MARKER.exec(text);
      if (cut) at(current).omitted += Number(cut[1]);
      else at(current).lines.push(text);
      continue;
    }

    const got = bySection.get(current);
    if (!line) {
      if (got?.note.length && got.note[got.note.length - 1] !== "") got.note.push("");
      continue;
    }
    at(current).note.push(line.replace(/^>\s?/, "").replace(/\*\*/g, "").replace(/`/g, "").trim());
  }

  return takeInOrder(bySection, cap);
}

export function mergeReleaseSections(lists: ReleaseSection[][], cap = 40): ReleaseSection[] {
  const bySection = new Map<SectionName, Collected>();
  for (const list of lists) {
    for (const { section, lines, omitted, note } of list) {
      const got = bySection.get(section);
      if (got) {
        got.lines.push(...lines);
        got.omitted += omitted;
        if (note) got.note.push("", note);
      } else {
        bySection.set(section, { lines: [...lines], omitted, note: note ? [note] : [] });
      }
    }
  }

  return takeInOrder(bySection, cap);
}
