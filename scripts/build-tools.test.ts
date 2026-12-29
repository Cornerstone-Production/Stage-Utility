// Whether node_modules holds what a build needs (scripts/build-tools.ts).
// scripts/update-scripts.test.ts has update.sh and update.ps1 act on its answer.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { scratchDir } from "../main/services/fixtures/scratch-dir.ts";
import { missingPackages } from "./build-tools.ts";
import { writeTree } from "./web-build-test-helpers.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "build-tools.ts");

/** A checkout whose lockfile names `packages` and whose node_modules holds `installed`. */
function checkout(t: TestContext, packages: Record<string, unknown>, installed: Record<string, string>): string {
  const root = scratchDir(t);
  writeTree(root, {
    "package-lock.json": JSON.stringify({ packages: { "": { version: "1.0.0" }, ...packages } }),
    ...Object.fromEntries(Object.entries(installed).map(([at, version]) => [`${at}/package.json`, JSON.stringify({ version })])),
  });
  return root;
}
const LOCK = {
  "node_modules/tsx": { version: "4.0.0" },
  "node_modules/vite": { version: "8.0.0", dev: true },
  "node_modules/vite/node_modules/@babel/core": { version: "7.1.0", dev: true },
  "node_modules/@esbuild/other-os": { version: "0.28.0", optional: true },
  "node_modules/@types/react": { version: "19.0.0", devOptional: true },
};
const WHOLE = { "node_modules/tsx": "4.0.0", "node_modules/vite": "8.0.0", "node_modules/vite/node_modules/@babel/core": "7.1.0" };

describe("missingPackages", () => {
  it("finds nothing missing when every package is there at its version, but for an optional one", (t) => {
    assert.deepEqual(missingPackages(checkout(t, LOCK, WHOLE)), []);
  });

  it("finds a package that is not there, one of another version, and an optional one of another version", (t) => {
    assert.deepEqual(missingPackages(checkout(t, LOCK, { "node_modules/tsx": "4.0.0" })), ["vite@8.0.0", "@babel/core@7.1.0"]);
    assert.deepEqual(missingPackages(checkout(t, LOCK, { ...WHOLE, "node_modules/vite": "7.0.0" })), ["vite@8.0.0"]);
    assert.deepEqual(missingPackages(checkout(t, LOCK, { ...WHOLE, "node_modules/@esbuild/other-os": "0.27.0" })), ["@esbuild/other-os@0.28.0"]);
  });

  it("agrees with npm on this checkout, where npm ci has run", () => {
    assert.deepEqual(missingPackages(ROOT), []);
  });
});

it("says which on one line and exits 1, exits 0 and says nothing when none is, and fails when it cannot tell", (t) => {
  const run = (cwd: string) => {
    const r = spawnSync(process.execPath, ["--no-warnings", SCRIPT], { cwd, encoding: "utf8" });
    return { status: r.status, stdout: r.stdout };
  };
  assert.deepEqual(run(checkout(t, LOCK, WHOLE)), { status: 0, stdout: "" });
  assert.deepEqual(run(checkout(t, LOCK, {})), { status: 1, stdout: "node_modules does not have tsx@4.0.0 and 2 more, which a build needs\n" });
  assert.deepEqual(run(scratchDir(t)), { status: 1, stdout: "" });
});
