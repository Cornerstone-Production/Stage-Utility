// rosstalk-routes.ts — RossTalk targets, catalogue, simulate flag and send.
//
// Every route must finish responding before it returns (see RouteCtx).

import { type RouteCtx, json, readBodyOrEmpty, readJsonObject, replyFailure, requiredField } from "./context.js";
import { ROSSTALK_COMMANDS, commandsForFamily } from "../rosstalk-commands.js";
import { rosstalkManager } from "../rosstalk-manager.js";
import { ROSSTALK_CONFIG_RULES, createdTargetName, parseTargetPatch } from "../target-list.js";

export async function rosstalkRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, url, method } = c;

  if (method === "GET" && pathname === "/api/rosstalk/targets") {
    json(res, { targets: rosstalkManager.listTargets(), simulate: rosstalkManager.getSimulate() });
    return;
  }

  if (method === "POST" && pathname === "/api/rosstalk/targets") {
    const body = await readBodyOrEmpty(req);
    json(res, await rosstalkManager.addTarget({ name: createdTargetName(body.name) }), 201);
    return;
  }

  const idMatch = pathname.match(/^\/api\/rosstalk\/targets\/([^/]+)$/);
  if (method === "PATCH" && idMatch) {
    const body = await readJsonObject(req);
    const patch = parseTargetPatch(body, { configRules: ROSSTALK_CONFIG_RULES, kept: rosstalkManager.listTargets().find((t) => t.id === idMatch[1]) });
    json(res, await rosstalkManager.updateTarget({ id: idMatch[1], patch }));
    return;
  }
  if (method === "DELETE" && idMatch) {
    json(res, await rosstalkManager.removeTarget({ id: idMatch[1] }));
    return;
  }

  const testMatch = pathname.match(/^\/api\/rosstalk\/targets\/([^/]+)\/test$/);
  if (method === "POST" && testMatch) {
    json(res, await rosstalkManager.testTarget({ id: testMatch[1] }));
    return;
  }

  if (method === "GET" && pathname === "/api/rosstalk/commands") {
    // Strip format() — it is a function and cannot cross the wire.
    const family = url.searchParams.get("family");
    const list = family === "carbonite" || family === "ultrix"
      ? commandsForFamily(family)
      : Object.values(ROSSTALK_COMMANDS);
    json(res, list.map(({ id, label, family: f, params, help }) => ({ id, label, family: f, params, help })));
    return;
  }

  if (method === "GET" && pathname === "/api/rosstalk/simulate") {
    json(res, { simulate: rosstalkManager.getSimulate() });
    return;
  }
  if (method === "POST" && pathname === "/api/rosstalk/simulate") {
    const body = await readJsonObject(req);
    const simulate = requiredField(body, "simulate", "boolean");
    json(res, await rosstalkManager.setSimulate(simulate));
    return;
  }

  if (method === "POST" && pathname === "/api/rosstalk/send") {
    const body = await readJsonObject(req);
    const targetId = requiredField(body, "targetId", "string");
    try {
      json(
        res,
        await rosstalkManager.send(targetId, {
          commandId: typeof body.commandId === "string" ? body.commandId : undefined,
          params: (body.params as Record<string, string | number>) ?? {},
          raw: typeof body.raw === "string" ? body.raw : undefined,
        }),
      );
    } catch (err) {
      // A rejected command is operator error (400); an unknown target is a 404,
      // as it is for PATCH, DELETE and test of the same id.
      replyFailure(res, err);
    }
    return;
  }
}
