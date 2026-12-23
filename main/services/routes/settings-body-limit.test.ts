// A save to settings.json is bounded by the route's body limit.
//
// No route forwards a client object to settingsStore.patch: each reads its body
// through readJsonObject and the controller stores typed fields. The one open-
// ended door is POST /api/integrations/:id/config (any key of the shape config
// keys have, any JSON value), so what bounds a single save there is the shared
// reader's MAX_JSON_BODY_BYTES. Branding carries data-URL logos and reads with
// MAX_IMAGE_BODY_BYTES instead. Nothing pinned either for a settings route.
//
// Every route module that reaches a settings write has a case below, and the
// modules that do are found from the parsed source, not listed by hand.
//
// The over-limit body is sent with no content-length header, so it is the
// per-chunk check that refuses it, as for a chunked request. A bound is
// worthless if it refuses real work, so the other half sends the largest save
// the app can legitimately make, with its stored result read back: every cap
// maxed (500 service type ids of 64 characters, about 34 KB) is a fraction of
// one percent of the limit.

import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { pngDataUrl } from "../app-icon-fixture.js";
import { scanSource, sourceFiles } from "../fixtures/ast-scan.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("settings-body-limit-");

const { callRoute } = await import("./route-harness.js");
const { BodyTooLargeError, MAX_IMAGE_BODY_BYTES, MAX_JSON_BODY_BYTES } = await import("./context.js");
const { handlerErrorStatus } = await import("../remote-server.js");
const { replyMessage } = await import("../reply-error.js");
const { brandingRoutes } = await import("./branding-routes.js");
const { displaySettingsRoutes } = await import("./display-settings-routes.js");
const { integrationRoutes } = await import("./integration-routes.js");
const { kioskDeviceRoutes } = await import("./kiosk-device-routes.js");
const { messagesRoutes } = await import("./messages-routes.js");
const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { systemRoutes } = await import("./system-routes.js");
const { viewRoutes } = await import("./view-routes.js");
const { settingsStore } = await import("../settings-store.js");

const JSON_LIMIT = { bytes: MAX_JSON_BODY_BYTES, message: "Request body exceeds 8 MB" };
const IMAGE_LIMIT = { bytes: MAX_IMAGE_BODY_BYTES, message: "Request body exceeds 24 MB" };

/** One route of each module that ends in settings.json, with the limit its reader uses. */
const CASES = [
  ["branding-routes", brandingRoutes, "POST", "/api/branding", IMAGE_LIMIT],
  ["display-settings-routes", displaySettingsRoutes, "POST", "/api/caption-colors", JSON_LIMIT],
  ["integration-routes", integrationRoutes, "POST", "/api/integrations/planning-center/config", JSON_LIMIT],
  ["kiosk-device-routes", kioskDeviceRoutes, "POST", "/api/devices/claim", JSON_LIMIT],
  ["messages-routes", messagesRoutes, "PUT", "/api/messaging", JSON_LIMIT],
  ["servicecue-routes", serviceCueRoutes, "POST", "/api/plan/mode", JSON_LIMIT],
  ["system-routes", systemRoutes, "POST", "/api/checklist-sources", JSON_LIMIT],
  ["view-routes", viewRoutes, "POST", "/api/allowed-service-types", JSON_LIMIT],
  ["view-routes", viewRoutes, "PATCH", "/api/outputs/output-1", JSON_LIMIT],
] as const;

for (const [module, route, method, urlPath, limit] of CASES) {
  test(`${method} ${urlPath} refuses a body over the limit with a 413 that names it, writing nothing`, async () => {
    const before = JSON.stringify(await settingsStore.get());
    await assert.rejects(
      callRoute(route, urlPath, { method, raw: "x".repeat(limit.bytes + 1) }),
      (err: unknown) => {
        assert.ok(err instanceof BodyTooLargeError, `${module} read the body past its limit`);
        assert.equal(handlerErrorStatus(err), 413);
        assert.equal(replyMessage(err), limit.message);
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

test("a branding save under the image limit is accepted, and settings keep a reference to the image, not its bytes", async () => {
  const logo = pngDataUrl(64);
  const body = JSON.stringify({ name: "Bounded app", logo });
  assert.ok(body.length < MAX_IMAGE_BODY_BYTES / 100, "a realistic logo save is a small share of the image limit");
  const out = await callRoute(brandingRoutes, "/api/branding", { method: "POST", raw: body });
  assert.equal(out.status, 200, out.body.slice(0, 200));
  const stored = await settingsStore.get();
  assert.equal(stored.appName, "Bounded app");
  assert.ok(typeof stored.appLogo === "string" && stored.appLogo.length > 0 && !stored.appLogo.startsWith("data:"), "settings.json holds the image bytes");
});

// ── Which route modules write settings, found from the source ────────────────
//
// A new route module that ends in settings.json must not slip past this file.
// The list is built from the parsed source: every call to a settingsStore method
// that writes (the methods are read off the real object, minus its readers) is
// a root, and a call that resolves to a function reaching a root is one too,
// through `this.m()`, a bare `f()` and `binding.m()` on an import. Resolving
// stops at names it cannot bind (`this.store.m()`); those are the gap of a
// name-level walk, so the lists below are exact and a change to either is a
// decision in review.

const READERS = ["get", "load", "refusingSaves"];
const WRITERS = Object.keys(settingsStore).filter((k) => !READERS.includes(k));

const SERVICE_FILES = [...sourceFiles("main/services")].filter((f) => !f.includes("/fixtures/") && f !== "main/services/settings-store.ts");

function resolveImport(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  return path.join(path.dirname(from), spec).replace(/\.js$/, ".ts");
}

/** The nearest enclosing declared function or method; an arrow or function
 *  expression passed as a callback belongs to the function it sits in. */
function unitName(node: ts.Node): string {
  let named = "<module>";
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n)) && n.name) return n.name.getText();
    if (ts.isConstructorDeclaration(n)) return "constructor";
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && named === "<module>") {
      const p = n.parent;
      if (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) named = p.name.getText();
    }
  }
  return named;
}

/** `file:unit` of every function that reaches a settings write. */
function unitsReachingSettings(): Set<string> {
  const calls = new Map<string, Set<string>>();
  const reaching = new Set<string>();
  for (const file of SERVICE_FILES) {
    const bindings = new Map<string, string>(); // local name -> `file:` (default none) of the imported module
    for (const { node } of scanSource(file, ts.isImportDeclaration)) {
      const decl = node as ts.ImportDeclaration;
      const target = resolveImport(file, (decl.moduleSpecifier as ts.StringLiteral).text);
      const named = decl.importClause?.namedBindings;
      if (!target || !named || !ts.isNamedImports(named)) continue;
      for (const el of named.elements) bindings.set(el.name.text, `${target}:${(el.propertyName ?? el.name).text}`);
    }
    for (const { node } of scanSource(file, ts.isCallExpression)) {
      const at = `${file}:${unitName(node)}`;
      const callee = (node as ts.CallExpression).expression;
      const edges = calls.get(at) ?? new Set<string>();
      calls.set(at, edges);
      if (ts.isIdentifier(callee)) {
        // A bare call is either a function of this file or an imported one.
        edges.add(bindings.get(callee.text) ?? `${file}:${callee.text}`);
      } else if (ts.isPropertyAccessExpression(callee)) {
        const object = callee.expression;
        const method = callee.name.text;
        if (ts.isIdentifier(object) && object.text === "settingsStore" && WRITERS.includes(method)) reaching.add(at);
        else if (object.kind === ts.SyntaxKind.ThisKeyword) edges.add(`${file}:${method}`);
        else if (ts.isIdentifier(object)) {
          const bound = bindings.get(object.text);
          if (bound) edges.add(`${bound.slice(0, bound.lastIndexOf(":"))}:${method}`);
        }
      }
    }
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const [unit, edges] of calls) {
      if (!reaching.has(unit) && [...edges].some((e) => reaching.has(e))) {
        reaching.add(unit);
        grew = true;
      }
    }
  }
  return reaching;
}

/** Route modules with a handler that reaches a settings write, one per line, sorted. */
function routeModulesReachingSettings(): string[] {
  const modules = new Set<string>();
  for (const unit of unitsReachingSettings()) {
    const file = unit.slice(0, unit.indexOf(":"));
    if (file.startsWith("main/services/routes/")) modules.add(path.basename(file, ".ts"));
  }
  return [...modules].sort();
}

test("the route modules that reach a settings write are exactly the ones with a body-limit case", () => {
  const reaching = routeModulesReachingSettings();
  assert.equal(
    reaching.join("\n"),
    [
      "branding-routes",
      "display-settings-routes",
      "integration-routes",
      "kiosk-device-routes",
      "messages-routes",
      "servicecue-routes",
      "system-routes",
      "view-routes",
    ].join("\n"),
    "a route module now reaches (or no longer reaches) settings.json: decide it, then add or drop its case",
  );
  assert.equal([...new Set(CASES.map(([module]) => module))].sort().join("\n"), reaching.join("\n"), "a module that writes settings has no over-limit case");
});
