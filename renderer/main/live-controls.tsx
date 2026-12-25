import { errorMessage } from "@main/services/errors";
import { useState } from "react";
import { invoke } from "../lib/api";
import { confirm, toast } from "../components/ui";
import { ChevronLeftIcon, ChevronRightIcon, Loader2Icon, RotateCcwIcon } from "lucide-react";
import { logFailure } from "../lib/report-failure";
import { useLatestRef } from "../lib/use-latest-ref";

/**
 * Step PCO Live back or on. The one place that makes the call, so the console
 * widget (which reports a failure as a toast) and Home's tile (which reports it
 * on the tile) cannot drift apart. `onError` is the caller's way of saying it;
 * the line on /log is said here, for both.
 */
export function useLiveStep(onError: (message: string) => void) {
  const [busy, setBusy] = useState<"previous" | "next" | null>(null);
  async function go(dir: "previous" | "next") {
    if (busy) return;
    setBusy(dir);
    try {
      await invoke(dir === "next" ? "pco:liveNext" : "pco:livePrevious");
    } catch (e) {
      onError(`PCO ${dir} failed: ${errorMessage(e)}`);
      logFailure("live", `step PCO Live to the ${dir} item`, e);
    } finally {
      setBusy(null);
    }
  }
  return { busy, go };
}

// Previous / Next buttons that drive PCO's Services Live timer — the same
// "go to previous / next item" controls as PCO's own live page. PCO rejections
// (e.g. not a live controller) surface as a toast. The countdown updates on its
// own via the pco:live poll.
export function LiveControls({
  className = "",
  live = false,
  interactive,
}: {
  className?: string;
  /** Whether a press may send. False in the layout editor, a preview and on a
   *  read-only wall: the buttons are drawn the same and are disabled, so neither
   *  a tap nor Tab and Enter can move the service. Required, so a new place that
   *  draws these has to say. */
  interactive: boolean;
  /** A service is currently recording — gates Reset pacing, which the server
   *  409s outside of one. Previous/Next stay always-on: they drive PCO Live
   *  directly and PCO itself answers if there is nothing to step through. */
  live?: boolean;
}) {
  const step = useLiveStep((message) => toast.error(message));
  const [resetting, setResetting] = useState(false);
  const busy = step.busy ?? (resetting ? "reset-pacing" : null);
  const off = !interactive || !!busy;
  const stillInteractive = useLatestRef(interactive);
  const go = (dir: "previous" | "next") => {
    if (!off) void step.go(dir);
  };

  async function resetPacing() {
    if (off) return;
    if (!(await confirm({
      title: "Reset pacing?",
      message: "Items before now stop counting toward the pacing readout. The recording itself is untouched.",
      confirmLabel: "Reset pacing",
    }))) return;
    // The screen can be sent to another view while the question is up.
    if (!stillInteractive.current) return;
    setResetting(true);
    try {
      await invoke("serviceTimeline:resetPacing");
      toast.success("Pacing reset");
    } catch (e) {
      toast.error(`Couldn't reset pacing: ${errorMessage(e)}`);
      logFailure("live", "reset pacing", e);
    } finally {
      setResetting(false);
    }
  }

  const btn =
    "flex items-center justify-center gap-2 rounded-2xl border border-line bg-surface " +
    "text-fg hover:bg-white/10 active:bg-white/[0.16] transition-colors py-3 " +
    "text-[clamp(0.9rem,2.4vmin,1.25rem)] font-medium uppercase tracking-wider select-none " +
    // Dimmed while a press is in flight only: a preview shows them as the screen does.
    `disabled:pointer-events-none ${busy ? "opacity-50" : ""}`;

  return (
    <div className={`shrink-0 flex flex-col gap-2.5 ${className}`}>
      <div className="grid grid-cols-2 gap-2.5 flex-1">
        <button
          type="button"
          onClick={() => go("previous")}
          disabled={off}
          className={btn}
          aria-label="Previous timer item"
        >
          {busy === "previous" ? (
            <Loader2Icon className="size-5 animate-spin" />
          ) : (
            <ChevronLeftIcon className="size-5" />
          )}
          Previous
        </button>
        <button
          type="button"
          onClick={() => go("next")}
          disabled={off}
          className={btn}
          aria-label="Next timer item"
        >
          Next
          {busy === "next" ? (
            <Loader2Icon className="size-5 animate-spin" />
          ) : (
            <ChevronRightIcon className="size-5" />
          )}
        </button>
      </div>
      {live && (
        <button
          type="button"
          onClick={resetPacing}
          disabled={off}
          className={btn}
          aria-label="Reset pacing"
        >
          {busy === "reset-pacing" ? (
            <Loader2Icon className="size-5 animate-spin" />
          ) : (
            <RotateCcwIcon className="size-5" />
          )}
          Reset pacing
        </button>
      )}
    </div>
  );
}
