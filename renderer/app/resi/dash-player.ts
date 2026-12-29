// dash-player.ts: Shaka Player on a DASH manifest, loaded when a preview first needs it.
//
// The build that plays DASH and nothing else, imported here only: it is a chunk of its
// own that no screen, and no page but Resi's with its previews started, downloads.

import { mseAvailable } from "../../main/video/choose-playback";

export interface DashSession {
  /** Channels in the sound being played, or null when the manifest does not say. */
  channels: () => number | null;
  /** Resolves once the element is free for another player. */
  stop: () => Promise<void>;
}

type Shaka = typeof import("shaka-player/dist/shaka-player.dash-es2021.js").default;
const importShaka = async (): Promise<Shaka> => (await import("shaka-player/dist/shaka-player.dash-es2021.js")).default;
let loadShaka = importShaka;

/** Tests hand in a stand-in, since under Node there is no MediaSource to play into; null puts the real one back. */
export function __setShakaLoaderForTests(load: (() => Promise<Shaka>) | null): void {
  loadShaka = load ?? importShaka;
}

/**
 * Whether to play the DASH copy here: a computer whose browser can be fed one. By what
 * it has and not by its name: a device with nothing but a finger to point with is a
 * phone or a tablet, and plays the HLS copy without downloading a second player.
 */
export function dashHere(): boolean {
  return mseAvailable() && window.matchMedia("(any-pointer: fine)").matches;
}

/** Shaka's own words are a code and data that can name the address, so only the code is passed on. */
const codeOf = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "number" ? `Shaka error ${code}` : "Shaka failed";
};

/**
 * Resolves once the manifest has loaded; rejects, or calls `onFatal` after that, when it
 * cannot be played. `onPlayer` is given the player as soon as there is one, which is well
 * before: a slow manifest is still being asked for, and still holds the element, until it
 * is stopped. `signal` says the attempt ended while Shaka itself was downloading.
 */
export async function startDash(
  url: string,
  video: HTMLVideoElement,
  { channels, signal, onPlayer, onFatal }: { channels: number; signal: AbortSignal; onPlayer: (s: DashSession) => void; onFatal: (why: string) => void },
): Promise<void> {
  const shaka = await loadShaka();
  if (signal.aborted) return;
  if (!shaka.Player.isBrowserSupported()) throw new Error("this browser is not one Shaka supports");
  const player = new shaka.Player();
  const { CRITICAL } = shaka.util.Error.Severity;
  onPlayer({
    channels: () => player.getVariantTracks().find((t) => t.active)?.channelsCount ?? null,
    stop: () => player.destroy(),
  });
  // As well as load()'s own rejection: it stays pending when what fails is the first segment.
  player.addEventListener("error", (e) => {
    const { detail } = e as unknown as { detail: { severity?: number } };
    if (detail.severity === CRITICAL) onFatal(codeOf(detail));
  });
  try {
    await player.attach(video);
    // Its default is the stereo copy of a stream that has both.
    player.configure({ preferredAudio: [{ channelCount: channels }], streaming: { bufferBehind: 10 } });
    await player.load(url);
  } catch (err) {
    throw new Error(codeOf(err), { cause: err });
  }
}
