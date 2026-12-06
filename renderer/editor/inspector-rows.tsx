// The inspector's form primitives.
//
// Shared by every per-type config editor, which is why they are their own file:
// the inspector is the largest remaining piece and these are the part of it that
// nothing else needs to know about.
//
// NumberInput here is the editor's fractional stepper, distinct from the themed
// NumberInput in components/ui — this one deals in 0..1 canvas fractions.

import * as React from "react";
import { useRef, useState, type ChangeEvent } from "react";
import {
  Switch,
  Input,
  Button,
  InfoHint,
  NumberInput as UiNumberInput,
  Select,
  SelectTrigger,
  SelectContent,
  SelectItem,
  SelectValue,
} from "../components/ui";
import { ChevronRightIcon } from "lucide-react";
import { invoke } from "../lib/api";
import { cn } from "../lib/cn";
import { defaultStyle } from "../main/layout-objects";
import { DEFAULT_READOUT_ALIGN, IDIOM_TYPES, READOUT_ALIGNED_TYPES } from "@main/types/readout-types";
import type { LayoutObjectConfig } from "@main/types/views";
import { ColorField } from "../components/ui/color-field";

/**
 * A group heading in the inspector.
 *
 * The panel was one flat column of thirty-odd rows: what the object shows, how
 * it looks, and where it sits, all at the same level and in no stated order.
 * Three headings — Content, Look, Place — answer "what am I looking at" before
 * you read a single control, and they are a component rather than a repeated
 * span so a fourth cannot arrive styled differently.
 */
export function Section({ label, className }: { label: string; className?: string }) {
  return (
    <span className={cn("text-caption2 font-semibold uppercase tracking-wider text-fg-muted mt-1", className)}>
      {label}
    </span>
  );
}

/**
 * The controls almost nobody touches, folded away.
 *
 * Which ones those are is not a guess: across a production install's layouts,
 * `background` is set on 29 objects and `fontSize`/`color`/`border` on 24-26,
 * while `lineClamp` is set on 3, `opacity` on 6 and `uppercase` on 7. The long
 * tail was taking the same space as the things every object needs.
 *
 * Folded, not removed — a control you cannot reach is worse than one you scroll
 * past, and these are exactly the fields somebody eventually needs on one
 * object out of forty.
 */
export function MoreControls({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={
          "flex items-center gap-1 self-start rounded text-caption2 text-fg-subtle " +
          "transition-colors hover:text-fg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        }
      >
        <ChevronRightIcon className={"size-3 transition-transform " + (open ? "rotate-90" : "")} />
        {open ? "Fewer options" : "More options"}
      </button>
      {open && <div className="flex flex-col gap-2.5">{children}</div>}
    </>
  );
}

/**
 * The words of a label that still read beside a control. A 96px label column
 * holds about this many characters at the inspector's label size, and a hint icon
 * takes two characters' worth of it.
 */
const LABEL_FITS = 16;

/**
 * Label beside control — until the label is too long for its column or the panel
 * is too narrow for both, and then label ABOVE control.
 *
 * A fixed 96px label in a 176px panel leaves 64px for the control, which is
 * narrower than a stepper field, so the row overflowed and the whole inspector
 * scrolled sideways. Stacking gives the control the full width instead, and the
 * controls wrap inside it, so nothing is ever cut off however far the panel is
 * dragged in. A long label ("When the feed is offline") stacks for the same reason
 * rather than truncating beside its control.
 *
 * A container query on the PANEL, not a media query: the inspector's width is
 * dragged, and the window's says nothing about it.
 */
export function Row({
  label,
  hint,
  description,
  stacked,
  children,
}: {
  label: string;
  hint?: string;
  /** A sentence under the control, in full, for what an operator must read before
   *  choosing and cannot be left behind an (i). */
  description?: React.ReactNode;
  /** Forces the label above the control. A label too long to sit beside it does
   *  this on its own. */
  stacked?: boolean;
  children: React.ReactNode;
}) {
  const above = stacked || label.length + (hint ? 2 : 0) > LABEL_FITS;
  const row = (
    <div
      className={cn(
        "flex gap-2 @max-[288px]/insp:flex-col @max-[288px]/insp:items-stretch @max-[288px]/insp:gap-1",
        above ? "flex-col items-stretch gap-1" : "items-center",
      )}
    >
      <span
        className={cn(
          "text-caption2 text-fg-muted flex items-center gap-1 @max-[288px]/insp:w-auto",
          above ? "w-auto" : "w-24 shrink-0",
        )}
      >
        <span className={above ? "" : "truncate"} title={label}>{label}</span>
        {hint && <InfoHint className="shrink-0">{hint}</InfoHint>}
      </span>
      <div className="flex-1 min-w-0 flex items-center gap-1 @max-[288px]/insp:flex-wrap">{children}</div>
    </div>
  );
  if (!description) return row;
  return (
    <div className="flex flex-col gap-1">
      {row}
      <span className="text-caption2 text-fg-subtle leading-snug">{description}</span>
    </div>
  );
}

/**
 * Horizontal and vertical alignment, as one 3x3 pad.
 *
 * Two rows of three lettered buttons — L C R and T M B — asked the operator to
 * read the result off two controls and hold the combination in their head. The
 * pad is the shape of the answer, which is how every design tool does it and
 * why it needs no label at all.
 */
export function AlignPad({
  h,
  v,
  onChange,
}: {
  h: "left" | "center" | "right";
  v: "top" | "middle" | "bottom";
  onChange: (next: { textAlign?: "left" | "center" | "right"; vAlign?: "top" | "middle" | "bottom" }) => void;
}) {
  const HS = ["left", "center", "right"] as const;
  const VS = ["top", "middle", "bottom"] as const;
  return (
    <div
      role="group"
      aria-label="Alignment"
      className="grid w-[4.5rem] grid-cols-3 gap-px overflow-hidden rounded-md border border-line-strong bg-line-strong"
    >
      {VS.map((vv) =>
        HS.map((hh) => {
          const on = h === hh && v === vv;
          return (
            <button
              key={`${vv}-${hh}`}
              type="button"
              aria-label={`Align ${vv} ${hh}`}
              aria-pressed={on}
              onClick={() => onChange({ textAlign: hh, vAlign: vv })}
              // cn(), not string concat: `bg-fill` and `bg-accent` are the same
              // Tailwind group, so concatenating both leaves which one wins to
              // stylesheet order — and the active cell rendered grey.
              className={cn(
                "flex h-5 items-center justify-center transition-colors",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
                on ? "bg-accent" : "bg-fill hover:bg-fill-hover",
              )}
            >
              {/* A bar showing where the text would sit, not a letter. */}
              <span className={cn("block h-0.5 w-2.5 rounded-full", on ? "bg-white" : "bg-fg-subtle")} />
            </button>
          );
        }),
      )}
    </div>
  );
}

// ── Declarative inspector rows ───────────────────────────────────────────────
// Thin label+control wrappers so each object's inspector block reads as a list
// of options and every control is laid out consistently. Bespoke controls
// (live-data selects, list editors) still use <Row> directly.
//
// Each helper names its control after its label (`aria-label`), because <Row>
// only sits the label NEXT to the control and joins the two with nothing. A
// control built directly from the ui primitives inside a <Row> has to pass its
// own `aria-label`; inspector-names.test.tsx mounts every object type's
// inspector (and the branches a default config does not draw) and fails on any
// control it reaches that is left without one.

/**
 * A switch: the label at the start of the row and the switch at the far end of it,
 * the label in the same size and colour as every other row's.
 *
 * The label is not held to the 96px column the other rows use. "Show what comes
 * next" and "Warn at (seconds left)" are the point of the row, and a switch has no
 * wide control to protect, so the label takes the room and wraps rather than
 * truncating.
 */
export function RowSwitch({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex min-h-7 items-center justify-between gap-2">
      <span className="text-caption2 text-fg-muted flex items-center gap-1 min-w-0">
        <span>{label}</span>
        {hint && <InfoHint className="shrink-0">{hint}</InfoHint>}
      </span>
      <Switch aria-label={label} checked={checked} onCheckedChange={onChange} />
    </div>
  );
}

export function RowText({ label, hint, value, placeholder, onChange }: { label: string; hint?: string; value: string; placeholder?: string; onChange: (v: string) => void }) {
  return (
    <Row label={label} hint={hint}>
      <Input aria-label={label} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} className="text-fg" />
    </Row>
  );
}

/** Image object config: a URL field (external https / existing) plus an upload
 *  button that stores a local file server-side and sets src to the returned URL —
 *  so the bytes never live in the layout JSON (which rides in stage:state). */
export function ImageConfig({ src, onChange }: { src: string; onChange: (v: string) => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // let the same file be re-picked later
    if (!file) return;
    setErr(null);
    setBusy(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result));
        r.onerror = () => reject(new Error("Couldn't read the file"));
        r.readAsDataURL(file);
      });
      const { url } = await invoke<{ url: string }>("layout:uploadImage", { dataUrl });
      onChange(url);
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : "Upload failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <RowText label="URL" value={src} placeholder="https://… or upload →" onChange={onChange} />
      <Row label="Upload">
        <div className="flex items-center gap-2 min-w-0">
          <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={onFile} />
          <Button variant="filled" size="small" onClick={() => fileRef.current?.click()} disabled={busy}>
            {busy ? "Uploading…" : "Choose image…"}
          </Button>
          {src.startsWith("/layout-images/") && <span className="text-caption2 text-green-10 shrink-0">uploaded ✓</span>}
          {err && <span className="text-caption2 text-red-11 truncate">{err}</span>}
        </div>
      </Row>
    </>
  );
}

/** `onUnset` and `placeholder` are NumberInput's: pass `onUnset` for a field
 *  where blank is a real setting, and `value: null` then shows the placeholder. */
export function RowNumber({ label, hint, value, step, min, max, suffix, onChange, onUnset, placeholder }: { label: string; hint?: string; value: number | null; step?: number; min?: number; max?: number; suffix?: string; onChange: (v: number) => void; onUnset?: () => void; placeholder?: string }) {
  // Straight to the themed field: the editor's own wrappers coerce a missing
  // value to 0, which is exactly what a blank-means-something field must not do.
  const shown = onUnset ? value : typeof value === "number" && Number.isFinite(value) ? value : 0;
  return (
    <Row label={label} hint={hint}>
      <UiNumberInput aria-label={label} value={shown} step={step ?? 0.01} min={min} max={max} suffix={suffix} onChange={onChange} onUnset={onUnset} placeholder={placeholder} />
    </Row>
  );
}

/**
 * A choice from a list of words, drawn by one rule so no widget decides it for
 * itself:
 *
 *  - up to four options whose words total TRACK_BESIDE characters or fewer: a
 *    track beside the label;
 *  - up to four whose words total TRACK_ABOVE or fewer: the same track on its own
 *    line under the label, because the words cannot fit beside it;
 *  - anything longer, or five or more options: a dropdown.
 *
 * Width decides where a track sits; it never decides between a track and a
 * dropdown for a short list. Counted in characters, not measured, so the same
 * options draw the same way on every machine and the test can say which they get.
 */
export const TRACK_BESIDE = 20;
export const TRACK_ABOVE = 30;
export const TRACK_MAX_OPTIONS = 4;

export function choiceLayout(options: readonly { label: string }[]): "beside" | "above" | "dropdown" {
  if (options.length > TRACK_MAX_OPTIONS) return "dropdown";
  const chars = options.reduce((n, o) => n + o.label.length, 0);
  if (chars <= TRACK_BESIDE) return "beside";
  return chars <= TRACK_ABOVE ? "above" : "dropdown";
}

export function RowToggle<T extends string>({
  label,
  hint,
  description,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  hint?: string;
  description?: React.ReactNode;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
  /** Inert for a moment the choice must not change (a write in flight), not a way
   *  to say the choice does not apply: a control that does not apply is not drawn. */
  disabled?: boolean;
}) {
  const layout = choiceLayout(options);
  if (layout === "dropdown") {
    return (
      <RowSelect
        label={label}
        hint={hint}
        description={description}
        value={String(value)}
        options={options.map((o) => ({ value: String(o.value), label: o.label }))}
        onChange={(v) => onChange(v as T)}
      />
    );
  }
  return (
    <Row label={label} hint={hint} description={description} stacked={layout === "above"}>
      <Segmented label={label} compact disabled={disabled} value={value} options={options} onChange={onChange} />
    </Row>
  );
}

/**
 * A two-or-three-way choice drawn as one control: a filled track, the chosen
 * segment raised on it. Full width, so it sits under a stacked label rather
 * than beside one. The layout editor's Video section uses it for Fit, as the
 * approved design draws it; RowToggle stays the inspector's usual toggle.
 */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
  compact,
}: {
  /** Names the group for assistive tech; the visible label is the caller's. */
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
  /** Every segment inert, for a moment the choice must not change. Marked with
   *  aria-disabled rather than the disabled attribute, so a segment that holds
   *  keyboard focus keeps it. */
  disabled?: boolean;
  /** The inspector's height: 22px segments, so a track sits on a 28px row. Left
   *  off, a segment is the taller one the other pages use. */
  compact?: boolean;
}) {
  return (
    <div role="group" aria-label={label} className={cn("flex w-full flex-wrap gap-0.5 rounded-lg bg-fill p-0.5", disabled && "opacity-50")}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          aria-disabled={disabled || undefined}
          onClick={() => {
            if (!disabled) onChange(o.value);
          }}
          className={cn(
            "flex-1 whitespace-nowrap rounded-md px-2 text-caption1 font-medium transition-colors",
            compact ? "h-[22px]" : "py-1",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
            value === o.value ? "bg-surface-raised text-fg shadow-[var(--su-shadow-1)]" : "text-fg-muted hover:text-fg",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A labeled dropdown row, for a long list of choices. */
export function RowSelect({ label, hint, description, value, options, onChange }: { label: string; hint?: string; description?: React.ReactNode; value: string; options: { value: string; label: string }[]; onChange: (v: string) => void }) {
  return (
    <Row label={label} hint={hint} description={description}>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-label={label} className="w-full"><SelectValue /></SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Row>
  );
}

/** Thin wrappers over the shared themed NumberInput, kept so existing call sites
 *  and PixelField do not change. */
export function NumberField({ value, onChange, step = 1, min, max, suffix, className, "aria-label": ariaLabel }: { value: number; onChange: (v: number) => void; step?: number; min?: number; max?: number; suffix?: string; className?: string; "aria-label"?: string }) {
  return <UiNumberInput aria-label={ariaLabel} value={Number.isFinite(value) ? value : 0} onChange={onChange} step={step} min={min} max={max} suffix={suffix} className={className} />;
}

/** Style-row number (fraction value). */
export function NumberInput({ value, onChange, step = 0.01, min, max, "aria-label": ariaLabel }: { value: number; onChange: (v: number) => void; step?: number; min?: number; max?: number; "aria-label"?: string }) {
  return <NumberField aria-label={ariaLabel} value={Number.isFinite(value) ? value : 0} onChange={onChange} step={step} min={min} max={max} />;
}

/** X/Y/W/H field shown as whole design-canvas pixels (stored as a 0..1 fraction). */
export function PixelField({ label, value, dim, onChange }: { label: string; value: number; dim: number; onChange: (frac: number) => void }) {
  return (
    <label className="flex items-center gap-2">
      <span className="text-caption2 text-fg-muted w-3.5 shrink-0">{label}</span>
      <NumberField
        aria-label={label}
        value={Math.round((Number.isFinite(value) ? value : 0) * dim)}
        step={1}
        min={0}
        max={dim}
        suffix="px"
        onChange={(v) => onChange(v / dim)}
      />
    </label>
  );
}

const WEIGHTS = [300, 400, 500, 600, 700, 800];

/**
 * Does this type set its own type size, or does the operator?
 *
 * Every type in IDIOM_TYPES renders through `Readout`, which works out its
 * caption, value and sub-line sizes from the BOX HEIGHT (`fitComposition`) and
 * hard-codes their weights. It never reads `style.fontSize` or
 * `style.fontWeight`, and `style.uppercase` reaches nothing either — the idiom
 * decides per composition whether a value is set in caps.
 *
 * The inspector wrote all three anyway, so an operator could change the number
 * on an attendance or SPL widget and watch nothing move. That is exactly the
 * control-that-does-nothing this repo refuses to ship, and it was reported as
 * one.
 *
 * HIDDEN rather than made to work. The auto-fit is the better behaviour and the
 * one being asked for elsewhere — a widget should fill its box — so the honest
 * fix is to stop offering a size for the widgets that already have the right
 * answer, and say why. Making `fontSize` a multiplier on the fit would have to
 * reach inside `fitComposition`, which also decides which LINES survive at a
 * given height: a multiplier below one would silently drop the caption, which is
 * a worse control than none.
 *
 * A predicate rather than an inline `IDIOM_TYPES.has(...)` because three places
 * ask the same question, and this file is where the rows that depend on it live.
 */
export function sizesTypeFromItsBox(t: LayoutObjectType): boolean {
  return IDIOM_TYPES.has(t);
}

/**
 * Does this type take its size, weight and alignment from settings of its own?
 *
 * Lyrics does: Size, Weight and Align are in its own section, and it reads none
 * of `style.fontSize`, `fontWeight`, `textAlign` or `uppercase`. Offering them
 * again under Look would be four controls that change nothing. It is not in
 * IDIOM_TYPES because that set also means "draws through Readout", which Lyrics
 * does not.
 */
export function setsOwnType(t: LayoutObjectType): boolean {
  return t === "lyrics";
}

/** The Look block's text rows: what an object may be offered to restyle its words. */
export type TextRow = "size" | "weight" | "color" | "align" | "uppercase";

const ALL_TEXT_ROWS: readonly TextRow[] = ["size", "weight", "color", "align", "uppercase"];

type QsysConfig = Extract<LayoutObjectConfig, { type: `qsys-${string}` }>;

/**
 * Which text rows reach what each Q-SYS object draws, read off a real page by changing
 * each setting on each object and comparing what was drawn. A row not listed changes
 * nothing: the object sets that property itself (a button's colour and weight, a
 * label's weight, the dB readout's colour), or draws no text (a meter bar), or is
 * centred by its own layout, so Align reaches none of them. A function of the config
 * where a mode decides: a meter's number form has text, its bar has none; a fader's
 * weight reaches only its dB readout; a strip's only the fader's.
 *
 * Exhaustive over the Q-SYS types, so a new one cannot be added without saying.
 */
const QSYS_TEXT_ROWS: { [T in QsysConfig["type"]]: (c: Extract<QsysConfig, { type: T }>) => readonly TextRow[] } = {
  // Size reaches the step buttons, and the dB readout unless Dense fixes it at 12 px.
  "qsys-fader": (c) => [...(c.steps || (c.showDb && c.density !== "dense") ? (["size"] as const) : []), ...(c.showDb ? (["weight"] as const) : [])],
  "qsys-meter": (c) => (c.form === "number" ? ["size", "weight", "color", "uppercase"] : []),
  "qsys-mute": () => ["size"],
  "qsys-button": () => ["size"],
  "qsys-switch": () => ["size", "color", "uppercase"],
  "qsys-presets": () => ["size"],
  "qsys-selector": () => ["size"],
  "qsys-label": () => ["size", "color", "uppercase"],
  // Dense fixes the name, readout and M at 12 and 13 px, so only the standard strip takes a size.
  "qsys-strip": (c) => [...(c.density === "dense" ? [] : (["size"] as const)), ...(c.gain ? (["weight"] as const) : []), "color", "uppercase"],
  "qsys-status": () => ["size", "weight", "color", "uppercase"],
};

/**
 * The one place that says which text rows an object is offered. A widget that sizes
 * itself from its box (a readout) has no size, weight or uppercase; Lyrics has its own
 * size, weight and align and takes only a colour; a Q-SYS object takes what it draws;
 * anything else takes all five.
 */
export function textRowsOf(c: LayoutObjectConfig): ReadonlySet<TextRow> {
  if (setsOwnType(c.type)) return new Set<TextRow>(["color"]);
  if (sizesTypeFromItsBox(c.type)) return new Set<TextRow>(["color", "align"]);
  if (c.type.startsWith("qsys-")) {
    const q = c as QsysConfig;
    return new Set((QSYS_TEXT_ROWS[q.type] as (c: QsysConfig) => readonly TextRow[])(q));
  }
  return new Set(ALL_TEXT_ROWS);
}

/**
 * The Look block's text rows (size, weight, colour, alignment) — or, for a widget that
 * sizes itself, the reason there are none.
 *
 * Its own component so the decision has ONE home and can be rendered on its own
 * in a test. The inspector proper needs a stack of live integration hooks to
 * mount at all, so a guard on "is the Font size row offered for an SPL meter"
 * would otherwise have had to read the source, and a guard that reads source is
 * how this repo has shipped thirteen vacuous ones.
 */
export function TextLookRows({
  config,
  style,
  canvasHeight,
  onStyle,
}: {
  config: LayoutObjectConfig;
  style: LayoutStyle;
  /** Design-px height of the canvas — font sizes are stored as a fraction of it. */
  canvasHeight: number;
  onStyle: (patch: Partial<LayoutStyle>) => void;
}) {
  const type = config.type;
  const rows = textRowsOf(config);
  // Fall back to THIS type's own default, not a blanket 0.05. An object whose
  // default differs (an embedded view starts at 0.016) otherwise reported a size
  // it was not rendering at, so the first nudge of the stepper jumped it to a
  // number it had never been.
  const px = Math.round((style.fontSize ?? defaultStyle(type).fontSize ?? 0.05) * canvasHeight * 10) / 10;
  return (
    <>
      {setsOwnType(type) && (
        <p className="text-caption2 text-fg-muted leading-snug">
          This widget sets its own type: Size, Weight and Align are under Lyrics above. Color below still applies.
        </p>
      )}
      {sizesTypeFromItsBox(type) && (
        <p className="text-caption2 text-fg-muted leading-snug">
          This widget sets its own type: it fits its caption, value and sub-line to the box, so make the object bigger
          to make the reading bigger. Color and alignment below still apply.
        </p>
      )}
      {rows.has("size") && (
        <RowNumber
          label="Font size"
          value={px}
          step={1}
          min={1}
          max={Math.round(0.5 * canvasHeight)}
          suffix="px"
          onChange={(v) => onStyle({ fontSize: v / canvasHeight })}
        />
      )}
      {rows.has("weight") && (
        <RowSelect
          label="Weight"
          value={String(style.fontWeight ?? 400)}
          options={WEIGHTS.map((w) => ({ value: String(w), label: String(w) }))}
          onChange={(v) => onStyle({ fontWeight: parseInt(v, 10) })}
        />
      )}
      {/* Text, so no opacity: a translucent word over a wall is not a softer word, it is a
          harder one to read. */}
      {rows.has("color") && (
        <Row label="Color"><ColorField label="Text color" allowAlpha={false} value={style.color ?? "#ffffff"} onChange={(v) => onStyle({ color: v })} /></Row>
      )}
      {/* One pad, not two rows of lettered buttons. What reads as active has to be the
          alignment the object will actually RENDER at, not a hard-coded guess: a readout
          with nothing stored aligns left, and lighting centre would say it is centred
          while it sits left — the first click would then appear to do nothing. */}
      {rows.has("align") && (
        <Row label="Align">
          <AlignPad
            h={style.textAlign ?? (READOUT_ALIGNED_TYPES.has(type) ? DEFAULT_READOUT_ALIGN : "center")}
            v={style.vAlign ?? "middle"}
            onChange={onStyle}
          />
        </Row>
      )}
    </>
  );
}

/**
 * Uppercase, which is what is left of the "more" drawer: elevation, opacity, padding,
 * text shadow and max lines are gone, not hidden — five ways to make a widget look
 * slightly wrong. The whole disclosure is withheld where the switch would do nothing
 * (a readout decides caps per composition inside its idiom): a "More options" that
 * opens onto nothing is worse than no disclosure.
 */
export function UppercaseOption({ config, style, onStyle }: { config: LayoutObjectConfig; style: LayoutStyle; onStyle: (patch: Partial<LayoutStyle>) => void }) {
  if (!textRowsOf(config).has("uppercase")) return null;
  return (
    <MoreControls>
      <RowSwitch label="Uppercase" checked={style.uppercase ?? false} onChange={(v) => onStyle({ uppercase: v })} />
    </MoreControls>
  );
}

// ── main editor ──────────────────────────────────────────────────────────────

