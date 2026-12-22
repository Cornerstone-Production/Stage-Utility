// The one place that decides a baptism session list needs reloading, shared by
// baptism-operator.tsx and service-history-section.tsx. A plain subscribe function,
// not a hook: each caller's effect owns its own fetch and cancellation guard.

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
