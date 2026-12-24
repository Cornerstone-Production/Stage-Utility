import { strict as assert } from "node:assert";
import { test } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

// A scratch data directory, set before the module graph loads, so the managers
// this route file imports read an empty tree instead of the real config.
tempDataDir("routes-");

const { integrationRoutes } = await import("./integration-routes.js");
const { callRoute } = await import("./route-harness.js");
const { wirelessManager } = await import("../wireless-manager.js");

/**
 * These cover the rejection paths — the branches that refuse bad input before
 * any manager is touched. That is deliberate: the routes are the only LAN-facing
 * surface, and validation is the part with security consequences. The happy
 * paths mutate real stores and belong in the store tests, which already exist.
 */

// ── Falling through ────────────────────────────────────────────────────────

test("an unmatched path is left for the next module", async () => {
  // A route that responds to something it does not own would swallow the
  // request and the real handler would never see it.
  const out = await callRoute(integrationRoutes, "/api/definitely-not-here");
  assert.equal(out.responded, false);
});

test("a matched path with the wrong method falls through", async () => {
  const out = await callRoute(integrationRoutes, "/api/wireless/meter-rate", { method: "DELETE" });
  assert.equal(out.responded, false);
});

// ── POST /api/wireless/meter-rate ──────────────────────────────────────────
// This one polls hardware on a timer. A bad value here is a busy loop that pegs
// a core and floods the LAN, which is why every rejection is pinned.

test("a non-numeric meter rate is refused", async () => {
  const out = await callRoute(integrationRoutes, "/api/wireless/meter-rate", {
    method: "POST",
    body: { ms: "fast" },
  });
  assert.equal(out.status, 400);
  assert.match(String((out.json as { error: string }).error), /from 100 to 60000/);
});

test("a meter rate under the 100 ms the server keeps is refused with the range, and nothing is stored", async () => {
  // Under 100 used to be saved "successfully" and stored as 100. 0 is no different:
  // it was never "off", the setter held it to 100 like 1 to 99.
  await wirelessManager.setMeterRate(2000);
  for (const ms of [0, 1, 50, 99, 99.9]) {
    const out = await callRoute(integrationRoutes, "/api/wireless/meter-rate", { method: "POST", body: { ms } });
    assert.equal(out.status, 400, `${ms} should be refused`);
    assert.equal((out.json as { error: string }).error, "body.ms must be a number from 100 to 60000");
    assert.equal(wirelessManager.getMeterRate(), 2000, `${ms} changed the stored rate`);
  }
  for (const ms of [100, 250, 60_000]) {
    const out = await callRoute(integrationRoutes, "/api/wireless/meter-rate", { method: "POST", body: { ms } });
    assert.equal(out.status, 200, `${ms} should be kept`);
    assert.deepEqual(out.json, { ms });
    assert.equal(wirelessManager.getMeterRate(), ms);
  }
  await wirelessManager.setMeterRate(1000);
});

test("a negative meter rate is refused", async () => {
  const out = await callRoute(integrationRoutes, "/api/wireless/meter-rate", {
    method: "POST",
    body: { ms: -1 },
  });
  assert.equal(out.status, 400);
});

test("a meter rate past the ceiling is refused, not saved", async () => {
  // 3e9 ms was once saved, and setInterval ran it as 1 ms.
  const before = wirelessManager.getMeterRate();
  for (const ms of [60_001, 3e9]) {
    const out = await callRoute(integrationRoutes, "/api/wireless/meter-rate", { method: "POST", body: { ms } });
    assert.equal(out.status, 400, `${ms} should be refused`);
    assert.match(String((out.json as { error: string }).error), /from 100 to 60000/);
  }
  assert.equal(wirelessManager.getMeterRate(), before);
});

test("a Planning Center refresh interval outside 1 to 1440 minutes is refused, not saved", async () => {
  // The field is a menu, but the route took any value, and one past about 35,000
  // minutes overflowed the refresh timer into a pull every millisecond.
  for (const refreshIntervalMin of ["40000", 40_000, 0, "-5", "often", 1441]) {
    const out = await callRoute(integrationRoutes, "/api/integrations/planning-center/config", {
      method: "POST",
      body: { config: { refreshIntervalMin } },
    });
    assert.equal(out.status, 400, `${JSON.stringify(refreshIntervalMin)} should be refused`);
    assert.match(String((out.json as { error: string }).error), /refreshIntervalMin.*1 to 1440/);
  }
});

test("an integration port that is not a whole number from 1 to 65535 is refused, not saved", async () => {
  // configNumber was parseInt: "4455abc" saved as 4455, 1.5 and 70000 went to the dialler.
  for (const port of ["4455abc", 1.5, "1.5", 70000, 0, -1, "70000", "abc", true]) {
    const out = await callRoute(integrationRoutes, "/api/integrations/obs/config", {
      method: "POST",
      body: { config: { host: "10.0.0.5", port } },
    });
    assert.equal(out.status, 400, `${JSON.stringify(port)} should be refused`);
    assert.match(String((out.json as { error: string }).error), /port must be a whole number from 1 to 65535/);
  }
});

test("a ProPresenter instance's port is held to the same range", async () => {
  const out = await callRoute(integrationRoutes, "/api/integrations/propresenter/config", {
    method: "POST",
    body: { config: { instances: [{ id: "a", host: "h", port: 1024 }, { id: "b", host: "h", port: "99999" }] } },
  });
  assert.equal(out.status, 400);
  assert.match(String((out.json as { error: string }).error), /instances\[1\]\.port must be a whole number from 1 to 65535/);
});

test("the OSC feedback port is refused unless a whole number from 1 to 65535", async () => {
  for (const port of ["4455abc", 1.5, 70000, 0]) {
    const out = await callRoute(integrationRoutes, "/api/osc/feedback-port", { method: "POST", body: { port } });
    assert.equal(out.status, 400, `${JSON.stringify(port)} should be refused`);
    assert.match(String((out.json as { error: string }).error), /from 1 to 65535/);
  }
});

test("NaN and Infinity are refused", async () => {
  // JSON has no literal for either, so they arrive as raw tokens. Without the
  // isFinite check, Infinity reaches setInterval and NaN becomes a 0ms interval.
  for (const raw of ['{"ms":null}', '{"ms":"NaN"}', '{"ms":"Infinity"}']) {
    const out = await callRoute(integrationRoutes, "/api/wireless/meter-rate", { method: "POST", raw });
    assert.equal(out.status, 400, `${raw} should be refused`);
  }
});

test("a missing body is refused rather than treated as zero", async () => {
  const out = await callRoute(integrationRoutes, "/api/wireless/meter-rate", { method: "POST" });
  assert.equal(out.status, 400);
});

// ── POST /api/integrations/:id/enabled ─────────────────────────────────────

test("a non-boolean enabled value is refused", async () => {
  for (const enabled of ["yes", 1, null]) {
    const out = await callRoute(integrationRoutes, "/api/integrations/obs/enabled", {
      method: "POST",
      body: { enabled },
    });
    assert.equal(out.status, 400, `${JSON.stringify(enabled)} should be refused`);
    assert.match(String((out.json as { error: string }).error), /boolean/);
  }
});

test("an unknown integration id throws, for the dispatcher to turn into a 500", async () => {
  // Worth pinning as the contract it is. The route does not respond itself — it
  // throws, and remote-server's catch renders the message. That is only safe
  // because the throw happens while the dispatcher is still awaiting: a route
  // that threw after returning would hit the 404 arm and then blow up with
  // ERR_HTTP_HEADERS_SENT, which is unhandled and takes the process down.
  await assert.rejects(
    () =>
      callRoute(integrationRoutes, "/api/integrations/not-a-real-one/enabled", {
        method: "POST",
        body: { enabled: false },
      }),
    /Unknown integration/,
  );
});

test("a path segment carrying a slash does not match the id route", async () => {
  // The route matches [^/]+, so an encoded slash must stay encoded rather than
  // splitting into a segment the pattern was never meant to accept.
  const out = await callRoute(integrationRoutes, "/api/integrations/a/b/enabled", {
    method: "POST",
    body: { enabled: true },
  });
  assert.equal(out.responded, false, "a two-segment id is not this route");
});

// ── Malformed input ────────────────────────────────────────────────────────

test("a malformed JSON body is refused with a status of 400 and changes nothing", async () => {
  // The rejection carries the 400 the server answers with; the meter rate it
  // would have set stays where it was.
  const before = wirelessManager.getMeterRate();
  await assert.rejects(
    callRoute(integrationRoutes, "/api/wireless/meter-rate", { method: "POST", raw: "{ not json at all" }),
    (err: unknown) => (err as { status?: number }).status === 400,
  );
  assert.equal(wirelessManager.getMeterRate(), before);
});

// ── POST /api/wireless/connections/:id/trust-certificate ───────────────────
// Trusting a certificate decides where the API password goes, so what the
// route will not take is pinned here. The trusts that go through, and the one
// the base station's own certificate refuses, are driven against a real
// driver in device-credential-moves.test.ts.

const FINGERPRINT = Array.from({ length: 32 }, (_, i) => (i * 7).toString(16).padStart(2, "0").toUpperCase()).join(":");

test("a trust without a fingerprint, or with something else in its place, is refused", async () => {
  for (const sha256 of [undefined, "", 42, FINGERPRINT.toLowerCase(), FINGERPRINT.slice(3), `${FINGERPRINT}:00`, FINGERPRINT.replace(/:/g, "")]) {
    const out = await callRoute(integrationRoutes, "/api/wireless/connections/anything/trust-certificate", { method: "POST", body: { sha256 } });
    assert.equal(out.status, 400, `${JSON.stringify(sha256)} was taken as a fingerprint`);
    assert.match(String((out.json as { error: string }).error), /SHA-256 fingerprint/);
  }
});

test("a trust for a connection that does not exist is a 404", async () => {
  const out = await callRoute(integrationRoutes, "/api/wireless/connections/not-a-connection/trust-certificate", { method: "POST", body: { sha256: FINGERPRINT } });
  assert.equal(out.status, 404);
});

test("a trust for a provider that remembers no certificate is refused", async () => {
  const shure = (await wirelessManager.addConnection({ name: "Handhelds", providerId: "shure-ulxd" })).at(-1)!;
  const out = await callRoute(integrationRoutes, `/api/wireless/connections/${shure.id}/trust-certificate`, { method: "POST", body: { sha256: FINGERPRINT } });
  assert.equal(out.status, 409);
  assert.match(String((out.json as { error: string }).error), /does not remember a certificate/);
});

test("a trust for a Spectera connection that is not running is refused", async () => {
  const off = (await wirelessManager.addConnection({ name: "Base station", providerId: "sennheiser-spectera" })).at(-1)!;
  const out = await callRoute(integrationRoutes, `/api/wireless/connections/${off.id}/trust-certificate`, { method: "POST", body: { sha256: FINGERPRINT } });
  assert.equal(out.status, 409);
  assert.match(String((out.json as { error: string }).error), /not running/);
});

// ── PATCH /api/wireless/connections/:id ──────────────────────────────────────

test("a wireless host that is not one line of at most 253 characters is refused, and the provider's own fields are not", async () => {
  const conn = (await wirelessManager.addConnection({ name: "Rack", providerId: "shure-ulxd" })).at(-1)!;
  const path = `/api/wireless/connections/${conn.id}`;
  for (const host of ["h".repeat(254), "a\nb"]) {
    // The route lets the refusal throw; the dispatcher answers its status.
    await assert.rejects(
      callRoute(integrationRoutes, path, { method: "PATCH", body: { config: { host } } }),
      (err: { status?: number }) => err.status === 400,
      `host ${JSON.stringify(host).slice(0, 20)} was taken`,
    );
  }
  const ok = await callRoute(integrationRoutes, path, { method: "PATCH", body: { config: { host: "192.0.2.20", port: 2202, channels: 2 } } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(wirelessManager.listConnections().find((c) => c.id === conn.id)?.config.host, "192.0.2.20");
  await wirelessManager.removeConnection({ id: conn.id });
});
