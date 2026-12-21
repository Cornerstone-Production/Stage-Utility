import { useEffect } from "react";
import { useLatestRef } from "../lib/use-latest-ref";

// Point at the control that actually does the job, after arriving at its page.
//
// Landing on the right page still leaves you hunting for the field, which on a
// dense page like Integrations is most of the work. `flashTarget` names a
// `data-flash-id` somewhere in the destination; once it has rendered, it is
// scrolled into view and outlined briefly. Matching by attribute rather than by
// ref means a section only has to label its target, not export anything.
//
// Lifted from settings-view.tsx's navigateToSection, minus the tab switch —
// that half is now a route change. Two details from the original look skippable
// and are not:
//
//   - waiting for animation frames. The destination has not rendered when
//     navigation starts, so querying immediately finds nothing.
//   - the `void el.offsetWidth` reflow read between removing and adding the
//     class. Without it the browser coalesces both into no change at all, and a
//     second visit to the same target does nothing visible.
//
// What is new: the reveal signal. A target can be inside a collapsed section —
// Integrations auto-collapses everything unconfigured into "Not set up", which
// is exactly the state a first-run operator is in, so Getting Started's first
// step pointed at an element that was not in the DOM at all. Rather than
// teaching this module about integrations, it announces what it is looking for
// and any collapsed surface can open itself.

/** The class carrying the highlight animation (defined in styles.css). */
export const FLASH_CLASS = "su-flash";

/** A ServiceCue view's Layout select on its edit page: where the Embedded view inspector's Change link lands. */
export const VIEW_LAYOUT_FLASH_ID = "view-layout";

/** The Category roles section on the ServiceCue layouts page: where Home's "Open roles" lands. */
export const ROLES_FLASH_ID = "servicecue-roles";

/** How long the highlight stays before it is cleared. */
const FLASH_MS = 2000;

/** How long to keep looking for a target that may still be revealing itself. */
const FIND_TIMEOUT_MS = 1200;

/**
 * Fired before the search begins, so a surface that can act on a named target
 * gets a chance to before the highlight goes looking — the Integrations page
 * opens that integration's settings dialog.
 */
export const REVEAL_EVENT = "stage:reveal-flash-target";

export interface RevealDetail {
  flashId: string;
}

/**
 * What is currently being looked for, if anything.
 *
 * The event alone is not enough: flashTarget is called from the page you are
 * LEAVING, so the destination's listeners do not exist yet when it fires. A
 * component that can hide a target therefore checks this on mount as well as
 * listening — the event covers "already mounted", this covers "mounted after".
 */
let pending: string | null = null;

export function pendingFlashTarget(): string | null {
  return pending;
}

/** Compared by attribute value, not through a selector string: an id holding a
 *  quote or a backslash would make `querySelector` throw. */
function find(flashId: string): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>("[data-flash-id]")) {
    if (el.getAttribute("data-flash-id") === flashId) return el;
  }
  return null;
}

function highlight(el: HTMLElement): void {
  // Guarded because the highlight is the more important half: if scrolling is
  // unavailable the operator can still find the outlined field, but an
  // exception here would skip the highlight entirely. Every browser has this;
  // jsdom does not, which is how the gap showed up.
  if (typeof el.scrollIntoView === "function") {
    el.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  el.classList.remove(FLASH_CLASS);
  void el.offsetWidth; // restart the animation if it is already running
  el.classList.add(FLASH_CLASS);
  window.setTimeout(() => el.classList.remove(FLASH_CLASS), FLASH_MS);
}

/**
 * Scroll to `[data-flash-id="<flashId>"]` and pulse it, revealing it first if
 * something is hiding it.
 *
 * Gives up quietly after FIND_TIMEOUT_MS. A destination may legitimately never
 * show the field, and throwing there would blank the route the operator just
 * navigated to.
 */
export function flashTarget(flashId: string): void {
  pending = flashId;
  window.dispatchEvent(
    new CustomEvent<RevealDetail>(REVEAL_EVENT, { detail: { flashId } }),
  );

  const deadline = Date.now() + FIND_TIMEOUT_MS;
  const attempt = () => {
    // Anything that ends the search, a throw included, clears `pending`: left set
    // it would make the next mount of any listener reveal something nobody asked
    // for. Only a retry keeps it. Giving up is otherwise quiet.
    let retry = false;
    try {
      const el = find(flashId);
      if (el) {
        highlight(el);
        return;
      }
      // Keep looking while the route is still rendering or a section is mid-reveal.
      retry = Date.now() < deadline;
    } finally {
      if (!retry) pending = null;
    }
    requestAnimationFrame(attempt);
  };
  // Two frames before the first look, as the original did: one for React to
  // commit, one for layout to settle so scrollIntoView lands somewhere real.
  requestAnimationFrame(() => requestAnimationFrame(attempt));
}

/**
 * Run `onReveal` when a flash target this surface can act on is requested.
 *
 * Replaces `useRevealNonce`, which returned a counter for re-keying a collapsed
 * section open with `defaultOpen`. Nothing on the Integrations page collapses
 * any more — every card is mounted on the first frame — so the counter had no
 * job left. What a caller actually wants is the id, so it can open that
 * integration's dialog.
 *
 * Seeded from the pending target because `flashTarget` runs on the page being
 * LEFT — its event fires before the destination has mounted. The listener covers
 * the other order, when the surface is already on screen.
 */
export function useRevealTarget(onReveal: (flashId: string) => void): void {
  // Held in a ref so the listener is subscribed once and still sees the newest
  // callback — it is a fresh closure on every render.
  const cbRef = useLatestRef(onReveal);

  // The pending target is delivered in an effect, not during render: a caller
  // that sets state from it would otherwise be setting state while rendering.
  useEffect(() => {
    const pending = pendingFlashTarget();
    if (pending) cbRef.current(pending);
  }, [cbRef]);

  useEffect(() => {
    const handle = (e: Event) => {
      const flashId = (e as CustomEvent<RevealDetail>).detail?.flashId;
      if (flashId) cbRef.current(flashId);
    };
    window.addEventListener(REVEAL_EVENT, handle);
    return () => window.removeEventListener(REVEAL_EVENT, handle);
  }, [cbRef]);
}
