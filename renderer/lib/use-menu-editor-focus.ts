// use-menu-editor-focus.ts — a menu item that opens an inline editor hands focus to it.
//
// A Radix menu returns focus to its trigger when it closes, a tick after it has
// unmounted. An item that shows an input ("Rename") loses that race: the input
// mounts, takes focus through autoFocus while the open menu still traps it, and
// the trigger gets it back. The field is on screen with the caret nowhere, typing
// goes nowhere, and Enter reopens the menu.
//
//   const editor = useMenuEditorFocus();
//   <DropdownMenu.Content onCloseAutoFocus={editor.onCloseAutoFocus}>
//     <DropdownMenu.Item onSelect={editor.opens(() => setRenaming(true))}>Rename</DropdownMenu.Item>
//   ...
//   <input ref={editor.field} />
//
// Only an item wrapped in `opens` is affected: every other item still returns focus
// to the trigger. When the editor is not on screen by the time the menu has closed
// (a rename refused, say) focus goes to the trigger as it would have. When Enter or
// Escape closes the editor, focus goes back to the trigger too, if it is still on the
// page and nothing else has taken focus; a trigger that was unmounted meanwhile leaves
// focus where the browser puts it.

import { useCallback, useRef } from "react";

export interface MenuEditorFocus {
  /** The editor's `ref`: <input ref={editor.field} />. */
  field: (el: HTMLInputElement | HTMLTextAreaElement | null) => void;
  /** An item's `onSelect` that shows the editor: `onSelect={editor.opens(show)}`. */
  opens: (show: () => void) => () => void;
  /** For the menu's Content. */
  onCloseAutoFocus: (e: Event) => void;
  /** True from the item's selection until the menu has closed. A field that also opens some other way (a double-click) leaves its own focus to this while it is. */
  pending: () => boolean;
  /** The caret in the editor, its text selected; false when it is not on screen. */
  focus: () => boolean;
}

/** Enter or Escape closes the editor, and focus would fall to the page: put it back on the menu's trigger (Radix names it in the Content's aria-labelledby) when nothing else has taken it. */
function returnFocusAfterKeys(editor: HTMLElement, triggerId: string | null | undefined): void {
  if (!triggerId) return;
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Enter" && e.key !== "Escape") return;
    editor.removeEventListener("keydown", onKey);
    // After the keypress has unmounted the editor.
    setTimeout(() => {
      if (!document.activeElement || document.activeElement === document.body) document.getElementById(triggerId)?.focus();
    });
  };
  editor.addEventListener("keydown", onKey);
}

export function useMenuEditorFocus(): MenuEditorFocus {
  const editor = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const waiting = useRef(false);
  const field = useCallback((el: HTMLInputElement | HTMLTextAreaElement | null) => {
    editor.current = el;
  }, []);
  const focus = useCallback(() => {
    if (!editor.current) return false;
    editor.current.focus();
    editor.current.select();
    return true;
  }, []);
  const opens = useCallback(
    (show: () => void) => () => {
      waiting.current = true;
      show();
    },
    [],
  );
  const onCloseAutoFocus = useCallback(
    (e: Event) => {
      if (!waiting.current) return;
      waiting.current = false;
      if (!editor.current) return;
      // Focus it HERE, after the menu is gone: focused any earlier, the open menu's focus trap takes it straight back.
      e.preventDefault();
      focus();
      returnFocusAfterKeys(editor.current, (e.target as HTMLElement | null)?.getAttribute("aria-labelledby"));
    },
    [focus],
  );
  const pending = useCallback(() => waiting.current, []);
  return { field, opens, onCloseAutoFocus, pending, focus };
}
