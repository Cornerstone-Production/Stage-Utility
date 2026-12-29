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
import { inspect } from "node:util";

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
  const out = spawnSync(process.execPath, ["--test", "--test-timeout=600", "--test-reporter=tap", file], { encoding: "utf8", env });
  const output = out.stdout + out.stderr;
  const said = [...output.matchAll(/^# recordConsole: what (.*) wrote to the console:\n((?:# (?: {2}.*|".*" starts)\n)*)/gm)].map((m) => `${m[1]}\n${m[2]!.replaceAll(/^# (?: {2})?/gm, "")}`);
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

  it("cuts nothing an array or a string holds, and shows what an Error carries, wherever it is", (t) => {
    const said = recordConsole(t);
    console.log(Array.from({ length: 101 }, (_, i) => (i === 100 ? "hunter2" : i)));
    console.log({ s: `${"x".repeat(12_000)}hunter2` });
    const odd = Object.assign(new Error("odd list"), { words: ["hunter2"] });
    assert.ok(said.text().every((l) => l.includes("hunter2")));
    said.lines.length = 0;
    const loop = new Error("loop");
    loop.cause = { again: loop };
    for (const e of [odd, new Error("a", { cause: odd }), new AggregateError([odd], "many"), { at: [new RangeError("plain"), odd] }, loop, new TypeError("plain")]) console.error(e);
    assert.deepEqual(said.text(), [
      "Error: odd list { words: [ 'hunter2' ] }",
      "Error: a { cause: Error: odd list { words: [ 'hunter2' ] } }",
      "AggregateError: many { errors: [ Error: odd list { words: [ 'hunter2' ] } ] }",
      "{ at: [ RangeError: plain, Error: odd list { words: [ 'hunter2' ] } ] }",
      "Error: loop { cause: { again: [shown above] } }",
      "TypeError: plain",
    ]);
    // Each lists all of them: written out in full every time, twelve would never finish.
    const shared = Array.from({ length: 12 }, (_, i) => Object.assign(new Error(`e${i}`), { all: [] as Error[] }));
    for (const e of shared) e.all = shared;
    console.error(shared[0]);
    assert.match(said.text().at(-1)!, /Error: e11 \{/);
    assert.ok(said.text().at(-1)!.length < 10_000);
    assert.ok(!(inspect.custom in Error.prototype), "the way it prints an Error was left in");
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

  it("shows a secret that only a stack holds, wherever the Error is, when asked for everything", (t) => {
    const said = recordConsole(t);
    /** An Error whose message was cleaned after something had read its stack, which keeps it. */
    const cleaned = (message: string, more?: ErrorOptions): Error => {
      const e = new Error("sent hunter2", more);
      assert.match(e.stack!, /hunter2/);
      e.message = message;
      return e;
    };
    const ring = cleaned("ring");
    ring.cause = ring;
    const holds: Record<string, unknown> = {
      "an Error": cleaned("plain"),
      "one with a field of its own": Object.assign(cleaned("coded"), { code: "EIO" }),
      "a cause": new Error("outer", { cause: new Error("middle", { cause: cleaned("inner") }) }),
      "an AggregateError's": new AggregateError([new Error("fine"), cleaned("nested")], "many"),
      "a field's": Object.assign(new Error("carrier"), { from: { deep: [cleaned("carried")] } }),
      "an object's": { at: new Map([["k", cleaned("mapped")]]) },
      "one that is its own cause": ring,
    };
    for (const [what, held] of Object.entries(holds)) {
      for (const level of LEVELS) {
        said.lines.length = 0;
        console[level]("failed:", held);
        assert.ok(!said.text().join("\n").includes("hunter2"), `${what}: the case is not about a stack`);
        assert.ok(said.everything().includes("hunter2"), `${what}, at ${level}: ${said.everything()}`);
      }
    }
    said.lines.length = 0;
    console.log("[a] one", { password: "p1" });
    console.debug("[b] two");
    assert.match(said.everything(), /^\[a\] one \{ password: 'p1' \}\n[^]*\[b\] two/);
    // Asking for the stacks once does not put them in the text of the next line.
    console.error(ring);
    assert.equal(said.text().at(-1), "Error: ring { cause: [shown above] }");
    said.lines.length = 0;
    assert.equal(said.everything(), "");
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
    let printed = 0;
    const watching: WatchingMethod = () => void printed++;
    watching.hears = (...args) => void heard.push(args);
    console.error = watching;
    try {
      let kept = console.error;
      await t.test("first", (inner) => {
        recordConsole(inner);
        console.error("a", 1);
        console.warn("not its level");
        kept = console.error;
      });
      // As a DOM taken down after the test it was put in during does.
      console.error = kept;
      await t.test("second, over the first's dead method", (inner) => {
        recordConsole(inner);
        console.error("b");
      });
    } finally {
      console.error = outer;
    }
    assert.deepEqual([heard, printed], [[["a", 1], ["b"]], 0]);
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

  it("though its own hook never ran: process.exit, or another hook that threw first", () => {
    const { said } = runFile(`
      describe("a", () => { afterEach(() => { throw new Error("no"); }); test("by afterEach", (t) => { recordConsole(t); console.log("one"); }); });
      test("exits", (t) => { recordConsole(t); console.log("two"); process.exit(1); });`);
    assert.deepEqual(said, ['"by afterEach", which failed,\nlog one\n', '"exits", which failed,\nlog two\n']);
  });

  // A write that returns before all is out is cut by the exit; a kill leaves no exit to print at.
  for (const [ends, how] of [["exits at once", "process.exit(1);"], ["is killed and never exits", 'setTimeout(() => process.kill(process.pid, "SIGKILL"), 300); throw new Error("no");']]) {
    it(`all of it, however long, though the file ${ends}`, () => {
      for (const forFile of [true, false]) {
        const { said, output } = runFile(`${forFile ? "recordConsole();" : ""} test("x", (t) => { ${forFile ? "" : "recordConsole(t);"} for (let i = 0; i < 2000; i++) console.log(i + " ".repeat(98) + "."); ${how} });`);
        assert.equal(said.length, 1, output.slice(-2000));
        assert.match(said[0]!, /\nlog 1999 +\.\n$/);
      }
    });
  }

  // One recorder for the file: all of it, in order, whoever failed and whoever wrote.
  // What a failed test's end has printed is not printed again: a record may come in parts.
  const whole = (said: string[]) => said.map((s) => s.replace("this file, where something failed,\n", "")).join("");
  const late = "await new Promise((r) => setTimeout(r, 60));";
  for (const [what, body, lines] of [
    ["a test, with its hooks' lines and its subtests'", `beforeEach((t) => console.log("before " + t.name)); test("passes", () => console.log("quiet")); test("outer", async (t) => { await t.test("inner", () => console.log("inside")); console.warn("outside"); throw new Error("no"); });`, '"passes" starts\nlog before passes\nlog quiet\n"outer" starts\nlog before outer\n"inner" starts\nlog before inner\nlog inside\nwarn outside\n'],
    ["a describe's afterEach, a later test passing", `describe("d", () => { afterEach(() => { console.error("why"); throw new Error("no"); }); test("x", () => console.log("one")); }); test("y", () => {});`, '"x" starts\nlog one\nerror why\n"y" starts\n'],
    ["a describe's before, a later test passing", `describe("d", () => { before(() => { console.error("why"); throw new Error("no"); }); test("x", () => {}); }); test("y", () => {});`, 'error why\n"y" starts\n'],
    ["a describe's after, a later test passing", `describe("d", () => { after(() => { console.error("why"); throw new Error("no"); }); test("x", () => {}); }); test("y", () => {});`, '"x" starts\nerror why\n"y" starts\n'],
    ["process.exit", `test("x", () => { console.log("one"); process.exit(1); });`, '"x" starts\nlog one\n'],
    ["one of three tests side by side", `describe("d", { concurrency: true }, () => { for (const n of ["a", "b", "c"]) test(n, async () => { console.log(n); ${late} console.log(n + n); if (n === "b") throw new Error("no"); }); });`, '"a" starts\n"b" starts\n"c" starts\nlog a\nlog b\nlog c\nlog aa\nlog bb\nlog cc\n'],
    ["loading, after a test ran", `test("x", () => console.log("one")); ${late} throw new Error("no");`, '"x" starts\nlog one\n'],
    ["a time out, a line written after it", `test("x", { timeout: 20 }, async () => { ${late} console.log("late"); }); test("y", async () => { ${late}${late} });`, '"x" starts\n"y" starts\nlog late\n'],
    ["the file's teardown", `test("x", () => console.log("one")); after(() => { console.warn("on the way out"); throw new Error("no"); });`, '"x" starts\nlog one\nwarn on the way out\n'],
    ["loading", `console.log("loading"); throw new Error("no");`, "log loading\n"],
    ["loading, later", `console.log("loading"); await Promise.reject(new Error("no"));`, "log loading\n"],
  ] as const) {
    it(`with one recorder for the file, prints the whole record: failed by ${what}`, () => {
      const { failed, output, said } = runFile(`recordConsole(); ${body}`);
      assert.ok(failed, output);
      assert.equal(whole(said), lines, output);
    });
  }

  it("with one recorder for the file, prints what follows an error nothing caught as the rest of the record", () => {
    const { said } = runFile(`recordConsole(); test("x", () => { console.log("one"); setTimeout(() => { throw new Error("no"); }, 5); }); test("y", async () => { ${late} console.log("two"); });`);
    assert.equal(whole(said), '"x" starts\nlog one\n"y" starts\nlog two\n');
  });

  it("with one recorder for the file, prints nothing when it passes, or when nothing was written", () => {
    assert.deepEqual(runFile(`recordConsole(); test("x", () => console.error("one")); after(() => console.log("two"));`).said, []);
    assert.deepEqual(runFile(`recordConsole(); test("x", () => { throw new Error("no"); });`).said, []);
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

  it("a whole file's recorder below something that watches the console, whose teardown would take it out", () => {
    const { output } = runFile(`console.error = Object.assign(() => {}, { hears: () => {} }); recordConsole();`);
    assert.match(output, /recordConsole for a whole file goes above installDom/);
  });

  it("the context of a describe or of the file, which no one test ends", () => {
    assert.match(String(hook), /handed the context of a file or a describe \("a wrong use throws"\)/);
    const { output } = runFile(`before((t) => { try { recordConsole(t); } catch (e) { process.stdout.write(String(e) + "\\n"); } }); test("x", () => {});`);
    assert.match(output, /handed the context of a file or a describe \("<root>"\)/);
  });
});
