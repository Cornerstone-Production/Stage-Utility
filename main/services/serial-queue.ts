// serial-queue.ts — run async work one piece at a time, in the order it was queued.
//
// No Node imports, so the browser runs it too (the renderer imports it as
// `@main/services/serial-queue`): a page whose writes each answer with the whole
// list must install those answers in the order it sent them, and the server's
// stores need the same guarantee for their read-modify-writes.

/** Serialises calls so a store's read-modify-write cannot interleave. */
export class WriteQueue {
  private chain: Promise<unknown> = Promise.resolve();

  /** Run `fn` after all prior queued work settles (success or failure). */
  enqueue<R>(fn: () => Promise<R>): Promise<R> {
    const result = this.chain.then(fn, fn);
    // Keep the chain alive even if a write rejects.
    this.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
