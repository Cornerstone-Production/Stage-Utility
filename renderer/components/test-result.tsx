// test-result.tsx — a Test's answer, as an integration dialog draws it: a tick or a
// cross, and the server's own words.
//
// One component for both places it appears. Most dialogs show it in the footer beside
// their Test button, on one line; Companion's Test sits in its second card, where the
// answer has room to wrap and is drawn as a box. The words are the same either way:
// the message the server sent, or OK / Failed when it sent none.

import { useCallback, useRef, useState } from "react";
import { CheckCircle2Icon, XCircleIcon } from "lucide-react";

import { errorMessage } from "@main/services/errors";
import { cn } from "../lib/cn";
import { useLatestRef } from "../lib/use-latest-ref";

export interface TestOutcome {
  ok: boolean;
  message?: string;
}

/** The words for an answer: the server's message, or OK / Failed when there is none. */
export const testMessage = (r: TestOutcome): string => r.message ?? (r.ok ? "OK" : "Failed");

export function TestResult({ result, wrap = false }: { result: TestOutcome; /** A box that wraps, for a card; otherwise one truncated line, for a footer. */ wrap?: boolean }) {
  const Icon = result.ok ? CheckCircle2Icon : XCircleIcon;
  return (
    <span
      role="status"
      data-test-result={result.ok ? "ok" : "failed"}
      className={cn(
        "flex min-w-0 gap-1.5 text-caption1",
        wrap ? "items-start rounded-md bg-fill px-2.5 py-2 text-footnote" : "items-center",
        result.ok ? (wrap ? "text-fg" : "text-green-10") : wrap ? "text-danger-11" : "text-red-10",
      )}
    >
      <Icon className={cn("size-3.5 shrink-0", wrap && "mt-px", result.ok ? "text-green-10" : "text-red-10")} />
      <span className={wrap ? "min-w-0 break-words" : "truncate"}>{testMessage(result)}</span>
    </span>
  );
}

/**
 * A Test button's state: the answer, whether one is running, and the rules every
 * Test follows.
 *
 * - A Test that throws is an answer too: a failed one carrying the reason, drawn
 *   where a refusal from the device would be. `onError` is for the console or /log.
 * - An answer is about the settings it ran against. `invalidate()` is how a panel
 *   says they changed: the answer on screen goes, and one still in flight is
 *   dropped when it lands instead of being drawn against settings it was not
 *   about. `clear()` takes the answer down and leaves one in flight alone.
 * - Starting a Test takes the previous answer down first.
 * - A Test already running against these settings is not started twice: a second
 *   press (or an effect calling test() under a click) is ignored, so one answer
 *   lands and the first to finish cannot switch "testing" off under the other.
 *   After invalidate() the running one is stale, and a new Test may start.
 */
export function useConnectionTest(
  run: () => Promise<TestOutcome>,
  onError?: (err: unknown) => void,
): { result: TestOutcome | null; testing: boolean; test: () => Promise<void>; clear: () => void; invalidate: () => void } {
  const [result, setResult] = useState<TestOutcome | null>(null);
  const [testing, setTesting] = useState(false);
  const epoch = useRef(0);
  const active = useRef<{ epoch: number } | null>(null);
  const latestRun = useLatestRef(run);
  const latestOnError = useLatestRef(onError);

  const test = async () => {
    const started = epoch.current;
    if (active.current?.epoch === started) return;
    const mine = { epoch: started };
    active.current = mine;
    setTesting(true);
    setResult(null);
    try {
      const outcome = await latestRun.current();
      if (epoch.current === started) setResult(outcome);
    } catch (err) {
      latestOnError.current?.(err);
      if (epoch.current === started) setResult({ ok: false, message: errorMessage(err) });
    } finally {
      // Only the newest run owns "testing"; a stale one finishing leaves it alone.
      if (active.current === mine) {
        active.current = null;
        setTesting(false);
      }
    }
  };
  const clear = useCallback(() => setResult(null), []);
  const invalidate = useCallback(() => {
    epoch.current++;
    setResult(null);
  }, []);
  return { result, testing, test, clear, invalidate };
}
