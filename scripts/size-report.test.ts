// The size report's line classifier and its area rules. Each case is a few lines of source and
// the exact per-line answer: a count would not notice a comment line and a code line trading
// places. Every case was proved red by breaking the rule it guards (see the commit message).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import { areaOf, classify, kindOf } from "./size-report.ts";

describe("classify: TypeScript and JavaScript, read by the TypeScript parser", () => {
  it("tells code, comment and blank lines apart, a trailing comment leaving the line code", () => {
    assert.deepEqual(classify("const a = 1; // why\n\n// note\nlet b; /* why */\n", "x.ts"), ["code", "blank", "comment", "code"]);
  });

  it("counts every line of a JSDoc block as comment, a blank one inside as blank", () => {
    assert.deepEqual(classify("/**\n * Does a thing.\n\n */\nfoo();\n", "x.ts"), ["comment", "comment", "blank", "comment", "code"]);
  });

  it("does not take // or /* inside a string or a template literal for a comment", () => {
    const source = 'const u = "http://x.test/a";\nconst g = \'/*\';\nconst t = `\n// not a comment\n/* nor this */\n`;\n// real\n';
    assert.deepEqual(classify(source, "x.ts"), ["code", "code", "code", "code", "code", "code", "comment"]);
  });

  it("does not take a regex containing / or /* for a comment", () => {
    assert.deepEqual(classify("const re = /[/*]/;\nconst d = a / b / c;\n// end */\n", "x.ts"), ["code", "code", "comment"]);
  });

  it("finds a comment that opens on the line of the token before it, as in a JSX {/* */}", () => {
    assert.deepEqual(classify("<p>\n  {/* a\n      b\n      c */}\n</p>;\n", "x.tsx"), ["code", "code", "comment", "code", "code"]);
  });

  it("does not take JSX text for a comment", () => {
    assert.deepEqual(classify("const el = (\n  <p>\n    // not a comment, don't\n  </p>\n);\n", "x.tsx"), ["code", "code", "code", "code", "code"]);
  });
});

describe("classify: Swift, CSS and shell, read by how a line starts", () => {
  it("reads a Swift line comment and a block comment", () => {
    assert.deepEqual(classify("// a\nlet x = 1\n/* b\n   c */\n", "x.swift"), ["comment", "code", "comment", "comment"]);
  });

  it("reads a CSS block comment, and a selector starting with # as code", () => {
    assert.deepEqual(classify("/* a\n   b */\n#id {\n  color: red;\n}\n", "x.css"), ["comment", "comment", "code", "code", "code"]);
  });

  it("reads a shell # line as a comment", () => {
    assert.deepEqual(classify("# a\necho hi # b\n\n", "x.sh"), ["comment", "code", "blank"]);
  });
});

describe("areas", () => {
  it("takes the first matching rule, so a narrow rule for an earlier area wins", () => {
    assert.equal(areaOf("renderer/main/pco-widget.tsx"), 1);
    assert.equal(areaOf("renderer/main/layout-renderer.tsx"), 8);
    assert.equal(areaOf("scripts/kiosk/install.sh"), 12);
  });

  it("puts a file no rule claims in 0, \"other\"", () => {
    assert.equal(areaOf("docs/readme.ts"), 0);
  });

  it("tells tests from production by path, and leaves out what is not source", () => {
    assert.equal(kindOf("main/services/x.test.ts"), "test");
    assert.equal(kindOf("main/services/x.ts"), "production");
    assert.equal(kindOf("main/data.json"), undefined);
    assert.equal(kindOf("docs/x.ts"), undefined);
  });

  it("leaves no tracked source file in \"other\"", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 1 << 26 }).split("\0");
    assert.deepEqual(tracked.filter((f) => kindOf(f) && areaOf(f) === 0), []);
  });
});
