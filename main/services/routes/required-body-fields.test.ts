// A route that needs one field of a kind refuses a body without it: 400, and the
// sentence naming the field and its kind. Pinned per route so moving the check
// into one shared reader keeps every answer word for word.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-required-fields-", { home: true });

const { callRoute } = await import("./route-harness.js");
const { automationRoutes } = await import("./automation-routes.js");
const { boardRoutes } = await import("./board-routes.js");
const { displaySettingsRoutes } = await import("./display-settings-routes.js");
const { historyRoutes } = await import("./history-routes.js");
const { integrationRoutes } = await import("./integration-routes.js");
const { rosstalkRoutes } = await import("./rosstalk-routes.js");
const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { systemRoutes } = await import("./system-routes.js");
const { viewRoutes } = await import("./view-routes.js");
const { kioskDeviceRoutes } = await import("./kiosk-device-routes.js");

const SAME_ORIGIN = { host: "localhost:8788", origin: "http://localhost:8788" };

/** [route module, path, field, kind]: each answers `body.<field> (<kind>) required`. */
const CASES = [
  [automationRoutes, "/api/action/invoke", "actionId", "string"],
  [boardRoutes, "/api/boards/b1/promote", "planId", "string"],
  [displaySettingsRoutes, "/api/caption-colors/follow-prodcom", "on", "boolean"],
  [displaySettingsRoutes, "/api/kiosk-discovery", "enabled", "boolean"],
  [displaySettingsRoutes, "/api/machine-updates/auto", "enabled", "boolean"],
  [displaySettingsRoutes, "/api/ndi-enabled", "enabled", "boolean"],
  [displaySettingsRoutes, "/api/onboarding-dismissed", "dismissed", "boolean"],
  [displaySettingsRoutes, "/api/saved-colors", "keep", "boolean"],
  [displaySettingsRoutes, "/api/show-qr", "show", "boolean"],
  [historyRoutes, "/api/baptism/rebuild", "serviceKey", "string"],
  [historyRoutes, "/api/history/rebuild", "serviceKey", "string"],
  [historyRoutes, "/api/history/recalc", "serviceKey", "string"],
  [historyRoutes, "/api/history/window", "serviceKey", "string"],
  [integrationRoutes, "/api/integrations/obs/enabled", "enabled", "boolean"],
  [rosstalkRoutes, "/api/rosstalk/send", "targetId", "string"],
  [rosstalkRoutes, "/api/rosstalk/simulate", "simulate", "boolean"],
  [serviceCueRoutes, "/api/plan", "id", "string"],
  [serviceCueRoutes, "/api/service-type", "id", "string"],
  [systemRoutes, "/api/update/track", "branch", "string"],
  [viewRoutes, "/api/notes", "objectId", "string"],
  [viewRoutes, "/api/views/display-1/copy-slots", "fromViewId", "string"],
  [viewRoutes, "/api/views/display-1/slots/promote", "planId", "string"],
] as const;

/** A value of the wrong kind for each field kind. */
const WRONG = { string: 5, boolean: "true" } as const;

describe("a route refuses a body missing the one field it needs", () => {
  for (const [route, path, field, kind] of CASES) {
    for (const [label, body] of [["absent", {}], ["the wrong kind", { [field]: WRONG[kind] }], ["null", { [field]: null }]] as const) {
      it(`POST ${path} with ${field} ${label}`, async () => {
        const out = await callRoute(route, path, { method: "POST", body, headers: SAME_ORIGIN });
        assert.equal(out.status, 400);
        assert.deepEqual(out.json, { error: `body.${field} (${kind}) required` });
      });
    }
  }

  it("board promote also refuses an empty planId with the same sentence", async () => {
    const out = await callRoute(boardRoutes, "/api/boards/b1/promote", { method: "POST", body: { planId: "" } });
    assert.equal(out.status, 400);
    assert.deepEqual(out.json, { error: "body.planId (string) required" });
  });
});

describe("a one-line field is refused past its bound", () => {
  const CASES = [
    [kioskDeviceRoutes, "/api/devices/claim", { deviceId: "dev-a", outputId: "display-1" }, "label", 128],
    [systemRoutes, "/api/config/snapshots", {}, "name", 100],
  ] as const;
  for (const [route, path, base, field, max] of CASES) {
    const refusal = { error: `body.${field} must be one line of at most ${max} characters` };
    for (const [label, v] of [["a line break", "a\nb"], ["a text-direction override", "a\u202eb"], [`${max + 1} characters`, "x".repeat(max + 1)], ["not text", 5]] as const) {
      it(`POST ${path} refuses a ${field} with ${label}`, async () => {
        const out = await callRoute(route, path, { method: "POST", body: { ...base, [field]: v } });
        assert.equal(out.status, 400);
        assert.deepEqual(out.json, refusal);
      });
    }
    for (const [label, v] of [[`${max} characters`, "x".repeat(max)], ["an empty string", ""], ["trailing space", "a "]] as const) {
      it(`POST ${path} takes a ${field} of ${label}`, async () => {
        const out = await callRoute(route, path, { method: "POST", body: { ...base, [field]: v } });
        assert.notDeepEqual(out.json, refusal);
      });
    }
  }
});
