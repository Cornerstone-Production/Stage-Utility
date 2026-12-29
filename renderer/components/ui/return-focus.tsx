// return-focus.tsx: where keyboard focus goes when a dialog closes.
//
// Radix gives it to the dialog's own Trigger only. Most dialogs here open from plain
// state, so closing one left focus on the page body, and a keyboard or screen-reader
// user started again from the top of the page. Every dialog of the kit, and confirm(),
// gives it back to what opened it; if that has gone (a deleted row), to the nearest
// thing around it that is still on the page.

import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";

/** How long the opener is watched after a close: a row goes once the server has answered,
 *  and the browser gives up on that at 15 s. */
const WATCH_MS = 20_000;

/** `el` and what is around it, nearest first. A dropdown menu's item goes with its menu,
 *  so the button that opened the menu, which Radix names in aria-labelledby, stands for
 *  it. Our own ContextMenu names none: a dialog that is already mounted opens after that
 *  menu has closed and given focus back, but one mounted as it opens finds no path. */
function pathFrom(el: Element | null): HTMLElement[] {
  let from = el;
  for (let menu = from?.closest('[role="menu"]'); menu; menu = from?.closest('[role="menu"]')) {
    from = document.getElementById(menu.getAttribute("aria-labelledby") ?? "");
  }
  const path: HTMLElement[] = [];
  for (let at = from; at && at !== document.body; at = at.parentElement) if (at instanceof HTMLElement) path.push(at);
  return path;
}

/** Nothing has focus: the page body stands in for that. */
const nothingFocused = (): boolean => !document.activeElement || document.activeElement === document.body;

/** Focus `el`, making a plain container focusable for as long as it holds it. */
function focusOn(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  el.focus({ preventScroll: true });
  if (document.activeElement !== el && !el.matches("button, input, select, textarea, a[href], [tabindex]")) {
    el.tabIndex = -1;
    el.classList.add("outline-none");
    el.addEventListener("blur", () => { el.removeAttribute("tabindex"); el.classList.remove("outline-none"); }, { once: true });
    el.focus({ preventScroll: true });
  }
  return document.activeElement === el;
}

/** Focus the first of `path` that takes it, and the next one if that is then removed
 *  before focus moves on. False when none did. */
function focusAlong(path: HTMLElement[]): boolean {
  const at = path.findIndex(focusOn);
  if (at < 0) return false;
  const el = path[at]!;
  const observer = new MutationObserver(() => {
    if (el.isConnected) return;
    stop();
    focusAlong(path.slice(at + 1));
  });
  const stop = () => {
    observer.disconnect();
    clearTimeout(timer);
    document.removeEventListener("focusin", stop);
  };
  const timer = setTimeout(stop, WATCH_MS);
  document.addEventListener("focusin", stop);
  observer.observe(document.body, { childList: true, subtree: true });
  return true;
}

/**
 * For a Radix dialog's content: draw `marker` inside it and pass `onCloseAutoFocus` on.
 * `caller` is the dialog's own handler; one that prevents the default has said where
 * focus goes. So has code that already focused something, such as a new board's name.
 */
export function useReturnFocus(caller?: (e: Event) => void): { marker: ReactNode; onCloseAutoFocus: (e: Event) => void } {
  const pathRef = useRef<HTMLElement[]>([]);
  return {
    marker: <Opener pathRef={pathRef} />,
    onCloseAutoFocus: (e) => {
      caller?.(e);
      if (e.defaultPrevented) return;
      // Radix would focus the Trigger whatever has focus now.
      if (!nothingFocused() || focusAlong(pathRef.current)) e.preventDefault();
    },
  };
}

/** Drawn inside the dialog, so it first renders as the dialog opens: before a field's
 *  `autoFocus` takes focus, which Radix's onOpenAutoFocus is too late for. */
function Opener({ pathRef }: { pathRef: RefObject<HTMLElement[]> }) {
  const [path] = useState(() => pathFrom(document.activeElement));
  useLayoutEffect(() => { pathRef.current = path; }, [pathRef, path]);
  return null;
}
