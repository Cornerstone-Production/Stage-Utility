// The panel, groups and rows the export picker, the import review and the import report are
// drawn with, so the three read as one design (docs/moving-a-view.md).

import { useId, type ReactNode, type Ref } from "react";

import { Checkbox, groupState } from "../../components/ui";
import { cn } from "../../lib/cn";
import { plural } from "@main/services/plural";

const HEAD = "flex items-center gap-2.5 px-3 pb-1.5 text-caption1 font-semibold text-fg-muted";
const ROW = "flex w-full items-start gap-2.5 border-b border-line px-3 py-2 text-left text-footnote text-fg last:border-b-0";
const SUB = "block text-caption1 text-fg-muted [overflow-wrap:anywhere]";

/** "3 screens and 4 views", leaving out what there is none of; "nothing" when that is all. */
export function counts(of: readonly (readonly [number, string])[], join = " and "): string {
  return of.flatMap(([n, one]) => (n > 0 ? [plural(n, one)] : [])).join(join) || "nothing";
}

/** A panel under the page's buttons. `status` announces its title, and nothing else in it.
 *  While it is `busy` nothing in its body can be changed. */
export function Panel({ label, title, hint, status, busy, footer, children, ref }: {
  label: string;
  title: ReactNode;
  hint?: ReactNode;
  status?: boolean;
  busy?: boolean;
  footer: ReactNode;
  children: ReactNode;
  ref?: Ref<HTMLElement>;
}) {
  return (
    <section ref={ref} aria-label={label} className="mt-3 overflow-hidden rounded-xl border border-line-strong bg-surface">
      <header className="border-b border-line px-4 py-3">
        <h3 role={status ? "status" : undefined} className="text-callout font-semibold text-fg">{title}</h3>
        {hint && <p className="mt-0.5 text-caption1 text-fg-muted [overflow-wrap:anywhere]">{hint}</p>}
      </header>
      <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4 px-4 py-3.5">{children}</fieldset>
      {footer}
    </section>
  );
}

export function PanelFooter({ say, children }: { say?: ReactNode; children: ReactNode }) {
  return (
    <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-line bg-fill/40 px-4 py-3">
      {say && <span className="mr-auto text-caption1 text-fg-muted">{say}</span>}
      {children}
    </footer>
  );
}

/** The outlined box a group's rows are in. */
export function Rows({ danger, children }: { danger?: boolean; children: ReactNode }) {
  return <div className={cn("overflow-hidden rounded-lg border", danger ? "border-danger-9/40" : "border-line")}>{children}</div>;
}

export function Group({ title, danger, children }: { title: ReactNode; danger?: boolean; children: ReactNode }) {
  return (
    <div>
      <h4 className={HEAD}><span className="min-w-0 [overflow-wrap:anywhere]">{title}</span></h4>
      <Rows danger={danger}>{children}</Rows>
    </div>
  );
}

export function Row({ label, sub, tag, tone, action, onClick }: {
  label: ReactNode;
  sub?: ReactNode;
  tag?: string;
  /** The colour of `sub`: something to do, or something that failed. */
  tone?: "warn" | "danger";
  action?: string;
  onClick?: () => void;
}) {
  const inner = (
    <>
      <span className="min-w-0 flex-1">
        <span className="block [overflow-wrap:anywhere]">{label}</span>
        {sub && <span className={cn(SUB, tone === "warn" && "text-warn-11", tone === "danger" && "text-danger-11")}>{sub}</span>}
      </span>
      {tag && <span className="shrink-0 rounded-full border border-line-strong px-2 py-0.5 font-mono text-caption2 text-fg-muted">{tag}</span>}
      {action && <span className="shrink-0 text-caption1 text-accent">{action}</span>}
    </>
  );
  return onClick
    ? <button type="button" onClick={onClick} className={cn(ROW, "transition-colors hover:bg-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus")}>{inner}</button>
    : <div className={ROW}>{inner}</div>;
}

/** Rows under one tick for all of them. */
export function TickGroup({ name, ticked, total, onChange, right, children }: {
  name: ReactNode;
  ticked: number;
  total: number;
  onChange: (on: boolean) => void;
  right?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id}>
      <label className={cn(HEAD, "cursor-pointer")}>
        <Checkbox
          checked={groupState(ticked, total)}
          onCheckedChange={(on) => onChange(on === true)}
          aria-labelledby={id}
        />
        <span id={id} className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
        {right && <span className="ml-auto shrink-0 font-normal text-fg-muted">{right}</span>}
      </label>
      <Rows>{children}</Rows>
    </div>
  );
}

/**
 * One screen or view with its tick. `locked` is a tick something else holds, and the row
 * says what: it can still be reached and read, and pressing it does nothing.
 */
export function TickRow({ boxId, name, sub, warn, ticked, locked, dim, onChange }: {
  /** The tick's element id, for one that something else puts focus on. */
  boxId?: string;
  name: string;
  sub?: ReactNode;
  warn?: ReactNode;
  ticked: boolean;
  locked?: boolean;
  /** Drawn faint while it is not ticked. */
  dim?: boolean;
  onChange: (on: boolean) => void;
}) {
  const id = useId();
  return (
    <label className={cn(ROW, locked ? "cursor-default" : "cursor-pointer transition-colors hover:bg-fill")}>
      <Checkbox
        id={boxId}
        className="mt-px aria-disabled:cursor-default aria-disabled:opacity-40"
        checked={ticked}
        aria-disabled={locked || undefined}
        onCheckedChange={(on) => { if (!locked) onChange(on === true); }}
        aria-labelledby={id}
        aria-describedby={sub || warn ? `${id}-sub` : undefined}
      />
      <span className={cn("min-w-0 flex-1", dim && !ticked && "opacity-50")}>
        <span id={id} className="block [overflow-wrap:anywhere]">{name}</span>
        {(sub || warn) && (
          <span id={`${id}-sub`}>
            {sub && <span className={SUB}>{sub}</span>}
            {warn && <span className={cn(SUB, "text-warn-11")}>{warn}</span>}
          </span>
        )}
      </span>
    </label>
  );
}
