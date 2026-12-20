// What the public ServiceCue Worker takes from the app: the contract, and what the contract
// itself imports, and nothing else.
//
// The Worker (publish/servicecue/src) is served to anyone on the internet, and everything it
// imports from main/ is bundled into it. So its source is walked from every non-test file,
// recursively, through every relative import, type-only and export-from included, read by
// TypeScript's own preprocessor (not a regex, so a comment naming a path is not an import),
// and two exact lists are pinned: the main/ files the Worker's own files import, which is the
// contract alone, and every main/ file the walk reaches through them. A new import into main/,
// direct or one file further on, changes a list here on purpose or fails. Every other
// specifier (a package or an alias such as @main/) is pinned too, since the walk does not
// follow it.
//
// It lives in scripts/ and not under the Worker because the Worker's own TypeScript has no
// preprocessor to call; ci-scope.ts runs it in the worker job.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import ts from "typescript";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "publish/servicecue/src");
const MAIN = path.join(ROOT, "main") + path.sep;
const rel = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");

/** Every import, export-from, side-effect import and dynamic import() a file makes, type-only ones included. */
function specifiers(text: string): string[] {
  return ts.preProcessFile(text, true, true).importedFiles.map((f) => f.fileName);
}

/** The file a relative specifier names: as written, or the .ts a `.js` stands for under the Worker's bundler. */
function resolve(from: string, spec: string): string | null {
  const target = path.resolve(path.dirname(from), spec);
  for (const candidate of [target, target.replace(/\.js$/, ".ts"), `${target}.ts`]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** The Worker's own source: every .ts under src/, at any depth, but its tests. */
function workerFiles(): string[] {
  return (fs.readdirSync(SRC, { recursive: true }) as string[])
    .map((f) => path.join(SRC, f))
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
}

function walk(roots: string[]): { direct: string[]; reached: string[]; bare: string[]; unresolved: string[] } {
  const own = new Set(roots);
  const bare = new Set<string>();
  const direct = new Set<string>();
  const reached = new Set<string>();
  const unresolved: string[] = [];
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of specifiers(fs.readFileSync(file, "utf8"))) {
      if (!spec.startsWith("./") && !spec.startsWith("../")) {
        bare.add(spec);
        continue;
      }
      const target = resolve(file, spec);
      if (!target) {
        unresolved.push(`${rel(file)}: ${spec}`);
        continue;
      }
      if (target.startsWith(MAIN)) {
        reached.add(rel(target));
        if (own.has(file)) direct.add(rel(target));
      }
      if (target.endsWith(".ts") && !target.endsWith(".d.ts")) queue.push(target);
    }
  }
  return { direct: [...direct].sort(), reached: [...reached].sort(), bare: [...bare].sort(), unresolved: unresolved.sort() };
}

describe("the ServiceCue Worker's imports from main/", () => {
  it("are read the way the bundler reads them, type-only and export-from included", () => {
    assert.deepEqual(specifiers('import type { A } from "./a.ts";\nexport { b } from "./b.js";\n// import "./c.ts";\nawait import("./d.ts");\n'), [
      "./a.ts",
      "./b.js",
      "./d.ts",
    ]);
  });

  const files = workerFiles();
  const { direct, reached, bare, unresolved } = walk(files);

  it("walk the Worker's own source, at any depth", () => {
    assert.ok(files.some((f) => rel(f) === "publish/servicecue/src/validate.ts"), "the walk did not find validate.ts");
    assert.ok(!files.some((f) => f.endsWith(".test.ts")), "the walk took in a test");
  });

  it("each resolve to a file", () => {
    assert.deepEqual(unresolved, []);
  });

  it("are relative, and the only other names are the runtime's: no alias reaches main/ unseen", () => {
    assert.deepEqual(bare, [
      "cloudflare:workers",
    ]);
  });

  it("are the contract alone, from the Worker's own files", () => {
    assert.deepEqual(direct, [
      "main/types/servicecue-publish.ts",
    ]);
  });

  it("reach only the contract and what it imports", () => {
    assert.deepEqual(reached, [
      "main/types/limits.ts",
      "main/types/servicecue-publish.ts",
      "main/types/stageplots.ts",
    ]);
  });
});
