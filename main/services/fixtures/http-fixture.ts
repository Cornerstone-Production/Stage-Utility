// http-fixture.ts — serveOnSocket (socket-server.ts) with the whole request body
// handed to the handler first.
//
// A fixture keeps its own per-request state machine (fake-cloudflare's accounts,
// publish-receiver's scripted answers); only this shell is shared. A server that
// reads a request body incrementally while it streams a response (the
// ProPresenter stub) is not this shape and uses serveOnSocket directly.

import type http from "node:http";

import { serveOnSocket } from "./socket-server.js";

export interface HttpFixture {
  port: number;
  origin: string;
  /** Drops every open socket first, so a held-open response cannot hang the close. */
  close(): Promise<void>;
}

/** Collect a request's body. Rejects if the request errors or is aborted. */
function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
    req.on("aborted", () => reject(new Error("request aborted before its body ended")));
  });
}

/** Listen on a free loopback port; `handler` runs once the body has arrived. */
export async function startHttpFixture(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void,
): Promise<HttpFixture> {
  const server = await serveOnSocket((req, res) => {
    readBody(req).then(
      (body) => handler(req, res, body),
      () => res.destroy(),
    );
  });
  return { port: server.port, origin: `http://${server.host}`, close: server.close };
}
