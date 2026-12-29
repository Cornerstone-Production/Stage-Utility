import * as React from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { XIcon } from "lucide-react";
import { cn } from "../../lib/cn";
import { errorMessage } from "@main/services/errors";
// Not report-failure's logFailure, which says the same: the public pages share this kit, and report-failure is not in
// their bundle (scripts/servicecue-public-build.test.ts). client-log already is, and stays quiet on a public page.
import { logToServer } from "../../lib/client-log";
import { useResyncOn } from "../../lib/use-resync-on";
import { Button } from "./button";
import { ErrorNote } from "./error-note";

// ── Low-level Radix primitives (re-exported for advanced use) ─────────────────

/** The raw Root, for a dialog that owns its own footer.
 *
 * The `Dialog` wrapper below always closes on confirm. That suits a
 * confirmation and nothing else, so two dialogs compose Root + DialogContent
 * themselves: the screen-URL editor, whose save the server may refuse and whose
 * refusal has to stay on screen, and the release notice, whose only button is a
 * dismissal. */
export const DialogRoot = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogPortal = DialogPrimitive.Portal;
export const DialogClose = DialogPrimitive.Close;

export const DialogOverlay = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      "fixed inset-0 z-50 bg-black/40 backdrop-blur-sm",
      "data-[state=open]:animate-in data-[state=closed]:animate-out",
      "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
      className,
    )}
    {...props}
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

/**
 * Closing a dialog gives keyboard focus back to what had it when the dialog opened.
 *
 * Radix gives it to the dialog's own Trigger only, so one opened by plain state left
 * focus on the page body. Nothing to do when the opener has gone (a menu's item):
 * Radix's own answer stands. A caller that prevents the default keeps focus as it left it.
 */
function useReturnFocus(callers?: (e: Event) => void) {
  const opener = React.useRef<Element | null>(null);
  return {
    marker: <Opener openerRef={opener} />,
    onCloseAutoFocus: (e: Event) => {
      callers?.(e);
      if (e.defaultPrevented || !(opener.current instanceof HTMLElement) || !opener.current.isConnected || opener.current === document.body) return;
      e.preventDefault();
      opener.current.focus();
    },
  };
}

/** Drawn inside the dialog, so it first renders as the dialog opens: before a field's
 *  `autoFocus` takes focus, which Radix's onOpenAutoFocus is too late for. */
function Opener({ openerRef }: { openerRef: React.RefObject<Element | null> }) {
  const [opener] = React.useState(() => document.activeElement);
  React.useLayoutEffect(() => { openerRef.current = opener; }, [openerRef, opener]);
  return null;
}

export const DialogContent = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>
>(({ className, children, onCloseAutoFocus, ...props }, ref) => {
  const focus = useReturnFocus(onCloseAutoFocus);
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        ref={ref}
        className={cn(
          "fixed left-1/2 top-1/2 z-50 -translate-x-1/2 -translate-y-1/2",
          "w-full max-w-lg rounded-xl border border-line-strong bg-bg p-6 shadow-xl",
          "data-[state=open]:animate-in data-[state=closed]:animate-out",
          "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
          "data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
          className,
        )}
        {...props}
        onCloseAutoFocus={focus.onCloseAutoFocus}
      >
        {focus.marker}
        {children}
        {/* The drawn X is 16px and stays so. Its hit area is a ::before, so neither the focus ring nor the layout moves: the
            button's own box plus 12px up and 12px right, a 28px square that reaches into the dialog's padding and never
            toward the content. Not `touch-target`: that area is centred and 44px, so it would also reach 14-22px left and
            down of the X, over whatever sits under it (the Companion button picker's Refresh, the Enable switch in an
            integration's header), and a tap on the corner of those would close the dialog instead. */}
        <DialogPrimitive.Close
          aria-label="Close"
          className={cn(
            "absolute right-4 top-4 rounded-sm opacity-70 hover:opacity-100 transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
            "before:absolute before:bottom-0 before:left-0 before:-right-3 before:-top-3",
          )}
        >
          <XIcon className="size-4" />
          <span className="sr-only">Close</span>
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPortal>
  );
});
DialogContent.displayName = DialogPrimitive.Content.displayName;

export function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex flex-col gap-1.5 mb-4", className)} {...props} />;
}

export const DialogTitle = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn("text-subheadline font-semibold text-fg", className)}
    {...props}
  />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

export const DialogDescription = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("text-footnote text-fg-muted", className)}
    {...props}
  />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export function DialogFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn("flex items-center justify-end gap-2 mt-6", className)} {...props} />
  );
}

// ── High-level Dialog (props-based API) ───────────────────────────────────────
//
// Usage:
//   <Dialog
//     trigger={<Button>Open</Button>}
//     title="My Dialog"
//     description="Optional description"
//     confirmLabel="Save"
//     confirmDisabled={false}
//     onConfirm={() => { ... }}
//   >
//     <Input ... />
//   </Dialog>

interface DialogProps {
  /** Element that opens the dialog when clicked. */
  /** Optional: a controlled dialog opened from a menu item has no trigger. */
  trigger?: React.ReactNode;
  title: string;
  description?: string;
  /** Label on the primary action button. Defaults to "Confirm". */
  confirmLabel?: string;
  confirmDisabled?: boolean;
  /**
   * Closes the dialog, unless it returns false. One that returns a promise keeps the
   * dialog open, Confirm off, until it settles, and closes only if it resolves to
   * anything but false: a write that failed resolves false and keeps what was typed.
   * A rejection keeps it open too, says why in the dialog until the next attempt, and
   * is logged as a fault in the caller.
   */
  onConfirm?: () => void | boolean | Promise<void | boolean>;
  /** Optional controlled open state. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: React.ReactNode;
}

const TEXT_INPUT_TYPES = new Set(["text", "search", "email", "url", "tel", "password", "number"]);

export function Dialog({
  trigger,
  title,
  description,
  confirmLabel = "Confirm",
  confirmDisabled,
  onConfirm,
  open,
  onOpenChange,
  children,
}: DialogProps) {
  const [internalOpen, setInternalOpen] = React.useState(false);
  const isControlled = open !== undefined;
  const isOpen = isControlled ? open : internalOpen;
  const setOpen = isControlled ? (onOpenChange ?? (() => {})) : setInternalOpen;

  const focus = useReturnFocus();
  const [busy, setBusy] = React.useState(false);
  const [failure, setFailure] = React.useState<string | null>(null);
  // A message about one attempt does not outlive the dialog it was shown in.
  useResyncOn([isOpen], () => setFailure(null));

  function handleConfirm() {
    if (confirmDisabled || busy) return;
    const outcome = onConfirm?.();
    if (!(outcome instanceof Promise)) {
      if (outcome !== false) setOpen(false);
      return;
    }
    setFailure(null);
    setBusy(true);
    outcome
      .then(
        (ok) => ok !== false && setOpen(false),
        (err: unknown) => {
          logToServer("settings", `could not finish "${title}": ${errorMessage(err)}`);
          setFailure(errorMessage(err));
        },
      )
      .finally(() => setBusy(false));
  }

  // Enter in a single-line field confirms, as it does in a native dialog. Only an <input> of a typing kind: a textarea
  // needs Enter for a newline, and Enter on a focused button (Cancel, a page tile, a select) already clicks that button.
  // A key that commits an IME composition is not a confirm either.
  function confirmOnEnter(e: React.KeyboardEvent) {
    if (e.key !== "Enter" || e.defaultPrevented || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (!(e.target instanceof HTMLInputElement) || !TEXT_INPUT_TYPES.has(e.target.type)) return;
    e.preventDefault();
    handleConfirm();
  }

  return (
    <DialogPrimitive.Root open={isOpen} onOpenChange={setOpen}>
      {trigger && (
        <DialogPrimitive.Trigger asChild>
          {trigger}
        </DialogPrimitive.Trigger>
      )}

      <DialogPortal>
        <DialogOverlay />
        <DialogPrimitive.Content
          onKeyDown={confirmOnEnter}
          onCloseAutoFocus={focus.onCloseAutoFocus}
          className={cn(
            "fixed left-1/2 top-1/2 z-50 -translate-x-1/2 -translate-y-1/2",
            "w-full max-w-sm rounded-xl border border-line-strong bg-bg p-6 shadow-xl",
            "data-[state=open]:animate-in data-[state=closed]:animate-out",
            "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
            "data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
          )}
        >
          {focus.marker}
          <DialogPrimitive.Title className="text-subheadline font-semibold text-fg mb-1">
            {title}
          </DialogPrimitive.Title>
          {description && (
            <DialogPrimitive.Description className="text-caption1 text-fg-subtle mb-4">
              {description}
            </DialogPrimitive.Description>
          )}
          {children && <div className="mb-4">{children}</div>}
          {failure && <ErrorNote className="mb-4">{failure}</ErrorNote>}
          <div className="flex items-center justify-end gap-2">
            <DialogPrimitive.Close asChild>
              <Button variant="transparent" size="small">Cancel</Button>
            </DialogPrimitive.Close>
            <Button
              variant="accent"
              size="small"
              disabled={confirmDisabled || busy}
              onClick={handleConfirm}
            >
              {confirmLabel}
            </Button>
          </div>
        </DialogPrimitive.Content>
      </DialogPortal>
    </DialogPrimitive.Root>
  );
}
