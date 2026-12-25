// The shared folder, held to what scratch-dir.ts says it does.
//
// What is left when a file has ended, and what a FAILING one prints, can only be seen from
// outside, so those cases write a small test file, run it through `node --test` with a
// temporary folder of its own, and read what came out and what is still there.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, it, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { scratchDir } from "./scratch-dir.js";

const BASE = fileURLToPath(new URL("./scratch-dir.ts", import.meta.url));

/** Run `body` as a test file of its own. `left` is what it left in its temporary folder. */
function runFile(t: TestContext, body: string): { failed: boolean; output: string; left: string[]; tmp: string } {
  const own = scratchDir(t);
  const tmp = path.join(own, "tmp");
  mkdirSync(tmp);
  const file = path.join(own, "child.test.mjs");
  writeFileSync(
    file,
    `import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { scratchDir } from ${JSON.stringify(pathToFileURL(BASE).href)};
${body}`,
  );
  // Without this the inner runner reports to the outer one instead of printing.
  const { NODE_TEST_CONTEXT: _outer, ...env } = process.env;
  const out = spawnSync(process.execPath, ["--test", "--test-reporter=tap", file], { encoding: "utf8", env: { ...env, TMPDIR: tmp, TMP: tmp, TEMP: tmp } });
  return { failed: out.status !== 0, output: out.stdout + out.stderr, left: readdirSync(tmp), tmp };
}

describe("the folder", () => {
  it("is new, empty and at its real path, with room after it for a socket's name", (t) => {
    // A temporary folder behind a link, as macOS has it, on any machine.
    const own = scratchDir(t);
    mkdirSync(path.join(own, "real"));
    symlinkSync(path.join(own, "real"), path.join(own, "link"), "junction");
    const { TMPDIR } = process.env;
    t.after(() => (TMPDIR === undefined ? delete process.env.TMPDIR : (process.env.TMPDIR = TMPDIR)));
    process.env.TMPDIR = path.join(own, "link");
    const [a, b] = [scratchDir(t), scratchDir(t)];
    assert.notEqual(a, b);
    assert.deepEqual(readdirSync(a), []);
    if (process.platform !== "win32") assert.equal(path.dirname(a), path.join(own, "real"));
    assert.ok(path.basename(a).length <= 9, a);
  });
});

describe("a test's own", () => {
  let last = "";

  it("is still there for the test's teardown, however late that was registered", (t) => {
    last = scratchDir(t);
    t.after(async () => {
      await new Promise((r) => setTimeout(r, 20));
      writeFileSync(path.join(last, "closed"), "");
    });
  });

  it("is gone when the next test starts", () => {
    assert.notEqual(last, "");
    assert.equal(existsSync(last), false);
  });

  it("is removed when the test fails or runs out of time, and from a beforeEach hook's context", (t) => {
    const run = runFile(
      t,
      `const seen = [];
beforeEach((c) => seen.push(scratchDir(c)));
const gone = () => assert.deepEqual(seen.splice(0, seen.length - 1).filter((d) => existsSync(d)), []);
test("fails", () => { throw new Error("its own failure"); });
test("is late", { timeout: 50 }, () => { gone(); return new Promise((r) => setTimeout(r, 200)); });
test("sees both gone", gone);`,
    );
    assert.match(run.output, /^not ok \d+ - fails$/m);
    assert.match(run.output, /^not ok \d+ - is late$/m);
    assert.match(run.output, /^ok \d+ - sees both gone$/m);
    assert.deepEqual(run.left, []);
  });

  it("is removed again at the end of the file when something put it back", (t) => {
    const run = runFile(t, `let dir; test("a", (t) => { dir = scratchDir(t); }); test("b", () => { assert.ok(!existsSync(dir)); mkdirSync(dir); });`);
    assert.equal(run.failed, false, run.output);
    assert.deepEqual(run.left, []);
  });

  it("is removed while a process the test has stopped is still writing in it", async (t) => {
    let writer: ReturnType<typeof spawn> | undefined;
    let dir = "";
    after(() => void writer?.kill());
    await t.test("a writer outlives it", async (sub) => {
      dir = scratchDir(sub);
      writer = spawn(process.execPath, ["-e", `const fs = require("fs"); const end = Date.now() + 300; let i = 0; console.log("up"); while (Date.now() < end) try { fs.writeFileSync(process.argv[1] + "/" + i++, "x"); } catch {}`, dir]);
      await new Promise((r) => writer!.stdout!.once("data", r));
    });
    assert.equal(existsSync(dir), false);
  });
});

describe("the whole file's", () => {
  it("is there for the file's own teardown, and gone once it has ended", (t) => {
    const run = runFile(t, `const dir = scratchDir(); after(() => writeFileSync(dir + "/closed", "")); test("a", () => {}); test("b", () => assert.ok(existsSync(dir)));`);
    assert.equal(run.failed, false, run.output);
    assert.deepEqual(run.left, []);
  });
});

// Neither a mode nor a symlink's folder stops the removal on Windows, and root ignores one.
const canBeRefused = process.platform !== "win32" && process.getuid?.() !== 0;

describe("a folder that cannot be removed", { skip: !canBeRefused }, () => {
  const stuck = `const d = scratchDir(t); mkdirSync(d + "/held"); writeFileSync(d + "/held/f", ""); chmodSync(d + "/held", 0o500);`;
  const release = (tmp: string) => readdirSync(tmp).forEach((d) => chmodSync(path.join(tmp, d, "held"), 0o700));

  it("is named with its test, and fails the file though every test passed", (t) => {
    const run = runFile(t, `test("holds on", (t) => { ${stuck} });`);
    release(run.tmp);
    assert.match(run.output, /^ {0,4}ok \d+ - holds on$/m);
    assert.equal([...run.output.matchAll(/scratchDir: could not remove \S+su-\w+, made for "holds on": /g)].length, 1, run.output);
    assert.equal(run.failed, true);
  });

  it("does not take the place of the test's own failure", (t) => {
    const run = runFile(t, `test("holds on", (t) => { ${stuck} throw new Error("its own failure"); });`);
    release(run.tmp);
    assert.match(run.output, /error: 'its own failure'/);
    assert.match(run.output, /scratchDir: could not remove /);
  });
});
