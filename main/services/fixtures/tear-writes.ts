// tear-writes.ts — a write that dies partway, as a full disk or a power cut does.
//
// One seam for every test that tears a write. atomicWrite writes through a file
// handle (fs.open, then the handle's writeFile, then sync), so a tear made only on
// fs.writeFile stopped reaching it and five copies of that tear went green over
// writers they no longer touched. This tears both.

import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

type Data = string | Uint8Array;
type Writer = (file: unknown, data: Data, ...rest: unknown[]) => Promise<void>;
type Opener = (file: unknown, ...rest: unknown[]) => Promise<{ writeFile: (data: Data, ...rest: unknown[]) => Promise<void> }>;

const head = (data: Data) => (typeof data === "string" ? data.slice(0, 3) : data.subarray(0, 3));
/** The error a full disk throws. */
export const enospc = (): Error => Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });

/**
 * Tear every write to a path `which` accepts: three bytes land, then it throws
 * ENOSPC. Covers fs.writeFile and fs.open's handle, so atomicWrite's scratch file
 * (`.<name>.<pid>.<n>.tmp`, beside the target) is torn too. Returns the undo.
 */
export function tearWrites(which: (file: string) => boolean = () => true): () => void {
  const realWrite = fsp.writeFile as unknown as Writer;
  const realOpen = fsp.open as unknown as Opener;
  const write: Writer = async (file, data, ...rest) => {
    if (!which(String(file))) return realWrite(file, data, ...rest);
    await realWrite(file, head(data));
    throw enospc();
  };
  const open: Opener = async (file, ...rest) => {
    const fh = await realOpen(file, ...rest);
    if (which(String(file))) {
      const real = fh.writeFile.bind(fh);
      fh.writeFile = async (data: Data) => {
        await real(head(data));
        throw enospc();
      };
    }
    return fh;
  };
  (fsp as unknown as { writeFile: Writer }).writeFile = write;
  (fsp as unknown as { open: Opener }).open = open;
  syncBuiltinESMExports();
  return () => {
    (fsp as unknown as { writeFile: Writer }).writeFile = realWrite;
    (fsp as unknown as { open: Opener }).open = realOpen;
    syncBuiltinESMExports();
  };
}

/** Run `body` with writes to paths `which` accepts tearing (see tearWrites). */
export async function tearing(which: (file: string) => boolean, body: () => Promise<void>): Promise<void> {
  const restore = tearWrites(which);
  try {
    await body();
  } finally {
    restore();
  }
}

type Renamer = (from: unknown, to: unknown) => Promise<void>;

/**
 * Run `body` with every rename onto a path `which` accepts failing EIO, as a
 * card that dies between two writes does: the scratch file is whole, and it
 * never reaches its place. Covers atomicWrite's last step.
 *
 * `landed`: the rename lands, and then the step fails EIO, as the directory
 * flush after a rename does on a failing card: the file holds the new bytes and
 * the writer was told it failed.
 */
export async function failRenames(which: (to: string) => boolean, body: () => Promise<void>, opts: { landed?: boolean } = {}): Promise<void> {
  const realRename = fsp.rename as unknown as Renamer;
  const rename: Renamer = async (from, to) => {
    if (!which(String(to))) return realRename(from, to);
    if (opts.landed) await realRename(from, to);
    throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
  };
  (fsp as unknown as { rename: Renamer }).rename = rename;
  syncBuiltinESMExports();
  try {
    await body();
  } finally {
    (fsp as unknown as { rename: Renamer }).rename = realRename;
    syncBuiltinESMExports();
  }
}
