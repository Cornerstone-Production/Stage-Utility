// The order `npm test` runs its files in, and that a failure in any of them fails the run.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import { LONGEST, longestFirst } from "./run-in-order.ts";
import { TEST_PATTERNS } from "./run-tests.ts";

const suite = fs.globSync(TEST_PATTERNS, { cwd: path.join(import.meta.dirname, "..") });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "su-run-in-order-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("the longest files first", () => {
  it("runs every file of the suite once, whether LONGEST names it or not", () => {
    const files = [...suite, "scripts/brand-new.test.ts"];
    assert.deepEqual(longestFirst(files).sort(), [...files].sort());
  });

  it("puts the named ones first in their order, the rest by name, and drops a name with no file", () => {
    assert.deepEqual(longestFirst(["a", "d", "c", "b", "a"], ["c", "gone", "b"]), ["c", "b", "a", "d"]);
  });

  it("names files there are: one renamed would run last again, and slow every run", () => {
    assert.deepEqual(LONGEST.filter((f) => !suite.includes(f)), []);
  });
});

/** Run files of these bodies, in this order, one flag among this process's own. */
function run(bodies: Record<string, string>) {
  const files = Object.entries(bodies).map(([name, body]) => {
    const file = path.join(dir, `${name}.test.mjs`);
    fs.writeFileSync(file, `import { test } from "node:test";\n${body}`);
    return file;
  });
  const script = path.join(dir, "run.mjs");
  fs.writeFileSync(script, `import { runInOrder } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "run-in-order.ts")).href)};\nrunInOrder(${JSON.stringify(files)});`);
  const { NODE_TEST_CONTEXT: _outer, ...env } = process.env;
  const r = spawnSync(process.execPath, ["--test-timeout=700", script], { encoding: "utf8", env });
  return { status: r.status, out: r.stdout + r.stderr };
}

describe("npm test with no arguments", () => {
  /** Run run-in-order.ts itself in a folder holding these test files. */
  function suiteOf(name: string, files: string[]) {
    const cwd = path.join(dir, name);
    fs.mkdirSync(cwd);
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      fs.writeFileSync(path.join(cwd, file), `require("node:test").test(${JSON.stringify(`ran ${file}`)}, () => {});`);
    }
    const { NODE_TEST_CONTEXT: _outer, ...env } = process.env;
    const r = spawnSync(process.execPath, [path.join(import.meta.dirname, "run-in-order.ts")], { cwd, encoding: "utf8", env });
    return { status: r.status, out: r.stdout + r.stderr };
  }

  it("runs a file of every pattern, and none of a dependency's", () => {
    const one = TEST_PATTERNS.map((p) => p.replace("**/*", "deep/er/x"));
    const { status, out } = suiteOf("one-each", [...one, "renderer/node_modules/dep/y.test.ts"]);
    assert.equal(status, 0, out);
    assert.deepEqual([...out.matchAll(/ran (\S+)/g)].map((m) => m[1]), [...one].sort());
  });

  it("fails when there is not one test file", () => {
    const { status, out } = suiteOf("empty", []);
    assert.notEqual(status, 0, out);
    assert.match(out, /no test files under/);
  });
});

describe("a run", () => {
  it("starts the files in the order given, passes when all of it passed, and prints as node --test does", () => {
    const { status, out } = run({ z: 'test("last by name", () => {});', a: 'test("first by name", () => {});' });
    assert.equal(status, 0, out);
    assert.ok(out.indexOf("last by name") < out.indexOf("first by name"), out);
    assert.match(out, /ℹ pass 2\n/);
  });

  for (const [what, body] of [
    ["a test fails", 'test("x", () => { throw new Error("no"); });'],
    ["a file does not load", 'throw new Error("no");'],
    ["a file exits early", "process.exit(3);"],
    ["a test outlasts this process's time limit", 'test("x", () => new Promise((r) => setTimeout(r, 1500)));'],
  ] as const) {
    it(`fails when ${what}, a later file passing`, () => {
      const { status, out } = run({ bad: body, good: 'test("fine", () => {});' });
      assert.equal(status, 1, out);
      assert.match(out, /fine/);
    });
  }
});
