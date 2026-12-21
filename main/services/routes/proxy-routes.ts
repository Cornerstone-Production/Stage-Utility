// Proxy media so kiosks need no credentials or network route to PCO, ProPresenter or ProdCom.

import { isNotFound } from "../errors.js";
import { replyMessage } from "../reply-error.js";
import * as fs from "fs/promises";
import * as http from "http";

import { type RouteCtx, json, error } from "./context.js";
import { logAuthed } from "./log-routes.js";
import { stageController } from "../stage-controller.js";
import { propresenterManager } from "../propresenter-service.js";
import { prodcomService } from "../prodcom-service.js";
import { THUMBNAIL_QUALITY as PROPRESENTER_THUMBNAIL_QUALITY } from "../propresenter-service.js";
import { photoSizeFor } from "../avatar-geometry.js";

// Small FIFO cache of ProPresenter slide thumbnails, keyed by the per-slide
// cache-bust token. Lets multiple displays showing the same slide share one
// upstream fetch instead of each hitting ProPresenter.
const thumbnailCache = new Map<string, { buf: Buffer; contentType: string }>();

type Thumbnail = { buf: Buffer; contentType: string } | { error: string };

/** GET one thumbnail from ProPresenter, resolving only once the body is complete.
 *  Never rejects — the caller turns an `error` into a 502. */
function fetchThumbnail(host: string, port: number, path: string): Promise<Thumbnail> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (r: Thumbnail) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    const upstream = http.get({ host, port, path, timeout: 5000 }, (up) => {
      if ((up.statusCode ?? 0) >= 400) {
        up.resume();
        done({ error: `HTTP ${up.statusCode}` });
        return;
      }
      const contentType = up.headers["content-type"] ?? "image/jpeg";
      const chunks: Buffer[] = [];
      up.on("data", (c: Buffer) => chunks.push(c));
      up.on("end", () => done({ buf: Buffer.concat(chunks), contentType }));
      up.on("error", (e) => done({ error: e.message }));
    });
    upstream.on("timeout", () => upstream.destroy(new Error("timeout")));
    upstream.on("error", (e) => done({ error: e.message }));
  });
}

export async function proxyRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, url, method } = c;
    // Resolve the attachment by filename so the same object follows each week’s plan.
    if (method === "GET" && pathname === "/api/pco/attachment") {
      const match = url.searchParams.get("match") ?? "";
      try {
        let att = await stageController.findPlanAttachment(match);
        if (!att) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("No matching attachment on the current plan");
          return;
        }
        const { attachmentEtag, attachmentVersion, etagMatches, getAttachmentFile, mimeForExt } = await import("../pco-attachment-cache.js");
        const cacheControl = "private, max-age=300";
        // The second pass handles an attachment replaced between resolving and reading it.
        for (let pass = 1; ; pass++) {
          const cur = att;
          // The version distinguishes a replaced attachment from a cached one.
          const version = attachmentVersion(cur.updatedAt, cur.fileSizeBytes);
          const etag = attachmentEtag(cur.id, version);
          if (etagMatches(req.headers["if-none-match"], etag)) {
            // The display already has these bytes: no download, no body.
            res.writeHead(304, { ETag: etag, "Cache-Control": cacheControl });
            res.end();
            return;
          }
          const file = await getAttachmentFile(
            cur.id,
            cur.contentType,
            cur.filename,
            async (opts) => (await stageController.openPlanAttachment(cur.id, version ? { ...opts, version } : opts)).url,
            version,
          );
          if (!file) {
            res.writeHead(502, { "Content-Type": "text/plain" });
            res.end("Could not download attachment from Planning Center");
            return;
          }
          let data: Buffer;
          try {
            data = await fs.readFile(file.path);
          } catch (err) {
            if (pass === 1 && isNotFound(err)) {
              const fresh = await stageController.findPlanAttachment(match);
              if (fresh) {
                att = fresh;
                continue;
              }
            }
            throw err;
          }
          res.writeHead(200, {
            "Content-Type": mimeForExt(file.ext),
            // Displays revalidate with `cache: "no-cache"` even within max-age.
            // A new plan has a new URL.
            ETag: etag,
            "Cache-Control": cacheControl,
          });
          res.end(data);
          return;
        }
      } catch (err) {
        error(res, `Attachment error: ${replyMessage(err)}`, 500);
      }
      return;
    }

    // ── PCO photo proxy (replaces stage-photo:// in standalone mode) ──────
    if (method === "GET" && pathname === "/photos") {
      const photoUrl = url.searchParams.get("u");
      if (!photoUrl) {
        error(res, "u query param required");
        return;
      }
      try {
        const { getSizedPhotoPath } = await import("../photo-cache.js");
        const size = photoSizeFor(Number(url.searchParams.get("s")));
        // searchParams has decoded once. Decoding again would turn %23 into a fragment.
        const photo = await getSizedPhotoPath(photoUrl, size);
        if (!photo) {
          res.writeHead(404);
          res.end("Photo not found");
          return;
        }
        const ext = photo.path.split(".").pop()?.toLowerCase() ?? "jpg";
        const mime =
          ext === "png" ? "image/png" : ext === "gif" ? "image/gif" : "image/jpeg";
        const data = await fs.readFile(photo.path);
        // PCO avatar URLs include the upload time, so the image is immutable.
        // Use no-cache on a fallback so the next load can retry the requested size.
        res.writeHead(200, {
          "Content-Type": mime,
          "Cache-Control": photo.fellBack ? "no-cache" : "public, max-age=31536000, immutable",
        });
        res.end(data);
      } catch (err) {
        error(res, `Photo error: ${replyMessage(err)}`, 500);
      }
      return;
    }

    if (method === "GET" && pathname === "/api/propresenter/thumbnail") {
      const target = propresenterManager.getThumbnailTarget(url.searchParams.get("i"));
      if (!target) {
        res.writeHead(503);
        res.end("ProPresenter not connected / no active slide");
        return;
      }
      const cacheKey = url.searchParams.get("k") || `${target.uuid}:${target.index}`;
      const hit = thumbnailCache.get(cacheKey);
      if (hit) {
        res.writeHead(200, { "Content-Type": hit.contentType, "Cache-Control": "no-store" });
        res.end(hit.buf);
        return;
      }
      const path = `/v1/presentation/${encodeURIComponent(target.uuid)}/thumbnail/${target.index}?quality=${PROPRESENTER_THUMBNAIL_QUALITY}`;
      const fetched = await fetchThumbnail(target.host, target.port, path);
      if ("error" in fetched) {
        res.writeHead(502);
        res.end(`ProPresenter thumbnail error: ${fetched.error}`);
        return;
      }
      if (thumbnailCache.size >= 16) {
        const firstKey = thumbnailCache.keys().next().value;
        if (firstKey !== undefined) thumbnailCache.delete(firstKey);
      }
      thumbnailCache.set(cacheKey, { buf: fetched.buf, contentType: fetched.contentType });
      res.writeHead(200, { "Content-Type": fetched.contentType, "Cache-Control": "no-store" });
      res.end(fetched.buf);
      return;
    }

    // getBuffer is the redacted read and must agree with the broadcast.
    if (method === "GET" && pathname === "/api/prodcom/transcript") {
      json(res, prodcomService.getBuffer());
      return;
    }

    if (method === "GET" && pathname === "/api/prodcom/channels") {
      json(res, prodcomService.getChannels());
      return;
    }

    // The raw transcript uses the log token.
    if (method === "GET" && pathname === "/api/prodcom/transcript/raw") {
      if (!logAuthed(url)) {
        error(res, "unauthorized", 401);
        return;
      }
      json(res, prodcomService.getRawBuffer());
      return;
    }

    if (method === "POST" && pathname === "/api/prodcom/transcript/clear") {
      prodcomService.clearTranscript();
      json(res, { ok: true });
      return;
    }

}
