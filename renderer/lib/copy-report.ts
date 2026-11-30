import { copyWithToast } from "./clipboard";

/** Copy a service or baptism report and say whether it landed: a toast, and on failure a line on
 *  /log under `tag`. */
export function copyReport(text: string, tag: string): Promise<boolean> {
  return copyWithToast(text, { tag, ok: "Report copied to clipboard", fail: "Couldn't copy the report" });
}
