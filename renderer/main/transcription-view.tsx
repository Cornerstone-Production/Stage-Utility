import { useStageState } from "./use-stage-state";
import { useTranscript } from "./use-transcript";
import { TranscriptFeed } from "./transcript-feed";
import { AlertCircleIcon, Loader2Icon } from "lucide-react";

/**
 * Sizes to h-full, never the viewport: this renders both on a display and inside
 * an embed tile. The screen height and the safe-area insets belong to the kiosk
 * route — see stage-view.tsx.
 *
 * THE HEIGHT ONLY. The TYPE below is still screen-relative: every size is a
 * clamp on vmin, which is a fraction of the SCREEN and not of the box. In an
 * embed tile that is wrong on purpose-in-name-only — a nine-up producer
 * multiview draws these captions at the size a full-screen wall would, in a
 * box a third the width, and the EmbedFontBox the tile wraps this in sets an
 * inherited px size that a vmin clamp simply ignores.
 *
 * Left as it is deliberately, not overlooked. Moving 24 of these onto cqmin
 * needs `container-type: size` on the surface root, which needs a definite
 * height to resolve against and collapses the content to zero where it does not
 * get one — a failure that shows up only in a browser. jsdom models no layout at
 * all (offsetHeight is always 0), so nothing in this repo's suite can tell the
 * working version from the collapsed one, and every stage display in a building
 * is downstream of the answer. calendar-view.tsx has no vmin at all and its
 * header says why: it is an office display read from a desk, at absolute sizes.
 */
export function TranscriptionView() {
  const { state, isLoading, error } = useStageState();
  const lines = useTranscript();

  // Both mounts (StageView, an embed tile) draw their own error first, so this is
  // for the view drawn alone. The next stage:state-changed frame replaces it.
  if (!state && error && !isLoading) {
    return (
      <div className="flex flex-col items-center justify-center h-full kiosk-surface gap-3 px-8 text-center">
        <AlertCircleIcon className="size-8 text-red-10" />
        <p className="text-headline text-fg">Could not load stage state</p>
        <p className="text-caption1 text-fg-muted">{error}</p>
      </div>
    );
  }

  if (isLoading || !state) {
    return (
      <div className="flex flex-col items-center justify-center h-full kiosk-surface gap-3">
        <Loader2Icon className="size-8 text-fg-subtle animate-spin" />
        <p className="text-headline text-fg-subtle">Loading…</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full overscroll-none kiosk-surface text-fg">
      {/* Captions — newest at bottom; auto-scrolls only when already at bottom */}
      <TranscriptFeed
        lines={lines}
        scrollable
        colorOverrides={state.captionChannelColors}
        followProdcom={state.followProdcomColors}
        lineClassName="text-[clamp(1.5rem,4.5vmin,3.25rem)]"
        emptyText="Waiting for transcript…"
        className="flex-1 px-[6vw] max-sm:px-4 py-6 max-sm:py-3"
      />
    </div>
  );
}
