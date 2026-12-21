import * as React from "react";
import { cn } from "../../lib/cn";

// ── Naming the control ────────────────────────────────────────────────────────
//
// FieldLabel is a <span>, so nothing tied a caption to the control beside it and a
// screen reader announced every Input, Switch, Select and NumberInput in a Field
// with no name. The Field closes that itself, because the controls cannot: Select
// draws a native <select> and forwards only aria-label from its trigger, NumberInput
// forwards only aria-label to its <input>, so an id or aria-labelledby handed down
// would be dropped on the way.
//
// After every render the Field looks at its own DOM and, when it holds exactly ONE
// form control and that control has no name of its own, points aria-labelledby (and
// aria-describedby) at its label and description. Only a form control: a button in
// the Field ("Refresh") is never renamed after the row, and a Field with two inputs
// names neither, since the one label cannot say which it means.

const CONTROLS =
  'input:not([type="hidden"]), select, textarea, [role="switch"], [role="checkbox"], [role="combobox"], [role="slider"], [role="spinbutton"], [role="group"], button[aria-labelledby]';

function nameControl(root: HTMLElement) {
  // A Field inside this one owns its own label and control.
  const own = (el: Element) => el.closest("[data-field]") === root;
  const label = Array.from(root.querySelectorAll<HTMLElement>("[data-field-label]")).find(own);
  if (!label) return;
  const controls = Array.from(root.querySelectorAll<HTMLElement>(CONTROLS)).filter(own);
  if (controls.length !== 1) return;
  const control = controls[0]!;
  // Its own name wins: a caller's aria-label, a <label for>, or a name already wired.
  const named =
    control.hasAttribute("aria-label") ||
    control.hasAttribute("aria-labelledby") ||
    ((control as HTMLInputElement).labels?.length ?? 0) > 0;
  if (named) return;
  control.setAttribute("aria-labelledby", label.id);
  const description = Array.from(root.querySelectorAll<HTMLElement>("[data-field-description]")).find(own);
  if (description && !control.hasAttribute("aria-describedby")) control.setAttribute("aria-describedby", description.id);
}

/** Props for a Field's root: marks it, and names its control after each render. */
function useNamedControl<T extends HTMLElement>(): React.RefObject<T | null> {
  const ref = React.useRef<T>(null);
  // No dependency list: a control that arrives or goes with the Field's children
  // must be seen, and the walk is a few querySelectors over one row.
  React.useLayoutEffect(() => {
    if (ref.current) nameControl(ref.current);
  });
  return ref;
}

// ── FieldSet ──────────────────────────────────────────────────────────────────

interface FieldSetProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Render without the card material — for a FieldSet nested inside another
   *  card (e.g. an integration row), so we never stack cards within cards. */
  flat?: boolean;
}

export function FieldSet({ className, flat, children, ...props }: FieldSetProps) {
  return (
    <div
      className={cn(
        "overflow-hidden",
        flat ? "" : "rounded-xl border border-line bg-surface shadow-[var(--su-shadow-1)]",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

// ── FieldGroup ────────────────────────────────────────────────────────────────

interface FieldGroupProps extends React.HTMLAttributes<HTMLDivElement> {}

export function FieldGroup({ className, children, ...props }: FieldGroupProps) {
  return (
    <div className={cn("divide-y divide-gray-a4", className)} {...props}>
      {children}
    </div>
  );
}

// ── Field ─────────────────────────────────────────────────────────────────────

interface FieldProps extends React.HTMLAttributes<HTMLDivElement> {
  orientation?: "horizontal" | "vertical";
}

export function Field({ className, orientation = "horizontal", children, ...props }: FieldProps) {
  const ref = useNamedControl<HTMLDivElement>();
  return (
    <div
      ref={ref}
      data-field=""
      className={cn(
        "flex px-4 py-3 bg-transparent",
        // Horizontal fields stack (label above control) on phones, go side-by-side at ≥sm.
        orientation === "horizontal" && "flex-col items-stretch gap-1.5 sm:flex-row sm:items-center sm:gap-3",
        orientation === "vertical" && "flex-col gap-1.5",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

// ── FieldContent ──────────────────────────────────────────────────────────────

interface FieldContentProps extends React.HTMLAttributes<HTMLDivElement> {}

export function FieldContent({ className, children, ...props }: FieldContentProps) {
  return (
    <div className={cn("flex flex-col flex-1 min-w-0", className)} {...props}>
      {children}
    </div>
  );
}

// ── FieldLabel ────────────────────────────────────────────────────────────────

interface FieldLabelProps extends React.HTMLAttributes<HTMLSpanElement> {}

export function FieldLabel({ className, children, id, ...props }: FieldLabelProps) {
  const own = React.useId();
  return (
    <span id={id ?? own} data-field-label="" className={cn("text-footnote font-medium text-fg leading-tight", className)} {...props}>
      {children}
    </span>
  );
}

// ── FieldDescription ──────────────────────────────────────────────────────────

interface FieldDescriptionProps extends React.HTMLAttributes<HTMLSpanElement> {}

export function FieldDescription({ className, children, id, ...props }: FieldDescriptionProps) {
  const own = React.useId();
  return (
    <span id={id ?? own} data-field-description="" className={cn("text-caption2 text-fg-subtle leading-tight mt-0.5", className)} {...props}>
      {children}
    </span>
  );
}

// ── StackedField ──────────────────────────────────────────────────────────────

interface StackedFieldProps {
  label: string;
  description?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}

/**
 * The label above its control, the control at full width, and the description
 * in full under it. For a narrow pane — the Video feeds editor, the layout
 * inspector — where a label-left row squeezes the label, the control or the
 * description into a column too narrow to read.
 */
export function StackedField({ label, description, className, children }: StackedFieldProps) {
  const ref = useNamedControl<HTMLDivElement>();
  return (
    <div ref={ref} data-field="" className={cn("flex flex-col gap-1.5", className)}>
      <FieldLabel>{label}</FieldLabel>
      {children}
      {description && <FieldDescription className="mt-0">{description}</FieldDescription>}
    </div>
  );
}
