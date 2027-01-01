// stageplots-banners.tsx — what the plot editor says over the plot: a draft unsaved, a draft
// opened, a plot saved elsewhere since the draft began (with the two ways out of it), and what
// became of the draft after one of them. And the bar over the canvas that turns between the
// draft and the saved plot. What is so is decided in use-plot-draft.ts; this only says it.

import type { ReactNode } from "react";

import { zonedDateKey } from "@main/services/app-timezone";
import type { Plot } from "@main/types/stageplots";

import { Button } from "../../components/ui/button";
import { UnsavedBanner } from "../../components/ui/unsaved-banner";
import { cn } from "../../lib/cn";
import { formatClock } from "../../lib/clock-format";
import { serverClock } from "../../lib/server-clock";
import { differLine } from "../../main/stageplots/compare-plots";
import { Mono } from "../../main/stageplots/mono";
import type { KeepStatus } from "../../main/stageplots/use-draft-keeper";
import { whenLabel } from "./stageplots-publish-card";
import { Segmented } from "./stageplots-shared";
import type { PlotDraftEditor, PlotView } from "./use-plot-draft";

const bold = "font-medium text-fg";
/** The message first and the buttons under it once both no longer fit on one line. */
const wrap = "mb-3 flex-wrap gap-y-2 [&>span.flex-1]:basis-80";

/** When a save was made, as a sentence has it: "at 9:12 AM" today in the app's zone, else "Wed 30 Dec, 4:32 PM". Null when it is not known. */
export function savedWhen(iso: string | undefined, timeZone: string): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  const today = zonedDateKey(ms, timeZone) === zonedDateKey(serverClock.now(), timeZone);
  return today ? `at ${formatClock(ms, { timeZone })}` : whenLabel(iso, timeZone);
}

/** savedWhen in a banner, its clock in Plex Mono. */
function When({ when }: { when: string }) {
  return when.startsWith("at ") ? (
    <>
      at <span className="font-mono tabular-nums">{when.slice(3)}</span>
    </>
  ) : (
    <Mono text={when} />
  );
}

/** The banner's dot: amber while something is unsaved, red when the draft could not be kept, green once it is settled. */
function BannerDot({ tone }: { tone: "warn" | "danger" | "ok" }) {
  return <span aria-hidden className={cn("size-2 shrink-0 rounded-full", { warn: "bg-warn-11", danger: "bg-danger-11", ok: "bg-ok-11" }[tone])} />;
}

const notKept = (s: KeepStatus) => s.kind === "failed" || s.kind === "blocked";

/** Why the newest change is not on the server, and what that means. */
function NotKept({ status, timeZone }: { status: KeepStatus; timeZone: string }) {
  if (status.kind !== "failed" && status.kind !== "blocked") return null;
  return (
    <>
      <b className="font-medium text-danger-11">The draft could not be kept</b> (
      {status.kind === "failed" ? status.reason : `another device or tab kept a draft of this plot ${whenLabel(status.savedAt, timeZone)}`}); leaving now loses it.
      {status.kind === "failed" && " Trying again."}
    </>
  );
}

function Actions({ children }: { children: ReactNode }) {
  return <span className="flex flex-wrap items-center gap-1.5">{children}</span>;
}

export function PlotBanner({ editor, saved, where, timeZone }: { editor: PlotDraftEditor; saved: Plot | null; where: string; timeZone: string }) {
  const { banner, keeper, note, busy } = editor;
  const { status } = keeper;
  const when = savedWhen(saved?.itemsSavedAt, timeZone);
  const keepOrDrop = (drop: string) => (
    <Actions>
      <Button variant="transparent" size="small" onClick={() => editor.discard()} disabled={busy}>
        {drop}
      </Button>
      <Button variant="accent" size="small" onClick={() => void editor.saveDraft()} disabled={busy}>
        {busy ? "Saving…" : "Save"}
      </Button>
    </Actions>
  );
  return (
    <>
      {banner === "viewing" && editor.restored && (
        <UnsavedBanner
          className={wrap}
          marker={<BannerDot tone="warn" />}
          message={
            <>
              <b className={bold}>Unsaved draft from {whenLabel(editor.restored, timeZone)}</b> on {where}. /stageplots still shows the saved plot.
            </>
          }
          actions={keepOrDrop("Discard draft")}
        />
      )}
      {banner === "unsaved" && (
        <UnsavedBanner
          className={wrap}
          marker={<BannerDot tone={notKept(status) ? "danger" : "warn"} />}
          message={
            <>
              Unsaved changes to <b className={bold}>{where}</b>.{" "}
              {notKept(status) ? (
                <NotKept status={status} timeZone={timeZone} />
              ) : (
                <>
                  Nothing reaches /stageplots until you save.{" "}
                  {status.kind === "kept" ? (
                    <span className="font-mono text-fg-subtle tabular-nums" data-testid="draft-kept">
                      Draft kept {formatClock(Date.parse(status.savedAt), { timeZone })}
                    </span>
                  ) : (
                    <span className="text-fg-subtle" data-testid="draft-keeping">
                      Keeping draft…
                    </span>
                  )}
                </>
              )}
            </>
          }
          actions={keepOrDrop("Discard")}
        />
      )}
      {/* Said aloud when it appears. No box of its own (contents), which would end the banner's stickiness. */}
      <div aria-live="polite" className="contents">
        {banner === "conflict" && (
          <UnsavedBanner
            className={wrap}
            marker={<BannerDot tone={notKept(status) ? "danger" : "warn"} />}
            message={
              <span data-testid="plot-conflict">
                <b className={bold}>This plot was saved elsewhere</b>{" "}
                {when && (
                  <>
                    <When when={when} />,{" "}
                  </>
                )}
                after your draft began.{" "}
                {status.kind === "kept" ? "Your draft is still kept." : notKept(status) ? <NotKept status={status} timeZone={timeZone} /> : "Keeping your draft…"}
              </span>
            }
            actions={
              <Actions>
                <Button variant="transparent" size="small" onClick={() => void editor.useSaved()} disabled={busy}>
                  Use the saved plot
                </Button>
                <Button variant="accent" size="small" onClick={() => void editor.keepMine()} disabled={busy}>
                  Save my draft instead
                </Button>
              </Actions>
            }
          />
        )}
        {banner === "note" && note && (
          <UnsavedBanner
            className={wrap}
            marker={<BannerDot tone="ok" />}
            message={
              <span data-testid="plot-note">
                {note.kind === "mine" ? (
                  <>
                    <b className={bold}>Saved.</b> /stageplots now shows your version.
                  </>
                ) : note.kind === "saved" ? (
                  <>
                    <b className={bold}>Draft dropped.</b> This is the saved plot.
                  </>
                ) : // Read from the two times each time it is drawn: the news of the save and of the draft come in either order.
                when && saved?.itemsSavedAt && saved.itemsSavedAt > note.savedAt ? (
                  <>
                    <b className={bold}>The draft was replaced by a save elsewhere</b> <When when={when} />. This is the saved plot.
                  </>
                ) : (
                  <>
                    <b className={bold}>The draft was discarded elsewhere.</b> This is the saved plot.
                  </>
                )}
              </span>
            }
            actions={
              note.kind === "gone" ? (
                <Button variant="filled" size="small" onClick={editor.clearNote}>
                  OK
                </Button>
              ) : (
                <></>
              )
            }
          />
        )}
      </div>
    </>
  );
}

const VIEWS: readonly { value: PlotView; label: string }[] = [
  { value: "mine", label: "Your draft" },
  { value: "saved", label: "Saved plot" },
];

/** Over the canvas while the plot was saved elsewhere: which of the two it shows, and how far apart they are. */
export function CompareBar({ view, onView, differing }: { view: PlotView; onView: (v: PlotView) => void; differing: number }) {
  return (
    <div className="mb-2.5 flex flex-wrap items-center gap-x-3.5 gap-y-2" data-testid="compare-bar">
      <Segmented label="Show" value={view} options={VIEWS} onChange={onView} />
      <span className="text-caption1 text-fg-muted">
        <Mono text={differLine(differing)} />
      </span>
    </div>
  );
}
