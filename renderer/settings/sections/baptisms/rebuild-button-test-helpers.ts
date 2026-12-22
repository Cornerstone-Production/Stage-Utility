// Helpers every test driving a "Rebuild from raw" button through a real render
// shares, so the button's text and the tooltip technique cannot drift apart.
// TEST-ONLY by naming: no `.test.` in the filename so `npm test`'s glob skips it.

import { act, fireEvent } from "@testing-library/react";

import { settle } from "../../../test-dom.js";

const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();

/** Every "Rebuild from raw" button under `root`; `scope` narrows (a save-failure entry's buttons each sit in their own `[role="alert"]`). */
export function rebuildButtonsIn(root: ParentNode, scope = "button"): HTMLButtonElement[] {
  return [...root.querySelectorAll(scope)].filter((b) =>
    (b.textContent ?? "").includes("Rebuild from raw"),
  ) as HTMLButtonElement[];
}

/**
 * Opens `btn`'s tooltip via focus, reads its text, closes it. Works on a DISABLED
 * button because jsdom does not stop one taking focus (a real browser does).
 */
export async function tooltipTextOf(btn: HTMLElement): Promise<string> {
  fireEvent.focus(btn);
  await act(async () => {
    await settle();
    await settle();
  });
  const shown = text(document.querySelector('[role="tooltip"]'));
  fireEvent.blur(btn);
  await act(async () => {
    await settle();
  });
  return shown;
}
