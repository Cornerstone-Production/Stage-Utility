// sharp stays out of the server bundle. Inlined, its loader would look for the
// native build beside server.mjs's own path inside the bundle and never find the
// node_modules/ the archive ships, so every stage-plot upload on a packaged
// install would fail. Builds the real bundle in memory and reads its metafile.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { isBuiltin } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

import { build } from "esbuild";

import { EXTERNAL_PACKAGES, bundleOptions, smokeBundle } from "./bundle-server.ts";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-server-test-"));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

test("the server bundle has no sharp inputs, and imports sharp at run time", async () => {
  const result = await build({ ...bundleOptions("build/server.mjs"), write: false, metafile: true, logLevel: "silent" });
  const inputs = Object.keys(result.metafile.inputs);
  assert.ok(inputs.some((f) => f.endsWith("main/services/stageplots-convert.ts")), "the bundle no longer contains the conversion; the test is not looking at the server");
  assert.deepEqual(inputs.filter((f) => /node_modules\/(sharp|@img)\//.test(f)), []);
  const imports = Object.values(result.metafile.outputs).flatMap((o) => o.imports.filter((i) => i.external).map((i) => i.path));
  assert.ok(imports.includes("sharp"), `sharp is not an external import of the bundle: ${JSON.stringify(imports.filter((i) => !i.startsWith("node:")))}`);
  assert.deepEqual(EXTERNAL_PACKAGES, ["sharp"]);
});

/** Each package in `lock` that the server loads and `npm ci --omit=dev` leaves out. */
function devPackagesLoaded(paths: string[], lock: Record<string, { dev?: boolean }>): string[] {
  const packages = new Set(paths.map((p) => p.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0]).filter((p) => p !== undefined));
  assert.deepEqual([...packages].filter((p) => !(p in lock)), [], "the server loads a package package-lock.json does not have");
  return [...packages].filter((p) => lock[p].dev).sort();
}

// An update that took its release's built pages installs with `npm ci --omit=dev`, so a dev
// dependency the server came to import would stop it at its next start. esbuild follows every
// import from server.ts, `await import()` included; tsx is what runs it on a git install.
test("nothing the running server loads is a dev dependency", async () => {
  const { packages: lock } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "package-lock.json"), "utf8")) as { packages: Record<string, { dev?: boolean }> };
  const { metafile } = await build({ ...bundleOptions("build/server.mjs"), write: false, metafile: true, logLevel: "silent" });
  const external = Object.values(metafile.outputs).flatMap((o) => o.imports.filter((i) => i.external && !isBuiltin(i.path)).map((i) => `node_modules/${i.path}`));
  const loaded = [...Object.keys(metafile.inputs), ...external, "node_modules/tsx", "node_modules/esbuild"];
  assert.deepEqual(devPackagesLoaded(loaded, lock), []);
  // One imported at the top, one through `await import()`, one left out of the bundle.
  for (const name of ["sax", "write-excel-file", "sharp"]) {
    assert.deepEqual(devPackagesLoaded(loaded, { ...lock, [`node_modules/${name}`]: { dev: true } }), [`node_modules/${name}`]);
  }
});

// The release step runs the bundle it just built (smokeBundle). A bundle that dropped the
// server is a valid file: the check this replaced looked for the text "createServer" and
// "STAGE_UTILITY_DATA" and 100 KB, and the stand-ins below carry all three.
const STAND_IN_PADDING = `// createServer STAGE_UTILITY_DATA ${"x".repeat(150_000)}\n`;

test("the real bundle starts, listens and answers /api/version as its own process", async () => {
  const outfile = path.join(scratch, "real", "server.mjs");
  await build({ ...bundleOptions(outfile), logLevel: "silent" });
  assert.equal(typeof (await smokeBundle(outfile)), "string");
});

test("a bundle that is big and names the server but does not run it is refused", async () => {
  const exits = path.join(scratch, "exits.mjs");
  fs.writeFileSync(exits, `${STAND_IN_PADDING}console.log("no server here");\n`);
  await assert.rejects(smokeBundle(exits), /exited 0 before it answered:\n.*no server here/s);

  const idles = path.join(scratch, "idles.mjs");
  fs.writeFileSync(idles, `${STAND_IN_PADDING}setInterval(() => {}, 1000);\n`);
  await assert.rejects(smokeBundle(idles, 600), /did not answer \/api\/version within 600 ms/);
});
