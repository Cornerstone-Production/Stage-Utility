import type { VariableResult } from "./companion-api.js";
import { errorMessage } from "./errors.js";

/**
 * Read each ref through `read`, in order. Never rejects: a rejected read is
 * that ref's `{ error }`. `batch` caps how many are in flight (unset: all);
 * `stop` is asked of each finished batch, and true reads no further batch.
 */
export async function readEach(
  refs: readonly string[],
  read: (ref: string) => Promise<VariableResult>,
  opts: { batch?: number; stop?: (results: VariableResult[]) => boolean } = {},
): Promise<{ ref: string; result: VariableResult }[]> {
  const size = opts.batch ?? Math.max(refs.length, 1);
  const out: { ref: string; result: VariableResult }[] = [];
  for (let i = 0; i < refs.length; i += size) {
    const batch = await Promise.all(
      refs.slice(i, i + size).map(async (ref) => {
        try {
          return { ref, result: await read(ref) };
        } catch (err) {
          return { ref, result: { error: errorMessage(err) } };
        }
      }),
    );
    out.push(...batch);
    if (opts.stop?.(batch.map((b) => b.result))) break;
  }
  return out;
}
