// LAN HTTP server on port 8788.
// Serves public/control.html at GET / and the /api/* endpoints.
// No CORS: only pages on this server's own origin read it. Tracks sockets for
// clean shutdown.

import { errorMessage } from "./errors.js";
import { Refused } from "./refused.js";
import { replyMessage, replyStatus } from "./reply-error.js";
import { scrub, scrubCause, scrubError } from "./scrub.js";
import * as http from "http";
import * as net from "net";
import { displayLeaving, presenceSnapshot } from "./display-presence.js";
import { buildHistoryWorkbook, historyFileName, type HistorySheet } from "./history-export.js";
import { serverPort } from "./server-port.js";
import { buildVersionPayload, describePortHolder, rawPortHolder } from "./port-holder.js";
import { getUserDataPath } from "./app-paths.js";
import { getLanIp } from "./lan-ip.js";
import { hostNames } from "./host-names.js";
import { handlePresenceHeartbeat, openEventStream, pollEvents, reportSubscription, startEventStream, stopEventStream } from "./event-stream.js";
import { serveControlPage, tryServeStatic } from "./static-files.js";
import { escapeHtml } from "./html-escape.js";
import { hostNameRoutes } from "./routes/host-name-routes.js";
import { legacyApiRoutes } from "./routes/legacy-api-routes.js";
import { legacyPageRoutes } from "./routes/legacy-page-routes.js";
import { logRoutes } from "./routes/log-routes.js";
import { appIconRoutes } from "./routes/app-icon-routes.js";
import { LAYOUT_IMAGE_DIR, saveLayoutImage, readLayoutImage } from "./layout-image-store.js";
import { BRANDING_IMAGE_DIR } from "./branding-image-store.js";
import { readImage, storedImageHeaders } from "./image-files.js";
import { STAGEPLOT_IMAGE_DIR } from "./stageplots-files.js";
import { stageplotsRoutes } from "./routes/stageplots-routes.js";
import { stageController } from "./stage-controller.js";
import { SERVER_VERSION } from "./server-version.js";
import { type RouteCtx, json, error, readBodyOrEmpty, refuseCrossOrigin, replyFailure, MAX_IMAGE_BODY_BYTES } from "./routes/context.js";
import { statusRoutes } from "./routes/status-routes.js";
import { clientLogRoutes } from "./routes/client-log-routes.js";
import { historyRoutes } from "./routes/history-routes.js";
import { archiveRoutes } from "./routes/archive-routes.js";
import { proxyRoutes } from "./routes/proxy-routes.js";
import { stateRoutes } from "./routes/state-routes.js";
import { serviceCueRoutes } from "./routes/servicecue-routes.js";
import { serviceCuePublishRoutes } from "./routes/servicecue-publish-routes.js";
import { viewRoutes } from "./routes/view-routes.js";
import { planRoutes } from "./routes/plan-routes.js";
import { integrationRoutes } from "./routes/integration-routes.js";
import { rosstalkRoutes } from "./routes/rosstalk-routes.js";
import { automationRoutes } from "./routes/automation-routes.js";
import { cueRoutes } from "./routes/cue-routes.js";
import { displaySettingsRoutes } from "./routes/display-settings-routes.js";
import { kioskDeviceRoutes } from "./routes/kiosk-device-routes.js";
import { startKioskResponder, stopKioskResponder, type ResponderOptions } from "./kiosk-responder.js";
import { settingsStore, type SettingsData } from "./settings-store.js";
import { randomUUID } from "node:crypto";
import { systemRoutes } from "./routes/system-routes.js";
import { brandingRoutes } from "./routes/branding-routes.js";
import { presetRoutes } from "./routes/preset-routes.js";
import { boardRoutes } from "./routes/board-routes.js";
import { calendarRoutes } from "./routes/calendar-routes.js";
import { videoRoutes } from "./routes/video-routes.js";
import { videoProxyRoutes } from "./routes/video-proxy-routes.js";
import { messagesRoutes } from "./routes/messages-routes.js";
import { homeRoutes } from "./routes/home-routes.js";
import { plural } from "./plural.js";
import { armTimeout, cleared } from "./timers.js";

/**
 * The folders of uploads served as they are stored, each with its reader. A
 * folder not listed is never served: stage-plot PDF originals
 * (stageplot-originals/) are kept for backups and deliberately absent.
 * Branding images used to ride in stage:state as base64 and were 77% of every
 * broadcast; layout images are read by their own store's stricter reader.
 */
const STORED_IMAGE_FOLDERS = new Map<string, (file: string) => Promise<{ data: Buffer; mime: string } | null>>([
  [LAYOUT_IMAGE_DIR, readLayoutImage],
  [BRANDING_IMAGE_DIR, (file) => readImage(BRANDING_IMAGE_DIR, file)],
  [STAGEPLOT_IMAGE_DIR, (file) => readImage(STAGEPLOT_IMAGE_DIR, file)],
]);

/**
 * Route modules, in dispatch order. Order is load-bearing: a module that
 * responds ends the request, and some paths are matched by prefix.
 *
 * A list plus one loop, rather than fifteen hand-written
 * `await x(c); if (res.headersSent) return;` pairs. dispatch.test.ts was written
 * BECAUSE a missed headersSent check once took the whole server down, and it
 * models the dispatcher as exactly this loop — but the production code was not a
 * loop, so the test pinned a contract it never actually exercised. Exported so it
 * can run over the real list.
 */
export const ROUTE_MODULES: readonly ((c: RouteCtx) => Promise<void>)[] = [
  statusRoutes,
  clientLogRoutes,
  historyRoutes,
  archiveRoutes,
  proxyRoutes,
  stateRoutes,
  serviceCueRoutes,
  serviceCuePublishRoutes,
  viewRoutes,
  planRoutes,
  integrationRoutes,
  rosstalkRoutes,
  automationRoutes,
  cueRoutes,
  displaySettingsRoutes,
  kioskDeviceRoutes,
  systemRoutes,
  brandingRoutes,
  presetRoutes,
  boardRoutes,
  calendarRoutes,
  videoRoutes,
  messagesRoutes,
  homeRoutes,
  hostNameRoutes,
  stageplotsRoutes,
] as const;

/**
 * Route modules that must run BEFORE the static renderer build is offered.
 *
 * ROUTE_MODULES above is dispatched after it, which is right for /api/* but
 * wrong for a PAGE the server draws itself: the static arm serves the SPA shell
 * for any unknown path, so /log would be swallowed by it and never reach a
 * handler placed later.
 *
 * A list and a loop, not one hand-written call, for the same reason ROUTE_MODULES
 * is: dispatch.test.ts walks routes/ and requires every module it finds to be in
 * one of these two lists, and a module dispatched by a bespoke line would have to
 * be excused by name — which is how a coverage scan stops covering anything.
 *
 * videoProxyRoutes belongs here for the same reason logRoutes does: none of
 * `/video/<feedId>/whep|whip|<file>` starts with /api/, so the static-build
 * arm below would serve the SPA shell for every one of them.
 *
 * legacyPageRoutes and legacyApiRoutes are first: a moved page or API path
 * (/scriptview…, /api/scriptview…) is redirected before anything else looks at
 * it, so no later module is asked about the old path.
 */
export const EARLY_ROUTE_MODULES: readonly ((c: RouteCtx) => Promise<void>)[] = [legacyPageRoutes, legacyApiRoutes, logRoutes, videoProxyRoutes, appIconRoutes] as const;

const PORT = serverPort();
// "Friendly" port so operators can browse without typing the port. We bind it in
// ADDITION to PORT (8788 always stays up for Companion + existing links). Default
// 80; set STAGE_UTILITY_FRIENDLY_PORT=0 to disable. Binding is best-effort — if the
// process lacks privilege (non-root, no CAP_NET_BIND_SERVICE) or the port is taken,
// we log and keep serving PORT rather than failing to start.
const FRIENDLY_PORT = process.env.STAGE_UTILITY_FRIENDLY_PORT !== undefined
  ? Number(process.env.STAGE_UTILITY_FRIENDLY_PORT)
  : 80;

/** The answer to a request by a name not on the list: what is wrong and how to
 *  fix it, as a page for a browser and as JSON for anything else. The page
 *  reloads itself, so a screen opened by a name not yet listed picks up the
 *  name once the operator adds it. */
function refuseHostName(req: http.IncomingMessage, res: http.ServerResponse, name: string): void {
  const sentence =
    `This server does not answer to the name ${name}. If that name is yours, open the server by its ` +
    "IP address, go to Settings, Advanced, Host names, and add it.";
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (String(req.headers.accept ?? "").includes("text/html")) {
    res.writeHead(403, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="30"><title>Not this server's name</title><body style="font-family:system-ui;background:#0a0a0a;color:#eee;padding:2rem"><p>${escapeHtml(sentence)}</p>`);
    return;
  }
  error(res, sentence, 403);
}

// hostnameOf / isCrossOrigin live in http-origin.ts, because the cue routes'
// browser exemption has to be the SAME check — a second, looser copy of it in
// cue-tokens.ts is how curl with one header minted itself a token. Re-exported
// here so remote-server.test.ts and every existing importer keep their path.
export { hostnameOf, isCrossOrigin } from "./http-origin.js";

/** Methods that change server state, and so must be same-origin. */
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** What an unhandled throw out of a route module answers: replyStatus's rule, 500 unless the error says otherwise. */
export const handlerErrorStatus = (err: unknown): number => replyStatus(err);

/**
 * The machine-readable `code` a thrown error's response carries, alongside
 * its human sentence — ServiceIsLiveError and NoRawRowsError both declare
 * one, and a caller cannot tell one 409 refusal from a different one by
 * status code alone (the Baptisms header's own live-vs-no-raw-rows handling
 * depends on this exact line: forwarding a 500's own errno by mistake there
 * would read a plain filesystem failure as "this service is live").
 *
 * Only forwarded for a status this server actually recognises (see
 * handlerErrorStatus): an arbitrary failure that maps to the generic 500 can
 * carry a Node errno of its own (`err.code === "EACCES"`, say) that must
 * never reach the wire — a caller has no business branching on a code this
 * server never promised to mean anything.
 *
 * EXPORTED beside handlerErrorStatus for the same reason: a route test can
 * assert what a throw's own `code` becomes without writing a second copy of
 * this rule, and callRoute stops at the route, so the only alternative is a
 * test that restates the mapping and then agrees with itself.
 */
export function handlerErrorCode(err: unknown, status: number): string | undefined {
  // 503 is a data file the server could not read; its code is that errno.
  if (status === 500 || status === 503) return undefined;
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

// Per-request logging is off unless STAGE_UTILITY_DEBUG=1 — it's one line per HTTP
// request and the launchd/systemd stdout log is often unrotated (grows until reboot).
const DEBUG_HTTP = process.env.STAGE_UTILITY_DEBUG === "1";

/**
 * What the discovery responder is started with, wired to the stage controller:
 * the id it answers with is the controller's live copy (so New server id takes
 * effect at once, no socket rebind), and what the duplicate-id check finds goes
 * back there, to reach Home and Advanced through StageState. Exported so a test
 * can hold the wiring to that, rather than only the parts on either side of it.
 */
export function discoveryOptions(
  settings: Pick<SettingsData, "appName" | "kioskDiscoveryPort" | "serverId">,
  url: () => string,
): ResponderOptions {
  const minted = settings.serverId ?? "";
  return {
    serverId: () => stageController.getState().serverIdentity.id ?? minted,
    serverName: settings.appName || "Stage Utility",
    url,
    port: settings.kioskDiscoveryPort,
    onCheck: (state) => stageController.setDuplicateCheck(state),
  };
}

export class RemoteServer {
  private server: http.Server | null = null;
  private friendlyServer: http.Server | null = null;
  private friendlyRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private sockets = new Set<net.Socket>();

  getLanUrl(): string {
    return `http://${getLanIp()}:${PORT}`;
  }

  /**
   * Bring up the kiosk discovery responder, if it is switched on.
   *
   * Off by default — see kioskDiscovery in settings-store.ts for why a fresh
   * install must not answer. The server id is minted on first use and changes
   * only when the operator says so (see serverId in settings-store.ts): every
   * binding on every device refers to it.
   */
  private async startDiscovery(overrides: Partial<ResponderOptions> = {}): Promise<void> {
    try {
      const settings = await settingsStore.load();
      if (!settings.kioskDiscovery) return;
      let serverId = settings.serverId;
      if (!serverId) {
        serverId = randomUUID();
        await settingsStore.patch({ serverId });
        console.log(`[remote-server] made this server's id ${scrub(serverId)}; screens set up here will bind to it`);
      }
      stageController.setServerId(serverId);
      // `overrides` is for a test: where the check goes and how fast, never the wiring.
      startKioskResponder({ ...discoveryOptions({ ...settings, serverId }, () => this.getLanUrl()), ...overrides });
    } catch (err) {
      // Reported, never fatal: a server that cannot answer discovery still runs
      // every display already bound to it.
      console.warn("[remote-server] kiosk discovery did not start:", scrubError(err));
    }
  }

  /**
   * Bind the main port, tolerating a previous instance that has not let go yet.
   *
   * This used to reject straight into an unhandled rejection, which exited with a
   * bare EADDRINUSE stack trace. Under `Restart=always` that becomes an
   * unrecoverable loop: systemd relaunches, the port is still held, it dies
   * again, forever — and the log shows a stack trace rather than the one fact
   * that resolves it, which is WHICH process holds the port.
   *
   * The friendly port (80) has always retried for exactly this reason. The main
   * port now does too, and says what is in the way.
   */
  private async listenWithRetry(): Promise<void> {
    const RETRY_MS = 2000;
    const GIVE_UP_AFTER_MS = 60_000;
    const started = Date.now();
    // The HTTP probe in describePortHolder runs at most once per bind attempt —
    // on the first EADDRINUSE — never on every 2s retry.
    let described = false;
    let description: string | null = null;

    for (;;) {
      try {
        await new Promise<void>((resolve, reject) => {
          // Both handlers are removed on either outcome. Passing the success
          // callback to listen() instead left one registered per failed attempt,
          // and every one of them fired once the port finally freed - three
          // retries produced three "listening" lines for a single bind.
          const onListening = () => {
            this.server!.removeListener("error", onError);
            console.log(`[remote-server] listening on 0.0.0.0:${scrub(PORT)} (LAN: ${scrub(this.getLanUrl())})`);
            void this.startDiscovery();
            resolve();
          };
          const onError = (err: NodeJS.ErrnoException) => {
            this.server!.removeListener("listening", onListening);
            reject(err);
          };
          this.server!.once("listening", onListening);
          this.server!.once("error", onError);
          this.server!.listen(PORT, "0.0.0.0");
        });
        return;
      } catch (err) {
        const e = err as NodeJS.ErrnoException;
        if (e.code !== "EADDRINUSE") throw err;

        if (!described) {
          described = true;
          description = await describePortHolder(PORT);
          console.warn(`[remote-server] port ${scrub(PORT)} in use — ${scrub(description)}`);
        }

        const waited = Date.now() - started;
        if (waited >= GIVE_UP_AFTER_MS) {
          console.error(
            `[remote-server] port ${scrub(PORT)} is still held after ${scrub(Math.round(waited / 1000))}s. ` +
              `Holder: ${scrub(description ?? rawPortHolder(PORT))}. ` +
              `Stop that process (kill its pid, or: sudo fuser -k ${scrub(PORT)}/tcp) and start the service again.`,
          );
          throw err;
        }
        console.warn(
          `[remote-server] port ${scrub(PORT)} in use, retrying in ${scrub(RETRY_MS / 1000)}s ` +
            `(${scrub(Math.round(waited / 1000))}s so far). Holder: ${scrub(rawPortHolder(PORT))}`,
        );
        await new Promise<void>((r) => armTimeout(r, RETRY_MS));
      }
    }
  }

  async start(): Promise<void> {
    if (this.server) return;

    // Before the first request: until it has loaded, every name is answered.
    hostNames.setPublicUrlSource(() => stageController.getState().publicUrl ?? null);
    await hostNames.init();
    // Push state to SSE clients on every broadcast so the phone page can use
    // EventSource instead of polling.
    startEventStream();

    const trackConn = (socket: net.Socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    };

    // One request handler, shared by both listeners (PORT + the friendly port).
    this.server = http.createServer(this.handle);
    this.server.on("connection", trackConn);

    await this.listenWithRetry();

    // Friendly port (e.g. 80) so the LAN URL needs no port. Bound in addition to
    // PORT and self-healing: if it can't bind right now (e.g. the previous process
    // hasn't released it yet across a restart), keep serving PORT and RETRY in the
    // background until it succeeds — never fatal, and it reclaims 80 within seconds
    // of it becoming free. With the privilege granted (CAP_NET_BIND_SERVICE on prod)
    // the only failure mode is that transient restart race, which the retry closes.
    if (FRIENDLY_PORT && FRIENDLY_PORT !== PORT) {
      this.bindFriendlyPort(trackConn);
    }
  }

  private bindFriendlyPort(
    trackConn: (socket: net.Socket) => void,
    attempt = 0,
  ): void {
    const friendly = http.createServer(this.handle);
    friendly.on("connection", trackConn);
    friendly.once("error", (err: NodeJS.ErrnoException) => {
      friendly.close();
      // Log the actionable reason once (first failure); stay quiet on subsequent retries.
      if (attempt === 0) {
        const why = err.code === "EACCES"
          ? `no privilege to bind port ${FRIENDLY_PORT} (Linux: re-run 'sudo ./scripts/install.sh' to grant CAP_NET_BIND_SERVICE)`
          : err.code === "EADDRINUSE"
            ? `port ${FRIENDLY_PORT} still in use (likely a restart releasing it)`
            : err.message;
        console.warn(`[remote-server] port ${scrub(FRIENDLY_PORT)} not bound yet — ${scrubCause(why)}. Serving :${scrub(PORT)} and retrying in the background.`);
      }
      // Fast retries first (covers the restart-release race), then back off — but
      // never give up, so 80 is reclaimed the moment it frees up.
      const next = attempt + 1;
      const delay = next <= 5 ? 1000 : next <= 15 ? 5000 : 30000;
      this.friendlyRetryTimer = armTimeout(() => this.bindFriendlyPort(trackConn, next), delay);
      this.friendlyRetryTimer.unref?.();
    });
    friendly.listen(FRIENDLY_PORT, "0.0.0.0", () => {
      this.friendlyServer = friendly;
      this.friendlyRetryTimer = cleared(this.friendlyRetryTimer);
      console.log(`[remote-server] also listening on 0.0.0.0:${scrub(FRIENDLY_PORT)} (port-free URL)${scrub(attempt > 0 ? ` — bound after ${plural(attempt, "retry", "retries")}` : "")}`);
    });
  }

  async stop(): Promise<void> {
    console.log("[remote-server] stopping");
    stopKioskResponder();
    stopEventStream();
    await hostNames.stop();
    // Force-close all tracked sockets so the server shuts down promptly.
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();

    this.friendlyRetryTimer = cleared(this.friendlyRetryTimer);
    if (this.friendlyServer) {
      await new Promise<void>((resolve) => this.friendlyServer!.close(() => resolve()));
      this.friendlyServer = null;
    }

    await new Promise<void>((resolve) => {
      if (!this.server) {
        resolve();
        return;
      }
      this.server.close(() => resolve());
      this.server = null;
    });
    console.log("[remote-server] stopped");
  }

  /**
   * Every request on both listeners, from the first header to the error mapping.
   *
   * A property rather than a closure inside start(), so a test can serve exactly
   * this on a real socket: what the browser is told about other origins, the
   * write gate and the thrown-error statuses all happen here, and a route test
   * calls handleRequest, after every one of them.
   */
  readonly handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    // `//`, `//x:99999/` and `http://[/` are request targets HTTP carries and
    // URL refuses. Thrown here, outside the try below, each was an unhandled
    // rejection and a request that never got an answer.
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
    } catch {
      error(res, "bad request path", 400);
      return;
    }
    const pathname = url.pathname;

    if (DEBUG_HTTP) console.log(`[remote-server] ${scrub(req.method)} ${scrub(pathname)}`);

    // A request by a name this server does not answer to is the shape of DNS
    // rebinding: a page whose own hostname was made to resolve here. Checked
    // before anything else, every method, because a rebinding page's reads send
    // no Origin and would otherwise read everything. Recorded, and refused only
    // while refusal is on: see host-names.ts.
    const host = hostNames.check(req.headers.host, {
      method: req.method,
      path: pathname,
      from: req.socket?.remoteAddress,
      userAgent: req.headers["user-agent"],
    });
    if (!host.answer) {
      refuseHostName(req, res, host.name ?? "");
      return;
    }

    // The type each response names is the type the browser uses. Without it a
    // browser may sniff an upload or an error body into something it will run.
    res.setHeader("X-Content-Type-Options", "nosniff");

    // No Access-Control-* header, on any response. Every page this server
    // serves calls it from its own origin, where CORS never applies, so the only
    // thing such a header can do is let a page on ANOTHER origin read the
    // answer. `Access-Control-Allow-Origin: *` did exactly that for every route,
    // the log included: any website a staff member opened on the LAN could read
    // the app's state.
    //
    // A cross-site preflight is therefore answered without permission, and the
    // browser refuses to send the request it was asking about.
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // Enforcement, independent of the preflight: writes must be same-origin. A
    // request with no Origin is not a browser's cross-site request (Companion,
    // curl, a script), so it passes — see isCrossOrigin.
    if (MUTATING_METHODS.has(req.method ?? "") && refuseCrossOrigin({ req, res, method: req.method ?? "", pathname })) return;

    try {
      await this.handleRequest(req, res, pathname, url, req.method ?? "GET");
    } catch (err) {
      const msg = errorMessage(err);
      const status = handlerErrorStatus(err);
      const code = handlerErrorCode(err, status);
      // A refusal is the caller's mistake, said in words: not a handler fault.
      if (err instanceof Refused) console.info(`[remote-server] refused ${scrub(pathname)}: ${scrubCause(msg)}`);
      else console.error(`[remote-server] handler error ${scrub(pathname)}: ${scrubCause(msg)}`);
      // The reader paused an over-limit body rather than destroying the socket,
      // so the response reaches the client; closing after it releases the rest.
      if (status === 413) res.setHeader("Connection", "close");
      error(res, replyMessage(err), status, code);
    }
  };

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    _url: URL,
    method: string,
  ): Promise<void> {
    // ── Stored images (layout objects, branding, stage-plot backgrounds) ──
    // Served before static so the SPA fallback doesn't swallow them. The name
    // is a content hash, so the answer is immutable and cached forever.
    {
      const stored = /^\/([a-z-]+)\/([^/]+)$/.exec(pathname);
      const read = method === "GET" && stored ? STORED_IMAGE_FOLDERS.get(stored[1]) : undefined;
      if (stored && read) {
        const img = await read(decodeURIComponent(stored[2]));
        if (!img) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("Not found");
          return;
        }
        res.writeHead(200, storedImageHeaders(img.mime, "public, max-age=31536000, immutable"));
        res.end(img.data);
        return;
      }
    }
    if (method === "POST" && pathname === "/api/layout-images") {
      // The body IS the image, base64'd — the plain-JSON cap sits below what the
      // layout image store itself accepts.
      const body = await readBodyOrEmpty(req, MAX_IMAGE_BODY_BYTES);
      if (typeof body.dataUrl !== "string") {
        error(res, "body.dataUrl (base64 data:image/… URL) required");
        return;
      }
      try {
        json(res, { url: await saveLayoutImage(body.dataUrl) });
      } catch (err) {
        replyFailure(res, err);
      }
      return;
    }

    // ── Modules that must run before static serving ───────────────────────
    for (const routeModule of EARLY_ROUTE_MODULES) {
      await routeModule({ req, res, pathname, url: _url, method });
      if (res.headersSent) return;
    }

    // ── Serve renderer static build (standalone mode) ─────────────────────
    // Serves the Vite-built renderer from build/renderer/ when it exists.
    // /enroll is excluded for the same reason /api is: static runs BEFORE the
    // route modules, and an unknown path falls through to the kiosk shell — so
    // without this, every unclaimed device was served the display picker instead
    // of the holding screen, and the route below never ran.
    if (
      method === "GET" &&
      !pathname.startsWith("/api/") &&
      pathname !== "/photos" &&
      pathname !== "/enroll"
    ) {
      const staticServed = await tryServeStatic(pathname, res, req.headers["accept-encoding"] as string | undefined);
      if (staticServed) return;
      // Fall through to the phone control page.
    }

    // ── Serve the phone control page (legacy fallback) ────────────────────
    if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      await serveControlPage(res);
      return;
    }

    // Running code version — an installed PWA polls this on foreground to detect
    // a stale cached shell and reload (see useStageState). Never cached.
    if (method === "GET" && pathname === "/api/version") {
      // dataDir and pid are loopback-only (see buildVersionPayload) — a filesystem
      // path must never be readable from the LAN. describePortHolder relies on
      // exactly this gate to identify a colliding Stage Utility from 127.0.0.1.
      const payload = buildVersionPayload(SERVER_VERSION, req.socket.remoteAddress, {
        dataDir: getUserDataPath(),
        pid: process.pid,
      });
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(payload));
      return;
    }

    // ── SSE event stream, its polling transport and its filter reports ─────
    if (method === "GET" && pathname === "/api/events") {
      openEventStream(req, res, _url);
      return;
    }
    if (method === "GET" && pathname === "/api/events/poll") {
      pollEvents(req, res, _url);
      return;
    }
    if (method === "POST" && pathname === "/api/events/subscribe") {
      await reportSubscription(req, res);
      return;
    }
    // The connected set, on demand. The SSE hello burst carries this too, but a
    // client filters the channel out until something subscribes — so a page that
    // starts drawing presence mid-session would otherwise sit on a connect-time
    // snapshot until the set happened to change, which in a quiet building is
    // never.
    if (method === "GET" && pathname === "/api/displays/presence") {
      json(res, presenceSnapshot());
      return;
    }
    // Display presence heartbeat — a kiosk page reports it's alive (or leaving).
    // Powers the Connected/Offline dot on the Screens page.
    if (method === "POST" && pathname === "/api/displays/presence") {
      const body = await readBodyOrEmpty(req);
      const outputId = typeof body.outputId === "string" ? body.outputId : null;
      if (outputId) {
        if (body.leaving === true) displayLeaving(outputId);
        else handlePresenceHeartbeat(outputId, body);
      }
      json(res, { ok: outputId != null });
      return;
    }
    // Multi-sheet .xlsx export of service history — date range + which sheets via
    // query params (?from=&to=&include=services,attendance,items,spl).
    if (method === "GET" && pathname === "/api/history/export") {
      const VALID: HistorySheet[] = ["services", "attendance", "items", "spl", "baptisms"];
      const include = (_url.searchParams.get("include") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s): s is HistorySheet => (VALID as string[]).includes(s));
      // Name the file after what is IN it, not the day it was made — an export of
      // the whole year and one of a single Sunday used to be indistinguishable.
      const from = _url.searchParams.get("from");
      const to = _url.searchParams.get("to");
      // Whichever hostname/port the browser used to reach this server — the
      // Baptisms sheet's History column builds its links from this, never from
      // this box's own idea of its address, so the file works for whoever opens
      // it.
      const buf = await buildHistoryWorkbook({ from, to, include, host: req.headers.host ?? null });
      const fname = historyFileName(from, to);
      res.writeHead(200, {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${fname}"`,
      });
      res.end(buf);
      return;
    }

    // ── Domain routes ─────────────────────────────────────────────────────
    // Each module owns one domain and is tried in order, exactly as when these
    // were one long if-chain. A module that responds ends the request; one that
    // matches nothing falls through. `res.headersSent` is the handled-signal,
    // which is why the route bodies moved out unchanged.
    const c: RouteCtx = { req, res, pathname, url: _url, method };
    for (const routeModule of ROUTE_MODULES) {
      await routeModule(c);
      if (res.headersSent) return;
    }

    // 404
    error(res, `Not found: ${method} ${pathname}`, 404);
  }
}

export const remoteServer = new RemoteServer();
