// The public-hygiene scan, run for real over a throwaway git repository.
//
// Every violation below is planted in a file of a temp repo, and the scan is
// asserted against the EXACT sorted list of what it reports. A count would not
// notice one finding swapped for another.
//
// This file is itself scanned by the guard (it is tracked), so no violation is
// written out literally here: each is assembled from pieces at run time. A
// literal private address in a test about private addresses would fail CI on its
// own test.
//
// Every rule here was proved red by a scratch edit of the script that reintroduces
// the bug it guards (see the commit that added the case). One behaviour cannot be
// made red and is tested only as documentation: a CRLF line ending in a SOURCE
// file (every rule's pattern already stops at whitespace, so splitting on "\n"
// changes nothing).

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { ALLOWED_IPV4, BINARY_FORMATS, findViolations, formatFinding, listTrackedFiles, loadPrivateTerms } from "./check-public-hygiene.ts";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "check-public-hygiene.ts");

const ip = (...octets: number[]) => octets.join(".");
const email = (local: string, domain: string) => `${local}@${domain}`;
const unixHome = (root: string, user: string) => `/${root}/${user}`;
const winHome = (user: string, sep = "\\") => ["C:", "Users", user].join(sep);
const v6 = (...groups: string[]) => groups.join(":");
const host = (name: string, suffix: string) => `${name}.${suffix}`;

const made: string[] = [];

interface RepoOptions {
  /** Written but never `git add`ed. */
  untracked?: Record<string, string>;
  /** Contents of a `.private-terms` file at the root. */
  privateTerms?: string;
  /** Tracked symlinks: name -> absolute target. */
  links?: Record<string, string>;
  /** Deleted from the working tree after being added to the index. */
  removeAfterAdd?: string[];
}

/** A git repo whose index holds `tracked`. */
function makeRepo(tracked: Record<string, string | Buffer>, opts: RepoOptions = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hygiene-test-"));
  made.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  for (const [name, content] of Object.entries(tracked)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  for (const [name, target] of Object.entries(opts.links ?? {})) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.symlinkSync(target, path.join(dir, name));
  }
  execFileSync("git", ["add", "-A"], { cwd: dir });
  for (const name of opts.removeAfterAdd ?? []) fs.rmSync(path.join(dir, name));
  for (const [name, content] of Object.entries(opts.untracked ?? {})) fs.writeFileSync(path.join(dir, name), content);
  if (opts.privateTerms !== undefined) fs.writeFileSync(path.join(dir, ".private-terms"), opts.privateTerms);
  return dir;
}

after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

const scan = (repo: string, terms: string[] = [], skipped: { file: string; line: number }[] = []) => {
  const { root, files } = listTrackedFiles(repo);
  return findViolations(root, files, terms, skipped).map(formatFinding);
};

// Line numbers below are the line's position in this array.
const NOTES = [
  /* 1 */ `server at ${ip(192, 168, 16, 61)} here`,
  /* 2 */ `fine: ${ip(192, 168, 1, 50)} and ${ip(10, 0, 0, 5)} and ${ip(192, 168, 0, 123)}`,
  /* 3 */ `${ip(172, 16, 5, 4)} is private; ${ip(172, 32, 0, 1)} is not`,
  /* 4 */ `version v${ip(1, 10, 0, 1)} and ${ip(110, 0, 0, 1)} are not addresses`,
  /* 5 */ `reach ${email("jane.doe", "corp.com")} or ${email("someone", "example.org")} or ${email("x", "test.example")}`,
  /* 6 */ `${email("git", "github.com")}:o/r.git, actions/checkout@v7.0.1, ${email("noreply", "anthropic.com")}`,
  /* 7 */ `data in ${unixHome("Users", "jane")}/Library`,
  /* 8 */ `${unixHome("Users", "someone")}/x ${unixHome("home", "pi")}/.cfg app${unixHome("home", "cards")} ${winHome("x")}\\y`,
  /* 9 */ `${unixHome("home", "jdoe")}/bin and ${winHome("jdoe")}\\Desktop`,
  /* 10 */ `${ip(10, 9, 9, 9)} hygiene-allow: a documented example`,
  /* 11 */ "The Foo Bar Church",
].join("\n");

const TERMS = ["foo bar", "never-appears", "CHURCH", "zebra"];

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const PLANTED = {
  "notes/a.md": NOTES,
  // A private term in a file NAME is as public as one in its content.
  "notes/zebra-room.md": "nothing inside\n",
  // Binary: a PNG by its signature. The address inside must not be read.
  "bin/blob.png": Buffer.concat([PNG_MAGIC, Buffer.from(`${ip(192, 168, 16, 61)} Foo Bar`)]),
  // Lockfiles are skipped whatever they contain.
  "package-lock.json": `{"resolved": "http://${ip(192, 168, 16, 61)}/x"}`,
};

describe("findViolations over a real git repo", () => {
  let repo: string;
  before(() => {
    repo = makeRepo(PLANTED, { untracked: { "untracked.md": `${ip(192, 168, 16, 61)} Foo Bar\n` } });
  });

  it("reports exactly these findings, sorted", () => {
    const got = scan(repo, TERMS);
    assert.deepEqual(got, [
      // The file name is printed with the term blanked, and "*" sorts first.
      "notes/***-room.md:0: private term #4",
      `notes/a.md:1: private IPv4 ${ip(192, 168, 16, 61)}`,
      `notes/a.md:3: private IPv4 ${ip(172, 16, 5, 4)}`,
      `notes/a.md:5: email address ${email("jane.doe", "corp.com")}`,
      `notes/a.md:7: home path ${unixHome("Users", "jane")}`,
      `notes/a.md:9: home path ${unixHome("home", "jdoe")}`,
      `notes/a.md:9: home path ${winHome("jdoe")}`,
      "notes/a.md:11: private term #1",
      "notes/a.md:11: private term #3",
    ]);
  });

  it("never prints the term itself", () => {
    const printed = scan(repo, TERMS).join("\n").toLowerCase();
    for (const t of TERMS) assert.ok(!printed.includes(t.toLowerCase()), `the output contains the secret term "${t}"`);
  });

  it("does not scan an untracked file, a binary, or a lockfile", () => {
    const { files } = listTrackedFiles(repo);
    assert.ok(!files.includes("untracked.md"), "git ls-files listed an untracked file");
    const from = scan(repo, TERMS).join("\n");
    for (const skipped of ["untracked.md", "bin/blob.png", "package-lock.json"]) {
      assert.ok(!from.includes(skipped), `${skipped} was scanned`);
    }
  });

  it("lists the line hygiene-allow suppressed", () => {
    const skipped: { file: string; line: number }[] = [];
    scan(repo, TERMS, skipped);
    assert.deepEqual(skipped, [{ file: "notes/a.md", line: 10 }]);
  });
});

describe("the address, email and path rules at their edges", () => {
  // Each line is here because a bug in its rule would change the answer.
  const RULES = [
    /* 1 */ `${ip(172, 30, 1, 1)} and ${ip(172, 31, 255, 254)} are inside 172.16/12`,
    /* 2 */ `${ip(172, 15, 0, 1)} and ${ip(172, 32, 0, 1)} are outside it`,
    /* 3 */ `${ip(100, 64, 0, 1)} and ${ip(100, 127, 255, 254)} are carrier-grade NAT`,
    /* 4 */ `${ip(100, 63, 0, 1)} and ${ip(100, 128, 0, 1)} are not`,
    /* 5 */ `${ip(169, 254, 1, 1)} is link-local; ${ip(169, 255, 0, 1)} is not; ${ip(169, 254, 169, 254)} is the metadata endpoint`,
    /* 6 */ `near misses: ${ip(110, 20, 30, 40)} ${ip(1, 192, 168, 20, 5)} ${ip(10, 20, 30, 4000)}`,
    /* 7 */ `ok: a@mail.example.org and 123+name@users.noreply.github.com and pkg@1.2.30`,
    /* 8 */ `escaped: ${winHome("jdoe", "\\\\")} and ${winHome("jdoe", "\\")}`,
    /* 9 */ `shared: ${unixHome("Users", "Shared")}/Library`,
    /* 10 */ `subdomain only: ${email("jane", "corp.example.org.evil.com")}`,
    /* 11 */ `variables: ${unixHome("Users", "$" + "{ME}")} ${unixHome("home", "$USER")} ${unixHome("Users", "$" + "(id -un)")} ${winHome("%USERNAME%", "\\")} but ${unixHome("Users", "jdoe")}`,
    /* 12 */ `ula ${v6("fd12", "3456", "789a", "", "1")} link-local ${v6("fe80", "", "1ff", "fe23", "4567", "890a")} global [${v6("3ffe", "1234", "", "200e")}]:80`,
    /* 13 */ `fine: ${v6("2001", "db8", "", "1")} ${v6("", "", "1")} ${v6("fe80", "", "1")} ${v6("fd00", "", "5")} ${v6("ff02", "", "fb")} ${v6("", "", "ffff", "192.0.2.1")}`,
    /* 14 */ `ids, not addresses: ${v6("c1", "", "3")} ${v6("7", "", "3")} ${v6("abc", "", "")} std::vec 12:34:56 02:00:00:aa:bb:01`,
    /* 15 */ `hosts ${host("studio-mac", "local")} ${host("foh-rack", "lan")} ${host("nas", "home.arpa")}`,
    /* 16 */ `fine: ${host("stage", "local")} ${host("Stage", "local")} .env.local settings.local.json \${name}.local -ax::${host("fe801", "home.arpa")}`,
    /* 17 */ `windows: ${["c:", "users", "jdoe", "x"].join("\\")} and ${["C:", "Users", "jdoe", "x"].join("\\\\\\\\")}`,
    /* 18 */ `credentials, not an address: https://x-access-token:${"t".repeat(8)}@github.com/o/r but ${email("jane", "corp.com")}`,
    /* 19 */ `192.168.0 is no placeholder net: ${ip(192, 168, 0, 50)} and ${ip(192, 168, 0, 1)} fail; ${ip(192, 168, 0, 0)}/16 and ${ip(192, 168, 0, 123)} are named`,
  ].join("\n");

  it("allows exactly these whole addresses, sorted, one per line", () => {
    assert.deepEqual(
      [...ALLOWED_IPV4],
      [ip(169, 254, 169, 254), ip(192, 168, 0, 0), ip(192, 168, 0, 123)],
    );
  });

  it("reports exactly these findings", () => {
    const repo = makeRepo({ "rules.md": RULES });
    assert.deepEqual(scan(repo), [
      `rules.md:1: private IPv4 ${ip(172, 30, 1, 1)}`,
      `rules.md:1: private IPv4 ${ip(172, 31, 255, 254)}`,
      // Sorted as text, so "100.127" comes before "100.64".
      `rules.md:3: private IPv4 ${ip(100, 127, 255, 254)}`,
      `rules.md:3: private IPv4 ${ip(100, 64, 0, 1)}`,
      `rules.md:5: private IPv4 ${ip(169, 254, 1, 1)}`,
      `rules.md:8: home path ${winHome("jdoe", "\\")}`,
      `rules.md:8: home path ${winHome("jdoe", "\\\\")}`,
      `rules.md:10: email address ${email("jane", "corp.example.org.evil.com")}`,
      `rules.md:11: home path ${unixHome("Users", "jdoe")}`,
      `rules.md:12: IPv6 address ${v6("3ffe", "1234", "", "200e")}`,
      `rules.md:12: IPv6 address ${v6("fd12", "3456", "789a", "", "1")}`,
      `rules.md:12: IPv6 address ${v6("fe80", "", "1ff", "fe23", "4567", "890a")}`,
      `rules.md:15: LAN host name ${host("foh-rack", "lan")}`,
      `rules.md:15: LAN host name ${host("nas", "home.arpa")}`,
      `rules.md:15: LAN host name ${host("studio-mac", "local")}`,
      `rules.md:17: home path ${["C:", "Users", "jdoe"].join("\\\\\\\\")}`,
      `rules.md:17: home path ${["c:", "users", "jdoe"].join("\\")}`,
      `rules.md:18: email address ${email("jane", "corp.com")}`,
      `rules.md:19: private IPv4 ${ip(192, 168, 0, 1)}`,
      `rules.md:19: private IPv4 ${ip(192, 168, 0, 50)}`,
    ]);
  });
});

describe("terms split across lines, spaces and Unicode forms", () => {
  const WRAPPED = [
    /* 1 */ "/**",
    /* 2 */ " * the Foo",
    /* 3 */ " * Bar room",
    /* 4 */ "plain Foo Bar here",
    /* 5 */ "doubled Foo  Bar",
    /* 6 */ "nbsp Foo Bar",
    /* 7 */ "# yaml Foo",
    /* 8 */ "#   Bar",
    /* 9 */ "> quoted Foo",
    /* 10 */ "> Bar",
    /* 11 */ "hygiene-allow x Foo",
    /* 12 */ "Bar",
    /* 13 */ "Foo, then something else, Bar",
    /* 14 */ "caf" + "é decomposed",
  ].join("\n");

  it("reports each wrapped match once, on the line it starts", () => {
    const repo = makeRepo({ "wrap.ts": WRAPPED });
    const skipped: { file: string; line: number }[] = [];
    assert.deepEqual(scan(repo, ["foo bar", "café"], skipped), [
      "wrap.ts:2: private term #1", // " * the Foo" / " * Bar room"
      "wrap.ts:4: private term #1", // on one line: found once, not twice
      "wrap.ts:5: private term #1", // doubled space
      "wrap.ts:6: private term #1", // non-breaking space
      "wrap.ts:7: private term #1", // "# " and spaces between
      "wrap.ts:9: private term #1", // "> " between
      "wrap.ts:11: private term #1", // hygiene-allow never silences a term
      "wrap.ts:14: private term #2", // NFC: composed term, decomposed text
    ]);
    assert.deepEqual(skipped, [], "hygiene-allow suppressed a private term");
  });

  it("is off when there is no term list", () => {
    assert.deepEqual(scan(makeRepo({ "wrap.ts": WRAPPED })), []);
  });

  it("joins words only on word boundaries, so a term is not found across the inside of a word", () => {
    const repo = makeRepo({
      "words.ts": [
        "const PATCH_COLOR_NAMES = [];", // joined up, "colornames" holds "olornam" mid-word
        "load the service type names",
        "const olorNam = 2;", // the two-word term written as one identifier
        "the olor nam room",
      ].join("\n"),
    });
    assert.deepEqual(scan(repo, ["olor nam"]), ["words.ts:3: private term #1", "words.ts:4: private term #1"]);
  });
});

describe("a file name that contains a term", () => {
  it("is printed with every occurrence blanked, whatever the case", () => {
    const repo = makeRepo({ "docs/Zebra-and-ZEBRA.md": "fine\n" });
    assert.deepEqual(scan(repo, ["zebra"]), ["docs/***-and-***.md:0: private term #1"]);
  });

  it("is withheld whole when lower-casing changes its length, so no index can be wrong", () => {
    // U+0130 lower-cases to two characters, which shifts every later index.
    const repo = makeRepo({ "docs/İ-zebra.md": "fine\n" });
    assert.deepEqual(scan(repo, ["zebra"]), ["<path withheld>:0: private term #1"]);
  });
});

describe("what the scan does not read", () => {
  it("reads a tracked symlink's target path as its text, never the file it points at", () => {
    // In a directory of its own, made with an unpredictable name, never a fixed
    // name straight in the shared temp directory.
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "hygiene-outside-"));
    made.push(outsideDir);
    const outside = path.join(outsideDir, "outside.txt");
    fs.writeFileSync(outside, `${ip(192, 168, 16, 61)}\n`);
    const repo = makeRepo(
      { "real.md": "fine\n" },
      { links: { "link.md": outside, "docs/music": `${unixHome("Users", "jdoe")}/Music`, "zebra-link": "real.md" } },
    );
    // A link's content in git is its target, so the target is what is published.
    assert.deepEqual(scan(repo, ["zebra"]), ["***-link:0: private term #1", `docs/music:1: home path ${unixHome("Users", "jdoe")}`]);
  });

  it("skips a tracked file that is gone from the working tree, and still scans the rest", () => {
    const repo = makeRepo(
      { "gone.md": "fine\n", "there.md": `${ip(192, 168, 16, 61)}\n` },
      { removeAfterAdd: ["gone.md"] },
    );
    assert.deepEqual(scan(repo), [`there.md:1: private IPv4 ${ip(192, 168, 16, 61)}`]);
  });
});

describe("CRLF line endings", () => {
  it("in the files, in PRIVATE_TERMS and in .private-terms", () => {
    const repo = makeRepo(
      {
        "a.md": ["line one", `srv ${ip(192, 168, 16, 61)}`, "the Foo Bar", ""].join("\r\n"),
        "b.md": ["plain", "a Quux appears", ""].join("\r\n"),
      },
      { privateTerms: "quux\r\n\r\n" },
    );
    const r = run(repo, { PRIVATE_TERMS: "zzz\r\nfoo bar\r\n" });
    assert.deepEqual(r.lines, [
      `a.md:2: private IPv4 ${ip(192, 168, 16, 61)}`,
      "a.md:3: private term #2",
      "b.md:2: private term #3",
    ]);
  });
});

function run(repo: string, env: Record<string, string> = {}, script = SCRIPT, args: string[] = []) {
  const clean = { ...process.env };
  delete clean.PRIVATE_TERMS;
  delete clean.REQUIRE_TERMS;
  delete clean.PR_TITLE;
  const r = spawnSync(process.execPath, [script, repo, ...args], { encoding: "utf8", env: { ...clean, ...env } });
  return { status: r.status, lines: r.stdout.split("\n").filter(Boolean), stderr: r.stderr };
}

describe("the command line", () => {
  it("with no term list: says so, checks the generic rules, and still fails on them", () => {
    const repo = makeRepo({ "notes/a.md": NOTES });
    const r = run(repo);
    assert.equal(r.status, 1);
    assert.deepEqual(r.lines, [
      "[hygiene] PRIVATE_TERMS not set; checking generic rules only",
      `notes/a.md:1: private IPv4 ${ip(192, 168, 16, 61)}`,
      `notes/a.md:3: private IPv4 ${ip(172, 16, 5, 4)}`,
      `notes/a.md:5: email address ${email("jane.doe", "corp.com")}`,
      `notes/a.md:7: home path ${unixHome("Users", "jane")}`,
      `notes/a.md:9: home path ${unixHome("home", "jdoe")}`,
      `notes/a.md:9: home path ${winHome("jdoe")}`,
      "[hygiene] 1 line(s) skipped by hygiene-allow",
      "notes/a.md:10",
    ]);
  });

  it("says nothing about hygiene-allow when no line needed it", () => {
    const repo = makeRepo({ "a.md": "plain hygiene-allow text, nothing to skip\n" });
    const r = run(repo);
    assert.equal(r.status, 0);
    assert.deepEqual(r.lines, ["[hygiene] PRIVATE_TERMS not set; checking generic rules only"]);
  });

  it("with PRIVATE_TERMS: numbers the match, never prints it, and exits 1", () => {
    const repo = makeRepo({ "docs/b.md": "ordinary text\nthe Quokka sanctuary\n" });
    const r = run(repo, { PRIVATE_TERMS: "  \nplatypus\n  quokka  \n\n" });
    assert.equal(r.status, 1);
    assert.deepEqual(r.lines, ["docs/b.md:2: private term #2"]);
    assert.ok(!(r.lines.join("") + r.stderr).toLowerCase().includes("quokka"), "the term leaked into the output");
  });

  it("reads a local .private-terms file after the environment's entries", () => {
    const repo = makeRepo({ "docs/b.md": "the Quokka sanctuary\n" }, { privateTerms: "quokka\n" });
    const r = run(repo, { PRIVATE_TERMS: "platypus" });
    assert.deepEqual(r.lines, ["docs/b.md:1: private term #2"]);
    assert.equal(r.status, 1);
  });

  it("a clean repo passes", () => {
    const repo = makeRepo({ "docs/b.md": `fine: ${ip(192, 168, 1, 50)}, ${email("someone", "example.org")}\n` });
    const r = run(repo);
    assert.equal(r.status, 0);
    assert.deepEqual(r.lines, ["[hygiene] PRIVATE_TERMS not set; checking generic rules only"]);
  });

  it("REQUIRE_TERMS=1 with no list is an error, and scans nothing", () => {
    const repo = makeRepo({ "docs/b.md": `fine: ${ip(192, 168, 1, 50)}\n` });
    const r = run(repo, { REQUIRE_TERMS: "1" });
    assert.equal(r.status, 1);
    assert.deepEqual(r.lines, []);
    assert.match(r.stderr, /REQUIRE_TERMS=1 but there is no private term list/);
  });

  it("REQUIRE_TERMS=1 with an empty PRIVATE_TERMS is the same error", () => {
    const repo = makeRepo({ "docs/b.md": "x\n" });
    assert.equal(run(repo, { REQUIRE_TERMS: "1", PRIVATE_TERMS: " \n\n" }).status, 1);
  });

  it("REQUIRE_TERMS=1 with a list runs normally", () => {
    const repo = makeRepo({ "docs/b.md": "the Quokka sanctuary\n" });
    const r = run(repo, { REQUIRE_TERMS: "1", PRIVATE_TERMS: "quokka" });
    assert.equal(r.status, 1);
    assert.deepEqual(r.lines, ["docs/b.md:1: private term #1"]);
    const clean = run(makeRepo({ "docs/b.md": "fine\n" }), { REQUIRE_TERMS: "1", PRIVATE_TERMS: "quokka" });
    assert.equal(clean.status, 0);
    assert.deepEqual(clean.lines, []);
  });

  it("an empty REQUIRE_TERMS is not a requirement (a fork or Dependabot run)", () => {
    const repo = makeRepo({ "docs/b.md": "fine\n" });
    const r = run(repo, { REQUIRE_TERMS: "" });
    assert.equal(r.status, 0);
    assert.deepEqual(r.lines, ["[hygiene] PRIVATE_TERMS not set; checking generic rules only"]);
  });

  it("runs when invoked through a symlink with another name", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hygiene-link-"));
    made.push(dir);
    const link = path.join(dir, "gate.mjs");
    fs.symlinkSync(SCRIPT, link);
    const repo = makeRepo({ "a.md": `${ip(192, 168, 16, 61)}\n` });
    const r = run(repo, {}, link);
    assert.equal(r.status, 1, "a symlinked invocation exited without scanning");
    assert.deepEqual(r.lines, ["[hygiene] PRIVATE_TERMS not set; checking generic rules only", `a.md:1: private IPv4 ${ip(192, 168, 16, 61)}`]);
  });
});

describe("text in any encoding, and what counts as binary", () => {
  const line = `srv ${ip(192, 168, 16, 61)}`;
  const utf16le = (text: string, bom: boolean) => Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(text, "utf16le")]);
  const utf16be = (text: string) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, "utf16le").swap16()]);

  it("decodes UTF-16 and reads past a NUL; a binary name alone is not enough", () => {
    const repo = makeRepo({
      "win/le-bom.txt": utf16le(`first\r\n${line}\r\n`, true),
      "win/be-bom.txt": utf16be(`first\n${line}\n`),
      "win/le-no-bom.csv": utf16le(`${line}\n`, false),
      "notes/nul-first.md": Buffer.concat([Buffer.from([0]), Buffer.from(`${line}\n`)]),
      // Named like an image, but it is text: the name is not evidence.
      "img/not-really.png": `${line}\n`,
      // These are what they say, by signature, and are not read.
      "img/real.png": Buffer.concat([PNG_MAGIC, Buffer.from(line)]),
      "pkg/real.zip": Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(line)]),
      // Not ASCII, so only a real UTF-16 decode reads the term.
      "win/term-le.txt": utf16le("the Café Bar\n", true),
      "win/term-be.txt": utf16be("the Café Bar\n"),
    });
    assert.deepEqual(scan(repo), [
      `img/not-really.png:1: private IPv4 ${ip(192, 168, 16, 61)}`,
      `notes/nul-first.md:1: private IPv4 ${ip(192, 168, 16, 61)}`,
      `win/be-bom.txt:2: private IPv4 ${ip(192, 168, 16, 61)}`,
      `win/le-bom.txt:2: private IPv4 ${ip(192, 168, 16, 61)}`,
      `win/le-no-bom.csv:1: private IPv4 ${ip(192, 168, 16, 61)}`,
    ]);
    assert.deepEqual(
      scan(repo, ["café bar"]).filter((f) => f.includes("term")),
      ["win/term-be.txt:1: private term #1", "win/term-le.txt:1: private term #1"],
    );
  });

  it("skips each binary format only under its own extension; the same bytes in a .md are read", () => {
    const files: Record<string, Buffer> = {};
    const read: string[] = [];
    BINARY_FORMATS.forEach(([exts, at, signature], i) => {
      const bytes = Buffer.concat([Buffer.alloc(at, 0x20), Buffer.from(signature), Buffer.from(` ${line}\n`)]);
      for (const ext of exts) files[`bin/f${i}${ext}`] = bytes;
      // A text file that merely starts with a signature: GIF8, %PDF- and RIFF are plain ASCII.
      files[`text/f${i}.md`] = bytes;
      // PNG's signature holds two line feeds, so count the line the address is on.
      const lineNo = Buffer.from(signature).toString("latin1").split("\n").length;
      read.push(`text/f${i}.md:${lineNo}: private IPv4 ${ip(192, 168, 16, 61)}`);
    });
    assert.deepEqual(scan(makeRepo(files)), read.sort());
  });
});

describe("a term written as an identifier, split by code, or hidden by invisible characters", () => {
  const FORMS = [
    /* 1 */ "const FOO_BAR_WIFI = 1;",
    /* 2 */ "let fooBarRoom;",
    /* 3 */ "https://foo-bar.example.org",
    /* 4 */ 'const name = "Foo" +',
    /* 5 */ '  "Bar";',
    /* 6 */ "-- the Foo",
    /* 7 */ "-- Bar room",
    /* 8 */ "Fo\u200Bo Bar",
    /* 9 */ "foo\u00ADbar",
    /* 10 */ "the foobar domain",
    /* 11 */ "ＦＯＯ ＢＡＲ in full width",
    /* 12 */ "Foo Bar // hygiene-allow: does not silence a term",
    /* 13 */ "the qu. Okka, the quok kA: a one-word term is never joined across words",
    /* 14 */ "Foo, then something else, Bar",
    /* 15 */ "zeb\u200Bra, a one-word term with a zero-width space in it",
    /* 16 */ "const alBo = 1; a two-word term too short to compact, as camelCase",
  ].join("\n");

  it("finds every form, once per line, and never joins a one-word term", () => {
    const repo = makeRepo({ "forms.ts": FORMS });
    const skipped: { file: string; line: number }[] = [];
    assert.deepEqual(scan(repo, ["foo bar", "zebra", "al bo", "quokka"], skipped), [
      ...[1, 2, 3, 4, 6, 8, 9, 10, 11, 12].map((n) => `forms.ts:${n}: private term #1`),
      "forms.ts:15: private term #2",
      "forms.ts:16: private term #3",
    ]);
    assert.deepEqual(skipped, []);
  });

  it("finds a term in a file name written as an identifier, and withholds that path", () => {
    const repo = makeRepo({ "src/FooBarSetup.ts": "fine\n", "src/other.ts": `${ip(192, 168, 16, 61)}\n` });
    assert.deepEqual(scan(repo, ["foo bar"]), ["<path withheld>:0: private term #1", `src/other.ts:1: private IPv4 ${ip(192, 168, 16, 61)}`]);
  });
});

describe("commit messages", () => {
  const git = (repo: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Someone", "-c", "user.email=someone@example.org", "-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      encoding: "utf8",
    }).trim();

  function repoWithCommits(): { repo: string; base: string; sha: string } {
    const repo = makeRepo({ "a.md": "fine\n" });
    git(repo, "commit", "-q", "-m", "chore: base");
    const base = git(repo, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(repo, "a.md"), "still fine\n");
    // Dependabot signs off every commit with its vendor address, which must pass.
    const body = `reached at ${ip(192, 168, 16, 61)}\n\nSigned-off-by: dependabot[bot] <${email("support", "github.com")}>`;
    git(repo, "commit", "-q", "-am", `fix(room): the Quokka hall\n\n${body}`);
    return { repo, base, sha: git(repo, "rev-parse", "--short=12", "HEAD") };
  }

  it("with --commits, scans each message in the range, subject and body", () => {
    const { repo, base, sha } = repoWithCommits();
    const r = run(repo, { PRIVATE_TERMS: "quokka" }, SCRIPT, ["--commits", base]);
    assert.equal(r.status, 1);
    assert.deepEqual(r.lines, [`commit ${sha}:1: private term #1`, `commit ${sha}:3: private IPv4 ${ip(192, 168, 16, 61)}`]);
    assert.ok(!(r.lines.join("") + r.stderr).toLowerCase().includes("quokka"), "the term leaked into the output");
  });

  it("fails, rather than scanning nothing, when the base does not resolve", () => {
    const { repo } = repoWithCommits();
    const r = run(repo, { PRIVATE_TERMS: "quokka" }, SCRIPT, ["--commits", "origin/no-such-branch"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /\[hygiene\] cannot read the commits/);
  });
});

describe("the pull request title", () => {
  it("with --pr-title, scans $PR_TITLE like a commit subject, and names where it was found", () => {
    const repo = makeRepo({ "a.md": "fine\n" });
    const r = run(repo, { PRIVATE_TERMS: "quokka", PR_TITLE: `fix: the Quokka hall at ${ip(192, 168, 16, 61)}` }, SCRIPT, ["--pr-title"]);
    assert.equal(r.status, 1);
    assert.deepEqual(r.lines, [`pull request title:1: private IPv4 ${ip(192, 168, 16, 61)}`, "pull request title:1: private term #1"]);
    assert.ok(!(r.lines.join("") + r.stderr).toLowerCase().includes("quokka"), "the term leaked into the output");
  });

  it("does not read the title unless asked, and a clean title passes", () => {
    const repo = makeRepo({ "a.md": "fine\n" });
    assert.equal(run(repo, { PR_TITLE: `fix: ${ip(192, 168, 16, 61)}` }).status, 0);
    assert.equal(run(repo, { PR_TITLE: "fix: a plain title" }, SCRIPT, ["--pr-title"]).status, 0);
  });

  it("fails, rather than passing a title it did not read, when $PR_TITLE is empty or unset", () => {
    const repo = makeRepo({ "a.md": "fine\n" });
    for (const env of [{}, { PR_TITLE: "" }, { PR_TITLE: "  " }] as Record<string, string>[]) {
      const r = run(repo, env, SCRIPT, ["--pr-title"]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /--pr-title needs the title in \$PR_TITLE/);
    }
  });
});

describe("loadPrivateTerms", () => {
  it("trims, drops blank lines, and puts the environment before the file", () => {
    const repo = makeRepo({ "a.txt": "x\n" }, { privateTerms: " from-file \n\n" });
    assert.deepEqual(loadPrivateTerms(" from-env \n\n second ", repo), ["from-env", "second", "from-file"]);
    assert.deepEqual(loadPrivateTerms(undefined, repo), ["from-file"]);
    assert.deepEqual(loadPrivateTerms("", makeRepo({ "a.txt": "x\n" })), []);
  });
});
