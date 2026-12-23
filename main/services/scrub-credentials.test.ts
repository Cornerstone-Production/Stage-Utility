// The credential table for withoutUserinfo, through every path its output reaches.
// tempDataDir first: replyText (the result-log tail's path) hides the data folder's path,
// which it reads.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-scrub-credentials-");
const { scrub, withoutSeveredFirstLine, withoutUserinfo, withoutUserinfoBounded } = await import("./scrub.js");
const { addLogLine, getLogLines } = await import("./log-buffer.js");
const { replyText } = await import("./reply-error.js");
// Every credential shape the scrubber must take out, and every look-alike it must leave,
// one row per line: name, input, what withoutUserinfo makes of it, and the secret pieces
// none of the three paths may let through (scrub(), the /log buffer, and the result-log
// tail the Updates panel serves: replyText over withoutSeveredFirstLine). Sorted by name.
const SECRET = "S3CRET";
const BIG = "a".repeat(5000);
type Row = { name: string; input: string; expected: string; secrets: string[]; bound?: number; cutTail?: boolean };
const ROWS: Row[] = [
  { name: "// inside a path", input: "https://example.com/a//b@c", expected: "https://c", secrets: [] },
  { name: "// inside a path, no @", input: "https://example.com/a//b/c", expected: "https://example.com/a//b/c", secrets: [] },
  { name: "a cut tail starting mid-credential", input: `CRET@example.com/o/r.git\n[update] git fetch failed`, expected: "[update] git fetch failed", secrets: ["CRET"], cutTail: true },
  { name: "a cut tail starting mid-credential, before a space in the password", input: `er:S3 CRET@example.com/o/r.git\n[update] git fetch failed`, expected: "[update] git fetch failed", secrets: ["S3", "CRET"], cutTail: true },
  { name: "an email address in prose", input: "mail admin@example.com now", expected: "mail admin@example.com now", secrets: [] },
  { name: "bracketed IPv6 host with a port", input: `https://user:${SECRET}@[2001:db8::1]:8443/x`, expected: "https://[2001:db8::1]:8443/x", secrets: [SECRET] },
  { name: "empty password", input: "https://user:@example.com/x", expected: "https://example.com/x", secrets: ["user:"] },
  { name: "empty user", input: `https://:${SECRET}@example.com/x`, expected: "https://example.com/x", secrets: [SECRET] },
  { name: "git://", input: `git://user:${SECRET}@example.com/r`, expected: "git://example.com/r", secrets: [SECRET] },
  { name: "http://", input: `http://user:${SECRET}@example.com/`, expected: "http://example.com/", secrets: [SECRET] },
  { name: "HTTPS:// upper case", input: `HTTPS://user:${SECRET}@example.com/x`, expected: "HTTPS://example.com/x", secrets: [SECRET] },
  { name: "IPv4 host", input: `https://user:${SECRET}@192.0.2.10:8443/x`, expected: "https://192.0.2.10:8443/x", secrets: [SECRET] },
  { name: "no over-removal: user@host in a file path", input: "/srv/backups/user@example.com/state.json", expected: "/srv/backups/user@example.com/state.json", secrets: [] }, // hygiene-allow: a look-alike the scrubber must leave whole
  { name: "over-removal, the cost: an @ in a URL's path", input: "https://example.com/a@b/c", expected: "https://b/c", secrets: [] },
  { name: "over-removal, the cost: an address in a URL's query", input: "https://example.com/path?contact=ops@example.org", expected: "https://example.org", secrets: ["contact=ops"] }, // hygiene-allow: the over-removal a scrub that fails closed accepts
  { name: "over-removal, the cost: an address later in a URL's word, after a comma", input: "https://example.com,contact=ops@example.org", expected: "https://example.org", secrets: ["contact=ops"] }, // hygiene-allow: the over-removal a scrub that fails closed accepts
  { name: "password containing #", input: `https://user:S3#CRET@example.com/x`, expected: "https://example.com/x", secrets: ["S3", "CRET"] },
  { name: "password containing %40", input: `https://user:S3%40CRET@example.com/x`, expected: "https://example.com/x", secrets: ["S3", "CRET"] },
  { name: "password containing /", input: `https://user:S3/CRET@example.com/x`, expected: "https://example.com/x", secrets: ["S3", "CRET"] },
  { name: "password containing ?", input: `https://user:S3?CRET@example.com/x`, expected: "https://example.com/x", secrets: ["S3", "CRET"] },
  { name: "password containing @", input: `https://user:S3@CRET@example.com/x`, expected: "https://example.com/x", secrets: ["S3", "CRET"] },
  { name: "password containing a backslash", input: `https://user:S3\\CRET@example.com/x`, expected: "https://example.com/x", secrets: ["S3", "CRET"] },
  { name: "password containing a quote", input: `https://user:S3'CRET@example.com/x`, expected: "https://example.com/x", secrets: ["S3", "CRET"] },
  { name: "password containing a space", input: `https://user:S3 CRET@example.com/x`, expected: "https://example.com/x", secrets: ["S3", "CRET"] },
  { name: "password with @ then /", input: "https://u:S3@CR/ET@example.com/repo.git", expected: "https://example.com/repo.git", secrets: ["S3", "CR/ET"] },
  { name: "password with @ then / then ? then #", input: "https://u:S3@C/R?E#T@example.com/x", expected: "https://example.com/x", secrets: ["S3@C", "R?E", "E#T"] },
  { name: "password with @ then /, git://", input: "git://u:S3@CR/ET@example.com/r", expected: "git://example.com/r", secrets: ["S3", "CR/ET"] },
  { name: "password with @ then /, inside parentheses", input: "(https://u:S3@CR/ET@example.com)", expected: "(https://example.com)", secrets: ["S3", "CR/ET"] },
  { name: "password with @ then /, inside quotes", input: "fatal: 'https://u:S3@CR/ET@example.com/r.git/': 403", expected: "fatal: 'https://example.com/r.git/': 403", secrets: ["S3", "CR/ET"] },
  { name: "password with @ then /, ssh://", input: "ssh://git:S3@CR/ET@example.com:22/r.git", expected: "ssh://example.com:22/r.git", secrets: ["S3", "CR/ET"] },
  { name: "password with @ then /, two URLs on one line", input: "a https://u:S3@CR/ET@example.com/r b https://v:S4@CR/ET@example.org/s c", expected: "a https://example.com/r b https://example.org/s c", secrets: ["S3", "S4", "CR/ET"] },
  { name: "plain user:pass", input: `https://user:${SECRET}@example.com/o/r.git`, expected: "https://example.com/o/r.git", secrets: [SECRET] },
  { name: "scp form with a secret", input: `git clone user:${SECRET}@example.com:o/r.git`, expected: "git clone example.com:o/r.git", secrets: [SECRET] },
  { name: "scp form without a secret", input: "git clone git@example.com:o/r.git", expected: "git clone git@example.com:o/r.git", secrets: [] }, // hygiene-allow: scp form, no address
  { name: "ssh://", input: `ssh://git:${SECRET}@example.com:22/o/r.git`, expected: "ssh://example.com:22/o/r.git", secrets: [SECRET] },
  { name: "three URLs on one line", input: `a https://u:${SECRET}1@example.com/ b http://v:${SECRET}2@example.org/ c ssh://w:${SECRET}3@example.net/`, expected: "a https://example.com/ b http://example.org/ c ssh://example.net/", secrets: [SECRET] },
  { name: "two URLs on one line", input: `a https://u:${SECRET}1@example.com/ b http://v:${SECRET}2@example.org/ c`, expected: "a https://example.com/ b http://example.org/ c", secrets: [SECRET] },
  { name: "unparseable authority: a control character in the host", input: `https://user:${SECRET}@exa\u0001mple.com/x`, expected: "https:///x", secrets: [SECRET] },
  { name: "unparseable authority: a control character, no @", input: "https://exa\u0001mple.com/x", expected: "https:///x", secrets: [] },
  { name: "unparseable authority: an unbalanced bracket", input: `https://user:${SECRET}@[2001:db8::1/x`, expected: "https:///x", secrets: [SECRET] },
  { name: "URL at the end of a line", input: `fatal: https://u:${SECRET}@example.com\nnext`, expected: "fatal: https://example.com\nnext", secrets: [SECRET] },
  { name: "URL at the start of a line", input: `https://u:${SECRET}@example.com/ failed`, expected: "https://example.com/ failed", secrets: [SECRET] },
  { name: "URL followed by a comma", input: `see https://u:${SECRET}@example.com, then`, expected: "see https://example.com, then", secrets: [SECRET] },
  { name: "URL followed by a full stop", input: `at https://u:${SECRET}@example.com.`, expected: "at https://example.com.", secrets: [SECRET] },
  { name: "URL inside double quotes", input: `"https://u:${SECRET}@example.com/o/r.git"`, expected: '"https://example.com/o/r.git"', secrets: [SECRET] },
  { name: "URL inside parentheses", input: `(https://u:${SECRET}@example.com)`, expected: "(https://example.com)", secrets: [SECRET] },
  { name: "URL inside single quotes", input: `fatal: unable to access 'https://u:${SECRET}@example.com/o/r.git/': 403`, expected: "fatal: unable to access 'https://example.com/o/r.git/': 403", secrets: [SECRET] },
  { name: "user name containing +", input: `https://a+b:${SECRET}@example.com/x`, expected: "https://example.com/x", secrets: [SECRET] },
  { name: "user name containing @", input: `https://me@example.org:${SECRET}@example.com/x`, expected: "https://example.com/x", secrets: [SECRET] },
  { name: "user name containing a space", input: `https://us er:${SECRET}@example.com/x`, expected: "https://example.com/x", secrets: [SECRET] },
  { name: "user name non-ASCII", input: `https://jürgen:${SECRET}@example.com/x`, expected: "https://example.com/x", secrets: [SECRET] },
  { name: "userinfo longer than 4096 across the cut", input: `fatal: https://u:${SECRET}${BIG}@example.com/`, expected: "fatal: https://", secrets: [SECRET], bound: 100 },
  { name: "userinfo longer than 4096 across the cut, a space in it", input: `fatal: https://u:S3 CRET${BIG}@example.com/`, expected: "fatal: https://", secrets: ["S3", "CRET"], bound: 100 },
];

test("the credential table: rows sorted by name, each one once", () => {
  const names = ROWS.map((r) => r.name.toLowerCase());
  assert.deepEqual(names, [...names].sort());
  assert.equal(new Set(names).size, names.length);
});

for (const row of ROWS) {
  test(`credential table: ${row.name}`, () => {
    const direct = row.cutTail ? withoutUserinfo(withoutSeveredFirstLine(row.input, true)) : row.bound ? withoutUserinfoBounded(row.input, row.bound) : withoutUserinfo(row.input);
    assert.equal(direct, row.expected);
    const paths: [string, string][] = [
      ["withoutUserinfo", direct],
      ["scrub", row.cutTail ? scrub(withoutSeveredFirstLine(row.input, true), 100_000) : scrub(row.input, row.bound ?? 100_000)],
      ["the /log buffer", (addLogLine("info", row.cutTail ? withoutSeveredFirstLine(row.input, true) : row.input), getLogLines().at(-1)!.msg)],
      ["the result-log tail", replyText(withoutSeveredFirstLine(row.input, row.cutTail === true))],
    ];
    for (const [path, out] of paths) for (const secret of row.secrets) assert.ok(!out.includes(secret), `${path} let ${JSON.stringify(secret)} through: ${JSON.stringify(out.slice(0, 200))}`);
  });
}

// 1 MB of each character the parser stops on, and the shapes that make it look ahead,
// in time proportional to their length.
test("withoutUserinfo, scrub: 1 MB of adversarial text in well under 500 ms each", () => {
  const MB = 1_000_000;
  const inputs = ["//".repeat(MB / 2), "@".repeat(MB), " ".repeat(MB), "x:" + "@".repeat(MB), "https://u:p ".repeat(MB / 12) + "@", "https://h ".repeat(MB / 10) + "a:b@", "a:@x".repeat(MB / 4), "https://u:p@[".repeat(MB / 13), "s://".repeat(MB / 4)];
  for (const text of inputs) {
    for (const [fn, f] of [["withoutUserinfo", withoutUserinfo], ["scrub", (x: string) => scrub(x, 100_000)]] as const) {
      const t0 = performance.now();
      f(text);
      const ms = performance.now() - t0;
      assert.ok(ms < 500, `${fn} took ${ms.toFixed(0)} ms on ${JSON.stringify(text.slice(0, 16))}...`);
    }
  }
});
