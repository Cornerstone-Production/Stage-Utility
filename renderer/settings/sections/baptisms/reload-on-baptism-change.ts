// The one place that decides a baptism session list needs reloading, shared by
// baptism-operator.tsx and service-history-section.tsx. Both hold their own copy of
// the list and must refetch when a session finishes or a Rebuild touches the store
// from ANY source: this page's buttons, a second tab, the display's operator panel, or
// Companion's baptism.advance/baptism.finish. A plain subscribe function, not a hook:
// each caller's effect owns its own fetch, cancellation guard and dependency list
// (service-history-section's is also keyed on `reloadKey` and `selectedKey`), and
// wrapping it would drop the guard or force one dependency shape on both.

import { onNotification } from "../../../lib/api";

/**
 * Call `reload` when a session finished or a Rebuild changed the store; replayed
 * frames are skipped. `baptism:state` fires every second while a timer runs, so act
 * only when `[finishedAt, saveErrors]` changed. `baptism:rebuilt` reloads
 * unconditionally: it can change the store with no state change. Returns an
 * unsubscribe for the effect's cleanup.
 */
export function reloadOnBaptismChange(reload: () => void): () => void {
  let lastSignature: string | null = null;
  const offState = onNotification("baptism:state", (payload, replayed) => {
    if (replayed) return;
    const state = payload as BaptismState;
    const signature = JSON.stringify([state.finishedAt, state.saveErrors ?? null]);
    if (signature === lastSignature) return;
    lastSignature = signature;
    reload();
  });
  const offRebuilt = onNotification("baptism:rebuilt", (_payload, replayed) => {
    if (replayed) return;
    reload();
  });
  return () => {
    offState();
    offRebuilt();
  };
}
