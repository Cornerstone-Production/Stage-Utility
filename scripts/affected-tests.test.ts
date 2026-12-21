// affected-tests.test.ts — `npm run test:affected` picks the tests a change reaches.
//
// The graph and the plan run for real over a small tree written to a temp dir, and once
// over this repository. Not tested here: running the selection through run-tests.ts, which
// is `spawnSync` of a runner another file owns; that was driven by hand (`--list` is the
// same selection without the spawn).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";

import { allTests, buildImportGraph, parseArgs, plan } from "./affected-tests.ts";

const REPO = path.resolve(import.meta.dirname, "..");

let root: string;

function write(file: string, text = ""): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "su-affected-"));
  write("tsconfig.json", `{ // comments are legal here\n "compilerOptions": { "paths": { "@main/*": ["./main/*"] } } }`);
  write("package.json", "{}");
  // leaf <- mid <- top <- top.test: one test only reaches leaf through two hops.
  write("main/leaf.ts", "export const leaf = 1;\n");
  write("main/mid.ts", `import { leaf } from "./leaf.ts";\nexport const mid = leaf;\n`);
  write("main/top.ts", `import { mid } from "./mid.ts";\nexport const top = mid;\n`);
  write("main/top.test.ts", `import { top } from "./top.ts";\nvoid top;\n`);
  write("main/direct.test.ts", `import { leaf } from "./leaf.ts";\nvoid leaf;\n`);
  // A .js specifier that names a .ts file, a type-only import, an alias, a re-export.
  write("main/js-spec.ts", "export const js = 1;\n");
  write("main/js-spec.test.ts", `import { js } from "./js-spec.js";\nvoid js;\n`);
  write("main/types.ts", "export interface Shape { a: number }\n");
  write("main/type-only.test.ts", `import type { Shape } from "./types.ts";\nexport type S = Shape;\n`);
  write("main/aliased.ts", "export const aliased = 1;\n");
  write("renderer/aliased.test.ts", `import { aliased } from "@main/aliased.ts";\nvoid aliased;\n`);
  write("main/barrel.ts", `export * from "./barrel-inner.ts";\n`);
  write("main/barrel-inner.ts", "export const inner = 1;\n");
  write("main/barrel.test.ts", `import { inner } from "./barrel.ts";\nvoid inner;\n`);
  // Unrelated to everything above.
  write("main/lonely.ts", "export const lonely = 1;\n");
  write("main/lonely.test.ts", `import { lonely } from "./lonely.ts";\nvoid lonely;\n`);
  // A test file that is not a pattern match is not a test.
  write("main/helper.test.mjs", `import "./leaf.ts";\n`);
  write("main/broken.ts", `import "./nowhere.ts";\n`);
  write("main/broken-alias.ts", `import "@main/nowhere.ts";\n`);
  write("main/package-import.ts", `import "node:fs";\nimport "esbuild";\n`);
  write("docs/guide.md", "# guide\n");
  write(".github/workflows/ci.yml", "name: ci\n");
  write("scripts/run-tests.ts", `import "./is-main.ts";\nexport const TEST_PATTERNS = [];\n`);
  write("scripts/is-main.ts", "export const isMain = 1;\n");
  write("scripts/test-reads.ts", "");
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

const tests = (changed: string[]): string[] => {
  const p = plan(root, changed);
  assert.equal(p.kind, "tests", p.kind === "full" ? p.reason : "");
  return p.tests;
};
const full = (changed: string[]): string => {
  const p = plan(root, changed);
  assert.equal(p.kind, "full", p.kind === "tests" ? `selected ${p.tests.join(", ")}` : "");
  return p.reason;
};

describe("affected tests, over a tree written for it", () => {
  it("selects the tests that import a changed file directly, and through a chain of imports", () => {
    assert.deepEqual(tests(["main/leaf.ts"]), ["main/direct.test.ts", "main/top.test.ts"]);
  });

  it("selects only the tests above a middle file, not the ones beside it", () => {
    assert.deepEqual(tests(["main/mid.ts"]), ["main/top.test.ts"]);
  });

  it("selects a changed test file itself, and nothing else for it", () => {
    assert.deepEqual(tests(["main/lonely.test.ts"]), ["main/lonely.test.ts"]);
  });

  it("selects nothing for a file no test reaches", () => {
    assert.deepEqual(tests(["main/lonely.ts", "main/lonely.test.ts"]), ["main/lonely.test.ts"]);
  });

  it("resolves a .js specifier to the .ts file", () => {
    assert.deepEqual(tests(["main/js-spec.ts"]), ["main/js-spec.test.ts"]);
  });

  it("counts a type-only import", () => {
    assert.deepEqual(tests(["main/types.ts"]), ["main/type-only.test.ts"]);
  });

  it("resolves a tsconfig path alias", () => {
    assert.deepEqual(tests(["main/aliased.ts"]), ["renderer/aliased.test.ts"]);
  });

  it("follows `export * from`", () => {
    assert.deepEqual(tests(["main/barrel-inner.ts"]), ["main/barrel.test.ts"]);
  });

  it("does not run a .test.mjs the suite's patterns do not name", () => {
    assert.ok(!tests(["main/leaf.ts"]).includes("main/helper.test.mjs"));
  });

  it("selects no test for documentation nothing reads", () => {
    assert.deepEqual(tests(["docs/guide.md"]), []);
  });

  it("runs everything for package.json, a lockfile or a tsconfig", () => {
    assert.match(full(["package.json"]), /package\.json changed/);
    assert.match(full(["publish/servicecue/package-lock.json"]), /package-lock\.json changed/);
    assert.match(full(["tsconfig.tooling.json"]), /tsconfig\.tooling\.json changed/);
  });

  it("runs everything for the test runner and what it loads", () => {
    assert.match(full(["scripts/run-tests.ts"]), /loaded by the test runner/);
    assert.match(full(["scripts/test-reads.ts"]), /loaded by the test runner/);
    assert.match(full(["scripts/is-main.ts"]), /loaded by the test runner/);
  });

  it("runs everything for a deleted file", () => {
    assert.match(full(["main/gone.ts"]), /main\/gone\.ts was deleted/);
  });

  it("runs everything for a file nothing imports that is not documentation", () => {
    assert.match(full([".github/workflows/ci.yml"]), /not imported by anything/);
  });

  it("runs everything for a changed file with an import that names no file", () => {
    assert.match(full(["main/broken.ts"]), /imports \.\/nowhere\.ts, which names no file/);
  });

  it("runs everything for a changed file with an alias import that names no file, and not for a package", () => {
    assert.match(full(["main/broken-alias.ts"]), /imports @main\/nowhere\.ts, which names no file/);
    assert.deepEqual(tests(["main/package-import.ts"]), []);
  });

  it("lists every test the patterns name, and not a node_modules one", () => {
    write("main/node_modules/x/x.test.ts");
    assert.ok(!allTests(root).some((f) => f.includes("node_modules")));
    assert.equal(allTests(root).includes("main/direct.test.ts"), true);
  });
});

describe("affected tests, the command line", () => {
  it("reads --base in both forms, --list, files, and passes other flags on", () => {
    const a = parseArgs(["--base", "main", "--list", "main/leaf.ts", "--test-name-pattern=x"]);
    assert.equal(a.base, "main");
    assert.equal(a.list, true);
    assert.deepEqual(a.files, ["main/leaf.ts"]);
    assert.deepEqual(a.passthrough, ["--test-name-pattern=x"]);
    assert.equal(parseArgs(["--base=beta"]).base, "beta");
    assert.equal(parseArgs([]).base, "origin/beta");
  });

  it("refuses --base with no ref, an empty one, or a flag in its place", () => {
    assert.throws(() => parseArgs(["--base"]), /--base needs a ref/);
    assert.throws(() => parseArgs(["--base", "--list"]), /--base needs a ref/);
    assert.throws(() => parseArgs(["--base="]), /--base needs a ref/);
  });
});

describe("affected tests, over this repository", () => {
  const list = (file: string): string[] => execFileSync(process.execPath, ["scripts/affected-tests.ts", "--list", file], { cwd: REPO, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter(Boolean);

  it("selects the tests of a real service file and none from an unrelated area", () => {
    const selected = list("main/services/export-filename.ts");
    // Direct importers, and a test that reaches it through the routes that use it.
    for (const known of ["main/services/export-filename.test.ts", "main/services/patch-export.test.ts", "main/services/routes/view-export-route.test.ts"]) {
      assert.ok(fs.existsSync(path.join(REPO, known)), `${known} moved: update this list`);
      assert.ok(selected.includes(known), `${known} was not selected`);
    }
    // Tooling scripts and an unrelated renderer widget do not import it.
    for (const unrelated of ["scripts/release-notes.test.ts", "renderer/components/ui/color-field-single.test.tsx"]) {
      assert.ok(fs.existsSync(path.join(REPO, unrelated)), `${unrelated} moved: update this list`);
      assert.ok(!selected.includes(unrelated), `${unrelated} was selected`);
    }
    assert.ok(selected.length < allTests(REPO).length / 2, `selected ${selected.length} of ${allTests(REPO).length}`);
  });

  it("builds its graph over every source file without an unresolved relative or alias import", () => {
    const graph = buildImportGraph(REPO);
    assert.deepEqual([...graph.unresolved], []);
  });
});
