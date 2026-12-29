import { isRecord } from "@main/types/is-record";
import { choiceList, numberParamDefault, seedNumberDefaults } from "@main/services/automation-param-validation";
import type { ParamDef } from "@main/types/automation";
import type { OptionSources } from "./automation-option-sources";
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { PlusIcon, Trash2Icon } from "lucide-react";

import { InfoHint, Input, MultiSelect, NumberInput, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui";
import { CompanionPressFields } from "./companion-cues";
import type { Spec } from "./rule-editor-dialog";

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
    spec.optionsFrom && !source?.missingLabel && options.length > 0 && String(value ?? "").trim() !== "" && !offers(String(value))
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
        <NumberInput
          aria-label={spec.label}
          value={Number(value ?? numberParamDefault(spec))}
          min={spec.min}
          max={spec.max}
          onChange={(n) => onChange(n)}
          className={invalidClass("h-7 text-footnote", invalid)}
        />
        {fieldIssue}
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
        <Select value={current} onValueChange={onChange}>
          <SelectTrigger aria-label={spec.label} className={invalidClass("w-full", invalid)}><SelectValue /></SelectTrigger>
          <SelectContent>
            {!spec.default && <SelectItem value="">{spec.optional ? "(any)" : "Pick one…"}</SelectItem>}
            {options.map((o) => (
              <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
            ))}
            {current && !offers(current) && source?.missingLabel && (
              <SelectItem value={current}>{source.missingLabel(current)}</SelectItem>
            )}
          </SelectContent>
        </Select>
        {fieldIssue ?? (staleValue ? staleNote(staleValue) : notice)}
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
      </Row>
    );
  }

  return (
    <Row label={spec.label} hint={spec.help}>
      <Input
        aria-label={spec.label}
        value={String(value ?? "")}
        onChange={(e) => onChange(e.target.value)}
        className={invalidClass("h-7 text-footnote", invalid)}
      />
      {fieldIssue}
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
