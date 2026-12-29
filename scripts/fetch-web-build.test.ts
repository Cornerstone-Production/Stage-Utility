// The pages a git install takes from a release (scripts/fetch-web-build.ts), on its own:
// what its reader takes and refuses, the line it checks, and what it leaves in build/ when
// a file operation fails. scripts/update-scripts.test.ts runs the same script through
// update.sh and update.ps1 whole, against releases served the way GitHub serves them.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import nodeFs, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import * as zlib from "node:zlib";

import { fakeNetwork } from "../main/services/fixtures/fake-network.ts";
import { scratchDir } from "../main/services/fixtures/scratch-dir.ts";
import { testSigningKey } from "../main/services/fixtures/test-signing-key.ts";
import { GITHUB_RELEASE_DOWNLOAD } from "../main/services/github-repo.ts";
import { fetchWebBuild, readWebBuild } from "./fetch-web-build.ts";
import { git } from "./release-tag-test-helpers.ts";
import { type Entry, lineFor, packedPages, pages, tar, tarEntry, writeTree } from "./web-build-test-helpers.ts";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fetch-web-build.ts");
const KEY = testSigningKey();
const OTHER_KEY = testSigningKey(3072, "other");
const TAG = "v1.2.3";
const SHA = "0123456789abcdef0123456789abcdef01234567";

const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (err) {
    return (err as Error).message;
  }
  assert.fail("it was not refused");
};

describe("readWebBuild", () => {
  it("reads every file of an archive made by the release's own packing command", (t) => {
    // A path past the 100 characters a tar name holds goes in two parts.
    const files = { ...pages("new"), [`renderer/assets/${"deep/".repeat(20)}page.js`]: "deep", "renderer/icon @2x (1)+~$.png": "", "renderer/.well-known/a": "dot" };
    const got = readWebBuild(packedPages(scratchDir(t), files), TAG);
    assert.deepEqual(Object.fromEntries(got.map((f) => [f.path, f.bytes.toString()]).sort()), Object.fromEntries(Object.entries(files).sort()));
  });

  const refused = (...extra: Entry[]) => refusal(() => readWebBuild(tar(...extra), TAG));

  for (const [name, why] of [
    ["../out", "not a plain relative path"],
    ["renderer/../../out", "not a plain relative path"],
    ["renderer/./x", "not a plain relative path"],
    ["renderer//x", "not a plain relative path"],
    ["renderer/x/", "not a plain relative path"],
    ["/renderer/x", "not a plain relative path"],
    ["", "a character a file name here may not have"],
    ["renderer\\..\\..\\out", "a character a file name here may not have"],
    ["C:/renderer/x", "a character a file name here may not have"],
    ["renderer/x.html:stream", "a character a file name here may not have"],
    ["renderer/a\nb", "a character a file name here may not have"],
    ["renderer/caf\xe9", "a character a file name here may not have"],
    ["renderer/x.", "Windows would not write"],
    ["renderer/x ", "Windows would not write"],
    ["renderer/con", "Windows would not write"],
    ["renderer/NUL.html", "Windows would not write"],
    ["renderer/com1.js/x", "Windows would not write"],
    ["out/x", "not under renderer/ or servicecue/"],
    ["rendererx/x", "not under renderer/ or servicecue/"],
    ["Renderer/x", "not under renderer/ or servicecue/"],
    [".built-rev", "not under renderer/ or servicecue/"],
  ] as const) {
    it(`refuses a file named ${JSON.stringify(name)}`, () => assert.ok(refused({ name }).includes(why), refused({ name })));
  }

  it("refuses a file in place of a whole folder, and a name in two parts that leaves it", () => {
    // Not in tar()'s build, whose own files would make the name a repeated one.
    assert.match(refusal(() => readWebBuild(zlib.gzipSync(Buffer.concat([tarEntry({ name: "servicecue" }), Buffer.alloc(1024)])), TAG)), /not under renderer\/ or servicecue\//);
    assert.match(refused({ prefix: "renderer/..", name: "../out" }), /not a plain relative path/);
  });

  for (const [type, what] of [["1", "a hard link"], ["2", "a symbolic link"], ["3", "a device"], ["6", "a pipe"], ["x", "an extended header"], ["g", "a global header"], ["L", "a GNU long name"]] as const) {
    it(`refuses ${what}`, () => assert.match(refused({ name: "renderer/x", type, link: "../../out" }), /holds 'renderer\/x', which is not a plain file or folder$/));
  }

  for (const [label, extra] of [
    ["the same", [{ name: "renderer/index.html" }]],
    ["in another case", [{ name: "renderer/INDEX.html" }]],
    ["a folder in another case", [{ name: "renderer/Assets/x" }]],
    ["a file where a folder is", [{ name: "renderer/assets" }]],
    ["a file under a file", [{ name: "renderer/index.html/x" }]],
    ["a folder twice", [{ name: "renderer/x/", type: "5" }, { name: "renderer/x/", type: "5" }]],
  ] as const) {
    it(`refuses a name that is there twice: ${label}`, () => assert.match(refused(...extra), /, which is there twice$/));
  }

  it("refuses an archive that unpacks past the cap, by what comes out of it, and takes one at the cap", () => {
    const archive = tar();
    const size = zlib.gunzipSync(archive).length;
    assert.equal(readWebBuild(archive, TAG, size).length, 5);
    assert.match(refusal(() => readWebBuild(archive, TAG, size - 1)), /^web-build\.tar\.gz for v1\.2\.3 unpacks to more than [\d.]+ MB$/);
    // 200 MB of zeros in 200 kB, against the real cap.
    assert.equal(refusal(() => readWebBuild(zlib.gzipSync(Buffer.alloc(200 * 1024 * 1024)), TAG)), "web-build.tar.gz for v1.2.3 unpacks to more than 128 MB");
  });

  it("refuses what is not a whole, plain ustar archive", () => {
    const raw = zlib.gunzipSync(tar());
    const said = (bytes: Buffer) => refusal(() => readWebBuild(zlib.gzipSync(bytes), TAG));
    assert.match(refusal(() => readWebBuild(Buffer.from("<html>"), TAG)), /is not a gzip archive$/);
    assert.match(refusal(() => readWebBuild(tar().subarray(0, 60), TAG)), /is not a gzip archive$/);
    assert.match(said(raw.subarray(0, 700)), /is cut short$/);
    assert.match(said(raw.subarray(0, raw.length - 1024)), /is cut short$/, "no end marker");
    assert.match(said(Buffer.concat([raw, tarEntry({ name: "renderer/after" })])), /has something after its end$/);
    const edit = (at: number, text: string) => {
      const copy = Buffer.from(raw);
      copy.write(text, at, "latin1");
      return copy;
    };
    assert.match(said(edit(0, "R")), /has a damaged header$/);
    assert.match(said(edit(257, "ustar  \x00")), /is not a plain ustar archive$/, "GNU's own format");
    assert.match(said(edit(148, "\x80")), /is not a plain ustar archive$/, "a number that is not octal");
    assert.match(refused({ name: "renderer/x/", type: "5", body: "hidden" }), /a folder with contents of its own$/);
  });

  it("refuses an archive without a page every build has", (t) => {
    for (const name of ["renderer/app.html", "renderer/index.html", "servicecue/deploy.json"]) {
      const { [name]: _gone, ...rest } = pages("new");
      assert.equal(refusal(() => readWebBuild(packedPages(scratchDir(t), rest), TAG)), `web-build.tar.gz for v1.2.3 has no ${name}`);
    }
  });
});

/** A checkout with an earlier build, whose release TAG at SHA answers as `answers` says. */
function box(t: TestContext, answers: { archive?: Buffer; line?: string; signature?: Buffer; stall?: string } = {}) {
  const root = scratchDir(t);
  writeTree(path.join(root, "build"), { ...pages("old"), "servicecue.failed": "the reason" });
  writeTree(root, { "scripts/kiosk/release-signing.pub.pem": KEY.publicPem });
  git(root, ["init", "-q"]);
  git(root, ["add", "scripts"]);
  git(root, ["commit", "-q", "-m", "installed"]);
  const installed = git(root, ["rev-parse", "HEAD"]);
  const archive = answers.archive ?? packedPages(scratchDir(t), pages("new"));
  const line = answers.line ?? lineFor(TAG, SHA, archive);
  const at = `${GITHUB_RELEASE_DOWNLOAD}/${TAG}/`;
  const serve = (name: string, body: string | Buffer) => (req: { signal: AbortSignal | undefined }) =>
    answers.stall === name
      ? new Promise<Response>((_, reject) => req.signal?.addEventListener("abort", () => reject(req.signal?.reason as Error)))
      : new Response(typeof body === "string" ? body : new Uint8Array(body));
  const net = fakeNetwork(
    {
      [`GET ${at}web-build.txt`]: serve("web-build.txt", line),
      [`GET ${at}web-build.txt.sig`]: serve("web-build.txt.sig", answers.signature ?? KEY.sign(line)),
      [`GET ${at}web-build.tar.gz`]: serve("web-build.tar.gz", archive),
    },
    t,
  );
  /** What is in build/: "old" or "new" per folder, and anything beside the two. */
  const built = () => {
    const dir = path.join(root, "build");
    const mark = (file: string) => (fs.existsSync(path.join(dir, file)) ? /old|new|evil/.exec(fs.readFileSync(path.join(dir, file), "utf8"))![0] : "gone");
    return { renderer: mark("renderer/index.html"), servicecue: mark("servicecue/deploy.json"), beside: fs.readdirSync(dir).filter((n) => n !== "renderer" && n !== "servicecue").sort() };
  };
  // git runs in the working directory, and the script runs in the checkout.
  const take = async (opts: { downloadMs?: number; rev?: string } = {}) => {
    const cwd = process.cwd();
    process.chdir(root);
    try {
      return await fetchWebBuild(TAG, SHA, opts.rev ?? installed, opts);
    } finally {
      process.chdir(cwd);
    }
  };
  return { root, take, built, asked: () => net.requests.map((r) => r.url.slice(at.length)) };
}
const OLD = { renderer: "old", servicecue: "old", beside: ["servicecue.failed"] };
const NEW = { renderer: "new", servicecue: "new", beside: [] };

describe("fetchWebBuild", () => {
  it("puts the release's pages in build/, and settles a build that had failed to make the page", async (t) => {
    const b = box(t);
    // What a run stopped part way left.
    writeTree(path.join(b.root, "build/.web-build"), { "new/renderer/index.html": "stale", "old/renderer/index.html": "stale" });
    assert.equal(await b.take(), "using the pages v1.2.3 was built with (5 files): web-build.txt is signed by the installed release signing key and names web-build.tar.gz");
    assert.deepEqual(b.built(), NEW);
    assert.deepEqual(b.asked(), ["web-build.txt", "web-build.txt.sig", "web-build.tar.gz"]);
  });

  it("puts them in a checkout that has no build", async (t) => {
    const b = box(t);
    fs.rmSync(path.join(b.root, "build"), { recursive: true });
    await b.take();
    assert.deepEqual(b.built(), NEW);
  });

  const x = Buffer.from("x");
  for (const [label, line, signature, why] of [
    ["signed by another key", lineFor(TAG, SHA, x), OTHER_KEY.sign(lineFor(TAG, SHA, x)), /^web-build\.txt\.sig does not verify against the installed release signing key$/],
    ["for another tag", lineFor("v1.2.2", SHA, x), undefined, /^the signed web-build\.txt names 'v1\.2\.2 [0-9a-f ]+', not v1\.2\.3 at 0123/],
    ["for another commit", lineFor(TAG, "f".repeat(40), x), undefined, /^the signed web-build\.txt names 'v1\.2\.3 f{40} /],
    ["that is the release's other signed line", `${TAG} ${SHA}\n`, undefined, /^the signed web-build\.txt names 'v1\.2\.3 [0-9a-f]{40}', not/],
    ["with a second line", `${lineFor(TAG, SHA, x)}more\n`, undefined, /^the signed web-build\.txt names/],
    ["in capitals", lineFor(TAG, SHA, x).toUpperCase().replace("V", "v"), undefined, /^the signed web-build\.txt names/],
    ["that is a web page", "<html>\n", x, /^web-build\.txt for v1\.2\.3 came back empty or unreadable \(7 bytes, starts '\?html\?\?'\)$/],
  ] as const) {
    it(`refuses a line ${label}, and asks for no archive`, async (t) => {
      const b = box(t, { line, ...(signature ? { signature } : {}) });
      await assert.rejects(b.take(), (err: Error) => why.test(err.message) || assert.fail(err.message));
      assert.deepEqual(b.asked(), ["web-build.txt", "web-build.txt.sig"]);
      assert.deepEqual(b.built(), OLD);
    });
  }

  it("refuses when the commit installed before the update, or its key, is not known", async (t) => {
    const b = box(t);
    await assert.rejects(b.take({ rev: "none" }), { message: "the commit installed before the update is not known, so there is no key to check the pages with" });
    await assert.rejects(b.take({ rev: "f".repeat(40) }), { message: "the installed tree has no release signing key (scripts/kiosk/release-signing.pub.pem) to check v1.2.3 against" });
    assert.deepEqual(b.asked(), []);
  });

  it("gives the three downloads one time limit between them", async (t) => {
    const b = box(t);
    let clock = 0;
    const limits: number[] = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(performance, "now", () => clock);
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      limits.push(ms);
      clock += 25_000; // what each download then takes
      return timeout(ms);
    });
    await b.take();
    assert.deepEqual(limits, [60_000, 35_000, 10_000]);
  });

  it("gives up a download that does not end", async (t) => {
    const b = box(t, { stall: "web-build.tar.gz" });
    const began = performance.now();
    await assert.rejects(b.take({ downloadMs: 300 }), { message: "could not download web-build.tar.gz for v1.2.3 in time (the built pages have 0.3 s in all)" });
    // A floor: it waited for the limit, and the limit was the one it was given.
    assert.ok(performance.now() - began >= 290);
    assert.deepEqual(b.built(), OLD);
  });

  /** `fs.renameSync` failing from its `n`th call on, for `times` calls. */
  const failRename = (t: TestContext, n: number, times = 1) => {
    const real = fs.renameSync;
    let calls = 0;
    t.mock.method(nodeFs, "renameSync", (from: string, to: string) => {
      calls++;
      if (calls >= n && calls < n + times) throw Object.assign(new Error(`EPERM: rename '${from}'`), { code: "EPERM" });
      real(from, to);
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
  };

  // The renames, in order: renderer away, renderer in, servicecue away, servicecue in.
  for (const [n, left] of [
    [1, { renderer: "old", servicecue: "old" }],
    [2, { renderer: "old", servicecue: "old" }],
    [3, { renderer: "new", servicecue: "old" }],
    [4, { renderer: "new", servicecue: "old" }],
  ] as const) {
    it(`a swap that fails at rename ${n} is refused, naming no path, with a whole copy of each folder still in place`, async (t) => {
      const b = box(t);
      failRename(t, n);
      await assert.rejects(b.take(), { message: `could not put build/${n < 3 ? "renderer" : "servicecue"} in place (EPERM)` });
      assert.deepEqual(b.built(), { ...left, beside: ["servicecue.failed"] });
    });
  }
});

describe("fetch-web-build check, as the dry run runs it", () => {
  it("exits 0 for the genuine set, 1 with the reason for another archive, and 2 for a usage error", (t) => {
    const dir = scratchDir(t);
    const archive = packedPages(dir, pages("new"));
    const line = lineFor(TAG, SHA, archive);
    const file = (name: string, bytes: string | Buffer) => {
      fs.writeFileSync(path.join(dir, name), bytes);
      return path.join(dir, name);
    };
    const run = (bytes: Buffer) =>
      spawnSync(process.execPath, ["--no-warnings", SCRIPT, "check", file("l", line), file("s", KEY.sign(line)), KEY.publicFile(), TAG, SHA, file("a", bytes)], { encoding: "utf8" });
    const good = run(archive);
    assert.equal(good.status, 0, good.stderr);
    assert.equal(good.stdout, "web-build.txt is signed by the given key and names v1.2.3 at 0123456789ab and this web-build.tar.gz (5 files)\n");
    const bad = run(tar());
    assert.equal(bad.status, 1, bad.stderr);
    assert.match(bad.stdout, /^web-build\.tar\.gz for v1\.2\.3 is not the archive its signed web-build\.txt names \(SHA-256 [0-9a-f]{12}, not [0-9a-f]{12}\)\n$/);
    assert.equal(spawnSync(process.execPath, ["--no-warnings", SCRIPT, TAG], { encoding: "utf8" }).status, 2);
  });
});
