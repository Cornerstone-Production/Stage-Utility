import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { trimFileToLastBytes } from "./trim-file.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trim-file-"));
const tmp = (name: string) => path.join(dir, name);

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("trimFileToLastBytes", () => {
  it("leaves a file under the budget alone", () => {
    const p = tmp("small.log");
    fs.writeFileSync(p, "one\ntwo\n");
    assert.equal(trimFileToLastBytes(p, 1024), false);
    assert.equal(fs.readFileSync(p, "utf8"), "one\ntwo\n");
  });

  it("keeps the tail and drops the partial first line", () => {
    const p = tmp("big.log");
    // 10 lines of 10 bytes each = 100 bytes.
    fs.writeFileSync(p, Array.from({ length: 10 }, (_, i) => `line-${i}xx`).join("\n") + "\n");
    assert.equal(trimFileToLastBytes(p, 25), true);

    const out = fs.readFileSync(p, "utf8");
    assert.ok(out.length <= 25, `expected <=25 bytes, got ${out.length}`);
    // Whatever survived must start at a line boundary, never mid-line.
    assert.ok(!out.startsWith("ine-"), `kept a partial line: ${JSON.stringify(out)}`);
    assert.ok(out.endsWith("line-9xx\n"), `lost the newest line: ${JSON.stringify(out)}`);
  });

  it("reports false for a file that does not exist rather than throwing", () => {
    assert.equal(trimFileToLastBytes(tmp("missing.log"), 10), false);
  });

  it("truncates rather than leaving stale bytes past the new end", () => {
    const p = tmp("shrink.log");
    fs.writeFileSync(p, "a".repeat(200) + "\n" + "b".repeat(20) + "\n");
    trimFileToLastBytes(p, 30);
    const out = fs.readFileSync(p, "utf8");
    // The old 200-byte run must be gone entirely, not merely overwritten in part.
    assert.ok(!out.includes("a".repeat(30)), "stale bytes survived the truncate");
    assert.equal(fs.statSync(p).size, out.length);
  });

  it("trims to three quarters of the cap, so the next appends do not rewrite it again", () => {
    const p = tmp("hysteresis.log");
    const row = "0123456789abcdef\n"; // 17 bytes
    fs.writeFileSync(p, row.repeat(7)); // 119 bytes, over a cap of 100
    assert.equal(trimFileToLastBytes(p, 100), true);
    const size = fs.statSync(p).size;
    assert.ok(size <= 75, `expected <=75 bytes (three quarters of the cap), got ${size}`);

    // Appended up to the cap again, it must not trim at every append in between.
    let rewrites = 0;
    while (fs.statSync(p).size + row.length <= 100) {
      fs.appendFileSync(p, row);
      if (trimFileToLastBytes(p, 100)) rewrites++;
    }
    assert.equal(rewrites, 0, "a trim ran while the file was still under the cap");
  });

  it("cuts one over-cap line rather than emptying the file", () => {
    for (const [name, text] of [["ends-in-newline", "x".repeat(500) + "\n"], ["no-newline", "y".repeat(500)]] as const) {
      const p = tmp(`${name}.log`);
      fs.writeFileSync(p, text);
      assert.equal(trimFileToLastBytes(p, 100), true, name);
      const out = fs.readFileSync(p, "utf8");
      assert.ok(out.length > 0, `${name}: the file was emptied`);
      assert.ok(out.length <= 75, `${name}: kept ${out.length} bytes`);
      assert.ok(text.endsWith(out), `${name}: what is kept is the tail of the line`);
    }
  });
});
