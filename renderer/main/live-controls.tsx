import { errorMessage } from "@main/services/errors";
import { useState } from "react";
import { invoke } from "../lib/api";
import { confirm, toast } from "../components/ui";
import { ChevronLeftIcon, ChevronRightIcon, Loader2Icon, RotateCcwIcon } from "lucide-react";
import { logFailure } from "../lib/report-failure";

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
// "go to previous / next item" controls as PCO's own live page. Always active
// (per the dashboards); PCO rejections (e.g. not a live controller) surface as a
// toast. The countdown updates on its own via the pco:live poll.
export function LiveControls({
  className = "",
  live = false,
}: {
  className?: string;
  /** A service is currently recording — gates Reset pacing, which the server
   *  409s outside of one. Previous/Next stay always-on: they drive PCO Live
   *  directly and PCO itself answers if there is nothing to step through. */
  live?: boolean;
}) {
  const step = useLiveStep((message) => toast.error(message));
  const [resetting, setResetting] = useState(false);
  const busy = step.busy ?? (resetting ? "reset-pacing" : null);
  const go = step.go;

  async function resetPacing() {
    if (busy) return;
    if (!(await confirm({
      title: "Reset pacing?",
      message: "Items before now stop counting toward the pacing readout. The recording itself is untouched.",
      confirmLabel: "Reset pacing",
    }))) return;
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
    "disabled:opacity-50 disabled:pointer-events-none";

  return (
    <div className={`shrink-0 flex flex-col gap-2.5 ${className}`}>
      <div className="grid grid-cols-2 gap-2.5 flex-1">
        <button
          type="button"
          onClick={() => go("previous")}
          disabled={!!busy}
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
          disabled={!!busy}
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
          disabled={!!busy}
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
