// fail-once.ts — one real fs step of a multi-step write fails, the rest run.
//
// For a test that stops an operation part-way as a real failure would: the files
// it wrote before the failing step stay on disk exactly as that failure leaves them.

import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";

/** Make `method` reject once with EIO, for the first call whose path `matches`
 *  (the destination, for rename). Returns the undo, which asserts it fired. */
export function failOnce(t: TestContext, method: "rm" | "rename", matches: (p: string) => boolean): () => void {
  const real = fsp[method] as (...a: unknown[]) => Promise<unknown>;
  let failed = false;
  t.mock.method(fsp, method, (async (...args: unknown[]) => {
    const p = String(args[method === "rename" ? 1 : 0]);
    if (!failed && matches(p)) {
      failed = true;
      throw Object.assign(new Error("injected"), { code: "EIO" });
    }
    return real(...args);
  }) as never);
  syncBuiltinESMExports();
  return () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.ok(failed, "the injected failure never fired");
  };
}
