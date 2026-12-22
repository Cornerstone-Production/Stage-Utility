// A save to settings.json is bounded by the route's body limit.
//
// No route forwards a client object to settingsStore.patch: each reads its body
// through readJsonObject and the controller stores typed fields. The one open-
// ended door is POST /api/integrations/:id/config (any key of the shape config
// keys have, any JSON value), so what bounds a single save there is the shared
// reader's MAX_JSON_BODY_BYTES. Nothing pinned that for a settings route.
//
// The over-limit body is sent with no content-length header, so it is the
// per-chunk check that refuses it, as for a chunked request. A bound is
// worthless if it refuses real work, so the other half sends the largest save
// the app can legitimately make, with its stored result read back: every cap
// maxed (500 service type ids of 64 characters, about 34 KB) is a fraction of
// one percent of the limit.

import assert from "node:assert/strict";
import { test } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("settings-body-limit-");

const { callRoute } = await import("./route-harness.js");
const { BodyTooLargeError, MAX_JSON_BODY_BYTES } = await import("./context.js");
const { handlerErrorStatus } = await import("../remote-server.js");
const { replyMessage } = await import("../reply-error.js");
const { displaySettingsRoutes } = await import("./display-settings-routes.js");
const { integrationRoutes } = await import("./integration-routes.js");
const { systemRoutes } = await import("./system-routes.js");
const { viewRoutes } = await import("./view-routes.js");
const { settingsStore } = await import("../settings-store.js");

/** One route of each module that ends in settings.json, the open-ended one first. */
const ROUTES = [
  ["integrationRoutes", integrationRoutes, "POST", "/api/integrations/planning-center/config"],
  ["displaySettingsRoutes", displaySettingsRoutes, "POST", "/api/caption-colors"],
  ["systemRoutes", systemRoutes, "POST", "/api/checklist-sources"],
  ["viewRoutes", viewRoutes, "POST", "/api/allowed-service-types"],
  ["viewRoutes", viewRoutes, "PATCH", "/api/outputs/output-1"],
] as const;

for (const [module, route, method, path] of ROUTES) {
  test(`${method} ${path} refuses a body over the limit with a 413 that names it, writing nothing`, async () => {
    const before = JSON.stringify(await settingsStore.get());
    await assert.rejects(
      callRoute(route, path, { method, raw: "x".repeat(MAX_JSON_BODY_BYTES + 1) }),
      (err: unknown) => {
        assert.ok(err instanceof BodyTooLargeError, `${module} read the body past its limit`);
        assert.equal(handlerErrorStatus(err), 413);
        assert.equal(replyMessage(err), "Request body exceeds 8 MB");
        return true;
      },
    );
    assert.equal(JSON.stringify(await settingsStore.get()), before, "a refused save changed settings.json");
  });
}

test("the largest save the app can make is far under the limit and is stored whole", async () => {
  const ids = Array.from({ length: 500 }, (_, i) => String(1_000_000 + i).padEnd(64, "x"));
  const body = JSON.stringify({ ids });
  assert.ok(body.length < MAX_JSON_BODY_BYTES / 100, "the realistic largest save should be under 1% of the limit");
  const out = await callRoute(viewRoutes, "/api/allowed-service-types", { method: "POST", raw: body });
  assert.equal(out.status, 200, out.body.slice(0, 200));
  assert.deepEqual((await settingsStore.get()).allowedServiceTypeIds, ids);
});
