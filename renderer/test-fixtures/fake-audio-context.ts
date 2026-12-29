// fake-audio-context.ts — a Web Audio context for a test of levels: every analyser gives
// `level`, and what was started, connected and let go is counted.

export function fakeAudioContext() {
  const ctx = {
    state: "running" as AudioContextState,
    sampleRate: 48_000,
    destination: {},
    /** What every analyser reads. */
    level: 0,
    /** Times an analyser was read. */
    reads: 0,
    /** Tones started and not stopped. */
    running: 0,
    /** Element sources made and not disconnected. */
    sources: 0,
    /** Anything was ever connected to the speakers. */
    heardAloud: false,
    resume: () => Promise.resolve(),
    close() {
      ctx.state = "closed";
      return Promise.resolve();
    },
    createMediaElementSource() {
      ctx.sources++;
      return { ...node(), disconnect: () => void ctx.sources-- };
    },
    createBufferSource: () => ({ ...node(), start: () => void ctx.running++, stop: () => void ctx.running-- }),
    createBuffer: () => ({ getChannelData: () => new Float32Array(1) }),
    createChannelSplitter: () => node(),
    createGain: () => node(),
    createAnalyser: () => ({ ...node(), getFloatTimeDomainData: (into: Float32Array) => (ctx.reads++, into.fill(ctx.level)) }),
  };
  const node = () => ({ connect: (to: unknown) => void (to === ctx.destination && (ctx.heardAloud = true)), disconnect() {} });
  return ctx;
}
