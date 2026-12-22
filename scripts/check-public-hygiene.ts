// Keeps personal and building-specific details out of the repository.
//
// This repository is public. Fixtures, comments and docs drift toward whatever
// the author had in front of them: a LAN address, a work email, a home
// directory, the name of the room or the ministry. This script reads every
// tracked file and fails on the ones that name something real.
//
//   node scripts/check-public-hygiene.ts [repo-root] [--commits <base>] [--pr-title]
//
// `--commits <base>` also reads every commit message in `<base>..HEAD`, subject
// and body: subjects become the public release notes. A base that does not
// resolve is an error, never an empty range. `--pr-title` also reads the pull
// request's title from $PR_TITLE: it is as public as a commit subject, and git
// has no copy of it to scan. An empty $PR_TITLE is an error, never a clean title.
//
// Five rules. The first four name nothing private, so they can be published:
//
//   1. a private IPv4 address outside the placeholder ranges below, or an IPv6
//      address in a unique-local, link-local or global range outside the
//      placeholders and documentation ranges below
//   2. an email address outside the placeholder domains below
//   3. a home-directory path whose user is not a placeholder
//   4. a `.local`, `.lan` or `.home.arpa` host name that is not a placeholder
//   5. a private term, from $PRIVATE_TERMS and/or a local `.private-terms` file
//
// The list behind rule 5 is secret, so it is never published and never printed:
// a finding reports `private term #N`, the 1-based position of the entry among
// the non-blank lines of the list (environment entries first, then the file).
// A term is matched per line as written, and across the whole file after both
// sides are folded the same way (`fold` below): compatibility forms and invisible
// characters gone, case and camelCase boundaries folded, and every run of
// punctuation, whitespace or comment marker read as one gap. So `FOO_BAR`,
// `fooBar`, `"Foo" +\n "Bar"` and a name wrapped over two comment lines are all
// "foo bar". With no list the script says so and checks rules 1-4 only, which
// is what a fork or a Dependabot run sees (neither can read repository
// secrets). REQUIRE_TERMS=1 turns "no list" into an error, for the runs that
// should have one.
//
// A line containing `hygiene-allow` is skipped by rules 1-4, never by rule 5: a
// private term has no legitimate exception. Every line whose finding was skipped
// this way is listed in the output, so an exception is never invisible.
//
// The scan covers exactly what `git ls-files` lists, so untracked files, build
// output and node_modules are never read. A tracked symlink is read as its
// target path, which is what git stores and publishes for it. Lockfiles are
// skipped, and so is a file whose extension and first bytes both name one binary
// format (`BINARY_FORMATS`); every other file is read as text, UTF-16 by its BOM,
// with any NUL byte dropped.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { isMain } from "./is-main.ts";

/** One thing the scan objects to. A private-term finding on a file's name has line 0. */
export interface Finding {
  file: string;
  line: number;
  message: string;
}

/** A line whose findings `hygiene-allow` suppressed. */
export interface SkippedLine {
  file: string;
  line: number;
}

/** The term list in the forms the scan compares against, from `prepareTerms`. */
export type PreparedTerms = ReturnType<typeof prepareTerms>;

/** The one escape: a line carrying this is skipped by rules 1-4, never by the private-term rule. */
export const ALLOW_MARKER = "hygiene-allow";

// ── rule 1: private IPv4 ──────────────────────────────────────────────────────

/**
 * The /24s that placeholders may live in — written as the first three octets.
 * Everything else in a private range fails. The private ranges are 10/8,
 * 172.16/12, 192.168/16, 100.64/10 (carrier-grade NAT, which Tailscale hands
 * out) and 169.254/16 (link-local).
 *
 *   192.168.1   the placeholder for "a machine on the LAN" in fixtures and docs
 *   10.0.0      the placeholder for "some other network" (tests that need two)
 *
 * 192.168.0 is not a placeholder net: only the two addresses in ALLOWED_IPV4 are.
 */
export const PLACEHOLDER_NETS = ["10.0.0", "192.168.1"];

/**
 * Whole addresses that name no machine of anyone's, sorted, one per line. Each
 * needs a reason.
 *
 *   169.254.169.254   the cloud-metadata endpoint every provider serves; the same
 *                     everywhere, and what an SSRF test has to name
 *   192.168.0.0       the network address in the `192.168.0.0/16` firewall rule in
 *                     INSTALL.md
 *   192.168.0.123     RossTalk's documented default device address
 */
export const ALLOWED_IPV4: readonly string[] = [
  "169.254.169.254",
  "192.168.0.0",
  "192.168.0.123",
];

const PRIVATE_IPV4 = new RegExp(
  "(?<![\\d.])(?:" +
    [
      "10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}",
      "172\\.(?:1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3}",
      "192\\.168\\.\\d{1,3}\\.\\d{1,3}",
      "100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d{1,3}\\.\\d{1,3}",
      "169\\.254\\.\\d{1,3}\\.\\d{1,3}",
    ].join("|") +
    ")(?!\\d)",
  "g",
);

/**
 * IPv6: a candidate is a run of hex digits, colons and dots with a `::` or eight
 * groups, that `net.isIPv6` accepts. Only three ranges name a network or a
 * device, so only they fail:
 *
 *   unique-local    first 7 bits fc/fd: the 40 bits after `fd` are a site's random id
 *   link-local      first 10 bits fe80: the interface id is often the device's MAC
 *   global unicast  first 3 bits 001, outside the documentation ranges
 *                   2001:db8::/32 and 3fff::/20
 *
 * Everything else names no one: loopback, multicast (`ff02::fb`), IPv4-mapped
 * (`::ffff:a.b.c.d`, whose IPv4 part rule 1 already reads), and the unassigned
 * space where the app's own `group::index` ids (`c1::3`, `7::3`) land.
 *
 * A unique-local or link-local address is a placeholder when its /64 is
 * `fd00::` or `fe80::` and its interface id fits in 16 bits (`fe80::1`,
 * `fd00::5`), the IPv6 form of `192.168.1.x`.
 */
const IPV6_CANDIDATE = /(?<![\w:.])[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}(?::\d{1,3}(?:\.\d{1,3}){3})?(?![\w:])/g;

/** The eight 16-bit groups of a valid IPv6 address. */
function ipv6Groups(address: string): number[] {
  let text = address;
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    text = text.slice(0, v4.index) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split("::");
  const part = (s: string | undefined) => (s ? s.split(":").map((g) => parseInt(g, 16)) : []);
  const h = part(head);
  const t = part(tail);
  return tail === undefined ? h : [...h, ...new Array<number>(8 - h.length - t.length).fill(0), ...t];
}

function ipv6Fails(address: string): boolean {
  const g = ipv6Groups(address);
  const localPlaceholder = (prefix: number) => g[0] === prefix && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0;
  if ((g[0] & 0xfe00) === 0xfc00) return !localPlaceholder(0xfd00);
  if ((g[0] & 0xffc0) === 0xfe80) return !localPlaceholder(0xfe80);
  if ((g[0] & 0xe000) === 0x2000) {
    const documentation = (g[0] === 0x2001 && g[1] === 0x0db8) || (g[0] === 0x3fff && g[1] < 0x1000);
    return !documentation;
  }
  return false;
}

// ── rule 4: LAN host names ────────────────────────────────────────────────────

/**
 * Host names that only resolve inside a building. A real one names a machine in
 * it (a laptop's own name before `.local`), so only these invented ones may appear, matched
 * whole and case-insensitively. Each is a role, not a machine of anyone's:
 *
 *   booth, booth-mac, box, cam, companion, deploy, panel, pvp, stage, studio,
 *   stage-display   generic device roles used by tests and docs
 *   stage-utility   the name the app itself announces over mDNS
 */
export const PLACEHOLDER_HOSTS = new Set(
  [
    "booth-mac.lan",
    "booth.local",
    "box.home.arpa",
    "box.lan",
    "cam.local",
    "companion.local",
    "deploy.local",
    "panel.local",
    "pvp.local",
    "stage-display.local",
    "stage-utility.local",
    "stage.local",
    "studio.local",
  ],
);

// A label before the suffix starts the name: one after a dot, hyphen or word
// character is the tail of something else (`.env.local`), and one followed by a
// dot and more name is a file (`settings.local.json`).
// Not after `::`, which makes the name the tail of an IPv6-shaped token (`ax::fe801.home.arpa`), not a machine.
const LAN_HOST = /(?<![\w.-]|::)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:local|lan|home\.arpa)(?![\w-]|\.\w)/gi;

// ── rule 2: email ─────────────────────────────────────────────────────────────

/** Any address at these domains, or a subdomain of them (RFC 2606). */
const PLACEHOLDER_DOMAINS = ["example.com", "example.org", "example.net"];
/** Any address at a domain ending in one of these reserved TLDs (RFC 2606). */
const RESERVED_TLDS = ["example", "test", "invalid", "localhost"];
/** The address GitHub assigns to an account that hides its email. */
const GITHUB_NOREPLY_DOMAIN = "users.noreply.github.com";
/**
 * Whole addresses that are legitimate and name no one here. Each needs a reason.
 */
const ALLOWED_ADDRESSES = new Set([
  // A vendor's published role address, named in docs/contributing.md's list of
  // what this check allows.
  "noreply@anthropic.com",
  // The SSH form of a GitHub remote, as in `git@github.com:owner/repo.git`.
  "git@github.com",
  // The sign-off on every Dependabot commit, read by --commits.
  "support@github.com",
  // The worked example in RFC 2617 (HTTP Digest). A test asserts the digest
  // computed over that realm, so the realm cannot be renamed.
  "testrealm@host.com",
]);

// The TLD must be alphabetic so `pkg@1.2.3` and `uses: x@v7.0.1` are not read as
// addresses.
const EMAIL = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})(?![A-Za-z0-9-])/g;

function emailAllowed(address: string, domain: string): boolean {
  const a = address.toLowerCase();
  const d = domain.toLowerCase();
  if (ALLOWED_ADDRESSES.has(a)) return true;
  if (d === GITHUB_NOREPLY_DOMAIN) return true;
  if (PLACEHOLDER_DOMAINS.some((p) => d === p || d.endsWith(`.${p}`))) return true;
  return RESERVED_TLDS.some((t) => d.endsWith(`.${t}`));
}

// ── rule 3: home paths ────────────────────────────────────────────────────────

/**
 * User names that may follow a home-directory prefix. Explicit, so a real name
 * cannot slip in as a "placeholder".
 *
 *   x, op, someone, <someone>, youruser   invented names used by fixtures and docs
 *   pi                                    the Raspberry Pi OS default account
 *   Shared                                macOS's shared folder, not a person
 */
export const PLACEHOLDER_USERS = new Set(["x", "op", "someone", "<someone>", "youruser", "pi", "Shared"]);

// A macOS, Linux or Windows home directory followed by a user name, matched only
// where the prefix starts a path: a preceding word character, dot, tilde or
// hyphen means it is the middle of a longer one (`renderer/app/home/cards`). The
// Windows form is matched in any case, as Windows reads it, and with its
// backslashes doubled or quadrupled, as in a JSON or source string or JSON inside one.
const HOME_PATH = /(?:(?<![\w.~-])\/(?:Users|home)\/|[A-Za-z]:\\{1,4}[Uu][Ss][Ee][Rr][Ss]\\{1,4})([^/\\\s"'`:*)\],;|]+)/g;

// A user that is a variable, not a name: `$USER`, `${ME}`, `$(id -un)` or
// `%USERNAME%`. Code that builds a home path names nobody.
const VARIABLE_USER = /^(?:\$\{?[A-Za-z_]\w*\}?|\$\(|%[A-Za-z_]\w*%)/;

// ── rule 5: private terms ─────────────────────────────────────────────────────

/**
 * The private term list: `$PRIVATE_TERMS` entries first, then `.private-terms`.
 * One term per line, trimmed, blank lines ignored.
 *
 * `root` is the repository root, where `.private-terms` would live.
 */
export function loadPrivateTerms(envValue: string | undefined, root: string): string[] {
  const lines: string[] = [];
  if (envValue) lines.push(...envValue.split(/\r?\n/));
  const file = path.join(root, ".private-terms");
  if (fs.existsSync(file)) lines.push(...fs.readFileSync(file, "utf8").split(/\r?\n/));
  return lines.map((l) => l.trim()).filter(Boolean);
}

/** Characters that render as nothing (zero-width, soft hyphen, direction marks, BOM). */
const INVISIBLE = /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;
const WORD_CHAR = /[\p{L}\p{N}]/u;
const UPPER = /\p{Lu}/u;
const LOWER_OR_DIGIT = /[\p{Ll}\p{N}]/u;

/**
 * `text` folded for the whole-file term pass, with the line each character came
 * from. NFKC (full-width and other compatibility forms become plain), invisible
 * characters removed, a camelCase boundary read as a gap, lower-cased, and every
 * run of anything that is not a letter or digit (whitespace, `_`, `-`, quotes,
 * `+`, comment markers) collapsed to one space. compactWords joins the words
 * back up, so `foobar` is found for "foo bar".
 */
export function fold(text: string): { text: string; lines: number[] } {
  let out = "";
  const lines: number[] = [];
  let gap = false;
  text.split("\n").forEach((raw, idx) => {
    const line = raw.normalize("NFKC").replace(INVISIBLE, "");
    let prev = "";
    for (const ch of line) {
      if (!WORD_CHAR.test(ch)) {
        gap = true;
        prev = "";
        continue;
      }
      if (prev && UPPER.test(ch) && LOWER_OR_DIGIT.test(prev)) gap = true;
      if (gap && out) {
        out += " ";
        lines.push(idx + 1);
      }
      gap = false;
      for (const low of ch.toLowerCase()) {
        out += low;
        lines.push(idx + 1);
      }
      prev = ch;
    }
    gap = true;
  });
  return { text: out, lines };
}

/** The shortest compact form matched, so a short phrase joined up does not match everywhere. */
const MIN_COMPACT = 6;

/**
 * The term list in the forms the scan compares against, computed once.
 *
 * `lower` is the per-line form (NFC, lower-case). `folded` is the whole-file
 * form (`fold`). `compact` is the gapless form, kept only for a term of more
 * than one word whose letters number at least MIN_COMPACT: one word joined to
 * its neighbours would match across every word boundary ("major dan" holds
 * "jordan"), and a short phrase joined up would too. An entry that folds to
 * nothing (only punctuation) is left out of the whole-file pass, where it would
 * match everywhere.
 */
export function prepareTerms(terms: string[]) {
  const lower = terms.map((t) => t.normalize("NFC").toLowerCase());
  const folded = terms.map((t) => fold(t).text);
  const compact = folded.map((f) => (f.includes(" ") && f.replaceAll(" ", "").length >= MIN_COMPACT ? f.replaceAll(" ", "") : ""));
  return { count: terms.length, lower, folded, compact };
}

/**
 * Each place a folded term starts in folded text, as whole words only: the folded
 * form puts a space between words, so a short term inside a longer word ("ames"
 * in "names") is not a hit. The compact form has no word boundaries to respect;
 * it only holds multi-word terms long enough not to match by accident.
 */
function wordStarts(hay: string, term: string): number[] {
  const at: number[] = [];
  for (let i = hay.indexOf(term); i !== -1; i = hay.indexOf(term, i + 1)) {
    const before = i === 0 || hay[i - 1] === " ";
    const after = i + term.length === hay.length || hay[i + term.length] === " ";
    if (before && after) at.push(i);
  }
  return at;
}

/**
 * `folded` with the spaces between words removed, keeping which positions start
 * and end a word, so a joined-up term ("foobar" for FooBar) can be required to
 * begin and end on word boundaries rather than inside a word.
 */
function compactWords(folded: { text: string; lines: number[] }) {
  let text = "";
  const lines: number[] = [];
  const starts = new Set<number>();
  const ends = new Set<number>();
  for (let i = 0; i < folded.text.length; i++) {
    const ch = folded.text[i];
    if (ch === " ") continue;
    if (i === 0 || folded.text[i - 1] === " ") starts.add(text.length);
    text += ch;
    lines.push(folded.lines[i]);
    if (i + 1 === folded.text.length || folded.text[i + 1] === " ") ends.add(text.length);
  }
  return { text, lines, starts, ends };
}

/** Each place a compact term starts in `compact`, beginning and ending on a word boundary. */
function compactStarts(compact: ReturnType<typeof compactWords>, term: string): number[] {
  const at: number[] = [];
  for (let i = compact.text.indexOf(term); i !== -1; i = compact.text.indexOf(term, i + 1)) {
    if (compact.starts.has(i) && compact.ends.has(i + term.length)) at.push(i);
  }
  return at;
}

/** Index `i` of every term that `folded` (as whole words) or its compact form contains. */
function foldedHits(prepared: PreparedTerms, text: string): Set<number> {
  const folded = fold(text);
  const compact = compactWords(folded);
  const hits = new Set<number>();
  prepared.folded.forEach((t, i) => {
    const c = prepared.compact[i];
    if ((t && wordStarts(folded.text, t).length > 0) || (c && compactStarts(compact, c).length > 0)) hits.add(i);
  });
  return hits;
}

// ── scanning ──────────────────────────────────────────────────────────────────

const LOCKFILES = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock", "Package.resolved"]);

/**
 * The binary formats a tracked file may be: its extensions, and the bytes it
 * starts with (at an offset). A file is skipped only when both agree. Neither
 * alone is evidence: a text file can be given any name, several signatures are
 * plain ASCII (`GIF8`, `%PDF-`, `RIFF`) that a text file can start with, and a
 * NUL byte is what a UTF-16 text file is full of.
 */
export const BINARY_FORMATS: [extensions: string[], offset: number, signature: number[]][] = [
  [[".gif"], 0, [0x47, 0x49, 0x46, 0x38]],
  [[".gz", ".tgz"], 0, [0x1f, 0x8b]],
  [[".ico"], 0, [0x00, 0x00, 0x01, 0x00]],
  [[".jpeg", ".jpg"], 0, [0xff, 0xd8, 0xff]],
  [[".heic", ".m4a", ".mov", ".mp4"], 4, [0x66, 0x74, 0x79, 0x70]],
  [[".otf"], 0, [0x4f, 0x54, 0x54, 0x4f]],
  [[".pdf"], 0, [0x25, 0x50, 0x44, 0x46, 0x2d]],
  [[".png"], 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  [[".wav", ".webp"], 0, [0x52, 0x49, 0x46, 0x46]],
  [[".ttf"], 0, [0x00, 0x01, 0x00, 0x00]],
  [[".wasm"], 0, [0x00, 0x61, 0x73, 0x6d]],
  [[".woff"], 0, [0x77, 0x4f, 0x46, 0x46]],
  [[".woff2"], 0, [0x77, 0x4f, 0x46, 0x32]],
  [[".zip"], 0, [0x50, 0x4b, 0x03, 0x04]],
];

function isBinary(file: string, buf: Buffer): boolean {
  const ext = path.extname(file).toLowerCase();
  return BINARY_FORMATS.some(
    ([exts, at, bytes]) => exts.includes(ext) && buf.length >= at + bytes.length && bytes.every((b, i) => buf[at + i] === b),
  );
}

/** A tracked file as text: UTF-16 by its BOM, otherwise UTF-8 with NUL bytes dropped. */
function decode(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  if (buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf.subarray(2)).swap16().toString("utf16le");
  // Without a BOM, UTF-16 text is its ASCII with a NUL beside every character,
  // and a text file can be given a NUL on purpose: dropping NULs reads both.
  return buf.toString("utf8").replaceAll("\0", "");
}

/**
 * `file` with every private term replaced by `***`, so the path is safe to print.
 *
 * Detection and redaction use the same lower-cased string and the same match
 * indexes, so they cannot disagree. If lower-casing changed the path's length the
 * indexes no longer line up with the original, and the whole path is withheld,
 * as it is when a term is found only in its folded form (`FooBar`), which has no
 * span in the path to blank.
 */
export function redactPath(file: string, prepared: PreparedTerms): string {
  const hay = file.normalize("NFC").toLowerCase();
  const ranges: [number, number][] = [];
  for (const t of prepared.lower) {
    if (!t) continue;
    for (let at = hay.indexOf(t); at !== -1; at = hay.indexOf(t, at + 1)) ranges.push([at, at + t.length]);
  }
  if (ranges.length === 0) return foldedHits(prepared, file).size > 0 ? "<path withheld>" : file;
  if (hay.length !== file.length) return "<path withheld>";
  ranges.sort((a, b) => a[0] - b[0]);
  let out = "";
  let pos = 0;
  for (const [s, e] of ranges) {
    if (e <= pos) continue;
    out += file.slice(pos, Math.max(s, pos)) + "***";
    pos = e;
  }
  return out + file.slice(pos);
}

/** Findings for a private term in a file's NAME, which is as public as its content. Line 0. */
function nameFindings(file: string, shown: string, prepared: PreparedTerms): Finding[] {
  const nameLower = file.normalize("NFC").toLowerCase();
  const hits = foldedHits(prepared, file);
  prepared.lower.forEach((t, i) => {
    if (nameLower.includes(t)) hits.add(i);
  });
  return [...hits].sort((a, b) => a - b).map((i) => ({ file: shown, line: 0, message: `private term #${i + 1}` }));
}

/**
 * Findings on one line for rules 1-4 and the per-line pass of rule 5. A private
 * term finding carries `term`, its 1-based position in the list.
 */
function lineFindings(line: string, prepared: PreparedTerms): { message: string; term?: number }[] {
  const out: { message: string; term?: number }[] = [];
  for (const m of line.matchAll(PRIVATE_IPV4)) {
    const net = m[0].split(".").slice(0, 3).join(".");
    if (!PLACEHOLDER_NETS.includes(net) && !ALLOWED_IPV4.includes(m[0])) out.push({ message: `private IPv4 ${m[0]}` });
  }
  for (const m of line.matchAll(IPV6_CANDIDATE)) {
    if (net.isIPv6(m[0]) && ipv6Fails(m[0])) out.push({ message: `IPv6 address ${m[0]}` });
  }
  for (const m of line.matchAll(EMAIL)) {
    // `user:secret@host` is a URL's credentials, not an address: the part before @ follows a colon.
    if (line[m.index - 1] === ":") continue;
    if (!emailAllowed(m[0], m[1])) out.push({ message: `email address ${m[0]}` });
  }
  for (const m of line.matchAll(HOME_PATH)) {
    if (!PLACEHOLDER_USERS.has(m[1]) && !VARIABLE_USER.test(m[1])) out.push({ message: `home path ${m[0]}` });
  }
  for (const m of line.matchAll(LAN_HOST)) {
    if (!PLACEHOLDER_HOSTS.has(m[0].toLowerCase())) out.push({ message: `LAN host name ${m[0]}` });
  }
  if (prepared.count > 0) {
    // The matched text is deliberately not in the message: the list is secret.
    const lower = line.toLowerCase();
    prepared.lower.forEach((t, i) => {
      if (lower.includes(t)) out.push({ message: `private term #${i + 1}`, term: i + 1 });
    });
  }
  return out;
}

/**
 * Every finding in one text: a file's content, a symlink's target or a commit
 * message, reported under `shown`. `skipped` receives each line whose findings
 * `hygiene-allow` suppressed.
 */
function scanContent(shown: string, text: string, prepared: PreparedTerms, skipped: SkippedLine[]): Finding[] {
  const out: Finding[] = [];
  const nfc = text.normalize("NFC");
  const lines = nfc.split(/\r?\n/);
  /** "term index:line" for every term already reported. */
  const reported = new Set<string>();
  lines.forEach((line, idx) => {
    const n = idx + 1;
    const allowed = line.includes(ALLOW_MARKER);
    let suppressed = false;
    for (const { message, term } of lineFindings(line, prepared)) {
      if (term !== undefined) reported.add(`${term}:${n}`);
      // A private term has no legitimate exception, so the marker never covers one.
      if (allowed && term === undefined) suppressed = true;
      else out.push({ file: shown, line: n, message });
    }
    if (suppressed) skipped.push({ file: shown, line: n });
  });

  // The whole-file pass: a term written as an identifier, split by code or
  // punctuation, wrapped across lines, or carrying invisible characters, which
  // no single line contains as written. Reported on the line the match starts.
  if (prepared.count > 0) {
    const folded = fold(nfc);
    const compact = compactWords(folded);
    const passes: [{ text: string; lines: number[] }, string[], (t: string) => number[]][] = [
      [folded, prepared.folded, (t) => wordStarts(folded.text, t)],
      [compact, prepared.compact, (t) => compactStarts(compact, t)],
    ];
    for (const [form, terms, startsOf] of passes) {
      terms.forEach((t, i) => {
        if (!t) return;
        for (const at of startsOf(t)) {
          const key = `${i + 1}:${form.lines[at]}`;
          if (reported.has(key)) continue;
          reported.add(key);
          out.push({ file: shown, line: form.lines[at], message: `private term #${i + 1}` });
        }
      });
    }
  }
  return out;
}

/**
 * Every finding in one file's name and text. Pure, so a test can drive it directly.
 *
 * `file` is the path as reported (relative to the repo root); `skipped` receives
 * each line whose findings `hygiene-allow` suppressed.
 */
export function scanText(file: string, text: string, prepared: PreparedTerms, skipped: SkippedLine[] = []): Finding[] {
  const shown = redactPath(file, prepared);
  return [...nameFindings(file, shown, prepared), ...scanContent(shown, text, prepared, skipped)];
}

/** The tracked files of the repository containing `dir`, and its top level. */
export function listTrackedFiles(dir: string): { root: string; files: string[] } {
  const top = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const raw = execFileSync("git", ["-C", top, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return { root: top, files: raw.split("\0").filter(Boolean) };
}

/** Refuse a symlink at open. Absent on Windows, where the scan is not run. */
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/** Code-unit order, as `<` gives it: the same on every machine, unlike a locale's. */
function compareText(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function sortFindings(findings: Finding[]): Finding[] {
  return findings.sort((a, b) => compareText(a.file, b.file) || a.line - b.line || compareText(a.message, b.message));
}

/**
 * Scan tracked files and return every finding, sorted by file, line, message.
 *
 * `files` are paths relative to `root` (from `git ls-files`); `skipped` receives
 * the lines `hygiene-allow` suppressed.
 */
export function findViolations(root: string, files: string[], terms: string[], skipped: SkippedLine[] = []): Finding[] {
  const prepared = prepareTerms(terms);
  const findings: Finding[] = [];
  for (const file of files) {
    // The name is checked for every listed path, whatever is (or is not) behind it.
    const shown = redactPath(file, prepared);
    findings.push(...nameFindings(file, shown, prepared));
    if (LOCKFILES.has(path.basename(file))) continue;
    const abs = path.join(root, file);
    // Opened once, and everything after is asked of that one descriptor: checking
    // the path and then reading the path again is a window in which the file can
    // be swapped. O_NOFOLLOW refuses a symlink at the open itself.
    let fd: number;
    try {
      fd = fs.openSync(abs, fs.constants.O_RDONLY | NOFOLLOW);
    } catch (err) {
      // Tracked but deleted in this working tree: nothing there to read.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      // A tracked symlink's content, in git and so on GitHub, is its target path.
      // That is read as its text; what it points at is never opened.
      if (code === "ELOOP" || code === "EMLINK") {
        findings.push(...scanContent(shown, fs.readlinkSync(abs), prepared, skipped));
        continue;
      }
      throw err;
    }
    let buf: Buffer;
    try {
      // A submodule is a directory: no content of its own.
      if (!fs.fstatSync(fd).isFile()) continue;
      buf = fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (isBinary(file, buf)) continue;
    findings.push(...scanContent(shown, decode(buf), prepared, skipped));
  }
  return sortFindings(findings);
}

/**
 * Every finding in the messages of the commits in `base..HEAD`, subject and
 * body, each reported as `commit <sha>` with the line in its message. git log
 * throws when `base` does not resolve, so a missing base is never an empty range.
 */
export function findCommitViolations(root: string, base: string, terms: string[], skipped: SkippedLine[] = []): Finding[] {
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const prepared = prepareTerms(terms);
  const findings: Finding[] = [];
  for (const entry of git("log", "-z", "--format=%h%n%B", "--abbrev=12", `${base}..HEAD`).split("\0")) {
    if (!entry) continue;
    const cut = entry.indexOf("\n");
    findings.push(...scanContent(`commit ${entry.slice(0, cut)}`, entry.slice(cut + 1), prepared, skipped));
  }
  return sortFindings(findings);
}

/** Every finding in a pull request's title, reported as `pull request title`. */
export function findTitleViolations(title: string, terms: string[], skipped: SkippedLine[] = []): Finding[] {
  return sortFindings(scanContent("pull request title", title, prepareTerms(terms), skipped));
}

/** `path:line: message`, the one line printed per finding. */
export function formatFinding(f: Finding): string {
  return `${f.file}:${f.line}: ${f.message}`;
}

function main() {
  const withTitle = process.argv.slice(2).includes("--pr-title");
  const args = process.argv.slice(2).filter((a) => a !== "--pr-title");
  const title = process.env.PR_TITLE ?? "";
  if (withTitle && title.trim() === "") {
    console.error("[hygiene] --pr-title needs the title in $PR_TITLE, and it is empty or unset");
    process.exitCode = 1;
    return;
  }
  const at = args.indexOf("--commits");
  const base = at === -1 ? undefined : args[at + 1];
  if (at !== -1 && !base) {
    console.error("[hygiene] --commits needs a base, as in --commits origin/beta");
    process.exitCode = 1;
    return;
  }
  const rest = at === -1 ? args : [...args.slice(0, at), ...args.slice(at + 2)];
  const { root, files } = listTrackedFiles(rest[0] ?? process.cwd());
  const terms = loadPrivateTerms(process.env.PRIVATE_TERMS, root);
  if (terms.length === 0) {
    if (process.env.REQUIRE_TERMS === "1") {
      console.error(
        "[hygiene] REQUIRE_TERMS=1 but there is no private term list: PRIVATE_TERMS is empty and there is no .private-terms file. " +
          'Create the repository secret (docs/contributing.md, "Public hygiene").',
      );
      process.exitCode = 1;
      return;
    }
    console.log("[hygiene] PRIVATE_TERMS not set; checking generic rules only");
  }
  const skipped: SkippedLine[] = [];
  const findings = findViolations(root, files, terms, skipped);
  if (base !== undefined) {
    try {
      findings.push(...findCommitViolations(root, base, terms, skipped));
    } catch (err) {
      // git's own message can name a path on this machine, so it is not repeated.
      console.error(`[hygiene] cannot read the commits in ${base}..HEAD (git exited ${(err as { status?: number }).status}); fetch the base first`);
      process.exitCode = 1;
      return;
    }
  }
  if (withTitle) findings.push(...findTitleViolations(title, terms, skipped));
  for (const f of findings) console.log(formatFinding(f));
  if (skipped.length > 0) {
    console.log(`[hygiene] ${skipped.length} line(s) skipped by ${ALLOW_MARKER}`);
    for (const s of skipped) console.log(`${s.file}:${s.line}`);
  }
  if (findings.length > 0) {
    const where = `${base === undefined ? "" : ` and the commits in ${base}..HEAD`}${withTitle ? " and the pull request title" : ""}`;
    console.error(`[hygiene] ${findings.length} finding(s) in ${files.length} tracked files${where}. See docs/contributing.md, "Public hygiene".`);
    process.exitCode = 1;
  }
}

// Only when run directly, so a test can import the scan. isMain compares real paths: a suffix
// match on the file name let a symlinked or Windows-style invocation skip main() and exit 0,
// which for a check is a silent pass.
if (isMain(import.meta.url, process.argv[1])) main();
