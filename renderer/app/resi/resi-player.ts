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
  let attempt = 0;
  let current: Copy | null = null;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let onPlaying: (() => void) | null = null;

  const release = async (): Promise<void> => {
    clearTimeout(deadline);
    if (onPlaying) video.removeEventListener("playing", onPlaying);
    const was = current;
    current = null;
    await was?.stop();
  };

  async function play(copy: "dash" | "hls"): Promise<void> {
    const mine = ++attempt;
    const url = at[copy];
    let failed = false;
    const fail = (why: string): void => {
      if (failed || over || mine !== attempt) return;
      failed = true;
      void release().then(() => {
        if (over) return;
        const next = copy === "dash" && at.hls;
        logToServer("resi", `preview of ${name}: the ${copy === "dash" ? "DASH" : "HLS"} copy would not play (${why})${next ? ", playing the backup copy" : ""}`);
        if (next) void play("hls");
        else onPhase({ phase: "blocked" });
      });
    };
    if (!url) return fail("Resi gave no address for it");

    onPhase({ phase: "starting" });
    deadline = setTimeout(() => fail(`no picture after ${START_WITHIN_MS / 1000} s`), START_WITHIN_MS);
    onPlaying = () => {
      clearTimeout(deadline);
      if (!over && mine === attempt && !failed) onPhase({ phase: "playing", copy, carried: () => current?.carried() ?? null });
    };
    video.addEventListener("playing", onPlaying, { once: true });
    try {
      const started = copy === "dash" ? await dash(url, fail) : await hls(url, fail);
      // Stopped, or already failed, while it was starting: nothing else holds this one.
      if (over || failed) return void (await started.stop());
      current = started;
      await video.play();
    } catch (err) {
      fail(errorMessage(err));
    }
  }

  async function dash(url: string, fail: (why: string) => void): Promise<Copy> {
    const s = await startDash(url, video, channels, fail);
    return { carried: s.channels, stop: s.stop };
  }
  async function hls(url: string, fail: (why: string) => void): Promise<Copy> {
    const s = await startHls(url, video, { onFatal: fail, audioChannels: channels });
    return { carried: s.audioChannels, stop: s.stop };
  }

  void play(at.dash && dashHere() ? "dash" : "hls");
  return () => {
    over = true;
    void release();
  };
}
