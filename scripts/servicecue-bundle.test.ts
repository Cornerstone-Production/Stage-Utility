// servicecue-bundle.test.ts — build/servicecue/, the public page ready to upload.
//
// deploy.json says what to tell Cloudflare about the files beside it, and every value in it
// has a home somewhere else. The failure this guards is a copy that stopped following its
// original: a compatibility date raised in wrangler.jsonc and not here would upload a Worker
// the server then runs on a different runtime than `npm run servicecue:deploy` would.
//
// So this reads wrangler.jsonc by PARSING it (it is JSON with comments, and the build's own
// reader is not the one used here to expect it) and runs the real bundle, into a temporary
// folder. That the Worker module is what wrangler uploads is servicecue-bundle-wrangler.test.ts.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { PUBLISH_PROTOCOL_VERSION, VIEWER_HTML, viewerBuildFromHtml } from "../main/types/servicecue-publish.js";
import { scratchDir } from "../main/services/fixtures/scratch-dir.js";
import { staticHeaders } from "../publish/servicecue/src/headers.js";
import { CARRIED_KEYS, DEPLOYED_ELSEWHERE_KEYS, DURABLE_BINDING_KEYS, DURABLE_OBJECTS_KEYS, bundleServiceCue, deployManifest, outDirProblem, parseWranglerConfig } from "./servicecue-bundle.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER_TEXT = fs.readFileSync(path.join(ROOT, "publish/servicecue/wrangler.jsonc"), "utf8");

const OUT = scratchDir();
const bundled = await bundleServiceCue(OUT, true);

const written = JSON.parse(fs.readFileSync(path.join(OUT, "deploy.json"), "utf8")) as Record<string, unknown>;
const wrangler = (await parseWranglerConfig(WRANGLER_TEXT)) as {
  name: string;
  compatibility_date: string;
  compatibility_flags?: string[];
  assets: Record<string, unknown> & { directory: string; binding: string };
  durable_objects: { bindings: { name: string; class_name: string }[] };
  exports: Record<string, unknown>;
};

function filesUnder(dir: string, base = ""): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const rel = base ? `${base}/${e.name}` : e.name;
    return e.isDirectory() ? filesUnder(path.join(dir, e.name), rel) : [rel];
  });
}

describe("deploy.json, as the bundle wrote it", () => {
  test("carries wrangler.jsonc's compatibility date and flags", () => {
    assert.equal(written.compatibilityDate, wrangler.compatibility_date);
    assert.deepEqual(written.compatibilityFlags, wrangler.compatibility_flags ?? []);
  });

  test("carries wrangler.jsonc's asset rules, less where the files are and what the Worker calls them", () => {
    const { directory: _directory, binding: _binding, ...rules } = wrangler.assets;
    assert.deepEqual(written.assets, { ...rules, _headers: staticHeaders() });
    assert.ok(Array.isArray((written.assets as { run_worker_first?: unknown }).run_worker_first), "run_worker_first is the rule that keeps the Worker in front of every path");
  });

  test("binds the assets and the Durable Object under the names the Worker reads them by", () => {
    assert.deepEqual(written.bindings, [
      { type: "assets", name: wrangler.assets.binding },
      ...wrangler.durable_objects.bindings.map((b) => ({ type: "durable_object_namespace", name: b.name, class_name: b.class_name })),
    ]);
  });

  test("carries wrangler.jsonc's exports as they are, and keeps the secrets and the dashboard's variables an upload does not name", () => {
    assert.deepEqual(written.exports, wrangler.exports);
    assert.ok(Object.keys(written.exports as object).includes("PublishHub"));
    // A MAX_VIEWERS_PER_ADDRESS raised on the Worker would otherwise go at the next release's deploy.
    assert.deepEqual(written.keep_bindings, ["plain_text", "json", "secret_text", "secret_key"]);
  });

  test("names the build id stamped into the document it ships, the app's version and the protocol", () => {
    const document = fs.readFileSync(path.join(OUT, "public", VIEWER_HTML.slice(1)), "utf8");
    assert.equal(written.build, viewerBuildFromHtml(document));
    assert.match(String(written.build), /^[0-9a-f]{12}$/);
    assert.equal(written.version, (JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string }).version);
    assert.equal(written.protocol, PUBLISH_PROTOCOL_VERSION);
  });

  test("names the Worker as wrangler.jsonc does, so a deployer is not told it twice", () => {
    assert.equal(written.name, wrangler.name);
    assert.equal(written.name, "servicecue");
  });

  test("names a module that is in the folder and exports the handler and the Durable Object", () => {
    assert.equal(fs.existsSync(path.join(OUT, String(written.mainModule))), true);
    assert.deepEqual(bundled.workerExports, ["PublishHub", "default"]);
  });

  test("has exactly these fields", () => {
    assert.deepEqual(Object.keys(written).sort(), ["assets", "bindings", "build", "compatibilityDate", "compatibilityFlags", "exports", "keep_bindings", "mainModule", "name", "protocol", "version"]);
  });
});

describe("the folder", () => {
  test("holds the Worker, the manifest and the page", () => {
    assert.deepEqual(fs.readdirSync(OUT).sort(), ["deploy.json", "public", "worker.js"]);
    assert.ok(filesUnder(path.join(OUT, "public")).includes("servicecue.html"));
  });

  test("keeps `_headers` out of the page's files: wrangler does not upload it as an asset, it sends its text as config", () => {
    assert.equal(filesUnder(path.join(OUT, "public")).includes("_headers"), false);
    assert.equal((written.assets as Record<string, unknown>)._headers, staticHeaders());
    assert.ok(staticHeaders().length > 0);
  });
});

describe("deployManifest follows its sources", () => {
  const base = { wrangler: wrangler as unknown as Record<string, unknown>, version: "9.9.9", build: "abcdef012345", headers: "/*\n  X-Test: 1\n" };

  test("a date, a flag, a binding and an asset rule changed in the config change the manifest", () => {
    const changed = {
      ...base.wrangler,
      compatibility_date: "2031-01-02",
      compatibility_flags: ["some_flag"],
      assets: { ...wrangler.assets, binding: "FILES", html_handling: "auto-trailing-slash" },
      durable_objects: { bindings: [{ name: "ROOM", class_name: "Room" }] },
    };
    const m = deployManifest({ ...base, wrangler: changed });
    assert.equal(m.compatibilityDate, "2031-01-02");
    assert.deepEqual(m.compatibilityFlags, ["some_flag"]);
    assert.equal(m.assets.html_handling, "auto-trailing-slash");
    assert.deepEqual(m.bindings, [
      { type: "assets", name: "FILES" },
      { type: "durable_object_namespace", name: "ROOM", class_name: "Room" },
    ]);
    assert.equal(m.assets._headers, "/*\n  X-Test: 1\n");
    assert.equal(m.version, "9.9.9");
    assert.equal(m.build, "abcdef012345");
  });

  test("a key wrangler.jsonc gains that the manifest does not carry is an error, not a field that goes missing", () => {
    for (const key of ["kv_namespaces", "limits", "migrations", "routes", "triggers"]) {
      assert.throws(() => deployManifest({ ...base, wrangler: { ...base.wrangler, [key]: {} } }), new RegExp(`"${key}"`));
    }
  });

  test("a key nested in durable_objects or in one of its bindings that the manifest does not carry is an error too", () => {
    const hub = { name: "HUB", class_name: "PublishHub" };
    for (const extra of ["migrations", "environment"]) {
      assert.throws(() => deployManifest({ ...base, wrangler: { ...base.wrangler, durable_objects: { bindings: [hub], [extra]: [] } } }), new RegExp(`"durable_objects" has "${extra}"`));
      assert.throws(() => deployManifest({ ...base, wrangler: { ...base.wrangler, durable_objects: { bindings: [{ ...hub, [extra]: "x" }] } } }), new RegExp(`HUB with "${extra}"`));
    }
    // Not a list, or not an object: dropped to "no bindings" before.
    assert.throws(() => deployManifest({ ...base, wrangler: { ...base.wrangler, durable_objects: { bindings: "HUB" } } }), /is not a list/);
    assert.throws(() => deployManifest({ ...base, wrangler: { ...base.wrangler, durable_objects: "HUB" } }), /"durable_objects" is not an object/);
  });

  test("vars become bindings: a string as plain text, anything else as JSON, in name order", () => {
    const m = deployManifest({ ...base, wrangler: { ...base.wrangler, vars: { MAX_VIEWERS: 500, GREETING: "hi", FLAGS: ["a"] } } });
    assert.deepEqual(m.bindings.slice(2), [
      { type: "json", name: "FLAGS", json: ["a"] },
      { type: "plain_text", name: "GREETING", text: "hi" },
      { type: "json", name: "MAX_VIEWERS", json: 500 },
    ]);
  });

  test("keep_vars decides whether the variables set on the Worker are kept, as wrangler's does; the secrets always are", () => {
    assert.deepEqual(deployManifest({ ...base, wrangler: { ...base.wrangler, keep_vars: true } }).keep_bindings, ["plain_text", "json", "secret_text", "secret_key"]);
    const { keep_vars: _keep, ...without } = base.wrangler;
    assert.deepEqual(deployManifest({ ...base, wrangler: without }).keep_bindings, ["secret_text", "secret_key"]);
    assert.deepEqual(deployManifest({ ...base, wrangler: { ...base.wrangler, keep_vars: false } }).keep_bindings, ["secret_text", "secret_key"]);
    assert.throws(() => deployManifest({ ...base, wrangler: { ...base.wrangler, keep_vars: "yes" } }), /keep_vars/);
  });

  test("a binding to another Worker's class is an error: this upload does not carry one", () => {
    const foreign = { ...base.wrangler, durable_objects: { bindings: [{ name: "HUB", class_name: "PublishHub", script_name: "other" }] } };
    assert.throws(() => deployManifest({ ...base, wrangler: foreign }), /script_name/);
  });

  test("every key in the real wrangler.jsonc is one the manifest has decided about", () => {
    const known = new Set([...CARRIED_KEYS, ...DEPLOYED_ELSEWHERE_KEYS]);
    assert.deepEqual(Object.keys(wrangler).filter((k) => !known.has(k)), []);
  });

  test("the lists of keys are sorted, one per line, and the top-level two share none", () => {
    for (const list of [CARRIED_KEYS, DEPLOYED_ELSEWHERE_KEYS, DURABLE_OBJECTS_KEYS, DURABLE_BINDING_KEYS]) assert.deepEqual([...list], [...list].sort());
    assert.deepEqual(CARRIED_KEYS.filter((k) => DEPLOYED_ELSEWHERE_KEYS.includes(k)), []);
  });
});

describe("parseWranglerConfig", () => {
  test("reads comments and trailing commas, and refuses what is not JSON", async () => {
    assert.deepEqual(await parseWranglerConfig('{ // note\n "a": [1, 2,], /* b */ "c": "// not a comment" }'), { a: [1, 2], c: "// not a comment" });
    await assert.rejects(parseWranglerConfig("{ nope"), /could not be read/);
  });
});

// The output folder is deleted whole, before a build and after a failed one, so an --out that
// is or holds the checkout would delete it. The predicate is tested here with a scratch root.
// That bundleServiceCue and the command call it (the command before its try, whose failure
// path deletes the folder too) is not: a test that left either call out would delete this
// checkout, so it was proved by hand in a throwaway clone instead.
describe("an output folder that is or holds the checkout is refused", () => {
  const root = scratchDir();
  const checkout = path.join(root, "repo");
  fs.mkdirSync(path.join(checkout, "build"), { recursive: true });
  fs.mkdirSync(path.join(root, "..repo-sibling"), { recursive: true });

  test("the checkout, an ancestor of it, or a link to one", () => {
    fs.symlinkSync(root, path.join(root, "link-to-parent"));
    for (const out of [checkout, root, path.join(checkout, "build", ".."), path.join(root, "link-to-parent")]) {
      assert.match(outDirProblem(out, checkout) ?? "", /is or holds the checkout/, out);
    }
    // The checkout itself reached through a link, as one under a Mac's /tmp is.
    assert.match(outDirProblem(checkout, path.join(root, "link-to-parent", "repo")) ?? "", /is or holds the checkout/);
    // A checkout whose name starts with "..": inside the folder, though its relative path starts like a parent's.
    assert.match(outDirProblem(root, path.join(root, "..repo-sibling")) ?? "", /is or holds the checkout/);
  });

  test("a folder inside the checkout, beside it, or elsewhere", () => {
    for (const out of [path.join(checkout, "build", "servicecue"), path.join(root, "..repo-sibling"), path.join(root, "elsewhere"), OUT]) {
      assert.equal(outDirProblem(out, checkout), null, out);
    }
  });
});
