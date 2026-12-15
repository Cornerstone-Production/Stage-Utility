import { strict as assert } from "node:assert";
import { test } from "node:test";

import { hideAddresses, scrub, scrubCause } from "./scrub.js";

// Control characters are written as escapes throughout. A test file containing
// literal ones is treated as binary by git and cannot be reviewed.
const ESC = "\u001b";
const CSI = "\u009b";
const NUL = "\u0000";
const LS = "\u2028"; // LINE SEPARATOR — a line break to many log viewers
const PS = "\u2029"; // PARAGRAPH SEPARATOR

test("a forged log line cannot survive", () => {
  // The attack this exists for: a display named so that its own log entry
  // appears to be a second, server-written line.
  const name = "Stage\n[stage-controller] plan switched to 12345";
  const out = scrub(name);
  assert.ok(!out.includes("\n"), "no newline may survive");
  assert.equal(out, "Stage\\n[stage-controller] plan switched to 12345");
  assert.equal(`[server] display renamed to ${out}`.split("\n").length, 1, "still one line");
});

test("every line-breaking character is escaped", () => {
  for (const [raw, want] of [
    ["\n", "\\n"],
    ["\r", "\\r"],
    ["\t", "\\t"],
    [LS, "\\u2028"],
    [PS, "\\u2029"],
    [NUL, "\\x00"],
    [ESC, "\\x1b"],
    [CSI, "\\x9b"],
  ] as const) {
    assert.equal(scrub(`a${raw}b`), `a${want}b`, `${JSON.stringify(raw)} should escape`);
  }
});

test("a terminal escape sequence cannot repaint the log", () => {
  // ESC[2J clears the screen of anything tailing the log.
  const out = scrub(`done${ESC}[2J${ESC}[H`);
  assert.ok(!out.includes(ESC));
  assert.equal(out, "done\\x1b[2J\\x1b[H");
});

test("ordinary text is untouched", () => {
  for (const s of ["display-1", "Sunday 9am — Auditorium", "Ross XPT 1:2", "café 日本語"]) {
    assert.equal(scrub(s), s);
  }
});

test("length is bounded, so one value cannot flood the log", () => {
  const out = scrub("x".repeat(5000));
  assert.equal(out.length, 201, "200 characters plus the ellipsis");
  assert.ok(out.endsWith("…"));
});

test("the bound is applied after escaping, not before", () => {
  // Otherwise 200 newlines would become 400 characters of output.
  const out = scrub("\n".repeat(500));
  assert.ok(out.length <= 201, `expected a bounded result, got ${out.length}`);
});

// ── Values that are not strings ────────────────────────────────────────────

test("an object with a hostile toString cannot bypass this", () => {
  const evil = { toString: () => "ok\n[server] forged" };
  const out = scrub(evil);
  assert.ok(!out.includes("\n"), `newline survived: ${JSON.stringify(out)}`);
});

test("an Error contributes its message, escaped", () => {
  assert.equal(scrub(new Error("bad\nthing")), "bad\\nthing");
});

test("null and undefined are readable rather than blank", () => {
  assert.equal(scrub(null), "null");
  assert.equal(scrub(undefined), "undefined");
});

test("a circular object does not throw", () => {
  const a: Record<string, unknown> = {};
  a.self = a;
  assert.equal(scrub(a), "[unserialisable]");
});

test("numbers and booleans render as themselves", () => {
  assert.equal(scrub(42), "42");
  assert.equal(scrub(true), "true");
});

test("a failure's cause keeps its reason after two long paths; a name is still cut at 200", () => {
  const cause = `ENOTEMPTY: directory not empty, rename '/${"a".repeat(150)}/.x.tmp' -> '/${"a".repeat(150)}/settings.json'`;
  assert.equal(scrubCause(cause), cause);
  assert.ok(scrub(cause).endsWith("…"), "scrub's default cut is what the cause needs to escape");
  assert.equal(scrubCause("x".repeat(3000)).length, 2001);
});

test("a text-direction character is escaped, so a line reads as what it holds", () => {
  // U+202E reverses what follows it on screen: "[stage] ok ‮deliated" would
  // read as "[stage] ok detailed" backwards and hide what the line holds.
  for (const c of ["‎", "‏", "‪", "‮", "⁦", "⁩"]) {
    const out = scrub(`a${c}b`);
    assert.equal(out, `a\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}b`);
  }
});

test("the cut never leaves half a surrogate pair, and a half one in the input is escaped", () => {
  const emoji = "\u{1F600}";
  assert.equal(scrub(`${"x".repeat(199)}${emoji}`), `${"x".repeat(199)}…`, "the cut split the pair");
  assert.equal(scrub(`a${emoji}b`), `a${emoji}b`, "a whole pair is text, left as it is");
  assert.equal(scrub("a\ud83db"), "a\\ud83db");
  assert.equal(scrub("a\ude00b"), "a\\ude00b");
});

test("hideAddresses takes out what a device error names, and leaves times, paths and versions", () => {
  const cases: [string, string][] = [
    ["connect ECONNREFUSED 10.0.0.5:8000", "connect ECONNREFUSED <address>"],
    ["connect ECONNREFUSED ::1:8000", "connect ECONNREFUSED <address>"],
    ["[fe80::1]:9000 timed out", "<address> timed out"],
    ["getaddrinfo ENOTFOUND companion.local", "getaddrinfo ENOTFOUND <address>"],
    ["booth-mac.lan:51000 refused", "<address> refused"],
    ["at 10:00:00 the cue ran", "at 10:00:00 the cue ran"],
    ["/run/start sent", "/run/start sent"],
    ["v1.2.3", "v1.2.3"],
    ["Projectors ON → projectors_on", "Projectors ON → projectors_on"],
  ];
  assert.deepEqual(
    cases.map(([text]) => [text, hideAddresses(text)]),
    cases,
  );
});
