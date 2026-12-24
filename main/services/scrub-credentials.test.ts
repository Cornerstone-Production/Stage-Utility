// The credential table for withoutCredentials, through every path its output reaches.
// tempDataDir first: replyText (the result-log tail's path) hides the data folder's path,
// which it reads.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-scrub-credentials-");
const { scrub, withoutSeveredFirstLine, withoutCredentials } = await import("./scrub.js");
const { addLogLine, getLogLines } = await import("./log-buffer.js");
const { replyText } = await import("./reply-error.js");
// Every credential shape the scrubber must take out, and every look-alike it must leave,
// one row per line: name, input, what withoutCredentials makes of it, and the secret pieces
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
  { name: "a later unrelated address on the line takes the URL before it (the cost)", input: "Cloned https://example.com/o/r. It worked. Mail ops@example.org with questions.", expected: "Cloned https://example.org with questions.", secrets: [] }, // hygiene-allow: the over-removal a scrub that fails closed accepts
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
  { name: "password with a space, digits on both sides", input: "https://u:12345 67890@example.com/r", expected: "https://example.com/r", secrets: ["12345", "67890"] },
  { name: "password with a space, digits-only first part", input: "https://u:123 S3CRET@example.com/r", expected: "https://example.com/r", secrets: ["123", "S3CRET"] },
  { name: "plain user:pass", input: `https://user:${SECRET}@example.com/o/r.git`, expected: "https://example.com/o/r.git", secrets: [SECRET] },
  { name: "scp form with a secret", input: `git clone user:${SECRET}@example.com:o/r.git`, expected: "git clone example.com:o/r.git", secrets: [SECRET] },
  { name: "scp form with a secret, alone on the line", input: "u:S3CRET@example.com:repo.git", expected: "example.com:repo.git", secrets: ["S3CRET"] },
  { name: "scp form without a secret", input: "git clone git@example.com:o/r.git", expected: "git clone git@example.com:o/r.git", secrets: [] }, // hygiene-allow: scp form, no address
  { name: "ssh://", input: `ssh://git:${SECRET}@example.com:22/o/r.git`, expected: "ssh://example.com:22/o/r.git", secrets: [SECRET] },
  { name: "three URLs on one line", input: `a https://u:${SECRET}1@example.com/ b http://v:${SECRET}2@example.org/ c ssh://w:${SECRET}3@example.net/`, expected: "a https://example.com/ b http://example.org/ c ssh://example.net/", secrets: [SECRET] },
  { name: "token as the user name, cut by the bound inside it", input: "https://ghp_S3CRETTOKEN0123456789@github.com/o/r", expected: "https://", secrets: ["ghp_S3", "S3CRET", "TOKEN"], bound: 20 }, // hygiene-allow: a fake token on the host it is for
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
    const direct = row.cutTail ? withoutCredentials(withoutSeveredFirstLine(row.input, true)) : row.bound ? withoutCredentials(row.input, row.bound) : withoutCredentials(row.input);
    assert.equal(direct, row.expected);
    const paths: [string, string][] = [
      ["withoutCredentials", direct],
      ["scrub", row.cutTail ? scrub(withoutSeveredFirstLine(row.input, true), 100_000) : scrub(row.input, row.bound ?? 100_000)],
      ["the /log buffer", (addLogLine("info", row.cutTail ? withoutSeveredFirstLine(row.input, true) : row.input), getLogLines().at(-1)!.msg)],
      ["the result-log tail", replyText(withoutSeveredFirstLine(row.input, row.cutTail === true))],
    ];
    for (const [path, out] of paths) for (const secret of row.secrets) assert.ok(!out.includes(secret), `${path} let ${JSON.stringify(secret)} through: ${JSON.stringify(out.slice(0, 200))}`);
  });
}

// A result-log tail (the last 4000 characters of a run's output) or a replayed update.log
// line can start anywhere inside a URL: cut at every offset from the scheme's first
// letter through the credential, no piece of the secret of 3 or more characters survives
// on any path.
const CUT_URL = "https://u:S3CRETW0RD@github.com/o/r.git"; // hygiene-allow: a fake credential on the host it is for
const CUT_SECRET = "S3CRETW0RD";
for (let offset = 0; offset <= 12; offset++) {
  test(`a tail cut ${offset} characters into a credentialled URL leaks no piece of it`, () => {
    const tail = `${CUT_URL.slice(offset)}/': 403\n[update] git fetch failed`;
    const outs: [string, string][] = [
      ["scrub", scrub(withoutSeveredFirstLine(tail, true), 100_000)],
      ["the /log buffer", (addLogLine("info", withoutSeveredFirstLine(tail, true)), getLogLines().at(-1)!.msg)],
      ["the result-log tail", replyText(withoutSeveredFirstLine(tail, true))],
    ];
    for (const [path, out] of outs) {
      for (let k = 0; k + 3 <= CUT_SECRET.length; k++) {
        const piece = CUT_SECRET.slice(k, k + 3);
        assert.ok(!out.includes(piece), `${path}, cut at ${offset}: ${JSON.stringify(piece)} survived in ${JSON.stringify(out)}`);
      }
    }
  });
}

// Review 5's 43 inputs, and every table row, through all three paths in one loop: the
// paths may differ in how they hide a file path, never in a credential. Left out, and
// carded separately: shapes no rule here reads as a credential (a JSON-escaped URL, a
// single-slash scheme, a bare x-access-token:...@, a token in a query, an Authorization
// header, a line break inside a password), and the reviewer's "//server/share@SEKRET",
// whose marker sits where a host goes.
const ATTACK: [string, string[]][] = [
  ["https://u:p\tSEKRETtab@host/r", ["SEKRETtab"]],
  ["https://u:SEK\u00a0RETnbsp@host/r", ["SEK", "RETnbsp"]],
  ['"https://u:SEK RETq@host"', ["SEK", "RETq"]],
  ["https://u:123 SEKRETdig@host/r", ["123", "SEKRETdig"]],
  ["https://u:12345 67890@host/r", ["12345", "67890"]],
  ["https://host/p#frag@x SEKfrag", []],
  ["https://u:SEK%40RET%2Fpct@host/r", ["SEK", "RET%2Fpct"]],
  ["https://ghp_SEKRETTOKEN@github.com/o/r.git", ["ghp_SEKRETTOKEN"]], // hygiene-allow: a fake token on the host it is for
  ["https://u:https://SEKRETurl@host/r", ["SEKRETurl"]],
  ["https://a.com/r?u=https://u:SEKRETnest@h/x", ["SEKRETnest"]],
  ["HTTPS://U:SEKRETcase@HOST/r", ["SEKRETcase"]],
  ["git+ssh://u:SEKRETgs@host/r", ["SEKRETgs"]],
  ["://u:SEKRETnoscheme@host/r", ["SEKRETnoscheme"]],
  ["https://u:SEKRETv6@[fe80::1%25eth0]:8080/r", ["SEKRETv6"]],
  ['{"remote":"https://u:SEKRETjson@h/r"}', ["SEKRETjson"]],
  ["<https://u:SEKRETangle@h/r>", ["SEKRETangle"]],
  ["url=https://u:SEKRETeq@h/r", ["SEKRETeq"]],
  ["git clone https://u:SEKRETclone@h/r.git dest", ["SEKRETclone"]],
  ["\\\\server\\share https://u:SEKRETunc@h", ["SEKRETunc"]],
  ["fatal: could not read Username for 'https://u:SEKRETquote@github.com': x", ["SEKRETquote"]], // hygiene-allow: a fake credential on the host it is for
  ["u:SEKRETscp@host:repo.git", ["SEKRETscp"]],
  ["https://u p:SEKRETspuser@host/r", ["SEKRETspuser"]],
  ["https://u:SEK?RETq2@host/r", ["SEK", "RETq2"]],
  ["https://u:SEK#RETh@host/r", ["SEK", "RETh"]],
  ["https://u:SEK/RETs@host/r", ["SEK", "RETs"]],
  ["ssh://git:SEKRETssh@host:22/r", ["SEKRETssh"]],
  ["(https://u:SEKRETparen@h)", ["SEKRETparen"]],
  ["https://u:SEKRET\u2028ls@host", ["SEKRET", "ls"]],
  ["https://u:SEKRET\u0085nel@host", ["SEKRET", "nel"]],
  ["https://u:SEKRETdup@h https://v:SEKRET2@h2", ["SEKRETdup", "SEKRET2"]],
  ["remote: https://user:SEKRETport@host:8443/path", ["SEKRETport"]],
  ["https://:SEKRETnouser@host/r", ["SEKRETnouser"]],
  ["https://u:SEKRET@@host/r", ["SEKRET"]],
  ["https://u:SEKRET@", ["SEKRET"]],
  ["https://SEKRETonly@", ["SEKRETonly"]],
];

test("every table row and review 5's inputs carry no credential on any of the three paths", () => {
  const all: [string, string[]][] = [...ATTACK, ...ROWS.filter((r) => !r.bound && !r.cutTail).map((r): [string, string[]] => [r.input, r.secrets])];
  for (const [input, secrets] of all) {
    const outs: [string, string][] = [
      ["scrub", scrub(input, 100_000)],
      ["the /log buffer", (addLogLine("info", input), getLogLines().at(-1)!.msg)],
      ["the result-log tail", replyText(withoutSeveredFirstLine(input, false))],
    ];
    for (const [path, out] of outs) for (const secret of secrets) assert.ok(!out.includes(secret), `${path} let ${JSON.stringify(secret)} through from ${JSON.stringify(input)}: ${JSON.stringify(out)}`);
  }
});

// 1 MB of each character the parser stops on, and the shapes that make it look ahead,
// in time proportional to their length.
test("withoutCredentials, scrub: 1 MB of adversarial text in well under 500 ms each", () => {
  const MB = 1_000_000;
  const inputs = ["//".repeat(MB / 2), "@".repeat(MB), " ".repeat(MB), "x:" + "@".repeat(MB), "https://u:p ".repeat(MB / 12) + "@", "https://h ".repeat(MB / 10) + "a:b@", "a:@x".repeat(MB / 4), "https://u:p@[".repeat(MB / 13), "s://".repeat(MB / 4)];
  for (const text of inputs) {
    for (const [fn, f] of [["withoutCredentials", withoutCredentials], ["scrub", (x: string) => scrub(x, 100_000)]] as const) {
      const t0 = performance.now();
      f(text);
      const ms = performance.now() - t0;
      assert.ok(ms < 500, `${fn} took ${ms.toFixed(0)} ms on ${JSON.stringify(text.slice(0, 16))}...`);
    }
  }
});
