// The rule editor, as a dialog over the rules list.
//
// A rule is edited in a MODAL, not by expanding its row: the editor is thirty
// fields tall, and expanding it in place pushed the rest of the list — and the
// search field's own results — off the screen. The list and the search field
// stay exactly where they are while one rule is edited.
//
// A PAIR IS ONE DIALOG. `cue-pairs.ts` says a pair is one thing — one switch in
// Home Assistant, one thing an operator turns on and off — so its dialog shows
// the settings that belong to the PAIR once (Home Assistant, allowed during a
// service, state variable, room), and a Turn on / Turn off control for the
// fields that genuinely differ between the two halves (cue name, what it says,
// which button it presses). Two stacked editors, which is what this replaced,
// asked the operator to know which of the two identical-looking forms owned
// each setting.
//
// The field components below are MOVED here from automation-section.tsx
// unchanged: the rules list still renders the collapsed row, and the editor is
// only ever mounted by this dialog, so the two files split along that line.

import { sameJson } from "@main/services/canonical-json";
import { errorMessage } from "@main/services/errors";
import { isRecord } from "@main/types/is-record";
import { CALL_TRIGGER_ID, calledCueName, encodeAliases, nextAliases, parseAliases } from "@main/services/cue-aliases";
import {
  choiceList,
  fieldsNeedAttention,
  numberParamDefault,
  ruleIssues,
  seedNumberDefaults,
  type RuleIssue,
  type StepSpecLookup,
} from "@main/services/automation-param-validation";
import {
  APP_STATE_FAMILIES,
  APP_STATE_SOURCES,
  appStateFamilyRef,
  appStateRef,
  appStateSourceDef,
  isAppStateRef,
  parseAppStateRef,
} from "@main/services/app-state-sources";
import {
  homeVisibilityParams,
  implicitStateBinding,
  isHiddenFromHome,
  stateBindingOf,
  stateBindingParams,
  STATE_ANY_OTHER,
  STATE_OFF_DEFAULT,
  STATE_ON_DEFAULT,
} from "@main/services/cue-pairs";
import type { InferredStateSource } from "@main/services/companion-state-source";
// The server's own shapes, imported rather than restated. Type-only, so nothing
// these modules reach at runtime is pulled into the settings bundle.
import type { CueStateRow } from "@main/services/cue-states";
import type { ParamDef, Rule } from "@main/types/automation";
import type { OptionSources } from "./automation-option-sources";
import {
  LEARN_MAX_ATTEMPTS,
  learnAgainParams,
  learningHint,
  parseCandidates,
  parseLearning,
} from "@main/services/companion-state-learn";
import { hasServiceGuard, SERVICE_GUARD_CONDITION_ID, withServiceGuard } from "@main/services/service-guard";
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { HandIcon, PlayIcon, PlusIcon, Trash2Icon } from "lucide-react";

import { invoke } from "../../lib/api";
import { logToServer } from "../../lib/client-log";
import { repointCueButtons, repointLogLines, type RepointResult } from "../../lib/console-cue-buttons";
import { UsedOn } from "./automation-chips";
import { CueRenameNotice, RepointRefusals } from "./cue-rename-notice";
import { fetchCueUsage, namesFor, screenNames, usesOf, type CueUsage } from "./cue-usage";
import {
  Button,
  confirm,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogRoot,
  DialogTitle,
  InfoHint,
  Input,
  MultiSelect,
  NOT_OFFERED,
  NumberInput,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
  Separator,
  Status,
  Switch,
  toast,
} from "../../components/ui";
import { CompanionPressFields } from "./companion-cues";
import { homeEntity, homeImpact, impactQuestion, makeAutomatic, makeManual, setAside, type SetAside } from "./rule-conversion";
import { NOT_PICKED_TRIGGERS, PickerField } from "./automation-picker";
import { logFailure } from "../../lib/report-failure";

// ── Registry shapes (functions are stripped server-side) ──────────────────────

/**
 * One definition as `GET /api/automation/registry` sends it — every data field
 * of a TriggerDef, ConditionDef or ActionDef, with `didFire`/`holds`/`run`
 * dropped on the way out.
 *
 * `params` is the SERVER's own {@link ParamDef}, not a copy of it. A local copy
 * here widened one field — `optionsFrom`, a closed union of nine literals on
 * the server — to bare `string`, and that widening is the whole reason a
 * condition could declare `optionsFrom: "service-types"` with nothing in the
 * renderer answering it: the select offered "Pick one…" and nothing else, and
 * no compiler and no test could say so. Keyed off the real union,
 * automation-option-sources.ts cannot compile until every source is answered.
 */
export interface Spec {
  id: string;
  label: string;
  params: ParamDef[];
  help?: string;
}
export interface Registry {
  triggers: (Spec & { channel: string })[];
  conditions: Spec[];
  actions: Spec[];
  /** The cue names the app ships, which no rule may take. Optional: a server
   *  older than the page answers without it, and the server refuses a clash at
   *  Create either way. */
  reservedCueNames?: string[];
}

/** A registry, as a `StepSpecLookup` — the shape ruleIssues needs, over the
 *  SAME arrays every Select here already reads. Exported so the layout
 *  editor's Button inspector (a single action, not a whole rule) can
 *  build the same lookup without a second copy of this three-way switch. */
export function specLookupFor(registry: Registry): StepSpecLookup {
  return (kind, id) => {
    const list = kind === "trigger" ? registry.triggers : kind === "condition" ? registry.conditions : registry.actions;
    const spec = list.find((s) => s.id === id);
    return spec ? { label: spec.label, params: spec.params } : null;
  };
}

/**
 * One ON/OFF pair as the rules list shows it: ONE row, holding both halves.
 *
 * `name` is the words the pair is called — a switch in Home Assistant is called
 * this, and so is the row.
 */
export interface PairRowData {
  base: string;
  name: string;
  onName: string;
  offName: string;
  hidden: boolean;
  /** GET /api/automation/rules answers every rule with its issues, pair
   *  halves included — `Rule` alone undersold what the caller actually has,
   *  which is how PairRow went a whole release never showing a pair's own
   *  Needs setup badge. */
  on: Rule & { issues: RuleIssue[] };
  off: Rule & { issues: RuleIssue[] };
}

// ── Shared row helpers, matching the layout inspector's shape ─────────────────

export function Row({
  label,
  hint,
  plain,
  children,
}: {
  label: string;
  hint?: string;
  /** A div, not a label. A label hands a press on any of its blank space to its
   *  first button, which for a row holding a whole picker panel is the button
   *  that closes the panel. */
  plain?: boolean;
  children: React.ReactNode;
}) {
  const Tag = plain ? "div" : "label";
  return (
    <Tag className={"flex gap-3 py-1 " + (plain ? "items-start" : "items-center")}>
      <span className={"w-36 shrink-0 text-caption1 text-fg-muted " + (plain ? "pt-1" : "")}>
        {label}
        {hint ? <InfoHint>{hint}</InfoHint> : null}
      </span>
      <span className="min-w-0 flex-1">{children}</span>
    </Tag>
  );
}

const NO_NAMES: ReadonlySet<string> = new Set();

/** The saved JSON object as editable rows. Malformed config yields no rows rather
 *  than throwing — the operator can then just add them. */
function parseRows(value: string | number | undefined): [string, string][] {
  try {
    const parsed: unknown = JSON.parse(String(value ?? "") || "{}");
    if (!isRecord(parsed)) return [];
    return Object.entries(parsed).map(([k, v]) => [k, String(v ?? "")] as [string, string]);
  } catch {
    return [];
  }
}

/** The message under a field that needs setup — a shared shape so every
 *  ParamField variant renders it identically. */
function FieldIssue({ message }: { message: string }) {
  return (
    <span role="alert" className="flex items-start gap-1 pt-0.5 text-caption2 text-danger-11">
      {message}
    </span>
  );
}

/** A field's className with the danger-toned border a validation issue adds —
 *  every control below shares this exact treatment. */
function invalidClass(base: string, invalid: boolean | undefined): string {
  return invalid ? `${base} border-danger-9` : base;
}

/** Where a KeyValueField says it is holding rows back (two with the same key), so
 *  the dialog around it can refuse to save. A host without one still gets the
 *  flag on the row, and keeps the last value that could be saved. */
export const HeldRowsContext = createContext<((field: string, held: boolean) => void) | null>(null);

/** How many fields under a host are holding rows back, and the `report` its
 *  HeldRowsContext provider hands them. */
export function useHeldRows(): { held: number; report: (field: string, held: boolean) => void } {
  const [fields, setFields] = useState<ReadonlySet<string>>(() => new Set());
  const report = useCallback((field: string, held: boolean) => {
    setFields((prev) => {
      if (prev.has(field) === held) return prev;
      const next = new Set(prev);
      if (held) next.add(field);
      else next.delete(field);
      return next;
    });
  }, []);
  return { held: fields.size, report };
}

/** The trimmed keys that more than one row holds: what the server, which trims
 *  keys, would read as one row. */
function repeatedKeys(rows: [string, string][]): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const [k] of rows) {
    const key = k.trim();
    if (key === "") continue;
    if (seen.has(key)) repeated.add(key);
    seen.add(key);
  }
  return repeated;
}

/**
 * A two-column table stored as a JSON object string.
 *
 * Exists for values that must be typed EXACTLY as some other system spells them —
 * a Dante channel name may carry a numeric prefix or be renamed at will, so nothing
 * can generate it and nothing here validates it. The operator reads it off the
 * other system and types it; the point is that they can see what they typed.
 */
function KeyValueField({
  spec,
  value,
  onChange,
  issue,
  attempted,
}: {
  spec: ParamDef;
  value: string | number | undefined;
  onChange: (v: string) => void;
  /** From validateParams over the COMMITTED value — "Add at least one <row>"
   *  when there are none at all. Never "every row needs a key": a blank key
   *  can never reach the committed value (write() below filters one out
   *  before it calls onChange), so that specific message is computed here,
   *  live, against the rows still being typed — see the blankKey check. */
  issue?: string | null;
  /** Save has been pressed at least once. Nothing here shows red before that —
   *  a fresh row with a blank key is not a mistake yet, it is the operator
   *  about to type one. */
  attempted?: boolean;
}) {
  // The rows being edited live here rather than being derived from the saved
  // value, because a half-typed row cannot be represented in what gets saved: the
  // param is a JSON OBJECT, and an object has no key for a row whose key is still
  // blank. Deriving them meant "add row" created a row that was filtered out
  // before it could render, so the button appeared to do nothing.
  const [rows, setRows] = useState<[string, string][]>(() => parseRows(value));
  // What we last sent up, so an echo of our own write does not clobber a blank row
  // the operator is still filling in.
  const lastWritten = useRef<string | null>(null);
  const reportHeld = useContext(HeldRowsContext);
  const field = useId();

  useEffect(() => {
    const incoming = String(value ?? "");
    if (incoming === lastWritten.current) return;
    setRows(parseRows(value));
  }, [value]);

  const write = (next: [string, string][]) => {
    setRows(next);
    // Two rows with one key are one entry in an object: nothing is written until
    // they differ, so what is saved is never fewer rows than the screen shows.
    if (repeatedKeys(next).size > 0) return;
    // Blank keys are dropped on the way out only — they stay visible while typing.
    const json = JSON.stringify(Object.fromEntries(next.filter(([k]) => k.trim() !== "")));
    lastWritten.current = json;
    onChange(json);
  };

  // LIVE, against the rows still being typed — not against `value`, which
  // never carries a blank key at all (see the doc comment on `issue` above).
  // A repeated key is shown at once, not after Save: nothing is being written
  // while it stands, and the operator needs to know why.
  const blankKeyRow = attempted && rows.length > 0 && rows.some(([k]) => k.trim() === "");
  const repeated = repeatedKeys(rows);
  // From the rows, not from write(): a stored table can already collide once
  // trimmed ("01 Vox" and "01 Vox ").
  const held = repeated.size > 0;
  useEffect(() => {
    reportHeld?.(field, held);
    return () => reportHeld?.(field, false);
  }, [reportHeld, field, held]);
  const keyLabel = (spec.keyLabel ?? "key").toLowerCase();
  const rowIssue = held
    ? `Each row needs a different ${keyLabel}`
    : blankKeyRow ? `Every row needs a ${keyLabel} name` : attempted ? (issue ?? null) : null;

  return (
    <div className="flex flex-col gap-1.5 py-1">
      <span className="text-caption1 text-fg-muted">
        {spec.label}
        {spec.help ? <InfoHint>{spec.help}</InfoHint> : null}
      </span>
      <div className="flex flex-col gap-1">
        {rows.map(([k, v], i) => {
          const keyBad = (blankKeyRow && k.trim() === "") || repeated.has(k.trim());
          return (
            <div key={i} className="flex items-center gap-1.5">
              <Input
                value={k}
                onChange={(e) => write(rows.map((r, j) => (j === i ? [e.target.value, r[1]] : r)))}
                className={invalidClass("h-7 w-20 text-footnote", keyBad)}
                aria-label={spec.keyLabel ?? "Key"}
                aria-invalid={keyBad || undefined}
                placeholder={spec.keyLabel ?? "Key"}
              />
              <Input
                value={v}
                onChange={(e) => write(rows.map((r, j) => (j === i ? [r[0], e.target.value] : r)))}
                className="h-7 flex-1 text-footnote"
                aria-label={spec.valueLabel ?? "Value"}
                placeholder={spec.valueLabel ?? "Value"}
              />
              <button
                type="button"
                onClick={() => write(rows.filter((_, j) => j !== i))}
                className="touch-target rounded p-0.5 text-fg-subtle hover:text-warn-11"
                aria-label="Remove row"
              >
                <Trash2Icon className="size-3.5" />
              </button>
            </div>
          );
        })}
        <button
          type="button"
          onClick={() => write([...rows, ["", ""]])}
          className="inline-flex w-fit items-center gap-1 rounded px-1 py-0.5 text-caption2 text-fg-subtle hover:text-fg"
        >
          <PlusIcon className="size-3" /> row
        </button>
        {rowIssue && <FieldIssue message={rowIssue} />}
      </div>
    </div>
  );
}

/**
 * A multi-enum's next selection once its exclusive choice (Everyone) is honoured.
 * Ticking the exclusive value while others are held leaves only it; ticking
 * another while it is held drops it. The validator still refuses a stored
 * combination: this keeps the picker from making one.
 */
function withExclusiveChoice(next: string[], held: string[], exclusive: string | undefined): string[] {
  if (!exclusive || !next.includes(exclusive) || next.length < 2) return next;
  return held.includes(exclusive) ? next.filter((v) => v !== exclusive) : [exclusive];
}

/** Renders one param from its spec — the reason a new provider needs no UI work.
 *  Exported so the layout editor's Button inspector renders the SAME
 *  fields the rule editor does for the same action, rather than a second copy
 *  that could drift from it. */
export function ParamField({
  spec,
  value,
  onChange,
  optionSources,
  issue,
  attempted,
}: {
  spec: ParamDef;
  value: string | number | undefined;
  onChange: (v: string | number) => void;
  optionSources: OptionSources;
  /** This field's own message from validateParams, or null/undefined when it
   *  has none. Shown only once `attempted`. */
  issue?: string | null;
  /** Save has been pressed at least once — see RuleEditorDialog. Before that,
   *  a field left at its default is not a mistake yet. */
  attempted?: boolean;
}) {
  // `optionSources` is exhaustive over the closed set `optionsFrom` can name, so
  // a source with no answer is a compile error in automation-option-sources.ts
  // rather than an empty select the operator discovers on a Sunday.
  //
  // The `??` is still here, and not for that: the registry comes off the WIRE,
  // and a kiosk tab left open across an update is an old bundle talking to a new
  // server. A tenth source that server knows about is `undefined` here, and
  // reading `.options` off it would throw inside the render and take the whole
  // Automation section down — a blank page where the operator's rules were,
  // rather than one dropdown that is short.
  const source = spec.optionsFrom ? (optionSources[spec.optionsFrom] ?? null) : null;
  const options = source ? source.options : (spec.options ?? []);
  // WHY the list is short, when the source can say. Under the field, for any
  // source — a single-instance site whose ProPresenter is off got "Pick one…"
  // and nothing else, with nothing anywhere on screen saying the machine had not
  // answered. Renders nothing at all when the list is whole, which is normally.
  const notice = source?.notice ? (
    <span data-option-notice={spec.optionsFrom} className="block pt-0.5 text-caption2 text-amber-11">
      {source.notice}
    </span>
  ) : null;
  // A RUNTIME (optionsFrom) list answering without the stored value is never an
  // ISSUE (validateParams already knows this — see automation-param-validation.ts),
  // but it is still worth a word: `notice` above already covers a SHORT list, and
  // this covers a value that has fallen out of an otherwise-complete one — the
  // exact case Main.dc.html shows for the Command field. Static lists (no
  // optionsFrom) never hit this: a value not in a fixed list IS an issue there.
  const offers = (v: string): boolean => options.some((o) => o.value === v);
  const staleNote = (text: string) => <span className="block pt-0.5 text-caption2 text-amber-11">{text}</span>;
  const staleValue =
    spec.optionsFrom && options.length > 0 && String(value ?? "").trim() !== "" && !offers(String(value))
      ? "No longer offered by the target list: saved as it is. The target may be off."
      : null;
  const shown = attempted ? (issue ?? null) : null;
  const invalid = !!shown;
  const fieldIssue = shown ? <FieldIssue message={shown} /> : null;

  if (spec.type === "key-value") {
    return <KeyValueField spec={spec} value={value} onChange={onChange} issue={issue} attempted={attempted} />;
  }

  if (spec.type === "number") {
    return (
      <Row label={spec.label} hint={spec.help}>
        <>
          <NumberInput
            aria-label={spec.label}
            value={Number(value ?? numberParamDefault(spec))}
            min={spec.min}
            max={spec.max}
            onChange={(n) => onChange(n)}
            className={invalidClass("h-7 text-footnote", invalid)}
          />
          {fieldIssue}
        </>
      </Row>
    );
  }
  if (spec.type === "multi-enum") {
    // Stored as one comma-separated string, the shape every multi-enum reader
    // (a day-of-week condition, a plan-time trigger, a send's groups) splits. A
    // Select held ONE value here, so a rule could name one day, never two.
    const selected = choiceList(value);
    // Saved choices the list no longer has — a group deleted since the rule was
    // written. Kept in the value and said so, as the enum branch does.
    const stale = spec.optionsFrom && options.length > 0 && selected.some((v) => !offers(v));
    return (
      <Row label={spec.label} hint={spec.help}>
        <>
          <MultiSelect
            label={spec.label}
            options={options}
            selected={selected}
            // Options' order, unknown values last: the stored string does not
            // depend on the order the boxes were ticked in.
            onChange={(next) => {
              const kept = withExclusiveChoice(next, selected, spec.exclusiveChoice?.value);
              onChange(
                [...options.filter((o) => kept.includes(o.value)).map((o) => o.value), ...kept.filter((v) => !offers(v))].join(","),
              );
            }}
            // "All" would tick the exclusive choice beside everything else, or
            // mean "every group", which is not what Everyone is.
            allowAll={!spec.exclusiveChoice}
            placeholder={spec.optional ? "Any" : "Pick…"}
            className={invalidClass("w-full", invalid)}
          />
          {fieldIssue ?? (stale ? staleNote("A saved choice is no longer offered: kept as it is.") : notice)}
        </>
      </Row>
    );
  }
  if (spec.type === "enum") {
    // A blank with a `default` shows the default: it is what the action reads it
    // as, so the field is not displaying a choice the rule does not have.
    const current = String(value ?? "") || spec.default || "";
    return (
      <Row label={spec.label} hint={spec.help}>
        {/* A RUNTIME source can be empty or incomplete: a ProPresenter that is off
            offers no macros, and a RossTalk target deleted since the rule was
            written is gone from the list while the rule still names it. Select
            carries a stored value with no matching option as its own option
            rather than rendering blank — see missingValue in select.tsx. */}
        <>
          <Select value={current} onValueChange={onChange}>
            <SelectTrigger aria-label={spec.label} className={invalidClass("w-full", invalid)}><SelectValue /></SelectTrigger>
            <SelectContent>
              {!spec.default && <SelectItem value="">{spec.optional ? "(any)" : "Pick one…"}</SelectItem>}
              {options.map((o) => (
                <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          {fieldIssue ?? (staleValue ? staleNote(staleValue) : notice)}
        </>
      </Row>
    );
  }
  // A string param can still name a runtime source. It stays typeable on purpose:
  // the list only knows the plan that is loaded right now, and a rule is written
  // for every week — so picking is a convenience, not a constraint.
  if (spec.optionsFrom) {
    const listId = `opts-${spec.optionsFrom}`;
    // `list` only when there is something to suggest: an input bound to an empty
    // datalist draws a picker affordance in some browsers and opens on nothing.
    const hasList = options.length > 0;
    return (
      <Row label={spec.label} hint={spec.help}>
        <>
          <Input
            aria-label={spec.label}
            value={String(value ?? "")}
            list={hasList ? listId : undefined}
            onChange={(e) => onChange(e.target.value)}
            className={invalidClass("h-7 text-footnote", invalid)}
          />
          {hasList && (
            <datalist id={listId}>
              {options.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </datalist>
          )}
          {fieldIssue ?? notice}
        </>
      </Row>
    );
  }

  return (
    <Row label={spec.label} hint={spec.help}>
      <>
        <Input
          aria-label={spec.label}
          value={String(value ?? "")}
          onChange={(e) => onChange(e.target.value)}
          className={invalidClass("h-7 text-footnote", invalid)}
        />
        {fieldIssue}
      </>
    </Row>
  );
}

/**
 * Does this trigger/condition/action render its params through its OWN
 * picker instead of the generic ParamField loop? Exported and used at every
 * place that seeds a number default on pick, as well as by ActionParamsFields'
 * own render switch below, so the two can never drift the way they just did:
 * seedNumberDefaults ran unconditionally, including for companion.press,
 * whose picker (CompanionPressFields) reads `page > 0` as "a button is
 * chosen" — seeding `page` to its min of 1 before anything was picked made an
 * unconfigured button look configured to both the picker and validateParams
 * at once, so no "Needs setup" ever appeared and the rule would have pressed
 * whatever real button happened to sit at p1 r0 c0.
 *
 * companion.press is the only one today. A future custom picker for a
 * trigger or a condition goes here too, not into a second copy of this check.
 */
export function hasCustomParamsPicker(kind: "trigger" | "condition" | "action", id: string): boolean {
  return kind === "action" && id === "companion.press";
}

/** What to seed a step's params to the moment it is picked: every number
 *  default, or nothing at all for an id with its own picker (see
 *  hasCustomParamsPicker) — never both computed separately, which is how the
 *  two drifted apart the first time. Exported for the same reason
 *  hasCustomParamsPicker is: the layout editor's Button inspector
 *  seeds an action pick too, and must not grow its own copy of this check. */
export function seededParams(kind: "trigger" | "condition" | "action", id: string, specs: ParamDef[]): Record<string, string | number> {
  return hasCustomParamsPicker(kind, id) ? {} : seedNumberDefaults(specs);
}

/**
 * What an action's params look like below its Select: the companion.press
 * coordinate picker for that one action, or one ParamField per param
 * otherwise. Exported for the same reason ParamField is — the layout editor's
 * Button inspector renders this SAME choice, not a second copy that
 * could drift from it.
 */
export function ActionParamsFields({
  actionId,
  action,
  params,
  optionSources,
  onChange,
  issues,
  attempted,
}: {
  actionId: string;
  /** The registry's own spec for actionId, or null while the registry has not
   *  answered yet, or no longer lists a saved id. */
  action: Spec | null;
  params: Record<string, string | number>;
  optionSources: OptionSources;
  onChange: (params: Record<string, string | number>) => void;
  /** Keyed by param key. companion.press's picker does not read this — its own
   *  "button missing" pill already covers an unchosen button (see
   *  companion-cues.tsx), and an unchosen button's page/row/col are genuinely
   *  absent (see hasCustomParamsPicker: this id is never number-seeded), which
   *  is exactly what validateParams reads as "nothing picked" too. Seeding
   *  page to its min of 1 here — before this was excluded from seeding — made
   *  "p1 r0 c0" look chosen to both this picker and the validator at once. */
  issues?: Record<string, string>;
  attempted?: boolean;
}) {
  if (hasCustomParamsPicker("action", actionId)) {
    return <CompanionPressFields params={params} onChange={(patch) => onChange({ ...params, ...patch })} />;
  }
  return (
    <>
      {action?.params.map((p) => (
        <ParamField
          key={p.key}
          spec={p}
          value={params[p.key]}
          optionSources={optionSources}
          onChange={(v) => onChange({ ...params, [p.key]: v })}
          issue={issues?.[p.key]}
          attempted={attempted}
        />
      ))}
    </>
  );
}

/**
 * The names a cue used to answer to, each with a remove.
 *
 * Renders nothing when there are none, which is every cue nobody has renamed.
 * Removing one is an ordinary rule save — it goes through the same Save button
 * and the same server-side name check as any other edit — because a former name
 * is a live URL and dropping it is a decision, not a tidy-up.
 */
function FormerNamesField({
  params,
  onChange,
}: {
  params: Record<string, string | number>;
  onChange: (aliases: string) => void;
}) {
  const names = parseAliases(params);
  if (names.length === 0) return null;
  return (
    <Row
      label="Former names"
      hint="Names this command still answers to, kept when its Companion button was relabelled. Remove one and that URL stops resolving — re-paste the Home Assistant config first."
    >
      <span className="flex flex-wrap gap-1" data-cue-former-list={names.join(",")}>
        {names.map((name) => (
          <span
            key={name}
            className="inline-flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-caption1 text-fg-muted"
          >
            {name}
            <button
              type="button"
              aria-label={`Remove former name ${name}`}
              onClick={() => onChange(encodeAliases(names.filter((n) => n !== name)))}
            >
              <Trash2Icon className="size-3 text-fg-subtle" />
            </button>
          </span>
        ))}
      </span>
    </Row>
  );
}

/**
 * What a bound pair's device is actually doing, on the pair's row and in the
 * header of its dialog.
 *
 * Renders nothing at all for an unbound pair or a cue that is not half of one —
 * an "unknown" pill on every rule in the list would be noise nobody could act
 * on.
 */
export function CuePairState({ base, state }: { base: string; state: CueStateRow }) {
  // While settling, `commanded` is what the press asked for and is shown
  // instead of `state` — `state` may still be the pre-press reading for up to
  // eight seconds (see the settle window in main/services/cue-states.ts), and
  // it is never `unknown` because a press always commands `on` or `off`.
  const shown = state.settling ? state.commanded : state.state;
  const variant = shown === "on" ? "success" : shown === "off" ? "neutral" : "warning";
  const title = state.settling
    ? "Pressed just now; the device has not reported back yet"
    : state.reason
      ? `${state.variable}: ${state.reason}`
      : state.variable;
  return (
    <span
      className="flex min-w-0 items-center gap-1.5"
      // The pair, always, beside the word. `data-cue-state` alone is not enough
      // to see a pill that should not be there: a row that took its state off
      // the prototype chain rendered a dot with no word AND no state attribute,
      // so nothing could count it.
      data-cue-pair={base}
      data-cue-state={shown}
      // The reason on hover rather than on the row: it is a sentence, and the
      // row already carries the rule name and the summary. While settling it
      // is replaced with a note that the reading below it is stale.
      title={title}
    >
      <Status variant={variant}>{state.settling ? `${shown}…` : shown}</Status>
    </span>
  );
}

/**
 * The one switch over the `service.is-not-live` condition — see
 * service-guard.ts for what flipping it does to the condition list.
 *
 * Only for a cue: the condition, and the switch reading it, mean nothing on a
 * rule with any other trigger.
 */
function ServiceGuardField({
  allowed,
  onChange,
}: {
  allowed: boolean;
  onChange: (allowed: boolean) => void;
}) {
  return (
    <Row
      label="Allowed during a service"
      hint='Off: refused while a service is live or about to start (the imported default). On: fires whenever it is called.'
    >
      <Switch
        checked={allowed}
        onCheckedChange={onChange}
        aria-label="Allowed during a service"
      />
    </Row>
  );
}

/**
 * The one switch over `homeAssistant` — see cue-pairs.ts for what it stores.
 *
 * The sentence beside it names the entity that exists, because "hidden" and
 * "shown" on their own do not say what appears where: a pair is ONE switch in
 * Home Assistant and in Apple Home, not two buttons.
 */
function HomeVisibilityField({
  hidden,
  pairName,
  onChange,
}: {
  hidden: boolean;
  /** The words a switch for this pair is called, or null for a single cue. */
  pairName: string | null;
  onChange: (hidden: boolean) => void;
}) {
  const shownText =
    pairName === null
      ? "Shown as a button in Home Assistant and Apple Home."
      : `Shown. One switch, ${pairName}, in Home Assistant and Apple Home.`;
  return (
    <Row label="Home Assistant">
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2">
          <Switch
            checked={!hidden}
            onCheckedChange={(v) => onChange(!v)}
            aria-label="Shown in Home Assistant"
          />
          <span className="min-w-0 text-caption1 text-fg-muted" data-cue-home={hidden ? "hidden" : "shown"}>
            {hidden ? "Hidden. Voice only." : shownText}
          </span>
        </span>
        <span className="text-caption2 text-fg-subtle">
          Turn off to keep this command voice-only. It disappears from Home Assistant within a few
          seconds; automations there that refer to it stop working.
        </span>
      </span>
    </Row>
  );
}

/**
 * The stored form of an app source, with the two values it reports.
 *
 * Written out rather than left blank: blank means "the defaults", and a source
 * whose values are not `on`/`off` would then be compared against the wrong two
 * strings with the field on screen looking right — the same trap the inferred
 * Companion source has.
 */
function appBindingFor(ref: string): { variable: string; onValue: string; offValue: string } | null {
  const def = appStateSourceDef(ref);
  return def ? { variable: ref, onValue: def.onValue, offValue: def.offValue } : null;
}

/**
 * The state-binding fields. A PAIR'S, not a half's — a binding on a cue with no
 * partner reads a variable nothing ever shows, so the fields are not offered
 * there at all rather than offered and ignored.
 *
 * The variable is a SELECT of what Companion has, with a text field as well
 * whenever the export could not be read — otherwise an unreachable Companion
 * would mean an existing binding could not even be seen, let alone cleared.
 */
function CueStateFields({
  params,
  base,
  toggle,
  customVariables,
  inferred,
  onAction,
  appSources,
  pvpLayers,
  onChange,
}: {
  params: Record<string, string | number>;
  base: string;
  /** Both halves press the same Companion button. See isTogglePair. */
  toggle: boolean;
  customVariables: string[];
  /** Where this pair's own button says its device reports state, or null. */
  inferred: InferredStateSource | null;
  /** The ON half's action as it stands in the draft — what implies a binding. */
  onAction: Rule["action"];
  /** App state sources whose integration is set up, so there is something to read. */
  appSources: string[];
  /** Every layer ProVideoPlayer currently has, for the parameterised sources.
   *  Empty when PVP is not set up or has not been read yet. */
  pvpLayers: string[];
  onChange: (patch: Record<string, string>) => void;
}) {
  const binding = stateBindingOf(params);
  const variable = String(params.stateVariable ?? "");
  // What this pair's own action implies, when nothing is stored. The SAME
  // function the server binds with — a second copy of "a Record cue reads
  // app:reaper.recording" is how the editor and the switch come to disagree.
  const implicit = binding ? null : implicitStateBinding(onAction);
  /** What is being read, stored or implied. */
  const effective = binding?.variable ?? implicit?.variable ?? "";
  /** An app source needs no values: it reports exactly `on` and `off`. */
  const fromApp = isAppStateRef(effective);
  /** The source's own one-liner, or null when this is not an app source. */
  const appHint = appStateSourceDef(effective)?.hint ?? null;
  // What learning has found and how far it got. A pair whose connections the
  // verified table has no row for is probed by the reconcile and BOUND from
  // watching a press, so the field has something to say with nothing picked and
  // nothing inferred. See companion-state-learn.ts.
  const candidates = parseCandidates(params);
  const learning = parseLearning(params);
  const learnable = candidates.length > 0 || learning.stopped !== undefined;
  // A variable that is bound but no longer in Companion's export — renamed or
  // deleted — is still offered, so the select shows what the rule actually says.
  // The INFERRED one is offered too and labelled, because on a Companion with
  // no custom variables it is the only thing there is to pick.
  const options = [...new Set([...customVariables, ...(variable ? [variable] : [])])]
    .filter((name) => !isAppStateRef(name))
    .sort();
  // APP SOURCES FIRST. They are read from an integration this app is already
  // talking to, so there is nothing to build in Companion for them — and the
  // implied one has to be offered whatever the integration list says, or the
  // select would show a value that is not among its options.
  const appOffered = [...APP_STATE_SOURCES].flatMap(([id, def]) => {
    const ref = appStateRef(id);
    return appSources.includes(ref) || effective === ref ? [{ value: ref, text: def.label }] : [];
  });
  // THE PARAMETERISED SOURCES, one option per live layer per family. There is
  // no fixed list of them — `app:pvp.layer-hidden:<name>` is as many refs as
  // PVP has layers — so they are built from the layers PVP currently reports
  // rather than from the registry.
  //
  // A STORED ref whose layer is no longer live keeps an option of its own, for
  // the reason the Companion branch below keeps a renamed variable: a native
  // select cannot show a value with no option, so it would silently select
  // something else and the next save would write the substitute back. This is
  // the case a rename in PVP produces, and it is exactly when the operator needs
  // to see what the rule still says.
  const pvpOffered = [...APP_STATE_FAMILIES].flatMap(([family, def]) =>
    pvpLayers.map((name) => ({ value: appStateFamilyRef(family, name), text: def.label(name) })),
  );
  const effectiveFamily = parseAppStateRef(effective);
  if (effectiveFamily?.kind === "family" && !pvpOffered.some((o) => o.value === effective)) {
    pvpOffered.push({
      value: effective,
      text: `${effectiveFamily.def.label(effectiveFamily.param)} ${NOT_OFFERED}`,
    });
  }
  const offered = [
    ...appOffered,
    ...(inferred && !options.includes(inferred.variable)
      ? [{ value: inferred.variable, text: `${inferred.variable} (inferred)` }]
      : []),
    ...options.map((name) => ({
      value: name,
      text: name === inferred?.variable ? `${name} (inferred)` : name,
    })),
  ];

  /**
   * Write the whole binding, all three params, through the module that owns the
   * keys.
   *
   * The select used to patch `stateVariable` alone. Clearing it therefore left
   * `stateOnValue` and `stateOffValue` behind, so a pair unbound and later bound
   * to a different variable inherited the values typed for the old one — a
   * switch reporting on for a device that is off, with nothing on screen saying
   * where "POWER=ON" came from. The raw values are carried across rather than
   * `binding`'s: `binding` resolves a blank to the default, and writing "on"
   * and "off" out explicitly would turn a field the operator left alone into
   * one they had filled in.
   */
  const setVariable = (next: string) =>
    onChange(
      stateBindingParams(
        next.trim()
          ? // Picking the INFERRED variable brings its two values with it. A kasa
            // plug's `power_state` holds `On`, not `on`, and the comparison is
            // case-sensitive — chosen without them the pair reads unknown
            // forever, with the field on screen looking right.
            next.trim() === inferred?.variable
            ? inferred
            : // An APP source reports exactly two values and this app knows
              // which — written out, so the pair is not left comparing against
              // whatever was typed for the variable it used to read.
              appBindingFor(next.trim()) ?? {
                variable: next,
                onValue: String(params.stateOnValue ?? ""),
                offValue: String(params.stateOffValue ?? ""),
              }
          : null,
      ),
    );
  return (
    <>
      <Row
        label="State variable"
        hint={
          // An APP SOURCE first: there is nothing to set up for it, and the
          // Companion wording below would send an operator to build a custom
          // variable this pair will never read.
          //
          // Then the toggle case, which is the one where blank is not merely
          // "optimistic": the two halves press the same key, so an optimistic
          // switch reports the opposite of the truth every other press. Said on
          // the field, where the operator can fix it.
          appHint ??
          (inferred && !binding
            ? `This pair's button drives a device that reports its own state — ${inferred.variable}. Pick it and nothing has to be built in Companion.`
            : toggle && !binding
              ? "Both halves press the same button. Without a state variable, Home Assistant cannot know which way it went."
              : `A Companion custom variable your ON/OFF buttons set, or a module's own variable as <connection label>:<name>. The generated Home Assistant switch for "${base}" then reports what the device is doing instead of what it was asked to do. Blank leaves it optimistic.`)
        }
      >
        {offered.length + pvpOffered.length > 0 ? (
          // `effective`, not `variable`: an IMPLIED binding is shown as selected
          // even though nothing is stored, because it is what the switch really
          // reads. Choosing anything else — including "No state" — stores that
          // and the implication stops applying.
          <Select value={effective} onValueChange={setVariable}>
            <SelectTrigger className="w-full" aria-label="State variable">
              <SelectValue placeholder="No state" />
            </SelectTrigger>
            <SelectContent>
              {/* NOT offered while a binding is implied: there is nothing to
                  clear, so a "No state" that re-rendered as the app source
                  would be a control that visibly does nothing. */}
              {!implicit && <SelectItem value="">No state</SelectItem>}
              {offered.map((o) => (
                <SelectItem key={o.value} value={o.value}>{o.text}</SelectItem>
              ))}
              {/* GROUPED, unlike everything above: there is one pair of these
                  per PVP layer, so on a workspace with eight layers they are
                  sixteen of the list's options and would otherwise bury the
                  handful of fixed sources and the Companion variables. */}
              {pvpOffered.length > 0 && (
                <SelectGroup>
                  <SelectLabel>ProVideoPlayer layers</SelectLabel>
                  {pvpOffered.map((o) => (
                    <SelectItem key={o.value} value={o.value}>{o.text}</SelectItem>
                  ))}
                </SelectGroup>
              )}
            </SelectContent>
          </Select>
        ) : (
          // Companion could not be read and nothing is bound: a text field, so
          // the binding can still be typed. Letters, digits, _, - and . are
          // refused by the server otherwise, with the reason.
          <Input
            value={variable}
            onChange={(e) => setVariable(e.target.value)}
            placeholder="projectors_state"
            aria-label="State variable"
            className="h-7 text-footnote"
          />
        )}
      </Row>
      {/* LEARNING, as a VISIBLE line rather than a hover hint. Nothing in the
          verified table covers what this pair drives, so its state source is
          being learned from what moves when it is pressed — and a blank State
          variable with no explanation beside it reads as "this pair cannot
          report its state", which is the opposite of what is about to happen.
          A tooltip nobody hovers is not an explanation. */}
      {learnable && (
        <Row
          label="Learning"
          hint="Forget what was learned about this pair and probe its connections again on the next hourly pass. The binding above is left alone."
        >
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-caption1 text-fg-subtle">
              {learning.stopped === "gave-up"
                ? `Learning gave up after ${LEARN_MAX_ATTEMPTS} presses — nothing this pair drives moved in both directions. Pick a variable, or start again.`
                : learning.stopped === "bound"
                  ? "Learned from watching this pair being pressed."
                  : learningHint(candidates)}
            </span>
            {/* CLEARING A BINDING deliberately does NOT restart learning — an
                operator who unbound a pair on purpose would otherwise have it
                re-probed and re-bound within the hour — so this is the one
                control that starts it over. */}
            <Button
              type="button"
              variant="transparent"
              className="h-7 shrink-0 text-footnote"
              onClick={() => onChange(learnAgainParams())}
            >
              Learn again
            </Button>
          </span>
        </Row>
      )}
      {/* An app source reports exactly two values, which this app writes itself,
          so there is nothing here for an operator to set. Hidden rather than
          disabled: two fields that cannot change anything are two settings that
          read as ignored. */}
      {binding && !fromApp && (
        <>
          <Row label="Value meaning on" hint={`What the variable holds when it is on. Blank means "${STATE_ON_DEFAULT}".`}>
            <Input
              value={String(params.stateOnValue ?? "")}
              onChange={(e) => onChange({ stateOnValue: e.target.value })}
              placeholder={STATE_ON_DEFAULT}
              aria-label="Value meaning on"
              className="h-7 text-footnote"
            />
          </Row>
          {/* The `*` sentinel is named on the OFF field only, because that is
              the only field it is legal on — the server refuses it as the on
              value. A status variable with several answers (a recorder's
              transport, say) is bound by spelling out the on value and leaving
              the rest to `*`. */}
          <Row
            label="Value meaning off"
            hint={
              `What the variable holds when it is off. Blank means "${STATE_OFF_DEFAULT}"; ` +
              `"${STATE_ANY_OTHER}" means anything else — any value that is not the on value.`
            }
          >
            <Input
              value={String(params.stateOffValue ?? "")}
              onChange={(e) => onChange({ stateOffValue: e.target.value })}
              placeholder={STATE_OFF_DEFAULT}
              aria-label="Value meaning off"
              className="h-7 text-footnote"
            />
          </Row>
        </>
      )}
    </>
  );
}

// ── The editor body ───────────────────────────────────────────────────────────

/** The pair-level trigger params, rendered once by the dialog and not per half. */
const PAIR_PARAM_KEYS = ["homeAssistant", "room", "stateVariable", "stateOnValue", "stateOffValue"];

/**
 * One rule's fields, in the order they have always been in.
 *
 * `pairFieldsElsewhere` is the ONE difference between a half of a pair and any
 * other rule: the pair's own settings are rendered above this, once, so they do
 * not appear twice with the two copies free to disagree.
 */
export function RuleEditorBody({
  draft,
  setDraft,
  registry,
  optionSources,
  customVariables,
  appSources,
  pvpLayers,
  inferredSource,
  pairBase,
  pairIsToggle,
  pairFieldsElsewhere,
  issues,
  attempted,
  onMakeManual,
  onMakeAutomatic,
  leavingCue,
}: {
  draft: Rule;
  setDraft: (next: Rule) => void;
  registry: Registry;
  optionSources: OptionSources;
  customVariables: string[];
  /** App state sources whose integration is set up. See useConfiguredIntegrations. */
  appSources: string[];
  /** Every layer ProVideoPlayer currently has. See CueStateFields. */
  pvpLayers: string[];
  /** Where this rule's own Companion button says its device reports state. */
  inferredSource: InferredStateSource | null;
  /** The pair's base when this rule is its `_on` half, else null. */
  pairBase: string | null;
  /** This rule's pair presses one button both ways. See isTogglePair. */
  pairIsToggle: boolean;
  /** This is one half of a pair, whose shared settings are rendered above. */
  pairFieldsElsewhere: boolean;
  /** This HALF's own issues — validateParams over draft.trigger/conditions/action
   *  against the current registry. Computed by the dialog, which needs the same
   *  numbers for its footer. */
  issues: RuleIssue[];
  /** Save has been pressed at least once this session. Nothing below marks a
   *  field before that — see RuleEditorDialog.save. */
  attempted: boolean;
  /** Turn this automatic rule into a manual cue. Absent for a half of a pair,
   *  which is not either: the pair's editor is unchanged. */
  onMakeManual?: () => void;
  /** Turn this manual cue into an automatic rule. Absent for a half of a pair. */
  onMakeAutomatic?: () => void;
  /** The cue name this rule is being converted AWAY from, while the trigger is
   *  still to be picked. Null when it is not being converted. */
  leavingCue?: string | null;
}) {
  const trigger = registry.triggers.find((t) => t.id === draft.trigger.id) ?? null;
  const action = registry.actions.find((a) => a.id === draft.action.id) ?? null;
  const isCue = draft.trigger.id === CALL_TRIGGER_ID;
  const triggerIssues = Object.fromEntries(
    issues.filter((i) => i.step === "trigger").map((i) => [i.key, i.message]),
  );
  const actionIssues = Object.fromEntries(issues.filter((i) => i.step === "action").map((i) => [i.key, i.message]));
  const conditionIssues = (index: number): Record<string, string> =>
    Object.fromEntries(
      issues.filter((i) => i.step === "condition" && i.index === index).map((i) => [i.key, i.message]),
    );

  /**
   * A MANUAL CUE: a called cue that is not half of an ON/OFF pair. It runs only
   * when something calls it, so it has no When and no If to edit — one box says
   * so, with the button that turns it into an automatic rule. A pair's half keeps
   * the editor it has always had.
   */
  const manual = isCue && !pairFieldsElsewhere;
  /** The trigger is not chosen yet: an operator pressed Make it automatic. */
  const pickingTrigger = draft.trigger.id === "";

  const nameRow = (
    <Row label="Name">
      <Input
        value={draft.name}
        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
        className="h-7 text-footnote"
        aria-label="Rule name"
      />
    </Row>
  );
  const enabledRow = (
    <Row label={manual ? "On" : "Enabled"} hint="Off, the rule never runs — it is still called, and still logged as skipped.">
      <Switch
        checked={draft.enabled}
        onCheckedChange={(v) => setDraft({ ...draft, enabled: v })}
        aria-label="Rule enabled"
      />
    </Row>
  );

  /** The trigger's own fields. `aliases` is a list, not a string to type: it
   *  renders as one chip per former name with a remove — a text field over a
   *  comma-joined list of live URLs is a typo away from a switch in Home
   *  Assistant that stops resolving. The three `state*` params are rendered by
   *  CueStateFields, and only for a pair: three text fields on every cue that
   *  cannot use them would read as three settings that do nothing. On a half of a
   *  pair the pair's own params go with them. */
  const triggerFieldRows = trigger?.params
    .filter((p) => p.key !== "aliases" && !p.key.startsWith("state"))
    .filter((p) => !(pairFieldsElsewhere && PAIR_PARAM_KEYS.includes(p.key)))
    .map((p) =>
      // A half's name is what makes it half of a pair (`<base>_on`, `<base>_off`) and what a
      // Button stores the base of, so it is shown and not edited: a pair is not renamed from here.
      pairFieldsElsewhere && p.key === "name" ? (
        <Row key={p.key} label={p.label} hint="A pair is not renamed from here: its two names make it a pair.">
          <Input
            value={String(draft.trigger.params[p.key] ?? "")}
            readOnly
            aria-label={p.label}
            className="h-7 text-footnote"
          />
        </Row>
      ) : (
      <ParamField
        key={p.key}
        spec={p}
        value={draft.trigger.params[p.key]}
        optionSources={optionSources}
        onChange={(v) => setDraft({ ...draft, trigger: { ...draft.trigger, params: { ...draft.trigger.params, [p.key]: v } } })}
        issue={triggerIssues[p.key]}
        attempted={attempted}
      />
      ),
    );
  const formerNamesRow = isCue && (
    <FormerNamesField
      params={draft.trigger.params}
      onChange={(aliases) =>
        setDraft({ ...draft, trigger: { ...draft.trigger, params: { ...draft.trigger.params, aliases } } })
      }
    />
  );

  /** The single switch over `service.is-not-live`, for a cue only — the condition
   *  means nothing on a rule with any other trigger. A view on the condition, not
   *  a replacement for it: the condition is still in the list and still removable
   *  by hand. A pair's is above, over both halves at once. */
  const guardRow = isCue && !pairFieldsElsewhere && (
    <ServiceGuardField
      allowed={!hasServiceGuard(draft.conditions)}
      onChange={(allowed) => setDraft({ ...draft, conditions: withServiceGuard(draft.conditions, !allowed) })}
    />
  );
  const homeRow = isCue && !pairFieldsElsewhere && (
    <HomeVisibilityField
      hidden={isHiddenFromHome(draft.trigger.params)}
      pairName={null}
      onChange={(hidden) =>
        setDraft({
          ...draft,
          trigger: { ...draft.trigger, params: { ...draft.trigger.params, ...homeVisibilityParams(hidden) } },
        })
      }
    />
  );

  /** The conditions already on the rule, each with its fields and a remove. A
   *  manual cue's service guard is its switch above, so it is not repeated here. */
  const conditionRows = (skipGuard: boolean) =>
    draft.conditions.map((c, i) => {
      if (skipGuard && c.id === SERVICE_GUARD_CONDITION_ID) return null;
      const spec = registry.conditions.find((x) => x.id === c.id);
      return (
        <div key={`${c.id}-${i}`} className="rounded-md border border-line px-2 py-1">
          <div className="flex items-center gap-2">
            <span className="flex-1 text-caption1 text-fg">{spec?.label ?? c.id}</span>
            <Button
              variant="transparent"
              size="small"
              iconOnly
              aria-label="Remove condition"
              onClick={() => setDraft({ ...draft, conditions: draft.conditions.filter((_, j) => j !== i) })}
            >
              <Trash2Icon className="size-3.5 text-fg-subtle" />
            </Button>
          </div>
          {spec?.params.map((p) => (
            <ParamField
              key={p.key}
              spec={p}
              value={c.params[p.key]}
              optionSources={optionSources}
              onChange={(v) => {
                const next = [...draft.conditions];
                next[i] = { ...c, params: { ...c.params, [p.key]: v } };
                setDraft({ ...draft, conditions: next });
              }}
              issue={conditionIssues(i)[p.key]}
              attempted={attempted}
            />
          ))}
        </div>
      );
    });

  const actionRows = (
    <>
      <Row label="Action" plain>
        {/* Same staleness risk as the Trigger picker: an older release's rule can
            still name an action this registry no longer lists. */}
        <PickerField
          kind="action"
          defs={registry.actions}
          value={draft.action.id}
          placeholder="Pick an action…"
          ariaLabel="Action"
          onChange={(id) =>
            setDraft({
              ...draft,
              action: { id, params: seededParams("action", id, registry.actions.find((a) => a.id === id)?.params ?? []) },
            })
          }
        />
      </Row>
      {/* One action renders its own params: three coordinates are not something an
          operator can be expected to know, so companion.press gets a picker that
          fills them in. The fields stay visible and editable — the picker is a
          convenience over the same params, not a replacement for them, which is
          what keeps a button that is not in Companion's export reachable. */}
      <ActionParamsFields
        actionId={draft.action.id}
        action={action}
        params={draft.action.params}
        optionSources={optionSources}
        onChange={(params) => setDraft({ ...draft, action: { ...draft.action, params } })}
        issues={actionIssues}
        attempted={attempted}
      />
    </>
  );

  const cooldownRow = (
    <Row
      label="Cooldown"
      hint="Seconds before this rule may fire again. Stops a value that oscillates across a threshold firing repeatedly."
    >
      <NumberInput
        aria-label="Cooldown"
        value={draft.cooldownSec}
        min={0}
        max={86400}
        onChange={(n) => setDraft({ ...draft, cooldownSec: n })}
        className="h-7 text-footnote"
      />
    </Row>
  );
  const onceRow = (
    <Row label="Once per service" hint="Fire at most once per PCO service occurrence.">
      <Switch
        checked={draft.oncePerService}
        onCheckedChange={(v) => setDraft({ ...draft, oncePerService: v })}
        aria-label="Once per service"
      />
    </Row>
  );
  /** Only for a called cue: there is nothing to confirm to when a rule fires
   *  itself off a state change, and a switch that did nothing on every other rule
   *  would be worse than absent. */
  const askTwiceRow = isCue && (
    <Row
      label="Ask twice"
      hint="The first call is answered with a confirmation and does nothing. A second call within 30 seconds runs it."
    >
      <Switch
        checked={draft.confirmRequired === true}
        onCheckedChange={(v) => setDraft({ ...draft, confirmRequired: v })}
        aria-label="Ask twice before running"
      />
    </Row>
  );

  if (manual) {
    const others = draft.conditions.some((c) => c.id !== SERVICE_GUARD_CONDITION_ID);
    return (
      <div className="flex flex-col gap-1" data-manual-cue="">
        {nameRow}
        {enabledRow}
        <div className="my-1.5 flex items-center gap-3 rounded-[10px] border border-dashed border-line-strong px-3.5 py-3">
          <HandIcon className="size-[18px] shrink-0 text-accent-text" />
          <div className="min-w-0 flex-1">
            <div className="text-footnote font-semibold text-fg">Runs only when called</div>
            <div className="text-caption1 text-fg-muted">
              Its Run button, a console button, Home Assistant or voice. No When, no If.
            </div>
          </div>
          {onMakeAutomatic && (
            <Button variant="filled" size="small" className="shrink-0 border border-line-strong" onClick={onMakeAutomatic}>
              Make it automatic
            </Button>
          )}
        </div>
        {actionRows}
        {homeRow}
        {guardRow}
        {cooldownRow}

        <Separator />
        <span className="pt-1 text-caption2 font-semibold uppercase tracking-wider text-fg-muted">Command</span>
        {triggerFieldRows}
        {formerNamesRow}
        {onceRow}
        {askTwiceRow}
        {/* Conditions an older release (or the API) put on this cue besides the
            service guard. Shown so they can still be read and removed — a cue
            quietly refusing for a reason the editor does not mention is worse than
            a section — but not offered to add: the manual kind has no If. */}
        {others && (
          <>
            <Separator />
            <span className="pt-1 text-caption2 font-semibold uppercase tracking-wider text-fg-muted">Also only when</span>
            {conditionRows(true)}
          </>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      {nameRow}
      {enabledRow}

      <Separator />
      <div className="flex items-center justify-between gap-2 pt-1">
        <span className="text-caption2 font-semibold uppercase tracking-wider text-fg-muted">When</span>
        {onMakeManual && (
          <Button variant="filled" size="small" className="border border-line-strong" onClick={onMakeManual}>
            Make it manual
          </Button>
        )}
      </div>
      <Row label="Trigger" plain>
        {/* A rule saved under an older release can still name a trigger this
            version's registry no longer lists (a type renamed or retired) — the
            picker keeps that id visible rather than silently swapping the rule
            to whichever trigger the browser picks first.

            Called by name is offered only where it already is the trigger: an
            ON/OFF half is one, and the pair's editor is unchanged. Anywhere else
            a rule becomes a manual cue through Make it manual, which also gives
            it a cue name instead of leaving the field for somebody to fill in. */}
        <PickerField
          kind="trigger"
          defs={registry.triggers}
          value={draft.trigger.id}
          placeholder="Pick a trigger…"
          ariaLabel="Trigger"
          exclude={isCue ? undefined : NOT_PICKED_TRIGGERS}
          onChange={(id) =>
            setDraft({
              ...draft,
              trigger: { id, params: seededParams("trigger", id, registry.triggers.find((t) => t.id === id)?.params ?? []) },
            })
          }
        />
      </Row>
      {pickingTrigger && (
        <p role="status" data-picking-trigger="" className="rounded-lg bg-amber-3 px-3 py-2 text-caption1 text-amber-11">
          Pick a trigger to finish making this automatic.
          {leavingCue
            ? ` Saving removes the command ${leavingCue}: anything that calls it, a console button and Home Assistant included, stops finding it.`
            : ""}
          {onMakeManual ? " Make it manual puts it back." : ""}
        </p>
      )}
      {triggerFieldRows}
      {formerNamesRow}
      {isCue && pairBase !== null && !pairFieldsElsewhere && (
        <CueStateFields
          params={draft.trigger.params}
          base={pairBase}
          toggle={pairIsToggle}
          customVariables={customVariables}
          inferred={inferredSource}
          onAction={draft.action}
          appSources={appSources}
          pvpLayers={pvpLayers}
          onChange={(patch) =>
            setDraft({ ...draft, trigger: { ...draft.trigger, params: { ...draft.trigger.params, ...patch } } })
          }
        />
      )}

      <Separator />
      <span className="pt-1 text-caption2 font-semibold uppercase tracking-wider text-fg-muted">If</span>
      {guardRow}
      {homeRow}
      {draft.conditions.length === 0 && (
        <p className="text-caption1 text-fg-subtle">No conditions — the rule fires whenever its trigger does.</p>
      )}
      {conditionRows(false)}
      <Row label="Add condition" plain>
        {/* A transient picker: choosing appends the condition to
            `draft.conditions` and the field goes back to "Add…", never
            redisplaying a stored value — which is why its `value` is "". */}
        <PickerField
          kind="condition"
          defs={registry.conditions}
          value=""
          placeholder="Add…"
          ariaLabel="Add condition"
          onChange={(id) => {
            const params = seededParams("condition", id, registry.conditions.find((c) => c.id === id)?.params ?? []);
            setDraft({ ...draft, conditions: [...draft.conditions, { id, params }] });
          }}
        />
      </Row>

      <Separator />
      <span className="pt-1 text-caption2 font-semibold uppercase tracking-wider text-fg-muted">Then</span>
      {actionRows}

      <Separator />
      {cooldownRow}
      {onceRow}
      {askTwiceRow}
    </div>
  );
}

// ── The dialog ────────────────────────────────────────────────────────────────

/** What the dialog is editing: one rule, or both halves of one pair. */
export type RuleEditorTarget =
  | { kind: "rule"; rule: Rule }
  | { kind: "pair"; pair: PairRowData; toggle: boolean; cueState: CueStateRow | null };

/** The pair's state binding as the SERVER reads it: the ON half, then the OFF
 *  half as a fallback. A hand-edited rules file with the binding on the off
 *  side is a setting the server honours, so the dialog has to show it —
 *  `cuePairs` in main/services/cue-pairs.ts does exactly this. Save then writes
 *  it to the ON half and clears the OFF one, so the two can only disagree by
 *  hand. */
function pairStateParams(
  onParams: Record<string, string | number>,
  offParams: Record<string, string | number>,
): Record<string, string | number> {
  if (stateBindingOf(onParams) || !stateBindingOf(offParams)) return onParams;
  return {
    ...onParams,
    stateVariable: offParams.stateVariable ?? "",
    stateOnValue: offParams.stateOnValue ?? "",
    stateOffValue: offParams.stateOffValue ?? "",
  };
}

const roomOf = (params: Record<string, string | number>): string => String(params.room ?? "").trim();

/** One trigger or action, as a rule stores it. */
type RuleStep = Rule["trigger"];

const same = sameJson;

/**
 * One trigger or action as it should be SAVED, or null when this dialog changed
 * nothing about it.
 *
 * `live` is what the server holds now, as of this page's last read; `seed` is
 * what the drafts were built from when the dialog opened. Merging this dialog's
 * own changes onto `live` is what keeps a concurrent server write: the hourly
 * Companion reconcile rewrites a moved button's page/row/col and fingerprint,
 * and the learn pass writes what it found into the trigger's params — both into
 * fields nobody has on screen, and both lost if Save sent the whole step.
 */
function mergedStep(seed: RuleStep, draft: RuleStep, live: RuleStep): RuleStep | null {
  if (same(draft, seed)) return null;
  // A DIFFERENT trigger or action. Its params are a fresh set — the Select that
  // swaps one clears them — so merging the old ones in would carry settings over
  // from a step that is gone.
  if (draft.id !== seed.id) return draft;
  // A key the seed had and the draft does not is a RESET, not an edit — swapping
  // the action away and back clears its params. Merging onto the live step would
  // put the old values back, so the box would read 0 and the save would write 1.
  for (const key of Object.keys(seed.params)) if (!(key in draft.params)) return draft;
  const changed: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(draft.params)) {
    if (value !== seed.params[key]) changed[key] = value;
  }
  // The server's step is no longer the one this dialog seeded from: somebody
  // swapped the trigger or action out from under it, and there is nothing safe
  // to merge onto. This dialog's own view is then what gets written.
  const base = live.id === seed.id ? live.params : draft.params;
  return { id: draft.id, params: { ...base, ...changed } };
}

/**
 * What this dialog CHANGED, as a patch onto whatever the server holds now.
 *
 * automation-engine's updateRule is `Object.assign(r, patch)`, so a key this
 * patch omits keeps the server's own value. Sending the whole rule instead — as
 * this dialog did, and as the editor it replaced did with a `useResyncOn` in
 * front of it — means every field is written back as it was when the dialog
 * opened, however long ago that was.
 *
 * The case it costs: the hourly Companion reconcile finds a button that has
 * moved and writes new coordinates. The dialog has been open since before that
 * pass. The operator renames the rule, presses Save, and the old coordinates go
 * back — the cue presses the wrong button until the next hourly pass, with
 * nothing on screen having said so. companion-state-probe.ts requires the SERVER
 * to re-read immediately before a write "never from a snapshot … an operator may
 * have saved the rule in between"; this is the same requirement pointing the
 * other way.
 *
 * Every draft is a spread of its seed, so no key is ever dropped and iterating
 * the draft's own keys sees all of them.
 */
function changesOnly(seed: Rule, draft: Rule, live: Rule): Partial<Omit<Rule, "id">> {
  const patch: Partial<Omit<Rule, "id">> = {};
  if (draft.name !== seed.name) patch.name = draft.name;
  if (draft.enabled !== seed.enabled) patch.enabled = draft.enabled;
  if (draft.cooldownSec !== seed.cooldownSec) patch.cooldownSec = draft.cooldownSec;
  if (draft.oncePerService !== seed.oncePerService) patch.oncePerService = draft.oncePerService;
  if (draft.confirmRequired !== seed.confirmRequired) patch.confirmRequired = draft.confirmRequired;
  if (!same(draft.conditions, seed.conditions)) patch.conditions = draft.conditions;
  const trigger = mergedStep(seed.trigger, draft.trigger, live.trigger);
  if (trigger) patch.trigger = trigger;
  const action = mergedStep(seed.action, draft.action, live.action);
  if (action) patch.action = action;
  return patch;
}

/**
 * The rule editor, over the list.
 *
 * Mounted only while something is being edited, so the drafts are seeded on
 * open and thrown away on close — Escape, the overlay and Cancel are all the
 * same discard. A failed save keeps the dialog open with the drafts intact: the
 * server refuses a duplicate or malformed cue name with a 400, and a dialog
 * that closed on that would lose the change and report success.
 */
export function RuleEditorDialog({
  target,
  onClose,
  registry,
  optionSources,
  customVariables,
  appSources,
  pvpLayers,
  inferredFor,
  cueNamesTaken = NO_NAMES,
  usage,
  onChanged,
}: {
  target: RuleEditorTarget;
  onClose: () => void;
  registry: Registry;
  optionSources: OptionSources;
  customVariables: string[];
  appSources: string[];
  /** Every layer ProVideoPlayer currently has. See CueStateFields. */
  pvpLayers: string[];
  inferredFor: (rule: Rule) => InferredStateSource | null;
  /** Every cue name in use, with former names and the built-ins: what Make it
   *  manual must not derive a name equal to. */
  cueNamesTaken?: ReadonlySet<string>;
  /** Where each command is used (GET /api/cues/usage), by command name. Undefined until read; a rename then has nothing to follow. */
  usage?: CueUsage;
  onChanged: () => void;
}) {
  const qc = useQueryClient();
  const isPair = target.kind === "pair";
  const [onDraft, setOnDraft] = useState<Rule>(isPair ? target.pair.on : target.rule);
  const [offDraft, setOffDraft] = useState<Rule | null>(isPair ? target.pair.off : null);
  /**
   * Each half as this dialog last saw it on the server: the rule at open, then
   * what each save wrote. The difference between a draft and this is what the
   * operator changed — see `changesOnly` — and it is also "what does this save do
   * to the cue", so a cue an earlier save already renamed or removed is not
   * announced again.
   *
   * Moved only by this dialog's own saves, never by `target`: the dialog is keyed
   * `${kind}:${id}` upstream, which does NOT change when the rule's contents
   * change, and following `target` would reseed it on every server write,
   * throwing away the edit in progress. Left at open after a save that stays
   * open, a field edited A to B, saved, then back to A would read as unchanged,
   * and the server would keep B while the box read A.
   */
  const [seed, setSeed] = useState<{ on: Rule; off: Rule | null }>(() => ({
    on: isPair ? target.pair.on : target.rule,
    off: isPair ? target.pair.off : null,
  }));
  // The trigger the last conversion took out of the draft, so converting back
  // restores it as it was, edits and all. See rule-conversion.ts.
  const leftBehind = useRef<SetAside | null>(null);
  const convert = (to: (draft: Rule, seed: Rule, aside: SetAside | null) => Rule) => {
    const aside = leftBehind.current;
    leftBehind.current = setAside(onDraft);
    setOnDraft(to(onDraft, seed.on, aside));
  };
  const [half, setHalf] = useState<"on" | "off">("on");
  const [busy, setBusy] = useState(false);
  // Save has been pressed at least once this dialog session. Fields stay
  // unmarked before that — see ParamField/KeyValueField's `attempted` prop.
  const [attempted, setAttempted] = useState(false);
  // A PREVIOUS save this session found issues and the server saved this rule
  // turned off. Cleared only by a later save that finds none — see save()'s
  // "turn it back on" branch. Never set from anything the server did on its
  // own (a restore, a maintenance patch): those never touch this dialog.
  const [forcedOff, setForcedOff] = useState(false);

  // ── The Buttons that name this command ──────────────────────────────────────
  // `cueFrom` is the name as the server holds it NOW (the last save, not the
  // open), so a command renamed by a save the dialog stayed open over is not
  // announced as being renamed again. A pair is not renamed from here: a Button
  // stores the pair's base, which a half's name does not change on its own.
  const cueFrom = isPair ? "" : calledCueName(seed.on.trigger);
  const cueTo = isPair ? "" : calledCueName(onDraft.trigger);
  // The names a Button may hold for it: its own and its former names, the same set the
  // Used on chips use, so the dialog and the row never disagree about where it is used.
  const fromNames = isPair ? [] : namesFor({ rule: seed.on });
  const places = usesOf(usage, isPair ? namesFor({ pair: target.pair }) : fromNames);
  /** The name is being changed: Save will point each of `places` at the new one. */
  const renaming = cueFrom !== "" && cueTo !== "" && cueFrom !== cueTo;
  /** The command is being turned into an automatic rule: its Buttons will read Not set. */
  const leaving = cueFrom !== "" && onDraft.trigger.id !== CALL_TRIGGER_ID;
  // What a rename's repoints did, kept while the dialog stays open over a screen that refused.
  const [repointed, setRepointed] = useState<{
    from: string;
    to: string;
    results: RepointResult[];
    /** Set when where the command is used could not be read, so nothing was repointed. */
    readError?: string;
  } | null>(null);

  const lookup = useMemo(() => specLookupFor(registry), [registry]);
  // Recomputed on every keystroke, which is what "fields re-check live after
  // the first press" needs — this is a pure walk of a handful of params, not
  // a network call.
  // With the condition values the server refuses outright marked `refused`, so a
  // field says so before Save sends a write that would be refused whole.
  const onIssues = useMemo(() => ruleIssues(onDraft, lookup, { conditionValues: true }), [onDraft, lookup]);
  const offIssues = useMemo(
    () => (offDraft ? ruleIssues(offDraft, lookup, { conditionValues: true }) : []),
    [offDraft, lookup],
  );
  const totalIssues = onIssues.length + offIssues.length;
  // Fields Save cannot send as they stand, which it refuses rather than saving
  // the rule turned off: those, and a table with two rows under one key.
  const { held, report: reportHeld } = useHeldRows();
  const refused = held + [...onIssues, ...offIssues].filter((i) => i.refused).length;
  // Matches the save() gate exactly: a save only turns a half back on when
  // its OWN switch reads on. "All set. Save to turn it back on." is a lie for
  // a half whose switch is off — nothing is about to turn back on for it — so
  // the footer only promises that when at least one half actually would.
  const onWillReenable = forcedOff && onIssues.length === 0 && onDraft.enabled;
  const offWillReenable = forcedOff && offIssues.length === 0 && !!offDraft?.enabled;
  // Make it automatic leaves no trigger until one is picked, and a rule with none
  // never fires, so Save waits for one. A pair's halves have no such button.
  const pickingTrigger = !isPair && onDraft.trigger.id === "";
  const footer = pickingTrigger
    ? { text: "Pick a trigger to finish making this automatic.", danger: false }
    : !attempted
    ? null
    : refused > 0
      ? { text: `${fieldsNeedAttention(refused)}. Fix ${refused === 1 ? "it" : "them"} to save.`, danger: true }
    : totalIssues > 0
      ? { text: `${fieldsNeedAttention(totalIssues)}. Saved turned off: it runs once these are fixed.`, danger: true }
      : onWillReenable || offWillReenable
        ? { text: "All set. Save to turn it back on.", danger: false }
        : null;

  const offParams = offDraft?.trigger.params ?? {};
  const onParams = onDraft.trigger.params;
  const editingOff = half === "off" && offDraft !== null;
  const selected = editingOff ? offDraft! : onDraft;
  // Test runs the rule the server holds, so while the selected half differs from
  // it, Test would fire the old version at real equipment. It waits for a save.
  // A held table (see KeyValueField) is an unsaved edit the draft cannot carry.
  const unsavedTest = held > 0 || !sameJson(selected, editingOff ? seed.off : seed.on);
  const setSelected = (next: Rule) => (editingOff ? setOffDraft(next) : setOnDraft(next));

  // ── The pair's own settings, read as the server reads them ──────────────────
  // Each is the ON half's with the OFF half's as a FALLBACK, which is what
  // `cuePairs` and `cue-manifest` do: a rules file hand-edited so that only the
  // off cue carries the room, the binding or the hidden flag is a pair that
  // really does have it. Shown here as the pair's, and written to the ON half
  // on save.
  const pairHidden = isHiddenFromHome(onParams) || isHiddenFromHome(offParams);
  const pairRoom = roomOf(onParams) || roomOf(offParams);
  const stateParams = pairStateParams(onParams, offParams);
  // The SERVICE GUARD is the exception: it is a condition on each rule and the
  // engine evaluates each half against its own conditions — there is no
  // fallback for it to read. So the pair is "allowed during a service" only
  // when NEITHER half carries the condition, and the switch writes BOTH halves.
  // Written to the ON half alone it would leave the off cue refusing mid-service
  // with the switch on screen saying it was allowed.
  const pairAllowed = !hasServiceGuard(onDraft.conditions) && !hasServiceGuard(offDraft?.conditions ?? []);

  const title = isPair ? target.pair.name : onDraft.name;

  /**
   * A pair setting: written to the ON half, and CLEARED on the OFF one.
   *
   * SYMMETRIC WITH HOW IT IS READ. Each of the three settings above is the ON
   * half's value with the OFF half's as a fallback, so a write that touched only
   * the ON half left the old value sitting on the OFF half — the fallback read
   * it back on the very next render and the control snapped straight back to
   * where it was. Three settings were in that state (Home Assistant, Room, the
   * state binding); the fourth, the service guard, was already symmetric because
   * it has no fallback to read.
   *
   * A pair whose off cue carried `room: "Auditorium"` — which the 1.14 editor
   * allowed — could not have its Room cleared AT ALL. The state binding was
   * worse than stuck: choosing "No state" snapped back, and the save then wrote
   * the still-resolving off-half binding onto the on half, actively undoing the
   * clear the operator had asked for.
   *
   * The off half is touched only where it actually carries the key. Writing a
   * blank into every pair's off rule would rewrite half the rules file to say
   * nothing — the same rule `offHalfPatch` follows on save — and returning the
   * draft unchanged keeps this off the render path for the ordinary pair that
   * carries nothing on its off half.
   */
  function setPairParams(patch: Record<string, string>) {
    setOnDraft((d) => ({ ...d, trigger: { ...d.trigger, params: { ...d.trigger.params, ...patch } } }));
    setOffDraft((d) => {
      if (d === null) return d;
      const cleared: Record<string, string> = {};
      for (const key of Object.keys(patch)) {
        if (String(d.trigger.params[key] ?? "").trim() !== "") cleared[key] = "";
      }
      if (Object.keys(cleared).length === 0) return d;
      return { ...d, trigger: { ...d.trigger, params: { ...d.trigger.params, ...cleared } } };
    });
  }

  function setPairAllowed(allowed: boolean) {
    setOnDraft((d) => ({ ...d, conditions: withServiceGuard(d.conditions, !allowed) }));
    setOffDraft((d) => (d === null ? d : { ...d, conditions: withServiceGuard(d.conditions, !allowed) }));
  }

  /**
   * The ON half as it will be saved: its own fields, and the pair's settings
   * written out where the server looks for them.
   *
   * `stateParams` carries the three binding keys RAW rather than through
   * `stateBindingOf`, which resolves a blank to the default: writing "on" and
   * "off" out would turn two fields the operator left alone into two they had
   * filled in. A key is written only where the pair has something to say, so a
   * pair with no room and no hidden flag is saved without either.
   */
  function onHalfPatch(): Rule {
    if (!isPair) {
      if (!renaming) return onDraft;
      // A rename keeps the old name as a former name, so a URL, a Home Assistant call or a
      // Companion button still using it keeps working while its Buttons are pointed at the new one.
      const aliases = encodeAliases(nextAliases(parseAliases(onDraft.trigger.params), cueFrom, cueTo));
      return { ...onDraft, trigger: { ...onDraft.trigger, params: { ...onDraft.trigger.params, aliases } } };
    }
    return {
      ...onDraft,
      trigger: {
        ...onDraft.trigger,
        params: {
          ...stateParams,
          ...(pairHidden || "homeAssistant" in onParams ? homeVisibilityParams(pairHidden) : {}),
          ...(pairRoom || "room" in onParams ? { room: pairRoom } : {}),
        },
      },
    };
  }

  /** The OFF half as it will be saved: its own fields, and none of the pair's. */
  function offHalfPatch(off: Rule): Rule {
    const params = { ...off.trigger.params };
    for (const key of PAIR_PARAM_KEYS) {
      // Only where the off half actually carries one: writing a blank key into
      // every pair's off rule would rewrite half the rules file to say nothing.
      if (String(params[key] ?? "").trim() !== "") params[key] = "";
    }
    return { ...off, trigger: { ...off.trigger, params } };
  }

  async function save() {
    setAttempted(true);
    if (refused > 0) return;
    // What this save does to a cue's callers, asked BEFORE anything is written: a
    // cue that stops being one takes its URL, its console buttons and any Home
    // Assistant entity with it, and a rule that becomes a shown cue gives Home
    // Assistant an entity nobody has pasted.
    // Not asked for anything else — the editor has always saved a rename without
    // a word, and this is only the conversions' question.
    if (!isPair) {
      const impact = homeImpact(seed.on, onHalfPatch());
      if (impact && !(await confirm(impactQuestion(impact)))) return;
    }
    setBusy(true);
    // Which half is being written, so a refusal says which — the server's
    // message is about a cue name and does not say which of the two it came
    // from, and "that name is already taken" on a pair is half an answer.
    let writing = { id: onDraft.id, half: isPair ? "Turn on" : "" };
    try {
      // ON FIRST. It is where the pair's settings live, so a failure on the off
      // half leaves the pair's own settings saved rather than a rules file
      // where the off half claims settings the on half no longer has.
      // ONLY WHAT CHANGED, and merged onto what the server holds NOW. Both
      // halves are still written, and in this order, even when one of them has
      // nothing in it: the ordering is the guarantee, and an empty patch is a
      // no-op the server already handles.
      const liveOn = isPair ? target.pair.on : target.rule;
      const writtenOn = onHalfPatch();
      const onPatch = changesOnly(seed.on, writtenOn, liveOn);
      // A PREVIOUS save turned this off over issues that are now fixed, AND
      // the switch in front of the operator still reads on: ask for it back
      // on explicitly. Without this, the patch may carry no `enabled` key at
      // all — the operator never touched the switch, only the broken field —
      // and the rule would stay off forever, "fixed" and silent, which is the
      // one outcome docs/automation.md rules out. Gated on `onDraft.enabled`
      // because the operator may have turned the switch off themselves in the
      // same session (their explicit off must win), or never turned it on in
      // the first place (every automatic rule is created off) — either way this must
      // never override what the switch in front of them says.
      if (forcedOff && onIssues.length === 0 && onDraft.enabled) onPatch.enabled = true;
      // The SAME shape GET's list items carry — Rule & { issues } — not a
      // wrapper, so a script (or a future caller) reading the rule straight
      // off this response is not broken by this feature. See automation-routes.ts.
      const onResult = await invoke<Rule & { issues: RuleIssue[] }>("automation:updateRule", {
        id: onDraft.id,
        patch: onPatch,
      });
      // A pair's seed is its draft, not the patch: the patch also moves the pair's
      // settings off the OFF half, and a seed holding that would read as an edit.
      // Each half moves as soon as its own write lands, so an OFF half refused
      // below leaves the ON half's seed where the server now is. A single rule's
      // draft takes what was written with it (a rename's old name, now a former
      // name): a seed holding a key the draft lacks reads as a reset.
      setSeed((s) => ({ ...s, on: isPair ? onDraft : writtenOn }));
      if (!isPair) setOnDraft(writtenOn);
      let anyIssues = onResult.issues.length > 0;
      // The command is renamed. Now the Buttons that named it follow, through the
      // views API, one screen at a time. A screen that refuses is named in the
      // dialog, which stays open over it, and the command stays renamed.
      let refusedScreens = 0;
      if (renaming) {
        // Where it is used is read FRESH, now: the list the dialog drew is as old as the page, and
        // a Button added since would be left naming a command that has been renamed. If the read
        // fails nothing is repointed and the dialog says so, and the old name still works as a
        // former name.
        let fresh: ReturnType<typeof usesOf> | null = null;
        try {
          fresh = usesOf(await fetchCueUsage(qc), fromNames);
        } catch (e) {
          logToServer(
            "automation",
            `renamed ${cueFrom} to ${cueTo}, but could not read where it is used, so no button was repointed: ${errorMessage(e)}`,
          );
          setRepointed({ from: cueFrom, to: cueTo, results: [], readError: errorMessage(e) });
          refusedScreens = 1;
        }
        if (fresh && fresh.length > 0) {
          const results = await repointCueButtons(fresh, fromNames, cueTo);
          for (const line of repointLogLines(cueFrom, cueTo, results)) logToServer("automation", line);
          setRepointed({ from: cueFrom, to: cueTo, results });
          refusedScreens = results.filter((r) => !r.ok).length;
        }
      }
      if (offDraft && seed.off) {
        writing = { id: offDraft.id, half: "Turn off" };
        const liveOff = isPair ? target.pair.off : seed.off;
        const offPatch = changesOnly(seed.off, offHalfPatch(offDraft), liveOff);
        if (forcedOff && offIssues.length === 0 && offDraft.enabled) offPatch.enabled = true;
        const offResult = await invoke<Rule & { issues: RuleIssue[] }>("automation:updateRule", {
          id: offDraft.id,
          patch: offPatch,
        });
        setSeed((s) => ({ ...s, off: offDraft }));
        anyIssues = anyIssues || offResult.issues.length > 0;
      }
      // The server is authoritative on whether this saved clean — see
      // automation-routes.ts. Issues never refuse a save (the one refusal is a
      // bare "turn it on", caught below as a 409), so reaching here always
      // means something was written; the only question is whether it stayed
      // open, turned off, waiting to be fixed.
      if (anyIssues) setForcedOff(true);
      // Open over a refusal as well as over an issue, and with the saved name as the one now held.
      if (!anyIssues && refusedScreens === 0) onClose();
    } catch (e) {
      // Two distinct refusals land here: the server refuses a duplicate or
      // malformed cue name with a 400, and refuses a bare "turn it on" over a
      // rule that still has issues with a 409 — both read the same way, the
      // dialog stays open with both drafts intact rather than closing on
      // something that did not save.
      toast.error(writing.half ? `${writing.half}: ${errorMessage(e)}` : errorMessage(e));
      logFailure("automation", "save a rule", e, writing.id);
    } finally {
      setBusy(false);
      // Whatever happened. A pair whose ON half saved and whose OFF half was
      // refused really has changed, and a list still showing the old row is a
      // save the operator cannot see.
      onChanged();
    }
  }

  // Test and the row's Run are ONE server path (POST /api/automation/rules/:id/run).
  // The server is the authority on a confirm rule: it answers 428 and the dialog
  // asks, then sends the second call with `confirmed`. A disarmed engine answers
  // 409 and the reason is the toast.
  async function testFire() {
    const run = (confirmed: boolean) =>
      invoke<{ outcome: "fired" | "simulated" | "failed"; detail: string }>("automation:runRule", {
        id: selected.id,
        confirmed,
      });
    try {
      let r;
      try {
        r = await run(false);
      } catch (e) {
        if ((e as { status?: number }).status !== 428) throw e;
        const ok = await confirm({
          title: `Run ${selected.name}?`,
          message: "This rule is marked confirm before running.",
          confirmLabel: "Run it",
        });
        if (!ok) return;
        r = await run(true);
      }
      if (r.outcome === "failed") toast.error(`Test fire failed: ${r.detail}`);
      else if (r.outcome === "simulated") toast.success(`Test fire (simulated, nothing was sent): ${r.detail}`);
      else toast.success(`Test fire: ${r.detail}`);
    } catch (e) {
      toast.error(errorMessage(e));
      logFailure("automation", "test fire a rule", e, selected.id);
    }
  }

  async function remove() {
    // The screens whose Buttons press it, from the same read the Used on chips and the rename
    // notice use: a Button left naming a command that is gone does nothing.
    const screens = screenNames(places);
    const pressedOn = screens.length > 0 ? ` Buttons on ${screens.join(", ")} press it and stop working.` : "";
    // BOTH cue names in the question. A pair is two rules and two URLs, and
    // "Delete the projectors?" does not say that `projectors_off` goes with it.
    const ok = await confirm(
      isPair
        ? {
            title: `Delete ${target.pair.name}?`,
            message: `Deletes both commands, ${target.pair.onName} and ${target.pair.offName}. Anything calling either URL stops working.${pressedOn}`,
            confirmLabel: "Delete both",
            destructive: true,
          }
        : {
            title: `Delete ${onDraft.name}?`,
            // A cue's URL goes with it and a rule with any other trigger has
            // none — saying otherwise would tell an operator to go and update
            // a Home Assistant config that never mentioned this rule.
            message:
              onDraft.trigger.id === CALL_TRIGGER_ID
                ? `The command ${String(onDraft.trigger.params.name ?? "")} goes with it. Anything calling that URL stops working.${pressedOn}`
                : "The rule and everything set on it goes with it.",
            confirmLabel: "Delete",
            destructive: true,
          },
    );
    if (!ok) return;
    setBusy(true);
    // Which half is being deleted, so a failure says which. The server answers a
    // delete of an id it no longer has with the list, so a retry over a half
    // already gone is safe.
    let removing = { id: onDraft.id, half: isPair ? "Turn on" : "" };
    try {
      await invoke("automation:removeRule", { id: onDraft.id });
      if (offDraft) {
        removing = { id: offDraft.id, half: "Turn off" };
        await invoke("automation:removeRule", { id: offDraft.id });
      }
      onClose();
    } catch (e) {
      const survivor = isPair && removing.id === offDraft?.id ? ` ${target.pair.onName} was deleted; ${target.pair.offName} is still there.` : "";
      toast.error(`${removing.half ? `${removing.half}: ` : ""}${errorMessage(e)}${survivor}`);
      logFailure("automation", "remove a rule", e, removing.id);
    } finally {
      setBusy(false);
      // Whatever happened: a pair whose ON half is gone and whose OFF half failed
      // has changed, and the list has to show the half that is left.
      onChanged();
    }
  }

  const halfLabel = half === "on" ? "turn on" : "turn off";

  return (
    <DialogRoot
      open
      onOpenChange={(o) => {
        // Escape and the overlay are a DISCARD, the same as Cancel: the drafts
        // live in this component and go with it.
        if (!o) onClose();
      }}
    >
      {/* `max-h-[92vh]` with a COLUMN layout, not a body cap alone: the header
          and footer are about 160px together, so a body capped at 80vh of a
          700px window is a dialog taller than the window — and the dialog is
          centred, so what goes off the bottom is the footer and its Save.
          Driven at 1280x800 and 1280x700. */}
      <DialogContent
        className="flex max-h-[92vh] max-w-2xl flex-col"
        data-rule-editor={isPair ? target.pair.base : onDraft.id}
      >
        <DialogHeader>
          <div className="flex min-w-0 items-center gap-2 pr-8">
            <DialogTitle className="min-w-0 truncate">{title}</DialogTitle>
            {isPair && target.cueState && (
              <CuePairState base={target.pair.base} state={target.cueState} />
            )}
          </div>
          {isPair && (
            <p className="text-caption1 text-fg-subtle">
              {target.pair.onName} / {target.pair.offName}
            </p>
          )}
          {!isPair && onDraft.trigger.id === CALL_TRIGGER_ID && (
            <p className="text-caption1 text-fg-subtle" data-manual-kind="">Manual command</p>
          )}
          {/* The screens whose Buttons name this command: what a rename follows
              and what Make it automatic would leave reading Not set. */}
          {(isPair || seed.on.trigger.id === CALL_TRIGGER_ID) && <UsedOn uses={usage ? places : null} />}
        </DialogHeader>

        {/* The BODY scrolls, not the page behind it: the editor is taller than
            most windows, and a footer pushed off the bottom is a Save nobody
            can reach. Not unit-tested — jsdom loads no stylesheet and reports
            every offsetHeight as 0, so a max height and an overflow are not
            observable in it at all. Driven in a browser at 1280x800. */}
        <div className="min-h-0 max-h-[80vh] flex-1 overflow-y-auto pr-1">
          {isPair && (
            <div className="mb-3 flex flex-col gap-1 rounded-lg border border-line bg-surface p-3" data-pair-settings="">
              <span className="text-caption2 font-semibold uppercase tracking-wider text-fg-muted">
                This pair
              </span>
              <p className="pb-1 text-caption2 text-fg-subtle">
                One switch, both directions. These apply to the pair, not to one half of it.
              </p>
              <HomeVisibilityField
                hidden={pairHidden}
                pairName={target.pair.name}
                onChange={(hidden) => setPairParams(homeVisibilityParams(hidden))}
              />
              <ServiceGuardField allowed={pairAllowed} onChange={setPairAllowed} />
              <CueStateFields
                params={stateParams}
                base={target.pair.base}
                toggle={target.toggle}
                customVariables={customVariables}
                inferred={inferredFor(onDraft)}
                onAction={onDraft.action}
                appSources={appSources}
                pvpLayers={pvpLayers}
                onChange={setPairParams}
              />
              <Row label="Room" hint="Where the thing this pair drives is. Shown in the log; not used to route anything.">
                <Input
                  value={pairRoom}
                  onChange={(e) => setPairParams({ room: e.target.value })}
                  className="h-7 text-footnote"
                  aria-label="Room"
                />
              </Row>
            </div>
          )}

          {isPair && offDraft && (
            <div
              role="tablist"
              aria-label="Which half to edit"
              className="mb-3 flex gap-1 rounded-lg border border-line bg-field p-1"
            >
              {(["on", "off"] as const).map((which) => (
                <button
                  key={which}
                  type="button"
                  role="tab"
                  aria-selected={half === which}
                  onClick={() => setHalf(which)}
                  className={
                    "min-w-0 flex-1 truncate rounded-md px-2 py-1 text-footnote " +
                    (half === which ? "bg-surface font-medium text-fg shadow-sm" : "text-fg-muted hover:text-fg")
                  }
                >
                  {which === "on" ? "Turn on" : "Turn off"} · {which === "on" ? target.pair.onName : target.pair.offName}
                </button>
              ))}
            </div>
          )}

          <HeldRowsContext.Provider value={reportHeld}>
            <RuleEditorBody
              // One body per half. Keyed by the rule id so switching halves
              // remounts it — a field that kept the other half's uncommitted
              // KeyValueField rows would save them onto the wrong cue.
              key={selected.id}
              draft={selected}
              setDraft={(next) => setSelected(next)}
              registry={registry}
              optionSources={optionSources}
              customVariables={customVariables}
              appSources={appSources}
              pvpLayers={pvpLayers}
              inferredSource={inferredFor(selected)}
              pairBase={isPair ? target.pair.base : null}
              pairIsToggle={isPair ? target.toggle : false}
              pairFieldsElsewhere={isPair}
              issues={editingOff ? offIssues : onIssues}
              attempted={attempted}
              // A pair's halves are neither kind: its editor is unchanged.
              onMakeAutomatic={isPair ? undefined : () => convert(makeAutomatic)}
              onMakeManual={isPair ? undefined : () => convert((d, s, aside) => makeManual(d, s, cueNamesTaken, aside))}
              leavingCue={
                !isPair && seed.on.trigger.id === CALL_TRIGGER_ID && onDraft.trigger.id !== CALL_TRIGGER_ID
                  ? String(seed.on.trigger.params.name ?? "")
                  : null
              }
            />
          </HeldRowsContext.Provider>
        </div>

        {/* Outside the scrolling body, so a rename's consequences are on screen
            while the name field they follow from is edited, and a refusal is
            still there after Save. Nothing is drawn when no Button names the command. */}
        {(renaming || leaving || repointed) && (
          <div className="flex flex-col gap-2 pb-2">
            {renaming && <CueRenameNotice kind="rename" from={cueFrom} places={places} homeAssistant={homeEntity(seed.on) !== null} />}
            {leaving && <CueRenameNotice kind="automatic" places={places} homeAssistant={homeEntity(seed.on) !== null} />}
            {repointed && <RepointRefusals from={repointed.from} to={repointed.to} results={repointed.results} readError={repointed.readError} />}
          </div>
        )}

        <DialogFooter className="justify-between">
          <span className="flex shrink-0 items-center gap-2">
            <Button
              variant="transparent"
              size="small"
              onClick={() => void testFire()}
              aria-label="Test fire"
              disabled={unsavedTest}
              tooltip={unsavedTest ? "Save to test the changes" : undefined}
            >
              <PlayIcon className="size-3.5" /> {isPair ? `Test ${halfLabel}` : "Test"}
            </Button>
            <Button variant="transparent" size="small" aria-label="Delete rule" onClick={() => void remove()} disabled={busy}>
              <Trash2Icon className="size-3.5 text-red-10" /> Delete
            </Button>
          </span>
          {/* The count and its outcome, exactly as Main.dc.html shows: a
              danger-coloured "N fields need attention. Saved turned off…"
              after a save with issues, or a plain "All set. Save to turn it
              back on." once every field is fixed but the rule is still off
              from the last one. Blank before the first Save press. */}
          {footer && (
            <span
              className={footer.danger ? "flex-1 text-caption1 text-danger-11" : "flex-1 text-caption1 text-fg-muted"}
              role={footer.danger ? "alert" : undefined}
            >
              {footer.text}
            </span>
          )}
          <span className="flex shrink-0 items-center gap-2">
            <Button variant="transparent" size="small" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button variant="accent" size="small" onClick={() => void save()} disabled={busy || pickingTrigger}>
              {busy ? "Saving…" : "Save"}
            </Button>
          </span>
        </DialogFooter>
      </DialogContent>
    </DialogRoot>
  );
}
