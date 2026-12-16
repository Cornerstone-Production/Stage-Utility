// integration-routes.ts — Integrations, wireless, OSC
//
// Integration config/enable/test, wireless connections, and OSC targets.
//
// Extracted verbatim from remote-server.ts's route chain; a bare `return` still
// means "handled, stop" (see RouteCtx). Ordering within this module is preserved.

import { replyMessage } from "../reply-error.js";
import { type RouteCtx, json, error, readBodyOrEmpty, readJsonObject } from "./context.js";
import { integrationManager } from "../integration-manager.js";
import { deviceManager } from "../device-manager.js";
import { stageController } from "../stage-controller.js";
import { wirelessManager } from "../wireless-manager.js";
import { oscManager } from "../osc-manager.js";
import * as youtubeConnect from "../youtube-connect.js";
import { isRecord } from "../../types/is-record.js";
import { answeringUnknownTarget } from "./unknown-target.js";
import { SHA256_FINGERPRINT } from "../../providers/wireless/tls-certificate.js";
import { inRange } from "../clamp.js";
import { METER_RATE_MS, integrationConfigProblem } from "../settings-rules.js";
import { OSC_CONFIG_RULES, parseTargetPatch, wrappedPatch } from "../target-list.js";
import type { OscArg } from "../../types/osc.js";


export async function integrationRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, method } = c;
    // ── Integrations ──────────────────────────────────────────────────────
    if (method === "GET" && pathname === "/api/integrations") {
      json(res, {
        descriptors: integrationManager.getDescriptors(),
        states: integrationManager.getStates(),
      });
      return;
    }

    // The PICKER list: `{id, label}`, one row per configured channel, whether or
    // not it has ever reported. Settings and the slots editor bind against this.
    if (method === "GET" && pathname === "/api/integrations/wireless/channels") {
      const channels = await deviceManager.listChannels();
      json(res, channels);
      return;
    }

    // The TELEMETRY list: full DeviceStatus per RF channel, for the widgets. A
    // separate route rather than a shape change, because the two answer
    // different questions — the picker must list a channel that is offline, and
    // this one can only report what has actually been heard from.
    if (method === "GET" && pathname === "/api/integrations/wireless/statuses") {
      json(res, stageController.wirelessChannelStatuses());
      return;
    }

    // Every charger bay, the snapshot `wireless:chargers` also carries.
    if (method === "GET" && pathname === "/api/integrations/wireless/chargers") {
      json(res, stageController.chargerBayStatuses());
      return;
    }

    // ── Wireless connections ───────────────────────────────────────────────

    if (method === "GET" && pathname === "/api/wireless/meter-rate") {
      json(res, { ms: wirelessManager.getMeterRate() });
      return;
    }

    if (method === "POST" && pathname === "/api/wireless/meter-rate") {
      const body = await readJsonObject(req);
      if (typeof body.ms !== "number" || !inRange({ min: 0, max: METER_RATE_MS.max }, body.ms)) {
        error(res, `body.ms (non-negative number, at most ${METER_RATE_MS.max}) required`);
        return;
      }
      const result = await wirelessManager.setMeterRate(body.ms);
      json(res, result);
      return;
    }

    if (method === "GET" && pathname === "/api/wireless/providers") {
      json(res, wirelessManager.listProviders());
      return;
    }

    if (method === "GET" && pathname === "/api/wireless/connections") {
      json(res, wirelessManager.listConnections());
      return;
    }

    if (method === "POST" && pathname === "/api/wireless/connections") {
      const body = await readJsonObject(req);
      const name = typeof body.name === "string" ? body.name : undefined;
      const providerId = typeof body.providerId === "string" ? body.providerId : undefined;
      const connections = await wirelessManager.addConnection({ name, providerId });
      json(res, connections, 201);
      return;
    }

    // PATCH or POST /api/wireless/connections/:id
    const wirelessConnMatch = pathname.match(/^\/api\/wireless\/connections\/([^/]+)$/);
    if ((method === "PATCH" || method === "POST") && wirelessConnMatch) {
      const id = wirelessConnMatch[1];
      const body = await readJsonObject(req);
      const rawPatch = wrappedPatch(body);
      const patch = parseTargetPatch(rawPatch, { providerId: true });
      await answeringUnknownTarget(res, async () => json(res, await wirelessManager.updateConnection({ id, patch })));
      return;
    }

    // DELETE /api/wireless/connections/:id
    const wirelessConnDeleteMatch = pathname.match(/^\/api\/wireless\/connections\/([^/]+)$/);
    if (method === "DELETE" && wirelessConnDeleteMatch) {
      const id = wirelessConnDeleteMatch[1];
      await answeringUnknownTarget(res, async () => json(res, await wirelessManager.removeConnection({ id })));
      return;
    }

    // POST /api/wireless/connections/:id/test
    const wirelessTestMatch = pathname.match(/^\/api\/wireless\/connections\/([^/]+)\/test$/);
    if (method === "POST" && wirelessTestMatch) {
      const id = wirelessTestMatch[1];
      await answeringUnknownTarget(res, async () => json(res, await wirelessManager.testConnection({ id })));
      return;
    }

    // POST /api/wireless/connections/:id/trust-certificate — { sha256 }: trust
    // the certificate a Spectera base station presents in place of its
    // remembered one. sha256 is the fingerprint the operator was shown; the
    // driver reads the certificate again and trusts only that one.
    const wirelessTrustMatch = pathname.match(/^\/api\/wireless\/connections\/([^/]+)\/trust-certificate$/);
    if (method === "POST" && wirelessTrustMatch) {
      const id = wirelessTrustMatch[1];
      const body = await readJsonObject(req);
      const sha256 = body.sha256;
      if (typeof sha256 !== "string" || !SHA256_FINGERPRINT.test(sha256)) {
        error(res, "body.sha256 must be a SHA-256 fingerprint: 32 bytes as colon-separated upper-case hex");
        return;
      }
      await answeringUnknownTarget(res, async () => {
        const outcome = await wirelessManager.trustCertificate({ id, sha256 });
        if (outcome.ok) json(res, outcome);
        else error(res, outcome.reason, 409);
      });
      return;
    }

    // ── OSC ────────────────────────────────────────────────────────────────
    if (method === "GET" && pathname === "/api/osc/targets") {
      json(res, oscManager.listTargets());
      return;
    }
    if (method === "POST" && pathname === "/api/osc/targets") {
      const body = await readJsonObject(req);
      const name = typeof body.name === "string" ? body.name : undefined;
      const targets = await oscManager.addTarget({ name });
      integrationManager.refreshOscSummary();
      json(res, targets, 201);
      return;
    }
    // POST /api/osc/send — { targetId, address, args? }
    if (method === "POST" && pathname === "/api/osc/send") {
      const body = await readJsonObject(req);
      if (typeof body.targetId !== "string" || typeof body.address !== "string") {
        error(res, "body.targetId (string) and body.address (string) required");
        return;
      }
      const args = Array.isArray(body.args) ? (body.args as OscArg[]) : [];
      try {
        const result = await oscManager.send(body.targetId, body.address, args);
        json(res, result);
      } catch (err) {
        error(res, replyMessage(err));
      }
      return;
    }
    if (method === "GET" && pathname === "/api/osc/feedback-port") {
      json(res, { port: oscManager.getFeedbackPort() });
      return;
    }
    if (method === "POST" && pathname === "/api/osc/feedback-port") {
      const body = await readJsonObject(req);
      const port = typeof body.port === "number" ? body.port : parseInt(String(body.port), 10);
      if (!Number.isFinite(port)) {
        error(res, "body.port (number) required");
        return;
      }
      json(res, await oscManager.setFeedbackPort(port));
      return;
    }
    // POST /api/osc/targets/:id/test
    const oscTestMatch = pathname.match(/^\/api\/osc\/targets\/([^/]+)\/test$/);
    if (method === "POST" && oscTestMatch) {
      const result = await oscManager.testTarget({ id: oscTestMatch[1] });
      json(res, result);
      return;
    }
    // PATCH or POST /api/osc/targets/:id
    const oscTargetMatch = pathname.match(/^\/api\/osc\/targets\/([^/]+)$/);
    if ((method === "PATCH" || method === "POST") && oscTargetMatch) {
      const id = oscTargetMatch[1];
      const body = await readJsonObject(req);
      const rawPatch = wrappedPatch(body);
      const patch = parseTargetPatch(rawPatch, { configRules: OSC_CONFIG_RULES });
      await answeringUnknownTarget(res, async () => {
        const targets = await oscManager.updateTarget({ id, patch });
        integrationManager.refreshOscSummary();
        json(res, targets);
      });
      return;
    }
    // DELETE /api/osc/targets/:id
    if (method === "DELETE" && oscTargetMatch) {
      await answeringUnknownTarget(res, async () => {
        const targets = await oscManager.removeTarget({ id: oscTargetMatch[1] });
        integrationManager.refreshOscSummary();
        json(res, targets);
      });
      return;
    }

    // POST /api/integrations/:id/config
    const configMatch = pathname.match(/^\/api\/integrations\/([^/]+)\/config$/);
    if (method === "POST" && configMatch) {
      const id = configMatch[1];
      const body = await readJsonObject(req);
      if (!isRecord(body.config)) {
        error(res, "body.config (object) required");
        return;
      }
      const problem = integrationConfigProblem(id, body.config);
      if (problem) {
        error(res, problem);
        return;
      }
      const state = await integrationManager.setConfig(
        id,
        body.config as Record<string, unknown>,
      );
      json(res, state);
      return;
    }

    // POST /api/integrations/:id/enabled
    const enabledMatch = pathname.match(/^\/api\/integrations\/([^/]+)\/enabled$/);
    if (method === "POST" && enabledMatch) {
      const id = enabledMatch[1];
      const body = await readJsonObject(req);
      if (typeof body.enabled !== "boolean") {
        error(res, "body.enabled (boolean) required");
        return;
      }
      const state = await integrationManager.setEnabled(id, body.enabled);
      json(res, state);
      return;
    }

    // POST /api/integrations/:id/test
    const testMatch = pathname.match(/^\/api\/integrations\/([^/]+)\/test$/);
    if (method === "POST" && testMatch) {
      const id = testMatch[1];
      const result = await integrationManager.test(id);
      json(res, result);
      return;
    }

    // ── YouTube device-flow connect ──────────────────────────────────────
    // Same-origin browser writes, like every other integration write above —
    // the global cross-origin gate in remote-server.ts already refuses a
    // mutating request whose Origin names somebody else.

    if (method === "POST" && pathname === "/api/integrations/youtube/connect") {
      const ctx = await integrationManager.getYouTubeConnectContext();
      if (ctx.mode !== "oauth" || !ctx.clientId || !ctx.clientSecret) {
        error(res, "Save the client ID and secret first", 409);
        return;
      }
      json(res, await youtubeConnect.start(ctx.clientId, ctx.clientSecret));
      return;
    }

    if (method === "GET" && pathname === "/api/integrations/youtube/connect") {
      json(res, await youtubeConnect.status());
      return;
    }

    if (method === "DELETE" && pathname === "/api/integrations/youtube/connect") {
      const body = await readBodyOrEmpty(req);
      if (body.disconnect === true) {
        await youtubeConnect.disconnect();
      } else {
        youtubeConnect.cancel();
      }
      json(res, await youtubeConnect.status());
      return;
    }

}
