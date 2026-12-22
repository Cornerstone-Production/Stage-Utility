// The signature check a git install runs before it moves to a release
// (scripts/verify-release.ts), on its own: the download's redirect rule, size cap and
// timeout with fetch stood in for, and the manifest check with a key pair made for this
// run. scripts/update-scripts.test.ts runs the same script through update.sh and
// update.ps1 whole, against releases served the way GitHub serves them.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { testSigningKey } from "../main/services/fixtures/test-signing-key.js";
import { GITHUB_RELEASE_DOWNLOAD } from "../main/services/github-repo.ts";
import { ASSET_CAP, checkManifest, downloadAsset } from "./verify-release.ts";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "verify-release.ts");
const KEY = testSigningKey();
const OTHER_KEY = testSigningKey(3072, "other");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const TAG = "v1.2.3";
const ASSET_URL = "https://release-assets.githubusercontent.com/x/release-commit.txt?sig=signed-url-token";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "verify-release-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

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

describe("verify-release checkManifest", () => {
  const line = `${TAG} ${SHA}\n`;
  const check = (bytes: string, opts: { key?: typeof KEY; tag?: string; commit?: string; signed?: string } = {}) =>
    checkManifest(Buffer.from(bytes), (opts.key ?? KEY).sign(opts.signed ?? bytes), KEY.publicPem, opts.tag ?? TAG, opts.commit ?? SHA);

  it("accepts the signed line for the tag and commit", () => {
    assert.equal(check(line), null);
  });

  it("refuses a signed manifest that says anything more, or less", () => {
    // Signed, so only the content compare can refuse these: a second line, a trailing blank line, no newline.
    for (const bytes of [`${line}v9.9.9 ${SHA}\n`, `${line}\n`, line.trimEnd()]) {
      assert.match(check(bytes) ?? "", /^the signed manifest names '.*', not v1\.2\.3 at 0123456789abcdef0123456789abcdef01234567$/, JSON.stringify(bytes));
    }
  });

  it("refuses a signed manifest for another tag or another commit", () => {
    assert.match(check(line, { tag: "v1.2.4" }) ?? "", /^the signed manifest names 'v1\.2\.3 0123456789abcdef0123456789abcdef01234567', not v1\.2\.4 at/);
    assert.match(check(line, { commit: "f".repeat(40) }) ?? "", /not v1\.2\.3 at f{40}$/);
  });

  it("refuses a signature that is not the installed key's, or not over these bytes, and never reads the manifest", () => {
    const sig = "release-commit.txt.sig does not verify against the installed release signing key";
    assert.equal(check(line, { key: OTHER_KEY }), sig);
    assert.equal(check(`${TAG} ${"f".repeat(40)}\n`, { signed: line, commit: "f".repeat(40) }), sig);
    assert.equal(checkManifest(Buffer.from(line), KEY.sign(line), "not a key", TAG, SHA), sig);
  });

  it("refuses a commit that is not a full sha", () => {
    assert.match(check(line, { commit: SHA.slice(0, 12) }) ?? "", /is not a full commit sha/);
  });

  it("shows outside text on one bounded line", () => {
    const bytes = `${TAG}\n[update] forged ${SHA}\n`;
    const why = check(bytes) ?? "";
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
});

// The update scripts resolve the release tag to a commit once, and move to that commit.
// The check must be of the commit they pass, never of wherever the tag points when it
// looks: a `git fetch --tags --force` running beside the update can move the tag
// between the check and the move. So these checkouts carry the tag somewhere else, or
// not at all, and only the commit passed decides.
describe("verify-release <tag> <commit>, as the update scripts run it", () => {
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  /** A checkout whose installed tree holds the key, and GitHub serving the manifest for TAG at SHA. */
  const checkout = (tagAt: "nowhere" | "its-own-commit") => {
    const dir = fs.mkdtempSync(path.join(TMP, "checkout-"));
    git(dir, "init", "-q", "-b", "main");
    fs.mkdirSync(path.join(dir, "scripts/kiosk"), { recursive: true });
    fs.writeFileSync(path.join(dir, "scripts/kiosk/release-signing.pub.pem"), KEY.publicPem);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "installed");
    if (tagAt === "its-own-commit") git(dir, "tag", TAG);
    const assets = path.join(dir, ".assets");
    fs.mkdirSync(assets);
    fs.writeFileSync(path.join(assets, "release-commit.txt"), `${TAG} ${SHA}\n`);
    fs.writeFileSync(path.join(assets, "release-commit.txt.sig"), KEY.sign(`${TAG} ${SHA}\n`));
    const stub = path.join(dir, ".fetch-stub.mjs");
    fs.writeFileSync(
      stub,
      `import fs from "node:fs";
globalThis.fetch = async (input) => {
  const url = String(input);
  const name = url.split("/").pop().replace(/\\?.*/, "");
  if (url.startsWith(${JSON.stringify(GITHUB_RELEASE_DOWNLOAD)})) return new Response(null, { status: 302, headers: { location: "https://release-assets.githubusercontent.com/x/" + name } });
  return new Response(fs.readFileSync(${JSON.stringify(assets)} + "/" + name));
};
`,
    );
    return (...args: string[]) =>
      spawnSync(process.execPath, ["--no-warnings", `--import=${pathToFileURL(stub).href}`, SCRIPT, ...args], { cwd: dir, encoding: "utf8" });
  };

  it("verifies the commit it is given, wherever the checkout's tag is, or with no tag at all", () => {
    for (const tagAt of ["nowhere", "its-own-commit"] as const) {
      const r = checkout(tagAt)(TAG, SHA);
      assert.equal(r.status, 0, `${tagAt}: ${r.stdout}${r.stderr}`);
      assert.equal(r.stdout, `release-commit.txt is signed by the installed release signing key and names ${TAG} at ${SHA.slice(0, 12)}\n`);
    }
  });

  it("refuses a commit the signed manifest does not name, even one the checkout's tag is at", () => {
    const run = checkout("its-own-commit");
    const other = "f".repeat(40);
    const r = run(TAG, other);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, new RegExp(`^the signed manifest names '${TAG} ${SHA}', not ${TAG.replace(/\./g, "\\.")} at ${other}\n$`));
  });

  it("refuses without a full commit, and is a usage error without one at all", () => {
    const run = checkout("nowhere");
    const short = run(TAG, SHA.slice(0, 12));
    assert.equal(short.status, 1, short.stderr);
    assert.match(short.stdout, /is not a full commit sha/);
    assert.equal(run(TAG).status, 2);
  });
});
