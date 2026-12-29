// Confirm dialog — module-level store + a promise-based `confirm()` that
// replaces the native window.confirm. Usage:
//   if (await confirm({ title: "Delete recording?", destructive: true })) { ... }
// A single <ConfirmHost /> is mounted next to <Toaster /> in each entrypoint.
//
// A dialog that has to ask one more thing (remove the screen, and ALSO delete its
// view?) takes a `checkbox` and is read with confirmWith(), which answers both the
// button and the box. confirm() is confirmWith() reduced to the button, so there is
// one dialog and one store.

import * as React from "react";
import { AlertDialog as AlertDialogPrimitive } from "radix-ui";
import { cn } from "../../lib/cn";
import { useResyncOn } from "../../lib/use-resync-on";
import { Button } from "./button";
import { Checkbox } from "./checkbox";
import { useReturnFocus } from "./return-focus";

export interface ConfirmOptions {
  title: string;
  message?: string;
  /** In place of `message`: text with a few words set in bold, such as the names an
   *  action touches. */
  richMessage?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Style the confirm button red and treat it as a dangerous action. */
  destructive?: boolean;
  /** A line set off under the message: who else the action touches. */
  note?: string;
  /** One more question, answered with the dialog. Read it with confirmWith(). */
  checkbox?: {
    label: string;
    detail?: string;
    /** The confirm button's label while the box is ticked. */
    confirmLabel?: string;
    /** A line under the box while it is ticked, or while it is not: what that
     *  answer does beyond what the label says. */
    whenChecked?: string;
    whenUnchecked?: string;
  };
}

/** What the operator answered: the button, and the box if there was one. */
export interface ConfirmResult {
  ok: boolean;
  /** Always false for a dialog with no checkbox, and for a dismissal. */
  checked: boolean;
}

interface ConfirmState extends ConfirmOptions {
  id: number;
  resolve: (result: ConfirmResult) => void;
}

let _state: ConfirmState | null = null;
let _listeners: Array<(s: ConfirmState | null) => void> = [];
let _nextId = 1;

function notify() {
  for (const l of _listeners) l(_state);
}

/** Open the confirm dialog; resolves the button and the checkbox. */
export function confirmWith(opts: ConfirmOptions): Promise<ConfirmResult> {
  return new Promise((resolve) => {
    // A dialog already open is answered "no", not abandoned: its promise would
    // never settle, and its caller would wait for the life of the page. Declined
    // rather than queued, because a queued dialog is shown later about a moment
    // that has passed, and the operator could confirm an action they never
    // meant to repeat (a double-click opening the same delete twice).
    _state?.resolve({ ok: false, checked: false });
    _state = { ...opts, id: _nextId++, resolve };
    notify();
  });
}

/** Open the confirm dialog; resolves true on confirm, false on cancel/dismiss. */
export async function confirm(opts: ConfirmOptions): Promise<boolean> {
  return (await confirmWith(opts)).ok;
}

function settle(ok: boolean, checked = false) {
  // Guard so the close-after-confirm onOpenChange doesn't double-resolve.
  if (_state) _state.resolve({ ok, checked });
  _state = null;
  notify();
}

/** The confirm dialog's scrim and panel, for a dialog that asks in its own
 *  layout (two fingerprints, say) and must still look like this one. */
export const CONFIRM_OVERLAY = cn(
  "fixed inset-0 z-50 bg-black/40 backdrop-blur-sm",
  "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
);
export const CONFIRM_CONTENT = cn(
  "fixed left-1/2 top-1/2 z-50 -translate-x-1/2 -translate-y-1/2",
  "w-full max-w-sm rounded-xl border border-line-strong bg-bg p-6 shadow-xl",
  "data-[state=open]:animate-in data-[state=closed]:animate-out",
  "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
  "data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
);

export function ConfirmHost() {
  const [state, setState] = React.useState<ConfirmState | null>(null);
  // Per dialog, not per host: every dialog starts unticked.
  const [checked, setChecked] = React.useState(false);
  useResyncOn([state?.id], () => setChecked(false));
  const focus = useReturnFocus();
  React.useEffect(() => {
    _listeners.push(setState);
    return () => {
      _listeners = _listeners.filter((l) => l !== setState);
    };
  }, []);

  return (
    <AlertDialogPrimitive.Root open={state !== null} onOpenChange={(o) => { if (!o) settle(false); }}>
      <AlertDialogPrimitive.Portal>
        <AlertDialogPrimitive.Overlay className={CONFIRM_OVERLAY} />
        <AlertDialogPrimitive.Content className={CONFIRM_CONTENT} onCloseAutoFocus={focus.onCloseAutoFocus}>
          {focus.marker}
          <AlertDialogPrimitive.Title className="text-subheadline font-semibold text-fg mb-1">
            {state?.title}
          </AlertDialogPrimitive.Title>
          {(state?.richMessage || state?.message) && (
            <AlertDialogPrimitive.Description className="text-caption1 text-fg-subtle mb-4 whitespace-pre-line">
              {state.richMessage ?? state.message}
            </AlertDialogPrimitive.Description>
          )}
          {state?.note && (
            <p className="mb-3 border-l-2 border-line-strong pl-2.5 text-caption1 text-fg-muted">{state.note}</p>
          )}
          {state?.checkbox && (
            <label
              className={cn(
                "mb-3 mt-1 flex cursor-pointer items-start gap-2.5 rounded-[10px] border p-2.5",
                checked ? "border-danger-9/45 bg-danger-9/8" : "border-line-strong",
              )}
            >
              <Checkbox checked={checked} onCheckedChange={(v) => setChecked(v === true)} className="mt-0.5" />
              <span className="min-w-0">
                <span className="block text-footnote font-semibold text-fg">{state.checkbox.label}</span>
                {state.checkbox.detail && <span className="block text-caption1 text-fg-muted">{state.checkbox.detail}</span>}
              </span>
            </label>
          )}
          {state?.checkbox && (checked ? state.checkbox.whenChecked : state.checkbox.whenUnchecked) && (
            <p className="mb-3 border-l-2 border-line-strong pl-2.5 text-caption1 text-fg-muted">
              {checked ? state.checkbox.whenChecked : state.checkbox.whenUnchecked}
            </p>
          )}
          <div className="flex items-center justify-end gap-2 mt-2">
            <AlertDialogPrimitive.Cancel asChild>
              <Button variant="transparent" size="small">{state?.cancelLabel ?? "Cancel"}</Button>
            </AlertDialogPrimitive.Cancel>
            <AlertDialogPrimitive.Action asChild>
              <Button
                variant="accent"
                size="small"
                className={state?.destructive ? "bg-red-9 hover:bg-red-10 active:bg-red-11" : undefined}
                onClick={() => settle(true, checked)}
              >
                {(checked && state?.checkbox?.confirmLabel) || state?.confirmLabel || "Confirm"}
              </Button>
            </AlertDialogPrimitive.Action>
          </div>
        </AlertDialogPrimitive.Content>
      </AlertDialogPrimitive.Portal>
    </AlertDialogPrimitive.Root>
  );
}
