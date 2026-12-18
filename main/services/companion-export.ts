// companion-export.ts — reading Companion's own configuration export.
//
// PURE: no I/O. `GET /int/export/full?format=json` on a Companion returns the
// whole config, and everything here turns that document into the two things this
// app needs from it — a list of pressable buttons, and the ON/OFF pairs among
// them. companion-api.ts does the fetching and the caching.
//
// Written against Companion 5.0.3's real export, which differs from the 3.x/4.x
// shape in three ways that each look like an empty result rather than an error:
//
//  - a button's text lives at `style.layers[].text.value` (a layer of
//    `type: "text"`), not at `style.text`. 3.x's flat string is still read, so an
//    older export is not silently label-less.
//  - an action names its connection as `connectionId`; 3.x called it `instance`.
//  - a connection declares its module as `moduleId`; 3.x called it
//    `instance_type`.
//  - a control's FEEDBACKS are a top-level `feedbacks[]` array on the control,
//    beside `steps`, each with its own `connectionId` and `definitionId`. (The
//    feedbacks nested under a `logic_if`'s `children.condition` are a different
//    thing and are excluded from the actions by `type`.)
//
// Every one of those is read both ways. None of them can be told apart from
// "this button has no label" or "this button drives nothing" by looking at the
// output, which is exactly why they are read defensively here rather than
// assumed.

import {
  type ControlEntry,
  type ExportConnection,
  type InferredStateSource,
  inferStateSource,
  learnableConnections,
} from "./companion-state-source.js";
import { collapse, slugForCue } from "./cue-slug.js";
import { firstFree } from "./first-free.js";
import { isRecord } from "../types/is-record.js";

/** One pressable Companion button, at the coordinates the press API takes. */
export interface CompanionButton {
  page: number;
  /**
   * The page's own opaque id (`8h51ShTMsZ4ECnQhLlMg5`), which survives being
   * renumbered — `page` does not. "" for a document with no page ids at all.
   */
  pageId: string;
  pageName: string;
  row: number;
  col: number;
  /** The button's text with whitespace collapsed, as the picker shows it. */
  label: string;
  /** Module ids of the connections this button's actions drive ("generic-pjlink"). */
  drives: string[];
  /**
   * The ids of every action this button runs, sorted — the button's identity.
   *
   * A control in Companion has no id of its own; its ACTIONS do, and they travel
   * with the button when somebody drags it to another key. Empty for a button
   * that runs nothing, which is 59 of the 536 on the install this was built
   * against and cannot be identified by anything but its coordinates.
   */
  actionIds: string[];
  /**
   * Where this button's own device already reports its state, or null.
   *
   * Inferred from what the button drives — see companion-state-source.ts. The
   * import offers it as the default binding, the reconcile fills an empty one
   * with it, and the rule editor shows it as a hint.
   *
   * The evidence it is derived from — the button's feedbacks and its actions'
   * definition ids — is deliberately NOT carried on the button. It is two more
   * arrays per button on a list of 536 that crosses to the browser, and this
   * one field is the only thing anything downstream asks of it.
   */
  stateSource: InferredStateSource | null;
  /**
   * The labels of the connections this button drives that NO verified table row
   * covers — the ones a state source can only be LEARNED for.
   *
   * EMPTY for almost every button: a button on a module the table knows, and a
   * button that drives nothing at all, both have nothing to learn. So this is
   * cheap on a list of 536 that crosses to the browser, which is why it is
   * carried here while the evidence `stateSource` was derived from is not.
   *
   * The LABELS and not the module ids, because a label is what a variable
   * reference names — `drives` is module ids and cannot be read back through
   * Companion's value API at all. See companion-state-learn.ts.
   */
  learnConnections: string[];
  /** The button's own background as CSS hex, or null (no box layer, or an expression). */
  bg: string | null;
  /** The button's own text colour as CSS hex, or null (no text layer, or an expression). */
  fg: string | null;
}

/** One page in the picker's page list. */
export interface CompanionPageSummary {
  page: number;
  name: string;
  /** Buttons on the page that carry a label. 0 is an empty page. */
  labelled: number;
}

/** What one key on a page is. */
export type TextAlign = "left" | "center" | "right";
export type TextVAlign = "top" | "center" | "bottom";

export type CompanionKeyKind = "button" | "reference" | "page-control";

/** One key as the picker draws it. Icons travel here and never on CompanionButton. */
export interface CompanionPageKey {
  row: number;
  col: number;
  kind: CompanionKeyKind;
  /** The text with whitespace collapsed: identity, search and naming. Never what the key shows. */
  label: string;
  /**
   * The text as Companion draws it: line breaks kept (a literal newline or a typed `\n`),
   * whitespace within a line collapsed. `$(...)` variables are still raw here; the page
   * route fills them from Companion (see `vars`). An expression layer shows as `label` does.
   */
  text: string;
  /** Companion's own text size, as a percentage of the key's height, or null for auto-fit. */
  size: number | null;
  halign: TextAlign | null;
  valign: TextVAlign | null;
  /** The variables `text` names that Companion can answer for, as `label:name`, distinct. */
  vars: string[];
  bg: string | null;
  fg: string | null;
  /** A `data:image/` URI, or null. Companion's built-in `$(image:...)` names are not images here. */
  icon: string | null;
  /**
   * Whether picking it presses something. A page control, an empty key and a
   * reference that resolves to nothing cannot be picked.
   */
  pickable: boolean;
  /** A reference's own target: a press goes there, as Companion's does. */
  target?: { page: number; row: number; col: number };
}

/** One page as the picker draws it: the extent in use, and its keys. */
export interface CompanionPageView {
  page: number;
  name: string;
  /** Columns and rows to draw: what the page uses, never fewer than 8 by 4. */
  cols: number;
  rows: number;
  keys: CompanionPageKey[];
}

/** Two buttons whose labels differ only by a trailing ON/OFF, Startup/Shutdown or START/STOP. */
export interface CompanionPair {
  /** The shared label with the suffix removed ("Projectors"). */
  base: string;
  page: number;
  pageName: string;
  on: CompanionButton;
  off: CompanionButton;
}

const rec = (v: unknown): Record<string, unknown> =>
  isRecord(v) ? v : {};

const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** The layers of one type a key's style draws, in export order. */
export function enabledLayers(control: Record<string, unknown>, type: string): Record<string, unknown>[] {
  return arr(rec(control.style).layers).map(rec).filter((layer) => layer.type === type && rec(layer.enabled).value !== false);
}

/** `fn` run once per key, however often it is asked. Lives as long as the walk that made it, so an edited export is read afresh. */
function memoOf<K, V extends object>(fn: (key: K) => V): (key: K) => V {
  const done = new Map<K, V>();
  return (key) => done.get(key) ?? done.set(key, fn(key)).get(key)!;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The Companion build string from an export, or null. */
export function exportBuild(raw: unknown): string | null {
  const build = str(rec(raw).companionBuild).trim();
  return build || null;
}

/** One text a button draws. An expression is Companion's to evaluate, so it is shown as written. */
interface TextPart {
  text: string;
  expression: boolean;
}

/** Every text a button draws, in order — the 3.x flat style first, then each 5.x text layer. */
function textPartsOf(control: Record<string, unknown>): TextPart[] {
  const style = rec(control.style);
  const parts: TextPart[] = [];
  if (typeof style.text === "string") parts.push({ text: style.text, expression: false });
  for (const l of enabledLayers(control, "text")) {
    const t = l.text;
    if (typeof t === "string") parts.push({ text: t, expression: false });
    else if (typeof rec(t).value === "string") parts.push({ text: rec(t).value as string, expression: rec(t).isExpression === true });
  }
  return parts;
}

/** A line's inner whitespace collapsed, its ends trimmed. */
const tidyLine = (line: string): string => line.replace(/[ \t\u00a0]+/g, " ").trim();

/**
 * Text as Companion draws it: a newline, or the two characters `\n` typed into the field,
 * breaks the line; nothing else about the whitespace survives. An expression keeps the
 * collapsed form `label` has, because it is not text until Companion evaluates it.
 */
function displayTextOf(parts: readonly TextPart[]): { text: string; vars: string[] } {
  const lines: string[] = [];
  const vars = new Set<string>();
  for (const part of parts) {
    if (part.expression) {
      const flat = collapse(part.text);
      if (flat) lines.push(flat);
      continue;
    }
    for (const line of part.text.replace(/\\n/g, "\n").split(/\r\n|\r|\n/)) lines.push(tidyLine(line));
    for (const ref of variableRefsIn(part.text)) vars.add(ref);
  }
  // Blank lines at either end are padding; one inside is a deliberate gap.
  while (lines.length && lines[0] === "") lines.shift();
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return { text: lines.join("\n"), vars: [...vars] };
}

/** Variables Companion does not hold on its API: they are about the button being drawn. */
const LOCAL_LABELS = new Set(["this", "local", "image"]);

/** `$(label:name)`: the whole reference, for a global replace. */
const VARIABLE_TOKEN = /\$\(([^()\s]+)\)/g;

/**
 * The distinct variables a text names that Companion can be asked for, as written
 * (`Stage_Utility:people_occupancy`, `custom:x`, `internal:time_hms`). A button's own
 * `$(this:...)` and `$(local:...)` are not readable through the API, so they stay raw.
 */
export function variableRefsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(VARIABLE_TOKEN)) {
    const ref = m[1]!;
    const parsed = parseVariableRef(ref);
    if (!parsed || !ref.includes(":")) continue;
    if (parsed.kind === "module" && LOCAL_LABELS.has(parsed.label.toLowerCase())) continue;
    out.add(ref);
  }
  return [...out];
}

/** `text` with each `$(ref)` whose value is known replaced by it. An unknown one is left as written. */
export function substituteVariables(text: string, values: ReadonlyMap<string, string>): string {
  return text.replace(VARIABLE_TOKEN, (whole, ref: string) => values.get(ref) ?? whole);
}

const H_ALIGNS: readonly string[] = ["left", "center", "right"];
const V_ALIGNS: readonly string[] = ["top", "center", "bottom"];

/** Companion's legacy `size` option is points on a 60 point key; a 5.x `fontsize` is a percentage of the key. */
const PT_TO_PERCENT = 100 / 60;

/**
 * How the first text layer that says something is laid out: the size, as a percentage of
 * the key (null for auto-fit, which a 5.x layer says with shrink-to-fit on or an expression),
 * and where in the key it sits. A 3.x button keeps the same three flat as `size` and `alignment`.
 */
function textLayoutOf(control: Record<string, unknown>): { size: number | null; halign: TextAlign | null; valign: TextVAlign | null } {
  const style = rec(control.style);
  for (const l of enabledLayers(control, "text")) {
    const t = rec(l.text);
    if (typeof l.text !== "string" && !(typeof t.value === "string" && t.value.trim() !== "")) continue;
    const fs = rec(l.fontsize);
    const shrink = rec(l.fontsizeAllowShrink).value === true;
    const ha = rec(l.halign);
    const va = rec(l.valign);
    return {
      size: !shrink && fs.isExpression !== true && typeof fs.value === "number" && fs.value > 0 && Number.isFinite(fs.value) ? fs.value : null,
      halign: ha.isExpression !== true && H_ALIGNS.includes(String(ha.value)) ? (ha.value as TextAlign) : null,
      valign: va.isExpression !== true && V_ALIGNS.includes(String(va.value)) ? (va.value as TextVAlign) : null,
    };
  }
  const pt = typeof style.size === "string" || typeof style.size === "number" ? Number(style.size) : NaN;
  const [h, v] = (typeof style.alignment === "string" ? style.alignment : "").split(":");
  return {
    size: Number.isFinite(pt) && pt > 0 ? Math.round(pt * PT_TO_PERCENT * 10) / 10 : null,
    halign: H_ALIGNS.includes(h ?? "") ? (h as TextAlign) : null,
    valign: V_ALIGNS.includes(v ?? "") ? (v as TextVAlign) : null,
  };
}

/**
 * Every action a control runs, in every step and every action set, INCLUDING the
 * ones nested inside a container action.
 *
 * The nesting is real and not rare: `logic_if` keeps its branches in
 * `children.actions` and `children.else_actions`, and 28 actions on the install
 * this was built against live there. A walk that stopped at the top level
 * reported a button driving nothing — which decides whether the import ticks it
 * — and would leave its identity out of the fingerprint, so moving it would read
 * as two different buttons.
 *
 * `children.condition` holds FEEDBACKS, which also carry ids and are not actions.
 * They are excluded by `type`, so a feedback id never enters a fingerprint.
 */
function actionsOf(control: Record<string, unknown>): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const visit = (list: unknown[]): void => {
    for (const entry of list) {
      const a = rec(entry);
      if (str(a.type) === "feedback") continue;
      out.push(a);
      for (const nested of Object.values(rec(a.children))) visit(arr(nested));
    }
  };
  for (const step of Object.values(rec(control.steps))) {
    for (const set of Object.values(rec(rec(step).action_sets))) visit(arr(set));
  }
  return out;
}

/**
 * Is a pressable control worth offering: it says something, or it drives a connection.
 * One predicate for the button list and for a page's keys, because a key the page draws
 * as pickable is looked up in the list when it is picked, and a key that is not there
 * cannot be pressed.
 */
function isListed(label: string, actions: readonly ControlEntry[]): boolean {
  return label !== "" || actions.some((a) => a.connectionId !== "");
}

/**
 * Every action of a control as `{ connectionId, definitionId }`, IN ORDER.
 *
 * The order matters: the state-source inference falls back to the FIRST
 * action's connection, and a button whose first action is the projector and
 * whose second is a house-lights macro is a button about the projector.
 */
function actionEntriesOf(actions: readonly Record<string, unknown>[]): ControlEntry[] {
  return actions.map((a) => ({
    // 5.x names it connectionId; 3.x named it instance.
    connectionId: str(a.connectionId) || str(a.instance),
    definitionId: str(a.definitionId),
  }));
}

/**
 * A control's own feedbacks — the top-level `feedbacks[]` array, not the ones
 * nested inside a `logic_if`'s condition.
 *
 * This is what says which connection a key is ABOUT: a `powerState` feedback is
 * what an operator adds to make the key light up when the device is on.
 */
function feedbackEntriesOf(control: Record<string, unknown>): ControlEntry[] {
  return arr(control.feedbacks).map((entry) => {
    const f = rec(entry);
    return {
      connectionId: str(f.connectionId) || str(f.instance),
      definitionId: str(f.definitionId) || str(f.type),
    };
  });
}

/**
 * Every connection in an export, keyed by its id.
 *
 * The LABEL is what a variable reference names — `$(Booth-Overhead-Light:power_state)`
 * — and the module id is what says which variable that connection publishes.
 */
export function parseConnections(raw: unknown): Record<string, ExportConnection> {
  const out: Record<string, ExportConnection> = Object.create(null) as Record<string, ExportConnection>;
  for (const [id, entry] of Object.entries(rec(rec(raw).instances))) {
    const inst = rec(entry);
    out[id] = {
      label: str(inst.label).trim(),
      // 5.x: moduleId. 3.x: instance_type.
      moduleId: str(inst.moduleId) || str(inst.instance_type),
    };
  }
  return out;
}

/**
 * The sorted, de-duplicated action ids of a control — its fingerprint.
 *
 * SORTED here and nowhere else, so a comparison is a string compare and cannot
 * depend on the order Companion happened to write the steps in.
 */
export const actionIdsOf = (control: unknown): string[] => idsOf(actionsOf(rec(control)));

const idsOf = (actions: readonly Record<string, unknown>[]): string[] =>
  [...new Set(actions.map((a) => str(a.id)).filter((id) => id !== ""))].sort();

/**
 * Every page in an export as [number, page], whatever shape the document keeps
 * them in: an object keyed by page number in every export seen, an array in an
 * older or hand-built one so it does not read as empty. A key that is not a
 * number is dropped.
 */
function pagesOf(doc: Record<string, unknown>): [number, Record<string, unknown>][] {
  const pages: [string, unknown][] = Array.isArray(doc.pages)
    ? doc.pages.map((p, i) => [String(i + 1), p] as [string, unknown])
    : Object.entries(rec(doc.pages));
  const out: [number, Record<string, unknown>][] = [];
  for (const [key, raw] of pages) {
    const n = Number(key);
    if (Number.isFinite(n)) out.push([n, rec(raw)]);
  }
  return out;
}

/** A page's controls as [row, col, control], skipping a key that is not a number. */
function controlsOf(page: Record<string, unknown>): [number, number, Record<string, unknown>][] {
  const out: [number, number, Record<string, unknown>][] = [];
  for (const [rowKey, rowRaw] of Object.entries(rec(page.controls))) {
    const row = Number(rowKey);
    if (!Number.isFinite(row)) continue;
    for (const [colKey, controlRaw] of Object.entries(rec(rowRaw))) {
      const col = Number(colKey);
      if (!Number.isFinite(col)) continue;
      out.push([row, col, rec(controlRaw)]);
    }
  }
  return out;
}

/** A 24-bit RGB integer as CSS hex. Anything else (an expression's string, a missing value) is null. */
function hexOf(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0xffffff) return null;
  return `#${value.toString(16).padStart(6, "0")}`;
}

/**
 * The colour of a button's first ENABLED layer of this type, as CSS hex.
 *
 * 5.x keeps it at `style.layers[].color.value` (the box layer is the
 * background, the text layer the text). 3.x kept `style.bgcolor` and
 * `style.color` flat, read as the fallback. An expression is not a colour:
 * null, and the picker shows the default.
 */
function layerColor(control: Record<string, unknown>, layerType: "box" | "text"): string | null {
  const layer = enabledLayers(control, layerType)[0];
  if (layer) {
    const c = rec(layer.color);
    return c.isExpression === true ? null : hexOf(c.value);
  }
  const style = rec(control.style);
  return hexOf(layerType === "box" ? style.bgcolor : style.color);
}

/**
 * The icon on a button's image layer, when it is an actual image.
 *
 * `base64Image.value` is a `data:image/...` URI for an uploaded icon, but also
 * Companion's own `$(image:yellow-border)` for one of its built-ins, which is a
 * name this server cannot draw. Only the first is returned.
 */
function iconOf(control: Record<string, unknown>): string | null {
  for (const l of enabledLayers(control, "image")) {
    const v = rec(l.base64Image).value;
    if (typeof v === "string" && v.startsWith("data:image/")) return v;
  }
  return null;
}

/** "6/3/1" as page, row, column. Null for an expression or anything else. */
function parseLocation(v: unknown): { page: number; row: number; col: number } | null {
  const loc = rec(v);
  if (loc.isExpression === true || typeof loc.value !== "string") return null;
  const m = /^(\d+)\/(\d+)\/(\d+)$/.exec(loc.value.trim());
  return m ? { page: Number(m[1]), row: Number(m[2]), col: Number(m[3]) } : null;
}

/**
 * Every button in an export that a rule could sensibly press.
 *
 * A control is included when its `type` starts with `button` AND it either
 * carries a label or does something. That excludes `pagenum`, `pageup` and
 * `pagedown` — the navigation furniture Companion puts on every page, which on
 * a real install is 150-odd controls that press nothing on the gear.
 */
export function parseButtons(raw: unknown): CompanionButton[] {
  return buttonsIn(raw, walkOf(rec(raw)));
}

function buttonsIn(raw: unknown, walk: Walk): CompanionButton[] {
  const connections = parseConnections(raw);
  const out: CompanionButton[] = [];
  const { pages, look, actions } = walk;

  for (const [pageNum, page] of pages) {
    const pageName = collapse(str(page.name)) || `Page ${pageNum}`;
    const pageId = str(page.id);

    for (const [row, col, control] of controlsOf(page)) {
      if (!isPressable(control)) continue;

      // The label the key DISPLAYS, so a button drawn with another's style is listed and
      // found by that name. The press target stays this control's own location.
      const { label, bg, fg } = look(control);
      const controlActions = actions(control);
      const entries = {
        feedbacks: feedbackEntriesOf(control),
        actions: actionEntriesOf(controlActions),
      };
      if (!isListed(label, entries.actions)) continue;

      const drives = [...new Set(entries.actions.map((a) => a.connectionId).filter((id) => id !== ""))]
        .map((id) => connections[id]?.moduleId ?? "")
        .filter((m) => m !== "");

      out.push({
        page: pageNum,
        pageId,
        pageName,
        row,
        col,
        label,
        drives,
        actionIds: idsOf(controlActions),
        stateSource: inferStateSource(entries, connections),
        learnConnections: learnableConnections(entries, connections),
        bg,
        fg,
      });
    }
  }

  return out;
}

/**
 * A control a rule could press: a button, not Companion's page furniture and
 * not a `button-reference`, which has no look or actions of its own and only
 * points at another key (see parsePages).
 */
function isPressable(control: Record<string, unknown>): boolean {
  const type = str(control.type);
  return type.startsWith("button") && type !== "button-reference";
}

/** A control's own look: what its own layers draw. */
function ownLookOf(control: Record<string, unknown>) {
  const parts = textPartsOf(control);
  return { label: collapse(parts.map((p) => p.text).join(" ")), ...displayTextOf(parts), ...textLayoutOf(control), bg: layerColor(control, "box"), fg: layerColor(control, "text"), icon: iconOf(control) };
}

/** Every pressable-or-not control in an export by "page/row/col", so a location can be followed. */
type ControlIndex = Map<string, Record<string, unknown>>;

/** The deepest chain of "use another button's style" followed. A real install has chains of one or two. */
const MAX_STYLE_DEPTH = 8;

/**
 * Where a control borrows its look from: the static location of its first enabled
 * internal `bank_style` feedback ("use another button's style"), or null.
 * An expression location, a disabled feedback and a malformed location borrow nothing.
 */
function styleSourceOf(control: Record<string, unknown>): string | null {
  for (const entry of arr(control.feedbacks)) {
    const f = rec(entry);
    if (f.disabled === true) continue;
    if (str(f.connectionId) !== "internal" || str(f.definitionId) !== "bank_style") continue;
    const at = parseLocation(rec(f.options).location);
    return at ? `${at.page}/${at.row}/${at.col}` : null;
  }
  return null;
}

/**
 * A control's look as Companion draws it. A button using another button's style
 * (feedback `bank_style`) is drawn with the look of the button at that location, and
 * its own layers are blank, so the key and its label are those of the source,
 * followed through a chain. A chain deeper than MAX_STYLE_DEPTH (including a cycle)
 * falls back to the original control's own look.
 */
function lookOf(control: Record<string, unknown>, index: ControlIndex) {
  let current = control;
  for (let depth = 0; depth < MAX_STYLE_DEPTH; depth++) {
    const at = styleSourceOf(current);
    if (at === null) return ownLookOf(current);
    const next = index.get(at);
    // Companion's rendering of a broken chain is unverified.
    if (!next || !isPressable(next)) return ownLookOf(current);
    current = next;
  }
  return ownLookOf(control);
}

/** Is this key inside the grid a page is drawn with. */
const inGrid = ([row, col]: [number, number, unknown]): boolean =>
  Number.isInteger(row) && Number.isInteger(col) && row >= 0 && col >= 0 && row < MAX_ROWS && col < MAX_COLS;

/**
 * What both parsers read an export through, worked out once: its pages, the controls by
 * location, and each control's look as Companion draws it and actions it runs.
 */
function walkOf(doc: Record<string, unknown>) {
  const pages = pagesOf(doc);
  const index: ControlIndex = new Map();
  for (const [n, page] of pages) {
    for (const [row, col, control] of controlsOf(page).filter(inGrid)) index.set(`${n}/${row}/${col}`, control);
  }
  return {
    pages,
    index,
    look: memoOf((control: Record<string, unknown>) => lookOf(control, index)),
    actions: memoOf(actionsOf),
  };
}

type Walk = ReturnType<typeof walkOf>;

/** What a key with nothing to draw looks like: a reference that points nowhere, a page control. */
const noLook = (): Pick<CompanionPageKey, "label" | "text" | "size" | "halign" | "valign" | "vars" | "bg" | "fg" | "icon"> => ({
  label: "",
  text: "",
  size: null,
  halign: null,
  valign: null,
  vars: [],
  bg: null,
  fg: null,
  icon: null,
});

const MIN_COLS = 8;
const MIN_ROWS = 4;
/** The most columns and rows a page is drawn with. A real surface is a few dozen keys; the
 *  keys of a document that names more are not drawn, so a pasted export cannot ask for a
 *  grid a million cells wide. */
const MAX_COLS = 64;
const MAX_ROWS = 64;

/**
 * Every page in an export as the picker draws it: the extent the page USES
 * (never fewer than 8 by 4, and not the declared `gridSize`, which a real
 * install sets to 18 by 8 on every page), and each key with its own look.
 *
 * A `button-reference` is drawn as the key it points at and marked, and a press
 * on it goes to that key's own location, as Companion's does; one whose location
 * is an expression or names nothing is a blank key that cannot be picked. The
 * page furniture (`pagenum`, `pageup`, `pagedown`) is blank and cannot be
 * picked either. References are followed one step: a reference to a reference
 * names nothing.
 */
export function parsePages(raw: unknown): { summaries: CompanionPageSummary[]; views: CompanionPageView[] } {
  return pagesIn(walkOf(rec(raw)));
}

/** Both parses of one export over a single walk, which is what a caller that wants both should ask for. */
export function parseExport(raw: unknown): { buttons: CompanionButton[]; summaries: CompanionPageSummary[]; views: CompanionPageView[] } {
  const walk = walkOf(rec(raw));
  return { buttons: buttonsIn(raw, walk), ...pagesIn(walk) };
}

function pagesIn({ pages, index: controlAt, look, actions }: Walk): { summaries: CompanionPageSummary[]; views: CompanionPageView[] } {

  const summaries: CompanionPageSummary[] = [];
  const views: CompanionPageView[] = [];
  for (const [n, page] of pages) {
    const name = collapse(str(page.name)) || `Page ${n}`;
    const keys: CompanionPageKey[] = [];
    let labelled = 0;
    let maxRow = -1;
    let maxCol = -1;
    for (const [row, col, control] of controlsOf(page).filter(inGrid)) {
      maxRow = Math.max(maxRow, row);
      maxCol = Math.max(maxCol, col);
      const type = str(control.type);
      if (type === "button-reference") {
        const target = parseLocation(rec(control.options).location);
        const pointed = target ? controlAt.get(`${target.page}/${target.row}/${target.col}`) : undefined;
        const resolved = pointed && isPressable(pointed) ? pointed : null;
        const shown = resolved ? look(resolved) : noLook();
        keys.push({
          row,
          col,
          kind: "reference",
          ...shown,
          pickable: !!resolved && isListed(shown.label, actionEntriesOf(actions(resolved))),
          ...(target ? { target } : {}),
        });
      } else if (isPressable(control)) {
        const shown = look(control);
        if (shown.label) labelled++;
        keys.push({
          row,
          col,
          kind: "button",
          ...shown,
          pickable: isListed(shown.label, actionEntriesOf(actions(control))),
        });
      } else {
        keys.push({ row, col, kind: "page-control", ...noLook(), pickable: false });
      }
    }
    summaries.push({ page: n, name, labelled });
    views.push({ page: n, name, cols: Math.max(MIN_COLS, maxCol + 1), rows: Math.max(MIN_ROWS, maxRow + 1), keys });
  }
  return { summaries, views };
}

/**
 * The suffix pairs an ON/OFF button set may use.
 *
 * Deliberately a short closed list rather than a general "opposites" idea. A
 * pair that is wrong here becomes two rules a voice assistant will call, and a
 * guess about what "Open"/"Close" or "Up"/"Down" means on somebody's lighting
 * console is not a guess this should make.
 *
 * START/STOP is how a recorder is labelled — "REC START" beside "REC STOP" —
 * and without it the two halves of every deck, encoder and camera recording
 * were offered as two unrelated one-shot cues. `Record`/`Stop` is NOT here on
 * purpose: a lone "Stop" has too many partners, and "Main PGM REC" beside "Main
 * PGM STOP" would pair under one reading and "Main Cam 1 REC" beside a general
 * "STOP ALL" under another.
 *
 * OPEN/CLOSED and OPEN/CLOSE are here despite the warning above about "Open"
 * generally, because in this building the things labelled that way are a
 * distribution amp and a set of doors — each a two-state thing with exactly one
 * opposite, and "Distribution Open" beside "Distribution Closed" was two
 * unrelated one-shot cues, so the amp could be opened by voice and not closed.
 * It stays a pair only when BOTH halves share a base on one page, which is what
 * keeps a lone "Open" on a lighting console from being guessed at. Both
 * spellings appear on real keys; `closed` is listed first so a page carrying all
 * three of Open, Closed and Close pairs the past tense and not the imperative.
 *
 * The two halves are still named `<base>_on` and `<base>_off`, like every other
 * pair — a Startup/Shutdown pair always was — so "REC START" and "REC STOP"
 * become `rec_on` and `rec_off`, and "Distribution Open" and "Distribution
 * Closed" become `distribution_on` and `distribution_off`.
 */
const SUFFIX_PAIRS: readonly (readonly [string, string])[] = [
  ["on", "off"],
  ["startup", "shutdown"],
  ["start", "stop"],
  ["open", "closed"],
  ["open", "close"],
];

/** Every word that can be a suffix, deduplicated — `open` is the ON half of two
 *  pairs, and this list is only ever asked whether it contains a word. */
const SUFFIXES = [...new Set(SUFFIX_PAIRS.flat())];

/**
 * Split "Projectors ON" into ["Projectors", "on"], or null.
 *
 * The suffix is the TRAILING WORD, matched case-insensitively, and the base is
 * everything before it — so "REC START" and "REC STOP" share the base "REC"
 * while "Deck 2 START" and "Encoder STOP" share nothing and cannot pair.
 */
function splitSuffix(label: string): { base: string; suffix: string } | null {
  const { base, word } = splitToggleLabel(label);
  return SUFFIXES.includes(word) ? { base, suffix: word } : null;
}

/**
 * A single button's label split into the thing and the direction word on the
 * end of it — `{ base: "Booth Light", word: "on" }` for "Booth Light ON".
 *
 * For a TOGGLE button, which is one button with no partner and therefore never
 * seen by findPairs: the import names its two cues after the thing, not after
 * whichever word the operator happened to put on the key, or a cue that turns a
 * light off is called `booth_light_on_off`.
 *
 * `Toggle` is included here and deliberately NOT in SUFFIXES: it has no
 * opposite, so it can never pair two buttons, and a "Lights Toggle" beside a
 * "Lights ON" must not be read as a pair. A label that is nothing BUT a
 * direction word keeps its word — a cue called nothing cannot be called.
 */
export function splitToggleLabel(label: string): { base: string; word: string } {
  const collapsed = collapse(label);
  const m = /^(.*?)[\s]+(\S+)$/.exec(collapsed);
  const word = m ? m[2]!.toLowerCase() : "";
  const base = m ? m[1]!.trim() : "";
  if (!base || !(SUFFIXES.includes(word) || word === "toggle")) return { base: collapsed, word: "" };
  return { base, word };
}

/**
 * The base a toggle button's pair is named after: its own cue slug with the
 * direction word taken off the end — `booth_light_on` -> `booth_light`.
 *
 * The SLUG is stripped rather than the label re-slugged, so a page
 * disambiguation the slug already carries survives ("stage_booth_light_on" ->
 * "stage_booth_light"). The import route names the two rules from this and the
 * dialog shows the operator the same two names before they press Import; a
 * second copy of the rule is how the preview would come to disagree with what
 * is created.
 */
export function togglePairSlug(slug: string, label: string): string {
  const { word } = splitToggleLabel(label);
  const suffix = word ? `_${slugForCue(word)}` : "";
  return suffix && slug.endsWith(suffix) ? slug.slice(0, -suffix.length) : slug;
}

/**
 * ON/OFF pairs, matched WITHIN a page.
 *
 * Per page on purpose: "Conf TVs ON" exists on both the main auditorium's page
 * and the second auditorium's, and they are different televisions. Pairing across
 * pages would silently cross them, and the operator would only find out by
 * saying the cue out loud during setup.
 */
export function findPairs(buttons: readonly CompanionButton[]): CompanionPair[] {
  const byPage = new Map<number, Map<string, Record<string, CompanionButton>>>();

  for (const b of buttons) {
    const split = splitSuffix(b.label);
    if (!split) continue;
    const page = byPage.get(b.page) ?? new Map<string, Record<string, CompanionButton>>();
    byPage.set(b.page, page);
    const key = split.base.toLowerCase();
    const entry = page.get(key) ?? {};
    // First one wins: a duplicated "Projectors ON" on one page is a Companion
    // problem, and taking the later one would make the import order-dependent.
    if (!entry[split.suffix]) entry[split.suffix] = b;
    page.set(key, entry);
  }

  const out: CompanionPair[] = [];
  for (const page of byPage.values()) {
    for (const entry of page.values()) {
      for (const [onSuffix, offSuffix] of SUFFIX_PAIRS) {
        const on = entry[onSuffix];
        const off = entry[offSuffix];
        if (!on || !off) continue;
        out.push({
          base: splitSuffix(on.label)!.base,
          page: on.page,
          pageName: on.pageName,
          on,
          off,
        });
        break;
      }
    }
  }

  return out.sort((a, b) => a.page - b.page || a.base.localeCompare(b.base));
}

/**
 * Module ids that mean "a utility device somebody turns on before a service and
 * off after it" — projectors, televisions, smart plugs and bulbs, lighting.
 *
 * This is what decides which pairs the import dialog TICKS. It used to be a list
 * of one site's Companion page names, which is meaningless on anybody else's
 * install and made the dialog's defaults a coincidence. What a button DRIVES is
 * in the export on every install.
 *
 * A trailing `*` matches a family: MA Lighting ships several modules
 * (`malighting-msc`, `malighting-grandma3`, …) and they are all the same answer.
 *
 * Getting this wrong is cheap in one direction only: an un-ticked pair is still
 * offered and one click away, while a wrongly ticked one is a cue somebody can
 * say by accident. Anything not listed here is offered unticked.
 */
export const UTILITY_MODULES: readonly string[] = [
  "generic-pjlink",
  "vizio-smartcast",
  "tplink-kasasmartplug",
  "tplink-kasasmartbulb",
  "malighting-*",
  // Recorders. A deck or a stream encoder is setup gear in exactly the sense
  // this list means — somebody starts it before a service and stops it after —
  // and the START/STOP pair that drives one is the reason it is here.
  "bmd-hyperdeck",
  "magewell-ultrastream",
];

/** Does this module id name a utility device? Supports the trailing `*`. */
export function isUtilityModule(moduleId: string): boolean {
  const id = moduleId.trim().toLowerCase();
  if (!id) return false;
  return UTILITY_MODULES.some((m) =>
    m.endsWith("*") ? id.startsWith(m.slice(0, -1)) : id === m,
  );
}

/**
 * Is this pair ticked by default in the import dialog?
 *
 * EITHER half is enough. A pair whose OFF button is a Companion macro with no
 * connection of its own is still the same projector, and requiring both would
 * silently untick it.
 */
export function isSuggestedPair(pair: CompanionPair): boolean {
  return [...pair.on.drives, ...pair.off.drives].some(isUtilityModule);
}

/**
 * The cue names for a whole offer — every pair and every single button — with
 * the collisions among them page-qualified. PURE.
 *
 * A plain slug of the label is not unique, and this is not hypothetical: the
 * real Companion this was built against has "Conf TVs ON" on the main
 * auditorium's page and again on the second auditorium's, driving different
 * televisions. Two cues cannot share a name — the second would be refused on
 * import and one room would quietly have no cue — so a name used by more than
 * one offer is prefixed with the page.
 *
 * ONE counting pass over the UNION of the pairs and the singles, and that is
 * the whole reason this is one function rather than two. Counted per family, a
 * lone "House Lights ON" on one page and a "House Lights ON"/"House Lights
 * OFF" pair on another are each unique within their own family and BOTH end up
 * called `house_lights_on` — the same collision the page prefix exists to stop,
 * arrived at across the two lists instead of within one.
 *
 * Counted as the names the import would actually create, not as bases: a pair
 * becomes `<base>_on` and `<base>_off`, a single becomes its own slug. That is
 * what makes the cross-family case a collision and keeps a pair called
 * `projectors` from being page-qualified by a single button labelled
 * "Projectors", which collides with neither half.
 *
 * If qualifying by page still leaves a collision, a number goes before the
 * qualified name. This also keeps a button's trailing direction word available
 * for togglePairSlug to strip when the button is imported as a toggle.
 */
export interface CueSlugs {
  /** A pair's base name, keyed by the pair itself. The halves add `_on`/`_off`. */
  pairs: Map<CompanionPair, string>;
  /** A single button's whole cue name, keyed `<page>:<row>:<col>`. */
  buttons: Map<string, string>;
}

export function cueSlugs(
  pairs: readonly CompanionPair[],
  singles: readonly CompanionButton[],
): CueSlugs {
  /** One offer, reduced to the names it would claim and how to qualify them. */
  interface Offer {
    key: CompanionPair | string;
    base: string;
    suffixes: string[];
    pageName: string;
  }

  const offers: Offer[] = [];
  for (const p of pairs) {
    const base = slugForCue(p.base);
    offers.push({
      key: p,
      base,
      suffixes: base ? ["_on", "_off"] : [],
      pageName: p.pageName,
    });
  }
  for (const b of singles) {
    const base = slugForCue(b.label);
    offers.push({
      key: `${b.page}:${b.row}:${b.col}`,
      base,
      suffixes: base ? [""] : [],
      pageName: b.pageName,
    });
  }

  const counts = new Map<string, number>();
  for (const offer of offers) {
    for (const suffix of offer.suffixes) {
      const name = offer.base + suffix;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }

  const proposed = offers.map((offer) => {
    const clashes = offer.suffixes.some((suffix) => (counts.get(offer.base + suffix) ?? 0) > 1);
    const page = slugForCue(offer.pageName);
    return { ...offer, preferred: clashes && page ? `${page}_${offer.base}` : offer.base, clashes };
  });
  // Keep plain names first, then resolve page-qualified ties in offer order.
  proposed.sort((a, b) => Number(a.clashes) - Number(b.clashes));
  const reserved = new Set(proposed.flatMap(({ preferred, suffixes }) => suffixes.map((s) => preferred + s)));
  const used = new Set<string>();
  const out: CueSlugs = { pairs: new Map(), buttons: new Map() };
  for (const { key, preferred, suffixes } of proposed) {
    const unique = firstFree(preferred, (candidate) => suffixes.some((suffix) => {
      const name = candidate + suffix;
      return used.has(name) || (candidate !== preferred && reserved.has(name));
    }), (base, n) => `${n}_${base}`);
    for (const suffix of suffixes) used.add(unique + suffix);
    if (typeof key === "string") out.buttons.set(key, unique);
    else out.pairs.set(key, unique);
  }
  return out;
}

/**
 * The labelled buttons that are NOT half of an ON/OFF pair.
 *
 * The pairs are offered as switches and their halves must not also be offered as
 * one-shot scripts — a `projectors_on` cue that is both is two objects in Home
 * Assistant fighting over one button. A button with no label is left out
 * entirely: `slugForCue("")` is "", and a cue called nothing cannot be called.
 */
export function singleButtons(
  buttons: readonly CompanionButton[],
  pairs: readonly CompanionPair[],
): CompanionButton[] {
  const paired = new Set<string>();
  for (const p of pairs) {
    for (const half of [p.on, p.off]) paired.add(`${half.page}:${half.row}:${half.col}`);
  }
  return buttons.filter((b) => b.label !== "" && !paired.has(`${b.page}:${b.row}:${b.col}`));
}

/** Which half of an ON/OFF pair a button is, in the NAMES the import writes —
 *  a Startup/Shutdown or START/STOP pair is still named `_on`/`_off`. */
export type PairHalf = "on" | "off";

/** The cue the import would create for one button. */
export interface ImportedCue {
  /** Its name, or "" when the import would not offer this button at all. */
  slug: string;
  /** The pair it belongs to, or null for a single button. */
  pair: { base: string; half: PairHalf } | null;
}

/**
 * The cue the import would create for EVERY button in an export, keyed
 * `<page>:<row>:<col>`.
 *
 * One place asking the question the import already answers — the pairs, the
 * page disambiguation, the `_on`/`_off` suffix — so that reconciling a button
 * whose label changed can work out the name the import would give it now
 * without a second copy of any of those rules. companion-reconcile.ts is the
 * other caller.
 */
export function importedCues(buttons: readonly CompanionButton[]): Map<string, ImportedCue> {
  const key = (b: CompanionButton): string => `${b.page}:${b.row}:${b.col}`;
  const out = new Map<string, ImportedCue>();

  const pairs = findPairs(buttons);
  const singles = singleButtons(buttons, pairs);
  const slugs = cueSlugs(pairs, singles);
  for (const p of pairs) {
    const base = slugs.pairs.get(p) ?? "";
    for (const [half, button] of [["on", p.on], ["off", p.off]] as const) {
      out.set(key(button), {
        slug: base ? `${base}_${half}` : "",
        pair: base ? { base, half } : null,
      });
    }
  }

  for (const b of singles) {
    out.set(key(b), { slug: slugs.buttons.get(key(b)) ?? "", pair: null });
  }

  return out;
}

/**
 * Every cue name the import COULD have produced for a button with this label on
 * a page with this name.
 *
 * Used to decide whether a cue was named after its button or by hand: a
 * hand-named cue is never renamed when the button is relabelled, and the only
 * evidence either way is whether the current name is one of these.
 *
 * Several, not one, because two of the import's decisions cannot be recovered
 * afterwards. Whether a slug needed its page name in front of it depended on the
 * whole export at the time, and a pair is named from its shared BASE with an
 * `_on`/`_off` suffix — so "Rig Startup" is `rig_on`, not `rig_startup`. Both
 * spellings, with and without the page, count as named after the button. When
 * both halves press one toggle button, either half uses the toggle's base.
 */
export function importedCueNames(label: string, pageName: string, toggleHalf?: PairHalf): string[] {
  const page = slugForCue(pageName);
  const out = new Set<string>();
  const add = (slug: string): void => {
    if (!slug) return;
    out.add(slug);
    if (page) out.add(`${page}_${slug}`);
  };

  const slug = slugForCue(label);
  if (toggleHalf) {
    const base = togglePairSlug(slug, label);
    if (base) add(`${base}_${toggleHalf}`);
    return [...out];
  }

  add(slug);
  const split = splitSuffix(label);
  if (split) {
    const half: PairHalf = SUFFIX_PAIRS.some(([on]) => on === split.suffix) ? "on" : "off";
    add(`${slugForCue(split.base)}_${half}`);
  }
  return [...out];
}

/**
 * What Companion accepts as a CUSTOM VARIABLE name.
 *
 * Letters, digits, `_`, `-` and `.`, which is Companion's own rule for the name
 * inside `$(custom:…)`. Bounded in length because the name is pasted into a URL
 * path (`/api/custom-variable/<name>/value`). Dot-only names are also refused
 * so a variable name stays a path component.
 *
 * Lives here rather than beside the cue that binds one, because this is the
 * module that knows what Companion's document says. cue-pairs.ts validates a
 * binding with it and companion-api.ts refuses to fetch a name it rejects.
 */
const COMPANION_VARIABLE_RE = /^(?!\.+$)[A-Za-z0-9_.-]{1,100}$/;

/** Is this a name Companion could have as a custom variable? */
export function isCompanionVariableName(name: string): boolean {
  return COMPANION_VARIABLE_RE.test(name.trim());
}

/**
 * What Companion accepts as a CONNECTION LABEL — the name in `$(Booth-Light:power_state)`.
 *
 * Narrower than a variable name: Companion sanitises a connection label to
 * letters, digits, `_` and `-`, with no dot. Capped for the same reason the
 * variable name is — it is pasted into a URL path.
 */
const COMPANION_LABEL_RE = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * Where a cue's state is read from: Companion's own CUSTOM variables, or the
 * variables a MODULE publishes for one of its connections.
 *
 * Companion answers the two at different URLs —
 * `/api/custom-variable/<name>/value` and `/api/variable/<label>/<name>/value`
 * — and a binding names which it means. See parseVariableRef.
 */
export type VariableRef =
  | { kind: "custom"; name: string }
  | { kind: "module"; label: string; name: string };

/**
 * A binding string as the rule stores it, split into which variable it names.
 *
 * Three spellings, and the bare one is the reason the other two exist:
 *
 *   `custom:projectors_state`        a custom variable, said explicitly
 *   `Booth-Overhead-Light:power_state` a MODULE variable on that connection
 *   `projectors_state`               a custom variable — every binding written
 *                                    before module variables could be named,
 *                                    which must go on meaning what it meant
 *
 * `custom` wins over a connection that happens to be labelled "custom": the
 * prefix is Companion's own spelling for its custom variables, and a binding
 * that changed meaning because somebody named a connection is worse than one
 * that cannot reach a connection nobody should have called that.
 *
 * Returns null for anything neither half of which Companion could have, so a
 * caller can refuse it rather than build a URL that answers 404 forever.
 */
export function parseVariableRef(ref: string): VariableRef | null {
  const text = ref.trim();
  if (!text) return null;
  const colon = text.indexOf(":");
  if (colon === -1) {
    return isCompanionVariableName(text) ? { kind: "custom", name: text } : null;
  }
  const left = text.slice(0, colon);
  const right = text.slice(colon + 1);
  if (!isCompanionVariableName(right)) return null;
  if (left.toLowerCase() === "custom") return { kind: "custom", name: right };
  return COMPANION_LABEL_RE.test(left) ? { kind: "module", label: left, name: right } : null;
}

/** Is this a binding Companion could answer for — custom or module? */
export function isCompanionVariableRef(ref: string): boolean {
  return parseVariableRef(ref) !== null;
}

/**
 * The names of every custom variable in an export, sorted.
 *
 * `custom_variables` is a top-level object keyed by NAME, whose values carry the
 * description, the default and the sort order — none of which this app has any
 * use for. Only the keys are read.
 *
 * An export with no custom variables omits the key entirely on some builds, so
 * an absent map is an empty list and never an error. An array of
 * `{ name }` objects is read too, so a hand-built or future document does not
 * come back silently empty. The defensiveness is not hypothetical, but the
 * claim that used to be here — that the 5.0.3 document this was written against
 * had no `custom_variables` at all — was wrong: 5.0.3+9703's export carries the
 * key as an object of ten.
 *
 * Names Companion itself could not have are dropped: a key that is not a legal
 * variable name cannot be read back through the value API, and offering it in
 * the import dialog would bind a cue to a variable that answers 404 forever.
 */
export function customVariableNames(raw: unknown): string[] {
  const cv = rec(raw).custom_variables;
  const names = Array.isArray(cv)
    ? cv.map((entry) => str(rec(entry).name))
    : Object.keys(rec(cv));
  return [...new Set(names.map((n) => n.trim()).filter(isCompanionVariableName))].sort();
}
