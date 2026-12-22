// Whether a service is being recorded, asked of the server rather than guessed.
// Shared so a save-failure entry's Rebuild can target its own serviceKey.

import { useCallback, useEffect, useRef, useState } from "react";

import { errorMessage } from "@main/services/errors";
import { invoke, onNotification } from "../../../lib/api";
import { logToServer } from "../../../lib/client-log";
import { useLatestRef } from "../../../lib/use-latest-ref";

/** Backstop interval while the answer is anything but "not-live" (see useServiceLive). */
const LIVE_RECHECK_MS = 30_000;

/** `checking` until a target's first answer arrives (including right after a
 *  target change); `failed` when the ask itself failed. All but `not-live`
 *  disable the button. */
export type LiveStatus = "checking" | "live" | "not-live" | "failed";

export interface LiveCheck {
  status: LiveStatus;
  /** Ask again now, returning the fresh answer; called right before posting. */
  recheck: () => Promise<LiveStatus>;
  /** The POST route refused with 409 despite the recheck: reflect it without another round trip. */
  markLive: () => void;
}

/**
 * Whether `serviceKey` is being recorded, answered by the SERVER (`GET
 * /api/history/live`, which shares `assertNotLive`'s expression). Re-asked on
 * mount, on key change and on live (not replayed) "service-timeline:history"
 * pushes. A 30s backstop runs while the answer is not "not-live" (including
 * "checking", whose answer can be lost, leaving nothing to ask again), because a
 * service can stop recording with no push following: the live-poller's attendance tick
 * still busy at the closing instant, or no ticks for a while (a dropped PCO poll, the
 * plan deselected). `recheck`/`markLive` narrow the gap at the POST itself; nothing
 * client-side can close it.
 *
 * An answer is accepted only for the current key: a slow answer for A must not
 * overwrite B's, which would leave B stuck on `checking` with no backstop. A key
 * change reads `checking` in the same render (derived, not set in an effect), so a
 * click cannot land on the old key's "not live". A null key is `not-live`.
 */
export function useServiceLive(serviceKey: string | null): LiveCheck {
  const [answer, setAnswer] = useState<{ key: string | null; status: LiveStatus }>({ key: null, status: "not-live" });
  // Read when an async answer lands, never the value a closure captured at ask time.
  const targetRef = useLatestRef(serviceKey);

  const ask = useCallback(async (key: string): Promise<LiveStatus> => {
    try {
      const res = await invoke<{ live: boolean }>("history:live", { serviceKey: key });
      return res.live ? "live" : "not-live";
    } catch (err) {
      logToServer("baptism", `could not check whether ${key} is live: ${errorMessage(err)}`);
      return "failed";
    }
  }, []);

  /** Write an answer only if `key` is still the current target. */
  const accept = useCallback((key: string, next: LiveStatus) => {
    if (targetRef.current === key) setAnswer({ key, status: next });
  }, [targetRef]);

  /** Ask, then accept the answer only if no newer ask (or markLive) began
   *  meanwhile: two asks for the SAME key can resolve out of order, and a
   *  stale answer must not replace the fresh one that gates Rebuild. */
  const latestAsk = useRef(0);
  const askAndAccept = useCallback(async (key: string): Promise<LiveStatus> => {
    const n = ++latestAsk.current;
    const next = await ask(key);
    if (n === latestAsk.current) accept(key, next);
    return next;
  }, [ask, accept]);

  const status: LiveStatus = serviceKey == null ? "not-live" : answer.key === serviceKey ? answer.status : "checking";

  useEffect(() => {
    if (!serviceKey) return;
    let cancelled = false;
    const run = () => {
      void askAndAccept(serviceKey);
    };
    run();
    const off = onNotification("service-timeline:history", (_payload, replayed) => {
      if (!replayed && !cancelled) run();
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [serviceKey, askAndAccept]);

  // The slow backstop, cleared (not a no-op) once the answer is "not-live": an ended
  // service must not poll for the rest of a visit that outlasts any one service.
  useEffect(() => {
    if (!serviceKey || status === "not-live") return;
    const id = setInterval(() => {
      void askAndAccept(serviceKey);
    }, LIVE_RECHECK_MS);
    return () => clearInterval(id);
  }, [serviceKey, status, askAndAccept]);

  return {
    status,
    recheck: async () => {
      if (!serviceKey) return "not-live";
      return askAndAccept(serviceKey);
    },
    markLive: () => {
      if (!serviceKey) return;
      latestAsk.current++;
      accept(serviceKey, "live");
    },
  };
}
