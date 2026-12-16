// cached-read.ts — one read shared by every caller while it is out, its answer
// kept for a while, and an invalidate() that no read already out can undo.
//
// A read that was out when invalidate() ran is discarded: it never fills the
// cache, and its callers are given a fresh read instead. Without that, a
// Companion export read from the old host landed after the host was changed and
// was served for five minutes, and a cue state read before a press was cached
// over the value the press produced.

export class CachedRead<T> {
  private cached: { at: number; value: T } | null = null;
  private inFlight: Promise<{ at: number; value: T }> | null = null;
  private generation = 0;

  constructor(
    private readonly opts: {
      ttlMs: number;
      read: () => Promise<T>;
      /** Whether an answer is cached at all: a failure, say, is not. Default: every answer. */
      keep?: (value: T) => boolean;
      now?: () => number;
    },
  ) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /**
   * The cached answer while it is fresh, else the read already out, else a new
   * one, with when it began. `force` drops what there is first, as
   * invalidate() does. A read that lands after an invalidate() is given up for
   * one fresh read, once: a cache invalidated on every round would otherwise
   * never answer.
   */
  async get(opts: { force?: boolean } = {}): Promise<{ at: number; value: T }> {
    if (opts.force) this.invalidate();
    for (let tries = 0; ; tries++) {
      const generation = this.generation;
      const c = this.cached;
      if (c && this.now() - c.at < this.opts.ttlMs) return c;
      const landed = await (this.inFlight ?? this.start());
      if (generation === this.generation || tries > 0) return landed;
    }
  }

  /** The cached answer, fresh or not, without reading. */
  peek(): T | null {
    return this.cached?.value ?? null;
  }

  invalidate(): void {
    this.cached = null;
    this.inFlight = null;
    this.generation++;
  }

  private start(): Promise<{ at: number; value: T }> {
    const generation = this.generation;
    // When the read BEGAN, not when it landed: the values are as old as the start
    // of the read, and a slow one stamped at its end stays cached for a whole ttl
    // longer than it was fresh.
    const at = this.now();
    const read: Promise<{ at: number; value: T }> = this.opts
      .read()
      .then((value) => {
        const entry = { at, value };
        if (generation === this.generation && (this.opts.keep?.(value) ?? true)) this.cached = entry;
        return entry;
      })
      .finally(() => {
        if (this.inFlight === read) this.inFlight = null;
      });
    this.inFlight = read;
    return read;
  }
}
