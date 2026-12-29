// resi-player.ts: one device's preview, from the button to the picture.
//
// The DASH copy on a computer, the HLS copy everywhere else and wherever DASH cannot
// start or stops part way. It moves from one to the other once: a stream neither will
// play says so, and is tried again when somebody starts the previews again.

import { errorMessage } from "@main/services/errors";
import type { ResiPlaybackDTO } from "@main/types/resi";
import { logToServer } from "../../lib/client-log";
import { startHls } from "../../main/video/hls-player";
import { dashHere, startDash } from "./dash-player";

/** A copy that has not shown a picture by now is not going to. */
export const START_WITHIN_MS = 20_000;

export type PreviewPhase = { phase: "starting" } | { phase: "blocked" } | { phase: "playing"; copy: "dash" | "hls"; carried: () => number | null };

interface Copy {
  carried: () => number | null;
  stop: () => void | Promise<void>;
}

/**
 * Plays `at` into `video`, saying where it has got to through `onPhase`. `name` is the
 * device's, for the log. The returned function stops it for good.
 */
export function startPreview(video: HTMLVideoElement, at: ResiPlaybackDTO, { name, channels, onPhase }: { name: string; channels: number; onPhase: (p: PreviewPhase) => void }): () => void {
  let over = false;
  let end = async (): Promise<void> => {};

  async function play(copy: "dash" | "hls"): Promise<void> {
    const attempt = new AbortController();
    const { signal } = attempt;
    let current: Copy | null = null;
    // Everything this copy has: the other one starts, or the preview ends, only after it.
    end = async () => {
      attempt.abort();
      clearTimeout(deadline);
      await current?.stop();
    };
    const fail = (why: string): void => {
      if (signal.aborted) return;
      void end().then(() => {
        if (over) return;
        const next = copy === "dash" && at.hls;
        logToServer("resi", `preview of ${name}: the ${copy === "dash" ? "DASH" : "HLS"} copy would not play (${why})${next ? ", playing the backup copy" : ""}`);
        if (next) void play("hls");
        else onPhase({ phase: "blocked" });
      });
    };
    const deadline = setTimeout(() => fail(`no picture after ${START_WITHIN_MS / 1000} s`), START_WITHIN_MS);
    const url = at[copy];
    if (!url) return fail("Resi gave no address for it");

    onPhase({ phase: "starting" });
    video.addEventListener(
      "playing",
      () => {
        clearTimeout(deadline);
        onPhase({ phase: "playing", copy, carried: () => current?.carried() ?? null });
      },
      { once: true, signal },
    );
    // The only word of a failure from a browser that plays HLS by itself.
    video.addEventListener("error", () => fail("the browser stopped it"), { signal });
    try {
      if (copy === "dash") {
        await startDash(url, video, { channels, signal, onFatal: fail, onPlayer: (s) => (current = { carried: s.channels, stop: s.stop }) });
      } else {
        const s = await startHls(url, video, { onFatal: fail, signal, audioChannels: channels });
        current = { carried: s.audioChannels, stop: s.stop };
      }
      if (!signal.aborted) await video.play();
    } catch (err) {
      fail(errorMessage(err));
    }
  }

  void play(at.dash && dashHere() ? "dash" : "hls");
  return () => {
    over = true;
    void end();
  };
}
