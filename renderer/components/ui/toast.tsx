// Toast system — module-level store + Radix UI Toast renderer.
// Usage: toast.success("msg")  /  toast.error("msg")
//        toast.info("msg", { action: { label: "Undo", onSelect } })
//        toast.error("msg", { sticky: true })  — stays until dismissed

import * as React from "react";
import { Toast as ToastPrimitive } from "radix-ui";
import { cn } from "../../lib/cn";
import { XIcon, CheckCircle2Icon, XCircleIcon } from "lucide-react";

// ── Store ─────────────────────────────────────────────────────────────────────

/** One button on a toast, such as Undo. Pressing it also closes the toast. */
interface ToastAction {
  label: string;
  onSelect: () => void;
}

interface ToastEntry {
  id: string;
  type: "success" | "error" | "info";
  message: string;
  action?: ToastAction;
  /** Stays until the operator dismisses it: no countdown, never dropped to make
   *  room, and not closed by an Escape meant for something else. */
  sticky?: boolean;
}

/** What a toast may carry beyond its message. */
interface ToastOptions {
  action?: ToastAction;
  sticky?: boolean;
}

type Listener = () => void;

/** How long a toast is shown. One that carries a button is given time to be read
 *  and reached for. */
const SHOW_MS = 4000;
const SHOW_WITH_ACTION_MS = 8000;
/** The most toasts the store holds. The visible ones leave it when Radix closes
 *  them; this only keeps a store that no Toaster is mounted to show from growing. */
const MAX_HELD = 8;

let _toasts: ToastEntry[] = [];
let _listeners: Listener[] = [];
let _nextId = 1;

function notify() {
  for (const l of _listeners) l();
}

/** The Toaster reads the store as it is, so a toast fired before it mounted (a boot-time failure) shows on mount. */
function subscribe(listener: Listener): () => void {
  _listeners.push(listener);
  return () => {
    _listeners = _listeners.filter((l) => l !== listener);
  };
}

const snapshot = () => _toasts;

/** Tests only: empty the store, since a Toaster now shows what an earlier test left in it. */
export function __resetToastsForTests(): void {
  _toasts = [];
  notify();
}

function addToast(type: ToastEntry["type"], message: string, opts?: ToastOptions): string {
  // The same message while a sticky toast already shows it is that toast: kept
  // as it is, not remounted, so a screen reader announces it once.
  const shown = _toasts.find((t) => t.sticky && t.type === type && t.message === message);
  if (shown) return shown.id;
  const id = String(_nextId++);
  const entry: ToastEntry = { id, type, message, action: opts?.action, sticky: opts?.sticky };
  // The same message again while its toast is still up REPLACES it: the old one
  // goes, and the new one takes the newest place with a fresh id, so it remounts and
  // its countdown starts over. Writes that confirm themselves ("Branding updated.")
  // fire once per change, and a colour dragged through five swatches used to leave
  // five identical toasts. A toast that carries a button is never merged: its action
  // is its own.
  const kept = opts?.action
    ? _toasts
    : _toasts.filter((t) => !(t.type === type && t.message === message && !t.action));
  _toasts = capHeld([...kept, entry]);
  notify();
  return id;
  // No timer of our own: the countdown is Radix's (the `duration` on the Root
  // below), which stops while the pointer is over the toasts or focus is in them.
  // A timer here ran on regardless and took an Undo out from under the pointer.
}

/** The newest MAX_HELD toasts, sticky ones first in line to stay: one waits for
 *  the operator, so a burst of others must not drop it unread. */
function capHeld(toasts: ToastEntry[]): ToastEntry[] {
  if (toasts.length <= MAX_HELD) return toasts;
  let drop = toasts.length - MAX_HELD;
  return toasts.filter((t) => t.sticky || drop-- <= 0);
}

function removeToast(id: string) {
  _toasts = _toasts.filter((t) => t.id !== id);
  notify();
}

export const toast = {
  success: (message: string): void => void addToast("success", message),
  /** `sticky`: stays until dismissed, for what must not be missed. */
  error: (message: string, opts?: { sticky?: boolean }): void => void addToast("error", message, opts),
  /** `sticky`: stays until dismissed: for a notice that must be read but is not an error, or, with an action, one the operator must answer, such as a Reload. */
  info: (message: string, opts?: { action?: ToastAction; sticky?: boolean }): void => void addToast("info", message, opts),
  /** An info toast carrying an action, returning its id for `dismiss`. */
  withAction: (message: string, action: ToastAction): string => addToast("info", message, { action }),
  /** Take a toast down early: an Undo a newer change has made stale. */
  dismiss: (id: string) => removeToast(id),
};

// ── Toaster component ─────────────────────────────────────────────────────────

/** An Escape pressed with focus outside the toasts: not in one, and not on the
 *  list F8 focuses. */
const isStrayEscape = (event: KeyboardEvent) =>
  !(event.target instanceof Element && event.target.closest("[data-su-toast], [data-su-toast-viewport]"));

export function Toaster() {
  const toasts = React.useSyncExternalStore(subscribe, snapshot);
  // Radix closes every toast on an Escape pressed anywhere, through onOpenChange,
  // in the same call as onEscapeKeyDown. A sticky toast notes that Escape here and
  // ignores the close it causes, rather than preventDefault on it: that would
  // also deafen the page's own Escape handlers (Customize mode's) that honour it.
  const strayEscape = React.useRef<string | null>(null);

  return (
    <ToastPrimitive.Provider swipeDirection="right">
      {toasts.map((t) => (
        <ToastPrimitive.Root
          key={t.id}
          data-su-toast=""
          open
          duration={t.sticky ? Infinity : t.action ? SHOW_WITH_ACTION_MS : SHOW_MS}
          onOpenChange={(open) => {
            const stray = strayEscape.current === t.id;
            strayEscape.current = null;
            if (!open && !stray) removeToast(t.id);
          }}
          // A sticky toast closes on its X or on an Escape pressed with focus in
          // the toasts (F8, then Escape), never on one meant for something else.
          onEscapeKeyDown={(event) => {
            strayEscape.current = t.sticky && isStrayEscape(event) ? t.id : null;
          }}
          className={cn(
            "flex items-center gap-2 rounded-lg border px-4 py-3 shadow-lg",
            "bg-popover border-line-strong text-fg backdrop-blur-xl",
            "data-[state=open]:animate-in data-[state=closed]:animate-out",
            "data-[state=closed]:slide-out-to-right-full data-[state=open]:slide-in-from-bottom-full",
            "data-[state=closed]:fade-out-80",
          )}
        >
          {t.type === "success" && (
            <CheckCircle2Icon className="size-4 shrink-0 text-green-10" />
          )}
          {t.type === "error" && (
            <XCircleIcon className="size-4 shrink-0 text-red-10" />
          )}
          <ToastPrimitive.Description className="flex-1 text-footnote">
            {t.message}
          </ToastPrimitive.Description>
          {t.action && (
            <ToastPrimitive.Action altText={t.action.label} asChild>
              <button
                type="button"
                onClick={t.action.onSelect}
                className="shrink-0 rounded px-1 text-footnote font-semibold text-accent underline hover:text-accent-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
              >
                {t.action.label}
              </button>
            </ToastPrimitive.Action>
          )}
          <ToastPrimitive.Close asChild>
            <button type="button" aria-label="Dismiss" className="touch-target ml-1 rounded p-0.5 text-gray-9 hover:text-fg transition-colors">
              <XIcon className="size-3.5" />
            </button>
          </ToastPrimitive.Close>
        </ToastPrimitive.Root>
      ))}
      {/* Above the Customize tray while it is open (it publishes its height
          as --su-tray-h), so an Undo never covers its Done button. */}
      <ToastPrimitive.Viewport
        data-su-toast-viewport=""
        className="fixed bottom-4 right-4 z-[100] flex flex-col gap-2 w-80"
        style={{ bottom: "calc(var(--su-tray-h, 0px) + 1rem)" }}
      />
    </ToastPrimitive.Provider>
  );
}
