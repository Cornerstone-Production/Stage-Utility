import { useLayoutEffect, useMemo, useRef } from "react";

/** What a picker reads to build its next request, and how it reports that request. */
export type SentValue<T> = {
  /** The newest value sent, or the last one the server accepted if that send failed. */
  read: () => T;
  /** Record `next` as sent, synchronously, and watch `request` for its fate. A
   *  rejection, or a result of exactly `false` (the settings handlers report a
   *  refused write that way), puts `read()` back on the last value the server accepted. */
  send: (next: T, request: Promise<unknown>) => void;
};

/**
 * The newest value a picker has sent, for a server that stores it whole.
 *
 * A picker builds each request from its props. Two ticks before the server's
 * broadcast lands both read the same stale props, so the second request replaces
 * what the first one just saved. The caller builds from `read()` and records what
 * it sent with `send()`, so the next tick starts from that.
 *
 * The props win again when they change, which is the broadcast arriving. A render
 * that changes nothing leaves a pending send alone: a bare layout effect on every
 * render would put the stale props straight back.
 *
 * A send the server refuses must not stay in `read()`: the next tick would send
 * the refused change again, with the new one. So a failed send puts back the last
 * value the server accepted — unless a newer send is already out, which carries
 * its own fate. A settlement that lands after the props changed is the broadcast's
 * to overrule, and is ignored.
 */
export function useSentValue<T>(value: T): SentValue<T> {
  const sent = useRef(value);
  const accepted = useRef(value);
  const generation = useRef(0);
  useLayoutEffect(() => {
    sent.current = value;
    accepted.current = value;
    generation.current += 1;
  }, [value]);
  return useMemo(
    () => ({
      read: () => sent.current,
      send: (next, request) => {
        sent.current = next;
        const sentAt = generation.current;
        const settle = (ok: boolean) => {
          if (generation.current !== sentAt) return;
          if (ok) accepted.current = next;
          else if (sent.current === next) sent.current = accepted.current;
        };
        request.then(
          (result) => settle(result !== false),
          () => settle(false),
        );
      },
    }),
    [],
  );
}

/** `useSentValue` for a server that stores two lists together. */
export function useSentPair<A, B>(a: A, b: B): SentValue<{ a: A; b: B }> {
  return useSentValue(useMemo(() => ({ a, b }), [a, b]));
}
