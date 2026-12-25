// The shared console record, held to what console-record.ts says it does.
//
// What a FAILING test prints can only be seen from outside one, so those cases write a
// small test file, run it through `node --test`, and read what came out.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as runner from "node:test";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { recordConsole, type WatchingMethod } from "./console-record.js";

const LEVELS = ["log", "info", "warn", "error", "debug"] as const;
const real = LEVELS.map((level) => console[level]);
const now = () => LEVELS.map((level) => console[level]);

const dir = mkdtempSync(path.join(tmpdir(), "su-console-record-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Run `body` as a test file of its own. `said` is each printout, a heading and its lines. */
function runFile(body: string): { failed: boolean; output: string; said: string[] } {
  const file = path.join(dir, "child.test.mjs");
  const base = fileURLToPath(new URL("./console-record.ts", import.meta.url));
  writeFileSync(
    file,
    `import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { recordConsole } from ${JSON.stringify(base)};
${body}`,
  );
  // Without this the inner runner reports to the outer one instead of printing.
  const { NODE_TEST_CONTEXT: _outer, ...env } = process.env;
  const out = spawnSync(process.execPath, ["--test", "--test-reporter=tap", file], { encoding: "utf8", env });
  const output = out.stdout + out.stderr;
  const said = [...output.matchAll(/^# recordConsole: what (.*) wrote to the console:\n((?:# {3}.*\n)*)/gm)].map((m) => `${m[1]}\n${m[2]!.replaceAll(/^# {3}/gm, "")}`);
  return { failed: out.status !== 0, output, said };
}

describe("what it records", () => {
  it("is every level, in order, each with its level, its text and what it was handed", (t) => {
    const said = recordConsole(t);
    const config = { password: "hunter2", at: { port: 1 } };
    const failure = new Error("boom");
    console.warn("[x] moved", config);
    console.log("a", 1, ["b"]);
    console.debug("quietly");
    console.error("failed:", failure);
    console.info();
    assert.deepEqual(
      said.lines.map((l) => `${l.level} ${l.text}`),
      ["warn [x] moved { password: 'hunter2', at: { port: 1 } }", "log a 1 [ 'b' ]", "debug quietly", "error failed: Error: boom", "info "],
    );
    assert.equal(said.lines[0]!.args[1], config);
    assert.equal(said.lines[3]!.args[1], failure);
  });

  it("reads back whole, by level, by tag and by pattern, until it is emptied", (t) => {
    const said = recordConsole(t);
    console.warn("[a] one");
    console.log("[b] two");
    console.error("[a] three");
    assert.deepEqual(said.text(), ["[a] one", "[b] two", "[a] three"]);
    assert.deepEqual(said.text("warn"), ["[a] one"]);
    assert.deepEqual(said.text("error", "log"), ["[b] two", "[a] three"]);
    assert.deepEqual(said.matching("[a]"), ["[a] one", "[a] three"]);
    // A global pattern keeps its place between tests of it, and would skip a line.
    assert.deepEqual(said.matching(/^\[\w\] t/g), ["[b] two", "[a] three"]);
    said.lines.length = 0;
    assert.deepEqual([said.text(), said.matching("")], [[], []]);
  });

  it('"nothing was logged" goes red on a line nobody expected, at any level, and shows it', (t) => {
    const said = recordConsole(t);
    assert.deepEqual(said.text(), []);
    for (const level of LEVELS) {
      said.lines.length = 0;
      console[level](`[surprise] at ${level}`);
      const shows = { message: new RegExp(`\\[surprise\\] at ${level}`) };
      assert.throws(() => assert.deepEqual(said.text(), []), shows);
      assert.throws(() => assert.deepEqual(said.text(level), []), shows);
      assert.throws(() => assert.deepEqual(said.matching("[surprise]"), []), shows);
    }
  });

  it("tells a method that only watches the console, and does not print through it", async (t) => {
    const heard: unknown[][] = [];
    const outer = console.error;
    const watching: WatchingMethod = () => assert.fail("the line was printed");
    watching.hears = (...args) => void heard.push(args);
    console.error = watching;
    try {
      await t.test("inner", (inner) => {
        recordConsole(inner);
        console.error("a", 1);
        console.warn("not its level");
      });
    } finally {
      console.error = outer;
    }
    assert.deepEqual(heard, [["a", 1]]);
  });
});

describe("when a test fails", () => {
  it("what it wrote is printed with its name, and a passing test's is not", () => {
    const { said, output } = runFile(`
      test("passes", (t) => { recordConsole(t); console.error("not worth saying"); });
      test("fails", (t) => { const said = recordConsole(t); console.log("[x] first", { why: "this" }); said.lines.length = 0; console.debug("[x] second\\n[y] forged"); throw new Error("no"); });`);
    assert.deepEqual(said, ['"fails", which failed,\nlog [x] first { why: \'this\' }\ndebug [x] second\n  [y] forged\n']);
    assert.doesNotMatch(output, /not worth saying/);
  });

  it("whatever failed it: a hook before the recorder's or after it, a subtest, a time out", () => {
    const { said } = runFile(`
      describe("a", () => { afterEach(() => { throw new Error("no"); }); test("by afterEach", (t) => { recordConsole(t); console.log("one"); }); });
      test("by a later after", (t) => { recordConsole(t); console.log("two"); t.after(() => { throw new Error("no"); }); });
      test("by a subtest", async (t) => { recordConsole(t); console.log("three"); await t.test("inner", () => { throw new Error("no"); }); });
      test("by the clock", { timeout: 40 }, (t) => { recordConsole(t); console.log("four"); return new Promise((r) => setTimeout(r, 200)); });
      test("passes", (t) => { recordConsole(t); console.log("five"); });`);
    assert.deepEqual(said.sort(), ['"by a later after", which failed,\nlog two\n', '"by a subtest", which failed,\nlog three\n', '"by afterEach", which failed,\nlog one\n', '"by the clock", which failed,\nlog four\n']);
  });

  it("with one recorder for the file, prints that test's lines, its hooks' and its subtests' included", () => {
    const { said } = runFile(`
      recordConsole();
      beforeEach((t) => console.log("before " + t.name));
      test("passes", () => console.log("quiet"));
      test("fails", () => { console.warn("loud"); throw new Error("no"); });
      test("outer", async (t) => { await t.test("inner", () => console.log("inside")); console.log("outside"); throw new Error("no"); });
      test("last", () => console.log("quiet too"));`);
    assert.deepEqual(said, ['"fails", which failed,\nlog before fails\nwarn loud\n', '"outer", which failed,\nlog before outer\nlog before inner\nlog inside\nlog outside\n']);
  });

  it("with one recorder for the file, prints what a later hook wrote as it failed the test", () => {
    const { said } = runFile(`
      recordConsole();
      afterEach((t) => { if (t.name === "first") { console.error("in the hook"); throw new Error("no"); } });
      test("first", () => console.log("one"));
      test("second", () => console.log("two"));`);
    assert.deepEqual(said, ['"first", which failed,\nlog one\nerror in the hook\n']);
  });

  it("prints what was written outside every test when the file itself fails", () => {
    const teardown = runFile(`
      recordConsole();
      test("passes", () => console.log("quiet"));
      after(() => { console.warn("on the way out"); throw new Error("no"); });`);
    assert.ok(teardown.failed);
    assert.deepEqual(teardown.said, ["the file, which failed,\nwarn on the way out\n"]);
    for (const thrown of ['throw new Error("no");', 'await Promise.reject(new Error("no"));']) {
      const load = runFile(`recordConsole(); console.log("loading"); ${thrown}`);
      assert.deepEqual(load.said, ["the file, which failed,\nlog loading\n"], thrown);
    }
  });
});

describe("the real console", () => {
  it("comes back when the test ends, and code that kept the recorder's method writes to it", async (t) => {
    let kept!: typeof console.warn;
    await t.test("one", (inner) => {
      recordConsole(inner);
      assert.ok(now().every((method, i) => method !== real[i]));
      kept = console.warn;
    });
    assert.deepEqual(now(), real);
    await t.test("two", (inner) => {
      const said = recordConsole(inner);
      console.warn("in");
      assert.deepEqual(said.text(), ["in"]);
    });
    assert.deepEqual(now(), real);
    // The real method can be watched only at its stream.
    const seen: unknown[] = [];
    t.mock.method(process.stderr, "write", (chunk: unknown) => seen.push(chunk) > 0);
    kept("late");
    t.mock.restoreAll();
    assert.deepEqual(seen, ["late\n"]);
  });

  it("comes back when the test throws, and at the end of a file, after its teardown", () => {
    const { output } = runFile(`
      const real = console.log;
      test("throws", (t) => { recordConsole(t); throw new Error("no"); });
      test("next", () => { process.stdout.write("after a throw: " + (console.log === real) + "\\n"); });`);
    assert.match(output, /after a throw: true/);
    const file = runFile(`
      const real = console.log;
      recordConsole();
      test("x", () => {});
      after(() => {
        if (console.log === real) throw new Error("gone before the teardown");
        process.on("exit", () => console.log("restored: " + (console.log === real)));
      });`);
    assert.ok(!file.failed, file.output);
    assert.match(file.output, /restored: true/);
  });
});

describe("a wrong use throws", () => {
  let hook: unknown;
  before((t) => {
    try {
      recordConsole(t);
    } catch (e) {
      hook = e;
    }
  });

  it("a second recorder in one test, a subtest of it included", async (t) => {
    recordConsole(t);
    assert.throws(() => recordConsole(t), /already installed/);
    await t.test("inner", (inner) => assert.throws(() => recordConsole(inner), /already installed/));
  });

  it("a test's recorder in a file that has one", () => {
    const { output } = runFile(`recordConsole(); test("x", (t) => { recordConsole(t); });`);
    assert.match(output, /not ok 1 - x[^]*already installed/);
  });

  it("a file's recorder inside a test", { skip: !("getTestContext" in runner) && "this Node cannot say it is inside a test" }, () => {
    assert.throws(() => recordConsole(), /with no context inside a test/);
    assert.deepEqual(now(), real, "the refused call left itself in");
  });

  it("the context of a describe or of the file, which no one test ends", () => {
    assert.match(String(hook), /handed the context of a file or a describe \("a wrong use throws"\)/);
    const { output } = runFile(`before((t) => { try { recordConsole(t); } catch (e) { process.stdout.write(String(e) + "\\n"); } }); test("x", () => {});`);
    assert.match(output, /handed the context of a file or a describe \("<root>"\)/);
  });
});
