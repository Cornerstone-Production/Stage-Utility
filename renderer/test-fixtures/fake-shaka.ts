// fake-shaka.ts — a stand-in for Shaka Player, handed to dash-player.ts through
// __setShakaLoaderForTests.
//
// Under Node there is no MediaSource to play into. This records what startDash asked of
// it, raises "error" events the way Shaka does, and says how many channels the sound it
// is playing has. Pair it with installFakeHls, which defines the MediaSource.

import { __setShakaLoaderForTests } from "../app/resi/dash-player.js";

const CRITICAL = 2;

class FakePlayer {
  readonly calls: string[] = [];
  private onError: ((e: { detail: { severity: number; code: number } }) => void) | null = null;
  constructor() {
    FakeShaka.players.push(this);
  }
  attach(): Promise<void> {
    return Promise.resolve();
  }
  configure(config: { preferredAudio: { channelCount: number }[] }): void {
    this.calls.push(`channels ${config.preferredAudio[0]!.channelCount}`);
  }
  addEventListener(_: "error", fn: NonNullable<FakePlayer["onError"]>): void {
    this.onError = fn;
  }
  load(url: string): Promise<void> {
    this.calls.push(`load ${url}`);
    return FakeShaka.load();
  }
  getVariantTracks(): { active: boolean; channelsCount: number | null }[] {
    return [{ active: false, channelsCount: 99 }, { active: true, channelsCount: FakeShaka.channels }];
  }
  destroy(): Promise<void> {
    this.calls.push("destroy");
    return FakeShaka.letGo();
  }
  raise(code: number, severity = CRITICAL): void {
    this.onError?.({ detail: { severity, code } });
  }
}

export const FakeShaka = {
  /** Every player made since installFakeShaka. */
  players: [] as FakePlayer[],
  /** How many times the page asked for the library. */
  loads: 0,
  /** What load() does; a manifest that plays unless a test says otherwise. */
  load: (): Promise<void> => Promise.resolve(),
  /** Resolves when a destroyed player has let the element go. */
  letGo: (): Promise<void> => Promise.resolve(),
  channels: 8 as number | null,
};

/** Routes startDash to FakeShaka. Returns the undo. */
export function installFakeShaka(): () => void {
  Object.assign(FakeShaka, { players: [], loads: 0, load: () => Promise.resolve(), letGo: () => Promise.resolve(), channels: 8 });
  const library = { Player: Object.assign(FakePlayer, { isBrowserSupported: () => true }), util: { Error: { Severity: { RECOVERABLE: 1, CRITICAL } } } };
  __setShakaLoaderForTests((async () => (FakeShaka.loads++, library)) as unknown as Parameters<typeof __setShakaLoaderForTests>[0]);
  return () => __setShakaLoaderForTests(null);
}
