// use-patch-file.ts — the patch file as a page reads it: once, then live on patch:updated,
// and read again by itself when the read fails (useRereadChannel). /patch and the stage plots
// pages both use it.

import type { PatchFile } from "@main/types/patch";

import { useRereadChannel, type ChannelReread } from "./use-reread-channel";

/** How long after a failed read the patch is read again: a minute, doubling to fifteen. Mutable for a test. */
export const PATCH_REREAD = { firstMs: 60_000, maxMs: 15 * 60_000 };

/** `file`: the newest patch an answer or a push delivered, or null. */
export type PatchFileRead = Omit<ChannelReread<PatchFile>, "value"> & { file: PatchFile | null };

/** `read` must be memoised. `tag` and `what` word the /log line: "could not read {what}: {reason}". */
export function usePatchFile(read: () => Promise<PatchFile | null | undefined>, tag: string, what: string): PatchFileRead {
  const { value: file, ...rest } = useRereadChannel(read, "patch:updated", tag, what, PATCH_REREAD);
  return { file, ...rest };
}
