// file-exists.ts — "is there a file at this path", with one policy for a failure.
//
// Only ENOENT means "not there"; any other failure is thrown. Server-only (node:fs).

import * as fs from "node:fs/promises";

import { isNotFound } from "./errors.js";

/** Whether `file` exists. False only for a path that is not there; any other
 *  failure to look is thrown. */
export async function fileExists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}
