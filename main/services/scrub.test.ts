import { strict as assert } from "node:assert";
import { test } from "node:test";

import { UNSAFE_TEXT } from "../types/is-record.js";
import { hideAddresses, scrub, scrubCause, withoutSeveredFirstLine, withoutCredentials } from "./scrub.js";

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

test("a lone high or low surrogate is escaped wherever it sits, and a whole pair never is", () => {
  const emoji = "\u{1F600}"; // \ud83d\ude00
  for (const [raw, want] of [
    ["\ud83d", "\\ud83d"],
    ["\ude00", "\\ude00"],
    [`a\ud83d`, "a\\ud83d"],
    [`\ude00a`, "\\ude00a"],
    [emoji, emoji],
    [`\ud83d${emoji}`, `\\ud83d${emoji}`],
    [`${emoji}\ude00`, `${emoji}\\ude00`],
    ["\ude00\ud83d", "\\ude00\\ud83d"],
    [`\ud83d\ud83d\ude00\ude00`, `\\ud83d${emoji}\\ude00`],
  ] as const) {
    assert.equal(scrub(raw), want, JSON.stringify(raw));
  }
});

test("a pair that straddles the cut is dropped whole, and one just inside it is kept", () => {
  const emoji = "\u{1F600}";
  assert.equal(scrub(`${"x".repeat(199)}${emoji}y`), `${"x".repeat(199)}…`);
  assert.equal(scrub(`${"x".repeat(198)}${emoji}y`), `${"x".repeat(198)}${emoji}…`);
  assert.equal(scrub(`${"x".repeat(198)}${emoji}`), `${"x".repeat(198)}${emoji}`);
});

// ── The same answers as the lookbehind regexes these replaced ──────────────
//
// scrub.ts reaches the stage display's bundle, where an old panel browser cannot
// parse a lookbehind (scripts/check-display-bundle.ts), so both of its regexes
// were rewritten without one. Node can run the originals, so they stay here as
// the oracle and every generated string must get the same answer from both.

const OLD_CONTROL = new RegExp(`${UNSAFE_TEXT.source}|[\\ud800-\\udbff](?![\\udc00-\\udfff])|(?<![\\ud800-\\udbff])[\\udc00-\\udfff]`, "g");
const OLD_ADDRESS =
  /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b|\[[0-9a-f:.]+\](?::\d{1,5})?|(?<![\w:])[0-9a-f]{0,4}(?::[0-9a-f]{0,4})*::[0-9a-f:.]*(?::\d{1,5})?|\b[\w-]+(?:\.[\w-]+)*\.(?:local|lan|home\.arpa)\b(?::\d{1,5})?/gi;

const OLD_NAMED: Record<string, string> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };
function oldEscape(c: string): string {
  const code = c.charCodeAt(0);
  return OLD_NAMED[c] ?? (code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`);
}

/** A seeded generator, so a failure names a string that fails again. */
function strings(seed: number, pieces: readonly string[], count: number, maxPieces: number): string[] {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return Array.from({ length: count }, () =>
    Array.from({ length: Math.floor(next() * (maxPieces + 1)) }, () => pieces[Math.floor(next() * pieces.length)]).join(""),
  );
}

test("scrub escapes exactly what the lookbehind regex escaped", () => {
  const pieces = ["a", "\n", "\u202e", "\u0000", "\ud83d", "\udbff", "\ud800", "\ude00", "\udc00", "\udfff", "\u{1F600}"];
  for (const text of strings(1, pieces, 20_000, 10)) {
    assert.equal(scrub(text, 10_000), text.replace(OLD_CONTROL, oldEscape), JSON.stringify(text));
  }
});

test("hideAddresses hides exactly what the lookbehind regex hid", () => {
  const pieces = ["1", "0", "255", "a", "f", "g", "_", ":", "::", ".", "[", "]", "-", " ", "x", "10.0.0.5", ":8000", "local", ".local", ".lan", ".home.arpa", "fe80"];
  for (const text of [...strings(2, pieces, 40_000, 8), "[::1]::2", "g::1.2.3.4", "x-a::1.local", " ::1", "a::1"]) { // hygiene-allow: a fixture for the address pattern, not a real host
    assert.equal(hideAddresses(text), text.replace(OLD_ADDRESS, "<address>"), JSON.stringify(text));
  }
});

// A log line interpolates a failure's text, which can hold a remote's URL with its
// credential; the console and /log never show the credential.
test("scrub takes the user and password out of a URL in a log value", () => {
  assert.equal(scrubCause("fatal: unable to access 'https://someone:FAKE_TOKEN_123@127.0.0.1:9/x.git/'"), "fatal: unable to access 'https://127.0.0.1:9/x.git/'");
  assert.equal(scrub("git@github.com:o/r.git"), "git@github.com:o/r.git");
});

// The reviewer's table: every way a credential sits in a URL that must not survive,
// and the text around URLs that must come through as it was.
const FAKE = "FAKE_TOKEN_123";
const LEAKS: [string, string][] = [
  ["user:token", `https://user:${FAKE}@host/x`],
  ["token only", `https://${FAKE}@host/x`],
  ["x-access-token", `https://x-access-token:ghp_${FAKE}@github.com/o/r.git`],
  ["http", `http://u:${FAKE}@host/`],
  ["ssh", `ssh://git:${FAKE}@host/`],
  ["git+https", `git+https://u:${FAKE}@host/`],
  ["upper-case scheme", `HTTPS://u:${FAKE}@host/`],
  ["mid line", `fatal: unable to access 'https://u:${FAKE}@github.com/o/r.git/': 403`],
  ["two URLs", `a https://u:${FAKE}@h1/ b https://v:${FAKE}@h2/ c`],
  ["%40 in the password", `https://u:p%40${FAKE}@host/`],
  ["a raw @ in the password", `https://u:p@${FAKE}@host/`],
  ["the secret before a raw @", `https://u:${FAKE}@x@host/`],
  ["IPv6 host", `https://u:${FAKE}@[2001:db8::1]:8443/`],
  ["a quote in the password", `https://u:a'${FAKE}@host/`],
  ["a double quote and brackets in the password", `https://u:a"[${FAKE}]@host/`],
  ["no path after the host", `https://u:${FAKE}@host`],
  ["a query after the host", `https://u:${FAKE}@host?x=1`],
  ["no scheme, an authority", `//u:${FAKE}@host/`],
  ["a cut through the scheme", `ps://u:${FAKE}@host/`],
  ["a raw ? in the password", `https://u:p?${FAKE}@host/`],
  ["a raw # in the password", `https://u:p#${FAKE}@host/`],
  ["a raw / in the password", `https://u:p/${FAKE}@host/`],
  ["a raw ? in the password, quoted", `fatal: unable to access 'https://u:${FAKE}?x@host/o/r.git/': 403`],
  ["a user name with an @", `https://me@example.com:${FAKE}@host/`],
];
const KEPT = [
  "git@github.com:owner/repo.git",
  "mail admin@example.com now",
  "mailto:someone@example.com",
  "a: b@c",
  "https://github.com/o/r.git",
  "a//b//c",
  "// a comment, admin@example.com",
];

test("withoutCredentials takes every credential in a URL out, and leaves the rest of the text", () => {
  for (const [name, text] of LEAKS) {
    for (const [fn, f] of [["withoutCredentials", withoutCredentials], ["scrub", (x: string) => scrub(x, 100_000)]] as const) {
      assert.ok(!f(text).includes(FAKE), `${fn}, ${name}: ${JSON.stringify(f(text))}`);
    }
  }
  assert.equal(withoutCredentials(`https://u:p@${FAKE}@host/x`), "https://host/x", "the LAST @ before the host ends the userinfo");
  // An @ later in a URL's word takes everything through it: more is lost, never a piece of a password.
  assert.equal(withoutCredentials(`https://u:${FAKE}@host/p?x=a@b`), "https://b");
  assert.equal(withoutCredentials("https://example.com/img/logo@2x.png"), "https://2x.png"); // hygiene-allow: an @ in a path, the cost
  // A later address on the line takes the URL before it: the cost of rule 2.
  assert.equal(withoutCredentials("see https://host/ and admin@example.com"), "see https://example.com"); // hygiene-allow: a later address on the line, the cost
  assert.equal(withoutCredentials(`https://u:p?${FAKE}@host/o/r.git`), "https://host/o/r.git");
  for (const text of KEPT) assert.equal(withoutCredentials(text), text);
});

// Outside text reaches this unbounded (a request's path and Host header are logged), so
// it must cost time in proportion to its length: a regex with a word boundary before a
// repeated class went quadratic, ten seconds for 200 KB.
test("withoutCredentials, scrub: 200 KB of adversarial text in well under 200 ms", () => {
  for (const text of ["a.".repeat(100_000) + "://", "a-".repeat(100_000) + "://", "x://a".repeat(40_000), "//".repeat(100_000), "a:@".repeat(66_000) + "://"]) {
    for (const [fn, f] of [["withoutCredentials", withoutCredentials], ["scrub", (x: string) => scrub(x, 100_000)]] as const) {
      const t0 = performance.now();
      f(text);
      const ms = performance.now() - t0;
      assert.ok(ms < 200, `${fn} took ${ms.toFixed(0)} ms on ${text.slice(0, 12)}...`);
    }
  }
});

// A URL that starts inside the bound and holds its @ past it: the @ is cut off with the
// rest, so nothing marks the credential, and the URL's open end goes instead.
test("withoutCredentials drops a URL still open where the bound cuts it", () => {
  const text = `fatal: https://u:${FAKE}${"a".repeat(5000)}@host/o/r.git`;
  const out = withoutCredentials(text, 100);
  assert.ok(!out.includes(FAKE), out);
  assert.equal(out, "fatal: https://");
  assert.equal(withoutCredentials("see https://host/ and more", 12), "see https://");
  // A URL on the bounded last line with no @ found goes to the end: the @ may be past the bound.
  assert.equal(withoutCredentials("https://host/ ok then", 18), "https://");
  for (const [fn, f] of [["scrub", (x: string) => scrub(x, 100)]] as const) assert.ok(!f(text).includes(FAKE), `${fn}: ${f(text)}`);
});
// A tail cut from a longer log can start in the middle of a URL's userinfo, so its
// first line can hold the end of a credential with nothing before it to recognise.
test("withoutSeveredFirstLine drops a cut tail's first partial line, and only a cut one", () => {
  assert.equal(withoutSeveredFirstLine(`TOKEN_123@example.com/o/r.git\n[update] git fetch failed`, true), "[update] git fetch failed");
  assert.equal(withoutSeveredFirstLine(`[update] git fetch --tags\n[update] git fetch failed`, true), "[update] git fetch --tags\n[update] git fetch failed", "a whole first line is kept");
  assert.equal(withoutSeveredFirstLine(`Already up to date.\nnext`, true), "Already up to date.\nnext", "a first line that could not be a credential's end is kept");
  assert.equal(withoutSeveredFirstLine(`ab'cd@host/x': refused\nnext`, true), "next", "a quote in the severed password does not save it");
  assert.equal(withoutSeveredFirstLine(`TOKEN_123@example.com/o/r.git`, false), `TOKEN_123@example.com/o/r.git`, "a tail that was not cut is whole");
});
