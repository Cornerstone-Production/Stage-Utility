// The signature check a git install runs before it moves to a release
// (scripts/verify-release.ts), on its own: the download's redirect rule, size cap and
// timeout with fetch stood in for, and the manifest check with a key pair made for this
// run. scripts/update-scripts.test.ts runs the same script through update.sh and
// update.ps1 whole, against releases served the way GitHub serves them.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { before, describe, it, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { fakeNetwork } from "../main/services/fixtures/fake-network.ts";
import { scratchDir } from "../main/services/fixtures/scratch-dir.ts";
import { testSigningKey } from "../main/services/fixtures/test-signing-key.js";
import { GITHUB_RELEASE_DOWNLOAD } from "../main/services/github-repo.ts";
import { git } from "./release-tag-test-helpers.ts";
import { ASSET_CAP, checkManifest, downloadAsset, ManifestRefused, Refused, verifyRelease } from "./verify-release.ts";
import { writeTree } from "./web-build-test-helpers.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "verify-release.ts");
const KEY = testSigningKey();
const OTHER_KEY = testSigningKey(3072, "other");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const TAG = "v1.2.3";
const ASSET_URL = "https://release-assets.githubusercontent.com/x/release-commit.txt?sig=signed-url-token";

const TMP = scratchDir();
const MAIN_FILE = "scripts/kiosk/release-signing.pub.pem";
const ALSO_FILE = "scripts/kiosk/release-signing-also.pub.pem";
/** How the log names a key: the start of what `openssl pkey -pubin -outform DER | shasum -a 256` prints for it. */
const fingerprint = (key: typeof KEY) => crypto.createHash("sha256").update(crypto.createPublicKey(key.publicPem).export({ type: "spki", format: "der" })).digest("hex").slice(0, 12);

/** GitHub, for a node process: a module that replaces fetch and serves `assets`/<tag>/<name>
 *  the way GitHub does, a redirect to its asset host and then the file, or a 404. Returns
 *  what the script says, run in `cwd` as the update scripts run it. */
function runScript(script: string, cwd: string, assets: string, ...args: string[]) {
  const stub = path.join(assets, ".fetch-stub.mjs");
  fs.writeFileSync(
    stub,
    `import fs from "node:fs";
const from = ${JSON.stringify(`${GITHUB_RELEASE_DOWNLOAD}/`)}, host = "https://release-assets.githubusercontent.com/";
globalThis.fetch = async (input) => {
  const url = String(input);
  if (url.startsWith(from)) return fs.existsSync(${JSON.stringify(assets)} + "/" + url.slice(from.length)) ? new Response(null, { status: 302, headers: { location: host + url.slice(from.length) } }) : new Response("", { status: 404 });
  return new Response(fs.readFileSync(${JSON.stringify(assets)} + "/" + url.slice(host.length)));
};
`,
  );
  return spawnSync(process.execPath, ["--no-warnings", `--import=${pathToFileURL(stub).href}`, script, ...args], { cwd, encoding: "utf8" });
}

type Answer = (url: string, init: RequestInit) => Response | Promise<Response>;

/** A fetch that answers each request in turn and records what it was asked. */
function fakeFetch(...answers: Answer[]): { fetch: typeof fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const answer = answers[calls.length - 1];
    if (!answer) throw new Error(`unexpected request ${url}`);
    return answer(url, init);
  };
  return { fetch: f as typeof fetch, calls };
}

const redirectTo = (location: string): Answer => () => new Response(null, { status: 302, headers: { location } });
const serve = (body: string | Uint8Array<ArrayBuffer>): Answer => () => new Response(body);

/** A request that never answers until its signal gives up. */
const silent: Answer = (_url, init) =>
  new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)));

/** A body in chunks, the last of which never comes until the signal gives up. */
const stalls: Answer = (_url, init) =>
  new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("v1"));
        init.signal?.addEventListener("abort", () => c.error(init.signal?.reason));
      },
    }),
  );

const refusal = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (err) {
    return (err as Error).message;
  }
  assert.fail("the download was not refused");
};

describe("verify-release downloadAsset", () => {
  it("follows GitHub's redirect to its asset host once, by hand, under a timeout", async () => {
    const f = fakeFetch(redirectTo(ASSET_URL), serve("the bytes"));
    assert.equal((await downloadAsset(TAG, "release-commit.txt", f.fetch)).toString(), "the bytes");
    assert.deepEqual(f.calls.map((c) => c.url), [`${GITHUB_RELEASE_DOWNLOAD}/${TAG}/release-commit.txt`, ASSET_URL]);
    for (const c of f.calls) {
      assert.equal(c.init.redirect, "manual");
      assert.ok(c.init.signal, "a timeout");
    }
  });

  for (const [label, location] of [
    ["a host that only starts like it", "https://release-assets.githubusercontent.com.example.net/x"],
    ["another host", "https://example.net/release-assets.githubusercontent.com/x"],
    ["plain http", "http://release-assets.githubusercontent.com/x"],
    ["a port", "https://release-assets.githubusercontent.com:8443/x"],
    ["credentials", "https://user:pw@release-assets.githubusercontent.com/x"],
    ["a relative address", "/x/release-commit.txt"],
  ]) {
    it(`refuses a redirect to ${label}, and does not follow it`, async () => {
      const f = fakeFetch(redirectTo(`${location}?sig=signed-url-token`));
      const why = await refusal(downloadAsset(TAG, "release-commit.txt", f.fetch));
      assert.match(why, /^GitHub sent the download of release-commit\.txt for v1\.2\.3 to .*, which is not its release asset host$/);
      assert.doesNotMatch(why, /signed-url-token|\n/);
      assert.equal(f.calls.length, 1, "only the GitHub request was made");
    });
  }

  it("refuses a second redirect from the asset host", async () => {
    const f = fakeFetch(redirectTo(ASSET_URL), redirectTo(ASSET_URL));
    assert.equal(await refusal(downloadAsset(TAG, "release-commit.txt", f.fetch)), "could not download release-commit.txt for v1.2.3 (HTTP 302 from GitHub's asset host)");
    assert.equal(f.calls.length, 2);
  });

  it("refuses a missing asset", async () => {
    const f = fakeFetch(() => new Response("", { status: 404 }));
    assert.equal(await refusal(downloadAsset(TAG, "release-commit.txt.sig", f.fetch)), "could not download release-commit.txt.sig for v1.2.3 (HTTP 404)");
  });

  it("refuses an asset over the cap by what arrives, whatever length it declares", async () => {
    const big = new Uint8Array(ASSET_CAP + 1);
    for (const answer of [serve(big), () => new Response(big, { headers: { "content-length": "10" } })]) {
      const f = fakeFetch(redirectTo(ASSET_URL), answer);
      assert.equal(await refusal(downloadAsset(TAG, "release-commit.txt.sig", f.fetch)), `release-commit.txt.sig for v1.2.3 is larger than ${ASSET_CAP} bytes`);
    }
    const f = fakeFetch(redirectTo(ASSET_URL), serve(new Uint8Array(ASSET_CAP)));
    assert.equal((await downloadAsset(TAG, "release-commit.txt.sig", f.fetch)).length, ASSET_CAP, "the cap itself is allowed");
  });

  it("refuses a download that does not answer, or stalls in its body, within the timeout", async () => {
    assert.match(await refusal(downloadAsset(TAG, "release-commit.txt", fakeFetch(silent).fetch, 50)), /^could not download release-commit\.txt for v1\.2\.3 \(no answer within 0.05 s\)$/);
    assert.match(await refusal(downloadAsset(TAG, "release-commit.txt", fakeFetch(redirectTo(ASSET_URL), stalls).fetch, 50)), /from GitHub's asset host \(no answer within 0.05 s\)$/);
  });

  it("refuses a download that fails, naming the network's error", async () => {
    const f = fakeFetch(() => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ENOTFOUND" }) });
    });
    assert.equal(await refusal(downloadAsset(TAG, "release-commit.txt", f.fetch)), "could not download release-commit.txt for v1.2.3 (ENOTFOUND)");
  });
});

/** What checkManifest decides: null when it passes, else the refusal's kind and message.
 *  "verdict" is ManifestRefused, a verdict on the release (the workflow says to set
 *  FIRST_SIGNED); "rerun" is a plain Refused, a check that could not be made. */
function decided(run: () => void): { kind: "verdict" | "rerun"; why: string } | null {
  try {
    run();
    return null;
  } catch (err) {
    if (err instanceof ManifestRefused) return { kind: "verdict", why: err.message };
    if (err instanceof Refused && err.constructor === Refused) return { kind: "rerun", why: err.message };
    throw err;
  }
}

describe("verify-release checkManifest", () => {
  const line = `${TAG} ${SHA}\n`;
  /** `bytes` checked against KEY, with a signature by `key` over `signed`, or `sig` itself. */
  const check = (bytes: string | Buffer, opts: { key?: typeof KEY; tag?: string; commit?: string; signed?: string; sig?: Buffer; pem?: string } = {}) =>
    decided(() => checkManifest(Buffer.from(bytes), opts.sig ?? (opts.key ?? KEY).sign(opts.signed ?? bytes), opts.pem ?? KEY.publicPem, opts.tag ?? TAG, opts.commit ?? SHA));
  const unsigned = (bytes: string | Buffer) => check(bytes, { signed: "not these bytes" });
  const NOT_OURS = "release-commit.txt.sig does not verify against the installed release signing key";

  it("accepts the signed line for the tag and commit", () => {
    assert.equal(check(line), null);
  });

  // Signed, so only the content compare can refuse these, and what they say is shown:
  // a verdict on the release, never "came back unreadable".
  for (const [label, bytes] of [
    ["a second line", `${line}extra\n`],
    ["a second manifest line", `${line}v9.9.9 ${SHA}\n`],
    ["a trailing blank line", `${line}\n`],
    ["a leading newline", `\n${line}`],
    ["no trailing newline", line.trimEnd()],
    ["CRLF", `${TAG} ${SHA}\r\n`],
    ["uppercase hex", `${TAG} ${SHA.toUpperCase()}\n`],
    ["an empty body", ""],
  ]) {
    it(`refuses a signed manifest with ${label} as a verdict, naming what it says`, () => {
      const d = check(bytes);
      assert.equal(d?.kind, "verdict", JSON.stringify(d));
      assert.match(d.why, /^the signed manifest names '[^\n]*', not v1\.2\.3 at 0123456789abcdef0123456789abcdef01234567$/);
    });
  }

  it("refuses a signed manifest for another tag or another commit", () => {
    assert.deepEqual(check(line, { tag: "v1.2.4" }), { kind: "verdict", why: `the signed manifest names '${TAG} ${SHA}', not v1.2.4 at ${SHA}` });
    assert.match(check(line, { commit: "f".repeat(40) })?.why ?? "", /not v1\.2\.3 at f{40}$/);
  });

  // A manifest of the right shape whose signature does not verify was tampered with or
  // signed by another key: a verdict, never a rerun, and what it says is not shown.
  it("refuses a well-shaped manifest whose signature is not the installed key's, or not over these bytes, as a verdict", () => {
    const verdict = { kind: "verdict", why: NOT_OURS };
    assert.deepEqual(check(line, { key: OTHER_KEY }), verdict, "another key");
    assert.deepEqual(check(`${TAG} ${"f".repeat(40)}\n`, { signed: line, commit: "f".repeat(40) }), verdict, "changed after signing");
    assert.deepEqual(check(line, { sig: Buffer.alloc(384, 0x5a) }), verdict, "a garbage signature");
    assert.deepEqual(check(line, { pem: "not a key" }), verdict, "a key that does not parse");
  });

  // Not signed, and no manifest at all: the network or GitHub in the way. Refused, as a
  // check that could not be made, saying how much came back and how it starts.
  it("refuses an unsigned body that is no manifest as a rerun, with its size and first bytes", () => {
    const html = `<!DOCTYPE html>\n<html><head><title>502 Bad Gateway</title></head><body>${"x".repeat(1300)}</body></html>\n`;
    assert.deepEqual(unsigned(""), { kind: "rerun", why: "release-commit.txt for v1.2.3 came back empty or unreadable (0 bytes)" });
    assert.deepEqual(unsigned(html), { kind: "rerun", why: `release-commit.txt for v1.2.3 came back empty or unreadable (${Buffer.byteLength(html)} bytes, starts '??DOCTYPE html???html??head??title?502 B...')` });
    assert.deepEqual(unsigned("v"), { kind: "rerun", why: "release-commit.txt for v1.2.3 came back empty or unreadable (1 byte, starts 'v')" });
  });

  // Each differs from a manifest's shape at one end, so each fails if the shape lost the
  // anchor at that end and took it for a manifest (a verdict).
  for (const [label, bytes] of [
    ["a second line", `${line}extra\n`],
    ["a leading newline", `\n${line}`],
    ["no trailing newline", line.trimEnd()],
    ["CRLF", `${TAG} ${SHA}\r\n`],
    ["uppercase hex", `${TAG} ${SHA.toUpperCase()}\n`],
  ]) {
    it(`refuses an unsigned manifest with ${label} as a rerun`, () => {
      assert.equal(unsigned(bytes)?.kind, "rerun");
    });
  }

  it("refuses a well-shaped manifest with an empty signature as a rerun, saying the signature came back empty", () => {
    assert.deepEqual(check(line, { sig: Buffer.alloc(0) }), { kind: "rerun", why: "release-commit.txt.sig for v1.2.3 came back empty or unreadable (0 bytes)" });
  });

  // What an unsigned body starts with is outside text: it cannot end the line, start a
  // workflow command or reach the terminal.
  it("shows an unsigned body's first bytes inert: no newline, escape or workflow command", () => {
    assert.deepEqual(unsigned("\n::error::x"), { kind: "rerun", why: "release-commit.txt for v1.2.3 came back empty or unreadable (11 bytes, starts '???error??x')" });
    assert.deepEqual(unsigned("\x1b[31m::set-output name=x::y\x1b[0m"), { kind: "rerun", why: "release-commit.txt for v1.2.3 came back empty or unreadable (31 bytes, starts '??31m??set-output name?x??y??0m')" });
  });

  it("refuses a commit that is not a full sha", () => {
    assert.match(check(line, { commit: SHA.slice(0, 12) })?.why ?? "", /is not a full commit sha/);
  });

  it("shows a signed manifest's text on one bounded line", () => {
    const bytes = `${TAG}\n[update] forged ${SHA}\n`;
    const why = check(bytes)?.why ?? "";
    assert.doesNotMatch(why, /\n|forged/);
  });
});

describe("verify-release check, as the dry run runs it", () => {
  const file = (name: string, bytes: string | Buffer) => {
    const p = path.join(TMP, name);
    fs.writeFileSync(p, bytes);
    return p;
  };
  const line = `${TAG} ${SHA}\n`;

  it("exits 0 for the genuine manifest, 1 with the reason for a tampered one, and 2 for a usage error", () => {
    const run = (sig: Buffer) => spawnSync(process.execPath, ["--no-warnings", SCRIPT, "check", file("m", line), file("s", sig), KEY.publicFile(), TAG, SHA], { encoding: "utf8" });
    const ok = run(KEY.sign(line));
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /^release-commit\.txt is signed by the given key and names v1\.2\.3 at 0123456789ab\n$/);
    const bad = run(OTHER_KEY.sign(line));
    assert.equal(bad.status, 1, bad.stderr);
    assert.equal(bad.stdout, "release-commit.txt.sig does not verify against the installed release signing key\n");
    assert.equal(spawnSync(process.execPath, ["--no-warnings", SCRIPT], { encoding: "utf8" }).status, 2);
  });

  it("exits 1 with one inert line for a signed manifest that is not the line, a body that is no manifest, and a garbage signature", () => {
    const run = (bytes: string, sig: Buffer) => spawnSync(process.execPath, ["--no-warnings", SCRIPT, "check", file("m", bytes), file("s", sig), KEY.publicFile(), TAG, SHA], { encoding: "utf8" });
    for (const [bytes, sig, said] of [
      [line.trimEnd(), KEY.sign(line.trimEnd()), `the signed manifest names '${TAG} ${SHA}', not ${TAG} at ${SHA}`],
      ["\n::error::x", KEY.sign(line), "release-commit.txt for v1.2.3 came back empty or unreadable (11 bytes, starts '???error??x')"],
      [line, Buffer.alloc(0), "release-commit.txt.sig for v1.2.3 came back empty or unreadable (0 bytes)"],
      [line, Buffer.alloc(384, 0x5a), "release-commit.txt.sig does not verify against the installed release signing key"],
    ] as const) {
      const r = run(bytes, sig);
      assert.equal(r.status, 1, r.stderr);
      assert.equal(r.stdout, `${said}\n`);
    }
  });
});

// The update scripts resolve the release tag to a commit once, and move to that commit.
// The check must be of the commit they pass, never of wherever the tag points when it
// looks: a `git fetch --tags --force` running beside the update can move the tag
// between the check and the move. So these checkouts carry the tag somewhere else, or
// not at all, and only the commit passed decides.
describe("verify-release <tag> <commit>, as the update scripts run it", () => {
  /** A checkout whose installed tree holds the key, and GitHub serving the manifest for TAG at SHA. */
  const checkout = (t: TestContext, tagAt: "nowhere" | "its-own-commit") => {
    const dir = scratchDir(t);
    writeTree(dir, { [MAIN_FILE]: KEY.publicPem });
    git(dir, ["init", "-q"]);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "installed"]);
    if (tagAt === "its-own-commit") git(dir, ["tag", TAG]);
    const assets = scratchDir(t);
    writeTree(path.join(assets, TAG), { "release-commit.txt": `${TAG} ${SHA}\n`, "release-commit.txt.sig": KEY.sign(`${TAG} ${SHA}\n`) });
    return (...args: string[]) => runScript(SCRIPT, dir, assets, ...args);
  };

  it("verifies the commit it is given, wherever the checkout's tag is, or with no tag at all", (t) => {
    for (const tagAt of ["nowhere", "its-own-commit"] as const) {
      const r = checkout(t, tagAt)(TAG, SHA);
      assert.equal(r.status, 0, `${tagAt}: ${r.stdout}${r.stderr}`);
      assert.equal(r.stdout, `release-commit.txt is signed by the installed release signing key (main, SHA-256 ${fingerprint(KEY)}) and names ${TAG} at ${SHA.slice(0, 12)}\n`);
    }
  });

  it("refuses a commit the signed manifest does not name, even one the checkout's tag is at", (t) => {
    const run = checkout(t, "its-own-commit");
    const other = "f".repeat(40);
    const r = run(TAG, other);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, new RegExp(`^the signed manifest names '${TAG} ${SHA}', not ${TAG.replace(/\./g, "\\.")} at ${other}\n$`));
  });

  it("refuses without a full commit, and is a usage error without one at all", (t) => {
    const run = checkout(t, "nowhere");
    const short = run(TAG, SHA.slice(0, 12));
    assert.equal(short.status, 1, short.stderr);
    assert.match(short.stdout, /is not a full commit sha/);
    assert.equal(run(TAG).status, 2);
  });
});

// The installed tree may trust a second key, and a release may carry a second signature.
// Run in this process, so a refusal's class is seen too: the release workflow
// (scripts/release-first-signed.ts) reads its advice from that.
describe("verifyRelease with a second key and a second signature", () => {
  const line = `${TAG} ${SHA}\n`;
  const SIG = "release-commit.txt.sig";
  const NEXT = "release-commit.txt.next.sig";
  const THIRD_KEY = testSigningKey(3072, "third");
  const BY_MAIN = `release-commit.txt is signed by the installed release signing key (main, SHA-256 ${fingerprint(KEY)}) and names v1.2.3 at 0123456789ab`;
  const BY_ALSO = `release-commit.txt is signed by the installed release signing key (also, SHA-256 ${fingerprint(OTHER_KEY)}) and names v1.2.3 at 0123456789ab`;
  const NOT_OURS = "release-commit.txt.sig does not verify against the installed release signing key";
  const notUsed = (why: string) => `; the second release signing key (scripts/kiosk/release-signing-also.pub.pem) ${why}, so it was not used`;

  /** A checkout whose HEAD trusts KEY and, when `also` is given, what that file holds. */
  function installed(t: TestContext, also?: string): string {
    const dir = scratchDir(t);
    writeTree(dir, { [MAIN_FILE]: KEY.publicPem, ...(also === undefined ? {} : { [ALSO_FILE]: also }) });
    git(dir, ["init", "-q"]);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "installed"]);
    return dir;
  }

  /** What the release answers for each file: a number is a status, and one not named is a 404. */
  type Files = Record<string, string | Buffer | number | Error>;
  const at = `${GITHUB_RELEASE_DOWNLOAD}/${TAG}/`;
  let files: Files = {};
  const answer = (name: string) => () => {
    const body = files[name] ?? 404;
    if (body instanceof Error) throw body;
    if (typeof body === "number") return new Response("", { status: body });
    return new Response(typeof body === "string" ? body : new Uint8Array(body));
  };
  const net = fakeNetwork(Object.fromEntries(["release-commit.txt", SIG, NEXT].map((name) => [`GET ${at}${name}`, answer(name)])));

  /** What the checkout `dir` decides of TAG at SHA, and the files it asked the release for. */
  async function verify(dir: string, release: Files) {
    files = { "release-commit.txt": line, ...release };
    net.requests.length = 0;
    const cwd = process.cwd();
    // git runs in the working directory, and the script runs in the checkout.
    process.chdir(dir);
    try {
      const said = await verifyRelease(TAG, SHA).then(
        (ok) => ["ok", ok],
        (err: Error) => [err.constructor.name, err.message],
      );
      return { said, asked: net.requests.map((r) => r.url.slice(at.length)) };
    } finally {
      process.chdir(cwd);
    }
  }
  const ONE_SIG = ["release-commit.txt", SIG];
  const BOTH_SIGS = [...ONE_SIG, NEXT];

  it("takes a signature by either key, in either file, and names the key that made it", async (t) => {
    const both = installed(t, OTHER_KEY.publicPem);
    const mainOnly = installed(t);
    assert.deepEqual(await verify(both, { [SIG]: KEY.sign(line) }), { said: ["ok", BY_MAIN], asked: ONE_SIG });
    assert.deepEqual(await verify(both, { [SIG]: OTHER_KEY.sign(line) }), { said: ["ok", BY_ALSO], asked: ONE_SIG });
    assert.deepEqual(await verify(both, { [SIG]: THIRD_KEY.sign(line), [NEXT]: KEY.sign(line) }), { said: ["ok", BY_MAIN], asked: BOTH_SIGS });
    assert.deepEqual(await verify(both, { [SIG]: THIRD_KEY.sign(line), [NEXT]: OTHER_KEY.sign(line) }), { said: ["ok", BY_ALSO], asked: BOTH_SIGS });
    assert.deepEqual(await verify(mainOnly, { [SIG]: OTHER_KEY.sign(line), [NEXT]: KEY.sign(line) }), { said: ["ok", BY_MAIN], asked: BOTH_SIGS });
  });

  it("can use the spare key this repo ships, and still takes a release the main key signed", async (t) => {
    const dir = installed(t, fs.readFileSync(path.join(HERE, "..", ALSO_FILE), "utf8"));
    // Exactly this line: a file it could not use would add why to the end of it.
    assert.deepEqual(await verify(dir, { [SIG]: KEY.sign(line) }), { said: ["ok", BY_MAIN], asked: ONE_SIG });
    assert.deepEqual((await verify(dir, { [SIG]: OTHER_KEY.sign(line), [NEXT]: 404 })).said, ["ManifestRefused", NOT_OURS]);
  });

  it("refuses a release neither of whose signatures is by a key the tree trusts", async (t) => {
    const why = "release-commit.txt.next.sig does not verify against the installed release signing key";
    assert.deepEqual((await verify(installed(t, OTHER_KEY.publicPem), { [SIG]: THIRD_KEY.sign(line), [NEXT]: THIRD_KEY.sign(line) })).said, ["ManifestRefused", why]);
    assert.deepEqual((await verify(installed(t), { [SIG]: OTHER_KEY.sign(line), [NEXT]: OTHER_KEY.sign(line) })).said, ["ManifestRefused", why]);
  });

  it("asks for the second signature only when the first arrived whole and fits no key", async (t) => {
    const both = installed(t, OTHER_KEY.publicPem);
    const wrong = `${TAG} ${"f".repeat(40)}\n`;
    for (const key of [KEY, OTHER_KEY]) {
      assert.deepEqual(await verify(both, { "release-commit.txt": wrong, [SIG]: key.sign(wrong) }), { said: ["ManifestRefused", `the signed manifest names '${wrong.trimEnd()}', not ${TAG} at ${SHA}`], asked: ONE_SIG });
    }
    assert.deepEqual(await verify(both, { [SIG]: "" }), { said: ["Refused", `${SIG} for ${TAG} came back empty or unreadable (0 bytes)`], asked: ONE_SIG });
    assert.deepEqual(await verify(both, { "release-commit.txt": "", [SIG]: KEY.sign(line) }), { said: ["Refused", `release-commit.txt for ${TAG} came back empty or unreadable (0 bytes)`], asked: ONE_SIG });
    assert.deepEqual(await verify(both, { [SIG]: 404 }), { said: ["AssetMissing", `could not download ${SIG} for ${TAG} (HTTP 404)`], asked: ONE_SIG });
  });

  it("holds the second signature's manifest to the same tag and commit", async (t) => {
    const wrong = `v9.9.9 ${SHA}\n`;
    const r = await verify(installed(t), { "release-commit.txt": wrong, [SIG]: OTHER_KEY.sign(wrong), [NEXT]: KEY.sign(wrong) });
    assert.deepEqual(r.said, ["ManifestRefused", `the signed manifest names 'v9.9.9 ${SHA}', not ${TAG} at ${SHA}`]);
  });

  it("gives the first refusal unchanged when the release has no second signature, and never reads a failed download of it as a verdict", async (t) => {
    const refusedDial = new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ENOTFOUND" }) });
    for (const dir of [installed(t), installed(t, OTHER_KEY.publicPem)]) {
      const next = async (second: Files[string]) => (await verify(dir, { [SIG]: THIRD_KEY.sign(line), [NEXT]: second })).said;
      assert.deepEqual(await next(404), ["ManifestRefused", NOT_OURS]);
      assert.deepEqual(await next(503), ["Refused", `could not download ${NEXT} for ${TAG} (HTTP 503)`]);
      assert.deepEqual(await next(refusedDial), ["Refused", `could not download ${NEXT} for ${TAG} (ENOTFOUND)`]);
      assert.deepEqual(await next(""), ["Refused", `${NEXT} for ${TAG} came back empty or unreadable (0 bytes)`]);
    }
  });

  // Each holds OTHER_KEY, where it holds a key at all: used, it would pass OTHER_KEY's signature.
  const { publicKey: elliptic } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  for (const [label, text] of [
    ["an empty file", ""],
    ["no key", "not a key\n"],
    ["a key block with no key in it", "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n"],
    ["a private key", OTHER_KEY.privatePem],
    ["two keys", OTHER_KEY.publicPem + THIRD_KEY.publicPem],
    ["a key and its private half", OTHER_KEY.publicPem + OTHER_KEY.privatePem],
    ["a key that is not RSA", elliptic.export({ format: "pem", type: "spki" }).toString()],
  ] as const) {
    it(`does not use a second key file holding ${label}, says so, and lets the main key decide`, async (t) => {
      const dir = installed(t, text);
      const note = notUsed("is not one RSA public key");
      assert.deepEqual((await verify(dir, { [SIG]: KEY.sign(line) })).said, ["ok", BY_MAIN + note]);
      assert.deepEqual((await verify(dir, { [SIG]: OTHER_KEY.sign(line), [NEXT]: 404 })).said, ["ManifestRefused", NOT_OURS + note]);
    });
  }

  it("tells a second key file git cannot read from one that is not there", async (t) => {
    const dir = installed(t, OTHER_KEY.publicPem);
    const blob = git(dir, ["rev-parse", `HEAD:${ALSO_FILE}`]);
    fs.rmSync(path.join(dir, ".git/objects", blob.slice(0, 2), blob.slice(2)), { force: true });
    const note = notUsed("could not be read");
    assert.deepEqual((await verify(dir, { [SIG]: KEY.sign(line) })).said, ["ok", BY_MAIN + note]);
    assert.deepEqual((await verify(dir, { [SIG]: OTHER_KEY.sign(line), [NEXT]: 404 })).said, ["ManifestRefused", NOT_OURS + note]);
    assert.deepEqual((await verify(installed(t), { [SIG]: KEY.sign(line) })).said, ["ok", BY_MAIN]);
  });

  it("reads the second key from HEAD, never from the working tree, the index or what was fetched", async (t) => {
    // With no second key at HEAD, and with another one there.
    for (const dir of [installed(t), installed(t, THIRD_KEY.publicPem)]) {
      git(dir, ["checkout", "-q", "-b", "fetched"]);
      writeTree(dir, { [ALSO_FILE]: OTHER_KEY.publicPem });
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-q", "-m", "a release that brings its own second key"]);
      git(dir, ["tag", TAG]);
      git(dir, ["checkout", "-q", "main"]);
      git(dir, ["fetch", "-q", ".", "fetched"]);
      writeTree(dir, { [ALSO_FILE]: OTHER_KEY.publicPem });
      git(dir, ["add", "-A"]);
      assert.deepEqual((await verify(dir, { [SIG]: OTHER_KEY.sign(line), [NEXT]: 404 })).said, ["ManifestRefused", NOT_OURS]);
    }
  });
});

// Changing the release signing key from A to B, one release after another, with every
// install at any of them asked to take any other. Each install runs the checker in its own
// tree, against the keys in its own tree. The diagonal is a retry: the tree has moved.
describe("every move between the releases of a change of signing key", () => {
  const A = KEY;
  const B = OTHER_KEY;
  const OLD_CHECKER = fs.readFileSync(path.join(HERE, "fixtures/verify-release-v1.32.0-beta.1.ts.txt"), "utf8");
  const RELEASES: Record<string, { oldChecker?: true; main: typeof KEY; also?: typeof KEY; sig: typeof KEY; next?: typeof KEY }> = {
    T0: { oldChecker: true, main: A, sig: A },
    T1: { main: A, also: B, sig: A },
    T2: { main: B, also: A, sig: A, next: B },
    T3: { main: B, sig: A, next: B },
    T4: { main: B, sig: B },
  };
  /** Which of the install's keys verified each release. The first checker names none. */
  const MOVES: Record<string, Record<string, "passed" | "refused" | "main" | "also">> = {
    T0: { T0: "passed", T1: "passed", T2: "passed", T3: "passed", T4: "refused" },
    T1: { T0: "main", T1: "main", T2: "main", T3: "main", T4: "also" },
    T2: { T0: "also", T1: "also", T2: "also", T3: "also", T4: "main" },
    T3: { T0: "refused", T1: "refused", T2: "main", T3: "main", T4: "main" },
    T4: { T0: "refused", T1: "refused", T2: "main", T3: "main", T4: "main" },
  };
  const repo = scratchDir();
  const assets = scratchDir();
  const commits: Record<string, string> = {};
  const tagOf = (release: string) => `v2.0.${release.slice(1)}`;

  before(() => {
    git(repo, ["init", "-q"]);
    for (const [name, r] of Object.entries(RELEASES)) {
      for (const f of ["scripts/is-main.ts", "scripts/update-log-text.ts", "main/services/github-repo.ts"]) writeTree(repo, { [f]: fs.readFileSync(path.join(HERE, "..", f), "utf8") });
      writeTree(repo, { "scripts/verify-release.ts": r.oldChecker ? OLD_CHECKER : fs.readFileSync(SCRIPT, "utf8"), [MAIN_FILE]: r.main.publicPem });
      if (r.also) writeTree(repo, { [ALSO_FILE]: r.also.publicPem });
      else fs.rmSync(path.join(repo, ALSO_FILE), { force: true });
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-q", "--allow-empty", "-m", name]);
      git(repo, ["tag", tagOf(name)]);
      commits[name] = git(repo, ["rev-parse", "HEAD"]);
      const line = `${tagOf(name)} ${commits[name]}\n`;
      writeTree(path.join(assets, tagOf(name)), { "release-commit.txt": line, "release-commit.txt.sig": r.sig.sign(line), ...(r.next ? { "release-commit.txt.next.sig": r.next.sign(line) } : {}) });
    }
  });

  for (const [from, row] of Object.entries(MOVES)) {
    it(`an install on ${from}`, () => {
      git(repo, ["checkout", "-q", commits[from]!]);
      const got = Object.fromEntries(
        Object.keys(RELEASES).map((to) => {
          const r = runScript(path.join(repo, "scripts/verify-release.ts"), repo, assets, tagOf(to), commits[to]!);
          return [to, `${r.status} ${r.stdout}${r.stderr}`];
        }),
      );
      const names = (to: string) => `and names ${tagOf(to)} at ${commits[to]!.slice(0, 12)}\n`;
      const signed = "0 release-commit.txt is signed by the installed release signing key";
      const says = (to: string, by: string) => {
        if (by === "refused") return "1 release-commit.txt.sig does not verify against the installed release signing key\n";
        if (by === "passed") return `${signed} ${names(to)}`;
        return `${signed} (${by}, SHA-256 ${fingerprint(by === "main" ? RELEASES[from]!.main : RELEASES[from]!.also!)}) ${names(to)}`;
      };
      assert.deepEqual(got, Object.fromEntries(Object.entries(row).map(([to, by]) => [to, says(to, by)])));
    });
  }

  // CI checks out one commit and no tags, so the first checker is kept here as a file.
  it("has the first checker as v1.32.0-beta.1 shipped it", (t) => {
    const shipped = spawnSync("git", ["show", "v1.32.0-beta.1:scripts/verify-release.ts"], { cwd: HERE, encoding: "utf8" });
    if (shipped.status !== 0) return t.skip("this checkout has no tag v1.32.0-beta.1 to compare the copy with");
    assert.equal(OLD_CHECKER, shipped.stdout);
  });
});
