// archive-routes.ts — the data archive: download, inspect, import.
//
// Separate from the config-snapshot routes in system-routes.ts, deliberately: the
// two bundles restore different things and must not be confused. `inspect` exists
// so the UI can state what an import will do before it does it — a count of
// "3 new, 41 already here" catches an archive from the wrong box while it is still
// a click away, where a confirmation dialog would be dismissed unread.

import { SERVICE_DISPOSITIONS, exportArchive, importArchive, inspectArchive } from "../archive/archive-bundle.js";
import { oneOf } from "../field-rules.js";
import { ServiceNotSavedError } from "../history-edit.js";
import { BodyTooLargeError, json, readRawBody, type RouteCtx, replyFailure } from "./context.js";
import { zonedDateKey } from "../app-timezone.js";
import { attachmentDisposition } from "../export-filename.js";

/** Dated in the app's zone, not the server's clock — see view-routes.exportFilename. */
export function archiveExportFilename(at: number): string {
  return `stage-archive-${zonedDateKey(at)}.zip`;
}

/**
 * An uploaded archive that will not import is a 400 naming why. Not every
 * failure is the upload's: an oversized one keeps its 413 (flattened to 400, it
 * told the operator their archive was malformed when it was simply too big),
 * a history file this box cannot read keeps its 503, and a service a recorder
 * has not saved yet keeps its 409.
 */
function failUpload(res: RouteCtx["res"], err: unknown): void {
  if (err instanceof BodyTooLargeError || err instanceof ServiceNotSavedError) throw err;
  replyFailure(res, err);
}

export async function archiveRoutes({ req, res, pathname, method }: RouteCtx): Promise<void> {
  if (method === "GET" && pathname === "/api/archive/export") {
    const { zip, findings } = await exportArchive();
    const fname = archiveExportFilename(Date.now());
    res.writeHead(200, {
      "Content-Type": "application/zip",
      "Content-Disposition": attachmentDisposition(fname),
      "Content-Length": String(zip.byteLength),
      // How many records an import of it would flag or refuse; the log names each.
      "X-Archive-Findings": String(findings.length),
    });
    res.end(Buffer.from(zip));
    return;
  }

  // What would an import do? Counts only — nothing is written.
  if (method === "POST" && pathname === "/api/archive/inspect") {
    try {
      json(res, await inspectArchive(await readRawBody(req)));
    } catch (err) {
      failUpload(res, err);
    }
    return;
  }

  if (method === "POST" && pathname === "/api/archive/import") {
    // The choice rides in a header because the body is the zip itself. It is one
    // mode for the whole import rather than a list of keys, which would grow past
    // the header limit once an archive holds a couple of hundred services. Absent
    // is skip; anything else it does not know is refused before the zip is read.
    const mode = oneOf(req.headers["x-archive-mode"] ?? "skip", "x-archive-mode", SERVICE_DISPOSITIONS);
    try {
      json(res, await importArchive(await readRawBody(req), { mode }));
    } catch (err) {
      failUpload(res, err);
    }
    return;
  }
}
